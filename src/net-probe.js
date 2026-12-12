import { execFile } from 'node:child_process';
import { promises as dns } from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

import { isBotActive } from './bot/schedule.js';
import { config } from './config.js';
import { withDeadline } from './deadline.js';
import { logger } from './logger.js';

export const PROBE_EVERY_MS = 60000;
export const STEP_TIMEOUT_MS = 5000;
export const CLOCK_SKEW_SECONDS = 60;
export const NO_FRAME_MS = 3 * 60000;
export const NO_CUSTOMER_MS = 60 * 60000;
export const ADAPTER_TIMEOUT_MS = 30000;

const DNS_TARGETS = ['web.whatsapp.com', 'g.whatsapp.net', 'ollama.com'];
const TCP_TARGET = { host: 'g.whatsapp.net', port: 443 };
const HTTPS_TARGETS = ['https://web.whatsapp.com/', 'https://ollama.com'];
const WA_URL = 'https://web.whatsapp.com/';
const AI_URL = 'https://ollama.com';

const netLog = logger.child({ part: 'jaringan' });

const ADAPTER_SCRIPT = [
    '$signal = ""',
    'foreach ($line in @(netsh wlan show interfaces 2>$null)) { if ($line -match "Signal|Sinyal" -and $line -match "(\\d+)%") { $signal = $matches[1] + "%"; break } }',
    '$out = @()',
    'foreach ($adapter in @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne "Not Present" })) {',
    '  $ip = Get-NetIPConfiguration -InterfaceIndex $adapter.ifIndex -ErrorAction SilentlyContinue',
    '  $addresses = @()',
    '  foreach ($server in @($ip.DNSServer)) { foreach ($address in @($server.ServerAddresses)) { if ($address) { $addresses += [string]$address } } }',
    '  $kind = "kabel"',
    '  if ([string]$adapter.InterfaceDescription -match "Wi-Fi|Wireless|WLAN|802.11") { $kind = "wifi" }',
    '  $out += [pscustomobject]@{ nama = [string]$adapter.Name; status = [string]$adapter.Status; jenis = $kind; gateway = [bool]($ip.IPv4DefaultGateway); dns = @($addresses); sinyal = $signal }',
    '}',
    'ConvertTo-Json -InputObject @($out) -Compress -Depth 4',
].join('\n');

const freshHourly = () => ({ checks: 0, failures: {}, responseMs: [], worstMs: 0, skewSeconds: null, worstLagMs: 0, lowestFreeMb: null, internetDrops: 0 });

const state = {
    snapshot: null,
    internet: null,
    since: null,
    offlineSince: null,
    clockWarned: false,
    hourly: freshHourly(),
    adapters: null,
    silence: new Map(),
    timer: null,
    first: null,
    probing: false,
};

const lookup = (name) => dns.lookup(name, { all: true }).then((list) => list.map((entry) => entry.address));

const tcpConnect = (host, port, timeoutMs = STEP_TIMEOUT_MS) => new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const finish = (error) => {
        socket.destroy();
        if (error) reject(error);
        else resolve();
    };
    socket.setTimeout(timeoutMs, () => finish(Object.assign(new Error(`Timed Out: TCP ${host}:${port}`), { code: 'ETIMEDOUT' })));
    socket.once('connect', () => finish());
    socket.once('error', finish);
});

const httpsHead = async (url) => {
    const response = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });

    return { status: response.status, date: response.headers.get('date') };
};

export const eventLoopLag = () => new Promise((resolve) => {
    const started = performance.now();
    setTimeout(() => resolve(Math.max(0, performance.now() - started - 1)), 0);
});

const realDependencies = {
    now: () => Date.now(),
    resolve: lookup,
    tcp: tcpConnect,
    https: httpsHead,
    lag: eventLoopLag,
    memory: () => os.freemem() / 1048576,
};

const dependencies = { ...realDependencies };

export const setProbeDependencies = (values) => {
    Object.assign(dependencies, values);

    return dependencies;
};

export const resetProbeDependencies = () => {
    Object.assign(dependencies, realDependencies);
};

export function resetNetworkState() {
    state.snapshot = null;
    state.internet = null;
    state.since = null;
    state.offlineSince = null;
    state.clockWarned = false;
    state.hourly = freshHourly();
    state.adapters = null;
    state.silence.clear();
    state.probing = false;
}

const shopClock = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at)).replace(/:/g, '.');

const iso = (at) => (at === null || at === undefined ? null : new Date(at).toISOString());

const hostOf = (url) => {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
};

const failureOf = (error) => ({
    code: error?.code ?? null,
    message: String(error?.message ?? error).slice(0, 120),
});

const timed = async (label, work, timeoutMs) => {
    const started = dependencies.now();
    try {
        const value = await withDeadline(work, timeoutMs, label);

        return { ok: true, ms: Math.max(0, dependencies.now() - started), value };
    } catch (error) {
        return { ok: false, ms: Math.max(0, dependencies.now() - started), ...failureOf(error) };
    }
};

const settle = async (work) => {
    try {
        return await work();
    } catch {
        return null;
    }
};

const dnsEntry = (result) => (result.ok
    ? { ok: true, ms: result.ms, addresses: Array.isArray(result.value) ? result.value.length : 0 }
    : { ok: false, ms: result.ms, code: result.code, error: result.message });

const tcpEntry = (result) => (result.ok
    ? { ok: true, ms: result.ms, host: TCP_TARGET.host, port: TCP_TARGET.port }
    : { ok: false, ms: result.ms, host: TCP_TARGET.host, port: TCP_TARGET.port, code: result.code, error: result.message });

const httpsEntry = (result) => (result.ok
    ? { ok: true, ms: result.ms, status: result.value?.status ?? null, date: result.value?.date ?? null }
    : { ok: false, ms: result.ms, code: result.code, error: result.message });

const failedText = (snapshot) => {
    const parts = [];
    const seen = new Set();
    const add = (host, code) => {
        if (seen.has(host)) return;
        seen.add(host);
        parts.push(`${host} (${code ?? 'gagal'})`);
    };

    for (const [name, item] of Object.entries(snapshot.dns)) if (!item.ok) add(name, item.code);
    if (!snapshot.tcp.ok) add(`${snapshot.tcp.host}:${snapshot.tcp.port}`, snapshot.tcp.code);
    for (const [url, item] of Object.entries(snapshot.https)) if (!item.ok) add(hostOf(url), item.code);

    return parts.join(', ') || 'tidak diketahui';
};

const dnsText = (snapshot) => Object.entries(snapshot.dns)
    .map(([name, item]) => `${name} ${item.ok ? 'ok' : `gagal ${item.code ?? '?'}`}`)
    .join(', ');

const tcpText = (snapshot) => `${snapshot.tcp.host}:${snapshot.tcp.port} ${snapshot.tcp.ok ? 'terjangkau' : `gagal ${snapshot.tcp.code ?? '?'}`}`;

const recordHourly = (snapshot) => {
    const hourly = state.hourly;
    hourly.checks++;

    const count = (label, item) => {
        if (item.ok) {
            hourly.responseMs.push(item.ms);
            hourly.worstMs = Math.max(hourly.worstMs, item.ms);

            return;
        }
        hourly.failures[label] = (hourly.failures[label] ?? 0) + 1;
    };

    for (const [name, item] of Object.entries(snapshot.dns)) count(name, item);
    count(`${snapshot.tcp.host}:${snapshot.tcp.port}`, snapshot.tcp);
    for (const [url, item] of Object.entries(snapshot.https)) count(hostOf(url), item);

    if (snapshot.skewSeconds !== null) hourly.skewSeconds = snapshot.skewSeconds;
    if (snapshot.lagMs !== null) hourly.worstLagMs = Math.max(hourly.worstLagMs, snapshot.lagMs);
    if (snapshot.freeMb !== null) hourly.lowestFreeMb = hourly.lowestFreeMb === null ? snapshot.freeMb : Math.min(hourly.lowestFreeMb, snapshot.freeMb);
};

const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

export const networkVerdict = (snapshot, hourly = null, at = null) => {
    if (!snapshot) return 'belum diperiksa';
    if (!snapshot.internet) {
        const since = state.offlineSince;
        const minutes = since && at ? Math.max(0, Math.round((at - since) / 60000)) : null;

        return minutes ? `internet putus ${minutes} menit` : 'internet putus';
    }
    if ((hourly?.internetDrops ?? 0) >= 2) return `internet putus-putus (${hourly.internetDrops} kali)`;
    if (!snapshot.whatsapp) return 'WhatsApp tidak terjangkau tetapi internet lain ada';
    if (!snapshot.ai) return 'AI tidak terjangkau';
    if (snapshot.skewSeconds !== null && Math.abs(snapshot.skewSeconds) > CLOCK_SKEW_SECONDS) return `jam komputer salah ${Math.abs(snapshot.skewSeconds)} detik`;

    return 'internet normal';
};

const clockText = (snapshot) => {
    if (snapshot?.skewSeconds === null || snapshot?.skewSeconds === undefined) return 'belum bisa dibandingkan';
    if (Math.abs(snapshot.skewSeconds) <= CLOCK_SKEW_SECONDS) return 'jam komputer benar';

    return `jam komputer salah ${Math.abs(snapshot.skewSeconds)} detik`;
};

export function lastNetwork() {
    return state.snapshot;
}

export const lastNetworkText = () => networkVerdict(state.snapshot, state.hourly, dependencies.now());

export function networkStatus() {
    const snapshot = state.snapshot;
    const hourly = state.hourly;

    return {
        internet: snapshot ? (snapshot.internet ? 'ada' : 'tidak ada') : 'belum dicek',
        whatsapp: snapshot ? (snapshot.whatsapp ? 'terjangkau' : 'tidak terjangkau') : 'belum dicek',
        ai: snapshot ? (snapshot.ai ? 'terjangkau' : 'tidak terjangkau') : 'belum dicek',
        clock: snapshot ? { skewSeconds: snapshot.skewSeconds, text: clockText(snapshot) } : null,
        kesimpulan: networkVerdict(snapshot, hourly, dependencies.now()),
        checkedAt: snapshot ? iso(snapshot.at) : null,
        since: iso(state.since),
        offlineSince: iso(state.offlineSince),
        adapters: state.adapters?.ok ? state.adapters.items : [],
        adaptersError: state.adapters && !state.adapters.ok ? state.adapters.code : null,
        detail: snapshot ? { dns: snapshot.dns, tcp: snapshot.tcp, https: snapshot.https, lagMs: snapshot.lagMs, freeMb: snapshot.freeMb } : null,
    };
}

async function runProbe({ log, timeoutMs }) {
    const started = dependencies.now();
    const [dnsResults, tcpResult, httpsResults, lag, free] = await Promise.all([
        Promise.all(DNS_TARGETS.map((name) => timed(`DNS ${name}`, () => dependencies.resolve(name), timeoutMs))),
        timed(`TCP ${TCP_TARGET.host}:${TCP_TARGET.port}`, () => dependencies.tcp(TCP_TARGET.host, TCP_TARGET.port), timeoutMs),
        Promise.all(HTTPS_TARGETS.map((url) => timed(`HTTPS ${url}`, () => dependencies.https(url), timeoutMs))),
        settle(() => dependencies.lag()),
        settle(() => dependencies.memory()),
    ]);

    const dns = Object.fromEntries(DNS_TARGETS.map((name, index) => [name, dnsEntry(dnsResults[index])]));
    const tcp = tcpEntry(tcpResult);
    const https = Object.fromEntries(HTTPS_TARGETS.map((url, index) => [url, httpsEntry(httpsResults[index])]));
    const web = https[WA_URL];
    const serverTime = web.date ? Date.parse(web.date) : NaN;
    const skewSeconds = Number.isFinite(serverTime) ? Math.round((started - serverTime) / 1000) : null;
    const internet = tcp.ok || https[WA_URL].ok || https[AI_URL].ok;
    const snapshot = {
        at: started,
        dns,
        tcp,
        https,
        internet,
        whatsapp: tcp.ok || https[WA_URL].ok,
        ai: https[AI_URL].ok,
        skewSeconds,
        lagMs: typeof lag === 'number' ? Math.round(lag) : null,
        freeMb: typeof free === 'number' ? Math.round(free) : null,
    };

    const previous = state.internet;
    state.snapshot = snapshot;
    state.internet = internet;
    recordHourly(snapshot);

    if (previous === null) {
        state.since = started;
        if (!internet) state.offlineSince = started;
        log.info({ ...snapshotLine(snapshot) }, internet ? 'internet: ada' : `internet: tidak ada, yang gagal: ${failedText(snapshot)}`);
    } else if (previous !== internet) {
        state.since = started;
        if (internet) {
            const seconds = state.offlineSince === null ? null : Math.max(0, Math.round((started - state.offlineSince) / 1000));
            log.info({ ...snapshotLine(snapshot), pulihSetelahDetik: seconds, putusSejak: iso(state.offlineSince) }, `internet pulih setelah ${seconds ?? 0} detik`);
            state.offlineSince = null;
        } else {
            state.hourly.internetDrops++;
            state.offlineSince = started;
            log.warn({ quiet: true, ...snapshotLine(snapshot), sejak: shopClock(started), gagal: failedText(snapshot) }, `internet: ada -> tidak ada sejak ${shopClock(started)}, yang gagal: ${failedText(snapshot)}`);
        }
    }

    if (snapshot.skewSeconds !== null && Math.abs(snapshot.skewSeconds) > CLOCK_SKEW_SECONDS) {
        if (!state.clockWarned) {
            state.clockWarned = true;
            log.warn({ selisihDetik: snapshot.skewSeconds, jamKomputer: shopClock(started), jamServer: new Date(serverTime).toISOString() }, `jam komputer salah ${Math.abs(snapshot.skewSeconds)} detik`);
        }
    } else {
        if (state.clockWarned) {
            const skew = snapshot.skewSeconds;
            log.info({ selisihDetik: skew }, `jam komputer kembali benar (selisih ${skew ?? 0} detik)`);
        }
        state.clockWarned = false;
    }

    return snapshot;
}

const snapshotLine = (snapshot) => ({
    internet: snapshot.internet ? 'ada' : 'tidak ada',
    whatsapp: snapshot.whatsapp ? 'terjangkau' : 'tidak terjangkau',
    ai: snapshot.ai ? 'terjangkau' : 'tidak terjangkau',
    selisihJamDetik: snapshot.skewSeconds,
    lagMs: snapshot.lagMs,
    memoriBebasMb: snapshot.freeMb,
});

export async function probeNetwork({ log = netLog, timeoutMs = STEP_TIMEOUT_MS } = {}) {
    if (state.probing) return state.snapshot;
    state.probing = true;
    try {
        return await runProbe({ log, timeoutMs });
    } finally {
        state.probing = false;
    }
}

export function describeDisconnect(snapshot, statusCode = null) {
    if (!snapshot) return `saat putus: internet belum diperiksa, kode putus WhatsApp ${statusCode ?? '-'}`;

    return `saat putus: internet ${snapshot.internet ? 'ada' : 'tidak ada'}, DNS ${dnsText(snapshot)}, ${tcpText(snapshot)}, kode putus WhatsApp ${statusCode ?? '-'}`;
}

export async function probeOnDisconnect({ statusCode = null, error = null, log = netLog } = {}) {
    let snapshot = null;
    try {
        snapshot = await probeNetwork({ log });
    } catch (probeError) {
        snapshot = state.snapshot;
        log.info({ err: probeError.message }, 'pemeriksaan jaringan saat putus terhenti');
    }

    const text = describeDisconnect(snapshot, statusCode);
    log.warn({ quiet: true, statusCode, internet: snapshot?.internet ?? null, dns: snapshot ? dnsText(snapshot) : null, kodePutus: statusCode, error }, text);

    return snapshot;
}

export function networkHourly({ log = netLog } = {}) {
    const hourly = state.hourly;
    state.hourly = freshHourly();
    const snapshot = state.snapshot;
    const kesimpulan = networkVerdict(snapshot, hourly, dependencies.now());
    const result = {
        pemeriksaan: hourly.checks,
        gagal: hourly.failures,
        responsMedianMs: median(hourly.responseMs),
        responsTerburukMs: hourly.worstMs || null,
        selisihJamDetik: hourly.skewSeconds,
        lagTerburukMs: hourly.worstLagMs || null,
        memoriBebasTerendahMb: hourly.lowestFreeMb,
        internetPutus: hourly.internetDrops,
        kesimpulan,
    };
    log.info(result, `kesimpulan jaringan: ${kesimpulan}`);

    return result;
}

export const adapterText = (adapters) => (adapters?.ok ? adapters.items : [])
    .map((adapter) => `${adapter.name} ${adapter.status} (${adapter.type === 'wifi' ? `Wi-Fi${adapter.signal ? ` ${adapter.signal}` : ''}` : 'kabel'}), gateway ${adapter.gateway ? 'ada' : 'tidak ada'}, DNS ${adapter.dns.join('/') || '-'}`)
    .join('; ');

const normaliseAdapter = (raw) => {
    if (!raw || !raw.nama) return null;
    const dns = Array.isArray(raw.dns) ? raw.dns.filter(Boolean).map(String).slice(0, 4) : [];

    return {
        name: String(raw.nama).slice(0, 40),
        status: String(raw.status ?? '').slice(0, 20),
        type: raw.jenis === 'wifi' ? 'wifi' : 'kabel',
        gateway: Boolean(raw.gateway),
        dns,
        signal: raw.sinyal ? String(raw.sinyal).slice(0, 8) : null,
    };
};

const adapterFailure = (error, stderr, timeoutMs) => {
    if (error.killed || error.signal) return `PowerShell tidak selesai dalam ${Math.round(timeoutMs / 1000)} detik dan dihentikan`;
    const reason = String(error.code ?? 'gagal');
    const detail = String(stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);

    return detail ? `${reason}: ${detail}` : reason;
};

export const readAdapters = ({ exec = execFile, platform = process.platform, timeoutMs = ADAPTER_TIMEOUT_MS } = {}) => new Promise((resolve) => {
    if (platform !== 'win32') {
        resolve({ ok: false, code: 'bukan Windows', items: [] });

        return;
    }

    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ADAPTER_SCRIPT], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
            resolve({ ok: false, code: adapterFailure(error, stderr, timeoutMs), items: [] });

            return;
        }

        try {
            const parsed = JSON.parse(String(stdout ?? '').trim() || '[]');
            const list = Array.isArray(parsed) ? parsed : [parsed];
            resolve({ ok: true, items: list.map(normaliseAdapter).filter(Boolean) });
        } catch (parseError) {
            resolve({ ok: false, code: String(parseError.message).slice(0, 60), items: [] });
        }
    });
});

const healthOf = (session) => (typeof session?.healthState === 'function'
    ? session.healthState()
    : {
        key: session?.key ?? null,
        state: session?.state ?? null,
        connected: session?.state === 'connected',
        startedAt: session?.startedAt ?? null,
        lastNodeAt: session?.lastNodeAt ?? null,
        lastMessageNodeAt: session?.lastMessageNodeAt ?? null,
        lastCustomerAt: null,
        nodes: session?.nodes ?? null,
    });

const silenceOf = (key) => {
    let entry = state.silence.get(key);
    if (!entry) {
        entry = { frame: null, customer: null, frameWarned: false, customerWarned: false };
        state.silence.set(key, entry);
    }

    return entry;
};

const keyEvidence = (session) => {
    try {
        return typeof session?.keySummary === 'function' ? session.keySummary() : null;
    } catch (error) {
        return { tidakTerbaca: String(error?.code ?? error?.message ?? 'gagal').slice(0, 80) };
    }
};

const noteSilence = (session, log, { at, since, health, sources }) => {
    const minutes = Math.max(1, Math.round((at - since) / 60000));
    (session?.log ?? log).warn(
        {
            quiet: true,
            menitDiam: minutes,
            menitTanpaData: minutes,
            sumberDiam: sources.join(', '),
            sejak: iso(since),
            frameTerakhir: iso(health.lastNodeAt),
            pesanTerakhir: iso(health.lastMessageNodeAt),
            pesanPelangganTerakhir: health.lastCustomerAt ?? null,
            node: health.nodes ?? null,
            jenisPesanMasuk: health.messageProfile ?? null,
            jaringan: lastNetworkText(),
            kunci: keyEvidence(session),
        },
        `tersambung tetapi tidak ada pesan masuk sejak ${shopClock(since)}`,
    );
};

export function checkSilence(sessions = [], log = netLog, at = dependencies.now()) {
    for (const session of sessions) {
        const health = healthOf(session);
        const key = health.key ?? session?.key ?? null;
        if (!key || !health.connected) {
            state.silence.delete(key);

            continue;
        }
        const entry = silenceOf(key);
        const openedAt = health.connectedAt ?? health.startedAt ?? null;
        const lastFrame = Math.max(health.lastNodeAt ?? 0, openedAt ?? 0) || null;
        if (lastFrame !== entry.frame) {
            entry.frame = lastFrame;
            entry.frameWarned = false;
        }
        const lastCustomer = health.lastCustomerAt ?? null;
        if (lastCustomer !== entry.customer) {
            entry.customer = lastCustomer;
            entry.customerWarned = false;
        }
        const customerAt = lastCustomer === null ? null : Date.parse(lastCustomer);
        const customerSince = Number.isFinite(customerAt) ? Math.max(customerAt, health.startedAt ?? openedAt ?? 0) : null;
        const frameSilent = lastFrame !== null && at - lastFrame >= NO_FRAME_MS;
        const customerSilent = isBotActive(new Date(at)) && customerSince !== null && at - customerSince >= NO_CUSTOMER_MS;

        if (frameSilent && !entry.frameWarned) {
            entry.frameWarned = true;
            if (customerSilent) entry.customerWarned = true;
            noteSilence(session, log, {
                at,
                since: customerSilent ? Math.min(lastFrame, customerSince) : lastFrame,
                health,
                sources: customerSilent ? ['frame', 'pesan pelanggan'] : ['frame'],
            });

            continue;
        }
        if (customerSilent && !entry.customerWarned) {
            entry.customerWarned = true;
            noteSilence(session, log, { at, since: customerSince, health, sources: ['pesan pelanggan'] });
        }
    }
}

const sessionsOf = (manager) => {
    if (!manager) return [];
    if (typeof manager.sessions?.values === 'function') return [...manager.sessions.values()];
    if (typeof manager.list === 'function') return manager.list();

    return [];
};

export async function networkTick({ manager = null, sessions = null, log = netLog, adapters = null } = {}) {
    if (state.probing) return state.snapshot;
    const before = state.internet;
    let snapshot = null;
    try {
        snapshot = await probeNetwork({ log });
    } catch (error) {
        log.info({ err: error.message }, 'pemeriksaan jaringan terhenti');
    }
    if (state.adapters === null || before !== state.internet) {
        state.adapters = adapters ?? await readAdapters();
        if (state.adapters.ok) log.info({ adaptor: state.adapters.items }, 'adaptor jaringan');
        else log.info({ kode: state.adapters.code }, `info adaptor tidak tersedia: ${state.adapters.code}`);
    }
    checkSilence(sessions ?? sessionsOf(manager), log);

    return snapshot;
}

export function startNetProbe({ manager = null, log = netLog } = {}) {
    if (state.timer) return stopNetProbe;
    const run = () => {
        networkTick({ manager, log }).catch((error) => log.info({ err: error.message }, 'pemeriksaan jaringan terhenti'));
    };
    state.first = setTimeout(run, 5000);
    state.timer = setInterval(run, PROBE_EVERY_MS);
    state.first.unref?.();
    state.timer.unref?.();

    return stopNetProbe;
}

export function stopNetProbe() {
    clearTimeout(state.first);
    clearInterval(state.timer);
    state.first = null;
    state.timer = null;
}

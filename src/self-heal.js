import { keyStatus } from './ai-keys.js';
import { queueHealWarning } from './alerts.js';
import { isBotActive } from './bot/schedule.js';
import { getSetting } from './db.js';
import { withDeadline } from './deadline.js';
import { pendingDeliveries } from './delivery.js';
import { healed } from './heal-log.js';
import { logger } from './logger.js';
import { eventLoopLag, lastNetwork, lastNetworkText, networkStatus } from './net-probe.js';
import { ensurePreKeys } from './prekeys.js';
import { recentLibraryRejections, resetLibraryRejections } from './library-rejection.js';

export const TICK_MS = 30000;
export const HEALTH_MS = 5 * 60000;
export const SILENT_FRAME_MS = 3 * 60000;
export const SILENT_MESSAGE_MS = 60 * 60000;
export const SILENT_CUSTOMER_MS = 90 * 60000;
export const SILENT_CUSTOMER_MAX_MS = 6 * 3600000;
export const STEP_GAP_MS = 2 * 60000;
export const MAX_STEPS_HOUR = 6;
export const STEP3_LIMIT = 3;
export const STEP3_WINDOW_MS = 2 * 3600000;
export const WARNED_RETRY_MS = 10 * 60000;
export const LIVENESS_MS = 20000;
export const QUEUE_WAIT_MS = 30000;
export const STUCK_QUEUE_MS = 10 * 60000;
export const LAG_WARN_MS = 5000;
export const UPDATE_PAUSE_MS = 10 * 60000;
export const MIN_PENDING_CUSTOMER_DECRYPTS = 2;
export const MIN_REFUSED_RETRIES = 3;

const healLog = logger.child({ part: 'pemulihan' });

const state = {
    now: Date.now,
    ladders: new Map(),
    steps: [],
    waitingInternet: null,
    limitLoggedAt: null,
    lastHealthAt: null,
    lastLagMs: null,
    lastKeyState: null,
    timer: null,
    first: null,
    healthTimer: null,
    healthFirst: null,
    running: false,
    paused: false,
};

export function resetSelfHeal() {
    resetLibraryRejections();
    state.ladders.clear();
    state.steps = [];
    state.waitingInternet = null;
    state.limitLoggedAt = null;
    state.lastHealthAt = null;
    state.lastLagMs = null;
    state.lastKeyState = null;
    state.running = false;
    state.paused = false;
}

export const selfHealState = () => ({
    waitingInternet: state.waitingInternet ? new Date(state.waitingInternet.since).toISOString() : null,
    stepsLastHour: state.steps.length,
    ladders: [...state.ladders.entries()].map(([key, ladder]) => ({ key, step: ladder.step, refreshes: ladder.step3.length, warnedAt: ladder.warnedAt ? new Date(ladder.warnedAt).toISOString() : null })),
    lastLagMs: state.lastLagMs,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const iso = (at) => (at === null || at === undefined ? null : new Date(at).toISOString());

const shopClock = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at)).replace(':', '.');

const sessionsOf = (manager) => {
    if (!manager) return [];
    if (typeof manager.sessions?.values === 'function') return [...manager.sessions.values()];
    if (typeof manager.list === 'function') return manager.list();

    return [];
};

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
        nodes: session?.nodes ?? {},
        prekeys: session?.prekeys ?? {},
        version: null,
        lastStatusCode: session?.lastStatusCode ?? null,
        lastError: session?.lastError ?? null,
        pendingCustomers: 0,
    });

const ladderOf = (key) => {
    let ladder = state.ladders.get(key);
    if (!ladder) {
        ladder = { step: 0, lastStepAt: null, step3: [], warnedAt: null };
        state.ladders.set(key, ladder);
    }

    return ladder;
};

const ageOf = (stamp, at) => {
    const parsed = Date.parse(`${String(stamp).replace(' ', 'T')}Z`);

    return Number.isFinite(parsed) ? Math.max(0, at - parsed) : 0;
};

const updateInProgress = (at) => {
    try {
        const attempt = JSON.parse(getSetting('update:last_attempt') || 'null');

        return Boolean(attempt?.at) && at - Number(attempt.at) < UPDATE_PAUSE_MS;
    } catch {
        return false;
    }
};

const oddConnection = (health) => {
    const nodes = health.nodes ?? {};
    const messages = Number(nodes.message ?? 0) + Number(nodes.notification ?? 0);
    const others = Number(nodes.ack ?? 0) + Number(nodes.receipt ?? 0) + Number(nodes.presence ?? 0) + Number(nodes.iq ?? 0) + Number(nodes.ib ?? 0);

    return messages === 0 && others > 0;
};

const triggerOf = (session, at) => {
    const health = healthOf(session);
    if (!health.connected) return null;
    if (Number(health.pendingCustomers ?? 0) >= MIN_PENDING_CUSTOMER_DECRYPTS) {
        return { kind: 'dekrip', text: `${health.pendingCustomers} pesan pelanggan gagal dibuka` };
    }
    const refused = recentLibraryRejections(at);
    if (refused >= MIN_REFUSED_RETRIES) {
        return { kind: 'bad-request', text: `WhatsApp menolak permintaan kirim ulang pesan ${refused} kali dalam 10 menit` };
    }
    const openedAt = health.connectedAt ?? health.startedAt ?? null;
    const lastFrame = Math.max(health.lastNodeAt ?? 0, openedAt ?? 0) || null;
    if (lastFrame !== null && at - lastFrame >= SILENT_FRAME_MS) {
        return { kind: 'frame', text: `tidak ada frame dari WhatsApp ${Math.max(1, Math.round((at - lastFrame) / 60000))} menit` };
    }
    const lastMessage = Math.max(health.lastMessageNodeAt ?? 0, openedAt ?? 0) || null;
    if (isBotActive(new Date(at)) && lastMessage !== null && at - lastMessage >= SILENT_MESSAGE_MS && oddConnection(health)) {
        return { kind: 'diam', text: `tidak ada pesan masuk ${Math.max(1, Math.round((at - lastMessage) / 60000))} menit` };
    }

    const lastCustomer = Date.parse(health.lastCustomerAt ?? '');
    const customerGap = at - lastCustomer;
    if (isBotActive(new Date(at)) && Number.isFinite(lastCustomer) && customerGap >= SILENT_CUSTOMER_MS && customerGap <= SILENT_CUSTOMER_MAX_MS) {
        return { kind: 'pelanggan-diam', text: `tidak ada pesan pelanggan ${Math.round(customerGap / 60000)} menit padahal sebelumnya ada, mungkin bot tuli diam-diam` };
    }

    return null;
};

const keyEvidence = (session) => {
    try {
        return typeof session.keySummary === 'function' ? session.keySummary() : null;
    } catch {
        return null;
    }
};

const stepLiveness = async (session, log) => {
    const socket = session.socket;
    if (!socket || typeof socket.query !== 'function') return { ok: false, reason: 'tidak ada soket' };
    const before = healthOf(session).lastNodeAt;
    try {
        await withDeadline(() => socket.query({
            tag: 'iq',
            attrs: { id: socket.generateMessageTag?.() ?? `uji-${state.now()}`, to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
            content: [{ tag: 'ping', attrs: {} }],
        }), LIVENESS_MS, 'uji hidup WhatsApp');
    } catch (error) {
        (session.log ?? log).info({ err: error.message }, 'uji hidup sambungan tidak dijawab');

        return { ok: false, reason: error.message };
    }
    const after = healthOf(session).lastNodeAt;
    const flowing = after !== null && (before === null || after > before);
    if (!flowing) return { ok: false, reason: 'query dijawab tetapi tidak ada frame baru' };

    return { ok: true, reason: 'sambungan hidup kembali' };
};

const stepPreKeys = async (session, log) => {
    const socket = session.socket;
    if (!socket) return { ok: false, reason: 'tidak ada soket' };
    const result = await ensurePreKeys({ socket, log: session.log ?? log });

    return { ok: Boolean(result?.ok), reason: result?.ok ? `kunci sekali pakai ${result.count}` : result?.error ?? 'gagal memeriksa kunci sekali pakai', detail: result };
};

async function waitForQueue(session) {
    const started = state.now();
    while (pendingDeliveries(session.key).length) {
        if (state.now() - started >= QUEUE_WAIT_MS) return false;
        await sleep(2000);
    }

    return true;
}

const stepRefresh = async (session, log) => {
    const empty = await waitForQueue(session);
    if (!empty) return { ok: false, skipped: true, reason: 'antrean balasan masih berjalan' };
    const refreshed = typeof session.refreshConnection === 'function'
        ? session.refreshConnection('Pemulihan sambungan: menyegarkan soket tanpa menghapus kredensial')
        : false;

    return { ok: Boolean(refreshed), reason: refreshed ? 'soket disegarkan dengan versi WhatsApp Web terbaru' : 'tidak bisa menyegarkan sambungan' };
};

function warnStuck(session, at, log, trigger, ladder) {
    const health = healthOf(session);
    const network = networkStatus();
    const evidence = {
        pemicu: trigger.text,
        internet: network.internet,
        kesimpulanJaringan: network.kesimpulan,
        jamKomputer: network.clock?.text ?? null,
        versiWhatsApp: health.version,
        frame: health.nodes,
        frameTerakhir: health.lastNodeAt,
        pesanTerakhir: health.lastMessageNodeAt,
        kunciSekaliPakai: health.prekeys,
        kodePutus: health.lastStatusCode,
        errorTerakhir: health.lastError,
        penyegaran: ladder.step3.length,
        sejak: iso(ladder.step3[0] ?? at),
    };
    (session.log ?? log).error(evidence, 'sambungan bot tidak pulih setelah tiga kali penyegaran; perlu diperiksa');
    const text = `Bot sudah mencoba memperbaiki sambungan WhatsApp sendiri tiga kali dalam dua jam, tetapi pesan dari WhatsApp tetap belum masuk. Bukti: internet ${network.internet}, ${network.kesimpulan}, ${network.clock?.text ?? 'jam komputer belum dibandingkan'}, versi WhatsApp Web ${health.version ?? 'tidak diketahui'}. Mohon cek Wi-Fi atau kabel dan jam komputer di PC toko, lalu tekan "Nyalakan ulang bot" di Pengaturan. Jangan lepas perangkat atau scan ulang; chat dan data toko tetap tersimpan.`;
    if (queueHealWarning(text, at)) log.info({ penyegaran: ladder.step3.length, jam: shopClock(at) }, 'pemilik dikabari: sambungan bot tidak pulih sendiri');
}

async function stepForSession(session, at, log) {
    const health = healthOf(session);
    if (!health.connected) return null;
    const ladder = ladderOf(health.key ?? session.key);
    const trigger = triggerOf(session, at);

    if (!trigger) {
        ladder.warnedAt = null;
        if (ladder.step > 0) {
            healed(`Sambungan WhatsApp pulih setelah ${ladder.step} langkah pemulihan`, 'otomatis');
            (session.log ?? log).info({ langkah: ladder.step }, 'sambungan WhatsApp pulih setelah langkah pemulihan');
            ladder.step = 0;
            ladder.step3 = [];
            ladder.lastStepAt = null;
        }

        return null;
    }

    if (trigger.kind === 'pelanggan-diam' && ladder.step3.length >= 1) return null;

    const gap = ladder.warnedAt ? WARNED_RETRY_MS : STEP_GAP_MS;
    if (ladder.lastStepAt !== null && at - ladder.lastStepAt < gap) return null;

    state.steps = state.steps.filter((stamp) => at - stamp < 3600000);
    if (state.steps.length >= MAX_STEPS_HOUR) {
        if (state.limitLoggedAt === null || at - state.limitLoggedAt >= 3600000) {
            state.limitLoggedAt = at;
            (session.log ?? log).info({ batas: MAX_STEPS_HOUR }, `pemulihan sambungan dibatasi ${MAX_STEPS_HOUR} langkah per jam`);
        }

        return null;
    }

    if (!ladder.warnedAt && ladder.step === 3 && ladder.step3.length >= STEP3_LIMIT) {
        ladder.warnedAt = at;
        warnStuck(session, at, log, trigger, ladder);

        return { step: 4, warned: true };
    }

    const firstStep = trigger.kind === 'bad-request' ? 1 : 0;
    const number = ladder.step >= 3 ? 3 : Math.max(ladder.step, firstStep) + 1;
    ladder.lastStepAt = at;
    state.steps.push(at);
    if (number === 3) ladder.step3 = [...ladder.step3, at].filter((stamp) => at - stamp < STEP3_WINDOW_MS);
    (session.log ?? log).info(
        { langkah: number, pemicu: trigger.text, frame: health.nodes, versi: health.version, jaringan: lastNetworkText(), kunci: keyEvidence(session) },
        `pemulihan sambungan langkah ${number}`,
    );
    const result = number === 1
        ? await stepLiveness(session, log)
        : number === 2
            ? await stepPreKeys(session, log)
            : await stepRefresh(session, log);

    if (result.skipped) {
        state.steps.pop();
        if (number === 3) ladder.step3 = ladder.step3.filter((stamp) => stamp !== at);

        return { step: number, skipped: true, reason: result.reason };
    }
    (session.log ?? log).info(
        { langkah: number, hasil: result.ok ? 'berhasil' : 'belum berhasil', alasan: result.reason, jaringan: lastNetworkText() },
        `pemulihan sambungan langkah ${number} ${result.ok ? 'berhasil' : 'belum berhasil'}`,
    );
    healed(
        `Pemulihan sambungan langkah ${number} ${result.ok ? 'berhasil' : 'belum berhasil'}: ${trigger.text}`,
        `jaringan: ${lastNetworkText()}; hasil: ${result.reason}`,
    );
    if (number === 1 && result.ok) {
        healed('pulih sendiri: sambungan hidup kembali', 'otomatis');
        (session.log ?? log).info({ pemicu: trigger.text }, 'pulih sendiri: sambungan hidup kembali');
        ladder.step = 0;
        ladder.step3 = [];
        ladder.lastStepAt = null;

        return { step: 1, ok: true };
    }
    ladder.step = Math.max(ladder.step, number);

    return { step: number, ok: Boolean(result.ok), reason: result.reason };
}

export async function selfHealTick({ manager = null, bot = null, sessions = null, at = state.now(), log = healLog, network = null, paused = false } = {}) {
    if (paused || state.paused) return { paused: true, steps: [] };
    if (updateInProgress(at)) return { paused: true, steps: [] };
    if (state.running) return { running: true, steps: [] };
    state.running = true;
    try {
        const list = sessions ?? sessionsOf(manager);
        const snapshot = network ?? lastNetwork();
        if (snapshot && snapshot.internet === false) {
            if (!state.waitingInternet) {
                state.waitingInternet = { since: at };
                for (const session of list) {
                    (session.log ?? log).warn({ quiet: true, internet: 'tidak ada', jaringan: networkStatus().kesimpulan, sejak: shopClock(at) }, 'menunggu internet: pemulihan sambungan ditunda sampai internet kembali');
                }
            }

            return { waiting: true, steps: [] };
        }
        if (state.waitingInternet) {
            const offlineSince = snapshot?.offlineSince ? Date.parse(snapshot.offlineSince) : null;
            const seconds = offlineSince ? Math.max(0, Math.round((at - offlineSince) / 1000)) : Math.max(0, Math.round((at - state.waitingInternet.since) / 1000));
            healed(`Internet kembali setelah putus ${seconds} detik; pemulihan sambungan dilanjutkan`, 'otomatis');
            log.info({ pulihSetelahDetik: seconds, jaringan: networkStatus().kesimpulan }, `internet kembali setelah putus ${seconds} detik`);
            state.waitingInternet = null;
        }
        const steps = [];
        for (const session of list) {
            const result = await stepForSession(session, at, log);
            if (result) steps.push(result);
        }

        return { steps, waiting: false };
    } finally {
        state.running = false;
    }
}

export async function healthTick({ manager = null, bot = null, sessions = null, at = state.now(), log = healLog } = {}) {
    if (updateInProgress(at)) return { paused: true, results: [] };
    const results = [];
    for (const session of sessions ?? sessionsOf(manager)) {
        if (session.state !== 'connected') continue;
        const stuck = pendingDeliveries(session.key).filter((row) => ageOf(row.created_at, at) >= STUCK_QUEUE_MS);
        if (!stuck.length || !isBotActive(new Date(at)) || typeof bot?.flushPending !== 'function') continue;
        try {
            await bot.flushPending(session.key, session);
            const minutes = Math.round(ageOf(stuck[0].created_at, at) / 60000);
            healed(`Antrean balasan macet ${minutes} menit dikirim ulang (${stuck.length} pesan)`, 'otomatis');
            (session.log ?? log).info({ antrean: stuck.length, macetMenit: minutes }, 'antrean balasan macet, dikirim ulang');
            results.push({ kind: 'antrean', count: stuck.length });
        } catch (error) {
            (session.log ?? log).info({ err: error.message, antrean: stuck.length }, 'antrean balasan macet belum bisa dikirim ulang');
        }
    }
    const lag = await eventLoopLag();
    state.lastLagMs = Math.round(lag);
    state.lastHealthAt = at;
    if (state.lastLagMs > LAG_WARN_MS) log.warn({ quiet: true, lagMs: state.lastLagMs }, `komputer lambat: event loop tertahan ${state.lastLagMs} ms`);
    const keyState = keyStatus()[0]?.state ?? null;
    if (keyState !== state.lastKeyState) {
        state.lastKeyState = keyState;
        if (keyState && keyState !== 'siap') log.info({ kunci: keyState }, `pemeriksaan kesehatan: kunci AI ${keyState}`);
    }

    return { results, lagMs: state.lastLagMs };
}

export function startSelfHeal({ manager, bot, log = healLog, shouldPause = () => false } = {}) {
    if (state.timer) return stopSelfHeal;
    const tick = () => {
        selfHealTick({ manager, bot, log, paused: shouldPause() }).catch((error) => log.info({ err: error.message }, 'pemulihan sambungan terhenti'));
    };
    const health = () => {
        healthTick({ manager, bot, log }).catch((error) => log.info({ err: error.message }, 'pemeriksaan kesehatan terhenti'));
    };
    state.first = setTimeout(tick, 20000);
    state.timer = setInterval(tick, TICK_MS);
    state.healthFirst = setTimeout(health, 60000);
    state.healthTimer = setInterval(health, HEALTH_MS);
    for (const timer of [state.first, state.timer, state.healthFirst, state.healthTimer]) timer.unref?.();

    return stopSelfHeal;
}

export function stopSelfHeal() {
    clearTimeout(state.first);
    clearInterval(state.timer);
    clearTimeout(state.healthFirst);
    clearInterval(state.healthTimer);
    state.first = null;
    state.timer = null;
    state.healthFirst = null;
    state.healthTimer = null;
}

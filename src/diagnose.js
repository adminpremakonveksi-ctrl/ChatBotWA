import fs from 'node:fs';
import path from 'node:path';

import { currentKey, keyStatus } from './ai-keys.js';
import { config, root } from './config.js';
import { all } from './db.js';
import { logger } from './logger.js';
import { ADAPTER_TIMEOUT_MS, readAdapters, networkStatus, probeNetwork } from './net-probe.js';
import { ensurePreKeys } from './prekeys.js';
import { updateStatus } from './update-check.js';
import { pendingDeliveries } from './delivery.js';
import { incomingRows } from './inbox.js';
import { lastBeat } from './run-state.js';
import { relinkSummary } from './relink-log.js';
import { isBotActive, localClock } from './bot/schedule.js';

export const DIAGNOSE_HEADER = 'TES DIAGNOSIS';
export const CHECK_LIMIT_MS = 10000;

const withLimit = (work, ms = CHECK_LIMIT_MS) => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ timeout: true });
    }, ms);
    timer.unref?.();
    Promise.resolve().then(work).then(
        (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ value });
        },
        (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ error });
        },
    );
});

const timeoutText = (label, ms = CHECK_LIMIT_MS) => `${label} belum selesai dalam ${Math.round(ms / 1000)} detik`;

const megabytes = (bytes) => Math.round((bytes / 1048576) * 10) / 10;

const logsOf = (dir) => {
    try {
        return fs.readdirSync(dir)
            .filter((name) => /^bot\.log$|^bot\.old\d*\.log$|^bot-\d{4}-\d{2}-\d{2}\.log$|^kejadian-/.test(name))
            .map((name) => {
                const stat = fs.statSync(path.join(dir, name));

                return { nama: name, mb: megabytes(stat.size), umurJam: Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 3600000)) };
            });
    } catch (error) {
        return { error: error.code ?? error.message };
    }
};

const diskOf = () => {
    try {
        const stat = fs.statfsSync(config.logsDir);

        return { bebasMb: megabytes(stat.bavail * stat.bsize), totalMb: megabytes(stat.blocks * stat.bsize) };
    } catch (error) {
        return { error: error.code ?? error.message };
    }
};

const queueOf = () => {
    const keys = all('SELECT "key" FROM wa_sessions').map((row) => row.key);
    const count = (list) => list.reduce((sum, key) => sum + pendingDeliveries(key).length, 0);
    const incoming = (list) => list.reduce((sum, key) => sum + incomingRows(key).length, 0);

    return { keluar: count(keys), masuk: incoming(keys), sesi: keys.length };
};

const verdict = (ok, detail, code = null) => ({ status: ok ? 'ok' : 'gagal', detail, kode: code });

export async function diagnose({
    manager = null,
    probe = probeNetwork,
    adapters = readAdapters,
    prekeys = ensurePreKeys,
    now = () => new Date(),
    log = logger,
    dir = config.logsDir,
    limitMs = CHECK_LIMIT_MS,
    adapterLimitMs = limitMs === CHECK_LIMIT_MS ? ADAPTER_TIMEOUT_MS + 5000 : limitMs,
} = {}) {
    const session = manager?.list?.()[0] ?? null;
    const liveSocket = session?.key && manager?.get ? manager.get(session.key)?.socket ?? null : session?.socket ?? null;
    const checks = {};

    const probeResult = await withLimit(() => probe({ log }), limitMs);

    if (probeResult.timeout) {
        checks.jaringan = verdict(false, timeoutText('pemeriksaan jaringan', limitMs), 'belum selesai');
        checks.jam = verdict(false, 'jam tidak bisa dibandingkan', 'belum selesai');
    } else if (probeResult.error) {
        checks.jaringan = verdict(false, 'pemeriksaan jaringan gagal', probeResult.error.code ?? probeResult.error.message);
        checks.jam = verdict(false, 'jam tidak bisa dibandingkan', probeResult.error.code ?? probeResult.error.message);
    } else {
        const snapshot = probeResult.value;
        checks.jaringan = verdict(Boolean(snapshot?.internet), snapshot
            ? `internet ${snapshot.internet ? 'ada' : 'tidak ada'}, WhatsApp ${snapshot.whatsapp ? 'terjangkau' : 'tidak'}, AI ${snapshot.ai ? 'terjangkau' : 'tidak'}`
            : 'pemeriksaan jaringan tidak memberi hasil');
        checks.jam = verdict(snapshot?.skewSeconds === null || snapshot?.skewSeconds === undefined ? false : Math.abs(snapshot.skewSeconds) <= 60,
            snapshot?.skewSeconds === null || snapshot?.skewSeconds === undefined ? 'selisih jam belum bisa dibandingkan' : `selisih ${snapshot.skewSeconds} detik`);
    }

    const adapterResult = await withLimit(() => adapters(), adapterLimitMs);

    if (adapterResult.timeout) {
        checks.adaptor = verdict(false, timeoutText('pembacaan adaptor jaringan', adapterLimitMs), 'belum selesai');
    } else if (adapterResult.error) {
        checks.adaptor = verdict(false, 'adaptor jaringan tidak terbaca', adapterResult.error.code ?? adapterResult.error.message);
    } else {
        const adapter = adapterResult.value;
        checks.adaptor = adapter?.ok
            ? verdict(true, `${adapter.items.length} adaptor terbaca`)
            : verdict(false, 'adaptor jaringan tidak terbaca', adapter?.code ?? null);
    }

    const logs = logsOf(dir);
    checks.log = Array.isArray(logs)
        ? verdict(true, logs.length
            ? `${logs.length} berkas log, terbesar ${Math.max(0, ...logs.map((item) => item.mb))} MB, termuda ${Math.min(...logs.map((item) => item.umurJam))} jam, tertua ${Math.max(...logs.map((item) => item.umurJam))} jam`
            : 'belum ada berkas log')
        : verdict(false, 'folder log tidak terbaca', logs?.error ?? null);

    const disk = diskOf();
    checks.disk = disk.error ? verdict(false, 'ruang disk tidak terbaca', disk.error) : verdict(disk.bebasMb > 200, `ruang bebas ${disk.bebasMb} MB dari ${disk.totalMb} MB`);

    checks.versi = verdict(true, `terpasang ${updateStatus().installed ?? 'tidak diketahui'}, terbaru ${updateStatus().latest ?? 'belum dicek'}`);
    const key = keyStatus()[0];
    checks.kunciAi = verdict(Boolean(currentKey()) && key.state !== 'habis' && key.state !== 'ditolak',
        currentKey() ? `kunci terpasang, keadaan ${key.state}` : 'kunci AI belum diisi', key.status ?? null);

    const prekeyResult = await withLimit(() => (liveSocket ? prekeys({ socket: liveSocket, log }) : { ok: false, skipped: 'belum tersambung' }), limitMs);

    if (prekeyResult.timeout) {
        checks.kunciSekaliPakai = verdict(false, timeoutText('pemeriksaan kunci sekali pakai', limitMs), 'belum selesai');
    } else if (prekeyResult.error) {
        checks.kunciSekaliPakai = verdict(false, 'kunci sekali pakai belum bisa diperiksa', prekeyResult.error.code ?? prekeyResult.error.message);
    } else {
        const prekey = prekeyResult.value;
        checks.kunciSekaliPakai = verdict(Boolean(prekey?.ok), prekey?.ok ? `tersisa ${prekey.count ?? 'tidak diketahui'} di server` : 'kunci sekali pakai belum bisa diperiksa', prekey?.error ?? prekey?.skipped ?? null);
    }

    try {
        const queue = queueOf();
        checks.antrean = verdict(true, `antrean keluar ${queue.keluar}, antrean masuk ${queue.masuk}, ${queue.sesi} sesi`);
    } catch (error) {
        checks.antrean = verdict(false, 'antrean tidak terbaca', error.code ?? error.message);
    }

    const update = updateStatus();
    checks.pembaruan = verdict(!update.available,
        `pembaruan otomatis ${config.update.auto ? 'nyala' : 'mati'}, ${update.available ? `ada versi baru ${update.latest}` : 'versi terpasang sama dengan yang terbaru'}`,
        update.error ?? null);

    const beat = lastBeat();
    const network = networkStatus();
    const relink = relinkSummary(7);
    const at = now();

    log.info(
        {
            pada: at.toISOString(),
            jamToko: localClock(at, config.bot.timezone),
            botAktif: isBotActive(at),
            hasil: checks,
            sambungan: session ? { keadaan: session.state, nomor: session.phoneNumber ?? null } : null,
            jaringan: { kesimpulan: network.kesimpulan, sejak: network.since },
            tautan7Hari: relink,
            denyutTerakhir: beat?.pada ?? null,
            folder: root,
        },
        `${DIAGNOSE_HEADER}: ${Object.entries(checks).map(([name, item]) => `${name} ${item.status}${item.kode ? ` (${item.kode})` : ''}`).join(', ')}`,
    );

    return {
        at: at.toISOString(),
        checks,
        summary: summaryOf(checks),
        headline: headlineOf(checks, session?.state === 'connected'),
        sambungan: session ? { keadaan: session.state, nomor: session.phoneNumber ?? null } : null,
        jaringan: { kesimpulan: network.kesimpulan },
    };
}

const PLAIN = {
    jaringan: 'Internet dan sambungan WhatsApp',
    jam: 'Jam komputer',
    adaptor: 'Jaringan Wi-Fi atau kabel',
    log: 'Berkas catatan',
    disk: 'Ruang disk',
    versi: 'Versi bot',
    kunciAi: 'Kunci AI',
    kunciSekaliPakai: 'Kunci WhatsApp',
    antrean: 'Antrean pesan',
    pembaruan: 'Pembaruan',
};

export function summaryOf(checks) {
    return Object.entries(checks).map(([name, item]) => ({
        nama: PLAIN[name] ?? name,
        status: item.status,
        kalimat: item.status === 'ok' ? `${PLAIN[name] ?? name}: baik` : `${PLAIN[name] ?? name}: perlu dicek — ${item.detail}`,
        kode: item.kode ?? null,
    }));
}

const BLOCKERS = [
    ['sambungan', 'Nomor WhatsApp belum tersambung ke bot. Buka halaman Ringkasan, lalu scan QR dari HP (Perangkat Tertaut, Tautkan Perangkat).'],
    ['jaringan', 'Internet di komputer ini bermasalah atau WhatsApp tidak terjangkau. Cek kabel atau Wi-Fi, lalu coba lagi.'],
    ['kunciAi', 'Kunci AI bermasalah, jadi bot belum bisa menjawab. Buka Atur AI dan periksa kunci serta saldonya.'],
    ['antrean', 'Antrean pesan tidak terbaca. Nyalakan ulang bot dari Pengaturan, lalu coba lagi.'],
];

const NOTES = [
    ['jam', 'Jam komputer tidak cocok. Betulkan jam dan tanggal komputer.'],
    ['disk', 'Ruang disk hampir habis. Kosongkan sebagian ruang di komputer.'],
    ['log', 'Berkas catatan tidak terbaca. Kabari developer.'],
    ['kunciSekaliPakai', 'Pemeriksaan kunci WhatsApp belum berhasil. Kabari developer bila pelanggan tidak mendapat balasan.'],
];

export function headlineOf(checks, connected) {
    const failed = (name) => (name === 'sambungan' ? !connected : checks[name]?.status !== 'ok');
    const blockers = BLOCKERS.filter(([name]) => failed(name)).map(([, text]) => text);
    const notes = NOTES.filter(([name]) => checks[name] && checks[name].status !== 'ok').map(([, text]) => text);

    return blockers.length
        ? { aman: false, judul: 'Belum aman. Bot belum bisa membalas pelanggan.', langkah: blockers, catatan: notes }
        : { aman: true, judul: 'Sudah aman. Bot tersambung dan bisa membalas pelanggan.', langkah: [], catatan: notes };
}

import { currentKey, keyStatus } from './ai-keys.js';
import { config } from './config.js';
import { lastOllamaCall, ollamaEnabled } from './bot/classify-ollama.js';
import { isLocalHost } from './local-ai.js';
import { meaningOf } from './errors.js';
import { updateStatus } from './update-check.js';


const NET_TIMEOUT_MS = 8000;
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const CACHE_MS = 60 * 1000;

let cached = null;

const check = (key, title, ok, detail, fix = '', raw = '') => ({ key, title, ok, detail, fix, raw });

async function internet(fetchImpl) {
    const started = Date.now();
    try {
        const response = await fetchImpl('https://web.whatsapp.com/', { method: 'HEAD', signal: AbortSignal.timeout(NET_TIMEOUT_MS) });

        return { ok: true, ms: Date.now() - started, serverTime: Date.parse(response.headers.get('date') ?? '') || null };
    } catch (error) {
        return { ok: false, error: error.message };
    }
}

function whatsapp(main) {
    const raw = main?.lastError ?? '';
    if (!main) return check('wa', 'Nomor WhatsApp tersambung', false, 'Belum ada nomor.', 'Tambahkan nomor dan scan QR di kartu WhatsApp.');
    if (main.connected && main.healing?.needsRelink) {
        return check('wa', 'Nomor WhatsApp tersambung', false,
            `Tersambung (+${main.phoneNumber ?? ''}), tapi pemulihan pesan HP utama belum berhasil.`,
            'Periksa koneksi HP dan detail perangkat. Jangan lepas perangkat admin. Scan ulang (kunci baru) menjadi pilihan terakhir setelah pemeriksaan.');
    }
    if (main.connected && main.healing?.selfCopies) {
        return check('wa', 'Nomor WhatsApp tersambung', false,
            `Tersambung (+${main.phoneNumber ?? ''}), tapi ada ${main.healing.selfCopies} pesan yang dikirim atas nama perangkat bot ini sendiri dan tidak bisa dibuka.`,
            'Periksa apakah ini pesan kiriman ulang atau konflik sesi. Nomor perangkat yang sama belum membuktikan ada salinan bot lain; jangan langsung scan ulang.');
    }
    const others = Object.keys(main.healing?.otherDevices ?? {});
    if (main.connected && others.length) {
        return check('wa', 'Nomor WhatsApp tersambung', true,
            `+${main.phoneNumber ?? ''} · pesan dari perangkat tertaut lain (nomor perangkat ${others.join(', ')}) belum bisa dibuka bot. Pertahankan perangkat CS; chat terkait ditahan untuk mencegah balasan tumpang tindih.`);
    }
    if (main.connected && main.healing?.selfHealing) {
        return check('wa', 'Nomor WhatsApp tersambung', true, `+${main.phoneNumber ?? ''} · memperbaiki sendiri sambungan enkripsi dengan HP toko (tidak perlu apa-apa)`);
    }
    if (main.connected) return check('wa', 'Nomor WhatsApp tersambung', true, `+${main.phoneNumber ?? ''}`);
    const fixes = {
        qr: 'Buka WhatsApp Business di HP toko > Perangkat tertaut > Tautkan perangkat, lalu scan QR di kartu WhatsApp.',
        logged_out: 'Perangkat ini dilepas dari HP. Scan QR lagi di kartu WhatsApp.',
        replaced: 'Nomor ini dipakai bot lain (PC lain / jendela kedua). Matikan yang lain, lalu klik "Sambungkan lagi" di kartu WhatsApp.',
        connecting: 'Sedang menyambung, tunggu sebentar.',
    };

    return check('wa', 'Nomor WhatsApp tersambung', false,
        main.state === 'connecting' ? 'Sedang menyambung…' : `Status: ${main.state}`,
        fixes[main.state] ?? meaningOf(raw) ?? 'Cek internet PC ini; bot menyambung ulang sendiri.', raw);
}

async function localAi(fetchImpl) {
    const title = 'AI bisa menjawab';
    const started = Date.now();
    let tags;

    try {
        const response = await fetchImpl(`${config.ollama.host}/api/tags`, { signal: AbortSignal.timeout(NET_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
        tags = await response.json();
    } catch (error) {
        return check('ai', title, false, `AI lokal tidak jalan di ${config.ollama.host}, jadi bot diam untuk pesan pelanggan.`,
            '1) Klik Update ChatBot Prema: update menyalakan dan memeriksa Ollama lokal. 2) Atau buka aplikasi Ollama dari menu Start. 3) Sementara itu, balas pelanggan lewat WhatsApp Business di HP.', error.message);
    }

    const names = (tags?.models ?? []).map((model) => String(model.name));
    const wanted = String(config.ollama.model);
    if (!names.some((name) => name === wanted || name === `${wanted}:latest`)) {
        return check('ai', title, false, `Ollama lokal jalan, tetapi model ${wanted} belum diunduh.`, 'Klik Update ChatBot Prema: update mengunduh modelnya. Atau ganti nama model di Atur AI.');
    }

    const last = lastOllamaCall();
    if (last && !last.ok) return check('ai', title, false, 'AI lokal terjangkau, tetapi jawaban terakhir gagal.', meaningOf(last.error) ?? '', last.error);

    const limit = Math.round(config.ollama.timeoutMs / 1000);
    const base = last ? `jawaban terakhir ${(last.ms / 1000).toFixed(1)} detik (batas ${limit} detik)` : `server terjangkau (${Date.now() - started} ms), batas ${limit} detik`;

    return check('ai', title, true, `AI lokal (gratis) · model ${wanted} · ${base}`);
}

async function ai(fetchImpl) {
    const title = 'AI bisa menjawab';
    if (isLocalHost() && config.ollama.hostSet) return localAi(fetchImpl);
    if (!ollamaEnabled()) {
        return check('ai', title, false, 'Kunci AI belum diisi: setelah sapaan bot diam.', 'Isi kunci di Atur AI.');
    }
    const filled = keyStatus().filter((entry) => entry.state !== 'kosong');
    const resting = filled.filter((entry) => entry.state === 'habis' || entry.state === 'ditolak');
    if (filled.length && resting.length === filled.length) {
        return check('ai', title, false, `Semua ${filled.length} kunci AI sedang habis jatah atau ditolak, jadi bot diam untuk pesan pelanggan.`,
            '1) Buka Atur AI dan lihat status tiap kunci. 2) Tambahkan kunci Ollama lain (sampai 4 kunci) atau upgrade paket. 3) Jatah pulih sendiri dan bot mencoba lagi otomatis. 4) Sementara itu, balas pelanggan lewat WhatsApp Business di HP.');
    }
    const key = currentKey();
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const started = Date.now();
    try {
        const response = await fetchImpl(`${config.ollama.host}/api/tags`, { headers, signal: AbortSignal.timeout(NET_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
    } catch (error) {
        return check('ai', title, false, `Server AI (${config.ollama.host}) tidak terjangkau.`, meaningOf(error.message) ?? 'Cek internet PC ini.', error.message);
    }
    const ms = Date.now() - started;
    const last = lastOllamaCall();
    const limit = Math.round(config.ollama.timeoutMs / 1000);
    if (last && !last.ok) {
        return check('ai', title, false, `Server AI terjangkau (${ms} ms), tapi jawaban terakhir gagal.`, meaningOf(last.error) ?? '', last.error);
    }

    const clock = (iso) => new Date(iso).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: config.bot.timezone });
    const keys = filled.length > 1
        ? ` · ${filled.length} kunci${resting.length ? `, ${resting.map((entry) => `kunci ${entry.slot} ${entry.state} sampai ${clock(entry.until)}`).join(', ')}` : ''}`
        : '';
    const base = last ? `jawaban terakhir ${(last.ms / 1000).toFixed(1)} detik (batas ${limit} detik)` : `server terjangkau (${ms} ms), batas ${limit} detik`;

    return check('ai', title, true, `${base}${keys}`);
}

function version() {
    const up = updateStatus();
    if (up.available) {
        return check('versi', 'Bot versi terbaru', false, `terpasang ${up.installed}, terbaru ${up.latest}`, 'Tutup jendela bot, lalu klik "Mulai ChatBot Prema": pembaruan dipasang otomatis, data dan chat tidak hilang.');
    }

    return check('versi', 'Bot versi terbaru', true, up.latest ? `versi ${up.installed}` : up.error ? `belum bisa dicek (${up.error})` : 'dicek otomatis tiap beberapa jam');
}

export async function startupChecks({ manager, fresh = false, fetchImpl = fetch, now = Date.now } = {}) {
    if (!fresh && cached && now() - cached.at < CACHE_MS) return cached.result;

    const [net, aiCheck] = await Promise.all([internet(fetchImpl), config.bot.mode === 'ai' ? ai(fetchImpl) : null]);
    const checks = [
        net.ok
            ? check('internet', 'Internet tersambung', true, `WhatsApp terjangkau (${net.ms} ms)`)
            : check('internet', 'Internet tersambung', false, 'PC ini tidak bisa menjangkau WhatsApp.', 'Cek Wi-Fi atau kabel LAN, pastikan modem nyala dan kuota ada. Bot jalan lagi sendiri begitu internet kembali.', net.error),
    ];
    if (net.ok && net.serverTime) {
        const skew = now() - net.serverTime;
        checks.push(Math.abs(skew) > CLOCK_SKEW_MS
            ? check('jam', 'Jam PC benar', false, `Jam PC ${skew > 0 ? 'lebih cepat' : 'lebih lambat'} ${Math.round(Math.abs(skew) / 60000)} menit.`, 'Windows: Settings > Time & language > Date & time > nyalakan "Set time automatically", lalu klik "Sync now". Jam salah membuat WhatsApp gagal tersambung dan jam jaga bot meleset.')
            : check('jam', 'Jam PC benar', true, 'sesuai jam internet'));
    }
    checks.push(whatsapp(manager?.list?.()[0]));
    if (aiCheck) checks.push(aiCheck);
    checks.push(version());

    const result = { ready: checks.every((c) => c.ok), checkedAt: new Date(now()).toISOString(), checks };
    cached = { at: now(), result };

    return result;
}

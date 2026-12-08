import { all, now, run } from './db.js';
import { logger } from './logger.js';
import { quietError } from './quiet-log.js';


const MAX_DETAIL = 500;

export function recordActivity({ source, page = null, action, detail = null }) {
    try {
        run(`INSERT INTO activity_log (at, source, page, action, detail) VALUES (?, ?, ?, ?, ?)`, [
            now(),
            String(source).slice(0, 20),
            page ? String(page).slice(0, 40) : null,
            String(action).slice(0, 200),
            detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, MAX_DETAIL),
        ]);
    } catch (error) {
        quietError(logger, { kind: 'aktivitas', error, message: 'aktivitas tidak tercatat di dashboard' });
    }
}

export function listActivity({ limit = 200, source = null, q = '' } = {}) {
    const where = [];
    const params = [];

    if (source) {
        where.push('source = ?');
        params.push(source);
    }
    if (q) {
        where.push('(action LIKE ? OR detail LIKE ? OR page LIKE ?)');
        params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }

    return all(
        `SELECT id, at, source, page, action, detail FROM activity_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
        [...params, Math.min(Number(limit) || 200, 1000)],
    );
}

export function pruneActivity(days) {
    return run(`DELETE FROM activity_log WHERE at < datetime('now', ?)`, [`-${Number(days)} days`]).changes;
}

const aiKeyWords = (body, change) => {
    if (body?.aiKey1 === undefined) return '';
    const old = change?.key?.lama ?? null;
    const next = change?.key?.baru ?? null;

    return `, kunci API lama ••••${old ?? 'tidak ada'} baru ••••${next ?? 'tidak ada'}`;
};

const ROUTES = [
    [/^PUT \/settings$/, (b) => `Mengubah Pengaturan (${Object.keys(b ?? {}).join(', ')})`],
    [/^PUT \/ai$/, (b, m, change) => `Mengubah pengaturan AI (${Object.keys(b ?? {}).filter((k) => k !== 'aiKey1' && k !== 'key').concat(b?.aiKey1 !== undefined ? ['kunci API'] : b?.key !== undefined ? ['kunci API'] : []).join(', ')})${aiKeyWords(b, change)}`],
    [/^POST \/ai\/test$/, () => 'Tes koneksi AI'],
    [/^PUT \/templates\/([\w-]+)$/, (b, m) => `Mengubah template ${m[1]}`],
    [/^DELETE \/templates\/([\w-]+)$/, (b, m) => `Mengembalikan template ${m[1]} ke naskah asli`],
    [/^POST \/products$/, (b) => `Menambah produk "${b?.name ?? ''}"`],
    [/^PUT \/products\/([\w-]+)$/, (b, m) => `Mengubah produk ${m[1]} (${Object.keys(b ?? {}).join(', ')})`],
    [/^DELETE \/products\/([\w-]+)$/, (b, m) => `Menghapus produk ${m[1]}`],
    [/^POST \/promotions$/, () => 'Menambah promo'],
    [/^PUT \/promotions\/(\d+)$/, (b, m) => `Mengubah promo #${m[1]}`],
    [/^DELETE \/promotions\/(\d+)$/, (b, m) => `Menghapus promo #${m[1]}`],
    [/^PUT \/patterns\/(\d+)$/, (b, m) => `Mengubah pola jawaban #${m[1]} (${Object.keys(b ?? {}).join(', ')})`],
    [/^DELETE \/patterns\/(\d+)$/, (b, m) => `Menghapus pola jawaban #${m[1]}`],
    [/^POST \/patterns\/(\d+)\/reset$/, (b, m) => `Mengembalikan pola #${m[1]} ke bawaan`],
    [/^POST \/patterns\/restore\/([\w-]+)$/, (b, m) => `Memulihkan pola bawaan ${m[1]}`],
    [/^POST \/patterns\/(\d+)\/photos$/, (b, m) => `Mengunggah foto pola #${m[1]}`],
    [/^POST \/keywords$/, (b) => `Mengajarkan kata kunci "${b?.phrase ?? ''}" → ${b?.intent ?? ''}`],
    [/^PUT \/keywords\/(\d+)$/, (b, m) => `Mengubah kata kunci #${m[1]}`],
    [/^DELETE \/keywords\/(\d+)$/, (b, m) => `Menghapus kata kunci #${m[1]}`],
    [/^POST \/words$/, (b) => `Menambah kata "${b?.word ?? ''}" ke kamus ${b?.list ?? ''}`],
    [/^PUT \/words\/(\d+)$/, (b, m) => `Mengubah kata kamus #${m[1]}`],
    [/^DELETE \/words\/(\d+)$/, (b, m) => `Menghapus kata kamus #${m[1]}`],
    [/^POST \/unrecognised\/dismiss$/, (b) => (b?.undo ? 'Memulihkan pesan ke Latih bot' : 'Mengabaikan pesan di Latih bot')],
    [/^POST \/media\/([^/]+)$/, (b, m) => `Mengunggah file ke ${decodeURIComponent(m[1])}`],
    [/^PUT \/media\/([^/]+)\/link$/, (b, m) => `Mengubah link ${decodeURIComponent(m[1])}`],
    [/^DELETE \/media\/file$/, () => 'Menghapus file media'],
    [/^POST \/catalog\/sync$/, () => 'Sinkron katalog WhatsApp Business'],
    [/^PUT \/catalog\/([^/]+)$/, (b, m) => `Mengubah pemetaan item katalog ${m[1]}`],
    [/^POST \/conversations\/[^/]+\/[^/]+\/reset$/, () => 'Mengembalikan percakapan ke bot'],
    [/^POST \/conversations\/[^/]+\/[^/]+\/handover$/, () => 'CS mengambil alih percakapan'],
    [/^POST \/simulate$/, (b) => `Coba bot: "${String(b?.text ?? '').slice(0, 80)}"`],
    [/^POST \/simulate\/reset$/, () => 'Coba bot: mulai ulang'],
    [/^POST \/patterns\/test$/, (b) => `Coba kalimat pola: "${String(b?.text ?? '').slice(0, 80)}"`],
    [/^POST \/sessions$/, () => 'Menambah nomor WhatsApp'],
    [/^DELETE \/sessions\/([^/]+)$/, (b, m) => `Menghapus nomor WhatsApp ${m[1]}`],
    [/^POST \/sessions\/([^/]+)\/(connect|disconnect|logout|rescan)$/, (b, m) => `Nomor WhatsApp ${m[1]}: ${{ connect: 'sambungkan', disconnect: 'putuskan', logout: 'lepas perangkat', rescan: 'scan ulang QR' }[m[2]]}`],
    [/^POST \/backup\/now$/, () => 'Backup sekarang'],
    [/^POST \/recap\/test$/, () => 'Kirim rekap uji'],
];

export function describeRequest(method, path, body, change = null) {
    const line = `${method} ${path.split('?')[0]}`;

    for (const [pattern, describe] of ROUTES) {
        const match = line.match(pattern);
        if (match) return describe(body, match, change);
    }

    return line;
}

import { all } from './db.js';

const numericIds = (rows) => rows.map((row) => Number(row.key_id)).filter(Number.isFinite);

export function keyStoreSummary(sessionId, creds = {}) {
    const counts = Object.fromEntries(
        all('SELECT category, COUNT(*) AS n FROM wa_auth_keys WHERE wa_session_id = ? GROUP BY category', [sessionId]).map((row) => [row.category, row.n]),
    );
    const preKeys = numericIds(all(`SELECT key_id FROM wa_auth_keys WHERE wa_session_id = ? AND category = 'pre-key'`, [sessionId]));
    const sessions = all(`SELECT key_id FROM wa_auth_keys WHERE wa_session_id = ? AND category = 'session'`, [sessionId]);
    const lidSessions = sessions.filter((row) => String(row.key_id).includes('_1')).length;

    return {
        perKategori: counts,
        kunciSekaliPakaiTersimpan: preKeys.length,
        nomorKunciTerkecil: preKeys.length ? Math.min(...preKeys) : null,
        nomorKunciTerbesar: preKeys.length ? Math.max(...preKeys) : null,
        nomorKunciBerikutnya: creds.nextPreKeyId ?? null,
        nomorKunciBelumDiunggah: creds.firstUnuploadedPreKeyId ?? null,
        sesiTersimpan: sessions.length,
        sesiLid: lidSessions,
    };
}

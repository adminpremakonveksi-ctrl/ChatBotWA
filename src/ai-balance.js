import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { markKey } from './ai-keys.js';

const clip = (value) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 200);
const safeClip = (value, key) => clip(value).split(key).join('[disamarkan]');
const number = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    return null;
};
const validNumberField = (objectValue, key) => objectValue?.[key] == null || number(objectValue[key]) !== null;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const periodOf = (value) => {
    if (typeof value === 'string') return value;
    if (object(value) && typeof value.from === 'string' && typeof value.until === 'string') return { from: value.from, until: value.until };
    return null;
};
const save = (value) => {
    setSetting('ai:balance_last', JSON.stringify(value));
    return value;
};

export async function checkAiBalance({ fetchImpl = fetch, now = () => new Date() } = {}) {
    const key = config.ollama.apiKey || '';
    if (!key) return save({ ok: false, reason: 'belum_diisi', message: 'Isi kunci API Ollama terlebih dahulu.' });
    let result;
    try {
        const response = await fetchImpl(`${config.ollama.host}/api/balance`, { method: 'GET', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
        const text = await response.text();
        if (response.status === 401 || response.status === 403) {
            markKey(key, response.status, text);
            result = { ok: false, reason: 'ditolak', message: 'Ollama menolak kunci API. Periksa kunci di Atur AI.' };
        } else if (!response.ok) {
            result = { ok: false, reason: 'tidak_dikenal', message: `Ollama menjawab HTTP ${response.status}: ${safeClip(text, key)}` };
        } else {
            let body;
            try { body = JSON.parse(text); } catch { body = null; }
            const includedOk = body?.included == null || (object(body.included) && ['balance_usd', 'allowance_usd'].some((field) => body.included[field] != null) && validNumberField(body.included, 'balance_usd') && validNumberField(body.included, 'allowance_usd'));
            const purchasedOk = body?.purchased == null || (object(body.purchased) && body.purchased.balance_usd != null && validNumberField(body.purchased, 'balance_usd'));
            if (!object(body) || (!body.included && !body.purchased) || !includedOk || !purchasedOk) {
                result = { ok: false, reason: 'tidak_dikenal', message: `Bentuk jawaban saldo tidak dikenali: ${safeClip(text, key)}` };
            } else {
                const included = object(body.included) ? { balanceUsd: number(body.included.balance_usd), allowanceUsd: number(body.included.allowance_usd), period: periodOf(body.included.period) } : null;
                const purchased = object(body.purchased) ? { balanceUsd: number(body.purchased.balance_usd) } : null;
                result = { ok: true, checkedAt: now().toISOString(), included, purchased };
            }
        }
    } catch (error) {
        result = { ok: false, reason: 'jaringan', message: `Saldo tidak dapat dibaca karena koneksi bermasalah: ${safeClip(error.message, key)}` };
    }
    return save(result);
}

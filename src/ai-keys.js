import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { logger } from './logger.js';

const RESULT_KEY = 'ai:key_last';
const clip = (value) => String(value ?? '').slice(0, 200);

export function classifyRefusal(status, message = '') {
    const text = String(message);
    if (status === 401 || status === 403) return 'ditolak';
    if (status === 402 || (status === 429 && /(credits?|quota|allowance|jatah|kuota|kredit)/i.test(text))) return 'habis';
    if (status === 429) return 'sibuk';
    return 'siap';
}

export const hasKeys = () => Boolean(config.ollama.apiKey);
export const currentKey = () => config.ollama.apiKey || '';

export function markKey(key, status, message = '') {
    if (!key || key !== config.ollama.apiKey) return;
    const state = classifyRefusal(status, message);
    let previous = null;
    try { previous = JSON.parse(getSetting(RESULT_KEY) || 'null'); } catch {}
    const answer = { status: Number(status) || null, message: clip(message).split(key).join('[disamarkan]'), state, at: new Date().toISOString() };
    setSetting(RESULT_KEY, JSON.stringify(answer));
    if (previous?.state === state) return;
    if (state === 'habis') logger.warn({ status: answer.status }, 'saldo Ollama habis; bot mencoba lagi sesuai aturan');
    else if (state === 'ditolak') logger.warn({ status: answer.status }, 'kunci AI ditolak Ollama; bot mencoba lagi sesuai aturan');
}

export function keyStatus() {
    if (!config.ollama.apiKey) return [{ slot: 1, state: 'kosong', status: null, message: '' }];
    try {
        const last = JSON.parse(getSetting(RESULT_KEY) || 'null');
        if (last && ['siap', 'habis', 'ditolak', 'sibuk'].includes(last.state)) return [{ slot: 1, state: last.state, status: last.status ?? null, message: clip(last.message) }];
    } catch {}
    return [{ slot: 1, state: 'siap', status: null, message: '' }];
}


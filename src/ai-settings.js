import { currentKey, hasKeys, keyStatus } from './ai-keys.js';
import { config } from './config.js';
import { DEFAULT_ANSWER_PROMPT, DEFAULT_OPENING_PROMPT } from './bot/ai-text.js';
import { DEFAULT_CHAT_EXAMPLES, DEFAULT_CHAT_PROMPT } from './bot/chat.js';
import { getSetting, run, setSetting } from './db.js';


const KEYS = {
    key: 'ai:ollama_key',
    model: 'ai:ollama_model',
    host: 'ai:ollama_host',
    chatPrompt: 'ai:chat_prompt',
    chatExamples: 'ai:chat_examples',
    openingPrompt: 'ai:opening_prompt',
    answerPrompt: 'ai:answer_prompt',
    perCustomer: 'ai:limit_customer',
    total: 'ai:limit_total',
    timeout: 'ai:timeout_s',
    trim: 'ai:trim_knowledge',
    rewrite: 'ai:rewrite',
};

const fromEnv = { ...config.ollama };
export const DEFAULT_CLOUD_MODEL = fromEnv.model;

const fail = (message, statusCode = 422) => {
    throw Object.assign(new Error(message), { statusCode });
};

export function loadAiSettings() {
    const key = getSetting(KEYS.key);
    const model = getSetting(KEYS.model);
    const host = getSetting(KEYS.host);

    config.ollama.apiKey = key || fromEnv.apiKey;
    config.ollama.model = model || fromEnv.model;
    config.ollama.host = host || 'https://ollama.com';
    config.ollama.hostSet = Boolean(host);
    config.ollama.chatPrompt = getSetting(KEYS.chatPrompt) || '';
    config.ollama.chatExamples = getSetting(KEYS.chatExamples) || '';
    config.ollama.openingPrompt = getSetting(KEYS.openingPrompt) || '';
    config.ollama.answerPrompt = getSetting(KEYS.answerPrompt) || '';
    config.ollama.limits = {
        perCustomer: Number(getSetting(KEYS.perCustomer)) || DEFAULT_LIMITS.perCustomer,
        total: Number(getSetting(KEYS.total)) || DEFAULT_LIMITS.total,
    };
    config.ollama.timeoutMs = (Number(getSetting(KEYS.timeout)) || 0) * 1000 || fromEnv.timeoutMs;
    config.ollama.trimKnowledge = getSetting(KEYS.trim) !== '0';
    config.ollama.rewrite = getSetting(KEYS.rewrite) === '1';
}

export const DEFAULT_LIMITS = { perCustomer: 40, total: 60 };

const mask = (key) => (key ? `${'•'.repeat(8)}${key.slice(-4)}` : '');

const keySource = (name, slotKey) => (getSetting(KEYS[name]) ? 'pengaturan' : slotKey ? '.env' : null);

export function aiSettings() {
    const ownKey = getSetting(KEYS.key);

    return {
        enabled: Boolean(hasKeys()),
        keyMasked: mask(config.ollama.apiKey),
        keySource: ownKey ? 'pengaturan' : config.ollama.apiKey ? '.env' : null,
        aiKey1: mask(config.ollama.apiKey),
        keyStatus: keyStatus()[0],
        keyAnswer: (() => { try { return JSON.parse(getSetting('ai:key_last') || 'null'); } catch { return null; } })(),
        model: config.ollama.model,
        host: config.ollama.host,
        hostSet: config.ollama.hostSet,
        chatPrompt: config.ollama.chatPrompt || DEFAULT_CHAT_PROMPT,
        chatPromptChanged: Boolean(config.ollama.chatPrompt || config.ollama.chatExamples),
        chatExamples: config.ollama.chatExamples || DEFAULT_CHAT_EXAMPLES,
        openingPrompt: config.ollama.openingPrompt || DEFAULT_OPENING_PROMPT,
        answerPrompt: config.ollama.answerPrompt || DEFAULT_ANSWER_PROMPT,
        promptsChanged: Boolean(config.ollama.openingPrompt || config.ollama.answerPrompt),
        perCustomer: config.ollama.limits?.perCustomer ?? DEFAULT_LIMITS.perCustomer,
        total: config.ollama.limits?.total ?? DEFAULT_LIMITS.total,
        timeoutSeconds: Math.round(config.ollama.timeoutMs / 1000),
        trimKnowledge: config.ollama.trimKnowledge !== false,
        rewrite: config.ollama.rewrite === true,
        balanceLast: (() => { try { return JSON.parse(getSetting('ai:balance_last') || 'null'); } catch { return null; } })(),
    };
}

const cleanKey = (value) => {
    const text = String(value ?? '').trim();
    if (text && (text.length < 10 || text.length > 300 || /\s/.test(text))) fail('Kunci API tidak valid: tempel kunci lengkap dari ollama.com (Settings > Keys)');

    return text;
};

const lastFour = (value) => (value ? String(value).slice(-4) : null);

export function updateAiSettings({ aiKey1, model, host, chatPrompt, chatExamples, openingPrompt, answerPrompt, perCustomer, total, timeoutSeconds, trimKnowledge, rewrite } = {}) {
    const previousKey = currentKey();
    const nextKey = aiKey1 === undefined ? previousKey : cleanKey(aiKey1);
    const fields = Object.entries({ aiKey1, model, host, chatPrompt, chatExamples, openingPrompt, answerPrompt, perCustomer, total, timeoutSeconds, trimKnowledge, rewrite })
        .filter(([, value]) => value !== undefined)
        .map(([name]) => name);
    const keyChange = aiKey1 === undefined || nextKey === previousKey
        ? null
        : { lama: lastFour(previousKey), baru: lastFour(nextKey) };

    for (const [name, value, fallback] of [['chatPrompt', chatPrompt, DEFAULT_CHAT_PROMPT], ['chatExamples', chatExamples, DEFAULT_CHAT_EXAMPLES], ['openingPrompt', openingPrompt, DEFAULT_OPENING_PROMPT], ['answerPrompt', answerPrompt, DEFAULT_ANSWER_PROMPT]]) {
        if (value === undefined) continue;
        const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
        if (text.length > 6000) fail('Instruksi AI maksimal 6000 huruf');
        if (!text || text === fallback.trim()) run(`DELETE FROM settings WHERE "key" = ?`, [KEYS[name]]);
        else setSetting(KEYS[name], text);
    }

    for (const [name, value, min, max, label] of [['perCustomer', perCustomer, 1, 500, 'Batas AI per pelanggan'], ['total', total, 1, 1000, 'Batas AI per menit'], ['timeout', timeoutSeconds, 10, 180, 'Batas waktu jawaban AI (detik)']]) {
        if (value === undefined) continue;
        const n = Number(value);
        if (!Number.isInteger(n) || n < min || n > max) fail(`${label}: ${min}-${max}`);
        setSetting(KEYS[name], String(n));
    }

    if (trimKnowledge !== undefined) setSetting(KEYS.trim, trimKnowledge === false || trimKnowledge === 'false' || trimKnowledge === '0' ? '0' : '1');

    if (rewrite !== undefined) setSetting(KEYS.rewrite, rewrite === true || rewrite === 'true' || rewrite === '1' ? '1' : '0');

    if (aiKey1 !== undefined) {
        if (nextKey) setSetting(KEYS.key, nextKey);
        else run(`DELETE FROM settings WHERE "key" = ?`, [KEYS.key]);
        if (nextKey !== previousKey) run(`DELETE FROM settings WHERE "key" = 'ai:key_last'`);
    }

    if (model !== undefined) {
        const value = String(model ?? '').trim();
        if (value && !/^[\w.:/-]{2,80}$/.test(value)) fail('Nama model tidak valid, mis. gemma4:31b');
        if (value) setSetting(KEYS.model, value);
        else run(`DELETE FROM settings WHERE "key" = ?`, [KEYS.model]);
    }

    if (host !== undefined) {
        let value = String(host ?? '').trim().replace(/\/+$/, '');
        if (value) {
            try {
                const url = new URL(value);
                const hostName = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
                const local = hostName === 'localhost' || hostName === '::1' || hostName === '0.0.0.0' || /^127\./.test(hostName) || /^10\./.test(hostName) || /^192\.168\./.test(hostName) || /^172\.(1[6-9]|2\d|3[01])\./.test(hostName);
                if (url.protocol !== 'https:' || local) fail('Alamat Ollama harus memakai https:// dan tidak boleh menunjuk ke komputer atau jaringan lokal.');
            } catch {
                fail('Alamat Ollama harus memakai https:// dan tidak boleh menunjuk ke komputer atau jaringan lokal.');
            }
            setSetting(KEYS.host, value);
        } else {
            run(`DELETE FROM settings WHERE "key" = ?`, [KEYS.host]);
        }
    }

    loadAiSettings();

    return { ...aiSettings(), changes: { fields, key: keyChange } };
}

export async function listOllamaModels({ fetchImpl = fetch } = {}) {
    const key = currentKey();
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const response = await fetchImpl(`${config.ollama.host}/api/tags`, { headers, signal: AbortSignal.timeout(15000) });
    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
        const detail = String(body.error ?? '').slice(0, 200);
        fail(`Ollama ${response.status}: ${key ? detail.split(key).join('[disamarkan]') : detail}`, 502);
    }

    return (body.models ?? []).map((m) => m.name).filter(Boolean);
}

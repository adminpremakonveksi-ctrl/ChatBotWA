import { z } from 'zod';

import { currentKey, hasKeys, markKey } from '../ai-keys.js';
import { recordAiUsage } from '../ai-usage.js';
import { config } from '../config.js';
import { normaliseResult } from './intents.js';
import { productKeys } from './products.js';
import { resultSchema, systemPrompt, userTurn } from './classify-ai.js';


export const ollamaEnabled = () => Boolean(hasKeys());

let lastCall = null;
export const lastOllamaCall = () => lastCall;

export function parseJson(content) {
    const text = String(content ?? '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');

    if (start < 0 || end <= start) throw new Error('Ollama tidak membalas JSON');

    return JSON.parse(text.slice(start, end + 1));
}

async function post(fetchImpl, options, slot) {
    const started = Date.now();
    try {
        return await fetchImpl(`${config.ollama.host}/api/chat`, options);
    } catch (error) {
        lastCall = { ok: false, at: new Date().toISOString(), ms: Date.now() - started, error: error.message, slot };
        throw error;
    }
}

export async function ollamaJson({ system, user, schema, temperature = 0, messages = null }, { fetchImpl = fetch } = {}) {
    const requestBody = JSON.stringify({
        model: config.ollama.model,
        stream: false,
        think: false,
        format: z.toJSONSchema(schema),
        options: { temperature, num_ctx: config.ollama.numCtx },
        messages: [
            { role: 'system', content: `${system}\n\nJawab HANYA dengan satu objek JSON sesuai skema.` },
            ...(messages ?? [{ role: 'user', content: user }]),
        ],
    });

    const started = Date.now();
    let response;
    let slot = 0;
    const key = currentKey();
    slot = key ? 1 : 0;
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    try {
        response = await post(fetchImpl, { method: 'POST', headers, signal: AbortSignal.timeout(config.ollama.timeoutMs), body: requestBody }, slot);
    } catch (error) {
        recordAiUsage(true);
        throw error;
    }

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
        recordAiUsage(true);
        const message = String(body.error ?? JSON.stringify(body)).slice(0, 200);
        const safeMessage = key ? message.split(key).join('[disamarkan]') : message;
        markKey(key, response.status, safeMessage);
        const detail = String(body.error ?? '').slice(0, 200);
        const error = Object.assign(new Error(`Ollama ${response.status}: ${key ? detail.split(key).join('[disamarkan]') : detail}`), { refused: [401, 403].includes(response.status) });
        lastCall = { ok: false, at: new Date().toISOString(), ms: Date.now() - started, error: error.message, slot };
        throw error;
    }
    if (key) markKey(key, 200, '');
    lastCall = { ok: true, at: new Date().toISOString(), ms: Date.now() - started, error: null, slot };

    const raw = String(body.message?.content ?? '');
    const meta = {
        model: String(body.model ?? config.ollama.model).slice(0, 60),
        ms: lastCall.ms,
        tokenMasuk: Number.isFinite(Number(body.prompt_eval_count)) ? Number(body.prompt_eval_count) : null,
        tokenKeluar: Number.isFinite(Number(body.eval_count)) ? Number(body.eval_count) : null,
    };
    try {
        const answer = parseJson(raw);
        recordAiUsage(false);
        return { answer, raw, meta };
    } catch (error) {
        recordAiUsage(true);
        throw Object.assign(new Error(`Ollama membalas JSON rusak: ${error.message}`), { raw, badJson: true, meta });
    }
}

export async function classifyWithOllama(input, { fetchImpl = fetch } = {}) {
    const schema = resultSchema();
    const { answer, raw } = await ollamaJson(
        { system: `${systemPrompt()}\n\nPakai label persis dari daftar, jangan membuat label baru.`, user: userTurn(input), schema },
        { fetchImpl },
    );

    const parsed = schema.safeParse({ extras: [], product: null, name: null, origin: null, sizeVariant: 'reguler', ...answer });

    if (!parsed.success) {
        throw new Error(`Ollama memberi label di luar daftar: ${raw.slice(0, 120)}`);
    }

    return normaliseResult({ ...parsed.data, source: 'ollama' }, productKeys());
}

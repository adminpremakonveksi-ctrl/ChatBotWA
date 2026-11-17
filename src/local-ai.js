import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import { logger } from './logger.js';

const log = logger.child({ part: 'ai-lokal' });

const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/|$)/i;
const MODEL_NAME = /^[\w.-]{1,60}(:[\w.-]{1,40})?$/;

export const isLocalHost = (host = config.ollama.host) => LOCAL_URL.test(String(host ?? ''));

const readMarker = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

export async function applyLocalAiMarker(file = config.localAiMarker) {
    if (!file || !fs.existsSync(file)) return null;

    let marker;
    try {
        marker = readMarker(file);
    } catch (error) {
        log.warn({ err: error.message }, 'penanda AI lokal dari update tidak terbaca, dilewati');
        return null;
    }

    const host = String(marker?.host ?? '').replace(/\/+$/, '');
    const model = String(marker?.model ?? '');
    if (!isLocalHost(host) || !MODEL_NAME.test(model)) {
        log.warn({ host, model }, 'penanda AI lokal dari update tidak valid (alamat harus di PC ini), dilewati');
        return null;
    }

    const { updateAiSettings } = await import('./ai-settings.js');
    const { healed } = await import('./heal-log.js');
    const seconds = Number(marker.timeoutSeconds);
    const timeoutSeconds = Number.isInteger(seconds) && seconds >= 10 && seconds <= 180 ? Math.max(seconds, Math.round(config.ollama.timeoutMs / 1000)) : undefined;

    updateAiSettings({ host, model, ...(timeoutSeconds ? { timeoutSeconds } : {}), trimKnowledge: true });
    fs.renameSync(file, path.join(path.dirname(file), 'local-ai.applied.json'));
    healed(`AI lokal dari update dipakai bot: ${model} di ${host}`, 'update');
    log.info({ host, model }, 'bot memakai AI lokal yang dipasang oleh update');

    return { host, model };
}

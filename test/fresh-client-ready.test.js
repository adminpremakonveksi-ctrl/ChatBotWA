import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { app } from '../src/index.js';
import { Bot } from '../src/bot/bot.js';
import { chatTurn } from '../src/bot/chat.js';
import { media } from '../src/bot/media.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { manager } from '../src/manager.js';
import { updateAiSettings } from '../src/ai-settings.js';
import { isBotActive } from '../src/bot/schedule.js';
import { Session } from '../src/session.js';

test('klien baru mencapai readiness melalui dashboard HTTP dengan koneksi dan unggah simulasi', async () => {
    const originalFetch = globalThis.fetch;
    const originalSettings = { ...config.bot };
    const originalSessions = manager.sessions;
    let server;

    try {
        Object.assign(config.bot, { mode: 'ai', forceMode: 'always' });
        updateAiSettings({ aiKey1: 'fresh-cloud-key-1234' });
        const fakeFetch = async (url, options) => {
            if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
            return { ok: true, status: 200, headers: new Headers({ date: new Date().toUTCString() }) };
        };
        globalThis.fetch = fakeFetch;
        manager.sessions = new Map();

        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const base = `http://127.0.0.1:${server.address().port}`;
        const request = async (url, options) => {
            const response = await fetch(`${base}${url}`, options);
            const contentType = response.headers.get('content-type') ?? '';
            return { status: response.status, body: contentType.includes('json') ? await response.json() : await response.text() };
        };
        const blank = await request('/checks?fresh=1');
        assert.equal(blank.status, 200);
        assert.deepEqual(blank.body.checks.filter((item) => !item.ok).map((item) => item.key), ['wa']);

        manager.sessions.set('utama', {
            status: () => ({ state: 'connected', connected: true, phoneNumber: '6281234567890' }),
        });
        const settings = await request('/settings', {
            method: 'PUT', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ recapTo: '081234567890' }),
        });
        assert.equal(settings.status, 200);

        const uploaded = await request('/media/katalog', {
            method: 'POST', headers: { 'content-type': 'application/pdf' },
            body: Buffer.from('%PDF-1.4\nSimulasi katalog Prema\n%%EOF'),
        });
        assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
        const ready = await request('/checks?fresh=1');
        assert.equal(ready.body.ready, true, JSON.stringify(ready.body.checks));
        assert.deepEqual(ready.body.checks.filter((item) => !item.ok), []);

        const media = await request('/media');
        assert.ok(media.body.items.some((item) => item.label.includes('Size chart') && !item.ok), 'size chart masih kosong walaupun readiness hijau');
        assert.ok(fs.existsSync(path.join(config.mediaDir, 'katalog', 'umum', '01.pdf')));
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        globalThis.fetch = originalFetch;
        config.bot = originalSettings;
        manager.sessions = originalSessions;
        updateAiSettings({ aiKey1: '' });
    }
});

test('transport simulasi menjawab dari seed pada malam Jakarta, mengirim PDF katalog dan diam saat jam kerja', async () => {
    const previousBot = { ...config.bot };
    const previousOllama = { ...config.ollama };
    const stamp = now();
    const sessionId = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['fresh-flow', 'Fresh flow simulation', 'disconnected', stamp, stamp]).lastInsertRowid);
    const delivered = [];
    const aiPrompts = [];
    const evening = new Date('2026-11-20T14:00:00.000Z');
    let simulatedClock = evening;
    const fakeAi = async (url, options) => {
        assert.equal(url, `${config.ollama.host}/api/chat`);
        const body = JSON.parse(options.body);
        aiPrompts.push(body.messages.map((message) => message.content).join('\n'));
        return {
            ok: true,
            status: 200,
            json: async () => ({ message: { content: JSON.stringify({
                pikir: { fakta: 'Seed Prema menyebut minimal jersey enam pcs.', belum_tahu: '' },
                balasan: 'Minimal jersey 6 pcs, Kak.',
                kirim: [], serahkan_cs: false, alasan: '', catatan_cs: '', nama_pelanggan: '', produk: 'jersey', terjawab: [],
            }) } }),
        };
    };
    Object.assign(config.bot, { mode: 'ai', forceMode: '', timezone: 'Asia/Jakarta', activeFrom: '17:30', activeUntil: '07:30', typingMs: 0 });
    Object.assign(config.ollama, { host: 'https://ollama.com', hostSet: false, model: 'gemma4:31b', apiKey: 'fake-cloud-key-1234', extraKeys: [] });
    const bot = new Bot({
        isActive: () => isBotActive(simulatedClock), debounceMs: 0,
        chat: (conversation, input) => chatTurn(conversation, input, { media, fetchImpl: fakeAi }),
    });
    const ev = new EventEmitter();
    const socket = {
        ev, ws: new EventEmitter(), user: { id: '628999999999:12@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {}, end() {},
        sendMessage: async (jid, content, options) => {
            delivered.push({ jid, content, options });
            return { key: { id: options.messageId, fromMe: true, remoteJid: jid }, message: content, messageTimestamp: Math.floor(Date.now() / 1000) };
        },
    };
    const session = new Session({ id: sessionId, key: 'fresh-flow', label: 'Fresh flow simulation' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${server.address().port}/media/katalog%3Ajersey`, {
            method: 'POST', headers: { 'content-type': 'application/pdf' },
            body: Buffer.from('%PDF-1.4\nKatalog jersey Prema\n%%EOF'),
        });
        assert.equal(response.status, 201);

        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        assert.equal(session.state, 'connected');

        const customer = '628111111111@s.whatsapp.net';
        ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'fresh-evening', remoteJid: customer, fromMe: false }, message: { conversation: 'Minimal jersey berapa pcs? Boleh lihat katalognya?' }, messageTimestamp: Math.floor(evening.getTime() / 1000) }] });
        await bot.drain();
        assert.ok(aiPrompts.some((prompt) => /Jersey: minimal 6 pcs/.test(prompt)), 'AI tiruan menerima seed Prema sebagai konteks');
        assert.ok(delivered.some(({ content }) => content.text?.includes('jersey 6 pcs')));
        assert.ok(delivered.some(({ content }) => content.mimetype === 'application/pdf' && content.document?.url.endsWith('.pdf')), 'PDF katalog dikirim melalui sendMessage transport tiruan');

        const sentAtNight = delivered.length;
        const workHours = new Date('2026-11-23T03:00:00.000Z');
        simulatedClock = workHours;
        assert.equal(isBotActive(simulatedClock), false, 'Senin pukul 10.00 Asia/Jakarta di luar jendela bot');
        ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'fresh-work-hours', remoteJid: customer, fromMe: false }, message: { conversation: 'Halo, mau tanya kaos' }, messageTimestamp: Math.floor(workHours.getTime() / 1000) }] });
        await bot.drain();
        assert.equal(delivered.length, sentAtNight, 'tidak ada jawaban atau media saat jam kerja');
        assert.equal(aiPrompts.length, 1, 'AI tidak dipanggil saat jam kerja');
    } finally {
        await session.stop();
        await new Promise((resolve) => server.close(resolve));
        Object.assign(config.bot, previousBot);
        Object.assign(config.ollama, previousOllama);
    }
});

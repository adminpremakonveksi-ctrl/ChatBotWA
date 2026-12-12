import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { Bot } from './bot/bot.js';
import { aiProvider } from './bot/classify.js';
import { catalogFailureFields, catalogStatus, phoneFromLink, setItemProduct } from './bot/catalog.js';
import { media } from './bot/media.js';
import { createProduct, deleteProduct, listProducts, productKeywords, productName, updateProduct } from './bot/products.js';
import { listTemplates, render, resetTemplate, updateTemplate } from './bot/replies.js';
import { describeHours, holidayOn, isBotActive, localClock, nextChange } from './bot/schedule.js';
import { resetSimulation, simulate } from './bot/simulator.js';
import { analytics, confirmStats, handoverReasons, listConversations, loadConversation, markHandover, messagesOf, resetConversation, stats } from './bot/store.js';
import { handoverShort, handoverText } from './bot/handover-reasons.js';
import { pendingDeliveries } from './delivery.js';

const handoverFields = (row) => (row.step === 'handed_over'
    ? { handover_text: handoverText(row.handover_reason, row.handed_over_at), handover_short: handoverShort(row.handover_reason) }
    : { handover_text: '', handover_short: '' });
import { config, root } from './config.js';
import { db, describeDatabase, getSetting, now, run, setSetting } from './db.js';
import { incidentLineOf, logger, writeRecording } from './logger.js';
import { cleanIncidents } from './log-retention.js';
import { completePendingIncidents, enableIncidents, recordIncident } from './incident-log.js';
import { describeError } from './error-detail.js';
import { createRejectionPolicy, handleLibraryRejection } from './library-rejection.js';
import { quietError } from './quiet-log.js';
import { diagnose } from './diagnose.js';
import { errorsSince, latestErrorId } from './errors.js';
import { describeRequest, listActivity, recordActivity } from './activity.js';
import { WORD_LISTS, addWord, removeWord, updateWord, wordRows } from './bot/words.js';
import { aiSettings, listOllamaModels, loadAiSettings, updateAiSettings } from './ai-settings.js';
import { classifyWithOllama } from './bot/classify-ollama.js';
import { checkAiBalance } from './ai-balance.js';
import { aiUsage } from './ai-usage.js';
import { startAiRecovery } from './ai-recovery.js';
import { startAlerts } from './alerts.js';
import { networkStatus, startNetProbe } from './net-probe.js';
import { startSelfHeal } from './self-heal.js';
import { errorSummary } from './error-summary.js';
import { guideOf } from './errors.js';
import { listHealed } from './heal-log.js';
import { noteRelink, relinkSummary } from './relink-log.js';
import { abruptSummary, lastBeat, markBoot, markCleanStop } from './run-state.js';
import { bootFacts } from './boot-log.js';
import { execFile } from 'node:child_process';
import { backup, buildRecap, listBackups, restoreContent, sendTestRecap, startMaintenance } from './maintenance.js';
import { startUpdateCheck, updateStatus } from './update-check.js';
import { beginUpdate, lastUpdateResult, reportUpdateResult, startAutoUpdate } from './auto-update.js';
import { startupChecks } from './startup-check.js';
import { manager } from './manager.js';
import { backupSuggestions, currentSettings, loadSettings, updateSettings } from './settings.js';
import { releaseAutoHandovers } from './bot/auto-messages.js';
import { deleteFaq, deleteTopic, listFaq, listTopics, moveTopic, saveFaq, saveTopic } from './bot/knowledge.js';
import { handoverBrief } from './bot/brief.js';
import { closeUnanswered, listUnanswered, openUnansweredCount } from './bot/unanswered.js';
import { deleteScenario, listScenarios, runScenario, saveScenario } from './bot/ai-scenarios.js';
import { clearAi, listAi } from './bot/ai-log.js';
import { deletePromotion, listPromotions, promotionActive, savePromotion } from './bot/promotions.js';

const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);

if (!loopback && !config.apiKey) {
    throw new Error('HOST bukan localhost, jadi API_KEY wajib diisi');
}

export const app = express();
app.use(express.json({ limit: '2mb' }));

const requireApiKey = (req, res, next) => {
    if (config.apiKey && req.get('X-Api-Key') !== config.apiKey && req.query.key !== config.apiKey) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    next();
};

const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);

const aiLabel = () => {
    const provider = aiProvider();
    if (provider === 'ollama') return `AI Ollama (${config.ollama.model}), dari pengetahuan toko`;

    return 'AI belum terhubung';
};

app.get('/health', (req, res) => res.json({ ok: true, botActive: isBotActive(), ai: aiProvider() }));

app.use(requireApiKey);

app.use((req, res, next) => {
    if (req.method === 'GET' || req.path === '/activity') return next();

    res.on('finish', () => {
        recordActivity({
            source: 'dashboard',
            page: req.get('X-Page') || null,
            action: describeRequest(req.method, req.path, req.body, res.locals?.aiChange ?? null),
            detail: res.statusCode >= 400 ? `gagal (HTTP ${res.statusCode})` : null,
        });
    });

    next();
});

app.get('/activity', wrap(async (req, res) => {
    res.json({ entries: listActivity({ limit: req.query.limit, source: req.query.source || null, q: String(req.query.q ?? '').slice(0, 80) }) });
}));

app.get('/logs/tail', wrap(async (req, res) => {
    const file = path.join(config.logsDir, 'bot.log');
    const lines = Math.min(Number(req.query.lines) || 300, 2000);

    if (!fs.existsSync(file)) return res.json({ file: 'logs/bot.log', exists: false, lines: [] });

    const size = fs.statSync(file).size;
    const length = Math.min(size, 512 * 1024);
    const handle = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, size - length);
    fs.closeSync(handle);

    const text = buffer.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
    res.json({ file: 'logs/bot.log', exists: true, size, lines: text.split(/\r?\n/).filter(Boolean).slice(-lines) });
}));

app.post('/activity', wrap(async (req, res) => {
    const page = String(req.body?.page ?? '').slice(0, 40);
    if (page) recordActivity({ source: 'dashboard', page, action: `Membuka halaman ${page}` });

    res.json({ ok: true });
}));

app.get('/heal/summary', wrap(async (req, res) => {
    res.json({ items: listHealed(req.query.hours) });
}));

app.get('/errors/summary', wrap(async (req, res) => {
    res.json(errorSummary(req.query.hours));
}));

app.get('/errors', (req, res) => res.json({ errors: errorsSince(req.query.after), latest: latestErrorId(), version: VERSION }));


const consolePage = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'console.html'), 'utf8');

app.get('/', (req, res) => {
    res.type('html').send(consolePage);
});

const packageVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const installedVersion = () => {
    try {
        return fs.readFileSync(path.join(root, 'data', 'versi.txt'), 'utf8').trim().slice(0, 7);
    } catch {
        return null;
    }
};

app.get('/info', wrap(async (req, res) => {
    res.json({
        version: packageVersion,
        commit: installedVersion(),
        update: updateStatus(),
        autoUpdate: config.update.auto,
        lastUpdateResult: lastUpdateResult(),
        botName: config.bot.botName,
        csName: config.bot.csName,
        schedule: describeHours(config.bot.activeFrom, config.bot.activeUntil),
        botActive: isBotActive(),
        nextChange: nextChange()?.toISOString() ?? null,
        timezone: config.bot.timezone,
        activeFrom: config.bot.activeFrom,
        activeUntil: config.bot.activeUntil,
        clock: localClock(new Date(), config.bot.timezone),
        holiday: holidayOn(),
        forceMode: config.bot.forceMode || null,
        ai: aiLabel(),
        botMode: config.bot.mode,
        aiReady: Boolean(aiProvider()),
        knowledge: (() => {
            const topics = listTopics();

            return { topics: topics.length, filled: topics.filter((t) => t.content.trim()).length, faq: listFaq().length };
        })(),
        activePromotions: listPromotions().filter((p) => promotionActive(p)).length,
        handoverHours: config.bot.handoverHours,
        csReplyQuietMinutes: config.bot.csReplyQuietMinutes,
        recapTo: config.recap.to,
        recapAt: config.recap.at,
        alertsOn: config.recap.alerts,
        backupDir: config.maintenance.backupDir,
        backupOutside: !path.resolve(config.maintenance.backupDir).toLowerCase().startsWith(path.resolve(root).toLowerCase()),
        lastBackup: getSetting('backup:last') ?? getSetting('job:backup'),
        mediaMissing: media.checklist().filter((item) => !item.ok).length,
        relink: relinkSummary(),
        abrupt: abruptSummary(),
        handovers: handoverReasons(24, 4).reasons.map((row) => ({ n: row.n, text: handoverText(row.reason) })),
        confirmations: confirmStats(24),
        lastIncomingAt: getSetting('incoming:last_at') ?? null,
        lastMessageNodeAt: getSetting('incoming:last_node_at') ?? null,
        network: networkStatus(),
        runtime: {
            node: process.version,
            os: `${os.type()} ${os.release()} (${os.arch()})`,
            host: os.hostname(),
            uptimeMinutes: Math.round(process.uptime() / 60),
            folder: root,
        },
    });
}));


app.get('/checks', wrap(async (req, res) => {
    res.json(await startupChecks({ manager, fresh: req.query.fresh === '1' }));
}));

app.get('/sessions', wrap(async (req, res) => {
    res.json({ sessions: manager.list(), botActive: isBotActive() });
}));

app.post('/sessions', wrap(async (req, res) => {
    const { key, label } = req.body ?? {};

    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(String(key ?? ''))) {
        return res.status(422).json({ error: 'Key hanya boleh huruf kecil, angka dan tanda hubung' });
    }

    if (!label || String(label).trim() === '') {
        return res.status(422).json({ error: 'Label wajib diisi' });
    }

    const session = await manager.create(String(key), String(label).trim());

    res.status(201).json(session.status());
}));

app.get('/sessions/:key', wrap(async (req, res) => {
    res.json(manager.get(req.params.key).status());
}));

app.get('/sessions/:key/qr', wrap(async (req, res) => {
    const session = manager.get(req.params.key);

    if (session.state === 'connected') {
        return res.status(409).json({ error: 'Nomor ini sudah tersambung' });
    }

    if (!session.qr) {
        return res.status(404).json({ error: 'QR belum tersedia' });
    }

    res.json({ qr: session.qr, expiresIn: Math.max(0, (session.qrExpiresAt ?? 0) - Date.now()) });
}));

app.post('/sessions/:key/connect', wrap(async (req, res) => {
    const session = manager.get(req.params.key);

    run('UPDATE wa_sessions SET auto_connect = 1, updated_at = ? WHERE id = ?', [now(), session.id]);
    await session.start();

    res.json(session.status());
}));

app.post('/sessions/:key/disconnect', wrap(async (req, res) => {
    const session = manager.get(req.params.key);

    run('UPDATE wa_sessions SET auto_connect = 0, updated_at = ? WHERE id = ?', [now(), session.id]);
    await session.stop();

    res.json(session.status());
}));

app.post('/sessions/:key/logout', wrap(async (req, res) => {
    await manager.get(req.params.key).logout();

    res.json(manager.get(req.params.key).status());
}));

app.post('/sessions/:key/rescan', wrap(async (req, res) => {
    const session = manager.get(req.params.key);

    noteRelink('scan ulang dari dashboard', { sesi: req.params.key });
    await session.logout();
    await session.start();

    res.json(session.status());
}));

const needConfirm = (req) => {
    if (req.body?.confirm !== true) throw Object.assign(new Error('Tindakan ini perlu konfirmasi'), { statusCode: 422 });
};

app.post('/system/restart', wrap(async (req, res) => {
    needConfirm(req);
    logger.info('bot dinyalakan ulang dari dashboard');
    res.json({ ok: true });
    setTimeout(async () => {
        await systemActions.close().catch((error) => {
            quietError(logger, { kind: 'tutup-sebelum-nyala-ulang', error, message: 'penutupan rapi sebelum bot dinyalakan ulang gagal' });
        });
        systemActions.exit(0);
    }, 300).unref?.();
}));

app.post('/system/diagnose', wrap(async (req, res) => {
    needConfirm(req);
    res.json(await diagnose({ manager }));
}));

app.post('/system/shutdown-pc', wrap(async (req, res) => {
    needConfirm(req);
    if (systemActions.platform !== 'win32') throw Object.assign(new Error('Mematikan komputer dari sini hanya untuk Windows'), { statusCode: 422 });
    logger.info('komputer dimatikan dari dashboard');
    res.json({ ok: true, seconds: SHUTDOWN_SECONDS });
    setTimeout(async () => {
        await systemActions.close().catch((error) => {
            quietError(logger, { kind: 'tutup-sebelum-mati', error, message: 'penutupan rapi sebelum komputer dimatikan gagal' });
        });
        systemActions.shutdownPc((error) => {
            if (!error) return;
            logger.error({ err: error.message }, 'komputer gagal dimatikan, bot dinyalakan ulang');
            systemActions.exit(0);
        });
    }, 300).unref?.();
}));

app.delete('/sessions/:key', wrap(async (req, res) => {
    await manager.remove(req.params.key);

    res.json({ ok: true });
}));


app.get('/stats', wrap(async (req, res) => {
    res.json({ days: stats(Number(req.query.days ?? 30)) });
}));


app.get('/conversations', wrap(async (req, res) => {
    const hours = Math.min(24 * 90, Math.max(1, Number(req.query.hours ?? 24)));
    const since = new Date(Date.now() - hours * 3600000).toISOString().slice(0, 19).replace('T', ' ');

    res.json({
        conversations: listConversations(since).map((row) => ({
            ...row,
            product_name: row.product ? productName(row.product) : null,
            ...handoverFields(row),
        })),
    });
}));

app.get('/conversations/:session/:jid', wrap(async (req, res) => {
    const { session, jid } = req.params;

    const conversation = loadConversation(session, jid);
    const pending = new Set(pendingDeliveries(session, jid).map((row) => row.id));

    res.json({
        conversation: { ...conversation, ...handoverFields(conversation) },
        messages: messagesOf(session, jid).map(({ wa_message_id, ...message }) => (
            message.direction === 'out' ? { ...message, terkirim: !pending.has(wa_message_id) } : message
        )),
        brief: handoverBrief(conversation),
    });
}));

app.post('/conversations/:session/:jid/reset', wrap(async (req, res) => {
    resetConversation(req.params.session, req.params.jid);

    res.json({ ok: true });
}));

app.post('/conversations/:session/:jid/handover', wrap(async (req, res) => {
    markHandover(req.params.session, req.params.jid, 'diambil alih dari konsol');

    res.json({ ok: true });
}));

app.get('/recap/preview', wrap(async (req, res) => {
    const since = getSetting('recap:last_sent') ?? new Date(Date.now() - 86400000).toISOString().slice(0, 19).replace('T', ' ');

    res.json({ text: buildRecap(since) });
}));


app.post('/simulate', wrap(async (req, res) => {
    const { id, text, hasImage, hasAudio } = req.body ?? {};

    if (!id) return res.status(422).json({ error: 'Butuh "id"' });

    res.json(await simulate(String(id), { text: String(text ?? '').slice(0, 2000), hasImage: Boolean(hasImage), hasAudio: Boolean(hasAudio) }));
}));

app.post('/simulate/reset', wrap(async (req, res) => {
    resetSimulation(String(req.body?.id ?? ''));

    res.json({ ok: true });
}));

app.get('/media', wrap(async (req, res) => {
    res.json({ slots: media.slots(), items: media.checklist() });
}));

app.post('/media/:slot', express.raw({ type: () => true, limit: '16mb' }), wrap(async (req, res) => {
    const saved = media.save(req.params.slot, req.body);

    logger.info({ slot: req.params.slot, file: path.basename(saved) }, 'media diunggah dari konsol');
    res.status(201).json({ slots: media.slots() });
}));



app.get('/catalog', wrap(async (req, res) => {
    res.json(catalogStatus());
}));

app.post('/catalog/test', wrap(async (req, res) => {
    const session = await manager.defaultSession().catch((error) => {
        quietError(logger, { kind: 'sesi-tes-katalog', error, message: 'nomor WhatsApp untuk tes katalog belum bisa dipakai' });

        return null;
    });
    const result = session
        ? await session.testCatalog(phoneFromLink(req.body?.url))
        : { ok: false, reason: 'belum_tersambung', phone: null, source: null, message: 'Belum ada nomor WhatsApp yang didaftarkan.', advice: 'Tambahkan nomor dan scan QR di kartu WhatsApp, lalu coba lagi.' };
    const synced = result.ok
        ? await session.syncCatalog().catch((error) => {
            quietError(logger, { kind: 'sinkron-setelah-tes-katalog', error, message: 'katalog gagal dibaca setelah tes koneksi berhasil', detail: catalogFailureFields(error) });

            return null;
        })
        : null;

    res.json({ result, synced, ...catalogStatus() });
}));

app.post('/catalog/sync', wrap(async (req, res) => {
    const count = await (await manager.defaultSession()).syncCatalog();

    res.json({ count, ...catalogStatus() });
}));

app.put('/catalog/:id', wrap(async (req, res) => {
    setItemProduct(req.params.id, req.body?.product);

    res.json(catalogStatus());
}));

app.put('/media/:slot/link', wrap(async (req, res) => {
    const url = media.setLink(req.params.slot, req.body?.url);

    logger.info({ slot: req.params.slot, url }, 'link katalog diubah dari konsol');
    res.json({ slots: media.slots() });
}));

app.get('/media/file', wrap(async (req, res) => {
    res.sendFile(media.resolve(req.query.path));
}));

app.delete('/media/file', wrap(async (req, res) => {
    media.remove(req.query.path);

    logger.info({ file: req.query.path }, 'media dihapus dari konsol');
    res.json({ slots: media.slots() });
}));


app.get('/templates', wrap(async (req, res) => {
    res.json({ templates: listTemplates() });
}));

app.put('/templates/:key', wrap(async (req, res) => {
    updateTemplate(req.params.key, req.body?.text);

    logger.info({ template: req.params.key }, 'template balasan diubah dari konsol');
    res.json({ templates: listTemplates(), preview: render(req.params.key, { nama: 'Budi', produk: 'Jersey' }) });
}));

app.delete('/templates/:key', wrap(async (req, res) => {
    resetTemplate(req.params.key);

    logger.info({ template: req.params.key }, 'template balasan dikembalikan ke naskah asli');
    res.json({ templates: listTemplates() });
}));


app.get('/settings', wrap(async (req, res) => {
    res.json({ values: currentSettings(), backupSuggestions: backupSuggestions(), lastBackup: getSetting('backup:last') ?? getSetting('job:backup') });
}));


app.get('/ai', wrap(async (req, res) => res.json(aiSettings())));

app.post('/ai/balance', wrap(async (req, res) => res.status(200).json(await checkAiBalance())));
app.get('/ai/usage', wrap(async (req, res) => res.json(aiUsage())));

app.put('/ai', wrap(async (req, res) => {
    const body = req.body ?? {};
    const fields = Object.keys(body);
    const settings = updateAiSettings(body);
    const keyChange = settings.changes?.key ?? null;

    logger.info(
        {
            model: settings.model,
            host: settings.host,
            key: settings.keySource,
            fields,
            kunciLama: keyChange?.lama ?? null,
            kunciBaru: keyChange?.baru ?? null,
        },
        'pengaturan AI diubah dari konsol',
    );
    res.locals.aiChange = { fields, key: keyChange };
    res.json(settings);
}));

app.post('/ai/test', wrap(async (req, res) => {
    if (!aiProvider()) throw Object.assign(new Error('Isi dulu kunci API Ollama, lalu Simpan'), { statusCode: 422 });

    const models = await listOllamaModels();
    const text = String(req.body?.text || 'mas, menawi kulo mundhut kaos saged dikintun dumugi Makassar?');
    const started = Date.now();
    const result = await classifyWithOllama({ text, step: 'awaiting_product' });

    res.json({ models, text, intent: result.intent, product: result.product, extras: result.extras, ms: Date.now() - started, model: config.ollama.model });
}));

app.put('/settings', wrap(async (req, res) => {
    const before = currentSettings();
    const values = updateSettings(req.body ?? {});
    const changes = {};

    for (const key of Object.keys(req.body ?? {})) {
        if (/key|token|secret|password|auth/i.test(key) || JSON.stringify(before[key]) === JSON.stringify(values[key])) continue;
        changes[key] = { dari: String(before[key] ?? '').slice(0, 80), ke: String(values[key] ?? '').slice(0, 80) };
    }

    logger.info({ fields: Object.keys(req.body ?? {}), perubahan: changes }, 'pengaturan diubah dari konsol');
    res.json({ values });
}));

app.post('/backup/now', wrap(async (req, res) => {
    const result = await backup();

    res.json({ file: result.file });
}));

app.get('/backups', wrap(async (req, res) => {
    res.json({ backups: listBackups() });
}));

app.post('/backups/:name/restore', wrap(async (req, res) => {
    res.json(await restoreContent(req.params.name));
}));

app.post('/recap/test', wrap(async (req, res) => {
    res.json({ sent: await sendTestRecap({ manager, bot }) });
}));


app.get('/analytics', wrap(async (req, res) => {
    const result = analytics(Math.min(90, Math.max(7, Number(req.query.days ?? 30))));

    res.json({ ...result, products: result.products.map((row) => ({ ...row, name: productName(row.key) })), unanswered: listUnanswered(5), unansweredTotal: openUnansweredCount() });
}));



app.get('/words', wrap(async (req, res) => {
    const counts = Object.fromEntries(Object.keys(WORD_LISTS).map((name) => [name, wordRows(name).length]));

    res.json({ lists: Object.entries(WORD_LISTS).map(([name, meta]) => ({ name, ...meta, count: counts[name] })), words: req.query.list ? wordRows(String(req.query.list)) : [] });
}));

app.post('/words', wrap(async (req, res) => {
    const word = addWord(req.body ?? {});

    logger.info({ list: word.list, word: word.word }, 'kata ditambah ke kamus dari konsol');
    res.status(201).json({ word });
}));

app.put('/words/:id', wrap(async (req, res) => {
    res.json({ word: updateWord(req.params.id, req.body ?? {}) });
}));

app.delete('/words/:id', wrap(async (req, res) => {
    removeWord(req.params.id);

    res.json({ ok: true });
}));


const productView = (p) => ({ ...p, keywords: productKeywords(p.key) });

app.get('/products', wrap(async (req, res) => {
    res.json({ products: listProducts().map(productView) });
}));

app.post('/products', wrap(async (req, res) => {
    const { product, taken } = createProduct(req.body ?? {});

    logger.info({ product: product.key }, 'produk ditambah dari konsol');
    res.status(201).json({ product: productView(product), taken });
}));

app.put('/products/:key', wrap(async (req, res) => {
    const { product, taken } = updateProduct(req.params.key, req.body ?? {});

    logger.info({ product: product.key }, 'produk diubah dari konsol');
    res.json({ product: productView(product), taken });
}));

app.delete('/products/:key', wrap(async (req, res) => {
    deleteProduct(req.params.key);

    logger.info({ product: req.params.key }, 'produk dihapus dari konsol');
    res.json({ ok: true });
}));

app.get('/ai/scenarios', wrap(async (req, res) => {
    res.json({ scenarios: listScenarios() });
}));

app.post('/ai/scenarios', wrap(async (req, res) => {
    res.status(201).json({ scenario: saveScenario({ ...(req.body ?? {}), id: null }) });
}));

app.put('/ai/scenarios/:id', wrap(async (req, res) => {
    res.json({ scenario: saveScenario({ ...(req.body ?? {}), id: Number(req.params.id) }) });
}));

app.delete('/ai/scenarios/:id', wrap(async (req, res) => {
    deleteScenario(Number(req.params.id));
    res.json({ ok: true });
}));

app.post('/ai/scenarios/:id/run', wrap(async (req, res) => {
    if (!aiProvider()) throw Object.assign(new Error('Isi dulu kunci API Ollama di Atur AI, lalu Simpan'), { statusCode: 422 });

    res.json(await runScenario(Number(req.params.id), { media }));
}));

app.get('/ai/log', wrap(async (req, res) => {
    res.json({ log: listAi(Math.min(500, Number(req.query.limit) || 100)) });
}));

app.delete('/ai/log', wrap(async (req, res) => {
    clearAi();
    res.json({ ok: true });
}));

app.get('/promotions', wrap(async (req, res) => {
    res.json({ promotions: listPromotions().map((p) => ({ ...p, active: promotionActive(p) })) });
}));
app.post('/promotions', wrap(async (req, res) => {
    res.status(201).json({ promotion: savePromotion({ ...(req.body ?? {}), id: null }) });
}));
app.put('/promotions/:id', wrap(async (req, res) => {
    res.json({ promotion: savePromotion({ ...(req.body ?? {}), id: Number(req.params.id) }) });
}));
app.delete('/promotions/:id', wrap(async (req, res) => {
    deletePromotion(Number(req.params.id));
    res.json({ ok: true });
}));

app.get('/knowledge', wrap(async (req, res) => {
    res.json({ topics: listTopics(), faq: listFaq(), unanswered: listUnanswered() });
}));

app.post('/knowledge/topics', wrap(async (req, res) => {
    res.status(201).json({ topic: saveTopic({ ...(req.body ?? {}), id: null }) });
}));

app.put('/knowledge/topics/:id', wrap(async (req, res) => {
    res.json({ topic: saveTopic({ ...(req.body ?? {}), id: Number(req.params.id) }) });
}));

app.post('/knowledge/topics/:id/move', wrap(async (req, res) => {
    res.json({ topics: moveTopic(Number(req.params.id), Number(req.body?.by) || 0) });
}));

app.delete('/knowledge/topics/:id', wrap(async (req, res) => {
    deleteTopic(Number(req.params.id));
    res.json({ ok: true });
}));

app.post('/knowledge/unanswered/:id/:status', wrap(async (req, res) => {
    closeUnanswered(Number(req.params.id), req.params.status);
    res.json({ ok: true, unanswered: listUnanswered() });
}));

app.post('/knowledge/faq', wrap(async (req, res) => {
    res.status(201).json({ faq: saveFaq({ ...(req.body ?? {}), id: null }) });
}));

app.put('/knowledge/faq/:id', wrap(async (req, res) => {
    res.json({ faq: saveFaq({ ...(req.body ?? {}), id: Number(req.params.id) }) });
}));

app.delete('/knowledge/faq/:id', wrap(async (req, res) => {
    deleteFaq(Number(req.params.id));
    res.json({ ok: true });
}));

app.use((error, req, res, next) => {
    const status = error.type === 'entity.too.large' ? 413 : error.statusCode ?? 500;
    const message = error.type === 'entity.too.large' ? 'File lebih dari 15 MB' : error.message;
    const detail = {
        status,
        method: req.method,
        path: req.originalUrl,
        time: new Date().toISOString().replace('T', ' ').slice(0, 19),
        name: error.name,
        code: error.code,
        stack: status >= 500 ? error.stack : undefined,
    };

    if (status >= 500) logger.error({ err: error.message, stack: error.stack, path: req.originalUrl, method: req.method }, 'request gagal');
    else logger.info({ err: error.message, path: req.originalUrl, status }, 'request ditolak');

    const guide = guideOf(message, {});

    res.status(status).json({ error: message, detail, guide: guide.known ? guide : undefined });
});


const bot = new Bot();

const SHUTDOWN_SECONDS = 20;
let closing = null;

async function closeBot() {
    closing ??= (async () => {
        markCleanStop();
        logger.info('menutup bot');
        await manager.shutdown();
        await bot.drain().catch((error) => {
            quietError(logger, { kind: 'drain-tutup', error, message: 'antrean pesan tidak selesai saat bot ditutup' });
        });
        db.close();
    })();

    return closing;
}

export const systemActions = {
    platform: process.platform,
    close: closeBot,
    exit: (code) => process.exit(code),
    shutdownPc: (done) => execFile('shutdown.exe', ['/s', '/t', String(SHUTDOWN_SECONDS), '/c', 'ChatBot Prema mematikan komputer dengan aman'], { windowsHide: true }, done),
    autoUpdate: async ({ start, waitMs, dir } = {}) => {
        if (systemActions.platform !== 'win32') return { started: false, skip: true, reason: 'pembaruan otomatis hanya berjalan di Windows' };

        const begun = await beginUpdate({ dir, launcherPath: path.join(root, 'scripts', 'launcher.ps1'), start, timeoutMs: waitMs });
        if (!begun.started) return begun;

        await systemActions.close();
        systemActions.exit(0);

        return begun;
    },
};

async function main() {
    enableIncidents({
        dir: config.logsDir,
        store: { get: getSetting, set: setSetting },
        cleanup: (options) => cleanIncidents(options),
    });
    describeDatabase();
    loadSettings();
    loadAiSettings();
    const completed = completePendingIncidents({ log: logger });
    if (completed) logger.info({ berkas: completed }, 'bukti kejadian dari sesi sebelumnya dilengkapi');
    const boot = markBoot({ flagFile: path.join(path.dirname(config.dbPath), 'berhenti-baik.flag') });
    const facts = bootFacts({ boot, version: installedVersion() ?? packageVersion, folder: root, database: config.dbPath, lastBeat: lastBeat() });
    logger.info(facts.environment, 'lingkungan bot');
    if (facts.abrupt) {
        logger.info(facts.abrupt, 'bot berhenti tanpa ditutup rapi');
        recordIncident({ reason: 'bot berhenti tanpa ditutup rapi', log: logger, line: incidentLineOf(30, 'bot berhenti tanpa ditutup rapi', facts.abrupt) });
    }
    const released = releaseAutoHandovers();
    if (released.length) logger.info({ chat: released.length }, 'chat dikembalikan ke bot: yang dikira CS ternyata pesan otomatis');
    reportUpdateResult();

    logger.info(
        {
            bot: config.bot.botName,
            cs: config.bot.csName,
            ai: aiLabel(),
            jamAktif: `Sen-Sab ${config.bot.activeFrom}-${config.bot.activeUntil}, Minggu 24 jam`,
            rekap: config.recap.to.length ? `${config.recap.at} ke ${config.recap.to.join(', ')}` : 'mati',
            backup: `${config.maintenance.backupAt} ke ${config.maintenance.backupDir}`,
            aktifSekarang: isBotActive(),
        },
        'konfigurasi bot',
    );

    await new Promise((resolve, reject) => {
        const server = app.listen(config.port, config.host);
        server.once('listening', resolve);
        server.once('error', (error) =>
            reject(error.code === 'EADDRINUSE'
                ? new Error(`Port ${config.port} sudah dipakai: bot lain sedang jalan? Hentikan dulu, atau ganti PORT di .env.`)
                : error));
    });

    logger.info({ url: `http://${config.host}:${config.port}/` }, 'ChatBot Prema berjalan');

    await manager.boot(bot);
    startMaintenance({ manager, bot });
    startAlerts({ manager, bot });
    startNetProbe({ manager });
    startSelfHeal({ manager, bot, shouldPause: () => Boolean(closing) });
    startAiRecovery();
    startUpdateCheck();
    startAutoUpdate({ manager, bot, actions: systemActions, clock: Date.now });

    const missing = media.checklist().filter((item) => !item.ok);
    if (missing.length) {
        logger.warn({ quiet: true, belumAda: missing.map((item) => item.expected) }, `${missing.length} file media belum ada (lihat tab Media di konsol)`);
    }
}

const crash = (label) => (reason) => {
    writeRecording(label, 'jatuh');
    logger.error({ err: reason?.message ?? String(reason), stack: reason?.stack }, label);
    setTimeout(() => process.exit(1), 500).unref();
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const crashOnRejection = crash('error tak tertangani (promise), bot dinyalakan ulang');
    const tooManyRejections = createRejectionPolicy();
    process.on('unhandledRejection', (reason) => {
        if (handleLibraryRejection(reason, logger)) return;
        if (tooManyRejections()) return crashOnRejection(reason);
        quietError(logger, {
            kind: 'penolakan-tak-tertangani',
            error: reason,
            message: 'ada galat yang tidak tertangkap, bot tetap berjalan',
            detail: { rincian: describeError(reason), stack: reason?.stack },
        });
    });
    process.on('uncaughtException', crash('error tak tertangani, bot dinyalakan ulang'));
    let shuttingDown = false;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
        process.on(signal, async () => {
            if (shuttingDown) return;
            shuttingDown = true;
            await closeBot();
            process.exit(0);
        });
    }
    main().catch((error) => {
        logger.error(error, 'bot gagal start');
        process.exit(1);
    });
}

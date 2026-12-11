import path from 'node:path';

import { config } from '../config.js';
import { recordActivity } from '../activity.js';
import { describeError } from '../error-detail.js';
import { healed } from '../heal-log.js';
import { logger } from '../logger.js';
import { loggedGuard, loggedReply, loggedThought, scrubbed } from '../log-text.js';
import { db } from '../db.js';
import { withDeadline } from '../deadline.js';
import { beginIncoming, cancelIncoming, completeIncoming, deferIncoming, enqueueIncoming, inboxExpired, incomingRows, MAX_ATTEMPTS } from '../inbox.js';
import { cancelDeliveries, completeDelivery, enqueueDelivery, noteDeliveryFailure, pendingDeliveries } from '../delivery.js';
import { classify as defaultClassify } from './classify.js';
import { isAutoMessage, releaseAutoHandovers, storeMessageLooksAuto } from './auto-messages.js';
import { csMinutesLeft, minutesLeft, UNREADABLE_OWN } from './handover-reasons.js';
import { chatTurn } from './chat.js';
import { recordUnanswered } from './unanswered.js';
import { decide } from './engine.js';
import { productName } from './products.js';
import { replies } from './replies.js';
import { media as defaultMedia } from './media.js';
import { isBotActive } from './schedule.js';
import * as defaultStore from './store.js';

const REPEAT_LIMIT = 2;
const REPEAT_WINDOW_MINUTES = 10;

const SELF_TEST_RESET = '🔄 Mode uji: percakapan dimulai ulang. Ketik pesan seperti pelanggan.';

const aiFailureCode = (message) => {
    const text = String(message ?? '');
    const status = /Ollama (\d{3})/.exec(text)?.[1];
    if (status) return status;
    if (/timeout|timed? ?out|abort/i.test(text)) return 'timeout';
    if (/fetch failed|econn|enotfound|connection closed/i.test(text)) return 'jaringan';

    return 'gagal';
};

const deferMinutes = (delay) => Math.max(1, Math.round(delay / 60000));

const KNOWLEDGE_TITLES = 12;
const KNOWLEDGE_TITLE_CHARS = 40;

const knowledgeSent = (list) => {
    if (!Array.isArray(list)) return null;
    const ordered = [...list.filter((item) => item?.penuh !== false), ...list.filter((item) => item?.penuh === false)];
    const titles = ordered
        .slice(0, KNOWLEDGE_TITLES)
        .map((item) => ({ judul: scrubbed(item?.judul, KNOWLEDGE_TITLE_CHARS) ?? '', penuh: item?.penuh !== false }))
        .filter((item) => item.judul);

    return titles.length ? titles : null;
};

export class Bot {
    constructor({
        classify = defaultClassify,
        chat = chatTurn,
        media = defaultMedia,
        store = defaultStore,
        isActive = () => isBotActive(),
        debounceMs = config.bot.debounceMs,
    } = {}) {
        this.classify = classify;
        this.chat = chat;
        this.media = media;
        this.store = store;
        this.isActive = isActive;
        this.debounceMs = debounceMs;

        this.buffers = new Map();
        this.queues = new Map();
        this.deliveries = new Map();
        this.deliveryAttempts = new Map();
        this.claimedIncoming = new Set();
        this.autoGreeted = new Map();
        this.log = logger.child({ part: 'bot' });
    }

    onIncoming(sessionKey, transport, { jid, id, text = '', hasImage = false, hasAudio = false, attachment = null, quoted = null, selfTest = false }) {
        if (this.store.hasReceived?.(sessionKey, jid, id)) {
            this.log.info({ jid, id }, 'pesan sudah pernah diterima, tidak diproses lagi');

            return;
        }
        const recapNumber = !selfTest && config.recap.to.includes(this.store.phoneOf(jid));
        const eligible = (selfTest || this.isActive()) && !recapNumber;
        const reset = selfTest && /^\s*#?reset\s*$/i.test(text);
        db.transaction(() => {
            this.store.logMessage({ sessionKey, jid, direction: 'in', waMessageId: id, text: text || attachment?.note || '' });
            if (eligible && !reset) enqueueIncoming(sessionKey, jid, id, { text, hasImage, hasAudio, attachment, quoted, selfTest });
        })();

        if (!selfTest && !this.isActive()) {
            this.log.info({ jid, id }, 'pesan dicatat tetapi tidak dibalas: di luar jam aktif bot');

            return;
        }

        if (recapNumber) {
            this.log.info({ jid, id }, 'pesan dari nomor penerima rekap (pemilik), tidak dibalas bot');

            return;
        }

        if (selfTest && /^\s*#?reset\s*$/i.test(text)) {
            this.store.resetConversation(sessionKey, jid);
            this.#enqueue(`${sessionKey}|${jid}`, () => this.#sendNote(sessionKey, transport, jid, SELF_TEST_RESET));

            return;
        }

        const key = `${sessionKey}|${jid}`;
        const buffer = this.buffers.get(key) ?? { texts: [], hasImage: false, hasAudio: false, attachments: [], quoted: null, timer: null, selfTest, ids: [] };
        if (id) {
            buffer.ids.push(id);
            this.claimedIncoming.add(`${sessionKey}|${id}`);
        }

        if (text) buffer.texts.push(text);
        buffer.hasImage ||= hasImage;
        buffer.hasAudio ||= hasAudio;
        if (attachment) buffer.attachments.push(attachment);
        if (quoted) buffer.quoted = quoted;

        buffer.run = () => this.#runBatch(sessionKey, transport, jid, buffer);

        clearTimeout(buffer.timer);
        buffer.timer = setTimeout(() => {
            this.buffers.delete(key);
            this.#enqueue(key, buffer.run);
        }, this.debounceMs);

        this.buffers.set(key, buffer);
    }

    #inputOf(rows) {
        return {
            ids: rows.map((r) => r.message_id),
            texts: rows.map((r) => r.payload.text).filter(Boolean),
            hasImage: rows.some((r) => r.payload.hasImage),
            hasAudio: rows.some((r) => r.payload.hasAudio),
            attachments: rows.map((r) => r.payload.attachment).filter(Boolean),
            quoted: [...rows].reverse().find((r) => r.payload.quoted)?.payload.quoted ?? null,
            selfTest: rows.every((r) => r.payload.selfTest),
        };
    }

    onMissedIncoming(sessionKey, { jid, id, text }) {
        if (this.store.hasReceived?.(sessionKey, jid, id)) return;
        db.transaction(() => {
            this.store.logMessage({ sessionKey, jid, direction: 'in', waMessageId: id, text, intent: 'tertunda_saat_offline' });
            if (this.store.loadConversation(sessionKey, jid).step !== 'handed_over') {
                this.store.markHandover(sessionKey, jid, 'pesan masuk saat offline; terlalu lama untuk dibalas otomatis');
            }
        })();
    }

    onRecordedIncoming(sessionKey, { jid, id, text }) {
        if (this.store.hasReceived?.(sessionKey, jid, id)) return;
        this.store.logMessage({ sessionKey, jid, direction: 'in', waMessageId: id, text, intent: 'tercatat_di_luar_jam' });
    }

    async #runBatch(sessionKey, transport, jid, input) {
        let batch = input;
        try {
            if (input.ids?.length) {
                const rows = incomingRows(sessionKey).filter((row) => row.jid === jid &&
                    (input.ids.includes(row.message_id) || !this.claimedIncoming.has(`${sessionKey}|${row.message_id}`)));
                if (!rows.length) return;
                if (rows.some((r) => inboxExpired(r) || r.corrupt)) {
                    this.#abandonIncoming(sessionKey, jid, 'pesan belum berhasil diproses setelah percobaan ulang');
                    return;
                }
                batch = this.#inputOf(rows);
                for (const id of batch.ids) this.claimedIncoming.add(`${sessionKey}|${id}`);
                db.transaction(() => beginIncoming(sessionKey, batch.ids))();
            }
            await this.handle(sessionKey, transport, jid, batch);
        } catch (error) {
            deferIncoming(sessionKey, batch.ids ?? [], error.message);
            throw error;
        } finally {
            for (const id of [...(input.ids ?? []), ...(batch.ids ?? [])]) this.claimedIncoming.delete(`${sessionKey}|${id}`);
        }
    }

    #logHeld(jid, conversation, stage) {
        const byCs = conversation.handover_reason === 'CS membalas';
        const byUnreadable = conversation.handover_reason === UNREADABLE_OWN;
        this.log.info(
            {
                jid,
                tahap: stage,
                alasan: conversation.handover_reason,
                sejak: conversation.handed_over_at,
                sisaMenit: byCs ? csMinutesLeft(conversation.handed_over_at) : byUnreadable ? minutesLeft(conversation.handed_over_at) : null,
                balasanCsTerakhir: byCs ? conversation.handed_over_at : null,
            },
            'pesan tidak dibalas bot: chat sedang dipegang CS',
        );
    }

    #abandonIncoming(sessionKey, jid, reason) {
        const rows = incomingRows(sessionKey).filter((row) => row.jid === jid);
        if (!rows.length) return;
        db.transaction(() => {
            cancelIncoming(sessionKey, jid);
            cancelDeliveries(sessionKey, jid);
            if (this.store.loadConversation(sessionKey, jid).step !== 'handed_over') this.store.markHandover(sessionKey, jid, reason);
        })();
        const oldest = Math.min(...rows.map((row) => Date.parse(`${String(row.created_at).replace(' ', 'T')}Z`)).filter(Number.isFinite));
        const minutes = Number.isFinite(oldest) ? Math.max(0, Math.round((Date.now() - oldest) / 60000)) : 0;
        const attempts = Math.max(...rows.map((row) => Number(row.attempts) || 0));
        const lastError = rows.find((r) => r.last_error)?.last_error ?? null;
        this.log.warn(
            { jid, reason, messages: rows.length, menitTertunda: minutes, percobaan: attempts, maksPercobaan: MAX_ATTEMPTS, lastError },
            `pesan tertunda perlu ditindaklanjuti CS; pesan dilepas ke CS setelah ${minutes} menit/${attempts} percobaan (alasan ${reason})`,
        );
    }

    async recoverIncoming(sessionKey, transport) {
        const groups = new Map();
        for (const row of incomingRows(sessionKey)) {
            const rows = groups.get(row.jid) ?? [];
            rows.push(row);
            groups.set(row.jid, rows);
        }
        const jobs = [];
        for (const [jid, rows] of groups) {
            if (rows.some((r) => this.claimedIncoming.has(`${sessionKey}|${r.message_id}`))) continue;
            if (rows.some((r) => inboxExpired(r) || r.corrupt)) {
                this.#abandonIncoming(sessionKey, jid, 'pesan belum berhasil diproses setelah percobaan ulang');
                continue;
            }
            if (Date.parse(rows[0].next_attempt_at.replace(' ', 'T') + 'Z') > Date.now()) continue;
            const input = this.#inputOf(rows);
            for (const id of input.ids) this.claimedIncoming.add(`${sessionKey}|${id}`);
            jobs.push(this.#enqueue(`${sessionKey}|${jid}`, () => this.#runBatch(sessionKey, transport, jid, input)));
            if (jobs.length >= 3) break;
        }
        await Promise.all(jobs);
    }

    isBotMessage(id) {
        return Boolean(id) && this.store.isBotMessage(id);
    }

    isBusy() {
        if (this.buffers.size || this.deliveries.size || this.claimedIncoming.size) return true;

        return db.prepare('SELECT "key" FROM wa_sessions').all()
            .some((row) => pendingDeliveries(row.key).length > 0 || incomingRows(row.key).length > 0);
    }

    async #sendNote(sessionKey, transport, jid, text) {
        const id = transport.newMessageId();
        this.store.logMessage({ sessionKey, jid, direction: 'out', waMessageId: id, text });
        await transport.send(jid, { type: 'text', text }, id);
    }

    onOwnMessage(sessionKey, { jid, id, text = '' }) {
        if (!id || this.store.isBotMessage(id)) {
            return;
        }
        if (this.store.hasReceived?.(sessionKey, jid, id)) return;

        if (isAutoMessage(text)) {
            this.store.logMessage({ sessionKey, jid, direction: 'auto', waMessageId: id, text });
            this.log.info({ jid }, 'pesan otomatis WhatsApp Business, bot tetap menangani');
            if (releaseAutoHandovers({ sessionKey, jid }).length) this.log.info({ jid }, 'dikembalikan ke bot: yang dikira CS ternyata pesan otomatis');

            if (this.store.loadConversation(sessionKey, jid).step === 'new') {
                this.autoGreeted.set(`${sessionKey}|${jid}`, Date.now());
            }

            return;
        }

        const conversation = this.store.loadConversation(sessionKey, jid);

        const likelyAuto = storeMessageLooksAuto(sessionKey, jid, Date.now(), { readable: true });
        if (likelyAuto) {
            this.store.logMessage({ sessionKey, jid, direction: 'auto', waMessageId: id, text });
            this.log.info({ jid, id, alasan: likelyAuto }, 'pesan toko dianggap otomatis WhatsApp Business, bot tetap menangani');
            if (conversation.step === 'new') this.autoGreeted.set(`${sessionKey}|${jid}`, Date.now());

            return;
        }

        if (conversation.step !== 'handed_over') {
            this.log.info({ jid }, 'CS membalas dari HP, bot berhenti di nomor ini');
        }

        this.store.logMessage({ sessionKey, jid, direction: 'cs', waMessageId: id, text: text || null });

        this.store.markHandover(sessionKey, jid, 'CS membalas');
        cancelDeliveries(sessionKey, jid);

        const key = `${sessionKey}|${jid}`;
        for (const id of this.buffers.get(key)?.ids ?? []) this.claimedIncoming.delete(`${sessionKey}|${id}`);
        clearTimeout(this.buffers.get(key)?.timer);
        this.buffers.delete(key);
    }

    #enqueue(key, task) {
        const previous = this.queues.get(key) ?? Promise.resolve();
        const next = previous
            .then(task)
            .catch((error) => {
                const quiet = error.code === 'RECOVERY_PENDING' || /connection closed|timed? ?out|econnreset|enotfound|sedang tidak tersambung/i.test(error.message);
                this.log.error({ quiet, err: error.message, rincian: describeError(error), key }, 'gagal memproses pesan');
            })
            .finally(() => {
                if (this.queues.get(key) === next) this.queues.delete(key);
            });

        this.queues.set(key, next);

        return next;
    }

    async handle(sessionKey, transport, jid, { texts, hasImage, hasAudio = false, attachments = [], quoted = null, selfTest = false, ids = [] }) {
        if (!selfTest && !this.isActive()) {
            if (ids.length) this.#abandonIncoming(sessionKey, jid, 'jam aktif berakhir sebelum pesan selesai diproses');
            return;
        }

        await this.flushPending(sessionKey, transport, jid).catch((error) => {
            this.log.info({ jid, err: error.message, rincian: describeError(error) }, 'balasan sebelumnya masih dalam antrean');
        });

        const conversation = this.store.loadConversation(sessionKey, jid);

        if (conversation.step === 'handed_over') {
            this.#logHeld(jid, conversation, 'sebelum diproses');
            completeIncoming(sessionKey, ids);

            return;
        }

        const joined = texts.join('\n');
        if (joined.length > 6000 && ids.length) {
            this.#abandonIncoming(sessionKey, jid, 'pesan terlalu panjang untuk diproses otomatis; perlu CS');
            return;
        }
        const text = joined.slice(0, 6000);

        const key = `${sessionKey}|${jid}`;
        const salamAt = this.autoGreeted.get(key);
        this.autoGreeted.delete(key);
        const salamRecent = Boolean(salamAt && Date.now() - salamAt < 10 * 60 * 1000);
        const autoGreeted = conversation.step === 'new' && salamRecent;

        if (config.bot.mode === 'ai') {
            const history = conversation.step === 'new' ? [] : this.store.recentHistory?.(sessionKey, jid, ids.length ? ids : texts.length, 12) ?? [];
            const turn = await withDeadline(
                () => this.chat(conversation, { text, hasImage, hasAudio, attachments, quoted, history, who: key, sessionKey, jid, autoGreeted: salamRecent }, { media: this.media }),
                2 * config.ollama.timeoutMs + 15000, 'AI conversation turn',
            );
            const classified = { intent: turn.silent ? 'ai_diam' : 'ai', source: 'ai', selfTest };

            this.store.tagIncoming(sessionKey, jid, classified.intent);
            const heldNow = this.store.loadConversation(sessionKey, jid);
            if (heldNow.step === 'handed_over') {
                this.#logHeld(jid, heldNow, 'jawaban AI dibuang karena chat diambil CS saat diproses');
                completeIncoming(sessionKey, ids);

                return;
            }
            if (ids.length && !incomingRows(sessionKey).some((row) => ids.includes(row.message_id))) return;

            return this.#deliver(sessionKey, transport, jid, conversation, text, classified, { ...turn, inboxIds: ids });
        }

        const classified = await this.classify({
            text,
            hasImage,
            hasAudio,
            attachments,
            quoted,
            who: `${sessionKey}|${jid}`,
            step: conversation.step,
            knownProduct: conversation.product,
            history: this.store.recentHistory?.(sessionKey, jid, ids.length ? ids : texts.length) ?? [],
        });
        classified.selfTest = selfTest;

        this.store.tagIncoming(sessionKey, jid, classified.intent === 'custom' ? `pola: ${classified.pattern.name}` : classified.intent);

        if (this.store.loadConversation(sessionKey, jid).step === 'handed_over') { completeIncoming(sessionKey, ids); return; }
        if (ids.length && !incomingRows(sessionKey).some((row) => ids.includes(row.message_id))) return;

        const turn = decide(autoGreeted ? { ...conversation, autoGreeted: true } : conversation, classified, this.media);

        return this.#deliver(sessionKey, transport, jid, conversation, text, classified, { ...turn, inboxIds: ids });
    }

    async #deliver(sessionKey, transport, jid, conversation, text, classified, { actions, patch, inboxIds = [], retryable = false, retryAfterMs = 0, silent = '', unanswered = null, fakta = null, belumTahu = null, guard = null, pengetahuan = null, ai = null }) {
        let deferred = null;
        if (silent && !retryable && !actions.some((a) => a.type === 'handover')) {
            const held = /^balasan AI ditolak/.test(String(silent));
            actions = [...actions, { type: 'handover', reason: `${held ? 'balasan AI ditahan penjaga' : 'AI tidak dapat menjawab'}: ${loggedGuard(String(silent).slice(0, 160)) ?? ''}` }];
        }
        this.log.info(
            { jid, step: conversation.step, intent: classified.intent, product: classified.product, via: classified.source, next: patch.step ?? conversation.step },
            'pesan dikenali',
        );

        const who = this.store.phoneOf(jid) ? `+${this.store.phoneOf(jid)}` : jid.split('@')[0];
        const label = classified.intent === 'custom' ? `pola ${classified.pattern?.name}` : classified.intent;
        recordActivity({
            source: 'bot',
            action: `Pesan dari ${who} dikenali sebagai ${label}${classified.product ? ` (${classified.product})` : ''}${classified.source && classified.source !== 'rules' ? ` lewat ${classified.source}` : ''}`,
            detail: `"${text.slice(0, 120)}" · ${conversation.step} → ${patch.step ?? conversation.step}`,
        });

        db.transaction(() => {
            this.#queueTurn(sessionKey, transport, jid, conversation, classified, actions, patch, { fakta, belumTahu, guard, pengetahuan, ai });
            if (unanswered && !classified.selfTest && !retryable) recordUnanswered(unanswered);
            if (retryable) deferred = deferIncoming(sessionKey, inboxIds, silent, retryAfterMs);
            else completeIncoming(sessionKey, inboxIds);
        })();
        if (deferred) {
            const code = aiFailureCode(silent);
            const minutes = deferMinutes(deferred.delay);
            this.log.warn(
                { quiet: true, jid, kode: code, percobaan: deferred.attempt, maksPercobaan: deferred.attempts, menit: minutes },
                `balasan AI gagal (kode ${code}), pesan dicoba lagi dalam ${minutes} menit (percobaan ${deferred.attempt} dari ${deferred.attempts})`,
            );
        }
        await this.flushPending(sessionKey, transport, jid);
    }

    #queueTurn(sessionKey, transport, jid, conversation, classified, actions, patch, decision = {}) {
        let handover = null;

        const outgoing = actions.flatMap((action) => {
            if (action.type !== 'media') return [action];

            const files = () => this.media.files(action.kind, action.product, action.variant).map((file) => ({ ...action, type: 'file', file }));
            const links = this.media.links?.(action.kind, action.product, action.variant) ?? [];

            if (!links.length) return files();

            const [first, ...rest] = links;
            const shopWide = action.kind === 'katalog' && action.product && first === this.media.link?.('katalog', null);
            const produk = action.product && !shopWide ? productName(action.product) : 'produk';

            if (action.kind === 'katalog') {
                return [{ type: 'text', text: replies.catalogLink(first, produk) }, ...rest.map((link) => ({ type: 'text', text: link }))];
            }

            const lead = action.kind === 'size-chart' ? replies.sizeChartLink(first, produk) : first;

            return [{ type: 'text', text: lead ?? first }, ...files()];
        });

        let sentCount = 0;
        let suppressed = 0;

        for (const action of outgoing) {
            if (action.type === 'handover') {
                handover = action.reason;
                continue;
            }

            const logText = action.type === 'text' ? action.text : `[file] ${path.basename(action.file)}`;

            const clarifying = action.type === 'text' && replies.isClarify(action.text);
            if (!clarifying && this.store.recentlySent(sessionKey, jid, logText, REPEAT_WINDOW_MINUTES) >= REPEAT_LIMIT) {
                suppressed++;
                continue;
            }

            sentCount++;

            const id = transport.newMessageId();

            this.store.logMessage({
                sessionKey,
                jid,
                direction: 'out',
                waMessageId: id,
                text: logText,
                intent: classified.intent,
            });

            const deliverable = action.type === 'text' ? { ...action, text: replies.withFooter(action.text) } : action;
            enqueueDelivery(sessionKey, jid, classified.selfTest ? { ...deliverable, selfTest: true } : deliverable, id, classified.intent, false);
        }

        if (suppressed && !sentCount && !handover) {
            this.log.info({ jid }, 'pesan berulang, diserahkan ke CS');
            handover = 'pesan berulang';

            const notice = replies.handoverNotice();
            if (notice) {
                const id = transport.newMessageId();
                this.store.logMessage({ sessionKey, jid, direction: 'out', waMessageId: id, text: notice });
                enqueueDelivery(sessionKey, jid, { type: 'text', text: replies.withFooter(notice) }, id, classified.intent);
            }
        }

        this.log.info(
            {
                jid,
                balasan: sentCount,
                diredamKarenaBerulang: suppressed,
                serahKeCs: handover ?? null,
                langkah: patch.step ?? conversation.step,
                maksud: scrubbed(classified.intent),
                produk: scrubbed(classified.product ?? patch.product),
                pikirFakta: loggedThought(decision.fakta),
                pikirBelumTahu: loggedThought(decision.belumTahu),
                penjaga: loggedGuard(decision.guard),
                pengetahuanDikirim: knowledgeSent(decision.pengetahuan?.judul),
                hematToken: decision.pengetahuan?.hematToken ?? null,
                perkiraanTokenPrompt: decision.pengetahuan?.tokenPrompt ?? null,
                model: decision.ai?.model ?? null,
                durasiAiMs: decision.ai?.ms ?? null,
                tokenMasuk: decision.ai?.tokenMasuk ?? null,
                tokenKeluar: decision.ai?.tokenKeluar ?? null,
            },
            'hasil pemrosesan pesan',
        );

        const { step, ...rest } = patch;

        this.store.saveConversation(sessionKey, jid, handover ? rest : patch);

        if (!handover && step && step !== conversation.step) {
            this.store.logMessage({ sessionKey, jid, direction: 'step', text: step });
        }

        if (handover) {
            this.store.markHandover(sessionKey, jid, handover);
        }
    }

    returnHeldChats() {
        const returned = this.store.releaseUnreadableHandovers?.(new Date(), { log: this.log }) ?? [];
        const unlocked = this.store.releaseCsLocks?.() ?? [];
        this.store.expireConfirmations?.(new Date(), 15, { log: this.log });
        if (returned.length) {
            this.log.info({ chats: returned.length }, 'chat dikembalikan ke bot: tidak ada balasan CS yang terbaca');
            healed(`${returned.length} chat kembali dijawab bot setelah pesan perangkat toko tidak terbaca`, 'otomatis');
        }

        return [...returned, ...unlocked];
    }

    async flushPending(sessionKey, transport, onlyJid = null) {
        this.returnHeldChats();
        const jids = [...new Set(pendingDeliveries(sessionKey, onlyJid).map((row) => row.jid))];
        const results = await Promise.allSettled(jids.map((jid) => {
            const key = `${sessionKey}|${jid}`;
            if (this.deliveries.has(key)) return this.deliveries.get(key);
            const sending = this.#flushChat(sessionKey, transport, jid).finally(() => this.deliveries.delete(key));
            this.deliveries.set(key, sending);
            return sending;
        }));
        const failure = results.find((r) => r.status === 'rejected');
        if (failure) throw failure.reason;
    }

    async #flushChat(sessionKey, transport, jid) {
        while (true) {
            const row = pendingDeliveries(sessionKey, jid)[0];
            if (!row) return;
            const conv = this.store.loadConversation(sessionKey, jid);
            if (!row.staff && ['CS membalas', 'diambil alih dari konsol'].includes(conv.handover_reason)) {
                cancelDeliveries(sessionKey, jid);
                return;
            }
            if (!row.staff && Date.now() - Date.parse(`${row.created_at.replace(' ', 'T')}Z`) > 15 * 60000) {
                cancelDeliveries(sessionKey, jid);
                this.store.markHandover(sessionKey, jid, 'balasan gagal terkirim lebih dari 15 menit');
                this.log.warn({ jid, messageId: row.id }, 'balasan tertunda terlalu lama; perlu ditindaklanjuti CS');
                return;
            }
            if (!row.staff && !this.isActive() && !row.action.selfTest) return;
            if (!pendingDeliveries(sessionKey, jid).some((r) => r.id === row.id)) continue;
            try {
                await transport.send(jid, row.action, row.id, () => pendingDeliveries(sessionKey, jid).some((pending) => pending.id === row.id), { ignoreHold: Boolean(row.staff) });
            } catch (error) {
                const percobaan = this.#countDeliveryFailure(row.id);
                if (error && typeof error === 'object' && error.antrean) error.antrean.percobaan = percobaan;
                else noteDeliveryFailure(sessionKey, jid, error, { percobaan });
                throw error;
            }
            completeDelivery(row.id);
            this.deliveryAttempts.delete(row.id);
            this.log.info({ jid, id: row.id, jenis: row.action.type, teks: loggedReply(row.action), detikSejakDisiapkan: Math.max(0, Math.round((Date.now() - Date.parse(`${row.created_at.replace(' ', 'T')}Z`)) / 1000)), untukStaf: Boolean(row.staff) }, 'balasan terkirim');
        }
    }

    deliveryAttemptsOf(id) {
        return this.deliveryAttempts.get(id) ?? 0;
    }

    #countDeliveryFailure(id) {
        const attempts = (this.deliveryAttempts.get(id) ?? 0) + 1;
        this.deliveryAttempts.delete(id);
        this.deliveryAttempts.set(id, attempts);
        while (this.deliveryAttempts.size > 500) this.deliveryAttempts.delete(this.deliveryAttempts.keys().next().value);

        return attempts;
    }

    async sendNotice(sessionKey, transport, jid, text, deliveryId = null) {
        const id = deliveryId ?? transport.newMessageId();

        db.transaction(() => {
            if (!this.store.isBotMessage(id)) {
                this.store.logMessage({ sessionKey, jid, direction: 'out', waMessageId: id, text, intent: 'rekap' });
                enqueueDelivery(sessionKey, jid, { type: 'text', text }, id, 'rekap', true);
            }
        })();
        await this.flushPending(sessionKey, transport, jid);
    }

    async drain() {
        for (const [key, buffer] of this.buffers) {
            clearTimeout(buffer.timer);
            this.buffers.delete(key);
            this.#enqueue(key, buffer.run);
        }

        await Promise.all(this.queues.values());
    }
}

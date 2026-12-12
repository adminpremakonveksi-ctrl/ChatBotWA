import QRCode from 'qrcode';
import qrTerminal from 'qrcode-terminal';
import path from 'node:path';

import makeWASocket, {
    DisconnectReason,
    generateMessageIDV2,
    getContentType,
    isJidBroadcast,
    isJidGroup,
    isJidNewsletter,
    makeCacheableSignalKeyStore,
    normalizeMessageContent,
    proto,
} from 'baileys';

import { useSqliteAuthState } from './auth-state.js';
import { queueSilenceNotice, queueSilenceRecovery, silenceNoticeAllowed, CUSTOMER_SILENCE_NOTICE_MS, SILENCE_FROM, SILENCE_NOTICE_MS, SILENCE_UNTIL } from './alerts.js';
import { keyStatus } from './ai-keys.js';
import { storeMessageLooksAuto } from './bot/auto-messages.js';
import { catalogFailureFields, catalogOwner, NO_CATALOG_LINK_NOTE, recordSyncError, syncCatalog, testCatalog } from './bot/catalog.js';
import { BusinessAccountCheck } from './catalog-business.js';
import { healed } from './heal-log.js';
import { disconnectDetail, disconnectText, noteRelink, relinkSummary } from './relink-log.js';
import { logMessage, markHandover, markSeen, wasSeen } from './bot/store.js';
import { isBotActive, inWindow, localClock, localDateString } from './bot/schedule.js';
import { fixDeviceCacheNotifications, fixMexNotifications, makePlaceholderCache, sessionHandledLog } from './baileys-fixes.js';
import { conversationJid, isPn, learnFromKey, lidJidOf, setOwnIdentity, userOf, withLidFallback } from './lid.js';
import { loggedText } from './log-text.js';
import { MIME } from './bot/media.js';
import { config } from './config.js';
import { all, db, getSetting, now, run, setSetting } from './db.js';
import { keyStoreSummary } from './key-summary.js';
import { logger } from './logger.js';
import { MessageHealing, deviceOfJid } from './message-healing.js';
import { incomingRows } from './inbox.js';
import { withDeadline } from './deadline.js';
import { clearSessionState, enqueueDelivery, flushFailureFields, pendingDeliveries, preparedRetryMessage, rememberRetryMessage, retryMessage } from './delivery.js';
import { OutgoingMessages } from './outgoing-messages.js';
import { fixOwnDeviceRetries } from './own-device-retry.js';
import { ensurePreKeys } from './prekeys.js';
import { checkSilence, lastNetworkText, networkHourly, probeOnDisconnect } from './net-probe.js';
import { noteBeat } from './run-state.js';
import { noteDevices, noteIdentity, resetDevices } from './devices.js';
import { quietError } from './quiet-log.js';
import { describeError, wrapSocketErrors } from './error-detail.js';
import { resolveWaVersion } from './wa-version.js';
import { SendDeviceProbe, badRequestOfSessions } from './send-probe.js';
import { addProfile } from './node-profile.js';

const MAX_BACKOFF_MS = 60000;
const RECONNECTS_BEFORE_ALERT = 3;
const CATALOG_FIRST_DELAY_MS = 60000;
const CATALOG_RETRY_MS = [3 * 60000, 10 * 60000];
const CATALOG_LONG_RETRY_MS = [30 * 60000, 2 * 3600000, 6 * 3600000];
const INTAKE_REPORT_MS = 3600000;
const HEARTBEAT_MS = 10 * 60000;
const HEARTBEAT_LATE_MS = 5 * 60000;
const SILENCE_CHECK_MS = 5 * 60000;
const PREKEY_TOPUP_MS = 20 * 60000;
const PREKEY_FIRST_DELAY_MS = 5000;
const DISCONNECT_PROBE_MS = 20000;
const LID_SEND_MEMORY_MS = 24 * 3600000;
const LID_UNKNOWN_REPEAT_MS = 10 * 60000;
const LID_SEND_KEPT = 200;
const NODE_TAGS = ['message', 'receipt', 'notification', 'ack', 'presence', 'iq', 'ib', 'call', 'chatstate'];
const LAST_NODE_SETTING = 'incoming:last_node_at';

const describeFailure = (error, statusCode) => {
    const message = error?.message ?? null;

    return statusCode === 405 && message === 'Connection Failure' ? 'Connection Failure (kode 405)' : message;
};

const freshIntake = () => ({ events: 0, notify: 0, append: 0, customers: 0, ownDevices: 0, waiting: 0 });

const freshNodes = () => ({ ...Object.fromEntries(NODE_TAGS.map((tag) => [tag, 0])), lain: 0 });

const toIso = (at) => (at ? new Date(at).toISOString() : null);

const lastDigits = (jid) => userOf(jid).slice(-4);

const shortFailure = (error) => {
    const message = String(error?.message ?? '').trim();
    if (/^bad-request$/i.test(message)) return 'bad-request';
    const code = error?.code ?? error?.output?.statusCode ?? error?.statusCode;

    return String(code ?? (message || 'gagal')).slice(0, 60);
};

const settingIso = (value) => {
    if (!value) return null;
    const text = String(value);
    const date = new Date(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);

    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const shopClock = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at)).replace(':', '.');

const shopClockSeconds = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at)).replace(/:/g, '.');

const IGNORED_TYPES = new Set([
    'protocolMessage',
    'reactionMessage',
    'senderKeyDistributionMessage',
    'pollUpdateMessage',
    'messageContextInfo',
    'keepInChatMessage',
    'pinInChatMessage',
    'editedMessage',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const ignoredJid = (jid) =>
    Boolean(isJidBroadcast(jid) || isJidNewsletter(jid) || (!config.allowGroups && isJidGroup(jid)));

const isRecent = (message) => Date.now() / 1000 - Number(message.messageTimestamp ?? 0) < 120;

const CATCH_UP_SECONDS = 15 * 60;
export const isRecentCatchUp = (message, now = Date.now()) => now / 1000 - Number(message?.messageTimestamp ?? 0) < CATCH_UP_SECONDS;

export class Session {
    constructor(row, bot, deps = {}) {
        this.makeSocket = deps.makeSocket ?? makeWASocket;
        this.fetchVersion = deps.fetchVersion ?? resolveWaVersion;
        this.authState = deps.authState ?? useSqliteAuthState;
        this.probeDisconnectNetwork = deps.probeOnDisconnect ?? probeOnDisconnect;
        this.bot = bot;
        this.id = row.id;
        this.key = row.key;
        this.outgoing = new OutgoingMessages(row.key);
        this.label = row.label;

        this.socket = null;
        this.state = 'disconnected';
        this.qr = null;
        this.qrExpiresAt = null;
        this.me = null;
        this.phoneNumber = row.phone_number ?? null;
        this.lastError = null;

        this.attempts = 0;
        this.starting = null;
        this.stopping = false;
        this.reconnectTimer = null;
        this.generation = 0;
        this.intake = freshIntake();
        this.nodes = freshNodes();
        this.beatNodes = freshNodes();
        this.messageProfile = {};
        this.beatMessageProfile = {};
        this.beatCustomers = 0;
        this.beatOwnDevices = 0;
        this.lastNodeAt = null;
        this.lastMessageNodeAt = null;
        this.lastNodeSavedAt = 0;
        this.silenceAlerted = false;
        this.startedAt = null;
        this.now = deps.now ?? Date.now;
        this.hourTimer = null;
        this.beatTimer = null;
        this.silenceTimer = null;
        this.prekeyTimer = null;
        this.prekeyFirstTimer = null;
        this.prekeyRunning = false;
        this.prekeys = { jumlah: null, pada: null, diunggah: null };
        this.nextBeatAt = null;
        this.drops = 0;
        this.lastStatusCode = null;
        this.refuse405Since = null;
        this.refuse405Count = 0;
        this.waVersion = null;
        this.disconnectProbe = null;
        this.forceVersionRefresh = false;
        this.versionLabel = null;
        this.connectedAt = null;
        this.disconnectedAt = null;
        this.retryCounterCache = makePlaceholderCache();
        this.decryptCache = makePlaceholderCache(15 * 60000);
        this.userDevicesCache = null;
        this.lidSendMemory = new Map();
        this.mainDeviceMemory = new Map();
        this.lidUnknownNoted = new Map();
        this.allRoutesNoted = new Map();
        this.sendDeadlineMs = deps.sendDeadlineMs ?? 120000;
        this.log = logger.child({ session: row.key });
        this.sendProbe = new SendDeviceProbe({
            log: this.log,
            clock: this.now,
            cache: () => this.userDevicesCache,
            isConnected: (socket) => this.state === 'connected' && this.socket === socket,
        });
        this.catalogFailures = 0;
        this.catalogAttempts = 0;
        this.catalogFailedSince = null;
        this.businessCheck = new BusinessAccountCheck({ log: this.log, clock: this.now });
        this.healing = new MessageHealing({
            onUnresolvedOwn: (key) => {
                if (!this.bot.isBotMessage(key.id)) markHandover(this.key, conversationJid(key.remoteJid), 'pesan perangkat toko belum terbaca');
            },
            likelyAuto: (pending) => this.#likelyAutoOwn(pending),
            socket: () => this.state === 'connected' ? this.socket : null,
            reconnect: (socket) => {
                if (socket === this.socket && !this.stopping) socket.end(new Error('Pemulihan enkripsi: menyambung ulang tanpa menghapus sesi'));
            },
            wasSeen: (id) => wasSeen(this.key, id),
            markSeen: (id) => markSeen(this.key, id),
            ownDevice: () => {
                const device = /:(\d+)@/.exec(this.socket?.user?.id ?? this.socket?.user?.lid ?? '')?.[1];

                return device === undefined ? null : Number(device);
            },
            log: this.log,
            read: () => {
                try { return JSON.parse(getSetting('healing:' + this.key) || 'null'); } catch { return null; }
            },
            write: (state) => setSetting('healing:' + this.key, JSON.stringify(state)),
        });
        this.baileysLog = sessionHandledLog(logger.child({ session: row.key }, { level: 'warn' }), this.log);
    }

    async start() {
        if (this.starting) {
            return this.starting;
        }

        if (this.state === 'connected') {
            return;
        }
        if (this.socket && ['connecting', 'qr'].includes(this.state)) return;

        this.stopping = false;
        this.startedAt ??= this.now();
        this.#startTimers();
        this.healing.start();
        clearTimeout(this.reconnectTimer);
        const generation = ++this.generation;
        const starting = this.#connect(generation).catch(async (error) => {
            if (this.stopping || generation !== this.generation) return;
            this.lastError = error.message;
            this.socket?.end(error);
            this.socket = null;
            await this.#setState('disconnected', { last_error: error.message });
            this.#scheduleReconnect();
            throw error;
        }).finally(() => {
            if (this.starting === starting) this.starting = null;
        });
        this.starting = starting;

        return this.starting;
    }

    async #connect(generation) {
        await this.#setState('connecting');

        const { state, saveCreds, clear } = await this.authState(this.id);
        this.clearCredentials = clear;

        const forcedVersion = this.forceVersionRefresh;
        this.forceVersionRefresh = false;
        const refreshFor405 = this.lastStatusCode === 405;
        const resolved = await this.fetchVersion({ timeout: 10000, force: forcedVersion || refreshFor405 });
        const { version } = resolved;
        this.waVersion = version;
        this.#noteVersion(resolved);
        if (refreshFor405) {
            this.log.info(
                { versi: Array.isArray(version) ? version.join('.') : null, sumber: resolved.source ?? null, terbaru: resolved.isLatest ?? null },
                `versi WhatsApp Web disegarkan karena kode 405: versi ${Array.isArray(version) ? version.join('.') : 'tidak diketahui'} (sumber ${resolved.source ?? 'tidak diketahui'})`,
            );
        }
        if (this.stopping || generation !== this.generation) return;

        const connectionLog = sessionHandledLog(this.baileysLog, this.log, () => {
            if (this.socket === socket && !this.stopping) {
                socket.end(new Error('Koneksi WhatsApp tidak merespons; menyambung ulang'));
            }
            return true;
        }, (detail) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return true;
            try { return this.healing.failed(detail); }
            catch (error) {
                this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal menyimpan status pemulihan pesan');
                return false;
            }
        }, new Map(), (level, first, message) => {
            if (!/identity changed/i.test(String(message ?? ''))) return;
            noteIdentity({
                log: this.log,
                jid: first?.jid ?? first?.senderJid ?? first?.key?.remoteJid ?? first?.remoteJid ?? null,
                message: first?.err?.message ?? message,
                at: new Date(this.now()),
            });
        });
        const userDevicesCache = makePlaceholderCache(5 * 60000);
        this.userDevicesCache = userDevicesCache;
        const socket = this.makeSocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, this.baileysLog),
            },
            logger: connectionLog,
            browser: ['ChatBot Prema', 'Chrome', '1.0.0'],
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            keepAliveIntervalMs: 25000,
            fireInitQueries: false,
            defaultQueryTimeoutMs: 120000,
            shouldIgnoreJid: (jid) => ignoredJid(jid),
            placeholderResendCache: makePlaceholderCache(),
            msgRetryCounterCache: this.retryCounterCache,
            userDevicesCache,
            getMessage: async (key) => retryMessage(this.key, key),
            patchMessageBeforeSending: (message) => this.outgoing.prepare(message),
        });

        this.socket = socket;
        wrapSocketErrors(socket);
        this.sendProbe.install(socket);
        clearTimeout(this.connectionTimer);
        this.connectionTimer = setTimeout(() => {
            if (!this.stopping && this.socket === socket && generation === this.generation && this.state === 'connecting') {
                this.log.info('sambungan WhatsApp terlalu lama menunggu; mencoba koneksi baru');
                socket.end(new Error('Timed Out: WhatsApp handshake'));
            }
        }, 120000);
        this.connectionTimer.unref?.();

        withLidFallback(socket.signalRepository, undefined, this.decryptCache, async (jid) => {
            const address = socket.signalRepository.jidToSignalProtocolAddress(jid);
            const { [address]: record } = await state.keys.get('session', [address]);

            return record;
        });
        this.#learnOwnLid(state.creds.me);
        fixMexNotifications(socket);
        socket.ws?.on?.('frame', (frame) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            this.#countNode(frame);
        });
        fixDeviceCacheNotifications(socket, userDevicesCache);
        socket.ws?.on?.('CB:notification', (node) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            if (node?.attrs?.type !== 'devices') return;
            noteDevices({ key: this.key, node, log: this.log, at: new Date(this.now()) });
        });
        const isCurrent = () => !this.stopping && generation === this.generation && this.socket === socket;
        fixOwnDeviceRetries(socket, {
            getMessage: async (key) => retryMessage(this.key, key),
            retry: (key, participant, count, message) => this.outgoing.retryOwnDevice(socket, key, participant, count, message, isCurrent),
            cache: this.retryCounterCache,
            log: this.log,
            isCurrent,
        });

        socket.ev.on('creds.update', () => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            saveCreds().catch((error) => this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal menyimpan sesi WhatsApp'));
        });
        socket.ev.on('creds.update', (update) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            if (update?.me) this.#learnOwnLid({ ...state.creds.me, ...update.me });
        });
        socket.ev.on('connection.update', (update) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            this.#onConnectionUpdate(update, socket).catch((error) => {
                this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal memproses status WhatsApp');
                if (!this.stopping && generation === this.generation) this.#scheduleReconnect();
            });
        });
        socket.ev.on('messages.upsert', (event) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            this.#countIntake(event);
            this.#onMessages(event).catch((error) => this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal memproses pesan WhatsApp'));
        });
        socket.ev.on('messages.update', (updates) => {
            if (this.stopping || generation !== this.generation || this.socket !== socket) return;
            this.#onMessageUpdates(updates);
        });
    }

    #onMessageUpdates(updates) {
        for (const { key, update } of updates ?? []) {
            const code = update?.status === 0 ? update.messageStubParameters?.[0] : null;
            if (!key?.fromMe || !key.id || code == null) continue;
            const botMessage = this.bot.isBotMessage(key.id);
            const own = [this.socket?.user?.id, this.socket?.user?.lid].filter(Boolean).map(userOf);
            const toOwnDevice = own.includes(userOf(key.remoteJid));
            const detail = { code: String(code), messageId: key.id, chat: key.remoteJid, botMessage };
            if (toOwnDevice) {
                const retried = this.outgoing.ownRetryOf(key.id);
                const retriedToThisDevice = Boolean(retried) && deviceOfJid(retried.participant) === deviceOfJid(key.remoteJid);
                this.log.warn({ ...detail, quiet: true, device: deviceOfJid(key.remoteJid), retriedToThisDevice, secondsAfterRetry: retried ? Math.round((Date.now() - retried.at) / 1000) : null }, 'WhatsApp menolak satu salinan pesan untuk perangkat toko yang lain, bukan pesan ke pelanggan');
                continue;
            }
            this.log.warn(detail, botMessage
                ? 'WhatsApp menolak satu balasan bot ke pelanggan, jadi pesan itu mungkin tidak sampai'
                : 'WhatsApp menolak satu pesan dari perangkat toko');
        }
    }

    async #onConnectionUpdate({ connection, lastDisconnect, qr }, socket) {
        if (qr) {
            clearTimeout(this.connectionTimer);
            this.qr = await QRCode.toDataURL(qr, { margin: 1, width: 360 });
            this.awaitingScan = true;
            this.qrExpiresAt = Date.now() + 20000;
            await this.#setState('qr');

            if (config.printQrInTerminal) {
                qrTerminal.generate(qr, { small: true });
                this.log.info('scan QR di atas dari HP: WhatsApp > Perangkat tertaut');
            }
        }

        if (connection === 'open') {
            clearTimeout(this.connectionTimer);
            this.qr = null;
            this.qrExpiresAt = null;
            this.attempts = 0;
            this.lastError = null;
            this.me = this.socket?.user ?? null;
            if (this.awaitingScan) {
                this.awaitingScan = false;
                noteRelink('nomor ditautkan', { perangkat: deviceOfJid(this.socket?.user?.id) });
            }
            this.phoneNumber = this.me?.id ? this.me.id.split(':')[0].split('@')[0] : null;

            await this.#setState('connected', {
                phone_number: this.phoneNumber,
                push_name: this.me?.name ?? null,
                last_connected_at: now(),
                last_error: null,
            });
            if (this.stopping || this.socket !== socket) return;

            this.log.info({ number: this.phoneNumber, offlineDetik: this.disconnectedAt ? Math.round((this.now() - this.disconnectedAt) / 1000) : null }, 'tersambung');
            this.connectedAt = this.now();
            this.disconnectedAt = null;
            this.lastStatusCode = null;
            this.refuse405Since = null;
            this.refuse405Count = 0;
            this.disconnectProbe = null;
            this.healing.tick();
            clearTimeout(this.reconnectTimer);
            clearInterval(this.deliveryTimer);
            const flush = () => Promise.resolve().then(() => this.bot.flushPending?.(this.key, this)).catch((error) => {
                const quiet = error.code === 'RECOVERY_PENDING' || /connection closed|timed? ?out|econnreset|enotfound|sedang tidak tersambung/i.test(error.message);
                this.log.warn({
                    quiet,
                    err: error.message,
                    rincian: describeError(error),
                    ...flushFailureFields(this.key, error),
                    pending: pendingDeliveries(this.key).length,
                }, 'balasan tertunda, akan dikirim ulang otomatis');
            }).then(() => {
                if (this.state === 'connected' && this.socket === socket) return this.bot.recoverIncoming?.(this.key, this);
            }).catch((error) => this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal melanjutkan pesan masuk tertunda'));
            flush();
            this.deliveryTimer = setInterval(flush, 30000);
            this.deliveryTimer.unref?.();
            clearTimeout(this.prekeyFirstTimer);
            this.prekeyFirstTimer = setTimeout(() => this.#topUpPreKeys(), PREKEY_FIRST_DELAY_MS);
            this.prekeyFirstTimer.unref?.();
            clearInterval(this.inboxTimer);
            this.inboxTimer = setInterval(() => {
                if (this.state === 'connected' && this.socket === socket) {
                    this.bot.recoverIncoming?.(this.key, this)?.catch((error) => this.log.error({ err: error.message, rincian: describeError(error) }, 'gagal melanjutkan pesan masuk tertunda'));
                }
            }, 5000);
            this.inboxTimer.unref?.();
            this.#learnOwnLid(this.socket?.user);

            clearInterval(this.catalogTimer);
            clearTimeout(this.catalogRetry);
            this.catalogRetry = setTimeout(() => this.syncCatalogWithRetry(), CATALOG_FIRST_DELAY_MS);
            this.catalogTimer = setInterval(() => this.syncCatalogWithRetry(), 6 * 3600000);
        }

        if (connection === 'close') {
            clearTimeout(this.connectionTimer);
            clearTimeout(this.catalogRetry);
            clearInterval(this.catalogTimer);
            clearInterval(this.deliveryTimer);
            clearInterval(this.inboxTimer);
            clearTimeout(this.prekeyFirstTimer);
            this.drops++;
            this.connectedAt = null;
            this.disconnectedAt ??= this.now();

            const statusCode = lastDisconnect?.error?.output?.statusCode ?? null;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            this.socket = null;
            this.qr = null;
            this.userDevicesCache = null;
            this.lastStatusCode = statusCode;
            this.lastError = describeFailure(lastDisconnect?.error, statusCode);
            this.#probeDisconnect(statusCode);

            if (loggedOut) {
                const why = disconnectDetail(lastDisconnect?.error);
                this.healing.stop();
                noteRelink('dilepas dari HP', disconnectText(why));
                await this.clearCredentials?.();
                this.healing.reset();
                this.#wipeDeviceState();
                await this.#setState('logged_out', { last_error: 'Perangkat dilepas dari HP. Scan QR lagi.' });
                const relink = relinkSummary(7);
                this.log.warn(
                    { ...why, tautan7Hari: { ditautkan: relink.paired, dilepas: relink.released, dilepasTerakhir: relink.lastReleasedAt } },
                    `sesi dilepas dari HP, kredensial dibersihkan; 7 hari terakhir ${relink.paired} kali ditautkan dan ${relink.released} kali dilepas`,
                );
                this.log.info({ kodePutus: why.statusCode, alasan: why.reason }, 'bot berhenti menyambung sampai ditautkan ulang');

                return;
            }

            if (statusCode === DisconnectReason.connectionReplaced) {
                this.healing.stop();
                await this.#setState('replaced', { last_error: this.lastError });
                this.log.error(
                    { statusCode, error: this.lastError },
                    'nomor ini diambil alih program lain yang memakai kunci WhatsApp yang sama; bot berhenti menyambung',
                );

                return;
            }

            await this.#setState('disconnected', { last_error: this.lastError });

            if (this.stopping) {
                return;
            }

            this.#scheduleReconnect(statusCode);
        }
    }

    #scheduleReconnect(statusCode = null) {
        if (this.stopping || ['logged_out', 'replaced'].includes(this.state)) return;
        clearTimeout(this.reconnectTimer);
        const delay = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** Math.min(this.attempts++, 6));
        this.log.info({ delay, statusCode, error: this.lastError, versi: this.waVersion?.join('.') ?? null, jaringan: lastNetworkText() }, 'menyambung ulang');
        this.#reportProbe(statusCode);
        const refusals = this.#note405(statusCode);
        if (refusals || this.attempts === RECONNECTS_BEFORE_ALERT) {
            this.log.error(
                { statusCode, error: this.lastError, attempts: this.attempts, ...(refusals ?? {}) },
                statusCode === 405
                    ? 'WhatsApp menolak sambungan bot (kode 405): versi WhatsApp Web yang dipakai bot sudah terlalu lama'
                    : `WhatsApp belum tersambung lagi setelah ${this.attempts} kali mencoba; bot terus mencoba`,
            );
        }

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.start().catch((error) => this.log.error(error, 'gagal menyambung ulang'));
        }, delay);
        this.reconnectTimer.unref?.();
    }

    #note405(statusCode) {
        if (statusCode !== 405) return null;
        this.refuse405Since ??= this.now();
        this.refuse405Count = (this.refuse405Count ?? 0) + 1;
        const since = shopClockSeconds(this.refuse405Since);
        const minutes = Math.max(0, Math.round((this.now() - this.refuse405Since) / 60000));
        this.log.warn(
            { quiet: true, kode: 405, sejak: since, kali: this.refuse405Count, menit: minutes },
            `WhatsApp menolak sambungan sejak ${since} (${this.refuse405Count} kali, ${minutes} menit)`,
        );

        return { penolakanSejak: since, penolakanKali: this.refuse405Count, penolakanMenit: minutes };
    }

    #probeDisconnect(statusCode) {
        this.disconnectProbe = withDeadline(
            () => this.probeDisconnectNetwork({ statusCode, error: this.lastError, log: this.log }),
            DISCONNECT_PROBE_MS,
            'pemeriksaan jaringan saat putus',
        ).catch((error) => {
            this.log.info({ err: error.message }, 'pemeriksaan jaringan saat putus terhenti');

            return null;
        });
    }

    #reportProbe(statusCode) {
        const probe = this.disconnectProbe;
        if (!probe) return;
        probe.then((snapshot) => {
            if (!snapshot) return;
            const jaringan = lastNetworkText();
            this.log.info(
                { statusCode, internet: snapshot.internet ?? null, jaringan, versi: this.waVersion?.join('.') ?? null },
                `hasil pemeriksaan jaringan saat putus: ${jaringan}`,
            );
        }).catch((error) => {
            quietError(this.log, { kind: 'hasil-periksa-putus', error, message: 'hasil pemeriksaan jaringan saat putus tidak bisa ditulis', detail: { statusCode } });
        });
    }

    refreshConnection(reason = 'Pemulihan sambungan: menyegarkan soket tanpa menghapus kredensial') {
        const socket = this.socket;
        if (this.state !== 'connected' || !socket) return false;
        this.forceVersionRefresh = true;
        socket.end(new Error(reason));

        return true;
    }

    keySummary() {
        return keyStoreSummary(this.id, this.socket?.authState?.creds ?? {});
    }

    healthState() {
        const pending = this.healing?.state?.pending ?? [];

        return {
            key: this.key,
            state: this.state,
            connected: this.state === 'connected',
            startedAt: this.startedAt,
            connectedAt: this.connectedAt,
            lastNodeAt: this.lastNodeAt,
            lastMessageNodeAt: this.lastMessageNodeAt,
            lastCustomerAt: settingIso(getSetting('incoming:last_at')),
            nodes: { ...this.nodes },
            messageProfile: { ...this.messageProfile },
            intake: { ...this.intake },
            prekeys: { ...this.prekeys },
            version: this.waVersion ? this.waVersion.join('.') : null,
            lastStatusCode: this.lastStatusCode,
            lastError: this.lastError,
            pendingCustomers: pending.filter((item) => !item?.key?.fromMe).length,
            pending: pending.length,
        };
    }

    async #onMessages({ messages, type }) {
        for (const message of messages) {
            if (message.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
                this.intake.waiting++;
                continue;
            }
            if (message.message) this.healing.received(message.key);
            if (message.key?.fromMe && this.bot.isBotMessage(message.key.id)) rememberRetryMessage(this.key, message);
            learnFromKey(message.key);
            const jid = conversationJid(message.key.remoteJid ?? '');

            if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;
            if (!config.allowGroups && jid.endsWith('@g.us')) continue;

            const content = normalizeMessageContent(message.message);
            const contentType = getContentType(content);

            if (!contentType || IGNORED_TYPES.has(contentType)) {
                if (contentType === 'reactionMessage' && !message.key.fromMe) {
                    this.log.info({ from: jid, type: contentType, id: message.key.id }, 'reaksi emoji pelanggan dicatat, tidak dibalas bot');
                }
                continue;
            }

            const text =
                content?.conversation ??
                content?.extendedTextMessage?.text ??
                content?.imageMessage?.caption ??
                content?.videoMessage?.caption ??
                content?.documentMessage?.caption ??
                '';

            const selfTest = Boolean(message.key.fromMe && this.#isSelfChat(jid));

            if (selfTest) {
                if (this.bot.isBotMessage(message.key.id) || !isRecent(message)) continue;
            } else if (message.key.fromMe) {
                this.intake.ownDevices++;
                this.beatOwnDevices++;
                this.bot.onOwnMessage(this.key, { jid, id: message.key.id, text });
                continue;
            } else if (type !== 'notify') {
                if (!isRecentCatchUp(message)) {
                    const timestamp = Number(message.messageTimestamp ?? 0) * 1000;
                    const recent = timestamp >= Date.now() - 24 * 3600000;
                    const duringBotHours = isBotActive(new Date(timestamp));
                    if (recent) {
                        const late = { jid, id: message.key.id, text: text || Session.attachmentOf(contentType, content)?.note || '[pesan tertunda]' };
                        if (duringBotHours) this.bot.onMissedIncoming?.(this.key, late);
                        else this.bot.onRecordedIncoming?.(this.key, late);
                    }
                    this.log.info({ from: jid, type, id: message.key.id, usiaJam: Math.round((Date.now() - timestamp) / 3600000), alasan: !recent ? 'lebih dari 24 jam, bukan pesan yang menunggu bot' : duringBotHours ? 'pesan malam yang terlambat, chat diserahkan ke CS' : 'di luar jam aktif bot, dicatat di daftar Percakapan tanpa dibalas' }, 'pesan lama dari sinkronisasi dilewati');
                    continue;
                }
                this.log.info({ from: jid, type }, 'pesan tertunda saat menyambung ulang, tetap dibalas');
            }

            const attachment = Session.attachmentOf(contentType, content);
            const hasImage = ['gambar', 'video', 'file'].includes(attachment?.kind);
            const hasAudio = attachment?.kind === 'suara';

            const quoted = Session.quotedText(content);

            const logged = loggedText(text);
            this.log.info({ from: jid, type: contentType, ...(logged === undefined ? {} : { teks: logged }), selfTest }, selfTest ? 'pesan uji dari nomor sendiri' : 'pesan masuk');
            if (!selfTest) this.#noteIncoming();

            this.bot.onIncoming(this.key, this, { jid, id: message.key.id, text, hasImage, hasAudio, attachment, quoted, selfTest });
        }
    }

    #noteVersion({ version, source = null, isLatest = null, failures = [] }) {
        const text = Array.isArray(version) ? version.join('.') : 'tidak diketahui';
        const label = `${text}|${source}`;
        if (this.versionLabel === label) return;
        this.versionLabel = label;
        this.log.info({ versi: text, sumber: source, terbaru: isLatest, gagal: failures }, 'versi WhatsApp Web yang dipakai');
        if (isLatest === false) {
            this.log.warn({ quiet: true, versi: text, sumber: source, gagal: failures }, 'versi WhatsApp Web terbaru tidak bisa diambil, bot memakai versi simpanan');
        }
    }

    #countIntake({ messages, type }) {
        this.intake.events += messages?.length ?? 0;
        if (type === 'notify' || type === 'append') this.intake[type] += messages?.length ?? 0;
    }

    #noteIncoming() {
        this.intake.customers++;
        this.beatCustomers++;
        try {
            setSetting('incoming:last_at', now());
            setSetting('incoming:last_day', localDateString(new Date(this.now()), config.bot.timezone));
        } catch (error) {
            this.log.info({ err: error.message }, 'waktu pesan pelanggan terakhir tidak tersimpan');
        }
    }

    #hourlyState() {
        const rows = all(
            `SELECT direction, COUNT(*) AS n FROM message_log WHERE session_key = ? AND created_at >= datetime('now', '-1 hours') GROUP BY direction`,
            [this.key],
        );
        const drops = this.drops;
        this.drops = 0;
        const nodes = this.nodes;
        this.nodes = freshNodes();
        const messageProfile = this.messageProfile;
        this.messageProfile = {};

        return {
            keadaan: this.state,
            tersambungMenit: this.connectedAt ? Math.round((this.now() - this.connectedAt) / 60000) : null,
            putusSejam: drops,
            botAktif: isBotActive(),
            riwayatSejam: Object.fromEntries(rows.map((row) => [row.direction, row.n])),
            antreanKeluar: pendingDeliveries(this.key).length,
            antreanMasuk: incomingRows(this.key).length,
            pemulihan: this.healing.report(),
            jenisPesanMasuk: messageProfile,
            pesanPelangganTerakhir: getSetting('incoming:last_at'),
            node: nodes,
            jenisPesanMasuk: messageProfile,
            nodeTerakhir: toIso(this.lastNodeAt),
            pesanTerakhir: toIso(this.lastMessageNodeAt),
            kunciSekaliPakai: { ...this.prekeys },
            jaringan: networkHourly(),
        };
    }

    #reportIntake() {
        const summary = this.intake;
        this.intake = freshIntake();
        let state;
        try { state = this.#hourlyState(); } catch (error) { state = { keadaanTidakTerbaca: error.message }; }
        this.log.info({ ...summary, ...state }, 'ringkasan pesan satu jam');
    }

    #startTimers() {
        this.hourTimer ??= this.#unrefTimer(setInterval(() => this.#reportIntake(), INTAKE_REPORT_MS));
        this.beatTimer ??= this.#unrefTimer(setInterval(() => this.#beat(), HEARTBEAT_MS));
        this.silenceTimer ??= this.#unrefTimer(setInterval(() => this.#checkSilence(), SILENCE_CHECK_MS));
        this.prekeyTimer ??= this.#unrefTimer(setInterval(() => this.#topUpPreKeys(), PREKEY_TOPUP_MS));
        this.nextBeatAt ??= this.now() + HEARTBEAT_MS;
    }

    #unrefTimer(timer) {
        timer.unref?.();

        return timer;
    }

    #stopTimers() {
        for (const name of ['hourTimer', 'beatTimer', 'silenceTimer', 'prekeyTimer']) {
            clearInterval(this[name]);
            this[name] = null;
        }
        clearTimeout(this.prekeyFirstTimer);
        this.prekeyFirstTimer = null;
        this.nextBeatAt = null;
    }

    #beat() {
        try {
            this.#writeBeat();
        } catch (error) {
            this.log.info({ err: error.message }, 'denyut bot tidak tercatat');
        }
    }

    #writeBeat() {
        const late = this.nextBeatAt === null ? 0 : this.now() - this.nextBeatAt;
        this.nextBeatAt = (this.nextBeatAt === null ? this.now() : this.nextBeatAt) + HEARTBEAT_MS;
        if (late > HEARTBEAT_LATE_MS) {
            this.log.warn({ terlambatMenit: Math.round(late / 60000) }, 'denyut bot terlambat');
        }

        const nodes = this.beatNodes;
        const messageProfile = this.beatMessageProfile;
        this.beatMessageProfile = {};
        const customers = this.beatCustomers;
        const ownDevices = this.beatOwnDevices;
        this.beatNodes = freshNodes();
        this.beatCustomers = 0;
        this.beatOwnDevices = 0;

        const line = {
            keadaan: this.state,
            tersambungMenit: this.connectedAt ? Math.round((this.now() - this.connectedAt) / 60000) : null,
            node: nodes,
            nodeTerakhir: toIso(this.lastNodeAt),
            pesanTerakhir: toIso(this.lastMessageNodeAt),
            pelangganTerakhir: settingIso(getSetting('incoming:last_at')),
            pelanggan: customers,
            perangkat: ownDevices,
            kunciSekaliPakai: this.prekeys.jumlah,
            kunciPada: toIso(this.prekeys.pada),
            antreanKeluar: pendingDeliveries(this.key).length,
            antreanMasuk: incomingRows(this.key).length,
            botAktif: isBotActive(),
        };

        try { noteBeat({ pada: new Date(this.now()).toISOString(), keadaan: this.state }); } catch (error) { this.log.info({ err: error.message }, 'denyut bot tidak tersimpan'); }
        this.log.info(line, 'denyut bot');
    }

    #countNode(frame) {
        if (!frame || frame instanceof Uint8Array) return;
        const tag = String(frame.tag ?? '');
        if (!tag) return;

        this.lastNodeAt = this.now();
        if (tag === 'message') {
            addProfile(this.messageProfile, frame);
            addProfile(this.beatMessageProfile, frame);
            this.lastMessageNodeAt = this.lastNodeAt;
            this.#persistLastMessageNode();
            if (this.silenceAlerted) {
                this.silenceAlerted = false;
                queueSilenceRecovery(this.lastMessageNodeAt);
            }
        }

        const bucket = NODE_TAGS.includes(tag) ? tag : 'lain';
        this.nodes[bucket] = (this.nodes[bucket] ?? 0) + 1;
        this.beatNodes[bucket] = (this.beatNodes[bucket] ?? 0) + 1;
    }

    #persistLastMessageNode() {
        if (this.lastNodeSavedAt && this.now() - this.lastNodeSavedAt < 60000) return;
        this.lastNodeSavedAt = this.now();
        try { setSetting(LAST_NODE_SETTING, new Date(this.lastNodeSavedAt).toISOString().slice(0, 19).replace('T', ' ')); } catch (error) { this.log.info({ err: error.message }, 'waktu pesan WhatsApp terakhir tidak tersimpan'); }
    }

    #checkSilence() {
        if (this.state !== 'connected') return;
        try {
            this.#queueSilenceNoticeIfDue();
            checkSilence([this], this.log, this.now());
        } catch (error) {
            this.log.info({ err: error.message }, 'pemeriksaan pesan diam terhenti');
        }
    }

    #queueSilenceNoticeIfDue() {
        const at = this.now();
        if (this.state !== 'connected') return;
        const date = new Date(at);
        if (!inWindow(localClock(date, config.bot.timezone).minutes, SILENCE_FROM, SILENCE_UNTIL)) return;
        if (getSetting('incoming:last_day') !== localDateString(date, config.bot.timezone)) return;

        const customerIso = settingIso(getSetting('incoming:last_at'));
        const customerAt = customerIso ? Date.parse(customerIso) : null;
        const nodeSilent = this.lastMessageNodeAt !== null && at - this.lastMessageNodeAt >= SILENCE_NOTICE_MS;
        const customerSilent = customerAt !== null && at - customerAt >= CUSTOMER_SILENCE_NOTICE_MS;
        if (!nodeSilent && !customerSilent) return;
        if (!silenceNoticeAllowed(at)) return;

        const kind = nodeSilent ? 'pesan' : 'pelanggan';
        const since = nodeSilent ? this.lastMessageNodeAt : customerAt;
        const queued = queueSilenceNotice({ since, keyState: keyStatus()[0]?.state ?? null, kind, at });
        if (!queued) return;
        this.silenceAlerted = true;
        this.log.info({ sejak: shopClock(since), jenis: kind }, 'pemilik dikabari: bot tersambung tetapi tidak menerima pesan');
    }

    #topUpPreKeys() {
        const socket = this.socket;
        if (this.state !== 'connected' || !socket || this.prekeyRunning) return;
        this.prekeyRunning = true;
        ensurePreKeys({ socket, log: this.log }).then((result) => {
            if (!result?.ok || result.count === null) return;
            this.prekeys = { jumlah: result.count, pada: this.now(), diunggah: result.uploaded || this.prekeys.diunggah };
        }).catch((error) => this.log.info({ err: error.message }, 'pemeriksaan kunci sekali pakai terhenti')).finally(() => {
            this.prekeyRunning = false;
        });
    }

    #learnOwnLid(me) {
        setOwnIdentity(me ?? {});
    }

    #isSelfChat(jid) {
        const own = [this.socket?.user?.id, this.socket?.user?.lid].filter(Boolean).map(userOf);

        return own.includes(userOf(jid)) && !jid.endsWith('@g.us');
    }

    #likelyAutoOwn(pending) {
        const jid = conversationJid(pending?.key?.remoteJid ?? '');
        if (!jid) return { auto: false, reason: null };

        const reason = storeMessageLooksAuto(this.key, jid, pending?.since ?? this.now());

        return { auto: Boolean(reason), reason };
    }


    newMessageId() {
        return generateMessageIDV2(this.socket?.user?.id);
    }

    async send(jid, action, messageId, canSend = () => true, { ignoreHold = false } = {}) {
        const held = () => !ignoreHold && this.healing.waitingForOwn(jid, conversationJid, (id) => this.bot.isBotMessage(id));
        if (held()) {
            throw Object.assign(new Error('Menunggu pemulihan pesan dari HP agar bot tidak menimpa balasan CS'), { code: 'RECOVERY_PENDING' });
        }
        if (this.state !== 'connected' || !this.socket) {
            throw new Error(`Nomor "${this.label}" sedang tidak tersambung`);
        }

        const socket = this.socket;
        try {
            await withDeadline(() => socket.sendPresenceUpdate('composing', jid), 2500, 'typing presence');
            await sleep(config.bot.typingMs);
            await withDeadline(() => socket.sendPresenceUpdate('paused', jid), 2500, 'paused presence');
        } catch {
        }

        const canDeliver = () => {
            if (this.socket !== socket || this.state !== 'connected') throw new Error('Connection Closed');
            if (held()) {
                throw Object.assign(new Error('Menunggu pemulihan pesan dari perangkat toko'), { code: 'RECOVERY_PENDING' });
            }
            return canSend();
        };
        const outcome = await this.#deliverWithFallbacks({ socket, jid, action, messageId, canDeliver });
        if (outcome.delivered) {
            rememberRetryMessage(this.key, outcome.result);
            return;
        }
        const error = outcome.error;
        if (this.socket === socket && /connection closed|timed? ?out|econnreset|enotfound/i.test(error.message)) socket.end(error);
        this.sendProbe.noteFailure(socket, jid, outcome.firstError ?? error);
        throw error;
    }

    #rememberedLid(jid) {
        if (!isPn(jid)) return null;
        const key = userOf(jid);
        const at = this.now();
        const stamp = this.lidSendMemory.get(key);
        if (stamp === undefined) return null;
        const lidJid = at - stamp < LID_SEND_MEMORY_MS ? lidJidOf(jid) : null;
        if (!lidJid) {
            this.lidSendMemory.delete(key);
            return null;
        }

        return lidJid;
    }

    #rememberLidSend(jid) {
        const key = userOf(jid);
        const at = this.now();
        this.lidSendMemory.delete(key);
        this.lidSendMemory.set(key, at);
        for (const [other, stamp] of this.lidSendMemory) {
            if (at - stamp >= LID_SEND_MEMORY_MS) this.lidSendMemory.delete(other);
        }
        while (this.lidSendMemory.size > LID_SEND_KEPT) this.lidSendMemory.delete(this.lidSendMemory.keys().next().value);
    }

    #rememberedMainDevice(jid) {
        if (!isPn(jid)) return false;
        const key = userOf(jid);
        const at = this.now();
        const stamp = this.mainDeviceMemory.get(key);
        if (stamp === undefined) return false;
        if (at - stamp >= LID_SEND_MEMORY_MS) {
            this.mainDeviceMemory.delete(key);
            return false;
        }

        return true;
    }

    #rememberMainDevice(jid) {
        const key = userOf(jid);
        const at = this.now();
        this.mainDeviceMemory.delete(key);
        this.mainDeviceMemory.set(key, at);
        for (const [other, stamp] of this.mainDeviceMemory) {
            if (at - stamp >= LID_SEND_MEMORY_MS) this.mainDeviceMemory.delete(other);
        }
        while (this.mainDeviceMemory.size > LID_SEND_KEPT) this.mainDeviceMemory.delete(this.mainDeviceMemory.keys().next().value);
    }

    #noteOnce(map, jid) {
        const key = userOf(jid);
        const at = this.now();
        const previous = map.get(key);
        if (previous !== undefined && at - previous < LID_UNKNOWN_REPEAT_MS) return false;
        map.delete(key);
        map.set(key, at);
        while (map.size > LID_SEND_KEPT) map.delete(map.keys().next().value);

        return true;
    }

    #noteLidUnknown(jid) {
        if (!this.#noteOnce(this.lidUnknownNoted, jid)) return;
        this.log.info({ penerima: lastDigits(jid) }, 'alamat LID penerima belum diketahui, tidak ada yang dicoba');
    }

    #noteAllRoutesRefused(jid, tried, error) {
        if (!this.#noteOnce(this.allRoutesNoted, jid)) return;
        this.log.warn(
            { penerima: lastDigits(jid), jalur: tried, rincian: describeError(error) },
            'semua jalur pengiriman ditolak WhatsApp',
        );
    }

    #mainDeviceMessage(jid, messageId, action) {
        const prepared = preparedRetryMessage(this.key, { id: messageId, remoteJid: jid });
        if (prepared) return prepared;
        if (action?.type === 'text' && action.text) return proto.Message.fromObject({ conversation: String(action.text) });

        return null;
    }

    #sendAttempts(jid) {
        const lid = isPn(jid) ? lidJidOf(jid) : null;
        const rememberedMain = this.#rememberedMainDevice(jid);
        const rememberedLid = this.#rememberedLid(jid);
        const attempts = [];
        const add = (attempt) => {
            const duplicate = attempts.some((item) => item.address === attempt.address && item.participant === attempt.participant);
            if (!duplicate) attempts.push(attempt);
        };
        const mainDevice = (address, participant, jenisAlamat, label, remembered = false) =>
            ({ jalur: 'utama', label, kind: 'utama', address, participant, jenisAlamat, remembered });
        if (rememberedMain) add(mainDevice(jid, `${userOf(jid)}@s.whatsapp.net`, 'pn', 'perangkat utama', true));
        if (rememberedLid) add({ jalur: 'lid', label: 'LID', kind: 'alamat', address: rememberedLid, remembered: true });
        add({ jalur: 'nomor', label: 'nomor', kind: 'alamat', address: jid });
        if (lid) add({ jalur: 'lid', label: 'LID', kind: 'alamat', address: lid });
        if (isPn(jid)) add(mainDevice(jid, `${userOf(jid)}@s.whatsapp.net`, 'pn', 'perangkat utama (nomor)'));
        if (lid) add(mainDevice(lid, lid, 'lid', 'perangkat utama (LID)'));

        return attempts;
    }

    #mainDeviceRefused(jid, attempt) {
        const verdict = this.sendProbe.zeroVerdict(jid);
        if (!verdict) return false;
        const value = attempt.jenisAlamat === 'lid' ? verdict.lid : verdict.pn;

        return Boolean(value) && value !== 'ok' && value !== 'tidak ada LID';
    }

    #noteDeliveryRoute(jid, attempt, index) {
        if (attempt.kind === 'utama') {
            this.#rememberMainDevice(jid);
            if (attempt.remembered) return;
            const verdict = this.sendProbe.zeroVerdict(jid);
            const refused = verdict ? `${verdict.gagal} dari ${verdict.total} ditolak` : 'pemeriksaan perangkat belum selesai';
            this.log.info(
                { penerima: lastDigits(jid), jenisAlamat: attempt.jenisAlamat, hasil: 'ok', ...(verdict ? { gagal: verdict.gagal, total: verdict.total } : {}) },
                `balasan hanya dikirim ke perangkat utama pelanggan karena server menolak kunci perangkat lain (${refused})`,
            );
            this.log.info({ penerima: lastDigits(jid) }, 'salinan untuk perangkat tertaut toko (komputer, admin) tidak dikirim pada jalur ini');
            return;
        }
        if (attempt.jalur === 'lid') {
            this.#rememberLidSend(jid);
            if (index > 0) this.log.info({ penerima: lastDigits(jid), hasil: 'ok' }, 'pengiriman diulang lewat alamat LID setelah alamat nomor ditolak');
            return;
        }
        if (index > 0) this.log.info({ penerima: lastDigits(jid), hasil: 'ok' }, 'alamat LID yang diingat ditolak, pengiriman kembali ke alamat nomor');
    }

    async #deliverWithFallbacks({ socket, jid, action, messageId, canDeliver }) {
        const content = Session.content(action);
        const deadlineAt = this.now() + this.sendDeadlineMs;
        const timeLeft = () => Math.max(250, deadlineAt - this.now());
        const deliver = (address) => withDeadline(
            () => this.outgoing.send(socket, address, content, messageId, canDeliver),
            timeLeft(),
            'WhatsApp send',
        );
        const mainDeviceMessage = this.#mainDeviceMessage(jid, messageId, action);
        const mainDeviceReady = Boolean(mainDeviceMessage) && typeof socket.relayMessage === 'function';
        const deliverMain = (attempt) => withDeadline(
            () => this.outgoing.sendMainDevice(socket, attempt.address, mainDeviceMessage, messageId, canDeliver, attempt.participant),
            timeLeft(),
            'WhatsApp send',
        );
        const attempts = this.#sendAttempts(jid);
        const tried = [];
        let firstError = null;
        let lastError = null;
        let mainDeviceNoted = false;
        for (const [index, attempt] of attempts.entries()) {
            if (index > 0) {
                if (!badRequestOfSessions(lastError)) break;
                if (this.now() >= deadlineAt) {
                    this.log.info({ penerima: lastDigits(jid), jalur: attempt.label }, 'batas waktu pengiriman habis, jalur berikutnya tidak dicoba');
                    break;
                }
            }
            if (attempt.kind === 'utama' && !mainDeviceReady) {
                if (!mainDeviceNoted) {
                    mainDeviceNoted = true;
                    this.log.info(
                        { penerima: lastDigits(jid), jalur: attempt.label, alasan: mainDeviceMessage ? 'relayMessage tidak tersedia' : 'isi pesan yang akan dikirim tidak tersimpan' },
                        'jalur perangkat utama tidak bisa dipakai untuk pesan ini',
                    );
                }
                continue;
            }
            if (attempt.kind === 'utama' && this.#mainDeviceRefused(jid, attempt)) {
                this.log.info(
                    { penerima: lastDigits(jid), jalur: attempt.label, jenisAlamat: attempt.jenisAlamat },
                    'jalur perangkat utama dilewati karena pemeriksaan perangkat membuktikan perangkat nol ditolak',
                );
                continue;
            }
            if (attempt.remembered) {
                this.log.info(
                    { penerima: lastDigits(jid), jalur: attempt.label },
                    attempt.jalur === 'lid' ? 'pengiriman memakai alamat LID yang diingat' : 'pengiriman memakai jalur perangkat utama yang diingat',
                );
            }
            try {
                const result = attempt.kind === 'utama' ? await deliverMain(attempt) : await deliver(attempt.address);
                this.#noteDeliveryRoute(jid, attempt, index);
                return { delivered: true, result, tried };
            } catch (error) {
                firstError ??= error;
                lastError = error;
                tried.push({ jalur: attempt.label, hasil: shortFailure(error) });
                if (attempt.jalur === 'lid' && attempt.remembered) this.lidSendMemory.delete(userOf(jid));
                if (attempt.kind === 'utama' && attempt.remembered) this.mainDeviceMemory.delete(userOf(jid));
                if (error?.code === 'RECOVERY_PENDING') return { delivered: false, error, firstError, tried };
                if (attempt.jalur === 'lid' && index > 0) {
                    this.log.info(
                        { penerima: lastDigits(jid), hasil: 'gagal', rincian: describeError(error) },
                        'pengiriman diulang lewat alamat LID setelah alamat nomor ditolak',
                    );
                }
                if (attempt.jalur === 'nomor' && index > 0) {
                    this.log.info(
                        { penerima: lastDigits(jid), hasil: 'gagal', rincian: describeError(error) },
                        'alamat LID yang diingat ditolak, pengiriman kembali ke alamat nomor',
                    );
                }
                if (attempt.kind === 'utama') {
                    this.log.info(
                        { penerima: lastDigits(jid), jalur: attempt.label, hasil: 'gagal', rincian: describeError(error) },
                        'pengiriman lewat perangkat utama pelanggan ditolak',
                    );
                }
            }
        }
        if (badRequestOfSessions(firstError) && !attempts.some((item) => item.jalur === 'lid')) this.#noteLidUnknown(jid);
        if (badRequestOfSessions(firstError) && tried.length > 1) this.#noteAllRoutesRefused(jid, tried, firstError);

        return { delivered: false, error: firstError, firstError, tried };
    }

    static attachmentOf(contentType, content) {
        switch (contentType) {
            case 'imageMessage':
                return { kind: 'gambar', note: '[gambar dari pelanggan]' };
            case 'videoMessage':
                return { kind: 'video', note: '[video dari pelanggan]' };
            case 'documentMessage':
            case 'documentWithCaptionMessage':
                return { kind: 'file', note: `[file dari pelanggan: ${content?.documentMessage?.fileName ?? 'dokumen'}]` };
            case 'audioMessage':
                return { kind: 'suara', note: '[pesan suara]' };
            case 'stickerMessage':
                return { kind: 'stiker', note: null };
            case 'locationMessage':
            case 'liveLocationMessage': {
                const loc = content?.locationMessage ?? content?.liveLocationMessage ?? {};
                const at = loc.degreesLatitude != null ? ` https://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}` : '';

                return { kind: 'lokasi', note: `[lokasi pelanggan${loc.name ? `: ${loc.name}` : ''}]${at}` };
            }
            case 'contactMessage':
            case 'contactsArrayMessage':
                return { kind: 'kontak', note: `[kontak dikirim: ${content?.contactMessage?.displayName ?? 'beberapa kontak'}]` };
            default:
                return null;
        }
    }

    static quotedText(content) {
        const quoted = Object.values(content ?? {}).find((part) => part?.contextInfo?.quotedMessage)?.contextInfo?.quotedMessage;
        if (!quoted) return null;

        const text = quoted.conversation ?? quoted.extendedTextMessage?.text ?? quoted.imageMessage?.caption ?? quoted.videoMessage?.caption ?? '';

        return text ? String(text).slice(0, 300) : null;
    }

    static content(action) {
        if (action.type === 'text') {
            return { text: action.text, linkPreview: null };
        }

        const extension = path.extname(action.file).toLowerCase();
        const mimetype = MIME[extension];

        if (extension === '.pdf') {
            return { document: { url: action.file }, mimetype, fileName: path.basename(action.file) };
        }

        return { image: { url: action.file }, mimetype };
    }

    async syncCatalogWithRetry(attempt = 0) {
        const socket = this.socket;
        if (this.catalogSyncing === socket) return;
        this.catalogSyncing = socket;
        try {
            if (this.state !== 'connected' || !this.socket) return;

            await syncCatalog(socket, { isCurrent: () => this.socket === socket && this.state === 'connected' });
            if (this.catalogFailures) healed('Katalog WhatsApp terbaca lagi setelah sempat gagal', 'otomatis');
            this.#catalogSucceeded();
        } catch (error) {
            if (this.socket !== socket || this.state !== 'connected') return;
            const retry = CATALOG_RETRY_MS[attempt];
            this.#catalogFailedOnce(socket);

            if (retry != null && /timed? ?out/i.test(error.message)) {
                this.log.info({ ...this.#catalogFields(error, attempt + 1), retryInMinutes: retry / 60000 }, 'katalog WhatsApp belum terbaca, dicoba lagi');
                clearTimeout(this.catalogRetry);
                this.catalogRetry = setTimeout(() => this.syncCatalogWithRetry(attempt + 1), retry);

                return;
            }

            this.catalogFailures = (this.catalogFailures ?? 0) + 1;
            this.#catalogFailed(error, attempt + 1, { repeat: this.catalogFailures > 1 });
            if (/timed? ?out|connection closed|econnreset|enotfound/i.test(error.message)) {
                clearTimeout(this.catalogRetry);
                const wait = CATALOG_LONG_RETRY_MS[Math.min(this.catalogFailures - 1, CATALOG_LONG_RETRY_MS.length - 1)];
                this.catalogRetry = setTimeout(() => this.syncCatalogWithRetry(), wait);
                this.catalogRetry.unref?.();
            }
        } finally {
            if (this.catalogSyncing === socket) this.catalogSyncing = null;
        }
    }

    async testCatalog(phone = null) {
        if (this.state !== 'connected' || !this.socket) {
            return { ok: false, reason: 'belum_tersambung', phone: null, source: null, message: 'WhatsApp belum tersambung.', advice: 'Tautkan nomor bot dulu (scan QR di kartu WhatsApp), lalu coba lagi.' };
        }

        const result = await testCatalog(this.socket, { phone });
        if (result.ok) this.#catalogSucceeded();

        return result;
    }

    async syncCatalog() {
        if (this.state !== 'connected' || !this.socket) {
            throw Object.assign(new Error('WhatsApp belum tersambung'), { statusCode: 409 });
        }

        try {
            const count = await syncCatalog(this.socket);
            this.#catalogSucceeded();

            return count;
        } catch (error) {
            this.#catalogFailedOnce(this.socket);
            this.#catalogFailed(error, 1);
            throw error;
        }
    }

    #catalogSucceeded() {
        this.catalogFailures = 0;
        this.catalogAttempts = 0;
        this.catalogFailedSince = null;
    }

    #catalogFailedOnce(socket) {
        this.catalogAttempts = (this.catalogAttempts ?? 0) + 1;
        this.catalogFailedSince ??= shopClockSeconds(this.now());
        if (this.catalogAttempts === 1) this.businessCheck.noteFailure(socket, { phone: catalogOwner(socket)?.phone ?? null });
    }

    #catalogFields(error, attempts) {
        return {
            err: error.message,
            attempts,
            gagalBerturut: this.catalogAttempts,
            ...(this.catalogFailedSince ? { sejak: this.catalogFailedSince } : {}),
            ...catalogFailureFields(error),
        };
    }

    #catalogFailed(error, attempts, { repeat = false } = {}) {
        try {
            recordSyncError(error.noLinkTimeout ? NO_CATALOG_LINK_NOTE : error);
        } catch (writeError) {
            this.log.error({ err: writeError.message }, 'gagal menyimpan error katalog');
        }
        this.log[repeat || error.noLinkTimeout ? 'info' : 'warn'](this.#catalogFields(error, attempts), 'katalog WhatsApp gagal dibaca');
    }

    async stop() {
        clearInterval(this.inboxTimer);
        this.#stopTimers();
        this.healing.stop();
        clearTimeout(this.connectionTimer);
        ++this.generation;
        this.starting = null;
        clearInterval(this.deliveryTimer);
        clearInterval(this.catalogTimer);
        clearTimeout(this.catalogRetry);
        this.stopping = true;
        clearTimeout(this.reconnectTimer);

        try {
            this.socket?.end(undefined);
        } catch {
        }

        this.socket = null;
        this.qr = null;
        await this.#setState('disconnected');
    }

    #wipeDeviceState() {
        resetDevices(this.key);
        const cleared = clearSessionState(this.key);
        this.retryCounterCache = makePlaceholderCache();
        this.decryptCache = makePlaceholderCache(15 * 60000);
        this.userDevicesCache = null;
        this.outgoing.ownRetries.clear();
        this.lidSendMemory.clear();
        this.mainDeviceMemory.clear();
        this.lidUnknownNoted.clear();
        this.allRoutesNoted.clear();
        this.log.info(cleared, 'sisa data perangkat lama dibersihkan setelah logout');
    }

    async logout() {
        clearInterval(this.inboxTimer);
        this.#stopTimers();
        this.healing.stop();
        clearTimeout(this.connectionTimer);
        ++this.generation;
        this.starting = null;
        clearInterval(this.deliveryTimer);
        this.stopping = true;
        clearInterval(this.catalogTimer);
        clearTimeout(this.catalogRetry);
        clearTimeout(this.reconnectTimer);

        try {
            await this.socket?.logout();
        } catch (error) {
            this.log.warn({ err: error.message, rincian: describeError(error) }, 'logout gagal, tetap membersihkan kredensial');
        }

        const { clear } = await useSqliteAuthState(this.id);
        await clear();
        this.healing.reset();
        this.#wipeDeviceState();

        this.socket = null;
        this.qr = null;
        this.me = null;
        this.phoneNumber = null;

        await this.#setState('logged_out', { phone_number: null, push_name: null });
    }

    status() {
        return {
            key: this.key,
            label: this.label,
            state: this.state,
            connected: this.state === 'connected',
            reconnecting: ['disconnected', 'connecting'].includes(this.state) && !this.stopping && Boolean(this.reconnectTimer || this.starting),
            phoneNumber: this.phoneNumber,
            pushName: this.me?.name ?? null,
            hasQr: Boolean(this.qr),
            lastError: this.lastError,
            pendingMessages: pendingDeliveries(this.key).length,
            pendingIncoming: incomingRows(this.key).length,
            healing: this.healing.status(),
        };
    }

    static toJid(recipient) {
        const value = String(recipient).trim();

        if (value.includes('@')) {
            return value;
        }

        const digits = value.replace(/\D/g, '');

        if (!digits) {
            throw Object.assign(new Error('Nomor tujuan tidak valid'), { statusCode: 422 });
        }

        return `${digits}@s.whatsapp.net`;
    }

    async sendText(to, text) {
        if (this.state !== 'connected' || !this.socket) {
            throw Object.assign(new Error(`Nomor "${this.label}" sedang tidak tersambung`), { statusCode: 409 });
        }

        const jid = Session.toJid(to);
        const id = this.newMessageId();
        db.transaction(() => {
            logMessage({ sessionKey: this.key, jid, direction: 'out', waMessageId: id, text, intent: 'manual' });
            enqueueDelivery(this.key, jid, { type: 'text', text }, id, 'manual', true);
        })();
        await this.bot.flushPending(this.key, this, jid);
        return { id, to: jid, session: this.key };
    }

    async #setState(state, extra = {}) {
        this.state = state;

        const columns = { status: state, ...extra };
        const assignments = Object.keys(columns).map((column) => `"${column}" = ?`).join(', ');

        run(
            `UPDATE wa_sessions SET ${assignments}, updated_at = ? WHERE id = ?`,
            [...Object.values(columns), now(), this.id],
        );
    }
}

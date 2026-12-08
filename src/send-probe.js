import { withDeadline } from './deadline.js';
import { addressOf } from './delivery.js';
import { conversationJid, isLid, isPn, lidJidOf, pnOfLid, userOf } from './lid.js';
import { quietError } from './quiet-log.js';

export const PROBE_LIMIT_MS = 20000;
export const PROBE_REPEAT_MS = 10 * 60000;
export const PROBE_KEPT = 200;
const RESULT_CHARS = 60;

export const badRequestOfSessions = (error) => {
    if (!/bad-request/i.test(String(error?.message ?? ''))) return false;

    return /assertSessions/.test(String(error?.stack ?? '')) || error?.operasi?.kirim === 'pesan';
};

export const socketAlive = (socket) => Boolean(socket?.user?.id) &&
    (typeof socket.ws?.readyState !== 'number' || socket.ws.readyState === 1);

const shortResult = (error) => {
    const message = String(error?.message ?? '').trim();
    if (/^bad-request$/i.test(message)) return 'bad-request';
    const code = error?.code ?? error?.output?.statusCode ?? error?.statusCode;
    const text = code !== undefined && code !== null ? String(code) : message || 'gagal';

    return text.slice(0, RESULT_CHARS);
};

const deviceAddress = (user, device, jenisAlamat) => `${user}:${device}@${jenisAlamat === 'lid' ? 'lid' : 's.whatsapp.net'}`;

const deviceKey = (user, device) => `${user}:${device}`;

const sidesOf = (socket, jid) => {
    const store = {
        milik: 'toko',
        pnUser: isPn(socket.user?.id) ? userOf(socket.user?.id) : null,
        lidUser: isLid(socket.user?.lid) ? userOf(socket.user?.lid) : null,
    };
    const receiver = isPn(jid)
        ? { milik: 'penerima', pnUser: userOf(jid), lidUser: userOf(lidJidOf(jid) ?? '') || null }
        : { milik: 'penerima', pnUser: pnOfLid(jid), lidUser: isLid(jid) ? userOf(jid) : null };

    return [store, receiver].filter((side) => side.pnUser || side.lidUser);
};

const lidUserFor = (user, sides) => sides.find((side) => side.pnUser === user)?.lidUser ?? null;

const zeroAddress = (side) => (side.pnUser ? `${side.pnUser}@s.whatsapp.net` : `${side.lidUser}@lid`);

const SKIP_WRAPPED = Symbol('lewatiPerangkat');

export function skipRefusedDevices(socket, skipped) {
    if (typeof socket?.getUSyncDevices !== 'function' || socket.getUSyncDevices[SKIP_WRAPPED]) return false;
    const original = socket.getUSyncDevices;
    const wrapped = function (...args) {
        const result = original.apply(this, args);
        if (!result || typeof result.then !== 'function') return result;

        return result.then((devices) => (Array.isArray(devices) && skipped.size
            ? devices.filter((device) => !skipped.has(deviceKey(userOf(device?.user), Number(device?.device))))
            : devices));
    };
    wrapped[SKIP_WRAPPED] = true;
    try {
        socket.getUSyncDevices = wrapped;
    } catch {
        return false;
    }

    return true;
}

export class SendDeviceProbe {
    constructor({ log, clock = Date.now, cache = () => null, isConnected = socketAlive, limitMs = PROBE_LIMIT_MS, repeatMs = PROBE_REPEAT_MS }) {
        this.log = log;
        this.clock = clock;
        this.cache = cache;
        this.isConnected = isConnected;
        this.limitMs = limitMs;
        this.repeatMs = repeatMs;
        this.checked = new Map();
        this.skipped = new Set();
        this.verdicts = new Map();
        this.last = null;
    }

    install(socket) {
        this.skipped.clear();
        this.verdicts.clear();

        return skipRefusedDevices(socket, this.skipped);
    }

    zeroVerdict(jid) {
        const entry = this.verdicts.get(conversationJid(jid));
        if (!entry) return null;

        return { pn: entry.pn, lid: entry.lid, gagal: entry.gagal, total: entry.total };
    }

    noteFailure(socket, jid, error) {
        if (!socket || !jid || !this.isConnected(socket) || !badRequestOfSessions(error)) return null;
        if (!['pn', 'lid'].includes(addressOf(jid).jenisAlamat)) return null;
        const key = conversationJid(jid);
        const at = this.clock();
        const previous = this.checked.get(key);
        if (previous !== undefined && at - previous < this.repeatMs) return null;
        this.checked.delete(key);
        this.checked.set(key, at);
        while (this.checked.size > PROBE_KEPT) this.checked.delete(this.checked.keys().next().value);
        const cache = this.cache();
        this.last = this.#run(socket, jid, cache).catch((failure) => {
            quietError(this.log, { kind: 'periksa-perangkat-kirim', error: failure, message: 'pemeriksaan perangkat saat pengiriman gagal tidak selesai', at });
        });

        return this.last;
    }

    async #run(socket, jid, cache) {
        const state = { found: [], zero: [], ringkasan: { ok: 0, gagal: 0 }, catatan: null, closed: false };
        try {
            await withDeadline(() => this.#collect(socket, jid, state), this.limitMs, 'pemeriksaan perangkat saat pengiriman gagal');
        } catch (error) {
            state.closed = true;
            state.catatan = error?.code === 'ETIMEDOUT' ? `melewati batas ${Math.round(this.limitMs / 1000)} detik` : shortResult(error);
        }
        const alamat = addressOf(jid);
        const penerima = alamat.nomor ?? userOf(jid);
        this.log.warn({
            penerima,
            jenisAlamat: alamat.jenisAlamat,
            perangkat: state.found.map((entry) => this.#logged(entry)),
            perangkatNol: state.zero.map((entry) => this.#logged(entry)),
            ringkasan: { ok: state.ringkasan.ok, gagal: state.ringkasan.gagal },
            ...(state.catatan ? { catatan: state.catatan } : {}),
        }, 'pemeriksaan perangkat saat pengiriman gagal');
        for (const found of state.found.filter((entry) => entry.milik === 'toko' && entry.hasil === 'bad-request')) {
            this.#forget(cache, penerima, found);
        }
        this.#skipRefusedCustomers(penerima, state);
        this.#rememberVerdict(jid, state);
    }

    #rememberVerdict(jid, state) {
        const zero = state.zero.find((entry) => entry.milik === 'penerima' && entry.jenisAlamat === 'pn') ?? null;
        const key = conversationJid(jid);
        this.verdicts.delete(key);
        this.verdicts.set(key, {
            pn: zero?.hasil ?? null,
            lid: zero?.hasilLid ?? null,
            gagal: state.ringkasan.gagal,
            total: state.found.length + state.zero.length,
        });
        while (this.verdicts.size > PROBE_KEPT) this.verdicts.delete(this.verdicts.keys().next().value);
    }

    #skipRefusedCustomers(penerima, state) {
        const customer = state.found.filter((entry) => entry.milik === 'penerima');
        const refused = customer.filter((entry) => entry.hasil !== 'ok');
        if (!refused.length) return;
        const reached = customer.length - refused.length + state.zero.filter((entry) => entry.milik === 'penerima' && entry.hasil === 'ok').length;
        if (!reached) return;
        for (const entry of refused) {
            this.skipped.add(deviceKey(entry.user, entry.nomorPerangkat));
            if (entry.lidUser) this.skipped.add(deviceKey(entry.lidUser, entry.nomorPerangkat));
        }
        this.log.info({
            penerima,
            nomorPerangkat: refused.map((entry) => entry.nomorPerangkat),
            n: refused.length,
            m: customer.length,
        }, `perangkat penerima dilewati karena server menolak kuncinya (${refused.length} dari ${customer.length})`);
    }

    #logged(entry) {
        return {
            milik: entry.milik,
            nomorPerangkat: entry.nomorPerangkat,
            jenisAlamat: entry.jenisAlamat,
            hasil: entry.hasil,
            ...(entry.hasilLid ? { hasilLid: entry.hasilLid } : {}),
        };
    }

    async #collect(socket, jid, state) {
        if (typeof socket.getUSyncDevices !== 'function') {
            state.catatan = 'getUSyncDevices tidak tersedia';
            return;
        }
        if (typeof socket.assertSessions !== 'function') {
            state.catatan = 'assertSessions tidak tersedia';
            return;
        }
        let devices;
        try {
            devices = await socket.getUSyncDevices([socket.user?.id, jid].filter(Boolean), false, true);
        } catch (error) {
            state.catatan = `daftar perangkat gagal: ${shortResult(error)}`;
            return;
        }
        if (!Array.isArray(devices)) {
            state.catatan = 'daftar perangkat tidak terbaca';
            return;
        }
        const own = new Set([socket.user?.id, socket.user?.lid].map(userOf).filter(Boolean));
        const lid = new Set([socket.user?.lid, isLid(jid) ? jid : lidJidOf(jid)].map(userOf).filter(Boolean));
        const sides = sidesOf(socket, jid);
        for (const device of devices) {
            if (state.closed) return;
            if (!this.isConnected(socket)) {
                state.catatan = 'socket tidak tersambung';
                return;
            }
            const user = userOf(device?.user);
            const nomorPerangkat = Number(device?.device);
            if (!user || !Number.isSafeInteger(nomorPerangkat) || nomorPerangkat < 0) {
                state.catatan = 'perangkat tanpa nomor';
                continue;
            }
            const jenisAlamat = lid.has(user) ? 'lid' : 'pn';
            const found = { user, milik: own.has(user) ? 'toko' : 'penerima', nomorPerangkat, jenisAlamat, hasil: 'ok' };
            try {
                await socket.assertSessions([deviceAddress(user, nomorPerangkat, jenisAlamat)], false);
                state.ringkasan.ok++;
            } catch (error) {
                found.hasil = shortResult(error);
                state.ringkasan.gagal++;
            }
            if (found.jenisAlamat === 'pn' && found.hasil !== 'ok') {
                found.lidUser = lidUserFor(user, sides);
                found.hasilLid = await this.#checkLidAddress(socket, state, found.lidUser, nomorPerangkat);
            }
            state.found.push(found);
        }
        await this.#collectZero(socket, state, sides);
    }

    async #checkLidAddress(socket, state, lidUser, device) {
        if (!lidUser) return 'tidak ada LID';
        if (state.closed) return 'tidak diperiksa';
        if (!this.isConnected(socket)) {
            state.catatan = 'socket tidak tersambung';
            return 'tidak diperiksa';
        }
        try {
            await socket.assertSessions([deviceAddress(lidUser, device, 'lid')], false);
            return 'ok';
        } catch (error) {
            return shortResult(error);
        }
    }

    async #collectZero(socket, state, sides) {
        const checked = new Set();
        for (const side of sides) {
            if (state.closed) return;
            if (!this.isConnected(socket)) {
                state.catatan ??= 'socket tidak tersambung';
                return;
            }
            const key = `${side.pnUser ?? ''}|${side.lidUser ?? ''}`;
            if (checked.has(key)) continue;
            checked.add(key);
            const entry = { milik: side.milik, nomorPerangkat: 0, jenisAlamat: side.pnUser ? 'pn' : 'lid', hasil: 'ok' };
            try {
                await socket.assertSessions([zeroAddress(side)], false);
            } catch (error) {
                entry.hasil = shortResult(error);
            }
            if (side.pnUser && side.lidUser) {
                try {
                    await socket.assertSessions([`${side.lidUser}@lid`], false);
                    entry.hasilLid = 'ok';
                } catch (error) {
                    entry.hasilLid = shortResult(error);
                }
            } else if (side.pnUser) {
                entry.hasilLid = 'tidak ada LID';
            }
            state.zero.push(entry);
        }
    }

    #forget(cache, penerima, found) {
        this.skipped.add(deviceKey(found.user, found.nomorPerangkat));
        const list = typeof cache?.get === 'function' ? cache.get(found.user) : undefined;
        const kept = Array.isArray(list) ? list.filter((item) => Number(item?.device) !== found.nomorPerangkat) : null;
        const removed = Boolean(kept && kept.length !== list.length && cache.set(found.user, kept));
        this.log.info({
            penerima,
            jenisAlamat: found.jenisAlamat,
            nomorPerangkat: found.nomorPerangkat,
            ...(removed ? {} : { alasan: 'entri cache tidak ditemukan' }),
        }, 'perangkat toko dilewati karena server menolak kuncinya');
    }
}

import { withDeadline } from './deadline.js';
import { quietError } from './quiet-log.js';
import { socketAlive } from './send-probe.js';

export const BUSINESS_CHECK_LIMIT_MS = 10000;
export const BUSINESS_CHECK_REPEAT_MS = 6 * 3600000;
export const BUSINESS_CHECK_KEPT = 50;
const RESULT_CHARS = 60;

const shortResult = (error) => {
    const message = String(error?.message ?? '').trim();
    const code = error?.code ?? error?.output?.statusCode ?? error?.statusCode;

    return String(code ?? (message || 'gagal')).slice(0, RESULT_CHARS);
};

export class BusinessAccountCheck {
    constructor({ log, clock = Date.now, limitMs = BUSINESS_CHECK_LIMIT_MS, repeatMs = BUSINESS_CHECK_REPEAT_MS }) {
        this.log = log;
        this.clock = clock;
        this.limitMs = limitMs;
        this.repeatMs = repeatMs;
        this.checked = new Map();
        this.last = null;
    }

    noteFailure(socket, { phone = null } = {}) {
        if (!phone) return null;
        const at = this.clock();
        const previous = this.checked.get(phone);
        if (previous !== undefined && at - previous < this.repeatMs) return null;
        this.checked.delete(phone);
        this.checked.set(phone, at);
        while (this.checked.size > BUSINESS_CHECK_KEPT) this.checked.delete(this.checked.keys().next().value);
        this.last = this.#run(socket, phone).catch((failure) => {
            quietError(this.log, { kind: 'periksa-akun-bisnis-katalog', error: failure, message: 'pemeriksaan akun bisnis saat katalog gagal tidak selesai', at });
        });

        return this.last;
    }

    async #run(socket, phone) {
        const state = { ada: null, catatan: null };
        const jid = `${phone}@s.whatsapp.net`;

        if (!socketAlive(socket)) {
            state.catatan = 'socket tidak tersambung';
        } else if (typeof socket?.getBusinessProfile !== 'function') {
            state.catatan = 'getBusinessProfile tidak tersedia';
        } else {
            try {
                const profile = await withDeadline(() => socket.getBusinessProfile(jid), this.limitMs, 'pemeriksaan akun bisnis');
                state.ada = Boolean(profile);
                if (!state.ada) state.catatan = 'server tidak mengirim profil bisnis';
            } catch (error) {
                state.catatan = error?.code === 'ETIMEDOUT'
                    ? `melewati batas ${Math.round(this.limitMs / 1000)} detik`
                    : shortResult(error);
            }
        }

        this.log.info({
            nomorAkhir: String(phone).slice(-4),
            jenisAlamat: 'pn',
            tersambung: socketAlive(socket),
            batasWaktuMs: this.limitMs,
            adaProfilBisnis: state.ada,
            ...(state.catatan ? { catatan: state.catatan } : {}),
        }, 'pemeriksaan akun bisnis saat katalog gagal');
    }
}

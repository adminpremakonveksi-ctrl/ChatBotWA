import { config } from '../config.js';

export const UNREADABLE_OWN = 'pesan perangkat toko belum terbaca';
export const CS_REASONS = ['CS membalas', 'diambil alih dari konsol'];

const MINUTE = 60000;

export const returnMinutes = () => {
    const minutes = Number(config.bot.unreadableReturnMinutes);

    return Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
};

export const csQuietMinutes = () => {
    const minutes = Number(config.bot.csReplyQuietMinutes);

    return Number.isFinite(minutes) && minutes >= 5 ? minutes : 60;
};

export const returnsToBot = (reason) => reason === UNREADABLE_OWN;

const toTime = (stamp) => (stamp ? Date.parse(`${String(stamp).replace(' ', 'T')}Z`) : NaN);

export const minutesSince = (stamp, at = new Date()) => {
    const time = toTime(stamp);

    return Number.isNaN(time) ? Infinity : (at.getTime() - time) / MINUTE;
};

export const minutesLeft = (handedOverAt, at = new Date()) => Math.max(0, Math.ceil(returnMinutes() - minutesSince(handedOverAt, at)));

export const csMinutesLeft = (handedOverAt, at = new Date()) => Math.max(0, Math.ceil(csQuietMinutes() - minutesSince(handedOverAt, at)));

export const resumeStep = (row) => (row.name || row.product || row.order_info || row.notes ? 'chat' : 'new');

const FIXED = [
    [/^CS membalas$/, 'CS membalas dari HP, jadi bot diam di chat ini.'],
    [/^diambil alih dari konsol$/, 'CS mengambil alih dari dashboard, jadi bot diam di chat ini.'],
    [/^pesan masuk saat offline/, 'Pesan masuk saat bot tidak tersambung dan sudah terlalu lama untuk dibalas otomatis. CS perlu membalas.'],
    [/^balasan gagal terkirim lebih dari 15 menit/, 'Balasan bot tidak berhasil terkirim selama 15 menit. CS perlu membalas.'],
    [/^pesan belum berhasil diproses/, 'Pesan pelanggan belum berhasil diproses setelah beberapa kali dicoba. CS perlu membalas.'],
    [/^pesan berulang/, 'Pelanggan mengirim pesan yang sama berulang kali. CS perlu membalas.'],
    [/^AI tidak dapat menjawab/, 'AI belum bisa menjawab pertanyaan ini. CS perlu membalas.'],
    [/^balasan AI ditahan penjaga/, 'Balasan AI ditahan karena memuat harga, angka atau tautan yang tidak ada di data toko. CS perlu membalas.'],
];

export const handoverShort = (reason) => (returnsToBot(reason) ? 'pesan toko belum terbaca, bot kembali sendiri' : reason || '');

export function handoverText(reason, handedOverAt = null, at = new Date()) {
    if (!reason) return '';
    if (returnsToBot(reason)) {
        const left = minutesLeft(handedOverAt, at);
        const back = left > 0 ? `sekitar ${left} menit lagi` : 'sebentar lagi';

        return `Ada pesan dari HP atau perangkat admin yang belum bisa dibuka bot, jadi bot menahan diri. Bot menjawab sendiri lagi ${back} kalau tidak ada balasan CS yang terbaca. Tidak perlu scan ulang.`;
    }
    if (reason === 'CS membalas') {
        const left = csMinutesLeft(handedOverAt, at);
        const back = left > 0 ? `sekitar ${left} menit lagi` : 'sebentar lagi';

        return `CS membalas dari HP, jadi bot diam dulu. Bot menjawab sendiri lagi ${back} kalau CS tidak membalas lagi.`;
    }
    const known = FIXED.find(([pattern]) => pattern.test(reason));

    return known ? known[1] : reason;
}

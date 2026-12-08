export const CONFIRM_TOPICS = ['harga', 'ongkir', 'tanggal', 'pembayaran', 'produk di luar data', 'lainnya'];

const RULES = [
    ['pembayaran', /bukti transfer|transfer|pembayaran|bayar|rekening|angsuran|cicil|\bdp\b/],
    ['ongkir', /ongkir|ongkos|pengiriman|ekspedisi|kurir|kirim ke/],
    ['tanggal', /tanggal|deadline|kapan|berapa lama|berapa hari|selesai/],
    ['harga', /harga|biaya|price|mahal|murah|diskon|potongan/],
];

export function confirmTopic(text, reason = '') {
    const said = String(text ?? '').toLowerCase();
    const known = RULES.find(([, pattern]) => pattern.test(said));

    if (known) return known[0];
    if (/produk di luar data|produk tidak dikenal/i.test(String(reason ?? ''))) return 'produk di luar data';

    return 'lainnya';
}

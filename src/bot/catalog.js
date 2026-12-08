import { config } from '../config.js';
import { all, db, get, getSetting, now, run, setSetting } from '../db.js';
import { addressKind, describeError } from '../error-detail.js';
import { logger } from '../logger.js';
import { socketAlive } from '../send-probe.js';
import { findProduct, normalise } from './classify-rules.js';
import { productKeys } from './products.js';


db.exec(`
CREATE TABLE IF NOT EXISTS catalog_items (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    image_url TEXT,
    position INTEGER,
    updated_at TEXT
);
`);

export const MAX_ITEMS_PER_ANSWER = 3;

const log = logger.child({ part: 'catalog' });

const phone = () => getSetting('catalog:phone');

export const productLink = (item, number = phone()) => (number ? `https://wa.me/p/${item.id}/${number}` : null);

export const autoProduct = (item) => findProduct(normalise(`${item.name} ${item.description ?? ''}`));

const override = (id) => getSetting(`catmap:${id}`);

const effectiveProduct = (item) => {
    const chosen = override(item.id);

    if (chosen === 'none') return null;

    return chosen && productKeys().includes(chosen) ? chosen : autoProduct(item);
};

export function catalogOwner(socket = null) {
    if (config.catalog?.phone) return { phone: config.catalog.phone, source: 'pengaturan' };

    const fromLink = String(getSetting('link:katalog') ?? '').match(/wa\.me\/c\/(\d{8,15})/);
    if (fromLink) return { phone: fromLink[1], source: 'link katalog toko' };

    const own = socket?.user?.id ? socket.user.id.split(':')[0].split('@')[0] : getSetting('catalog:phone');

    return own ? { phone: own, source: 'nomor bot' } : null;
}

const TEST_TIMEOUT_MS = 25000;
export const CATALOG_QUERY_TIMEOUT_MS = 120000;
const LINK_PHONE = /wa\.me\/c\/(\d{8,15})/;
const SOURCE_LABEL = { pengaturan: 'konfigurasi', 'link katalog toko': 'link katalog', 'nomor bot': 'nomor bot' };

export const phoneFromLink = (url) => String(url ?? '').match(LINK_PHONE)?.[1] ?? null;

export const catalogSourceLabel = (source) => SOURCE_LABEL[source] ?? (source || null);

export const catalogNumberEnding = (value) => {
    const digits = String(value ?? '').replace(/\D/g, '');

    return digits ? digits.slice(-4) : null;
};

export const catalogFailureFields = (error) => {
    const context = error?.katalog ?? {};

    return { rincian: context.rincian ?? describeError(error), ...context };
};

const withTimeout = (promise, ms) => {
    let timer;
    const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed Out')), ms);
    });

    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

const verdict = (ok, reason, owner, message, advice, extra = {}) => ({ ok, reason, phone: owner?.phone ?? null, source: owner?.source ?? null, message, advice, ...extra });

export async function testCatalog(socket, { phone = null, timeoutMs = TEST_TIMEOUT_MS } = {}) {
    if (!socket?.user?.id) {
        return verdict(false, 'belum_tersambung', null, 'WhatsApp belum tersambung.', 'Tautkan nomor bot dulu (scan QR di kartu WhatsApp), lalu coba lagi.');
    }

    const owner = phone ? { phone, source: 'link yang diuji' } : catalogOwner(socket);
    const startedAt = Date.now();

    try {
        const result = await withTimeout(socket.getCatalog({ jid: `${owner.phone}@s.whatsapp.net`, limit: 5 }), timeoutMs);
        const products = (result?.products ?? []).filter((p) => !p.isHidden);

        if (!products.length) {
            return verdict(false, 'kosong', owner, `Katalog +${owner.phone} terbaca, tetapi belum ada produk di dalamnya.`, 'Tambahkan produk di katalog WhatsApp Business (di HP toko), lalu coba lagi.');
        }

        return verdict(true, 'ok', owner, `Katalog +${owner.phone} bisa dibaca.`, '', { count: products.length, more: Boolean(result.nextPageCursor), sample: products.slice(0, 3).map((p) => String(p.name ?? '')) });
    } catch (error) {
        const detail = { rincian: describeError(error), batasWaktuMs: timeoutMs, lamaMenungguMs: Math.max(0, Date.now() - startedAt) };

        if (/timed? ?out/i.test(error.message)) {
            return verdict(false, 'timeout', owner, `WhatsApp tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik untuk +${owner.phone}.`, 'Ini belum membuktikan katalog kosong. Penyebab yang biasa: nomor itu bukan WhatsApp Business atau belum punya katalog, atau WhatsApp sedang lambat. Coba lagi sebentar lagi. Kalau toko punya katalog di nomor lain, tempel link katalognya (wa.me/c/nomor) di kolom Katalog umum.', detail);
        }
        if (/404|not.?found|item-not-found|bad-request|forbidden|40[13]/i.test(error.message)) {
            return verdict(false, 'tidak_ada_katalog', owner, `Nomor +${owner.phone} tidak punya katalog WhatsApp Business yang bisa dibaca (${error.message}).`, 'Pastikan nomornya memakai WhatsApp Business dan katalognya dibuat. Kalau katalog ada di nomor lain, tempel link katalog toko (wa.me/c/nomor).', detail);
        }

        return verdict(false, 'lainnya', owner, `Katalog +${owner.phone} gagal dibaca: ${error.message}`, 'Coba lagi. Kalau berulang, tekan "Salin teks" pada peringatan dan kirim ke developer.', detail);
    }
}

export async function syncCatalog(socket, { isCurrent = () => true } = {}) {
    if (!socket?.user?.id) throw new Error('WhatsApp belum tersambung');

    const owner = catalogOwner(socket);
    const jid = `${owner.phone}@s.whatsapp.net`;
    const startedAt = Date.now();

    const items = [];
    let cursor;

    try {
        for (let page = 0; page < 20; page++) {
            const { products, nextPageCursor } = await withTimeout(socket.getCatalog({ jid, limit: 50, cursor }), CATALOG_QUERY_TIMEOUT_MS);

            items.push(...products.filter((p) => !p.isHidden));

            if (!nextPageCursor || !products.length) break;
            cursor = nextPageCursor;
        }
    } catch (error) {
        const timedOut = /timed? ?out/i.test(error.message);
        const guidance = timedOut
            ? 'Permintaan katalog melewati batas waktu. Katalog terakhir tetap dipakai; timeout tidak membuktikan katalog kosong atau akun bukan WhatsApp Business.'
            : 'Periksa nomor pemilik katalog di Media > Katalog WhatsApp Business dan detail error.';
        throw Object.assign(new Error(
            `Katalog nomor berakhiran ${catalogNumberEnding(owner.phone) ?? '-'} (${owner.source}) tidak terbaca: ${error.message}. ` +
            guidance,
        ), {
            noLinkTimeout: owner.source === 'nomor bot' && timedOut,
            katalog: {
                rincian: describeError(error),
                jidAkhir: catalogNumberEnding(owner.phone),
                jenisAlamat: addressKind(jid),
                sumberNomor: catalogSourceLabel(owner.source),
                batasWaktuMs: CATALOG_QUERY_TIMEOUT_MS,
                lamaMenungguMs: Math.max(0, Date.now() - startedAt),
                tersambung: socketAlive(socket),
            },
        });
    }

    const stamp = now();
    if (!isCurrent()) return 0;
    const save = db.transaction(() => {
        run('DELETE FROM catalog_items');
        items.forEach((p, position) =>
            run(
                `INSERT INTO catalog_items (id, name, description, image_url, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
                [String(p.id), p.name ?? '', p.description ?? '', p.imageUrls?.requested ?? p.imageUrls?.original ?? null, position, stamp],
            ),
        );
    });
    save();

    setSetting('catalog:phone', owner.phone);
    setSetting('catalog:synced_at', stamp);
    setSetting('catalog:error', '');
    log.info({ items: items.length }, 'katalog WhatsApp disinkronkan');

    return items.length;
}

export const NO_CATALOG_LINK_NOTE = 'Katalog belum terhubung: WhatsApp tidak menjawab untuk nomor bot. Tempel link katalog toko (wa.me/c/nomor) di kolom Katalog umum kalau bot perlu mengirim katalog. Bot tetap membalas pelanggan seperti biasa.';

export function recordSyncError(error) {
    setSetting('catalog:error', String(error?.message ?? error).slice(0, 300));
}

export function catalogLinksFor(product) {
    if (!product || !phone()) return [];

    const isPromo = (item) => /\bpromo\b/i.test(item.name);

    return all('SELECT * FROM catalog_items ORDER BY position')
        .filter((item) => effectiveProduct(item) === product)
        .sort((a, b) => Number(isPromo(b)) - Number(isPromo(a)) || a.position - b.position)
        .slice(0, MAX_ITEMS_PER_ANSWER)
        .map((item) => productLink(item));
}

export function catalogStatus() {
    const items = all('SELECT * FROM catalog_items ORDER BY position').map((item) => ({
        ...item,
        auto: autoProduct(item),
        override: override(item.id),
        product: effectiveProduct(item),
        link: productLink(item),
    }));

    return {
        items,
        phone: phone(),
        syncedAt: getSetting('catalog:synced_at'),
        error: getSetting('catalog:error') || null,
        maxPerAnswer: MAX_ITEMS_PER_ANSWER,
    };
}

export function setItemProduct(id, product) {
    if (!get('SELECT 1 FROM catalog_items WHERE id = ?', [String(id)])) {
        throw Object.assign(new Error('Item katalog tidak ditemukan; sinkronkan dulu'), { statusCode: 404 });
    }

    if (product === '' || product == null) {
        run(`DELETE FROM settings WHERE "key" = ?`, [`catmap:${id}`]);

        return;
    }

    if (product !== 'none' && !productKeys().includes(product)) {
        throw Object.assign(new Error('Produk tidak dikenal'), { statusCode: 422 });
    }

    setSetting(`catmap:${id}`, product);
}

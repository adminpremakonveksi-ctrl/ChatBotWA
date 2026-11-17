import { classifyRefusal, keySlots, markKey, releaseKey } from './ai-keys.js';
import { config } from './config.js';
import { healed } from './heal-log.js';

export const KEY_TEST_TIMEOUT_MS = 20000;

const verdict = (slot, reason, message, advice, extra = {}) => ({ slot, ok: reason === 'ok', reason, message, advice, ...extra });

const EXTRA_TIMEOUT_MS = 10000;
const clip = (value) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 220);

async function viaOpenAiPath(fetchImpl, key) {
    try {
        const response = await fetchImpl(`${config.ollama.host}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(EXTRA_TIMEOUT_MS),
            body: JSON.stringify({ model: config.ollama.model, max_tokens: 4, messages: [{ role: 'user', content: 'Balas satu kata: ok' }] }),
        });
        const body = await response.json().catch(() => ({}));

        return { status: response.status, ok: response.ok, said: clip(body.error?.message ?? body.error ?? '') };
    } catch (error) {
        return { status: 0, ok: false, said: clip(error.message) };
    }
}

async function readBalance(fetchImpl, key) {
    try {
        const response = await fetchImpl(`${config.ollama.host}/api/balance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(EXTRA_TIMEOUT_MS) });
        const text = await response.text().catch(() => '');

        return response.ok ? clip(text) : `tidak bisa dibaca (${response.status})`;
    } catch (error) {
        return `tidak bisa dibaca (${clip(error.message)})`;
    }
}

export async function testKey(slot, { fetchImpl = fetch, timeoutMs = KEY_TEST_TIMEOUT_MS } = {}) {
    const number = Number(slot);
    const key = Number.isInteger(number) ? keySlots()[number - 1] : '';
    if (!key) throw Object.assign(new Error(`Kunci ${slot} belum diisi: isi kunci itu dulu di Atur AI`), { statusCode: 422 });

    const started = Date.now();
    let response;

    try {
        response = await fetchImpl(`${config.ollama.host}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({ model: config.ollama.model, stream: false, think: false, options: { num_predict: 4, temperature: 0 }, messages: [{ role: 'user', content: 'Balas satu kata: ok' }] }),
        });
    } catch (error) {
        const slow = /timeout|timed? ?out|abort/i.test(error.name + error.message);

        return verdict(number, slow ? 'timeout' : 'tidak_terhubung', slow ? `Ollama tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik.` : `Tidak bisa menghubungi Ollama: ${error.message}`, 'Ini bukan berarti kunci habis. Cek internet PC, lalu tes lagi.');
    }

    const body = await response.json().catch(() => ({}));
    const detail = String(body.error ?? '').slice(0, 160);
    const ms = Date.now() - started;

    if (response.ok) {
        const wasResting = releaseKey(key);
        if (wasResting) healed(`Kunci AI ${number} dites dan bisa dipakai lagi`, 'tes manual');

        return verdict(number, 'ok', `Kunci ${number} bisa dipakai (jawaban dalam ${(ms / 1000).toFixed(1)} detik).`, '', { ms });
    }

    const said = `Jawaban Ollama: ${response.status}${detail ? ` "${detail}"` : ' (tanpa pesan)'}`;
    const reason = classifyRefusal(response.status, detail);
    const refusal = [401, 402, 403, 429].includes(response.status);
    if (refusal) markKey(key, response.status, detail);

    if (reason === 'ditolak') {
        return verdict(number, 'ditolak', `Kunci ${number} ditolak Ollama: kunci salah, dihapus, atau sudah tidak berlaku. ${said}`, 'Buat kunci baru di ollama.com (Settings > Keys), lalu klik Ganti dan tempel kunci itu.', { status: response.status, detail });
    }

    if (reason === 'habis') {
        const [compat, balance] = response.status === 402 ? await Promise.all([viaOpenAiPath(fetchImpl, key), readBalance(fetchImpl, key)]) : [null, null];
        const extra = compat ? ` Jalur /v1 (cara Ollama di halaman kunci): ${compat.ok ? 'BERHASIL' : `${compat.status || 'gagal'} ${compat.said}`}. Saldo menurut Ollama: ${balance}.` : '';
        const advice = compat?.ok
            ? 'Jalur /v1 menjawab sedangkan jalur /api/chat yang dipakai bot ditolak. Kirim tulisan ini ke developer: bot perlu pindah ke jalur /v1.'
            : response.status === 402
                ? 'Cek akses model, paket, dan usage credits di ollama.com/settings. Kunci baru tidak otomatis mendapat kredit baru; kunci dari akun yang sama memakai hak akses akun yang sama. Pilih model yang termasuk paket atau tambah kredit bila diperlukan, lalu tes lagi.'
                : 'Tambah kredit atau upgrade akun di ollama.com/plans, atau tunggu jatahnya pulih. Kalau kunci lain berasal dari akun yang sama, kemungkinan jatahnya ikut habis.';

        const explanation = response.status === 402 ? 'akun tidak dapat mengakses model dengan paket atau kredit saat ini; ini tidak membuktikan kuncinya pernah dipakai' : 'habis jatah atau kreditnya';

        return verdict(number, 'habis', `Kunci ${number}: ${explanation}. ${said}.${extra}`, advice, { status: response.status, detail, compat, balance });
    }

    if (!refusal) {
        return verdict(number, 'lainnya', `Ollama menjawab ${response.status}${detail ? `: ${detail}` : ''}. Ini bukan tanda kunci habis, dan status kunci tidak diubah.`, 'Biasanya gangguan di server Ollama. Tunggu sebentar lalu tes lagi. Kalau berulang, kirim pesan ini ke developer.', { status: response.status, detail });
    }

    return verdict(number, 'sibuk', `Kunci ${number} ditolak sementara, tetapi pesannya tidak menyebut jatah habis. ${said}`, 'Belum bisa dipastikan habis. Tunggu sekitar satu menit lalu tes lagi. Kalau pesan yang sama terus muncul, kirim tulisan di atas ke developer.', { status: response.status, detail });
}

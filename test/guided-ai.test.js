import './setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { markKey } from '../src/ai-keys.js';
import { chatTurn } from '../src/bot/chat.js';
import { config } from '../src/config.js';
import { setSetting } from '../src/db.js';
import { errorsSince, GUIDE, guideOf, latestErrorId, recordError } from '../src/errors.js';
import { logger } from '../src/logger.js';
import { startupChecks } from '../src/startup-check.js';

const FORBIDDEN = /kuota|\bAPI\b|token|HTTP|\b402\b|\b429\b|endpoint/i;
const AI_GUIDE = /Ollama|AI gagal|AI tidak|batas panggilan AI|kunci AI/;
const aiGuides = GUIDE.filter((g) => AI_GUIDE.test(g.match.source));
const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');

const MESSAGES = {
    empty: 'Ollama belum ada kuncinya: bot diam',
    out: 'saldo Ollama habis; bot mencoba lagi sesuai aturan',
    rejected: 'kunci AI ditolak Ollama; bot mencoba lagi sesuai aturan',
};

test('the three key problems each match their own guide and never each other', () => {
    const empty = guideOf(MESSAGES.empty);
    const out = guideOf(MESSAGES.out);
    const rejected = guideOf(MESSAGES.rejected);

    assert.equal(empty.title, 'Ollama belum ada kuncinya');
    assert.equal(empty.meaning, 'Mawar belum punya kunci untuk memakai Ollama, jadi belum bisa menjawab pelanggan.');
    assert.equal(out.title, 'Saldo Ollama habis');
    assert.equal(out.meaning, 'Kunci sudah terpasang, tetapi saldo akun Ollama pemilik kunci ini kosong.');
    assert.equal(rejected.title, 'Kunci Ollama ditolak');
    assert.equal(rejected.meaning, 'Kunci salah tempel, terpotong, atau sudah dihapus di ollama.com.');

    assert.equal(guideOf('Ollama 402: Add usage credits', {}).title, 'Saldo Ollama habis');
    assert.equal(guideOf('Ollama 401: unauthorized', {}).title, 'Kunci Ollama ditolak');
    assert.equal(guideOf('Ollama 403: forbidden', {}).title, 'Kunci Ollama ditolak');
    assert.equal(guideOf('Ollama 429: limit', {}).title, 'Ollama sedang sibuk');
    assert.equal(guideOf('mode AI aktif tetapi AI belum diatur (Atur AI): bot diam').title, 'Ollama belum ada kuncinya', 'old logs keep their guide');
});

test('the key guides send the right primary action and no guide collects everything', () => {
    const empty = guideOf(MESSAGES.empty);
    assert.equal(empty.actions[0].label, 'Buka Atur AI');
    assert.equal(empty.actions[0].page, 'ai');
    assert.ok(empty.actions.some((a) => a.url === 'https://ollama.com/settings/keys'));
    assert.match(empty.todo, /1\) Buka halaman kunci di ollama\.com[\s\S]*2\) Buka Atur AI[\s\S]*3\) Tekan Simpan, lalu Cek saldo/);

    const out = guideOf(MESSAGES.out);
    assert.deepEqual(out.actions[0], { label: 'Buka halaman isi saldo', url: 'https://ollama.com/settings/billing' });
    assert.match(out.todo, /akun yang SAMA/);

    const rejected = guideOf(MESSAGES.rejected);
    assert.deepEqual(rejected.actions[0], { label: 'Buat kunci baru', url: 'https://ollama.com/settings/keys' });

    for (const g of GUIDE) assert.equal(/\bkunci\b/.test(g.match.source) && /\|\s*\.\*|\.\*\s*\|/.test(g.match.source), false, `${g.match}: no catch-all`);
});

test('every guide about the AI or the key has a title, steps and plain words in its main text', () => {
    assert.ok(aiGuides.length >= 9, `found ${aiGuides.length} AI guides`);
    for (const g of aiGuides) {
        const name = String(g.match);
        assert.ok(g.title && g.title.length > 5, `${name}: title`);
        assert.ok(Array.isArray(g.actions), `${name}: actions list`);
        assert.ok(g.todo.length > 5, `${name}: something to do or a note that nothing is needed`);
        if (g.level === 'tindak') assert.match(g.todo, /1\)/, `${name}: numbered steps`);
        for (const action of g.actions) assert.ok(action.label && (action.url || action.page), `${name}: action has a target`);
        for (const text of [g.title, g.meaning, g.todo, ...g.actions.map((a) => a.label)]) assert.doesNotMatch(text, FORBIDDEN, `${name}: technical word in "${text}"`);
    }
    for (const key of [MESSAGES.empty, MESSAGES.out, MESSAGES.rejected]) {
        const g = guideOf(key);
        assert.ok(g.todo.split(/\d\) /).filter(Boolean).length >= 3, `${g.title}: three steps`);
    }
});

test('guides outside links open a new tab and only point to the verified ollama.com pages', () => {
    const urls = new Set();
    for (const g of GUIDE) for (const a of g.actions ?? []) if (a.url) urls.add(a.url);
    for (const url of urls) assert.ok(['https://ollama.com/settings/keys', 'https://ollama.com/settings/billing', 'https://ollama.com/signup'].includes(url), url);
    assert.match(page, /target="_blank" rel="noopener noreferrer"/);
});

test('the chat turn without a key logs the sentence the owner sees', async () => {
    const before = config.ollama.apiKey;
    config.ollama.apiKey = '';
    const level = logger.level;
    logger.level = 'warn';
    const mark = latestErrorId();
    try {
        const turn = await chatTurn({ step: 'chat' }, { text: 'bahan kaos apa saja?', who: 'tanpa-kunci' }, { media: { has: () => false }, ask: async () => ({}) });
        assert.equal(turn.silent, 'AI belum diatur');
    } finally {
        logger.level = level;
        config.ollama.apiKey = before;
    }
    const entry = errorsSince(mark).find((e) => /Ollama belum ada kuncinya/.test(e.message));
    assert.ok(entry, 'the warning reached the error feed');
    assert.equal(entry.guide.title, 'Ollama belum ada kuncinya');
    assert.equal(entry.guide.known, true);
});

test('a refused key is logged with its own sentence for out of balance and for rejected', () => {
    const before = config.ollama.apiKey;
    const level = logger.level;
    logger.level = 'warn';
    config.ollama.apiKey = 'kunci-percobaan-0000000p77D';
    setSetting('ai:key_last', '');
    const mark = latestErrorId();
    try {
        markKey(config.ollama.apiKey, 402, 'Add usage credits or subscribe');
        markKey(config.ollama.apiKey, 401, 'unauthorized');
    } finally {
        logger.level = level;
        config.ollama.apiKey = before;
        setSetting('ai:key_last', '');
    }
    const titles = errorsSince(mark).map((e) => e.guide.title);
    assert.deepEqual(titles, ['Saldo Ollama habis', 'Kunci Ollama ditolak']);
});

test('Siap mulai says the exact cause for no key, no balance and a rejected key, in plain words', async () => {
    const manager = { list: () => [{ state: 'connected', connected: true, phoneNumber: '62812' }] };
    const fetchImpl = async () => ({ ok: true, status: 200, headers: new Headers({ date: new Date().toUTCString() }) });
    const saved = config.ollama.apiKey;
    const savedMode = config.bot.mode;
    config.bot.mode = 'ai';
    const card = async () => (await startupChecks({ manager, fresh: true, fetchImpl })).checks.find((c) => c.key === 'ai');
    const level = logger.level;
    logger.level = 'error';
    try {
        config.ollama.apiKey = '';
        const none = await card();
        assert.equal(none.ok, false);
        assert.equal(none.detail, 'Ollama belum ada kuncinya, jadi Mawar belum bisa menjawab pelanggan.');
        assert.equal(none.fix, 'Buka Atur AI, tempel kunci dari ollama.com, lalu tekan Simpan.');

        config.ollama.apiKey = 'kunci-percobaan-0000000p77D';
        markKey(config.ollama.apiKey, 402, 'Add usage credits or subscribe');
        const out = await card();
        assert.match(out.detail, /^Saldo Ollama habis/);
        assert.match(out.fix, /akun yang sama/);
        assert.match(out.raw, /usage credits/, 'the raw answer stays available for the developer');

        markKey(config.ollama.apiKey, 401, 'unauthorized');
        const rejected = await card();
        assert.match(rejected.detail, /^Kunci Ollama ditolak/);
        assert.match(rejected.fix, /Buat kunci baru/);

        for (const c of [none, out, rejected]) assert.doesNotMatch(`${c.detail} ${c.fix}`, FORBIDDEN);
    } finally {
        logger.level = level;
        config.bot.mode = savedMode;
        config.ollama.apiKey = saved;
        setSetting('ai:key_last', '');
    }
});

const nextStepCode = page.slice(page.indexOf('const OLLAMA_URL'), page.indexOf('const NEXT_MARK'));
const context = vm.createContext({});
vm.runInContext(`${nextStepCode}; globalThis.api = { aiNextStep, aiChecklist };`, context);
const nextStep = (ai) => JSON.parse(JSON.stringify(context.api.aiNextStep(ai)));
const checklist = (ai) => JSON.parse(JSON.stringify(context.api.aiChecklist(ai)));

const money = (bought, free = 0) => ({ ok: true, purchased: { balanceUsd: bought }, included: { balanceUsd: free, allowanceUsd: 0 } });
const withKey = (state, balanceLast) => ({ enabled: true, keyMasked: '••••p77D', keySource: 'pengaturan', keyStatus: { state, status: null, message: '' }, balanceLast });

test('Langkah berikutnya: no key says the exact title and sends the owner to the key page', () => {
    const s = nextStep({ enabled: false, keyMasked: '', keyStatus: { state: 'kosong' }, balanceLast: null });
    assert.equal(s.id, 'kosong');
    assert.equal(s.title, 'Ollama belum ada kuncinya');
    assert.equal(s.why, 'Mawar belum punya kunci untuk memakai Ollama, jadi belum bisa menjawab pelanggan.');
    assert.deepEqual(s.primary, { label: 'Buka halaman kunci di ollama.com', url: 'https://ollama.com/settings/keys' });
    assert.equal(s.steps.length, 3);
    assert.match(s.steps[2], /Simpan/);
    assert.equal(s.tone, 'bad');
});

test('Langkah berikutnya: a key with no balance names the key, explains the same account rule and offers a re-check', () => {
    for (const ai of [withKey('habis', money(0)), withKey('habis', null), withKey('siap', money(0))]) {
        const s = nextStep(ai);
        assert.equal(s.id, 'habis');
        assert.equal(s.title, 'Saldo Ollama habis');
        assert.match(s.why, /berakhiran p77D/);
        assert.match(s.why, /saldo akun Ollama pemilik kunci ini kosong/);
        assert.deepEqual(s.primary, { label: 'Buka halaman isi saldo', url: 'https://ollama.com/settings/billing' });
        assert.deepEqual(s.secondary, { label: 'Cek saldo lagi', act: 'balance' });
        assert.ok(s.steps.some((t) => /akun yang SAMA/.test(t) && /buat kunci baru/.test(t)));
    }
});

test('Langkah berikutnya: rejected, busy, balance arrived, not checked and all good each pick their own message and button', () => {
    const rejected = nextStep(withKey('ditolak', money(5)));
    assert.equal(rejected.id, 'ditolak');
    assert.match(rejected.why, /salah tempel, terpotong, atau sudah dihapus/);
    assert.deepEqual(rejected.primary, { label: 'Buat kunci baru di ollama.com', url: 'https://ollama.com/settings/keys' });

    const busy = nextStep(withKey('sibuk', money(5)));
    assert.equal(busy.id, 'sibuk');
    assert.match(busy.why, /Mawar akan mencoba lagi sendiri/);
    assert.equal(busy.primary, null);

    const arrived = nextStep(withKey('habis', money(10)));
    assert.equal(arrived.id, 'saldo-masuk');
    assert.match(arrived.why, /Tekan Coba bot dan kirim satu pesan; status akan hijau sendiri/);
    assert.deepEqual(arrived.primary, { label: 'Buka Coba bot', page: 'coba' });

    const unchecked = nextStep(withKey('siap', null));
    assert.equal(unchecked.id, 'belum-dicek');
    assert.deepEqual(unchecked.primary, { label: 'Cek saldo', act: 'balance' });
    assert.equal(nextStep(withKey('siap', { ok: false, message: 'gagal' })).id, 'belum-dicek');

    const ready = nextStep(withKey('siap', money(0, 3)));
    assert.equal(ready.id, 'siap');
    assert.equal(ready.tone, 'good');
    assert.equal(ready.why, 'Semua siap. Mawar bisa menjawab pelanggan.');
    assert.deepEqual(ready.primary, { label: 'Coba bot', page: 'coba' });
});

test('Langkah berikutnya: a rejected key outranks the balance, and the four-line checklist uses marks, not only colour', () => {
    assert.equal(nextStep(withKey('ditolak', money(0))).id, 'ditolak');

    const rows = checklist(withKey('habis', money(0)));
    assert.deepEqual(rows.map((r) => r.name), ['Akun Ollama', 'Saldo terisi', 'Kunci terpasang', 'Kunci diterima']);
    assert.deepEqual(rows.map((r) => r.ok), [true, false, true, false]);
    assert.match(rows[2].text, /berakhiran p77D/);

    const empty = checklist({ enabled: false, keyMasked: '', keyStatus: { state: 'kosong' }, balanceLast: null });
    assert.deepEqual(empty.map((r) => r.ok), [false, false, false, false]);

    const good = checklist(withKey('siap', money(4)));
    assert.deepEqual(good.map((r) => r.ok), [true, true, true, true]);

    assert.match(page, /class="cmark" aria-hidden="true">\$\{r\.ok \? '✓' : '!'\}/);
    assert.match(page, /const KEY_SHORT = \{ siap: '✓ Siap dipakai', habis: '! Saldo habis', sibuk: '! Sedang dibatasi', ditolak: '! Kunci ditolak', kosong: '! Belum dipasang' \}/);
});

test('Langkah berikutnya: no state uses a technical word in its main text', () => {
    const states = [
        { enabled: false, keyMasked: '', keyStatus: { state: 'kosong' } },
        withKey('habis', money(0)), withKey('habis', money(9)), withKey('ditolak', null), withKey('sibuk', null), withKey('siap', null), withKey('siap', money(2)),
    ];
    for (const ai of states) {
        const s = nextStep(ai);
        const texts = [s.title, s.why, s.note, ...s.steps, s.primary?.label ?? '', s.secondary?.label ?? '', ...checklist(ai).map((r) => `${r.name} ${r.text}`)];
        for (const text of texts) assert.doesNotMatch(text, FORBIDDEN, `${s.id}: "${text}"`);
    }
});

test('the Atur AI page puts the next step first, hides the raw answer in a closed detail and keeps the paste box for Ganti', () => {
    const section = page.slice(page.indexOf('<section data-page="ai"'), page.indexOf('<section data-page="promo"'));
    assert.ok(section.indexOf('id="aiNext"') < section.indexOf('class="card aihero"'), 'the next step comes before every other card');
    assert.match(section, /<details class="tbl"><summary>Detail teknis<\/summary><pre id="aiKeyIssueRaw">/);
    assert.match(section, /Tempel kunci lengkap, lalu tekan Simpan di bagian bawah/);
    assert.doesNotMatch(section, /<details[^>]*\sopen/, 'details start closed');
    assert.equal((section.match(/class="sectionlead/g) || []).length, 5, 'every section explains what it is for');
    assert.equal((section.match(/iasanya tidak perlu diubah/g) || []).length >= 4, true);
    assert.match(page, /Kunci terpasang · berakhiran \$\{aiKeyEnd\(ai\)\} · \$\{where\}/);
    assert.match(page, /Ollama menjawab: saldo akun kosong/);
    assert.doesNotMatch(section.replace(/<details[\s\S]*?<\/details>/g, '').replace(/placeholder="[^"]*"/g, ''), FORBIDDEN, 'the visible text of the page has no technical word');
});

test('the error dialog is calm for known problems and keeps the old look for unknown ones', () => {
    assert.match(page, /Penyebab<\/b>/);
    assert.match(page, /Yang perlu dilakukan/);
    assert.match(page, /<summary class="small muted">Detail untuk developer<\/summary>/);
    assert.doesNotMatch(page, /<details[^>]*open[^>]*><summary class="small muted">Detail untuk developer/);
    assert.match(page, /data-errgo/);
    assert.match(page, /: '⚠️ Terjadi error'/, 'unknown errors keep the old title');
    assert.match(page, /errReturnFocus/);
    assert.match(page, /ev\.key === 'Escape'/);
    assert.match(page, /id="errCopy">Salin teks<\/button>/);
});

test('the Ringkasan problem table carries the calm title and actions of a known problem', async () => {
    const { errorSummary } = await import('../src/error-summary.js');
    const { run } = await import('../src/db.js');
    run('DELETE FROM error_log');
    recordError({ level: 'peringatan', message: MESSAGES.out });
    const group = errorSummary(24).groups[0];
    assert.equal(group.title, 'Saldo Ollama habis');
    assert.equal(group.actions[0].url, 'https://ollama.com/settings/billing');
    assert.match(page, /g\.title \? `<b>\$\{esc\(g\.title\)\}<\/b><br>` : ''/);
});

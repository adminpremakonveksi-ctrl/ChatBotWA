import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';

import { listActivity } from '../src/activity.js';
import { aiSettings, updateAiSettings } from '../src/ai-settings.js';
import { run } from '../src/db.js';
import { app } from '../src/index.js';
import { logger } from '../src/logger.js';

const until = async (condition) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(condition(), 'the expected state was never reached');
};

const aiPageOf = (page) => page.slice(page.indexOf('<section data-page="ai"'), page.indexOf('<section data-page="promo"'));

test('updateAiSettings reports the fields in the request and the last four characters of the old and new key', () => {
    updateAiSettings({ aiKey1: 'first-key-1234' });
    try {
        const changed = updateAiSettings({ aiKey1: 'second-key-9876', model: 'gpt-oss:20b' });
        assert.deepEqual(changed.changes.fields.sort(), ['aiKey1', 'model']);
        assert.deepEqual(changed.changes.key, { lama: '1234', baru: '9876' });
        assert.equal(JSON.stringify(changed.changes).includes('second-key-9876'), false, 'the key itself is never reported');

        const same = updateAiSettings({ aiKey1: 'second-key-9876' });
        assert.equal(same.changes.key, null, 'sending the same key is not a key change');

        const modelOnly = updateAiSettings({ model: 'gemma4:31b' });
        assert.equal(modelOnly.changes.key, null, 'a save without a key reports no key change');
        assert.deepEqual(modelOnly.changes.fields, ['model']);

        const removed = updateAiSettings({ aiKey1: '' });
        assert.deepEqual(removed.changes.key, { lama: '9876', baru: null });
        assert.equal(JSON.stringify(aiSettings()).includes('second-key-9876'), false);
    } finally {
        updateAiSettings({ aiKey1: '', model: '' });
    }
});

test('the save log and the activity entry carry the last four characters only, and a save without a key says no key change', async () => {
    const originalInfo = logger.info;
    const lines = [];
    logger.info = (first, second) => lines.push([first, second]);
    const headers = { 'Content-Type': 'application/json' };
    run(`DELETE FROM activity_log`);
    updateAiSettings({ aiKey1: 'store-secret-AAAA' });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        lines.length = 0;
        const saved = await fetch(`${base}/ai`, { method: 'PUT', headers, body: JSON.stringify({ aiKey1: 'fresh-secret-WXYZ', model: 'gemma4:31b' }) });
        assert.equal(saved.status, 200);

        const line = lines.find(([, message]) => message === 'pengaturan AI diubah dari konsol');
        assert.ok(line, 'the save is still logged');
        assert.deepEqual(line[0].fields.sort(), ['aiKey1', 'model']);
        assert.equal(line[0].kunciLama, 'AAAA');
        assert.equal(line[0].kunciBaru, 'WXYZ');
        assert.equal(JSON.stringify(line[0]).includes('fresh-secret-WXYZ'), false, 'the log never carries the key');

        await until(() => listActivity({ q: 'pengaturan AI' }).length === 1);
        const entry = listActivity({ q: 'pengaturan AI' })[0];
        assert.match(entry.action, /kunci API lama ••••AAAA baru ••••WXYZ/);
        assert.equal(entry.action.includes('fresh-secret-WXYZ'), false);
        assert.equal(entry.action.includes('AAAAfresh'), false);

        lines.length = 0;
        run(`DELETE FROM activity_log`);
        const noKey = await fetch(`${base}/ai`, { method: 'PUT', headers, body: JSON.stringify({ model: 'gpt-oss:20b' }) });
        assert.equal(noKey.status, 200);
        const noKeyLine = lines.find(([, message]) => message === 'pengaturan AI diubah dari konsol');
        assert.equal(noKeyLine[0].kunciLama, null);
        assert.equal(noKeyLine[0].kunciBaru, null);
        await until(() => listActivity({ q: 'pengaturan AI' }).length === 1);
        assert.equal(listActivity({ q: 'pengaturan AI' })[0].action.includes('kunci API'), false);
    } finally {
        logger.info = originalInfo;
        updateAiSettings({ aiKey1: '', model: '' });
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the key field opts out of password managers, asks before replacing, and cannot send two saves', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    const section = aiPageOf(page);

    assert.match(section, /name="aiKey1"[^>]*autocomplete="new-password"/);
    for (const hint of ['data-lpignore="true"', 'data-1p-ignore', 'data-bwignore', 'data-form-type="other"']) {
        assert.ok(section.includes(hint), `${hint} must be on the key field`);
    }
    assert.match(section, /id="aiSave"/);
    assert.match(page, /const keyTail = \(value\) => value \? '••••' \+ String\(value\)\.trim\(\)\.slice\(-4\) : '';/);
    assert.match(page, /if \(nextKey && lastAi\?\.keySource\)/);
    assert.match(page, /Ganti kunci \$\{keyTail\(lastAi\.keyMasked\)\} menjadi \$\{keyTail\(nextKey\)\}\?/);
    assert.match(page, /if \(nextKey\) body\.aiKey1 = f\.aiKey1\.value;/, 'an empty key field sends no key');
    assert.match(page, /if \(button\.disabled\) return;/, 'a second click cannot send another request');
    assert.match(page, /button\.disabled = true;/);
    assert.match(page, /finally \{ button\.disabled = false; \}/);
    assert.equal(page.includes('autocomplete="off"></div></div>'), false, 'the old key field attributes are gone');
});

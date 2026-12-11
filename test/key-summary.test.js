import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { run } from '../src/db.js';
import { keyStoreSummary } from '../src/key-summary.js';

test('the key store summary counts keys and shows the pre-key number range without any key material', () => {
    const stamp = new Date().toISOString();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['ringkas-kunci', 'Ringkasan kunci', 'disconnected', stamp, stamp]).lastInsertRowid);
    const put = (category, keyId) => run(
        'INSERT INTO wa_auth_keys (wa_session_id, category, key_id, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, category, String(keyId), 'RAHASIA', stamp, stamp],
    );
    for (const keyId of [101, 102, 130]) put('pre-key', keyId);
    put('session', '123456.0');
    put('session', '98765_1.0');

    const summary = keyStoreSummary(id, { nextPreKeyId: 131, firstUnuploadedPreKeyId: 131 });
    assert.equal(summary.kunciSekaliPakaiTersimpan, 3);
    assert.equal(summary.nomorKunciTerkecil, 101);
    assert.equal(summary.nomorKunciTerbesar, 130);
    assert.equal(summary.nomorKunciBerikutnya, 131);
    assert.equal(summary.sesiTersimpan, 2);
    assert.equal(summary.sesiLid, 1);
    assert.equal(summary.perKategori['pre-key'], 3);
    assert.doesNotMatch(JSON.stringify(summary), /RAHASIA/);

    const empty = keyStoreSummary(id + 999, {});
    assert.equal(empty.kunciSekaliPakaiTersimpan, 0);
    assert.equal(empty.nomorKunciTerkecil, null);
});

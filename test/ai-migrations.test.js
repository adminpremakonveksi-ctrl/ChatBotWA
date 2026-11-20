import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/migrations.js';

function legacy() {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare('DELETE FROM migrations WHERE id = ?').run('027_single_cloud_key_and_usage');
    setting(db, 'cfg:shop_note', 'Catatan toko');
    return db;
}
const setting = (db, key, value) => db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?, ?)').run(key, value, '2026-01-01');
const value = (db, key) => db.prepare('SELECT value FROM settings WHERE "key" = ?').get(key)?.value ?? null;

test('numbered migration picks current filled key, clears obsolete settings and preserves shop data', () => {
    const db = legacy();
    setting(db, 'ai:ollama_key', 'first-key');
    setting(db, 'ai:ollama_key_2', 'second-key');
    setting(db, 'ai:ollama_key_3', 'third-key');
    setting(db, 'ai:key_state', JSON.stringify({ current: 2 }));
    setting(db, 'ai:key_cooldown_min', '30');
    setting(db, 'ai:ollama_host', 'http://192.168.1.20:11434');
    setting(db, 'ai:ollama_model', 'llama3.2:3b');
    setting(db, 'ai:timeout_s', '180');
    runMigrations(db);
    assert.equal(value(db, 'ai:ollama_key'), 'second-key');
    for (const key of ['ai:ollama_key_2', 'ai:ollama_key_3', 'ai:ollama_key_4', 'ai:key_state', 'ai:key_cooldown_min', 'ai:ollama_host', 'ai:ollama_model', 'ai:timeout_s']) assert.equal(value(db, key), null);
    assert.equal(value(db, 'cfg:shop_note'), 'Catatan toko');
    assert.ok(db.prepare('SELECT 1 FROM ai_usage_daily').all());
    db.close();
});

test('migration falls back to lowest filled key and is idempotent', () => {
    const db = legacy();
    setting(db, 'ai:ollama_key_2', 'second-key');
    setting(db, 'ai:ollama_key_3', 'third-key');
    setting(db, 'ai:key_state', JSON.stringify({ current: 1 }));
    setting(db, 'ai:ollama_host', 'http://localhost:11434');
    setting(db, 'ai:timeout_s', '121');
    runMigrations(db);
    runMigrations(db);
    assert.equal(value(db, 'ai:ollama_key'), 'second-key');
    assert.equal(value(db, 'ai:timeout_s'), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM migrations WHERE id = ?').get('027_single_cloud_key_and_usage').n, 1);
    db.close();
});

test('migration keeps an owner timeout and cloud address when the saved address was not local', () => {
    const db = legacy();
    setting(db, 'ai:ollama_key', 'only-key-1234');
    setting(db, 'ai:ollama_host', 'https://ollama.com');
    setting(db, 'ai:timeout_s', '180');
    setting(db, 'ai:ollama_model', 'gemma4:31b');
    runMigrations(db);
    assert.equal(value(db, 'ai:timeout_s'), '180');
    assert.equal(value(db, 'ai:ollama_host'), 'https://ollama.com');
    assert.equal(value(db, 'ai:ollama_model'), 'gemma4:31b');
    assert.equal(value(db, 'ai:ollama_key'), 'only-key-1234');
    db.close();
});

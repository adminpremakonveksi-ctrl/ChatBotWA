import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { aiSettings, updateAiSettings } from '../src/ai-settings.js';
import { aiProvider } from '../src/bot/classify.js';
import { config } from '../src/config.js';

test('Ollama is set from the console: key masked, applied at once, removable', () => {
    assert.equal(aiProvider(), null, 'off by default in tests');

    const s = updateAiSettings({ aiKey1: 'abcdef0123456789.XYZW', model: 'gpt-oss:20b' });
    assert.equal(s.enabled, true);
    assert.equal(s.keySource, 'pengaturan');
    assert.match(s.keyMasked, /•+XYZW$/);
    assert.ok(!JSON.stringify(s).includes('abcdef0123456789'), 'the key itself never goes to the console');
    assert.equal(config.ollama.model, 'gpt-oss:20b');
    assert.equal(aiProvider(), 'ollama');

    updateAiSettings({ model: 'gemma4:31b' });
    assert.equal(aiSettings().keySource, 'pengaturan');

    assert.throws(() => updateAiSettings({ aiKey1: 'pendek' }), /tidak valid/);
    assert.throws(() => updateAiSettings({ model: 'model aneh!' }), /tidak valid/);

    updateAiSettings({ aiKey1: '', model: '' });
    assert.equal(aiProvider(), null);
    assert.equal(config.ollama.model, 'gemma4:31b', 'back to the default model');
});

test('the cloud address defaults after an empty value and the single key controls readiness', () => {
    updateAiSettings({ aiKey1: '', host: '' });
    assert.equal(config.ollama.host, 'https://ollama.com');
    assert.equal(aiProvider(), null);
    const value = updateAiSettings({ aiKey1: 'cloud-key-1234567890' });
    assert.equal(value.enabled, true);
    assert.deepEqual(value.keyStatus, { slot: 1, state: 'siap', status: null, message: '' });
    assert.equal(Object.hasOwn(value, 'keys'), false);
});

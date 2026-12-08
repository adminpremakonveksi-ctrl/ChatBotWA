import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { blackBoxEvents, BLACKBOX_SHOWN, BLACKBOX_SIZE, noteEvent, resetBlackBox, setBlackBoxClock, takeRecording } from '../src/blackbox.js';
import { logger, noteLogLine, writeRecording } from '../src/logger.js';

const withClock = (start) => {
    const clock = { now: start };
    setBlackBoxClock(() => clock.now);

    return clock;
};

const captureLines = () => {
    const said = [];
    const original = logger.info;
    logger.info = (first, second) => said.push([first, second]);
    said.restore = () => { logger.info = original; };

    return said;
};

test('the black box keeps the last 200 events of every level, each with its type, chat, summary and time', () => {
    resetBlackBox();
    const clock = withClock(Date.parse('2026-12-08T11:00:00Z'));
    try {
        for (let index = 0; index < 260; index++) {
            noteEvent({ level: index % 3 === 0 ? 50 : 30, message: `baris ${index}`, detail: { jid: '6281@s.whatsapp.net' } });
            clock.now += 1000;
        }

        assert.equal(blackBoxEvents().length, BLACKBOX_SIZE);
        const first = blackBoxEvents()[0];
        assert.equal(first.ringkas, 'baris 60', 'the oldest events are dropped, the newest kept');
        assert.equal(first.jid, '6281@s.whatsapp.net');
        assert.equal(first.jenis, 'error', 'every level is kept, not only info');
        assert.match(first.waktu, /^\d{2}\.\d{2}\.\d{2}$/);

        noteEvent({ level: 50, message: 'gagal', detail: { kode: 'ECONNRESET', tahap: 'kirim' }, part: 'jaringan' });
        const last = blackBoxEvents().at(-1);
        assert.equal(last.jenis, 'error jaringan');
        assert.match(last.ringkas, /gagal/);
        assert.match(last.ringkas, /kode ECONNRESET/);
        assert.match(last.ringkas, /tahap kirim/);
    } finally {
        resetBlackBox();
    }
});

test('the recording keeps the 30 events before the error, never customer text, and stays silent when nothing happened', () => {
    resetBlackBox();
    const clock = withClock(Date.parse('2026-12-08T11:00:00Z'));
    try {
        assert.equal(takeRecording({ reason: 'apa saja' }), null, 'nothing is written when there is no event at all');

        noteEvent({ level: 30, message: 'pesan masuk', detail: { jid: '6281@s.whatsapp.net', teks: 'halo kak mau pesan kaos' } });
        for (let index = 0; index < 40; index++) {
            noteEvent({ level: 30, message: `langkah ${index}`, detail: { jid: '6281@s.whatsapp.net' } });
            clock.now += 1000;
        }

        const recording = takeRecording({ reason: 'AI gagal membalas' });
        assert.equal(recording.alasan, 'AI gagal membalas');
        assert.equal(recording.peristiwa.length, BLACKBOX_SHOWN);
        assert.equal(recording.diulang, 0);
        assert.equal(JSON.stringify(recording).includes('mau pesan kaos'), false, 'the customer text is never copied into the recording');
        assert.equal(recording.peristiwa.at(-1).ringkas, 'langkah 39');
    } finally {
        resetBlackBox();
    }
});

test('the same reason within ten minutes is counted instead of written again', () => {
    resetBlackBox();
    const clock = withClock(0);
    try {
        noteEvent({ level: 30, message: 'pesan masuk' });
        assert.ok(takeRecording({ reason: 'gagal memproses pesan' }));
        clock.now += 60000;
        assert.equal(takeRecording({ reason: 'gagal memproses pesan' }), null, 'a repeat inside the window writes nothing');
        assert.equal(takeRecording({ reason: 'gagal memproses pesan' }), null);
        clock.now += 9 * 60000;
        const later = takeRecording({ reason: 'gagal memproses pesan' });
        assert.ok(later, 'after ten minutes the recording is written again');
        assert.equal(later.diulang, 2, 'and it says how many repeats were skipped');
        assert.ok(takeRecording({ reason: 'alasan lain' }), 'another cause is its own recording');
    } finally {
        resetBlackBox();
    }
});

test('the recording says its reason with a key inside it masked', () => {
    resetBlackBox();
    const clock = withClock(Date.parse('2026-12-08T11:00:00Z'));
    const key = 'sk-live9f8e7d6c5b4a3210fedcba9876543210';
    try {
        noteEvent({ level: 30, message: 'langkah sebelum error' });
        const recording = takeRecording({ reason: `Ollama 402: kunci ${key} habis` });

        assert.equal(JSON.stringify(recording).includes(key), false);
        assert.match(recording.alasan, /\[disamarkan\]/);
        clock.now += 1000;
    } finally {
        resetBlackBox();
    }
});

test('a tindak or cek warning writes one recording line, an ordinary info line writes nothing', () => {
    resetBlackBox();
    withClock(Date.parse('2026-12-08T11:00:00Z'));
    const said = captureLines();
    try {
        noteLogLine({ level: 30, first: { jid: '6281@s.whatsapp.net' }, second: 'pesan masuk' });
        assert.equal(said.length, 0, 'a plain info line never dumps the black box');

        noteLogLine({ level: 40, first: { quiet: true, kode: 'ETIMEDOUT' }, second: 'tersambung tetapi tidak ada pesan masuk sejak 20.00.00' });
        assert.equal(said.length, 1);
        assert.equal(said[0][1], 'rekaman sebelum error');
        assert.equal(said[0][0].alasan, 'tersambung tetapi tidak ada pesan masuk sejak 20.00.00');
        assert.equal(said[0][0].tingkat, 'cek');
        assert.ok(said[0][0].peristiwa.length >= 2);

        noteLogLine({ level: 50, first: { err: 'boom' }, second: 'error tak tertangani' });
        assert.equal(said.length, 2, 'an error-level line dumps it too');
        assert.equal(said[1][0].tingkat, 'cek');

        noteLogLine({ level: 40, first: { menit: 12 }, second: 'denyut bot terlambat' });
        assert.equal(said.length, 2, 'a warning whose guide is only a note is not an error');

        assert.ok(writeRecording('proses jatuh', 'jatuh'));
        assert.equal(said.at(-1)[0].tingkat, 'jatuh');
    } finally {
        said.restore();
        resetBlackBox();
    }
});

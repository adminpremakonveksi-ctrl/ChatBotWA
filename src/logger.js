import pino from 'pino';

import { noteEvent, takeRecording } from './blackbox.js';
import { config } from './config.js';
import { guideOf, recordError } from './errors.js';
import { recordIncident } from './incident-log.js';
import { safeWrite } from './log-safety.js';
import { scrubSecrets } from './log-text.js';

const WARN = 40;
const ERROR = 50;

const read = (first, second) => {
    const detail = first && typeof first === 'object' ? first : {};

    return { detail, message: typeof first === 'string' ? first : second ?? detail.err ?? detail.reason ?? '' };
};

const serialisable = (detail) => {
    const safe = {};

    for (const [key, value] of Object.entries(detail ?? {})) {
        if (value === undefined) continue;
        safe[key] = value instanceof Error
            ? { name: value.name, message: value.message, code: value.code ?? null, stack: value.stack ?? null }
            : value;
    }

    return safe;
};

export function incidentLineOf(level, message, detail, at = Date.now()) {
    try {
        return scrubSecrets(JSON.stringify({ level, time: at, msg: message, ...serialisable(detail) })).slice(0, 4000);
    } catch {
        return scrubSecrets(JSON.stringify({ level, time: at, msg: message })).slice(0, 4000);
    }
}

export function noteLogLine({ level, first, second, part = 'bot' }) {
    const { detail, message } = read(first, second);

    noteEvent({ level, message, detail, part });
    if (level < WARN) return null;

    recordError({
        level: level >= ERROR ? 'error' : 'peringatan',
        source: part,
        message,
        detail,
        quiet: Boolean(detail.quiet),
    });

    const guide = guideOf(message, detail);
    if (level >= ERROR || guide.level === 'tindak' || guide.level === 'cek') {
        const recording = writeRecording(message, guide.level);
        recordIncident({ reason: message, log: logger, line: incidentLineOf(level, message, detail) });

        return recording;
    }

    return null;
}

export function writeRecording(reason, level = 'error') {
    const recording = takeRecording({ reason });
    if (!recording) return null;
    safeWrite(() => logger.info({ ...recording, tingkat: level }, 'rekaman sebelum error'));

    return recording;
}

const logOptions = () => ({
    level: config.logLevel,
    hooks: {
        logMethod(args, method, level) {
            return safeWrite(() => {
                noteLogLine({ level, first: args[0], second: args[1], part: this.bindings?.().part ?? 'bot' });

                return method.apply(this, args);
            });
        },
    },
});

const destination = () => (process.env.LOG_FORMAT === 'json' || process.env.NODE_ENV === 'production'
    ? null
    : {
        target: 'pino-pretty',
        options: {
            translateTime: 'SYS:yyyy-mm-dd HH:MM:ss',
            ignore: 'pid,hostname',
            colorize: Boolean(process.stdout.isTTY),
        },
    });

export const makeLogger = (stream = null) => (stream ? pino(logOptions(), stream) : pino({ ...logOptions(), transport: destination() ?? undefined }));

export const logger = makeLogger();

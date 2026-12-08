import { config } from './config.js';

export const LOG_TEXT_LIMIT = 300;
export const LOG_THOUGHT_LIMIT = 200;

const BEARER = /Bearer\s+\S+/g;
const AUTH_HEADER = /(\bauthorization\s*[:=]\s*)[^\s,;"'<>]+/gi;
const SECRET_PARAM = /([?&](?:[A-Za-z0-9_.-]*[-_])?(?:authorization|access[_-]?token|api[_-]?key|apikey|password|passwd|secret|token|auth|key)=)[^&\s"'<>,;)]+/gi;
const WHITESPACE_TOKEN = /\S+/g;

const withoutPunctuation = (token) => String(token)
    .replace(/^[^A-Za-z0-9_.-]+/, '')
    .replace(/[^A-Za-z0-9_-]+$/, '');

const isSecretToken = (token) => {
    if (/^sk-(?:live|test|proj|ant|or|svcacct)-/i.test(token)) return token.length >= 12;
    if (/^sk-/i.test(token)) return token.length >= 19;
    const parts = token.split('.');

    return parts.length === 3 && parts[0].length >= 20 && parts[1].length >= 20 && parts[2].length >= 10;
};

export function scrubSecrets(value) {
    const key = config.ollama.apiKey;
    let text = key && key.length >= 8 ? String(value ?? '').split(key).join('[disamarkan]') : String(value ?? '');
    text = text.replace(BEARER, '[disamarkan]');
    text = text.replace(AUTH_HEADER, '$1[disamarkan]');
    text = text.replace(SECRET_PARAM, '$1[disamarkan]');

    return text.replace(WHITESPACE_TOKEN, (token) => (isSecretToken(withoutPunctuation(token)) ? '[disamarkan]' : token));
}

export function scrubbed(value, limit = 120) {
    if (value === null || value === undefined || value === '') return null;

    return scrubSecrets(value).slice(0, limit);
}

export function loggedText(value, limit = LOG_TEXT_LIMIT) {
    if (!config.logging.messageText) return undefined;
    const text = scrubSecrets(value).replace(/\s+/g, ' ').trim();

    return text ? text.slice(0, limit) : null;
}

export function loggedThought(value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    if (!config.logging.messageText) return `disembunyikan (${text.length} huruf)`;

    return scrubSecrets(text).slice(0, LOG_THOUGHT_LIMIT);
}

export function loggedGuard(value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    if (!config.logging.messageText) return scrubSecrets(text).replace(/"[^"]*"/g, '"[disembunyikan]"').slice(0, 120);

    return scrubSecrets(text).slice(0, 120);
}

export function loggedReply(action) {
    if (!action || action.type !== 'text') return undefined;

    return loggedText(action.text);
}

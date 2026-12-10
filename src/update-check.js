import fs from 'node:fs';
import path from 'node:path';
import { config, root } from './config.js';
import { logger } from './logger.js';


const FIRST_CHECK_MS = 60 * 1000;
const EVERY_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 15 * 1000;

const state = { available: false, latest: null, latestSha: null, installed: null, checkedAt: null, error: null, source: null };
let warnedFor = null;

export const readRepo = (text) => {
    const line = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    const match = line?.match(/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?(?:\s+(\S+))?$/i);

    return match ? { owner: match[1], repo: match[2], branch: match[3] || 'main' } : null;
};

const readFile = (file) => {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
};

const USER_AGENT = 'ChatBot-Prema-Updater';
const API_PAUSE_MS = 30 * 60 * 1000;
const FALLBACK_LOG_EVERY_MS = 60 * 60 * 1000;

let apiPausedUntil = 0;
let fallbackLoggedAt = 0;

const getText = async (fetchImpl, url, headers) => {
    const response = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw Object.assign(new Error(`GitHub menjawab ${response.status}`), { status: response.status });

    return response;
};

const fromApi = async (fetchImpl, repo) => {
    const response = await getText(fetchImpl, `https://api.github.com/repos/${repo.owner}/${repo.repo}/commits/${repo.branch}`, { Accept: 'application/vnd.github+json' });

    return String((await response.json())?.sha ?? '');
};

const fromAtom = async (fetchImpl, repo) => {
    const response = await getText(fetchImpl, `https://github.com/${repo.owner}/${repo.repo}/commits/${repo.branch}.atom`);

    return String(await response.text()).match(/Grit::Commit\/([0-9a-f]{40})/)?.[1] ?? '';
};

const fromRefs = async (fetchImpl, repo) => {
    const response = await getText(fetchImpl, `https://github.com/${repo.owner}/${repo.repo}.git/info/refs?service=git-upload-pack`);
    const branch = repo.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return String(await response.text()).match(new RegExp(`([0-9a-f]{40}) refs/heads/${branch}(?=[\\0\\s]|$)`))?.[1] ?? '';
};

const sources = [
    ['api', fromApi],
    ['atom', fromAtom],
    ['refs', fromRefs],
];

const failureReason = (error) => error.status ? `status ${error.status}` : String(error.cause?.code ?? error.code ?? error.message);

async function latestSha(fetchImpl, repo, now) {
    const failures = [];
    for (const [source, read] of sources) {
        if (source === 'api' && now < apiPausedUntil) {
            failures.push({ source, reason: 'dijeda setelah GitHub menolak', message: null });
            continue;
        }
        try {
            const sha = await read(fetchImpl, repo);
            if (!sha) throw new Error('GitHub tidak memberi nomor versi');
            if (failures.length && now - fallbackLoggedAt >= FALLBACK_LOG_EVERY_MS) {
                fallbackLoggedAt = now;
                logger.info({ sumber: source, alasan: failures.map((f) => `${f.source}: ${f.reason}`) }, 'cek versi terbaru memakai jalur cadangan');
            }

            return { sha, source };
        } catch (error) {
            if (source === 'api' && (error.status === 403 || error.status === 429)) apiPausedUntil = now + API_PAUSE_MS;
            failures.push({ source, reason: failureReason(error), message: error.message });
        }
    }

    throw new Error(failures.find((f) => f.message)?.message ?? 'versi terbaru tidak terbaca');
}

export async function checkUpdate({ dir = root, fetchImpl = fetch, now = Date.now } = {}) {
    if (fs.existsSync(path.join(dir, '.git'))) return { ...state, skipped: 'git' };

    const installed = readFile(path.join(dir, 'data', 'versi.txt'))?.trim() || null;
    const repo = readRepo(readFile(path.join(dir, 'scripts', 'repo.txt')));
    if (!installed || !repo) return { ...state, skipped: installed ? 'repo' : 'versi' };

    state.installed = installed.slice(0, 7);
    state.checkedAt = new Date().toISOString();
    try {
        const { sha, source } = await latestSha(fetchImpl, repo, now());

        state.latest = sha.slice(0, 7);
        state.latestSha = sha;
        state.source = source;
        state.available = sha !== installed;
        state.error = null;
        if (state.available && warnedFor !== sha) {
            warnedFor = sha;
            logger.warn(
                { installed: state.installed, latest: state.latest },
                config.update.auto
                    ? 'Bot ini belum versi terbaru: ada versi baru di GitHub. Bot memasangnya sendiri saat sedang sepi.'
                    : 'Bot ini belum versi terbaru: ada versi baru di GitHub. Klik "Mulai ChatBot Prema" untuk memasangnya.',
            );
        }
    } catch (error) {
        state.error = error.message;
        logger.info({ err: error.message }, 'cek versi terbaru gagal');
    }

    return { ...state };
}

export const updateStatus = () => ({ ...state });

export function startUpdateCheck(options) {
    const run = () => checkUpdate(options).catch((error) => logger.info({ err: error.message }, 'cek versi terbaru gagal'));
    setTimeout(run, FIRST_CHECK_MS).unref();
    setInterval(run, EVERY_MS).unref();
}

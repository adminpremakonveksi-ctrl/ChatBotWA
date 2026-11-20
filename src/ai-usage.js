import { config } from './config.js';
import { all, get, run } from './db.js';

const DEFAULT_LIMITS = { perCustomer: 40, total: 60 };

export const shopDate = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: config.bot.timezone }).format(date);

export function recordAiUsage(failed = false, date = shopDate()) {
    run(`INSERT INTO ai_usage_daily (date, calls, failed) VALUES (?, 1, ?) ON CONFLICT(date) DO UPDATE SET calls = calls + 1, failed = failed + excluded.failed`, [date, failed ? 1 : 0]);
}

export function aiUsage(date = shopDate()) {
    const today = get('SELECT calls, failed FROM ai_usage_daily WHERE date = ?', [date]) ?? { calls: 0, failed: 0 };
    const days = Array.from({ length: 7 }, (_, index) => {
        const [year, month, day] = date.split('-').map(Number);
        return new Date(Date.UTC(year, month - 1, day - (6 - index))).toISOString().slice(0, 10);
    });
    const rows = all('SELECT date, calls, failed FROM ai_usage_daily WHERE date BETWEEN ? AND ?', [days[0], days[6]]);
    const byDate = new Map(rows.map((row) => [row.date, row]));
    return {
        today: { calls: today.calls, failed: today.failed, limitTotal: config.ollama.limits?.total ?? DEFAULT_LIMITS.total, limitPerCustomer: config.ollama.limits?.perCustomer ?? DEFAULT_LIMITS.perCustomer },
        days: days.map((day) => ({ date: day, calls: byDate.get(day)?.calls ?? 0, failed: byDate.get(day)?.failed ?? 0 })),
    };
}

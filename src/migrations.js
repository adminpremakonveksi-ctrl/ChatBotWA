import { AUTO_MESSAGES_KEY, SEED_ADDITIONS, SEED_AI_SCENARIOS, SEED_KEYWORDS, SEED_NEW_PRODUCTS, SEED_PATTERNS, SEED_PRODUCTS, SEED_STARTER_KEYWORDS, SEED_STORE_TOPICS, SEED_AWAY_MESSAGE, SEED_WORDS, seedQuestions } from './seeds.js';
import { cleanPhrase, setDictionary, textRulesVersion } from './text.js';
import { PREMA_FAQ, PREMA_NEW_PRODUCTS, PREMA_PRODUCTS, PREMA_SCENARIOS, PREMA_TOPICS } from './seeds-prema.js';


const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const hasColumn = (db, table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);

const MIGRATIONS = [
    {
        id: '001_base_tables',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS wa_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    "key" TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'disconnected',
    phone_number TEXT,
    push_name TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    auto_connect INTEGER NOT NULL DEFAULT 1,
    last_connected_at TEXT,
    last_error TEXT,
    created_at TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS wa_auth_creds (
    wa_session_id INTEGER PRIMARY KEY REFERENCES wa_sessions(id) ON DELETE CASCADE,
    creds TEXT NOT NULL,
    created_at TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS wa_auth_keys (
    wa_session_id INTEGER NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    key_id TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TEXT,
    updated_at TEXT,
    PRIMARY KEY (wa_session_id, category, key_id)
);

CREATE TABLE IF NOT EXISTS conversations (
    session_key TEXT NOT NULL,
    jid TEXT NOT NULL,
    step TEXT NOT NULL DEFAULT 'new',
    name TEXT,
    origin TEXT,
    product TEXT,
    return_step TEXT,
    handed_over_at TEXT,
    handover_reason TEXT,
    last_message_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    PRIMARY KEY (session_key, jid)
);

CREATE TABLE IF NOT EXISTS message_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_key TEXT NOT NULL,
    jid TEXT NOT NULL,
    direction TEXT NOT NULL,
    wa_message_id TEXT,
    text TEXT,
    intent TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    "key" TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS custom_keywords (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phrase TEXT NOT NULL UNIQUE,
    intent TEXT NOT NULL,
    product TEXT,
    created_at TEXT
);

CREATE TABLE IF NOT EXISTS catalog_items (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    image_url TEXT,
    position INTEGER,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS patterns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    keywords TEXT NOT NULL DEFAULT '[]',
    bubbles TEXT NOT NULL DEFAULT '[]',
    after TEXT NOT NULL DEFAULT 'stay',
    enabled INTEGER NOT NULL DEFAULT 1,
    starts_on TEXT,
    ends_on TEXT,
    created_at TEXT,
    updated_at TEXT
);

CREATE INDEX IF NOT EXISTS message_log_jid ON message_log (session_key, jid, created_at);
CREATE INDEX IF NOT EXISTS message_log_wa_id ON message_log (wa_message_id);
CREATE INDEX IF NOT EXISTS message_log_created ON message_log (created_at);
`);

            for (const column of ['starts_on', 'ends_on']) {
                if (!hasColumn(db, 'patterns', column)) db.exec(`ALTER TABLE patterns ADD COLUMN ${column} TEXT`);
            }
        },
    },

    {
        id: '002_products',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS products (
    "key" TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'design',
    size_chart INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
);`);

            const insert = db.prepare(
                `INSERT OR IGNORE INTO products ("key", name, kind, size_chart, position, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
            );

            for (const p of SEED_PRODUCTS) insert.run(p.key, p.name, p.catalog ? 'catalog' : 'design', p.sizeChart ? 1 : 0, p.position, stamp(), stamp());
        },
    },

    {
        id: '003_keywords_in_database',
        up(db) {
            if (!hasColumn(db, 'custom_keywords', 'source')) {
                db.exec(`ALTER TABLE custom_keywords ADD COLUMN source TEXT NOT NULL DEFAULT 'tim'`);
            }

            for (const row of db.prepare('SELECT id, phrase FROM custom_keywords').all()) {
                const clean = cleanPhrase(row.phrase);
                if (clean === row.phrase) continue;

                const taken = db.prepare('SELECT 1 FROM custom_keywords WHERE phrase = ? AND id <> ?').get(clean, row.id);
                if (taken || !clean) db.prepare('DELETE FROM custom_keywords WHERE id = ?').run(row.id);
                else db.prepare('UPDATE custom_keywords SET phrase = ? WHERE id = ?').run(clean, row.id);
            }

            const insert = db.prepare(
                `INSERT OR IGNORE INTO custom_keywords (phrase, intent, product, source, created_at) VALUES (?, ?, ?, ?, ?)`,
            );

            for (const [intent, phrases] of Object.entries(SEED_KEYWORDS)) {
                for (const phrase of phrases) insert.run(phrase, intent, null, 'bawaan', stamp());
            }

            for (const p of SEED_PRODUCTS) {
                for (const phrase of p.keywords) insert.run(phrase, 'product', p.key, 'bawaan', stamp());
            }

            const seeded = db.prepare(`SELECT 1 FROM settings WHERE "key" = 'keywords:seeded'`).get();
            if (!seeded) {
                for (const k of SEED_STARTER_KEYWORDS) insert.run(cleanPhrase(k.phrase), k.intent, k.product ?? null, 'tim', stamp());
                db.prepare(`INSERT OR REPLACE INTO settings ("key", value, updated_at) VALUES ('keywords:seeded', ?, ?)`).run(stamp(), stamp());
            }
        },
    },

    {
        id: '004_builtin_answers_as_patterns',
        up(db) {
            if (!hasColumn(db, 'patterns', 'builtin')) db.exec('ALTER TABLE patterns ADD COLUMN builtin TEXT');

            const setting = (key) => db.prepare('SELECT value FROM settings WHERE "key" = ?').get(key)?.value ?? null;

            for (const seed of SEED_PATTERNS) {
                if (db.prepare('SELECT 1 FROM patterns WHERE builtin = ?').get(seed.builtin)) continue;

                const taught = db.prepare('SELECT phrase FROM custom_keywords WHERE intent = ?').all(seed.builtin).map((r) => r.phrase);
                db.prepare('DELETE FROM custom_keywords WHERE intent = ?').run(seed.builtin);

                const bubbles = seed.bubbles.map((bubble, i) => {
                    const edited = seed.templates[i] ? setting(`reply:${seed.templates[i]}`) : null;
                    if (!edited) return bubble;

                    return bubble.type === 'link' ? { ...bubble, url: edited } : { ...bubble, text: edited };
                });
                for (const key of seed.templates) db.prepare('DELETE FROM settings WHERE "key" = ?').run(`reply:${key}`);

                db.prepare(
                    `INSERT INTO patterns (name, keywords, bubbles, after, enabled, builtin, created_at, updated_at) VALUES (?, ?, ?, 'stay', 1, ?, ?, ?)`,
                ).run(seed.name, JSON.stringify([...new Set([...seed.keywords, ...taught])]), JSON.stringify(bubbles), seed.builtin, stamp(), stamp());
            }
        },
    },

    {
        id: '005_smarter_seeds',
        up(db) {
            db.exec(`CREATE TABLE IF NOT EXISTS seed_removed (kind TEXT NOT NULL, value TEXT NOT NULL, removed_at TEXT, PRIMARY KEY (kind, value))`);
            renormaliseKeywords(db);
            syncSeeds(db, '005_smarter_seeds');
        },
    },

    {
        id: '006_order_details',
        up(db) {
            if (!hasColumn(db, 'products', 'questions')) db.exec(`ALTER TABLE products ADD COLUMN questions TEXT NOT NULL DEFAULT '[]'`);
            for (const column of ['quantity TEXT', 'details TEXT', 'detail_index INTEGER']) {
                if (!hasColumn(db, 'conversations', column.split(' ')[0])) db.exec(`ALTER TABLE conversations ADD COLUMN ${column}`);
            }

            const removed = (value) => Boolean(db.prepare(`SELECT 1 FROM seed_removed WHERE kind = 'product' AND value = ?`).get(value));
            const insertKeyword = db.prepare(`INSERT OR IGNORE INTO custom_keywords (phrase, intent, product, source, created_at) VALUES (?, 'product', ?, 'bawaan', ?)`);

            for (const p of SEED_NEW_PRODUCTS) {
                if (removed(p.key) || db.prepare('SELECT 1 FROM products WHERE "key" = ?').get(p.key)) continue;

                const position = (db.prepare('SELECT MAX(position) AS p FROM products').get()?.p ?? -1) + 1;
                db.prepare(`INSERT INTO products ("key", name, kind, size_chart, position, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
                    .run(p.key, p.name, p.catalog ? 'catalog' : 'design', p.sizeChart ? 1 : 0, position, stamp(), stamp());
                for (const phrase of p.keywords) insertKeyword.run(cleanPhrase(phrase), p.key, stamp());
            }

            for (const row of db.prepare(`SELECT "key", size_chart FROM products WHERE builtin = 1 AND questions = '[]'`).all()) {
                db.prepare('UPDATE products SET questions = ? WHERE "key" = ?').run(JSON.stringify(seedQuestions({ key: row.key, sizeChart: Boolean(row.size_chart) })), row.key);
            }
        },
    },

    {
        id: '007_more_variations',
        up(db) {
            if (!hasColumn(db, 'conversations', 'misses')) db.exec('ALTER TABLE conversations ADD COLUMN misses INTEGER NOT NULL DEFAULT 0');
            syncSeeds(db, '007_more_variations');
        },
    },

    {
        id: '008_odd_messages',
        up(db) {
            if (!hasColumn(db, 'conversations', 'notes')) db.exec('ALTER TABLE conversations ADD COLUMN notes TEXT');
            syncSeeds(db, '008_odd_messages');
        },
    },

    {
        id: '009_word_lists',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS word_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list TEXT NOT NULL,
    word TEXT NOT NULL,
    value TEXT,
    source TEXT NOT NULL DEFAULT 'bawaan',
    created_at TEXT,
    UNIQUE (list, word)
);`);

            const insert = db.prepare(`INSERT OR IGNORE INTO word_lists (list, word, value, source, created_at) VALUES (?, ?, ?, 'bawaan', ?)`);
            for (const [list, meta] of Object.entries(SEED_WORDS)) {
                for (const entry of meta.words) {
                    const [word, value] = Array.isArray(entry) ? entry : [entry, null];
                    insert.run(list, String(word).toLowerCase().trim(), value == null ? null : String(value).toLowerCase().trim(), stamp());
                }
            }
        },
    },

    {
        id: '010_activity_log',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    source TEXT NOT NULL,
    page TEXT,
    action TEXT NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS activity_log_at ON activity_log (at);`);
        },
    },

    {
        id: '011_lid_map',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS lid_map (
    lid TEXT PRIMARY KEY,
    pn TEXT NOT NULL,
    updated_at TEXT
);`);
        },
    },

    {
        id: '012_offer_cs',
        up(db) {
            if (!hasColumn(db, 'conversations', 'offered_cs')) db.exec('ALTER TABLE conversations ADD COLUMN offered_cs INTEGER NOT NULL DEFAULT 0');
            syncSeeds(db, '012_offer_cs');
        },
    },
    {
        id: '013_away_message',
        up(db) {
            addAwayMessage(db);
        },
    },
    {
        id: '014_name_words',
        up(db) {
            syncSeeds(db, '014_name_words');
        },
    },
    {
        id: '015_away_message_setting',
        up(db) {
            addAwayMessage(db);

            const row = db.prepare(`SELECT value FROM settings WHERE "key" = 'cfg:autoMessages'`).get();
            if (!row) return;

            let text;
            try {
                text = JSON.parse(row.value);
            } catch {
                return;
            }
            if (typeof text !== 'string' || text.includes(SEED_AWAY_MESSAGE)) return;

            db.prepare(`UPDATE settings SET value = ? WHERE "key" = 'cfg:autoMessages'`).run(JSON.stringify(`${text.trim()}\n---\n${SEED_AWAY_MESSAGE}`));
        },
    },
    {
        id: '016_chat_extras',
        up(db) {
            syncSeeds(db, '016_chat_extras');
        },
    },
    {
        id: '017_knowledge',
        up(db) {
            if (!hasColumn(db, 'products', 'info')) db.exec(`ALTER TABLE products ADD COLUMN info TEXT NOT NULL DEFAULT '{}'`);
            db.exec(`
CREATE TABLE IF NOT EXISTS store_info (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS faq (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product TEXT,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
);`);

            if (!db.prepare('SELECT 1 FROM store_info LIMIT 1').get()) {
                const insert = db.prepare('INSERT INTO store_info (title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
                let position = 0;

                const old = db.prepare(`SELECT value FROM settings WHERE "key" = 'cfg:storeKnowledge'`).get();
                let text = '';
                try {
                    text = old ? String(JSON.parse(old.value) ?? '').trim() : '';
                } catch {
                }
                if (text) insert.run('Catatan umum', text, position++, stamp(), stamp());

                for (const title of SEED_STORE_TOPICS) insert.run(title, '', position++, stamp(), stamp());
            }

            syncSeeds(db, '017_knowledge');
        },
    },
    {
        id: '018_order_and_ai_checks',
        up(db) {
            if (!hasColumn(db, 'conversations', 'order_info')) db.exec('ALTER TABLE conversations ADD COLUMN order_info TEXT');
            db.exec(`
CREATE TABLE IF NOT EXISTS ai_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    who TEXT,
    message TEXT,
    reply TEXT,
    problem TEXT NOT NULL,
    outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_scenarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    messages TEXT NOT NULL,
    forbid TEXT NOT NULL DEFAULT '[]',
    expect TEXT NOT NULL DEFAULT '[]',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
);`);

            if (!db.prepare('SELECT 1 FROM ai_scenarios LIMIT 1').get()) {
                const insert = db.prepare('INSERT INTO ai_scenarios (name, messages, forbid, expect, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
                SEED_AI_SCENARIOS.forEach((s, i) => insert.run(s.name, JSON.stringify(s.messages), JSON.stringify(s.forbid), JSON.stringify(s.expect), i, stamp(), stamp()));
            }

            syncSeeds(db, '018_order_and_ai_checks');
        },
    },
    {
        id: '019_prema_knowledge',
        up(db) {
            const removed = (value) => Boolean(db.prepare(`SELECT 1 FROM seed_removed WHERE kind = 'product' AND value = ?`).get(value));
            for (const p of PREMA_NEW_PRODUCTS) {
                if (removed(p.key) || db.prepare('SELECT 1 FROM products WHERE "key" = ?').get(p.key)) continue;
                const position = (db.prepare('SELECT MAX(position) AS p FROM products').get()?.p ?? -1) + 1;
                db.prepare(`INSERT INTO products ("key", name, kind, size_chart, position, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
                    .run(p.key, p.name, p.catalog ? 'catalog' : 'design', p.sizeChart ? 1 : 0, position, stamp(), stamp());
            }
            syncSeeds(db, '019_prema_knowledge');

            for (const t of PREMA_TOPICS) {
                const row = db.prepare('SELECT id, content FROM store_info WHERE title = ?').get(t.title);
                if (row && !String(row.content).trim()) db.prepare('UPDATE store_info SET content = ?, updated_at = ? WHERE id = ?').run(t.content, stamp(), row.id);
                if (!row) {
                    const position = (db.prepare('SELECT MAX(position) AS p FROM store_info').get()?.p ?? -1) + 1;
                    db.prepare('INSERT INTO store_info (title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(t.title, t.content, position, stamp(), stamp());
                }
            }

            const empty = (value) => (Array.isArray(value) ? !value.length : !String(value ?? '').trim());
            for (const [key, seed] of Object.entries(PREMA_PRODUCTS)) {
                const row = db.prepare('SELECT info FROM products WHERE "key" = ?').get(key);
                if (!row) continue;
                let info = {};
                try {
                    info = JSON.parse(row.info || '{}') ?? {};
                } catch {
                }
                for (const [field, value] of Object.entries(seed)) if (empty(info[field])) info[field] = value;
                db.prepare('UPDATE products SET info = ?, updated_at = ? WHERE "key" = ?').run(JSON.stringify(info), stamp(), key);
            }

            const named = new Set(db.prepare('SELECT name FROM ai_scenarios').all().map((r) => r.name));
            let scenarioAt = (db.prepare('SELECT MAX(position) AS p FROM ai_scenarios').get()?.p ?? -1) + 1;
            for (const s of PREMA_SCENARIOS) {
                if (named.has(s.name)) continue;
                db.prepare('INSERT INTO ai_scenarios (name, messages, forbid, expect, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
                    .run(s.name, JSON.stringify(s.messages), JSON.stringify(s.forbid), JSON.stringify(s.expect), scenarioAt++, stamp(), stamp());
            }

            const known = new Set(db.prepare('SELECT LOWER(question) AS q FROM faq').all().map((r) => r.q));
            let position = (db.prepare('SELECT MAX(position) AS p FROM faq').get()?.p ?? -1) + 1;
            for (const f of PREMA_FAQ) {
                if (known.has(f.question.toLowerCase())) continue;
                const product = f.product && db.prepare('SELECT 1 FROM products WHERE "key" = ?').get(f.product) ? f.product : null;
                db.prepare('INSERT INTO faq (product, question, answer, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(product, f.question, f.answer, position++, stamp(), stamp());
            }
        },
    },
    {
        id: '020_ai_timeout_60s',
        up(db) {
            db.prepare(`INSERT INTO settings ("key", value, updated_at) VALUES ('ai:timeout_s', '60', ?) ON CONFLICT("key") DO NOTHING`).run(stamp());
        },
    },
    {
        id: '021_reliable_delivery',
        up(db) {
            db.exec(`
                CREATE TABLE outgoing_queue (
                    id TEXT PRIMARY KEY,
                    session_key TEXT NOT NULL,
                    jid TEXT NOT NULL,
                    action TEXT NOT NULL,
                    intent TEXT,
                    staff INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX outgoing_queue_session ON outgoing_queue(session_key, created_at);
                CREATE TABLE wa_retry_messages (
                    session_key TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    jid TEXT NOT NULL,
                    message TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY(session_key, message_id)
                );
            `);
        },
    },
    {
        id: '022_ai_only_and_promotions',
        up(db) {
            db.exec(`CREATE TABLE promotions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                product TEXT REFERENCES products("key") ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 1,
                starts_on TEXT,
                ends_on TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);
            let position = (db.prepare('SELECT MAX(position) AS n FROM faq').get()?.n ?? -1) + 1;
            for (const p of db.prepare('SELECT * FROM patterns WHERE enabled = 1 ORDER BY id').all()) {
                if (!JSON.parse(p.keywords || '[]').length) continue;
                const bubbles = JSON.parse(p.bubbles || '[]');
                const content = bubbles.filter((b) => b.type === 'text').map((b) => String(b.text).split(/\n---\n/)[0]).join('\n').trim();
                if (!content) continue;
                if (p.starts_on || p.ends_on || /promo/i.test(p.name)) {
                    db.prepare(`INSERT INTO promotions (title, content, enabled, starts_on, ends_on, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)`).run(p.name, content, p.starts_on, p.ends_on, stamp(), stamp());
                } else if (!db.prepare('SELECT 1 FROM faq WHERE question = ? AND answer = ?').get(p.name, content)) {
                    const question = db.prepare('SELECT 1 FROM faq WHERE question = ?').get(p.name) ? `${p.name} (referensi sebelumnya)` : p.name;
                    db.prepare('INSERT INTO faq (question, answer, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(question, content, position++, stamp(), stamp());
                }
            }
            const editedPromo = db.prepare(`SELECT value FROM settings WHERE "key" = 'reply:jerseyPromo'`).get();
            let promo = editedPromo?.value;
            if (!editedPromo) {
                const oldPromo = db.prepare(`SELECT value FROM settings WHERE "key" = 'cfg:jerseyPromo'`).get();
                try { promo = oldPromo ? JSON.parse(oldPromo.value) : process.env.JERSEY_PROMO_TEXT; } catch {                            }
            }
            if (typeof promo === 'string' && promo.trim() && db.prepare('SELECT 1 FROM products WHERE "key" = ?').get('jersey')) {
                db.prepare(`INSERT INTO promotions (title, content, product, enabled, created_at, updated_at) VALUES ('Promo Jersey', ?, 'jersey', 1, ?, ?)`).run(promo.trim(), stamp(), stamp());
            }
            const oldPolicy = PREMA_TOPICS.find((t) => t.title === 'Promo');
            db.prepare('UPDATE store_info SET content = ?, updated_at = ? WHERE title = ? AND content = ?').run('Promo resmi diatur melalui halaman Promo. Hanya sampaikan promo yang aktif dan sesuai produk. Jangan menawarkan promo lain atau memberi pengecualian sendiri; negosiasi dan penawaran final tetap ditangani CS.', stamp(), 'Promo', oldPolicy.content);
            db.prepare(`INSERT OR REPLACE INTO settings ("key", value, updated_at) VALUES ('cfg:botMode', '"ai"', ?)`).run(stamp());
        },
    },
    {
        id: '023_durable_inbox',
        up(db) {
            db.exec(`CREATE TABLE incoming_queue (
                session_key TEXT NOT NULL,
                message_id TEXT NOT NULL,
                jid TEXT NOT NULL,
                payload TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at TEXT NOT NULL,
                last_error TEXT,
                created_at TEXT NOT NULL,
                PRIMARY KEY(session_key, message_id)
            );
            CREATE INDEX incoming_queue_due ON incoming_queue(session_key, next_attempt_at);`);
        },
    },
    {
        id: '024_seen_messages',
        up(db) {
            db.exec(`CREATE TABLE seen_messages (
                session_key TEXT NOT NULL,
                message_id TEXT NOT NULL,
                seen_at TEXT NOT NULL,
                PRIMARY KEY(session_key, message_id)
            );
            CREATE INDEX seen_messages_at ON seen_messages(seen_at);`);
        },
    },
    {
        id: '025_unanswered_questions',
        up(db) {
            db.exec(`CREATE TABLE unanswered (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                fingerprint TEXT NOT NULL UNIQUE,
                question TEXT NOT NULL,
                missing TEXT NOT NULL DEFAULT '',
                product TEXT,
                times INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'open',
                first_at TEXT NOT NULL,
                last_at TEXT NOT NULL
            );
            CREATE INDEX unanswered_open ON unanswered(status, times, last_at);`);
        },
    },
    {
        id: '026_error_log',
        up(db) {
            db.exec(`CREATE TABLE error_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL,
                last_at TEXT NOT NULL,
                level TEXT NOT NULL,
                source TEXT NOT NULL,
                message TEXT NOT NULL,
                meaning TEXT NOT NULL DEFAULT '',
                todo TEXT NOT NULL DEFAULT '',
                guide_level TEXT NOT NULL DEFAULT 'cek',
                known INTEGER NOT NULL DEFAULT 0,
                code TEXT NOT NULL DEFAULT '?',
                count INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX error_log_last ON error_log(last_at);`);
        },
    },
    {
        id: '027_single_cloud_key_and_usage',
        up(db) {
            const read = (key) => db.prepare('SELECT value FROM settings WHERE "key" = ?').get(key)?.value ?? '';
            const keys = [1, 2, 3, 4].map((slot) => read(`ai:ollama_key${slot === 1 ? '' : `_${slot}`}`));
            let working = 0;
            try {
                const state = JSON.parse(read('ai:key_state') || 'null');
                const candidate = Number(state?.current ?? state?.working ?? (Number.isInteger(state?.pinned) ? state.pinned + 1 : 0));
                if (candidate >= 1 && candidate <= 4 && keys[candidate - 1]) working = candidate - 1;
            } catch {}
            if (working === 0) working = keys.findIndex(Boolean);
            const key = working >= 0 ? keys[working] : '';
            const write = db.prepare('INSERT INTO settings ("key", value, updated_at) VALUES (?, ?, ?) ON CONFLICT("key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
            if (key) write.run('ai:ollama_key', key, stamp());
            else db.prepare('DELETE FROM settings WHERE "key" = ?').run('ai:ollama_key');
            for (const name of ['ai:ollama_key_2', 'ai:ollama_key_3', 'ai:ollama_key_4', 'ai:key_state', 'ai:key_cooldown_min']) db.prepare('DELETE FROM settings WHERE "key" = ?').run(name);
            let local = false;
            try {
                const host = new URL(read('ai:ollama_host')).hostname.toLowerCase().replace(/^\[|\]$/g, '');
                local = host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
            } catch {}
            if (local) db.prepare('DELETE FROM settings WHERE "key" = ?').run('ai:ollama_host');
            if (read('ai:ollama_model') === 'llama3.2:3b') db.prepare('DELETE FROM settings WHERE "key" = ?').run('ai:ollama_model');
            const timeout = Number(read('ai:timeout_s')) * 1000;
            if (local && (timeout === 180000 || timeout > 120000)) db.prepare('DELETE FROM settings WHERE "key" = ?').run('ai:timeout_s');
            db.exec(`CREATE TABLE IF NOT EXISTS ai_usage_daily (date TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0)`);
        },
    },
    {
        id: '028_drop_panji_flag_keyword',
        up(db) {
            db.prepare(`DELETE FROM custom_keywords WHERE phrase = 'panji' AND intent = 'product' AND product = 'bendera-printing' AND source = 'bawaan'`).run();
            rememberRemoved(db, 'keyword', 'panji');
        },
    },
    {
        id: '029_not_typos_that_look_like_products',
        up(db) {
            const insert = db.prepare(`INSERT OR IGNORE INTO word_lists (list, word, value, source, created_at) VALUES ('bukan_typo', ?, NULL, 'bawaan', ?)`);
            for (const word of ['paket', 'janji', 'panjang', 'ganti', 'kancing', 'gabungan', 'layar', 'shirt', 'goodie', 'persyaratan', 'balikpapan']) {
                if (db.prepare('SELECT 1 FROM seed_removed WHERE kind = ? AND value = ?').get('word:bukan_typo', word)) continue;
                insert.run(word, stamp());
            }
        },
    },
    {
        id: '030_role_and_product_words_are_not_names',
        up(db) {
            const insert = db.prepare(`INSERT OR IGNORE INTO word_lists (list, word, value, source, created_at) VALUES ('bukan_nama', ?, NULL, 'bawaan', ?)`);
            for (const word of ['ketua', 'wakil', 'sekretaris', 'bendahara', 'anggota', 'panitia', 'pengurus', 'osis', 'mpk', 'pramuka', 'guru', 'dosen', 'siswa', 'siswi', 'murid', 'pelajar', 'mahasiswa', 'mahasiswi', 'alumni', 'wali', 'ortu', 'orang', 'pemilik', 'pengusaha', 'penjual', 'pembeli', 'pelanggan', 'customer', 'konsumen', 'klien', 'member', 'agen', 'distributor', 'reseller', 'dropshipper', 'supplier', 'vendor', 'owner', 'marketing', 'sales', 'staf', 'staff', 'karyawan', 'pegawai', 'petugas', 'perwakilan', 'utusan', 'koordinator', 'komunitas', 'organisasi', 'instansi', 'perusahaan', 'kantor', 'sekolah', 'kampus', 'kelas', 'jurusan', 'angkatan', 'tim', 'team', 'kaos', 'jersey', 'jaket', 'hoodie', 'kemeja', 'pdl', 'pdh', 'rompi', 'topi', 'seragam', 'bendera', 'banner', 'spanduk', 'polo', 'almamater', 'lanyard', 'gantungan', 'tote', 'tas', 'baju', 'celana', 'batik', 'sablon', 'bordir', 'printing', 'produk', 'barang', 'lama', 'baru', 'kemarin', 'sangat', 'sekali', 'banget', 'agak', 'cukup', 'kurang', 'lebih', 'paling', 'sering', 'jarang', 'pernah', 'akan', 'konsultasi', 'tertarik', 'bingung', 'paham', 'menanyakan', 'bertanya', 'konfirmasi', 'berminat', 'minat', 'membutuhkan', 'memesan', 'mencari', 'melihat']) {
                if (db.prepare('SELECT 1 FROM seed_removed WHERE kind = ? AND value = ?').get('word:bukan_nama', word)) continue;
                insert.run(word, stamp());
            }
        },
    },
    {
        id: '031_conversation_introduced_at',
        up(db) {
            if (!hasColumn(db, 'conversations', 'introduced_at')) db.exec('ALTER TABLE conversations ADD COLUMN introduced_at TEXT');
            db.exec(`UPDATE conversations SET introduced_at = COALESCE(last_message_at, created_at, datetime('now')) WHERE step <> 'new' AND introduced_at IS NULL`);
        },
    },
    {
        id: '032_names_are_not_questions',
        up(db) {
            const insert = db.prepare(`INSERT OR IGNORE INTO word_lists (list, word, value, source, created_at) VALUES ('bukan_nama', ?, NULL, 'bawaan', ?)`);
            for (const word of ['berapa', 'berapaan', 'apa', 'apaan', 'bagaimana', 'gimana', 'kapan', 'dimana', 'siapa', 'kenapa', 'mengapa', 'bisa', 'boleh', 'rekomendasikan', 'rekomendasi', 'tolong', 'minta', 'mau', 'ingin', 'tanya', 'tanyakan', 'pesan', 'order', 'custom', 'desain', 'design', 'katalog', 'harga', 'ongkir', 'promo', 'diskon', 'stok', 'ready', 'halo', 'hai', 'hallo', 'selamat', 'pagi', 'siang', 'sore', 'malam', 'salam', 'oke', 'ok', 'siap', 'baik', 'iya', 'ya', 'tidak', 'gak', 'nggak', 'makasih', 'terima', 'kasih', 'kak', 'kakak', 'min', 'admin', 'cs', 'mas', 'mbak', 'pak', 'bu', 'ibu', 'bapak', 'gan', 'woy', 'kaos', 'jersey', 'kemeja', 'jaket', 'rompi', 'seragam', 'topi', 'lanyard', 'hoodie', 'polo', 'almamater', 'pdh', 'pdl']) {
                if (db.prepare('SELECT 1 FROM seed_removed WHERE kind = ? AND value = ?').get('word:bukan_nama', word)) continue;
                insert.run(word, stamp());
            }

            db.prepare(`UPDATE conversations SET name = NULL WHERE TRIM(COALESCE(name, '')) <> '' AND instr(TRIM(name), ' ') = 0 AND LOWER(TRIM(name)) IN (SELECT word FROM word_lists WHERE list = 'bukan_nama')`).run();
        },
    },
    {
        id: '033_cs_reply_lock_minutes',
        up(db) {
            db.prepare(`UPDATE conversations
                SET step = CASE WHEN COALESCE(NULLIF(name, ''), NULLIF(product, ''), NULLIF(order_info, ''), NULLIF(notes, '')) IS NULL THEN 'new' ELSE 'chat' END,
                    handed_over_at = NULL, handover_reason = NULL, misses = 0
                WHERE step = 'handed_over' AND handover_reason = 'CS membalas'
                  AND (handed_over_at IS NULL OR handed_over_at <= datetime('now', '-60 minutes'))`).run();
        },
    },
    {
        id: '034_customer_confirmation',
        up(db) {
            for (const [column, type] of [
                ['confirm_cs_since', 'TEXT'],
                ['confirm_cs_reason', 'TEXT'],
                ['confirm_cs_asks', 'INTEGER DEFAULT 0'],
                ['confirm_cs_asked_at', 'TEXT'],
                ['cs_needed', 'TEXT'],
                ['clarify_count', 'INTEGER DEFAULT 0'],
                ['clarify_topic', 'TEXT'],
                ['retype_at', 'TEXT'],
            ]) {
                if (!hasColumn(db, 'conversations', column)) db.exec(`ALTER TABLE conversations ADD COLUMN ${column} ${type}`);
            }
        },
    },
    {
        id: '035_release_holds_that_were_never_cs',
        up(db) {
            const back = `step = CASE WHEN COALESCE(NULLIF(name, ''), NULLIF(product, ''), NULLIF(order_info, ''), NULLIF(notes, '')) IS NULL THEN 'new' ELSE 'chat' END, handed_over_at = NULL, handover_reason = NULL, misses = 0`;

            db.prepare(`UPDATE conversations SET ${back} WHERE step = 'handed_over' AND handover_reason = 'pesan perangkat toko belum terbaca'`).run();
            db.prepare(`UPDATE conversations SET ${back}
                WHERE step = 'handed_over' AND handover_reason = 'CS membalas'
                  AND NOT EXISTS (
                      SELECT 1 FROM message_log m
                      WHERE m.session_key = conversations.session_key AND m.jid = conversations.jid AND m.direction = 'cs'
                        AND COALESCE(m.text, '') NOT LIKE '%Narahubung Prema Konveksi%'
                        AND COALESCE(m.text, '') NOT LIKE '%customer service online kembali%'
                  )`).run();
        },
    },
    {
        id: '036_confirm_topic_of_the_question',
        up(db) {
            if (!hasColumn(db, 'conversations', 'confirm_cs_topic')) db.exec('ALTER TABLE conversations ADD COLUMN confirm_cs_topic TEXT');
        },
    },
];

export function addAwayMessage(db) {
    const row = db.prepare(`SELECT value FROM settings WHERE "key" = ?`).get(AUTO_MESSAGES_KEY);
    if (!row) return;

    let list;
    try {
        list = JSON.parse(row.value);
    } catch {
        return;
    }
    if (!Array.isArray(list) || list.includes(SEED_AWAY_MESSAGE)) return;

    db.prepare(`UPDATE settings SET value = ? WHERE "key" = ?`).run(JSON.stringify([...list, SEED_AWAY_MESSAGE].slice(0, 10)), AUTO_MESSAGES_KEY);
}

export function loadDictionary(db) {
    const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'word_lists'`).get();
    if (!exists) return false;

    const pairs = (list) => db.prepare('SELECT word, value FROM word_lists WHERE list = ?').all(list);
    setDictionary({ shorthand: pairs('singkatan'), regional: pairs('bahasa_daerah'), phrase: pairs('frasa') });

    return true;
}

export function syncTextRules(db) {
    const version = textRulesVersion();
    const saved = db.prepare(`SELECT value FROM settings WHERE "key" = 'text:rules'`).get()?.value;
    if (saved === version) return false;

    db.transaction(() => {
        renormaliseKeywords(db);
        db.prepare(`INSERT OR REPLACE INTO settings ("key", value, updated_at) VALUES ('text:rules', ?, ?)`).run(version, stamp());
    })();

    return true;
}

function renormaliseKeywords(db) {
    for (const row of db.prepare('SELECT id, phrase FROM custom_keywords').all()) {
        const clean = cleanPhrase(row.phrase);
        if (clean === row.phrase) continue;

        const taken = db.prepare('SELECT 1 FROM custom_keywords WHERE phrase = ? AND id <> ?').get(clean, row.id);
        if (taken || !clean) db.prepare('DELETE FROM custom_keywords WHERE id = ?').run(row.id);
        else db.prepare('UPDATE custom_keywords SET phrase = ? WHERE id = ?').run(clean, row.id);
    }

    for (const row of db.prepare('SELECT id, keywords FROM patterns').all()) {
        const before = JSON.parse(row.keywords || '[]');
        const after = [...new Set(before.map(cleanPhrase).filter(Boolean))];
        if (JSON.stringify(after) !== JSON.stringify(before)) db.prepare('UPDATE patterns SET keywords = ? WHERE id = ?').run(JSON.stringify(after), row.id);
    }
}

export function syncSeeds(db, migration) {
    for (const add of SEED_ADDITIONS.filter((a) => a.migration === migration)) applySeed(db, add);
}

function applySeed(db, add) {
    for (const [list, entries] of Object.entries(add.words ?? {})) {
        for (const entry of entries) {
            const [word, value] = Array.isArray(entry) ? entry : [entry, null];
            const key = String(word).toLowerCase().trim();
            if (db.prepare('SELECT 1 FROM seed_removed WHERE kind = ? AND value = ?').get(`word:${list}`, key)) continue;
            db.prepare(`INSERT OR IGNORE INTO word_lists (list, word, value, source, created_at) VALUES (?, ?, ?, 'bawaan', ?)`)
                .run(list, key, value == null ? null : String(value).toLowerCase().trim(), stamp());
        }
    }


    const removed = (kind, value) => Boolean(db.prepare('SELECT 1 FROM seed_removed WHERE kind = ? AND value = ?').get(kind, value));
    const insert = db.prepare(`INSERT OR IGNORE INTO custom_keywords (phrase, intent, product, source, created_at) VALUES (?, ?, ?, 'bawaan', ?)`);

    for (const [intent, phrases] of Object.entries(add.keywords ?? {})) {
        for (const phrase of phrases.map(cleanPhrase)) {
            if (!removed('keyword', phrase)) insert.run(phrase, intent, null, stamp());
        }
    }

    for (const [key, phrases] of Object.entries(add.remove?.products ?? {})) {
        for (const phrase of phrases.map(cleanPhrase)) {
            db.prepare(`DELETE FROM custom_keywords WHERE intent = 'product' AND product = ? AND phrase = ? AND source = 'bawaan'`).run(key, phrase);
        }
    }

    for (const [key, phrases] of Object.entries(add.products ?? {})) {
        if (!db.prepare('SELECT 1 FROM products WHERE "key" = ?').get(key)) continue;

        for (const phrase of phrases.map(cleanPhrase)) {
            if (!removed('keyword', phrase)) insert.run(phrase, 'product', key, stamp());
        }
    }

    for (const [builtin, phrases] of Object.entries(add.patterns ?? {})) {
        const row = db.prepare('SELECT id, keywords FROM patterns WHERE builtin = ?').get(builtin);
        if (!row) continue;

        const current = JSON.parse(row.keywords || '[]');
        const fresh = phrases.map(cleanPhrase).filter((p) => !current.includes(p) && !removed(`pattern:${builtin}`, p));
        if (fresh.length) {
            db.prepare('UPDATE patterns SET keywords = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...current, ...fresh]), stamp(), row.id);
        }
    }

    for (const [builtin, phrases] of Object.entries(add.remove?.patterns ?? {})) {
        const row = db.prepare('SELECT id, keywords FROM patterns WHERE builtin = ?').get(builtin);
        if (!row) continue;

        const drop = phrases.map(cleanPhrase);
        const current = JSON.parse(row.keywords || '[]');
        const kept = current.filter((k) => !drop.includes(k));
        if (kept.length !== current.length) db.prepare('UPDATE patterns SET keywords = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(kept), stamp(), row.id);
    }
}

export function rememberRemoved(db, kind, value) {
    db.prepare(`INSERT OR IGNORE INTO seed_removed (kind, value, removed_at) VALUES (?, ?, ?)`).run(kind, value, stamp());
}

export function runMigrations(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);

    const done = new Set(db.prepare('SELECT id FROM migrations').all().map((r) => r.id));
    const applied = [];

    for (const migration of MIGRATIONS) {
        if (done.has(migration.id)) continue;

        db.transaction(() => {
            migration.up(db);
            db.prepare('INSERT INTO migrations (id, applied_at) VALUES (?, ?)').run(migration.id, stamp());
        })();

        applied.push(migration.id);
    }

    loadDictionary(db);
    syncTextRules(db);

    return applied;
}

export const migrationIds = () => MIGRATIONS.map((m) => m.id);

# ChatBot Prema

## Working rules

- Customer content uses Indonesian; identifiers use English.
- Keep all project code free of comments. Document decisions here or in README.md.
- Use descriptive names and focused functions. Avoid duplicated state and unnecessary abstractions.
- Never inspect workspace data/, logs/, .env, or production databases to diagnose a client's PC. Use evidence supplied from that PC.
- Set DB_PATH=:memory: or a temporary path before importing application modules in tests. Simulate WhatsApp and AI. Never connect real accounts in automated tests.
- Run npm.cmd test after changes. Add regression tests for behavior fixes; do not delete coverage to make tests pass.
- Never modify node_modules. Apply narrow compatibility wrappers in application code.
- Add numbered migrations for existing databases and new seeds. Preserve shop edits and deletions; never change shipped seeds to update clients.

## Product

ChatBot Prema is Mawar, the WhatsApp Business assistant for Prema Konveksi. It is separate from PREMA OS and shares no API or database with it. Do not add integration without an explicit request.

Production uses AI mode only. Settings cannot reactivate naskah. Historical scripted code and tests remain for regression coverage. Do not restore pattern or teaching HTTP routes or menus.

The shop edits Produk, Pengetahuan, Sapaan & pesan, Promo, Atur AI, Media, and Pengaturan through the dashboard. Saved changes apply without restart. Clients should not need to edit files.

- Pesan untuk klien awam: kalimat sederhana tanpa istilah teknis, urutan apa/kenapa/langkah/satu tombol, jawaban mentah Ollama hanya di detail tertutup.

Ollama is the only AI provider. Answers use shop knowledge, product details, and active promotions in the shop timezone. Never invent facts, prices, discounts, totals, delivery promises, or missing knowledge. Prices, negotiations, and final offers go to CS. Owner-approved fixed surcharges/design fees can be quoted exactly under the reply guards. Approved promotion wording is allowed.

A product named only by the typo-tolerant keyword match (classifyWithRules guessed: true) never selects a product or sends a catalog; the AI names the product in its answer. Incident 2026-11-22: "lengan panjang" and "paket" switched orders to bendera and jaket, and the seed keyword "panji" (also a common name) matched exactly; migration 028 removes it, and a scan of seed words found eleven such collisions. The prefix clause of nearly() now applies only to keywords of seven letters or more with at most three extra letters, migration 029 and the bukan_typo seed list the remaining whole-word look-alikes, and a test scans every seed word so a new collision fails the suite. Outgoing text sets linkPreview: null because link-preview-js is not installed. A message WhatsApp refuses with an ack error is logged with its chat and whether the bot sent it, nothing more: no automatic resend until the cause is proven. The ack's from is the device the copy went to, not the customer; the log marks a copy for another store device as such and records whether we had retried that message to that device. Every pairing, dashboard re-scan and release from the phone is written to the activity log (source tautan, src/relink-log.js) and Ringkasan warns after two pairings or one release in seven days: each re-link makes the bot a new device and resets the recovery state, so the client was told to copy the error text instead of re-linking (2026-11-28).

Code maintains order answers, follow-up questions, completion, and media. Pending size lists wait for detailWaitDays. Send uploaded size charts and measurement guidance before asking for sizes. Ask which product when unknown.

Default activity: Monday–Saturday 17:30–07:30 and all Sunday, Asia/Jakarta. Editable windows can cross midnight or run during the day. Bot and CS names are configuration.

## Multi-device decisions

The intended deployment is one bot, the owner, and two admins on one account. Their linked devices are legitimate. Never tell the client to unlink all devices except the bot.

- Device 0 means main phone.
- The socket's own device number means the sender claims the bot's identity; this alone does not prove another bot exists.
- Other nonzero device numbers mean other linked devices, including admins.
- Missing or invalid sender addresses mean unknown, never assumed to be the phone.

fromMe identifies the account, not a physical device. remoteJid identifies the conversation, not necessarily the sender. Preserve device numbers when translating LID addresses to phone addresses.

Readable IDs survive restart through seen_messages. Ignore failed re-deliveries of already readable messages. MessageCounterError alone proves neither duplication nor broken pairing. Track unproven messages; do not renew sessions based only on a used counter.

Admin session recovery targets the exact sender address with a persisted ten-minute cooldown per device. Admin and unknown-sender failures must not reconnect the entire account, including through the stuck-repair watchdog. Allow a newly renewed phone session time to work before reconnecting.

Bound each recovery network operation to twenty seconds so an unresponsive admin does not block every other recovery. Persist confirmed phone recovery timestamps so restart cannot turn older pending messages into a fresh phone alarm.

Only completed phone renewals count toward relink escalation. Do not trust legacy success counts. Unknown senders and admins cannot trigger phone relink. Readable admin messages cannot declare the main phone repaired. Scan ulang is a last resort after at least two completed phone renewals and thirty minutes of failed phone recovery, not proof of corrupt pairing.

An unreadable fromMe message may be an admin reply. Hold the affected customer's outgoing replies for three minutes. If still unreadable, cancel that customer's pending work and hand the chat to CS with reason pesan perangkat toko belum terbaca. Other chats continue. Persist the decision across restart. Owner decision 2026-12-05 (option B): that hold, and only that hold, ends by itself thirty minutes after the hand-over (config.bot.unreadableReturnMinutes, UNREADABLE_RETURN_MINUTES) when no readable CS reply has turned it into an ordinary takeover. The chat keeps what the customer already said, messages that arrived during the hold are not answered afterwards, and the bot answers the next one. loadConversation applies the return when read, releaseUnreadableHandovers persists it, and Bot.returnHeldChats runs it on the delivery cycle and writes healed(). CS replies, console takeovers and AI hand-overs never return by timer.

Recheck cancellation and unreadable own-message holds after typing, immediately before socket.sendMessage. Takeover and reset invalidate old queued replies and late AI results. An already submitted network send cannot be recalled.

Never restore consumed Signal keys, erase pairing for network failures, or trust changed identities automatically. Preserve raw errors during repair. Warnings must describe evidence without asserting bot duplication, database restoration, or corrupt pairing without proof.

Catalog timeouts are independent of decryption. Preserve the last catalog and uploaded files, retry with limits, and never claim a timeout proves an empty catalog or a non-Business account.

## Evidence from the client PC (2026-12-05)

Two client logs (30 Nov to 5 Dec) showed 801 decrypt failures and every one was fromMe: the shop phone (device 0) and linked devices 78, 80 and 86. No customer message ever failed to decrypt. The error is SessionError "No matching sessions found" with a stored session for both the LID and the number, so the bot and the sender disagree about session state; it started on the first day, before any re-link. The hold and hand-over above turned that into "Menunggu CS - pesan perangkat toko belum terbaca" for customer chats, the client read it as the bot not answering and unlinked the bot one device at a time (four device_removed in three days, always by the client). Re-linking resets the sessions for a while and the failures return. The log also showed a night with no customer message at all while customers had written, so the bot now records what reaches it.

- markHandover in src/bot/store.js is the one place a hand-over is recorded: a log line, an activity entry (source bot, "Diserahkan ke CS: +nomor" with the reason, or "CS mengambil alih" for CS reasons), written once per reason per chat. Ringkasan shows the reasons of the last 24 hours (handoverReasons counts distinct chats). src/bot/handover-reasons.js holds the plain wording the dashboard shows (handover_text, handover_short); new reasons need a line there.
- Being unlinked from the phone logs WhatsApp's own reason (status code, stream-error child such as device_removed, message) in the warning and in the tautan activity detail before the credentials are cleared (disconnectDetail in src/relink-log.js). The guide for "sesi dilepas dari HP" tells the client not to re-scan again because of "Menunggu CS" and to unlink admin devices one at a time.
- Each decrypt failure carries sessionInfo (src/lid.js sessionSummary): sessions stored, open ones, age of the newest and last use, never key material. The bot logs every forced session renewal with another linked device, so renewals can be lined up with failures; the healing state keeps the summary as error.sessions.
- Session counts what reaches it (events, notify, append, customers, ownDevices, waiting stubs) and logs one line per hour ("ringkasan pesan satu jam"); the time of the last customer message is kept as setting incoming:last_at and shown on Ringkasan so a client can compare it with the phone.
- Goal: a client's whole logs folder must be enough to diagnose a problem. Boot writes "lingkungan bot" (installed version, Node, OS, minutes since the computer started, time zone, UTC time, folder, database path, how the last run ended) and, after an unclean stop, "bot berhenti tanpa ditutup rapi" with the minutes the bot was down and whether the whole computer restarted in that time (src/boot-log.js). Every customer message ends in one line: "pesan dicatat tetapi tidak dibalas: di luar jam aktif bot", "pesan dari nomor penerima rekap", "pesan tidak dibalas bot: chat sedang dipegang CS" (with reason and since when, and the stage), "pesan sudah pernah diterima", or "hasil pemrosesan pesan" (replies queued, replies suppressed as repeats, hand-over reason) followed by "balasan terkirim" per delivered reply. New code that makes the bot stay silent must log why.
- The hourly line "ringkasan pesan satu jam" carries the intake counters plus connection state, minutes connected, drops in the hour, whether the bot is active, history counts of the last hour by direction, outgoing and incoming queue sizes, the recovery report (new decrypt failures by sender kind and device, pending, oldest, released, own-session state) and the time of the last customer message. "tersambung" says how many seconds the bot was offline before it. A recoverable decrypt failure is logged with the original error and stack the first time each kind (error name, message, sender device, type) appears in an hour, as the rule to preserve raw errors during repair requires; identical repeats in that hour are one compact entry (name, message, sender, type, session flags and summary) without the library stack, which is what lets a few days of logs fit. The healing state keeps the full stack of every pending failure.
- The launcher keeps the three previous log files (bot.old.log, bot.old2.log, bot.old3.log) when bot.log passes 20 MB.
- A catalog timeout while the owner number is only guessed from the bot (no catalog link, no configured number) is an info line and a plain note on Media, not a warning, an owner alert or a pop-up. A saved link that fails still warns, and other errors keep their raw text.

## Reliability

The client turns the PC off by cutting the electricity, and the bot starts itself at Windows start-up as a hidden SYSTEM task (src/index.js systemActions, scripts/launcher.ps1 Invoke-Service restarts node ten seconds after it exits). There is no bot window to close: advice such as "close the window, then click Mulai" never restarted anything, and Mulai on a running bot only opens the dashboard, so errors now say "Nyalakan ulang bot" (Pengaturan; POST /system/restart exits with code 0 after a clean close and the service starts it again). "Matikan komputer dengan aman" (POST /system/shutdown-pc, Windows only, shutdown.exe /s /t 20) closes the bot cleanly first and restarts the bot if Windows refuses. Both routes need { confirm: true }; tests replace systemActions and never touch the real system. The bot writes a heartbeat every minute (settings run:state and run:alive_at, src/run-state.js); a boot that follows a run nobody closed, without the planned-stop flag data/berhenti-baik.flag that Invoke-Stop writes for Update and stop, is logged as "bot berhenti tanpa ditutup rapi" and Ringkasan warns. SIGINT, SIGTERM, SIGHUP and SIGBREAK close cleanly. Whether Windows delivers a signal on shutdown to a hidden SYSTEM task is unverified. Logging out, from the dashboard or from the phone, also deletes that session's outgoing_queue and wa_retry_messages rows and recreates the retry and decrypt caches; conversations, customers and shop data stay.

SQLite uses WAL and synchronous FULL. One process per account database. Pairing survives restart; official logout clears it. Stop reconnecting on a connection conflict rather than fighting another connection.

Journal input and its log atomically before debounce/AI. Count attempts before execution. Commit conversation state, outgoing messages, and input completion together. Retry transient failures with backoff; after five attempts or fifteen minutes, mark for CS. Never invent fallback replies after AI failure/refusal.

Allocate and log outgoing IDs before sending. Reuse IDs after reconnect/restart. Cancel customer replies older than fifteen minutes. Store original outgoing protobuf messages for seven days, including media keys, for retry requests.

Save the prepared outgoing protobuf through patchMessageBeforeSending before encryption and network relay. A linked owner/admin device may request it before sendMessage returns. Use an AsyncLocalStorage context per send so parallel customer messages cannot overwrite each other's retry data. Store the original message, not the deviceSentMessage wrapper used for own-device copies. Retry prepared messages using relayMessage with the same ID, media keys, and a refreshed device list; do not regenerate media for an existing ID. Recheck takeover while media is being prepared.

Prepared payloads are immutable per session/message ID; later echoes cannot replace their keys. Retry lookup verifies the original conversation, accepting learned LID/phone aliases. Retention must not prune payloads still in the durable outgoing queue. sendText must use the same logged, durable sender as other outgoing messages.

Baileys 6.7.24's direct retry relay treats own LID participants as non-self when compared with the own phone ID. The application intercepts only retry receipts from its authenticated own LID to direct chats. Route the participant through the authenticated own phone alias, preserving device number, so Baileys generates deviceSentMessage and the recipient attribute correctly. Renew the actual encryption session: own LID for LID conversations, own phone alias for phone conversations. Acknowledge the original unmodified LID receipt. Serialize retries per physical device, coalesce simultaneous duplicates, cap attempts at five, and bound network operations. Customer receipts, PN receipts, groups, and normal acknowledgements keep their original handling. Never infer an alias from an unrelated sender.

Supply a per-connection device cache with the original five-minute TTL and invalidate affected users on devices notifications. Invalidate both authenticated own aliases when the shop's device list changes. Stopped sockets cannot change own identity mappings. Late catch-up messages from active hours must reach CS without aborting the rest of the batch.

Use separate deadlines for AI, WhatsApp sends, handshake, and recovery. Late work cannot overwrite reset or newer recovery. Keep recap content and per-recipient IDs until all recipients have been served.

Daily backup/cleanup retries missed work at startup. Defaults: fourteen backup copies and ninety days of history. Updates preserve data/, media/, logs/, and .env.

## AI keys

Decision 2026-11-20: production uses Ollama Cloud only, with one API key saved as aiKey1 and OLLAMA_API_KEY as its initial value. The default address is https://ollama.com and the default model is gemma4:31b. There is no local AI, key rotation, manual key testing, or cooldown setting. A manually requested Cek saldo sends one GET to /api/balance with the single key; it sends no chat request, never runs automatically, and is not counted as AI usage.

- The latest Ollama response determines the key state: empty, siap, habis, ditolak, or sibuk. Save and show its HTTP status and original message clipped to 200 characters; never store or show the key in this answer. Only its last four characters reach the dashboard, and no key is logged.
- Incident 2026-11-12: Ollama 402 was handed directly to CS instead of being retried. Treat 402 and 429 as temporary retryable failures, following the existing limit of five attempts or fifteen minutes before CS; 401/403 are not retryable. Warn once per habis/ditolak episode and show the reason in red on Siap mulai.
- Incident 2026-11-15: a response containing only “limit” was incorrectly classified as exhausted quota. A 429 is habis only when Ollama explicitly mentions credits or quota; a plain rate limit is sibuk.
- healAi may make one small proof request no more often than every five minutes, only when AI-failed chats are waiting or the latest AI call failed. Return those chats only after Ollama successfully answers.
- Automated tests set DB_PATH before application imports and use fake fetch implementations. They never call Ollama or WhatsApp.

## Local AI

Local AI, its startup marker, and its installation were removed. The shop PC has a fourth-generation Core i3, 4 GB RAM, and no GPU; local inference is not viable. Saved Ollama addresses must use HTTPS and cannot point to the local computer or private network.
## Token saving, owner alerts, unanswered questions, restore

- Token saving (Atur AI, "Hemat token", default on, setting ai:trim_knowledge): the prompt sends full text only for the Info toko topics and Tanya-jawab related to the current message (word overlap with the message, the last two customer messages and the product, src/bot/relevance.js). Short topics (240 characters or less) and topics pinned by title ("Jam kerja", which the WAKTU SEKARANG block points to) always stay; the rest become one line saying the content exists but is not shown. Product details are already trimmed by focus. A missed word match can turn into a false "tanya CS"; the optional extra call below is the remedy, and the unanswered-question list shows what was missed.
- One customer message is one AI call (Atur AI, "Boleh satu panggilan AI tambahan", default off, setting ai:rewrite, config.ollama.rewrite). The shop asked for a short prompt and no N+1 calls, because each extra request adds cost and latency. With the switch off a reply held by the guard (money, forbidden word, number or link outside the data) or a broken JSON answer is NOT asked again: the chat is handed to CS with the reason "balasan AI ditahan penjaga: ..." (never "AI tidak dapat menjawab", so the automatic return of AI-failure chats does not release it) and the record appears in Balasan AI yang ditahan. With the switch on, one rewrite is allowed, and when trimmed data may be the cause a call with the full data follows (up to four calls in the worst case). Never add hidden retries, repair calls or probes to the customer path; the only additional AI request is the healAi proof call, which runs only while chats wait on a failed AI.
- Prompt size budget (src/bot/chat.js systemPrompt): rules and format at most 1400 tokens (about 3.6 characters per token), measured at about 1230 after shortening from about 2380 (-48%); the shop data adds roughly 1000-1200 with Hemat token. The thinking block is two short fields (pikir.fakta and pikir.belum_tahu, one sentence each) because output tokens are the slowest part on CPU; the unanswered-question list reads these two fields. A test fails if the rules grow past the budget, so new rules must replace old ones.
- Owner alerts (src/alerts.js, Pengaturan > Rekap pagi dan peringatan, setting alertsOn): the recap numbers also receive WhatsApp messages when a known tindak-level error appears (the same guide text the dashboard shows; entries marked push:false in GUIDE, such as the update reminder, are skipped) and after the bot was disconnected for more than ten minutes. A disconnected bot cannot send WhatsApp, so the gap is reported after reconnecting, using the persisted alert:connected_at stamp; it also covers a PC that was off. The same cause is repeated at most every six hours (alert:sent). A failed send leaves the cause pending for the next check. The text states the length of the gap and never guesses a cause.
- Unanswered questions (table unanswered, migration 025, Pengetahuan page): when the AI hands a chat over as tidak_bisa_bantu, or says the fact is not in the data and names what is missing, chatTurn returns unanswered and the bot records it inside the same transaction that queues the replies. Real chats only: self-tests and retryable failures are not recorded. The same question is counted once (fingerprint of the normalised text). "Jawab sebagai tanya-jawab" opens a new tanya-jawab prefilled with the question and closes the item when it is saved; "Abaikan" keeps it dismissed even if asked again; an answered one reopens if customers ask it again, which means the answer does not match.
- Handover brief (src/bot/brief.js): GET /conversations/:session/:jid returns brief (want, have, missing, note) computed in code from order_info and notes, never by the AI. Answers marked menyusul count as missing. The conversation pane shows it above the full detail, and "Jadikan uji" saves the customer messages of the chat as an Uji AI scenario with #angka-uang forbidden.
- Restore (maintenance.js restoreContent, Pengaturan > Pulihkan isi toko): only shop content is restored from a daily backup (products, custom_keywords, store_info, faq, promotions, ai_scenarios and the settings keys cfg:, reply:, link:, catmap: plus the four AI prompt texts). Conversations, message history, WhatsApp pairing and Signal keys, the single AI key and key status, and job/alert bookkeeping are never restored: restoring old Signal keys is forbidden. A safety copy (sebelum-pulih-*.sqlite, last five kept, not offered as a backup) is taken first; the backup is checked with quick_check; the whole replacement is one transaction. Only names matching chatbot-YYYY-MM-DD.sqlite are accepted.
- Catalog reading (Media > Katalog WhatsApp Business): a failed sync warns once per episode (Ringkasan table and pop-up); the quiet retries that follow back off 30 minutes, 2 hours, then 6 hours until one succeeds (session.catalogFailures), and the Media page keeps showing the last error. "Tes koneksi" (POST /catalog/test, testCatalog in src/bot/catalog.js) asks WhatsApp for five products with a 25 second limit and answers in plain words: ok with a sample, kosong, timeout (never claimed to mean an empty catalog), tidak_ada_katalog, belum_tersambung. It runs by itself after a katalog link is saved, using the number in that link, and a successful test syncs the catalog at once.
- Guide matching: a specific guide whose text appears in the error detail now beats a generic one that matched only the message (guides marked generic: true, currently "gagal memproses pesan"). "AI gagal membalas" is deliberately not generic: its detail never takes over. File upload failures and a missing media file have their own guides, so a failing catalog or size chart send is explained in the Ringkasan table.

- Statistik no longer shows intent labels (AI-only mode labels everything "ai"); it shows the share of conversations handed to CS, the most discussed products and the open unanswered questions. On narrow screens the menu bar must keep its own row height: the .app grid uses grid-template-rows:auto minmax(0,1fr) so a tall viewport does not stretch it.

- Ringkasan lists the problems of the last 24 hours as a table Jam, Kode, Masalah, Solusinya (src/error-summary.js, table error_log, migration 026). Rows come from recordError through a sink, so they survive restarts; notes (guide level info) are skipped; the same message within ten minutes is one row with a count; rows older than fourteen days are pruned by the daily job. Kode is the technical code found in the message or detail (HTTP status such as 402, errno such as ECONNRESET, a named error), otherwise the guide number G01..., otherwise ?. Every warning and error is listed with its meaning and solution: quiet log lines (retries) and info-level notes are included, and only quiet ones skip the pop-up; the order is tindak, cek, then notes, and up to sixty causes are shown. Known problems group by their guide meaning, unknown ones by their raw message so a new error is never hidden inside another.

- Self-healing record: every automatic recovery is written to the activity log with source pemulihan (src/heal-log.js) and shown on Ringkasan under "Dipulihkan otomatis": key switches, chats returned after the AI came back, the catalog read again after failures, WhatsApp reconnected after a gap. Already self-healing before this and left alone: delivery flush every 30 seconds, resuming pending incoming messages, reconnect with backoff, decryption recovery, catalog retries, daily jobs retried at startup and the process watchdog. New recoveries should call healed() so the owner can see them.

## Architecture

| Location | Responsibility |
| --- | --- |
| src/index.js, src/console.html | HTTP API, boot, dashboard; escape untrusted content |
| src/session.js, src/manager.js | Socket lifecycle, events, transport, sessions |
| src/auth-state.js | SQLite pairing and atomic key batches |
| src/message-healing.js | Persistent decryption recovery and device diagnostics |
| src/lid.js, src/baileys-fixes.js | Address mapping, fallback, compatibility wrappers |
| src/bot/bot.js, src/bot/chat.js | Per-chat queues, takeover, guarded AI conversation |
| src/inbox.js, src/delivery.js, src/bot/store.js | Durable work, conversations, history |
| src/outgoing-messages.js | Per-send prepared protobuf persistence and stable outgoing retries |
| src/own-device-retry.js | Bounded own-LID retry routing, original acknowledgements, per-device serialization |
| src/bot/catalog.js, src/bot/media.js | Catalog and uploaded assets |
| src/db.js, src/migrations.js | Initialization and in-place migrations |
| src/ai-keys.js, src/ai-balance.js, src/ai-usage.js | Single cloud key status, manual balance checks, and daily call counts |
| src/settings.js, src/ai-settings.js | Editable runtime configuration |
| src/maintenance.js | Backup, retention, recap, restore of shop content |
| src/alerts.js | WhatsApp alerts to the owner numbers |
| src/error-summary.js, src/ai-recovery.js | Persistent problem table for Ringkasan, automatic return of chats handed over by a failing AI |
| src/bot/relevance.js, src/bot/unanswered.js, src/bot/brief.js | Prompt trimming, unanswered question list, handover brief |
| src/errors.js, src/activity.js | Guidance and activity feed |
| scripts/launcher.ps1, scripts/health-watchdog.ps1 | Windows install, update, startup, owned-process supervision |
| test/multidevice.test.js | Multi-device recovery and takeover simulations |

Importing index.js must not connect WhatsApp or install process-wide signal/crash handlers. Listen on HTTP before WhatsApp boot so a busy port stops a second instance.

Keep exactly two client batch files: Mulai ChatBot Prema.bat and Update ChatBot Prema.bat. Mulai checks updates except in git checkouts. Update installs and stops, then asks the user to run Mulai. Never kill unrelated Node processes. Updates must not install or start a local AI service. Watchdog verifies supervisor ancestry and exact entry paths.

## Validation

- npm.cmd test: full suite using isolated storage.
- node --test test/multidevice.test.js: focused simulations.
- node --test test/runtime.test.js: HTTP dashboard and connected socket lifecycle using a simulated transport.
- node --test test/outgoing-sync.test.js: early own-device retries, stable media/PDF keys, parallel sends, and cancellation during media preparation.
- node --test test/own-device-retry.test.js: own-LID receipt routing, request isolation, retry budgets, deadlines, and acknowledgements.
- test/baileys-relay-fixture.js executes the installed Baileys relay with simulated network/key storage under a VM, comparing baseline and corrected PN/LID routing for text, images, and PDFs. It does not modify node_modules or connect WhatsApp.
- Integrity checks cover JavaScript/dashboard syntax, control characters, templates, seeds, and launcher encoding.
- Windows tests exercise launcher/watchdog code against simulated process lists.
- Simulation proves the tested behavior, not decryption on real client devices. Validate four-device operation on the client PC after installing the update.

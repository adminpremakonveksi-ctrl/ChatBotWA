// Mekanisme: perintah di dashboard mematikan dan menyalakan bot lagi secara otomatis.
// Tetapi dashboard kadang tidak terbuka, jadi Restart Windows menjadi jalan cadangan.
BLUEPRINT.scene('bot-berhenti-membalas', {
  title: 'Bot berhenti membalas',
  fig: 3,
  sheet: 'LEMBAR 3 DARI 5',
  size: [640, 320],
  parts: [
    { id: 'bot', kind: 'gear', at: [80, 90], size: [52, 52], label: 'BOT DIAM', n: 1, lead: 'nw', name: 'Bot berhenti membalas', note: 'keadaan yang perlu dinyalakan ulang' },
    { id: 'settings', kind: 'screen', at: [220, 90], label: 'PENGATURAN', n: 2, lead: 'n', name: 'Pengaturan', note: 'menu untuk menyalakan ulang bot' },
    { id: 'restartBot', kind: 'box', at: [400, 90], size: [120, 56], label: 'Nyalakan ulang\nbot', n: 3, lead: 'n', name: 'Nyalakan ulang bot', note: 'tombol utama saat bot tidak membalas' },
    { id: 'wait', kind: 'clock', at: [560, 90], label: 'SEKITAR\nSETENGAH MENIT', labelAt: 'n', n: 4, lead: 'ne', name: 'Waktu tunggu', note: 'bot berhenti sebentar lalu menyala sendiri' },
    { id: 'dashboard', kind: 'screen', at: [220, 235], label: 'HALAMAN\nTERBUKA', n: 5, lead: 'sw', name: 'Dashboard terbuka lagi', note: 'chat dan pengaturan tidak hilang' },
    { id: 'windows', kind: 'box', at: [500, 235], size: [110, 56], label: 'Start\nRestart', n: 6, lead: 'e', name: 'Start lalu Restart', note: 'cadangan jika dashboard tidak bisa dibuka' }
  ],
  lines: [
    { id: 'openSettings', from: 'bot.e', to: 'settings.w', arrow: true },
    { id: 'chooseRestart', from: 'settings.e', to: 'restartBot.w', arrow: true },
    { id: 'pause', from: 'restartBot.e', to: 'wait.w', arrow: true },
    { id: 'return', from: 'wait.s', to: 'dashboard.e', via: [[560, 180], [280, 180]], arrow: true },
    { id: 'backup', from: 'dashboard.e', to: 'windows.w', kind: 'wire', arrow: true }
  ],
  steps: [
    { say: 'Bot (1) berhenti membalas, jadi buka Pengaturan (2).', draw: ['bot', 'openSettings', 'settings'], fail: ['bot'] },
    { say: 'Pilih Nyalakan ulang bot (3), lalu setujui konfirmasi.', draw: ['chooseRestart', 'restartBot'], glow: ['restartBot'] },
    { say: 'Bot berhenti sekitar setengah menit (4), lalu menyala sendiri.', draw: ['pause', 'wait'], spin: ['wait'], then: { set: { bot: { text: 'BOT MENYALA' } }, ok: ['bot'] } },
    { say: 'Halaman (5) terbuka lagi sendiri; chat dan pengaturan tidak hilang.', draw: ['return', 'dashboard'], ok: ['bot', 'dashboard'], note: { at: 'dashboard.s', text: 'CHAT + PENGATURAN TETAP ADA', keep: true } },
    { say: 'Tetapi jika halaman tidak terbuka, pilih Start lalu Restart (6).', draw: ['backup', 'windows'], fail: ['dashboard'], glow: ['windows'] },
    { say: 'Sesudah Restart, bot menyala sendiri tanpa perlu klik apa pun.', run: [{ on: 'backup', back: true, item: 'chip', text: 'RESTART', dur: 0.9 }], spin: ['bot'], ok: ['bot', 'dashboard'], note: { at: 'windows.s', text: 'CADANGAN · BOT MENYALA SENDIRI', keep: true } }
  ]
});

// Mekanisme: permintaan dari dashboard menutup bot dulu, lalu Windows mati.
// Tetapi listrik yang dicabut saat hidup melewati penutupan rapi, jadi data berisiko rusak.
BLUEPRINT.scene('mematikan-aman', {
  title: 'Mematikan komputer dengan aman',
  fig: 2,
  sheet: 'LEMBAR 2 DARI 5',
  size: [640, 320],
  parts: [
    { id: 'settings', kind: 'screen', at: [80, 90], label: 'PENGATURAN', n: 1, lead: 'nw', name: 'Pengaturan', note: 'menu tempat perintah mematikan komputer' },
    { id: 'shutdown', kind: 'box', at: [240, 90], size: [132, 64], label: 'Matikan komputer\ndengan aman', n: 2, lead: 'n', name: 'Matikan komputer dengan aman', note: 'tombol penutupan yang benar' },
    { id: 'confirm', kind: 'gate', at: [420, 90], label: 'KONFIRMASI', n: 3, lead: 'n', name: 'Konfirmasi', note: 'persetujuan sebelum komputer dimatikan' },
    { id: 'bot', kind: 'gear', at: [560, 90], size: [52, 52], label: 'BOT', labelAt: 'n', n: 4, lead: 'ne', name: 'Bot', note: 'ditutup rapi lebih dulu' },
    { id: 'computer', kind: 'screen', at: [240, 235], label: 'WINDOWS MATI', n: 5, lead: 'sw', name: 'Komputer mati', note: 'Windows mati dalam 20 detik' },
    { id: 'plug', kind: 'switch', at: [500, 235], label: 'LISTRIK', n: 6, lead: 'ne', name: 'Listrik', note: 'baru boleh dicabut setelah komputer mati' }
  ],
  lines: [
    { id: 'choose', from: 'settings.e', to: 'shutdown.w', arrow: true },
    { id: 'approve', from: 'shutdown.e', to: 'confirm.w', arrow: true },
    { id: 'close', from: 'confirm.e', to: 'bot.w', arrow: true },
    { id: 'off', from: 'bot.s', to: 'computer.e', via: [[560, 180], [300, 180]], arrow: true },
    { id: 'unplug', from: 'computer.e', to: 'plug.w', arrow: true },
    { id: 'wrong', from: 'plug.e', to: 'bot.s', via: [[600, 235], [600, 160], [560, 160]], kind: 'wire', arrow: true }
  ],
  steps: [
    { say: 'Buka Pengaturan (1), lalu pilih Matikan komputer dengan aman (2).', draw: ['settings', 'choose', 'shutdown'], glow: ['shutdown'] },
    { say: 'Setelah konfirmasi (3), bot (4) ditutup rapi lebih dulu.', draw: ['approve', 'confirm', 'close', 'bot'], spin: ['bot'], then: { ok: ['bot'] } },
    { say: 'Windows (5) mati dalam 20 detik; tunggu sampai komputer benar-benar mati.', draw: ['off', 'computer'], run: [{ on: 'off', item: 'chip', text: '20 DETIK', dur: 1.0 }], ok: ['computer'] },
    { say: 'Baru setelah komputer mati, cabut listrik (6).', draw: ['unplug', 'plug'], run: [{ on: 'unplug', item: 'chip', text: 'AMAN', dur: 0.8 }], ok: ['computer', 'plug'] },
    { say: 'Tetapi mencabut listrik saat hidup dapat merusak data WhatsApp bot.', draw: ['wrong'], fail: ['plug', 'bot'], note: [{ at: [620, 285], text: 'SALAH · JANGAN CABUT SAAT HIDUP', anchor: 'end', keep: true }, { at: 'computer.s', text: 'BENAR · CABUT SETELAH MATI', dx: 44, keep: true }] },
    { say: 'Ringkasan akan memperingatkan: Bot berhenti tanpa ditutup rapi.', fail: ['plug', 'bot'], ok: ['computer'], note: { at: 'settings.s', text: 'Bot berhenti tanpa ditutup rapi', anchor: 'start', dx: -40, dy: 18, keep: true } }
  ]
});

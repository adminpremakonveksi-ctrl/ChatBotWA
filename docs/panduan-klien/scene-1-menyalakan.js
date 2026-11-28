// Mekanisme: satu klik menyiapkan bot; sesudah itu tombol power cukup.
// Tetapi hari pertama belum siap, jadi Mulai meminta izin dan menyiapkan semuanya.
BLUEPRINT.scene('menyalakan-bot', {
  title: 'Menyalakan bot',
  fig: 1,
  sheet: 'LEMBAR 1 DARI 5',
  size: [640, 320],
  parts: [
    { id: 'computer', kind: 'screen', at: [80, 90], label: 'KOMPUTER', n: 1, lead: 'nw', name: 'Komputer', note: 'cukup dinyalakan pada hari-hari berikutnya' },
    { id: 'start', kind: 'box', at: [240, 90], size: [120, 56], label: 'Mulai ChatBot\nPrema', n: 2, lead: 'n', name: 'Mulai ChatBot Prema', note: 'diklik sekali pada hari pertama' },
    { id: 'admin', kind: 'gate', at: [420, 90], label: 'IZIN\nADMINISTRATOR', n: 3, lead: 'n', name: 'Izin Administrator', note: 'permintaan Windows yang perlu disetujui' },
    { id: 'bot', kind: 'gear', at: [560, 90], size: [54, 54], label: 'CHATBOT PREMA', labelAt: 'n', n: 4, lead: 'ne', name: 'ChatBot Prema', note: 'Mawar menyala sendiri bersama komputer' },
    { id: 'dashboard', kind: 'screen', at: [240, 235], size: [120, 76], label: 'DASHBOARD', n: 5, lead: 'sw', name: 'Dashboard', note: 'halaman bot di browser' },
    { id: 'whatsapp', kind: 'tower', at: [500, 235], label: 'WHATSAPP\nTERSAMBUNG', n: 6, lead: 'e', name: 'WhatsApp tersambung', note: 'HP toko: Perangkat tertaut, lalu Tautkan perangkat' }
  ],
  lines: [
    { id: 'first', from: 'computer.e', to: 'start.w', arrow: true },
    { id: 'permit', from: 'start.e', to: 'admin.w', arrow: true },
    { id: 'prepare', from: 'admin.e', to: 'bot.w', arrow: true },
    { id: 'open', from: 'bot.e', to: 'dashboard.e', via: [[620, 90], [620, 180], [300, 180]], arrow: true },
    { id: 'connect', from: 'dashboard.e', to: 'whatsapp.w', arrow: true }
  ],
  steps: [
    { say: 'Hari pertama, klik Mulai ChatBot Prema (2) satu kali.', draw: ['computer', 'first', 'start'], glow: ['start'] },
    { say: 'Setujui izin Administrator (3); yang diperlukan mulai dipasang.', draw: ['permit', 'admin'], glow: ['admin'] },
    { say: 'Bot (4) didaftarkan, dinyalakan, lalu dashboard (5) terbuka.', draw: ['prepare', 'bot', 'open', 'dashboard'], spin: ['bot'], ok: ['bot'] },
    { say: 'Scan QR di dashboard dari HP toko; WhatsApp (6) tersambung.', draw: ['connect', 'whatsapp'], light: ['whatsapp'], ok: ['dashboard'], note: { at: 'dashboard.s', text: 'SIAP MULAI · SEMUA HIJAU', keep: true } },
    { say: 'Hari berikutnya, nyalakan komputer; bot hidup sendiri tanpa login atau klik.', run: [{ on: 'first', item: 'chip', text: 'POWER', dur: 0.8 }], spin: ['bot'], light: ['whatsapp'], ok: ['bot'] },
    { say: 'Saat bot sudah jalan, Mulai hanya membuka dashboard dan memasang versi baru bila ada.', glow: ['start', 'dashboard'], ok: ['bot', 'whatsapp'], note: { at: [500, 155], text: 'MENYALA SENDIRI', anchor: 'middle', keep: true } }
  ]
});

// Mekanisme: Update berhenti sebentar, memberi pesan akhir, lalu Mulai menghidupkan bot lagi.
// Tetapi pesan kuning belum selesai, jadi isinya dibaca dan Update dijalankan lagi.
BLUEPRINT.scene('memperbarui-bot', {
  title: 'Memperbarui bot',
  fig: 4,
  sheet: 'LEMBAR 4 DARI 5',
  size: [640, 320],
  parts: [
    { id: 'update', kind: 'box', at: [90, 90], size: [132, 58], label: 'Update ChatBot\nPrema', n: 1, lead: 'n', name: 'Update ChatBot Prema', note: 'berkas untuk memperbarui bot' },
    { id: 'bot', kind: 'gear', at: [260, 90], size: [52, 52], label: 'BOT', n: 2, lead: 'n', name: 'Bot', note: 'berhenti sebentar selama pembaruan' },
    { id: 'message', kind: 'screen', at: [440, 90], size: [112, 76], label: 'PESAN AKHIR', n: 3, lead: 'n', name: 'Pesan akhir', note: 'hijau berarti beres; kuning perlu dibaca' },
    { id: 'start', kind: 'box', at: [560, 220], size: [132, 58], label: 'Mulai ChatBot\nPrema', n: 4, lead: 's', name: 'Mulai ChatBot Prema', note: 'menyalakan bot lagi setelah Update' },
    { id: 'folder', kind: 'cabinet', at: [160, 220], size: [86, 78], label: 'SATU FOLDER BOT', n: 5, lead: 'sw', name: 'Satu folder bot', note: 'jangan menjalankan salinan kedua' }
  ],
  lines: [
    { id: 'stop', from: 'update.e', to: 'bot.w', arrow: true },
    { id: 'finish', from: 'bot.e', to: 'message.w', arrow: true },
    { id: 'again', from: 'message.s', to: 'update.s', via: [[440, 160], [90, 160]], kind: 'wire', arrow: true },
    { id: 'resume', from: 'message.e', to: 'start.n', via: [[560, 90]], arrow: true },
    { id: 'oneCopy', from: 'folder.n', to: 'update.s', kind: 'wire', arrow: true }
  ],
  steps: [
    { say: 'Klik Update ChatBot Prema (1); bot (2) berhenti sebentar.', draw: ['update', 'stop', 'bot'], glow: ['update'], spin: ['bot'] },
    { say: 'Tunggu sampai selesai dan baca pesan akhirnya (3).', draw: ['finish', 'message'], run: [{ on: 'finish', item: 'chip', text: 'TUNGGU', dur: 1.0 }] },
    { say: 'Pesan kuning: ada sisa yang belum terhapus; ikuti petunjuknya, lalu klik Update lagi.', draw: ['again'], glow: ['message', 'update'], note: { at: [350, 180], text: 'KUNING · BACA, LALU UPDATE LAGI', keep: true } },
    { say: 'Pesan hijau: klik Mulai (4), lalu pastikan kunci dan saldo di Atur AI.', draw: ['resume', 'start'], ok: ['message'], glow: ['start'], note: { at: [620, 305], text: 'KLIK SETELAH UPDATE', anchor: 'end', keep: true } },
    { say: 'Mulai menyalakan bot lagi, dan memasang versi baru lebih dulu bila ada.', run: [{ on: 'resume', back: true, item: 'chip', text: 'MULAI', dur: 0.9 }], spin: ['bot'], ok: ['bot', 'message'] },
    { say: 'Gunakan hanya satu folder bot (5); jangan jalankan salinan kedua.', draw: ['folder', 'oneCopy'], ok: ['bot', 'folder'], note: { at: 'folder.e', text: 'SATU FOLDER SAJA', keep: true } }
  ]
});

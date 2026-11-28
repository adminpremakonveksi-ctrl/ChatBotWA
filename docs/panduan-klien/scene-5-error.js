// Mekanisme: teks error disalin dan dikirim agar developer dapat memeriksanya.
// Tetapi keluar atau menautkan ulang berisiko memicu error baru, jadi itu bukan langkah awal.
BLUEPRINT.scene('kalau-muncul-error', {
  title: 'Kalau muncul error',
  fig: 5,
  sheet: 'LEMBAR 5 DARI 5',
  size: [640, 320],
  parts: [
    { id: 'error', kind: 'screen', at: [90, 90], label: 'PESAN ERROR', n: 1, lead: 'nw', name: 'Pesan error', note: 'teks yang perlu dikirim apa adanya' },
    { id: 'copy', kind: 'box', at: [260, 90], size: [100, 56], label: 'Salin teks', n: 2, lead: 'n', name: 'Salin teks', note: 'tombol untuk menyalin rincian error' },
    { id: 'text', kind: 'letter', at: [410, 90], label: 'TEKS ERROR', n: 3, lead: 'n', name: 'Teks error', note: 'salinan yang dikirim ke developer' },
    { id: 'developer', kind: 'screen', at: [550, 90], label: 'DEVELOPER', n: 4, lead: 'ne', name: 'Developer', note: 'orang yang memeriksa error' },
    { id: 'lastResort', kind: 'gate', at: [320, 230], size: [120, 54], label: 'KELUAR /\nTAUTKAN ULANG', labelAt: 'n', n: 5, lead: 'e', name: 'Pilihan terakhir', note: 'bisa memicu error baru' }
  ],
  lines: [
    { id: 'copyLine', from: 'error.e', to: 'copy.w', arrow: true },
    { id: 'makeText', from: 'copy.e', to: 'text.w', arrow: true },
    { id: 'send', from: 'text.e', to: 'developer.w', arrow: true },
    { id: 'risky', from: 'error.s', to: 'lastResort.w', via: [[90, 230]], kind: 'wire', arrow: true }
  ],
  steps: [
    { say: 'Saat pesan error (1) muncul, jangan mencoba langkah acak.', draw: ['error'], fail: ['error'] },
    { say: 'Tekan Salin teks (2) untuk menyalin rincian error (3).', draw: ['copyLine', 'copy', 'makeText', 'text'], glow: ['copy'] },
    { say: 'Kirim teks itu kepada developer (4) agar dapat diperiksa.', draw: ['send', 'developer'], run: [{ on: 'send', item: 'letter', dur: 1.0 }], ok: ['developer'] },
    { say: 'Jangan keluar lalu masuk lagi atau menautkan ulang nomor sebagai langkah awal.', draw: ['risky', 'lastResort'], fail: ['lastResort'] },
    { say: 'Itu pilihan terakhir dan dapat memicu error baru.', fail: ['lastResort'], ok: ['developer'], note: [{ at: 'developer.s', text: 'BENAR · KIRIM TEKS ERROR', keep: true }, { at: 'lastResort.s', text: 'TERAKHIR · BISA MEMICU ERROR BARU', keep: true }] }
  ]
});

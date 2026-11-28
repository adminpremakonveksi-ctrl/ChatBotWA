# Panduan Klien ChatBot Prema

Panduan utama adalah `Panduan ChatBot Prema.html` di folder utama bot, sejajar dengan berkas Mulai dan Update. Klik dua kali HTML itu, lalu klik tombol putar pada tiap gambar. Berkas itu mandiri: tidak butuh internet dan tidak butuh berkas lain.

- `scene-1-menyalakan.js` sampai `scene-5-error.js`: sumber animasi tiap topik. Kalau teksnya diubah, ubah juga bagian yang sama di `Panduan ChatBot Prema.html` (isi scene tertanam di sana apa adanya), lalu jalankan `check.mjs` dari skill blueprint.
- `1-menyalakan.png` sampai `5-error.png`: gambar akhir tiap scene.
- Berkas MP4 dengan nama yang sama: video untuk dikirim lewat WhatsApp.

PNG dan MP4 hanya ada di komputer pengembang dan tidak ikut ke Git (lihat `.gitignore`), supaya tidak terkirim ke PC klien lewat Update. Buat ulang dengan `export.mjs` dari skill blueprint bila teks scene berubah.

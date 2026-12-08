# Cara membaca bot.log klien

Untuk pengembang. Tujuan: dari folder `logs` klien saja, tanpa bertanya apa pun, tahu apa yang terjadi, sejak kapan, apakah internet/WhatsApp/AI terjangkau, dan apa yang sudah dilakukan bot sendiri. Jangan membaca `data/`, `logs/`, atau `.env` di PC lain selain bukti yang dikirim dari PC klien itu.

Log hanya menyimpan sekitar 48 jam terakhir (lihat CLAUDE.md, bagian retensi log). Minta klien mengirim folder `logs` secepatnya setelah masalah.

## Langkah 1: kenali bot dan komputernya
1. Cari `lingkungan bot`: versi terpasang, Node, Windows, berapa menit komputer sudah menyala, zona waktu, jam UTC. Cek apakah versi terbaru.
2. Cari `bot berhenti tanpa ditutup rapi`: berapa menit bot mati dan apakah seluruh komputer mati (listrik).
3. Cari `adaptor jaringan`: Wi-Fi atau kabel, naik atau turun, gateway, alamat DNS.

## Langkah 2: apa kondisi jaringan
1. Cari `kesimpulan jaringan` (satu baris per jam): "internet normal", "putus-putus", "putus N menit", "WhatsApp tidak terjangkau tetapi internet lain ada", "AI tidak terjangkau", atau "jam komputer salah".
2. Baris perubahan keadaan menyebut sejak kapan internet putus, yang gagal, kode aslinya (`ENOTFOUND`, `EAI_AGAIN`, dst.), dan lama putus saat pulih.
3. Setiap baris putus WhatsApp memuat hasil pemeriksaan jaringan saat itu. Itu yang membedakan "internet putus" dari "WhatsApp menolak".

## Langkah 3: apa kata WhatsApp
1. Cari `menyambung ulang` dan kode putusnya. 405 = versi WhatsApp Web ditolak (cek baris `versi WhatsApp Web yang dipakai`: sumber dan apakah versi tersimpan atau bawaan). 401 `device_removed` = dilepas dari HP.
2. Cari `sesi dilepas dari HP`: alasan dari WhatsApp dan ringkasan relink 7 hari. Banyak relink dalam waktu singkat berarti klien terus memasang ulang.
3. Cari `ringkasan pesan satu jam`: tersambung atau tidak, berapa menit, jumlah putus, pesan masuk menurut jenis, ukuran antrean, gagal dekripsi menurut pengirim dan perangkat, dan waktu pesan pelanggan terakhir.
4. Pesan masuk nol di jam aktif sementara ada frame dari WhatsApp: cari peringatan diam dan hasil tangga pemulihan (`pulih sendiri: sambungan hidup kembali`, `soket disegarkan dengan versi WhatsApp Web terbaru`, `kunci sekali pakai diunggah`, `sambungan bot tidak pulih setelah tiga kali penyegaran`, `pemilik dikabari`). Dari log saja tidak bisa dibuktikan bahwa server WhatsApp tidak mengirim pesan; yang terlihat hanya tidak ada yang masuk.

## Langkah 4: apa yang terjadi pada tiap pelanggan
Cari nomor pelanggan lalu ikuti urutannya:
1. `pesan masuk`, lalu salah satu dari: `pesan dicatat tetapi tidak dibalas` (di luar jam aktif), `pesan tidak dibalas bot` (chat dipegang CS: alasan, sejak kapan, sisa menit kunci), `hasil pemrosesan pesan` (balasan antre, hand-over, alasan).
2. `balasan terkirim` = balasan sampai ke WhatsApp. Tanpa baris ini di jam aktif, bot belum membalas; cari kegagalan AI (`AI gagal membalas`, kode 402 saldo, 429 sibuk) dan baris "dicoba lagi dalam N menit".
3. Serah-terima: `menanyakan konfirmasi serah-terima ke CS` (topik), jawaban ya/tidak, atau kedaluwarsa. Tidak ada serah-terima tanpa konfirmasi kecuali pelanggan jelas meminta CS.
4. Pesan toko yang tidak terbaca di chat baru bukan CS; baris keputusannya menyebut alasan (chat baru atau dalam 120 detik setelah pesan pelanggan).

## Langkah 5: ukur log
1. Ukuran `bot.log` dan berkas lamanya, dan usia baris tertua. Apakah pembersihan 48 jam berjalan (baris `log lama dibersihkan`).
2. Hitung baris per jam. Bila satu jenis baris mendominasi, kurangi dengan merangkum, jangan membuang bukti.

## Apa yang tidak bisa dibaca dari log
Isi HP klien, apa yang klien lakukan di HP (melepas tautan terlihat hanya sebagai akibat), dan alasan server WhatsApp tidak mengirim pesan. Bila setelah membaca ada hal yang tidak bisa dijelaskan dari log, itu celah: catat baris yang kurang dan tambahkan sebelum versi berikutnya.

Perintah PowerShell yang berguna:
`Select-String -Path logs\bot*.log -Pattern "kesimpulan jaringan"`
`Select-String -Path logs\bot*.log -Pattern "6285xxxxxxxx" | Select-Object -Last 40`

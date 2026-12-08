# Cara membaca bot.log klien

Untuk pengembang. Tujuan: dari folder `logs` klien saja, tanpa bertanya apa pun, tahu apa yang terjadi, sejak kapan, apakah internet/WhatsApp/AI terjangkau, dan apa yang sudah dilakukan bot sendiri. Jangan membaca `data/`, `logs/`, atau `.env` di PC lain selain bukti yang dikirim dari PC klien itu.

Log hanya menyimpan sekitar 48 jam terakhir (lihat CLAUDE.md, bagian retensi log). Minta klien mengirim folder `logs` secepatnya setelah masalah. Berkas `kejadian-*.log` (bagian 6) disimpan 14 hari, jadi bukti kejadian penting bisa dikirim lebih lambat.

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
1. `pesan masuk` (bidang `teks` berisi tulisan pelanggan, dipotong 300 huruf), lalu salah satu dari: `pesan dicatat tetapi tidak dibalas` (di luar jam aktif), `pesan tidak dibalas bot` (chat dipegang CS: alasan, sejak kapan, sisa menit kunci), `hasil pemrosesan pesan` (balasan antre, hand-over, alasan), atau `pesan sudah pernah diterima`.
2. `balasan terkirim` = balasan sampai ke WhatsApp, dengan `teks` balasannya (teks saja, bukan file). Tanpa baris ini di jam aktif, bot belum membalas; cari kegagalan AI (`AI gagal membalas`, kode 402 saldo, 429 sibuk) dan baris "dicoba lagi dalam N menit".
3. `hasil pemrosesan pesan` juga membawa keputusan AI: `maksud`, `produk`, `pikirFakta` (kutipan data yang dipakai), `pikirBelumTahu` (yang tidak ada di data), `penjaga` (kata/angka yang menahan balasan, mis. "memakai kata terlarang \"dijamin\""), serta `model`, `durasiAiMs`, `tokenMasuk`, `tokenKeluar`. Jawaban ngawur hampir selalu terbaca dari `pikirFakta` yang salah, `produk` yang salah, atau `penjaga` yang menahan.
4. `pengetahuanDikirim` = daftar judul topik Info toko, tanya-jawab dan produk yang benar-benar masuk ke prompt saat itu (paling banyak 12, 40 huruf per judul), tiap judul dengan `penuh: true` bila isinya dikirim penuh atau `penuh: false` bila Hemat token hanya mengirim satu baris ringkas. Isi pengetahuan dan teks pelanggan tidak ikut. `hematToken` (nyala/mati) dan `perkiraanTokenPrompt` (perkiraan ukuran prompt dalam token, 1 token ≈ 3,6 huruf) ada di baris yang sama. Dengan tiga bidang ini "kenapa AI salah" terjawab dari log sendiri: bandingkan judul yang dikirim dengan yang seharusnya dipakai, tanpa bergantung pada pengakuan AI di `pikirFakta`.
5. Serah-terima: `menanyakan konfirmasi serah-terima ke CS` (topik), jawaban ya/tidak, atau kedaluwarsa. Tidak ada serah-terima tanpa konfirmasi kecuali pelanggan jelas meminta CS. Bila bot ditanya lagi untuk topik yang sama sebelum 30 menit, baris "konfirmasi belum 30 menit ... tanpa bertanya lagi" memakai topik pertanyaan aslinya (`confirm_cs_topic`), bukan kata jawaban pelanggan.
6. Pesan toko yang tidak terbaca di chat baru bukan CS; baris keputusannya menyebut alasan (chat baru atau dalam 120 detik setelah pesan pelanggan).

## Langkah 5: ukur log
1. Ukuran `bot.log` dan berkas lamanya, dan usia baris tertua. Apakah pembersihan 48 jam berjalan (baris `log lama dibersihkan`).
2. Hitung baris per jam. Bila satu jenis baris mendominasi, kurangi dengan merangkum, jangan membuang bukti.

## Langkah 6: rekaman sebelum error dan berkas kejadian
1. `rekaman sebelum error` = 30 peristiwa terakhir sebelum peringatan tindak/cek, error, atau proses jatuh. Baris ini menjawab "apa yang sedang dikerjakan bot beberapa detik sebelumnya". Tidak berisi isi pesan pelanggan. Satu sebab yang sama menulis paling banyak satu kali per 10 menit, dengan `diulang` berisi jumlah yang dilewati.
2. `bukti kejadian disimpan: kejadian-YYYY-MM-DD-HHMMSS.log (alasan ...)` = jendela 15 menit sebelum dan sesudah kejadian disalin ke berkas tersendiri. Berkas ini tidak ikut retensi 48 jam; disimpan 14 hari, paling banyak 30 berkas, dan dipotong 2 MB. Hanya ekor `bot.log` (paling banyak 256 KB terakhir) yang dibaca, jadi log besar tidak membuat bot lambat; satu bagian kejadian paling banyak 20 per berkas, dan berkas baru dibuat paling banyak satu per 10 menit (sebab lain di dalam 10 menit masuk ke berkas yang sama dengan judulnya sendiri). `digabung: true` menandai bagian yang masuk berkas yang sudah ada.
3. Baris pemicu kejadian (error/peringatan itu sendiri, termasuk `stack`) langsung ditulis ke berkas kejadian, jadi berkas tetap memuat penyebabnya walau proses jatuh atau listrik mati sebelum jendela sesudahnya lengkap. Kejadian yang belum lengkap disimpan di setelan `kejadian:pending` dan dilengkapi saat bot menyala lagi (`bukti kejadian yang belum lengkap dilengkapi setelah bot menyala lagi`).
4. `bukti kejadian dilengkapi` = 15 menit sesudahnya sudah ikut tersalin. `bukti kejadian lama dibersihkan` = berkas kejadian yang lewat 14 hari atau urutan ke-31 dibuang; pembersihan ini juga berjalan setiap kali berkas kejadian ditulis. `bukti kejadian gagal disimpan` (level info, `quiet`) = folder log tidak bisa ditulis (disk penuh, izin ditolak); bot tetap berjalan dan tidak mencatat kejadian berulang.
5. Kunci dan token tidak pernah masuk berkas kejadian; isi pesan pelanggan hanya ikut bila setelan "Simpan isi pesan pelanggan" nyala. Saat setelan mati, bidang `teks`, `pikirFakta`, `pikirBelumTahu`, dan `penjaga` diganti `[disembunyikan]` di berkas kejadian.

## Langkah 7: tes diagnosis yang dipencet klien
1. Klien menekan Pengaturan > `Tes diagnosis`. Satu bagian `TES DIAGNOSIS` muncul di log dengan hasil tiap pemeriksaan: jaringan, jam, adaptor, log, disk, versi, kunci AI, kunci sekali pakai, antrean, pembaruan.
2. Tiap butir berbunyi `ok` atau `gagal` dengan kode aslinya (`ENOTFOUND`, `ETIMEDOUT`, `Ollama 402`, `belum tersambung`), jadi pemeriksaan yang tidak jalan di PC itu langsung terlihat.
3. Bila pemeriksaan di layar berbunyi "perlu dicek", kirim baris `TES DIAGNOSIS` itu beserta `rekaman sebelum error` dan berkas `kejadian-*` yang sejam dengannya.

## Isi pesan pelanggan di log
- Bawaan Pengaturan "Simpan isi pesan pelanggan dan balasan bot di catatan" NYALA: bidang `teks` pada `pesan masuk` dan `balasan terkirim` berisi isi pesan, dipotong 300 huruf. `pikirFakta`/`pikirBelumTahu` memuat kutipan data dan kalimat pelanggan yang dibaca AI. Nomor pelanggan tetap di `jid` karena dibutuhkan untuk mengikuti satu chat.
- Bila klien mematikannya, bidang `teks` tidak ditulis sama sekali, `pikirFakta`/`pikirBelumTahu` hanya ditulis sebagai `disembunyikan (N huruf)`, dan `penjaga` tidak lagi mengutip kata pelanggan (`[disembunyikan]`). Isi pesan juga tidak ikut disalin ke berkas kejadian.
- Kunci API dan token tidak pernah ditulis; bentuk yang mirip kunci asli (`sk-live...`, `sk-proj...`, Bearer, token panjang) diganti `[disamarkan]`. Kunci yang menempel di dalam URL juga disamarkan: nilai parameter kueri `key`, `token`, `secret`, `api_key`, `apikey`, `access_token`, `password`, `auth` (termasuk yang berawalan `x-`) diganti `[disamarkan]` sementara sisa URL tetap terbaca, dan begitupula nilai header `Authorization`. Kode pesanan biasa seperti `sk-12345678` tidak lagi ikut disamarkan.
- Teks pelanggan hanya ada selama batas "Lama simpan log" (bawaan 48 jam) untuk `bot.log`; berkas `kejadian-*` yang memuat kutipannya disimpan 14 hari. Bila log dikirim ke developer, isi percakapan ikut terkirim; beri tahu klien hal ini.

## Apa yang tidak bisa dibaca dari log
Isi HP klien, apa yang klien lakukan di HP (melepas tautan terlihat hanya sebagai akibat), dan alasan server WhatsApp tidak mengirim pesan. Bila setelah membaca ada hal yang tidak bisa dijelaskan dari log, itu celah: catat baris yang kurang dan tambahkan sebelum versi berikutnya.

Perintah PowerShell yang berguna:
`Select-String -Path logs\bot*.log -Pattern "kesimpulan jaringan"`
`Select-String -Path logs\bot*.log -Pattern "6285xxxxxxxx" | Select-Object -Last 40`
`Select-String -Path logs\bot*.log -Pattern "rekaman sebelum error|TES DIAGNOSIS"`
`Select-String -Path logs\kejadian-*.log -Pattern "error|gagal" | Select-Object -Last 60`

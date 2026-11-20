# Serah-terima ChatBot Prema

## Syarat PC klien

Ekstrak folder proyek dan jalankan berkas `.bat` dari folder hasil ekstrak, bukan dari ZIP. Siapkan koneksi internet dan setujui permintaan UAC bila muncul. Ollama lokal dan ruang 10 GB untuk model tidak diperlukan. `scripts\repo.txt` harus menunjuk ke repo publik agar Update dapat mengambil versi proyek.

## Urutan penggunaan

1. Klik **Update ChatBot Prema.bat** untuk memasang atau memperbarui Node.js dan dependensi. Update juga membersihkan aplikasi Ollama lokal lama sesuai batas pembersihan yang ditetapkan.
2. Klik **Mulai ChatBot Prema.bat**. Mulai mendaftarkan bot sebagai tugas terjadwal yang menyala saat PC dihidupkan, lalu membuka dashboard. Mulai tidak menyalakan Ollama.

## Pengaturan awal klien

Di dashboard, buka **Atur AI**, isi kredit pemakaian Ollama Cloud di akun pemilik, masukkan kunci API, simpan, lalu jalankan **Tes kunci**. Pastikan alamat Ollama kosong agar bot memakai Cloud. Tautkan WhatsApp melalui **Perangkat tertaut** dan pindai QR. Lengkapi **Produk**, **Pengetahuan**, **Sapaan**, dan **Promo**; unggah berkas di **Media**; isi nomor rekap di **Pengaturan**.

Kartu **Siap mulai** pada Ringkasan menunjukkan readiness layanan. Baris file katalog dan size chart tetap perlu hijau untuk memastikan media toko lengkap.

## Daftar uji PC/VM Windows bersih

Centang setelah langkah benar-benar dilakukan. Butir di bawah ini belum dibuktikan dalam uji PC/VM bersih pada serah-terima ini.

| Cek | Langkah | Hasil yang diharapkan |
|---|---|---|
| ☐ | Ekstrak proyek, pastikan internet tersedia, lalu klik Update dan setujui UAC jika diminta. | Node.js dan dependensi siap; Ollama lokal tidak dipasang. |
| ☐ | Pada PC yang memiliki Ollama lokal lama, jalankan Update. | Aplikasi Ollama, tugas `ChatBot Prema - Ollama`, `data\ollama-boot.cmd`, serta model `llama3.2:3b` dibersihkan; model lain dan folder modelnya tetap ada. |
| ☐ | Isi kredit Ollama Cloud, masukkan kunci di Atur AI, simpan, lalu tekan Tes kunci. | Tes kunci hijau. |
| ☐ | Klik Mulai setelah Update selesai. | Bot berjalan, dashboard terbuka, dan setelah boot bot memakai Ollama Cloud. |
| ☐ | Lengkapi data toko dan jalankan percakapan uji. | Bot menjawab berdasarkan Pengetahuan, Produk, dan Promo; berkas media tersedia. |

## Jika gagal

- Jika alamat lokal lama tidak menjawab, buka **Atur AI > Model dan koneksi**, kosongkan Alamat Ollama, lalu simpan.
- Jika Tes kunci menunjukkan kredit tidak tersedia, isi saldo kredit Ollama Cloud pada akun pemilik dan tes lagi.
- Jika kunci ditolak, ganti dengan kunci yang benar dari akun Ollama, simpan, lalu tes lagi.
- Jika bot belum berjalan setelah Update, jalankan Mulai dan periksa kartu **Siap mulai** serta panduan kesalahan pada dashboard.
- Jika Node.js atau dependensi gagal dipasang karena internet, periksa koneksi lalu ulangi Update.

## Dasar fakta dan batas verifikasi

Keputusan pemilik menetapkan Ollama Cloud berbayar sebagai mode klien. Migrasi database bot yang mengosongkan alamat Ollama lokal dan mengembalikan model ke bawaan cloud, jadi Update tidak perlu meninggalkan berkas penanda. Update menghapus hanya aplikasi Ollama, tugas `ChatBot Prema - Ollama`, `data\ollama-boot.cmd`, dan model `llama3.2:3b`; model lain dan folder model tidak disentuh. Proses hanya dihentikan bila ExecutablePath berada di bawah folder pemasangan Ollama, lalu pencopot resmi Inno Setup dipanggil dengan `/VERYSILENT`.

Pada 2026-11-20, PC klien dengan Core i3 generasi 4, RAM 4 GB, dan tanpa GPU tidak menyelesaikan balasan model 3B; header "mengetik..." menggantung. Kesimpulannya, AI lokal tidak layak pada PC toko. Keberhasilan cleanup pada seluruh variasi instalasi klien, penggunaan Cloud setelah reboot, dan tes kunci hijau tetap perlu dibuktikan pada PC/VM nyata.


const MAX = 100;
const feed = [];
let lastId = 0;
let sink = null;

export const setErrorSink = (fn) => {
    sink = fn;
};

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function plain(value, depth = 0) {
    if (value instanceof Error) return { name: value.name, message: value.message, code: value.code, stack: value.stack };
    if (!value || typeof value !== 'object' || depth > 3) return value;
    if (Array.isArray(value)) return value.slice(0, 20).map((v) => plain(v, depth + 1));

    return Object.fromEntries(Object.entries(value).slice(0, 30).map(([k, v]) => [k, plain(v, depth + 1)]));
}

export const LEVELS = ['info', 'cek', 'tindak'];

const MULAI = 'tekan "Nyalakan ulang bot" di Pengaturan (kalau dashboard tidak terbuka, restart komputer lewat menu Start; bot menyala sendiri)';
const PERBARUI = 'klik "Mulai ChatBot Prema"';
const TIDAK = 'Tidak perlu melakukan apa-apa.';
const KIRIM = 'Kalau terus berulang, tekan "Salin teks" dan kirim ke developer.';
const DISK = 'Windows menolak menulis ke disk. 1) Cek ruang disk PC (kosongkan file besar dan Recycle Bin). 2) Pastikan folder bot tidak dibuka program lain. 3) Lalu ' + MULAI + '.';

const URL_KUNCI = 'https://ollama.com/settings/keys';
const URL_SALDO = 'https://ollama.com/settings/billing';
const AKSI_ATUR_AI = { label: 'Buka Atur AI', page: 'ai' };

export const GUIDE = [
    { match: /komputer gagal dimatikan/i, level: 'cek',
        title: 'Komputer gagal dimatikan dari dashboard',
        meaning: 'Windows menolak perintah mematikan komputer, jadi bot dinyalakan ulang dan komputer tetap hidup.',
        todo: '1) Matikan komputer lewat menu Start, pilih Shut down. 2) Jangan mencabut listrik sebelum komputer benar-benar mati. 3) Kalau terjadi berulang, tekan "Salin teks" dan kirim ke developer.',
        actions: [] },
    { match: /WhatsApp menolak satu salinan pesan untuk perangkat toko yang lain/i, level: 'cek',
        title: 'WhatsApp menolak satu salinan pesan untuk perangkat toko',
        meaning: 'Satu salinan pesan untuk HP atau perangkat toko yang lain ditolak WhatsApp. Pesan ke pelanggan tidak ikut ditolak.',
        todo: '1) Biasanya tidak perlu apa-apa. 2) Kalau balasan Mawar di HP utama tertulis "menunggu pesan" terus, catat jam dan chatnya. 3) Tekan "Salin teks" dan kirim ke developer kalau terjadi berulang.',
        actions: [] },
    { match: /WhatsApp menolak satu balasan bot ke pelanggan/i, level: 'cek',
        title: 'WhatsApp menolak satu balasan ke pelanggan',
        meaning: 'WhatsApp tidak menerima satu pesan yang dikirim Mawar, jadi pelanggan itu mungkin tidak menerimanya.',
        todo: '1) Buka chat pelanggan itu di WhatsApp Business di HP toko. 2) Kalau balasan Mawar tidak terlihat di sana, balas langsung dari HP. 3) Kalau terjadi berulang kali, tekan "Salin teks" dan kirim ke developer.',
        actions: [] },
    { match: /WhatsApp menolak satu pesan dari perangkat toko/i, level: 'info',
        title: 'WhatsApp menolak satu pesan dari perangkat toko',
        meaning: 'Satu pesan yang dikirim dari perangkat toko (bukan oleh Mawar) ditolak WhatsApp.',
        todo: 'Tidak perlu tindakan dari Anda. Kalau pelanggan mengeluh tidak menerima pesan, kirim ulang dari HP toko.',
        actions: [] },
    { match: /belum versi terbaru/i, level: 'tindak', push: false,
        title: 'Ada versi baru ChatBot Prema',
        meaning: 'Ada versi bot yang lebih baru di GitHub.',
        todo: `1) Biasanya tidak perlu apa-apa: bot memasang versi baru sendiri saat sedang sepi. 2) ${PERBARUI[0].toUpperCase()}${PERBARUI.slice(1)} kalau ingin memasangnya sekarang; data dan chat tidak hilang.`,
        actions: [] },
    { match: /pembaruan otomatis berhenti di tengah jalan/i, level: 'info',
        meaning: 'Program pembaruan berhenti sebelum selesai. Bot tetap berjalan dengan versi yang sekarang dan mencoba memasang lagi sendiri nanti, dengan jeda yang makin panjang.',
        todo: TIDAK, push: false },
    { match: /pembaruan otomatis gagal|kembali ke versi sebelumnya/i, level: 'tindak', push: false,
        title: 'Pembaruan otomatis gagal, bot kembali ke versi lama',
        meaning: 'Bot mencoba memasang versi baru, tetapi versi baru itu tidak menjawab. Bot kembali ke versi sebelumnya dengan sendirinya, jadi bot tetap berjalan seperti biasa.',
        todo: '1) Tidak perlu apa-apa; bot tetap berjalan dengan versi lama. 2) Kalau kejadian ini berulang, tekan "Salin teks" dan kirim ke developer.',
        actions: [] },
    { match: /pembaruan otomatis tidak bisa dimulai/i, level: 'tindak', push: false,
        title: 'Pembaruan otomatis tidak bisa dimulai',
        meaning: 'Bot mencoba memasang versi baru, tetapi program pemasangnya tidak berjalan. Bot tetap berjalan seperti biasa dengan versi yang sekarang, jadi pelanggan tetap dilayani.',
        todo: '1) Tidak perlu apa-apa; bot tetap berjalan normal. 2) Kalau kejadian ini berulang, tekan "Salin teks" dan kirim ke developer.',
        actions: [] },
    { match: /perangkat bot ini sendiri/i, level: 'tindak',
        meaning: 'Pesan atas nama perangkat bot belum bisa dibuka. Pesan kiriman ulang atau konflik sesi perlu diperiksa; ini belum membuktikan ada bot ganda.',
        todo: '1) Simpan detail pengirim dan ID pesan untuk developer. 2) Jangan lepas perangkat admin atau scan ulang hanya berdasarkan peringatan ini.' },
    { match: /perangkat tertaut lain/i, level: 'info',
        meaning: 'Pesan dari salah satu perangkat toko belum terbaca. Chat terkait ditahan lalu diserahkan ke CS jika belum pulih; chat lain tetap berjalan.',
        todo: '1) Jangan lepas perangkat pemilik atau admin. 2) Periksa dan tangani chat terkait lewat WhatsApp. 3) Salin detail perangkat dan ID pesan untuk developer jika berulang.' },
    { match: /pemulihan sesi HP utama belum berhasil|kunci enkripsi bot dan HP sudah tidak cocok/i, level: 'tindak',
        meaning: 'Bot sudah mencoba memperbaiki sendiri selama 30 menit, tetapi tetap tidak bisa membuka pesan dari HP toko. Perbaikan otomatis tidak berhasil.',
        todo: '1) Pastikan HP toko online. 2) Buka dashboard bot, kartu WhatsApp, tekan "Scan ulang (kunci baru)". 3) Di HP toko: WhatsApp Business > Perangkat tertaut > Tautkan perangkat, lalu scan QR di layar. Perangkat admin tidak perlu dilepas; chat dan data toko tetap tersimpan.' },
    { match: /dilepas dari pemulihan/i, level: 'cek',
        meaning: 'Beberapa pesan WhatsApp tidak pernah bisa dibuka, jadi dilepas dari antrean pemulihan.',
        todo: '1) Lihat Detail: kalau "customerChats" berisi chat pelanggan, buka chat itu di WhatsApp Business di HP toko dan balas manual kalau perlu. 2) Kalau "customerChats" kosong, pesannya dari perangkat CS dan tidak ada yang perlu dilakukan. 3) Kalau diminta developer, tekan "Salin teks" dan kirim.' },
    { match: /belum bisa dipulihkan setelah 5 menit|terlalu banyak pesan belum terbaca/i, level: 'cek',
        meaning: 'Beberapa pesan WhatsApp belum bisa dibuka; pemulihan otomatis masih berjalan.',
        todo: '1) Pastikan HP toko menyala dan terhubung internet, lalu buka WhatsApp Business di HP. 2) Tunggu sekitar 30 menit; bot memperbaiki sendiri. 3) Kalau muncul peringatan lain yang menyebut "Scan ulang" atau "perangkat tertaut", ikuti peringatan itu.' },
    { match: /tersambung tetapi tidak ada pesan masuk/i, level: 'cek',
        title: 'Bot tersambung tetapi tidak menerima pesan',
        meaning: 'Bot tersambung ke WhatsApp, tetapi WhatsApp sudah lama tidak mengirim data apa pun kepadanya (tidak ada pesan, tidak ada tanda terima, tidak ada tanda hadir). Kalau ada pelanggan yang menulis di HP toko dan pesannya tidak ada di Percakapan, pesan itu belum sampai ke bot.',
        todo: '1) Buka WhatsApp Business di HP toko dan cek pesan pelanggan yang tidak muncul di Percakapan. 2) Tekan "Nyalakan ulang bot" di Pengaturan. 3) Kalau sepuluh menit kemudian pesannya masih belum masuk, kirim log ke developer sebelum menautkan ulang.',
        actions: [{ label: 'Buka Ringkasan', page: 'ringkasan' }] },
    { match: /denyut bot terlambat/i, level: 'info',
        title: 'Denyut bot terlambat',
        meaning: 'Catatan denyut bot muncul lebih lambat dari jadwal sepuluh menit, biasanya karena komputer tidur atau sebentar sangat sibuk.',
        todo: 'Tidak perlu apa-apa; catatan berikutnya kembali normal. Kalau bot juga berhenti membalas pelanggan, tekan "Nyalakan ulang bot" di Pengaturan.',
        actions: [] },
    { match: /gagal memeriksa kunci sekali pakai/i, level: 'info',
        title: 'Pemeriksaan kunci sekali pakai gagal',
        meaning: 'Bot belum bisa memeriksa sisa kunci sekali pakai di WhatsApp. Ini hanya pemeriksaan tambahan; pesan tetap masuk lewat jalur biasa.',
        todo: 'Tidak perlu apa-apa; bot mencoba lagi sendiri. Kalau pelanggan mengeluh pesannya tidak dibalas, tekan "Nyalakan ulang bot" di Pengaturan.',
        actions: [] },
    { match: /jam komputer salah/i, level: 'tindak',
        title: 'Jam komputer salah',
        meaning: 'Jam Windows di PC toko berbeda jauh dari jam internet. Jam yang salah bisa membuat WhatsApp menolak sambungan bot, dan jam di catatan bot tidak cocok dengan jam di HP toko.',
        todo: '1) Klik kanan jam di sudut kanan bawah Windows, pilih "Atur tanggal dan waktu". 2) Nyalakan "Setel waktu secara otomatis" dan "Setel zona waktu secara otomatis". 3) Klik "Sinkronkan sekarang". 4) Tunggu lima menit; bot memeriksa sendiri dan peringatan hilang kalau jamnya sudah benar.',
        actions: [] },
    { match: /sambungan bot tidak pulih setelah tiga kali penyegaran/i, level: 'tindak',
        title: 'Bot belum bisa menyambung sendiri ke WhatsApp',
        meaning: 'Bot sudah mencoba memperbaiki sambungan WhatsApp sendiri tiga kali dalam dua jam, tetapi pesan dari WhatsApp tetap belum masuk. Bot tidak melepas tautan WhatsApp, jadi chat dan data toko tetap tersimpan.',
        todo: '1) Cek internet PC: buka situs lain di browser. 2) Cek jam Windows (klik kanan jam, "Atur tanggal dan waktu", nyalakan setel otomatis). 3) Tekan "Nyalakan ulang bot" di Pengaturan. 4) Jangan lepas perangkat atau scan ulang; kalau masih sama setelah tiga puluh menit, tekan "Salin teks" dan kirim ke developer.',
        actions: [] },

    { match: /kode 405|WhatsApp menolak sambungan bot/i, level: 'tindak',
        title: 'WhatsApp menolak sambungan bot',
        meaning: 'WhatsApp menolak sambungan bot dengan kode 405 karena versi WhatsApp Web yang dipakai bot sudah terlalu lama. Ini bukan masalah internet PC.',
        todo: '1) Tekan "Nyalakan ulang bot" di Pengaturan: bot mengambil versi terbaru sendiri. 2) Kalau masih ditolak setelah 10 menit, klik "Update ChatBot Prema", lalu "Mulai ChatBot Prema". 3) Kalau tetap gagal, tekan "Salin teks" dan kirim ke developer.' },
    { match: /versi WhatsApp Web terbaru tidak bisa diambil/i, level: 'cek',
        title: 'Versi WhatsApp Web terbaru belum bisa diambil',
        meaning: 'Bot belum bisa membaca versi WhatsApp Web terbaru dari internet, jadi memakai versi yang tersimpan. Kalau WhatsApp menolak sambungan dengan kode 405, inilah penyebabnya.',
        todo: '1) Cek internet PC (buka situs lain). 2) Kalau bot tersambung normal, tidak perlu apa-apa. 3) Kalau muncul peringatan "WhatsApp menolak sambungan bot", ikuti peringatan itu.' },
    { match: /WhatsApp belum tersambung lagi setelah/i, level: 'tindak',
        meaning: 'Bot sudah beberapa kali mencoba menyambung ke WhatsApp tetapi belum berhasil.',
        todo: '1) Cek internet PC (buka situs lain). 2) Lihat kartu "Siap mulai": jam PC harus benar. 3) Kalau internet normal dan tetap gagal, ' + MULAI + '. 4) Kalau dashboard menampilkan QR, scan dari HP toko.' },
    { match: /sesi dilepas dari HP/i, level: 'tindak',
        meaning: 'Tautan bot dilepas dari HP, lewat menu Perangkat tertaut atau oleh WhatsApp. Setelah ditautkan lagi, bot menjadi perangkat baru dan beberapa jam pertama sebagian pesan dari HP atau admin belum bisa dibuka. Itu reda sendiri.',
        todo: '1) Di dashboard muncul QR baru. Di HP toko: WhatsApp Business > Perangkat tertaut > Tautkan perangkat, lalu scan QR itu. 2) Jangan lepas atau scan ulang lagi hanya karena ada chat "Menunggu CS": bot kembali menjawab sendiri sekitar 30 menit kemudian. 3) Kalau perlu melepas perangkat admin, lepas satu per satu dan jangan sentuh "ChatBot Prema". 4) Kalau bot terlepas lagi tanpa disengaja, tekan "Salin teks" dan kirim ke developer.' },
    { match: /nomor ini diambil alih program lain|diambil alih/i, level: 'tindak',
        meaning: 'Nomor ini dipakai bot lain yang memakai kunci WhatsApp yang sama (PC lain atau jendela bot kedua). Bot ini berhenti supaya tidak saling merusak.',
        todo: '1) Matikan bot lain yang memakai nomor ini; satu nomor hanya boleh satu bot. 2) Klik "Mulai ChatBot Prema" (salinan dari folder lain dimatikan otomatis). 3) Di kartu WhatsApp klik "Scan ulang (kunci baru)" dan scan dari HP toko.' },

    { match: /spoofed self-only protocolMessage/i, level: 'info',
        meaning: 'Pesan sinkronisasi internal akun WhatsApp diabaikan. Ini normal.',
        todo: TIDAK },
    { match: /error in sending keep alive|error in validating connection|connection closed|connection lost|connection terminated|ECONNRESET|socket hang up|timed out.*(ws|websocket)/i, level: 'info',
        meaning: 'Sambungan PC ke WhatsApp putus sebentar (internet putus atau lambat). Bot menyambung ulang sendiri.',
        todo: `${TIDAK} Kalau status WhatsApp di Ringkasan tetap "terputus" lebih dari 5 menit, cek internet PC ini.` },
    { match: /stream errored out|stream:error|restart required|code.{0,10}515/i, level: 'info',
        meaning: 'WhatsApp meminta sambungan disegarkan (restart normal, kode 515). Bot menyambung ulang sendiri.',
        todo: TIDAK },
    { match: /unexpected error in '(init queries|processing offline nodes|handling notification)'|error in sending (presence update|message again)|no name present|url generation failed/i, level: 'info',
        meaning: 'Gangguan kecil dari WhatsApp saat sinkronisasi (biasanya karena internet putus-nyambung). Tidak mengganggu balasan ke pelanggan.',
        todo: `${TIDAK} Kalau ada pelanggan melapor chat tidak dibalas, lihat kartu "Siap mulai" di Ringkasan.` },
    { match: /error in handling message/i, level: 'cek',
        meaning: 'Satu pesan dari WhatsApp gagal diproses oleh pustaka WhatsApp. Pesan lainnya tidak terpengaruh.',
        todo: `Biasanya tidak perlu apa-apa. ${KIRIM}` },
    { match: /ENOTFOUND|EAI_AGAIN|getaddrinfo|ENETUNREACH|EHOSTUNREACH|fetch failed/i, level: 'cek',
        title: 'Internet di PC ini bermasalah',
        meaning: 'PC ini sedang tidak tersambung ke internet. Penyebabnya bisa Wi-Fi atau kabel putus, modem mati, atau paket data habis.',
        todo: '1) Cek Wi-Fi atau kabel LAN, modem, dan paket data. 2) Coba buka situs lain di PC ini. 3) Mawar jalan lagi sendiri begitu internet kembali; tidak perlu menyalakan ulang.',
        actions: [{ label: 'Lihat kartu Siap mulai', page: 'ringkasan' }] },

    { match: /failed to decrypt message|Bad MAC|No session|No matching sessions|Key used already|Invalid PreKey/i, level: 'cek',
        meaning: 'Satu pesan tidak bisa dibuka (kunci enkripsi pengirim belum cocok). WhatsApp biasanya mengirim ulang sendiri, dan bot memperbaikinya otomatis.',
        todo: '1) Tidak perlu apa-apa dulu. 2) Kalau tidak pulih, bot memberi peringatan sendiri setelah 5 menit dengan langkah yang tepat. 3) Kalau muncul terus untuk banyak pesan dan tidak ada peringatan lain, ' + KIRIM.toLowerCase() },

    { match: /Ollama belum ada kuncinya|mode AI aktif tetapi AI belum diatur/i, level: 'tindak',
        title: 'Ollama belum ada kuncinya',
        meaning: 'Mawar belum punya kunci untuk memakai Ollama, jadi belum bisa menjawab pelanggan.',
        todo: '1) Buka halaman kunci di ollama.com, buat kunci (kode rahasia dari Ollama), lalu salin. 2) Buka Atur AI dan tempel di kolom kunci. 3) Tekan Simpan, lalu Cek saldo.',
        actions: [AKSI_ATUR_AI, { label: 'Buka halaman kunci di ollama.com', url: URL_KUNCI }] },
    { match: /batas panggilan AI tercapai/i, level: 'cek',
        title: 'Pelanggan ini sudah banyak bertanya',
        meaning: 'Pelanggan ini sudah memakai batas jumlah balasan Mawar. Pesannya menunggu dicoba lagi.',
        todo: 'Tidak perlu apa-apa. Kalau batasnya terlalu kecil, naikkan di Atur AI pada bagian Batas pemakaian.',
        actions: [AKSI_ATUR_AI] },
    { match: /AI gagal membalas|AI tidak dapat menjawab/i, level: 'cek',
        title: 'Mawar belum bisa menjawab satu pesan',
        meaning: 'Mawar belum berhasil menyusun balasan untuk satu pesan, jadi pesan itu belum dibalas.',
        todo: '1) Mawar mencoba lagi sendiri. 2) Kalau tetap gagal, pelanggan masuk ke "Perlu ditindaklanjuti CS" di Ringkasan; balas lewat WhatsApp Business di HP. 3) Kalau sering, buka Atur AI dan ikuti kartu Langkah berikutnya.',
        actions: [AKSI_ATUR_AI] },
    { match: /AI gagal(?: menulis|, memakai)/i, level: 'info',
        title: 'Mawar memakai cara cadangan',
        meaning: 'Ollama gagal menjawab satu pesan, jadi Mawar memakai cara cadangan.',
        todo: TIDAK,
        actions: [] },
    { match: /kunci Ollama ditolak|kunci AI ditolak Ollama|Ollama 401|Ollama 403|unauthori[sz]ed/i, level: 'tindak',
        title: 'Kunci Ollama ditolak',
        meaning: 'Kunci salah tempel, terpotong, atau sudah dihapus di ollama.com.',
        todo: '1) Buka halaman kunci di ollama.com dan buat kunci baru. 2) Salin kunci yang lengkap, lalu tempel di kolom kunci di Atur AI. 3) Tekan Simpan.',
        actions: [{ label: 'Buat kunci baru', url: URL_KUNCI }, AKSI_ATUR_AI] },
    { match: /saldo Ollama habis|Ollama 402|usage credits|payment required/i, level: 'tindak',
        title: 'Saldo Ollama habis',
        meaning: 'Kunci sudah terpasang, tetapi saldo akun Ollama pemilik kunci ini kosong.',
        todo: '1) Buka halaman isi saldo di ollama.com, lalu cari tombol untuk membeli kredit. 2) Isi saldo di akun yang SAMA dengan pemilik kunci ini; kalau Anda mengisi di akun lain, buat kunci baru dari akun yang sudah diisi. 3) Buka Atur AI dan tekan Cek saldo.',
        actions: [{ label: 'Buka halaman isi saldo', url: URL_SALDO }, AKSI_ATUR_AI] },
    { match: /Ollama 410|was retired on|sudah dipensiunkan/i, level: 'tindak',
        title: 'Model Ollama sudah tidak ada',
        meaning: 'Model yang dipakai Mawar sudah dihentikan oleh Ollama, jadi tidak bisa dipakai lagi.',
        todo: '1) Buka Atur AI pada bagian Model dan alamat. 2) Ganti nama model dengan yang masih ada (Ollama menyebut penggantinya di pesan error, mis. glm-5.3-flash:cloud). 3) Tekan Tes koneksi untuk memastikan.',
        actions: [AKSI_ATUR_AI] },
    { match: /Ollama 429|rate.?limit|too many requests|batas pemakaian|Ollama sedang sibuk/i, level: 'cek',
        title: 'Ollama sedang sibuk',
        meaning: 'Ollama sedang membatasi jumlah permintaan untuk sementara.',
        todo: '1) Tidak perlu apa-apa; Mawar mencoba lagi sendiri. 2) Kalau terus berulang, balas pelanggan lewat WhatsApp Business di HP.',
        actions: [AKSI_ATUR_AI] },
    { match: /Ollama 5\d\d/i, level: 'info',
        title: 'Ollama sedang bermasalah',
        meaning: 'Server Ollama sedang bermasalah. Ini bukan masalah di PC ini.',
        todo: `${TIDAK} Biasanya pulih sendiri dalam beberapa menit.`,
        actions: [] },
    { match: /aborted due to timeout|TimeoutError|operation was aborted/i, level: 'cek',
        title: 'Ollama terlalu lama menjawab',
        meaning: 'Ollama terlalu lama menjawab, jadi satu pesan belum dibalas. Biasanya internet lambat atau Ollama sedang ramai.',
        todo: '1) Tidak perlu apa-apa kalau jarang. 2) Kalau sering, cek internet PC. 3) Kalau internet normal, naikkan "Batas waktu jawaban" di Atur AI.',
        actions: [AKSI_ATUR_AI] },

    { match: /pesan tertunda perlu ditindaklanjuti CS|balasan tertunda terlalu lama/i, level: 'tindak',
        meaning: 'Ada pelanggan yang belum menerima balasan dari bot.',
        todo: '1) Buka Ringkasan > "Perlu ditindaklanjuti CS". 2) Balas pelanggan itu lewat WhatsApp Business di HP.' },
    { match: /balasan tertunda, akan dikirim ulang otomatis/i, level: 'cek',
        when: (detail) => !detail.quiet,
        meaning: (detail) => (encryptRefused(detail)
            ? 'Balasan ke pelanggan ini BELUM sampai. WhatsApp menolak permintaan kunci enkripsi yang dibutuhkan untuk mengirim.'
            : 'Balasan ke pelanggan ini BELUM sampai. Bot gagal mengirimkannya dan mencoba lagi sendiri.'),
        todo: '1) Balas pelanggan ini manual dari HP toko. 2) Bot mencoba lagi sendiri; kalau sampai 5 kali masih gagal, tekan "Salin teks" dan kirim ke developer.' },
    { match: /balasan tertunda, akan dikirim ulang otomatis/i, level: 'info',
        meaning: 'Satu balasan belum terkirim (biasanya karena sambungan putus sebentar). Bot mengirim ulang sendiri.',
        todo: TIDAK },
    { match: /semua jalur pengiriman ditolak WhatsApp/i, level: 'tindak',
        title: 'Balasan tidak bisa dikirim ke pelanggan lewat jalur mana pun',
        meaning: 'Bot sudah mencoba mengirim balasan lewat alamat nomor, alamat LID, dan hanya ke perangkat utama pelanggan, tetapi WhatsApp menolak semuanya. Pelanggan itu BELUM menerima balasan.',
        todo: '1) Balas pelanggan ini manual dari WhatsApp Business di HP toko. 2) Bot tetap mencoba lagi sendiri setiap 30 detik. 3) Tekan "Salin teks" dan kirim baris "semua jalur pengiriman ditolak WhatsApp" itu ke developer; isinya menyebut hasil tiap jalur.',
        actions: [] },
    { match: /pemeriksaan perangkat saat pengiriman gagal/i, level: 'info',
        title: 'Perangkat toko diperiksa saat balasan ditolak WhatsApp',
        meaning: probeMeaning,
        todo: probeTodo,
        actions: [] },
    { match: /gagal melanjutkan pesan masuk tertunda|gagal memproses (pesan|status)/i, level: 'cek', generic: true,
        meaning: prosesMeaning,
        todo: `Tidak perlu apa-apa kalau tidak berulang. ${KIRIM}` },

    { match: /SQLITE_FULL|ENOSPC|no space left|disk full/i, level: 'tindak',
        meaning: 'Disk PC penuh, jadi bot tidak bisa menyimpan data.',
        todo: '1) Kosongkan ruang disk (hapus file besar, kosongkan Recycle Bin). 2) Lalu ' + MULAI + '.' },
    { match: /database disk image is malformed|SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database/i, level: 'tindak',
        meaning: 'Database bot rusak.',
        todo: '1) Tutup bot dan JANGAN hapus folder data. 2) Hubungi developer; cadangan harian ada di data\\backups.' },
    { match: /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i, level: 'cek',
        meaning: 'Database sedang dipakai proses lain, biasanya karena dua bot jalan dari folder yang sama.',
        todo: '1) Tutup semua jendela bot. 2) Klik "Mulai ChatBot Prema" sekali saja.' },
    { match: /EPERM|EACCES|permission denied|operation not permitted/i, level: 'tindak',
        meaning: 'Windows menolak akses ke file atau folder bot.',
        todo: '1) Klik kanan "Mulai ChatBot Prema" > Run as administrator. 2) Pastikan folder bot tidak sedang dibuka program lain atau diblokir antivirus.' },
    { match: /gagal menyimpan (sesi WhatsApp|status pemulihan|error katalog)/i, level: 'tindak',
        meaning: 'Bot gagal menulis ke database.',
        todo: DISK },
    { match: /sudah dipakai: bot lain sedang jalan|EADDRINUSE/i, level: 'tindak',
        meaning: 'Bot sudah jalan di jendela lain, jadi bot yang baru tidak bisa menyala.',
        todo: '1) Tutup semua jendela bot. 2) Klik "Mulai ChatBot Prema" sekali saja.' },
    { match: /bot gagal start/i, level: 'tindak',
        meaning: 'Bot gagal menyala.',
        todo: '1) Baca pesan di Detail: biasanya port dipakai program lain atau ada file rusak. 2) ' + MULAI[0].toUpperCase() + MULAI.slice(1) + ' sekali lagi. 3) Kalau tetap gagal, tekan "Salin teks" dan kirim ke developer.' },
    { match: /gagal memulai sesi|gagal menyambung ulang/i, level: 'cek',
        meaning: 'Bot gagal memulai sambungan WhatsApp dan akan mencoba lagi.',
        todo: '1) Cek internet PC. 2) Kalau berulang lebih dari 5 menit, ' + MULAI + '.' },
    { match: /tugas harian gagal/i, level: 'cek',
        meaning: 'Tugas otomatis harian (backup, bersih-bersih data, rekap pagi) gagal dan dicoba lagi nanti.',
        todo: '1) Cek folder backup di Pengaturan: folder itu harus ada dan bisa ditulis. 2) Cek ruang disk PC.' },
    { match: /Media upload failed|failed to upload|upload.{0,30}(gagal|timed? ?out)|gagal mengunggah/i, level: 'cek',
        meaning: 'File (katalog, size chart, atau gambar) gagal diunggah ke server WhatsApp, jadi tidak terkirim ke pelanggan. Biasanya internet PC lambat atau file terlalu besar.',
        todo: '1) Bot mencoba mengirim ulang sendiri selama 15 menit. 2) Cek ukuran file di halaman Media: PDF di bawah 10 MB lebih aman. 3) Cek internet PC. 4) Kalau terus berulang, kirim katalog lewat link (isi di Media > Katalog umum).' },
    { match: /(ENOENT|no such file or directory).*media/i, level: 'tindak',
        meaning: 'File katalog atau size chart yang mau dikirim tidak ditemukan di folder media PC ini.',
        todo: '1) Buka halaman Media. 2) Unggah ulang file yang bertanda belum ada. 3) Jangan memindahkan atau menghapus isi folder media.' },
    { match: /katalog WhatsApp gagal dibaca/i, level: 'cek',
        title: 'Katalog WhatsApp belum terbaca',
        meaning: catalogMeaning,
        todo: 'Bot tetap membalas pelanggan. Tautan produk dari katalog belum bisa dipakai. Tekan Tes koneksi di halaman Media; bila tetap gagal, kirim teks ini ke developer.',
        actions: [] },
    { match: /file media belum ada/i, level: 'cek',
        meaning: 'Ada file katalog atau size chart yang belum diunggah.',
        todo: '1) Buka tab Media di dashboard. 2) Unggah file yang masih kurang.' },
    { match: /logout gagal, tetap membersihkan kredensial|status pemulihan lama/i, level: 'info',
        meaning: 'Pembersihan data tautan lama sempat gagal sebagian, dan bot melanjutkan.',
        todo: TIDAK },
    { match: /pemulihan pesan tertunda, dicoba lagi otomatis/i, level: 'info',
        meaning: 'Satu langkah pemulihan pesan tertunda dan dicoba lagi otomatis.',
        todo: TIDAK },

    { match: /^received error in ack$/i, level: 'info',
        title: 'WhatsApp menolak satu salinan pesan lama untuk HP toko',
        meaning: 'HP toko meminta salinan sebuah pesan lama, dan WhatsApp menolak salinan yang bot kirim. Biasanya muncul sesaat setelah bot menyala. Balasan ke pelanggan tidak ikut gagal; yang kurang hanya salinan pesan itu di HP toko.',
        todo: 'Tidak perlu berbuat apa-apa. Kalau ada pelanggan yang bilang belum menerima balasan, kirim baris ini ke developer.',
        push: false },
    { match: /WhatsApp menolak permintaan kirim ulang pesan masuk/i, level: 'info',
        meaning: 'WhatsApp menolak satu permintaan kirim ulang pesan yang gagal dibuka. Bot tidak mati dan pelanggan tetap dibalas. Kalau terulang tiga kali dalam 10 menit, bot menyegarkan sambungannya sendiri.',
        todo: TIDAK },
    { match: /ada galat yang tidak tertangkap, bot tetap berjalan/i, level: 'cek',
        meaning: 'Terjadi kesalahan tak terduga, tetapi bot tetap berjalan dan tidak perlu dinyalakan ulang.',
        todo: `1) Tidak perlu berbuat apa-apa kalau bot tetap membalas. 2) Kalau baris ini muncul berulang, ${KIRIM}` },
    { match: /error tak tertangani/i, level: 'cek',
        meaning: 'Terjadi kesalahan tak terduga di dalam bot. Bot menyalakan ulang dirinya sendiri supaya tidak setengah rusak.',
        todo: `1) Tunggu satu menit; bot menyala sendiri. 2) Kalau status di dashboard belum hijau setelah 2 menit, ${MULAI}. 3) ${KIRIM}` },

    { match: /Tidak bisa menghubungi bot/i, level: 'tindak',
        title: 'Halaman ini tidak bisa menghubungi Mawar',
        meaning: 'Bot belum jalan atau jendelanya tertutup.',
        todo: '1) Klik "Mulai ChatBot Prema". 2) Tunggu 20 detik, lalu muat ulang halaman (F5).',
        actions: [] },
    { match: /^request gagal$/i, level: 'cek',
        meaning: 'Dashboard meminta sesuatu ke bot dan bot gagal menjawabnya.',
        todo: `1) Muat ulang halaman (F5) dan coba lagi. 2) ${KIRIM}` },
];

export const FALLBACK = {
    level: 'cek',
    meaning: 'Bot mencatat kesalahan yang belum dikenali.',
    todo: '1) Tekan "Salin teks" dan kirim ke developer. 2) Lihat kartu "Siap mulai" di Ringkasan. 3) Kalau bot berhenti membalas pelanggan, ' + MULAI + '.',
};

const detailText = (detail) => {
    try {
        return JSON.stringify(detail ?? {}, (k, v) => (k === 'stack' ? undefined : v instanceof Error ? v.message : v)).slice(0, 2000);
    } catch {
        return '';
    }
};

function text(value, detail = {}) {
    if (typeof value !== 'function') return value;
    try {
        return value(detail ?? {});
    } catch {
        return FALLBACK.meaning;
    }
}

function encryptRefused(detail = {}) {
    const operasi = detail?.rincian?.operasi ?? null;
    if (operasi?.xmlns === 'encrypt' || operasi?.tagAnak === 'key') return true;
    const said = `${detail?.err ?? ''} ${detail?.pesan ?? ''} ${detail?.rincian?.pesan ?? ''} ${detail?.rincian?.nama ?? ''}`;

    return /bad-request|assertSessions|encrypt/i.test(said);
}

function devicesOf(detail = {}) {
    return Array.isArray(detail?.perangkat) ? detail.perangkat : null;
}

function probeCounts(detail = {}) {
    const devices = devicesOf(detail);
    if (!devices) return null;
    const zero = Array.isArray(detail?.perangkatNol) ? detail.perangkatNol : [];
    const all = [...devices, ...zero];
    const refused = all.filter((entry) => entry?.hasil !== 'ok');

    return {
        total: all.length,
        refused: refused.length,
        store: refused.filter((entry) => entry?.milik === 'toko').length,
        customer: refused.filter((entry) => entry?.milik === 'penerima').length,
        skippedStore: devices.filter((entry) => entry?.milik === 'toko' && entry?.hasil !== 'ok').length,
        skippedCustomer: devices.filter((entry) => entry?.milik === 'penerima' && entry?.hasil !== 'ok').length,
        lidOk: all.filter((entry) => entry?.hasilLid === 'ok').length,
        lidRefused: all.filter((entry) => entry?.hasilLid && entry?.hasilLid !== 'ok' && entry?.hasilLid !== 'tidak ada LID').length,
    };
}

function probeMeaning(detail) {
    const counts = probeCounts(detail);
    if (!counts) return 'WhatsApp menolak satu permintaan kunci enkripsi saat bot mengirim balasan. Pemeriksaan perangkatnya belum dijalankan, jadi penyebabnya belum diperiksa.';
    const refused = counts.refused
        ? `${counts.refused} ditolak (perangkat penerima: ${counts.customer}, perangkat toko: ${counts.store})`
        : 'tidak ada yang ditolak';
    const lid = counts.lidOk || counts.lidRefused
        ? ` Alamat LID dicoba: ${counts.lidOk} diterima, ${counts.lidRefused} ditolak.`
        : '';

    return `WhatsApp menolak satu permintaan kunci enkripsi saat bot mengirim balasan. Dari ${counts.total} perangkat yang diperiksa, ${refused}.${lid}`;
}

function probeTodo(detail) {
    const counts = probeCounts(detail);
    const skipped = counts && (counts.skippedStore || counts.skippedCustomer)
        ? ` Bot melewati ${counts.skippedStore} perangkat toko dan ${counts.skippedCustomer} perangkat penerima yang kuncinya ditolak.`
        : '';

    return `Tidak perlu apa-apa; bot mengirim ulang balasan sendiri.${skipped} Kalau balasan tetap tidak sampai ke pelanggan, balas manual dari HP toko dan kirim baris "pemeriksaan perangkat" itu ke developer.`;
}

function catalogMeaning(detail = {}) {
    const failures = Number(detail?.gagalBerturut ?? detail?.attempts);
    const count = Number.isFinite(failures) && failures > 0
        ? `Gagal dibaca ${failures} kali berturut-turut`
        : 'Katalog WhatsApp belum bisa dibaca';
    const since = detail?.sejak ? ` sejak ${detail.sejak}` : '';
    const waited = Number(detail?.lamaMenungguMs);
    const last = Number.isFinite(waited) && waited > 0 ? ` Permintaan terakhir menunggu ${Math.round(waited / 1000)} detik.` : '';

    return `${count}${since}. Bot tetap membalas pelanggan; tautan produk dari katalog belum bisa dipakai.${last}`;
}

function prosesMeaning(detail) {
    const sent = Boolean(detail?.rincian?.operasi?.kirim) || encryptRefused(detail) ||
        /connection closed|sedang tidak tersambung|whatsapp send/i.test(String(detail?.err ?? ''));

    return sent
        ? 'Satu balasan gagal dikirim, jadi pelanggan itu BELUM dibalas. Bot mencoba lagi sendiri.'
        : 'Satu pesan gagal diproses. Pesannya tersimpan dan dicoba lagi otomatis; bot tetap jalan.';
}

const applies = (guide, detail) => {
    if (!guide.when) return true;
    try {
        return Boolean(guide.when(detail ?? {}));
    } catch {
        return false;
    }
};

const find = (message, detail) => {
    const text = String(message ?? '');
    const full = `${text} ${detailText(detail)}`;

    return GUIDE.find((g) => !g.generic && applies(g, detail) && g.match.test(text))
        ?? GUIDE.find((g) => !g.generic && applies(g, detail) && g.match.test(full))
        ?? GUIDE.find((g) => g.generic && applies(g, detail) && g.match.test(full))
        ?? null;
};

export const guideOf = (message, detail = {}) => {
    const found = find(message, detail);

    return found
        ? { level: found.level, title: found.title ? text(found.title, detail) : null, meaning: text(found.meaning, detail), todo: text(found.todo, detail), actions: found.actions ?? [], known: true, push: found.push !== false }
        : { ...FALLBACK, known: false };
};

export const meaningOf = (message, detail = {}) => {
    const found = find(message, detail);

    return found ? text(found.meaning, detail) : null;
};

const TECHNICAL_CODES = [
    /\bOllama (\d{3})\b/,
    /\b(SQLITE_[A-Z_]+|E[A-Z]{3,}\d?)\b/,
    /\b(MessageCounterError|Bad MAC|PreKeyError|SessionError)\b/i,
    /\bcode\D{0,10}(\d{3})\b/i,
];

export function codeOf(message, detail = {}) {
    const text = `${message ?? ''} ${detailText(detail)}`;

    for (const pattern of TECHNICAL_CODES) {
        const hit = text.match(pattern);
        if (hit) return hit[1];
    }

    const found = find(message, detail);

    return found ? `G${String(GUIDE.indexOf(found) + 1).padStart(2, '0')}` : '?';
}

export function recordError({ level = 'error', source = 'bot', message, detail = {}, quiet = false }) {
    const text = String(message ?? '').slice(0, 1000);
    const note = guideOf(text, detail).level === 'info';
    quiet = quiet || note;
    const entry = { id: quiet ? 0 : ++lastId, time: stamp(), level, source, message: text, meaning: meaningOf(text, detail), guide: guideOf(text, detail), code: codeOf(text, detail), detail: plain(detail) };

    if (!quiet) {
        feed.push(entry);
        if (feed.length > MAX) feed.shift();
    }

    try {
        sink?.(entry);
    } catch {
    }
}

export const errorsSince = (id = 0) => feed.filter((e) => e.id > Number(id || 0));

export const latestErrorId = () => lastId;

# Venice Agent

Aplikasi desktop Windows yang menjadikan model AI dari **Venice.ai** sebagai agen di komputer Anda, mirip Claude Code atau Codex. Agen bekerja di satu folder pilihan Anda, dan bisa:

- **Terminal**: menjalankan perintah PowerShell / PowerShell 7 / cmd, termasuk proses latar belakang seperti dev server.
- **File**: membaca, membuat, dan mengedit file (perubahan ditampilkan sebagai diff), serta mencari file dan isinya.
- **Web**: mengambil isi halaman web.
- **Browser**: membuka Microsoft Edge (atau Chrome) lalu membaca halaman, klik, mengetik, memilih opsi, scroll, mengambil screenshot, mengelola tab, dan menjalankan JavaScript.
- **Pilihan model**: semua model teks Venice. Model berlabel **Alat** memakai tool calling bawaan. Model lain tetap bisa dipakai lewat *mode teks* (agen menulis blok `<tool_call>`).
- **Mode izin** (pilihan di kanan atas, per sesi; bawaannya diatur di Pengaturan):
  - **Manual**: setiap perintah, edit file, aksi browser, dan pembacaan di luar folder kerja menunggu izin Anda. Ada opsi "selalu izinkan" per sesi.
  - **Auto**: semua itu berjalan otomatis. Hanya aksi berbahaya yang tetap ditanya: perintah perusak (hapus rekursif, `git push --force`, format disk, dan sejenisnya) serta edit file di luar folder kerja.
  - **Bypass Permission**: tidak pernah ditanya, semua aksi langsung diizinkan, termasuk yang berbahaya.
  - Jika Anda beralih ke Auto atau Bypass saat ada konfirmasi yang sedang menunggu, konfirmasi itu langsung dijawab sesuai mode baru.
- **Pertanyaan pilihan**: agen bisa bertanya dengan beberapa opsi (alat `ask_user`). Pertanyaan seperti ini **selalu** menunggu jawaban Anda, di mode apa pun termasuk Bypass. Anda bisa klik opsi, menulis jawaban sendiri, atau melewatinya.
- **Riwayat sesi** tersimpan, dengan judul otomatis, jumlah token, dan tombol stop.
- **Saldo API** tampil di sidebar, dengan tombol untuk membuka halaman isi saldo di venice.ai.
- **Instruksi proyek**: jika ada `VENICE.md` atau `AGENTS.md` di folder kerja, isinya otomatis dibaca agen.

## Menjalankan

Butuh Node.js 20 atau lebih baru (sudah terpasang di komputer ini).

```powershell
cd D:\Project\Venice.AI
npm install
npm start
```

## API key

Tidak wajib diisi saat instalasi. Buka **Pengaturan** di aplikasi kapan saja, tempel API key Venice (dari venice.ai â†’ Settings â†’ API), lalu klik **Simpan & uji koneksi**. Key disimpan terenkripsi oleh Windows (`safeStorage`) di folder data aplikasi, tidak di folder proyek. Cara lain: isi environment variable `VENICE_API_KEY`.

API key butuh kredit/saldo API Venice. Langganan Pro untuk chat di situs Venice tidak mencakup pemakaian API. Jika muncul error 402, saldo API Anda habis.

Saldo di sidebar diambil dengan dua cara:

- Dengan **Admin API key**, rinciannya (USD, DIEM, kredit) diambil langsung dari `GET /billing/balance`. Venice hanya mengizinkan endpoint ini untuk admin key.
- Dengan **API key biasa**, saldo USD dan DIEM dibaca dari header jawaban setiap kali agen memanggil model (`x-venice-balance-usd`, `x-venice-balance-diem`). Angkanya adalah saldo *sebelum* permintaan terakhir, dan kredit bulanan langganan tidak ikut terlihat. Sebelum permintaan pertama, saldo tertulis "Belum diketahui".

## Koneksi ke Venice

Panggilan ke API Venice memakai jaringan Chromium bawaan Electron (sama seperti browser), bukan `fetch` milik Node. Jika koneksi terputus, agen mencoba lagi hingga 5 kali (1, 2, 4, 8, lalu 15 detik) dengan satu pesan yang diperbarui. Pesan itu hilang sendiri setelah koneksi pulih.

Setiap kegagalan jaringan dicatat beserta penyebab teknisnya (misalnya `ECONNRESET` atau `ERR_NAME_NOT_RESOLVED`) di `logs\network.log` dalam folder data aplikasi. Lokasi folder itu ditampilkan di bagian bawah jendela Pengaturan.

## Mencoba tanpa API key

Ada server tiruan yang meniru API Venice:

```powershell
node test/mock-venice.js
```

Lalu di Pengaturan isi Alamat API `http://127.0.0.1:8789/api/v1` dan API key apa saja (misalnya `tes`). Model `mock-tools` dan `mock-text` akan muncul.

## Tes

```powershell
npm test                 # 27 tes: alat, izin, pertanyaan, loop agen, mode teks, jaringan, browser Edge
node test/e2e-ui.js      # membuka aplikasi sungguhan dan menjalankan alur UI
```

## Membuat file .exe

```powershell
npm run dist
```

Hasilnya ada di folder `dist\`: versi portable (`Venice Agent 0.1.0.exe`) dan installer.

## Struktur

```
src/main/        proses utama Electron: jendela, IPC, penyimpanan pengaturan & sesi
src/core/        agen: klien API Venice, loop agen, prompt, izin, mode teks
src/core/tools/  alat: shell.js, files.js, web.js, browser.js
src/renderer/    antarmuka (HTML/CSS/JS tanpa build step)
test/            server tiruan, tes unit/integrasi, tes UI
```

## Catatan keamanan

- Agen menjalankan perintah sungguhan di komputer Anda. Biarkan mode **Manual** aktif sampai Anda yakin dengan model yang dipakai. Pakai **Bypass Permission** hanya di folder yang isinya boleh rusak.
- Browser agen memakai profil terpisah (`%APPDATA%\venice-agent\browser-profile`), bukan profil Edge/Chrome harian Anda.
- Model open-weight bisa salah langkah. Periksa diff dan perintah sebelum menyetujuinya.

## Lisensi

[MIT](LICENSE). Proyek ini tidak resmi dan tidak berafiliasi dengan Venice.ai.

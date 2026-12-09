# Evraka

<p align="center">
  <strong>Evrak Yönetim Paneli (Document Management Panel)</strong><br />
  Interactive 3D Virtual Application Folder &amp; Document Guide Platform<br />
  <em>Başvurular İçin Etkileşimli 3B Sanal Klasör ve Evrak Hazırlama Rehberi</em>
</p>

<p align="center">
  <a href="https://evraka.app"><strong>🌐 Live Platform / Canlı Platform: https://evraka.app</strong></a>
  &nbsp;•&nbsp;
  <a href="https://evraka.app/demo"><strong>🗂️ Live 3D Demo / Canlı 3B Demo: evraka.app/demo</strong></a>
</p>

<p align="center">
  <a href="./docs/evraka-reels-en.mp4"><strong>🎬 Product Story Video (9:16 Reels • EN Audio / TR Subtitles)</strong></a>
</p>

<p align="center">
  <img src="./docs/evraka-demo.gif" alt="Evraka 3D Binder, Critical Spotlights &amp; Foldable A3 Demo" width="760" />
</p>

<p align="center">
  <a href="#-english--evraka-document-management-panel">🇬🇧 English</a>
  &nbsp;•&nbsp;
  <a href="#-türkçe--evraka-evrak-yönetim-paneli">🇹🇷 Türkçe</a>
  &nbsp;•&nbsp;
  <a href="./llms.txt">🤖 llms.txt</a>
  &nbsp;•&nbsp;
  <a href="./LICENSE">📄 MIT License</a>
</p>

---

## 🇬🇧 English — Evraka (Document Management Panel)

### 🌐 Live Platform

Use the live production platform directly in your browser without installing anything:

👉 **[https://evraka.app](https://evraka.app)** &nbsp;|&nbsp; Interactive 3D Demo: **[https://evraka.app/demo](https://evraka.app/demo)**

---

### Why Use This Platform?

When citizens, clients, or applicants prepare physical application files, sending a static checklist or sharing a messy folder of raw files often leads to missing signatures, wrong page order, and repeated visits.

**Instead of sharing sample folders or loose files, create and share an interactive 3D Virtual Folder from here.** Applicants see your sample file exactly as it should look in real life—like flipping through a real two-ring binder on a desk—so they know what goes where before coming in person.

- **Show Exact Document Ordering:** If page and document order matters for approval, arrange every page inside the virtual binder in the exact required sequence. Applicants browse it page by page in 3D and assemble their physical file in the same order.
- **Mark Critical Areas & Add Explanations:** Highlight crucial spots directly on the pages (such as wet-ink **signatures**, official **stamps/seals**, **dates**, **notary notes**, or **foldable A3 blueprints**) and attach clear, step-by-step explanations so applicants never miss a detail.
- **Clean, Instant Sharing:** Send a single link or printable QR code poster. You can keep drafts private while editing, publish when ready, and optionally lock sensitive guides with a **PIN code**.

---

### Complete Mechanics & Technical Stack

| Capability | How It Works |
| :--- | :--- |
| **3D Half-Cover Ring Binder** | Custom `page-flip` engine modeled after physical two-ring half-cover folders, with sliding-window canvas virtualization and dynamic bleed margins so curled pages never clip. |
| **Foldable 4-Panel A3 Blueprints** | Wide `A3` architectural and engineering sheets sit folded inside the binder and smoothly unfold into 4 panels (A–D) inline without downloading separate files. |
| **Hotspot Callouts & Spotlight** | Admins mark `pin`, `rect`, or `circle` hotspots with compliance instructions; viewers dim the background in **Spotlight** mode to focus step-by-step on every signature and stamp box. |
| **Multi-Format Pipeline** | Upload **PDF**, **JPG/PNG/WebP**, **Word (`.doc`/`.docx`)**, and **Excel (`.xls`/`.xlsx`)**. Backend converts files automatically via **MuPDF**, **Sharp**, **Mammoth**, and **LibreOffice headless**. |
| **Mobile Touch Gestures** | Full touch-locked stage supporting **1-finger** instant tap-to-flip or drag-to-curl, plus Maps-style **2-finger simultaneous pinch-zoom (`20%–450%`) + pan**. |
| **Sharing, QR & Security** | Printable **QR Guide Poster**, draft/publish toggle, optional per-folder or workspace **PIN lock**, `?embed=1` iframe support, strict per-tenant isolation, email verification & password reset, mandatory KVKK/Terms consent audit, `scrypt`+JWT auth, and optional Google OAuth. |
| **Zero-DB Self-Hosting** | Built with React, TypeScript, Tailwind CSS, Zustand, Framer Motion, and Node.js + Express using atomic local JSON metadata—no PostgreSQL/MongoDB required. |

---

### Ideal Use Cases

- **Municipalities & Public Permitting Offices:** Construction permits, demolition permits, occupancy certificates, and citizen petition guides.
- **Architecture & Engineering Studios:** Mixed A4 application forms + folded A3 blueprints inside a single client-ready submission twin.
- **Legal, Notary, Visa & Tender Checklists:** Exact signature locations, apostilles, official stamps, and page sequence verification.
- **HR & Corporate Onboarding:** Visual sample employee paperwork packs with step-by-step callouts.

---

### How to Use (3 Simple Steps)

1. **Create a Virtual Folder & Upload Files**  
   Sign in (with username/password or Google) and create a new folder. Upload your sample documents (PDFs, images, Word/Excel sheets, or A3 plans).
2. **Set Page Order & Mark Critical Points**  
   Arrange the pages in the exact sequence applicants must follow. Click on critical areas on each page—like signature boxes, stamp fields, or important dates—and add short explanations. Mark wide sheets as `A3` if they fold out.
3. **Share via Link or QR Code**  
   Switch the folder status to **Published**, optionally set a **PIN code**, and share the direct link or print the **QR Guide Poster** for your desk, website, or waiting area.

---

### FAQ (English)

- **Does it require an external database (PostgreSQL/MongoDB)?**  
  No. All metadata is stored in an atomic local JSON database alongside local media files, making backups and VPS deployment effortless.
- **Can users view wide A3 blueprints on a phone?**  
  Yes. `A3` pages unfold horizontally into 4 panels directly in the viewer, and 2-finger pinch-zoom + pan (`20%–450%`) lets mobile users read fine technical details clearly.
- **Can we keep folders private or restrict access?**  
  Yes. Folders start as private drafts until published, and you can add a custom PIN code to any folder or workspace.

---

### Running on Your Own Computer (Local Setup)

1. **Create Configuration File:**  
   Copy `.env.example` to `.env`:
   ```env
   PORT=3001
   GOOGLE_CLIENT_ID=
   JWT_SECRET=
   CORS_ORIGIN=http://localhost:3001
   ```
   *(You can leave `GOOGLE_CLIENT_ID` empty if you only want username/password sign-in, and `JWT_SECRET` will be generated automatically if left blank.)*

2. **Start the Application:**
   - **Windows (One-Click):** Double-click `Server Başlat.bat`
   - **Terminal / Node.js:**
     ```bash
     node ./app/server.mjs
     ```
     *(On Windows without a global Node.js installation, you can run `./runtime/node.exe ./app/server.mjs`.)*

3. **Open in Browser:**  
   Visit [http://localhost:3001](http://localhost:3001), complete the quick initial setup, and create your first virtual folder.

---

### License (English)

This project is open source under the **MIT License**. See [LICENSE](./LICENSE) for details.

---
---

## 🇹🇷 Türkçe — Evraka (Evrak Yönetim Paneli)

### 🌐 Canlı Platform

Kurulum yapmadan doğrudan tarayıcınızdan canlı sistemi hemen kullanmaya başlayabilirsiniz:

👉 **[https://evraka.app](https://evraka.app)** &nbsp;|&nbsp; Canlı 3B Demo: **[https://evraka.app/demo](https://evraka.app/demo)**

---

### Neden Bu Platformu Kullanmalısınız?

Vatandaşlara, müşterilere veya başvuru sahiplerine sadece kuru bir evrak listesi vermek ya da içine onlarca dosya atılmış karışık klasörler göndermek; çoğu zaman eksik imzalara, yanlış sayfa sırasına ve başvuruların geri dönmesine yol açar.

**Örnek klasör veya dağınık dosya paylaşmak yerine, buradan düzenli bir 3B Sanal Klasör oluşturup paylaşın.** Başvuru sahipleri dosyanın gerçek hayatta masanın üzerinde nasıl duracağını, hangi evrakın kaçıncı sırada yer alacağını ve nereleri doldurmaları gerektiğini tek bakışta görerek eksiksiz hazırlanır.

- **Sıralama Önemliyse Tam Sırasıyla Gösterin:** Başvuru dosyanızda evrakların dizilim sırası kritikse, sanal klasör içindeki sayfaları istediğiniz sıraya göre düzenleyin. Karşı taraf sayfaları gerçek bir klasör gibi tek tek çevirerek doğru sırayı birebir görür.
- **Belgelerdeki Kritik Noktaları İşaretleyin ve Açıklamalar Ekleyin:** Evrakların üzerinde özellikle dikkat edilmesi gereken yerleri (**ıslak imza alanı**, **kaşe / mühür yeri**, **tarih**, **onay notu**, **katlanabilir A3 proje paftası** vb.) doğrudan belge üzerinde işaretleyin ve yanlarına kısa, anlaşılır açıklamalar yazın.
- **Tek Link veya QR Kod ile Kolayca Paylaşın:** Hazırladığınız klasörü taslakta tutabilir, hazır olduğunda yayına alıp doğrudan paylaşım linkiyle veya yazdırılabilir **QR Rehber Kartı** ile iletebilirsiniz. Dilerseniz klasöre **PIN şifresi** de koyabilirsiniz.

---

### Sistem Mekanikleri ve Teknik Altyapı

| Özellik | Çalışma Mekanizması |
| :--- | :--- |
| **3B Yarım Kapak Telli Klasör** | Fiziksel telli başvuru dosyası modeline göre özelleştirilmiş `page-flip` motoru; kayan pencere sanallaştırma ve taşmasız sayfa kıvrılma kanvası. |
| **Katlanabilir 4 Panelli A3 Pafta** | `A3` işaretli geniş proje paftaları klasör içinde katlı durur; tek dokunuş/çekme ile 4 panel (A–D) halinde sayfa içinden yatay açılır. |
| **Hotspot & Spotlight Rehberi** | Belge üzerine `pin`, `kutu` veya `daire` uyarı noktaları eklenir; **Spotlight** modu ekranı karartıp adım adım imza/kaşe kutularını odaklar. |
| **Çoklu Format Dönüştürme** | **PDF**, **JPG/PNG/WebP**, **Word (`.doc`/`.docx`)** ve **Excel (`.xls`/`.xlsx`)** dosyaları sunucuda **MuPDF**, **Sharp**, **Mammoth** ve **LibreOffice** ile otomatik işlenir. |
| **Mobil Dokunma Motoru** | **1 parmakla** tek dokunuşta otomatik sayfa geçişi veya tut-çevir animasyonu; **2 parmakla** eşzamanlı yakınlaştırma (`%20–%450`) ve taşıma. |
| **QR Kart, PIN ve Güvenlik** | Yazdırılabilir **QR Rehber Kartı**, taslak/yayın kontrolü, klasör/çalışma alanı **PIN kilidi**, `?embed=1` iframe desteği, e-posta doğrulama & şifre sıfırlama, zorunlu KVKK/Kullanım Koşulları onam kaydı, Google OAuth ve yerel giriş. |
| **Veritabanısız Taşınabilir Yapı** | React, TypeScript, Tailwind CSS, Zustand ve Node.js + Express mimarisi; harici veritabanı gerektirmeyen atomik JSON veri deposu. |

---

### Kimler ve Hangi Senaryolar İçin İdealdir?

- **Belediyeler ve Kamu Kurumları:** Yapı ruhsatı, yıkım ruhsatı, iskan, işyeri açma ruhsatı ve vatandaş başvuru rehberleri.
- **Mimarlık ve Mühendislik Ofisleri:** A4 dilekçe/ekler ile katlı A3 proje paftalarını tek bir örnek dosyada sunma.
- **Hukuk, Noter, Vize ve İhale Süreçleri:** Islak imza, kaşe, apostil ve sıralı evrak kontrol listeleri.
- **İnsan Kaynakları ve Kurumsal Birimler:** İşe giriş evrak setleri ve kurum içi doküman standartları.

---

### 3 Adımda Nasıl Kullanılır?

1. **Sanal Klasör Oluşturun ve Evrakları Yükleyin**  
   Panele giriş yapın (kullanıcı adı/şifre veya Google ile), yeni bir klasör açın ve örnek evraklarınızı (PDF, fotoğraf, Word/Excel veya A3 pafta) yükleyin.
2. **Sıralamayı Ayarlayın, Kritik Alanları İşaretleyip Açıklama Ekleyin**  
   Başvuruda sıralama önemliyse sayfaları doğru dizilime getirin. Belgelerdeki önemli imza, kaşe, tarih veya uyarı noktalarının üzerine tıklayarak işaret koyun ve başvuru sahibinin ne yapması gerektiğini kısaca açıklayın.
3. **Paylaşım Linki veya QR Kod ile İletin**  
   Klasörü **Yayında** durumuna getirin (isterseniz PIN şifresi ekleyin). Oluşan bağlantıyı gönderin ya da QR kartını yazdırıp danışma masasına asın.

---

### Sıkça Sorulan Sorular (SSS)

- **Kurulum için MySQL, PostgreSQL veya MongoDB gerekir mi?**  
  Hayır. Veriler yerel JSON deposunda ve medya klasöründe saklanır; tek komutla veya Windows’ta çift tıkla çalışır.
- **Telefondan pafta detayları rahat okunabiliyor mu?**  
  Evet. Katlı A3 paftalar ekran içinde yatay açılır ve iki parmakla hem yakınlaştırıp hem kaydırarak (`%20–%450`) en küçük ölçü yazıları bile incelenebilir.
- **Her klasörü dışarıya açmak zorunda mıyız?**  
  Hayır. Klasörler varsayılan olarak gizli/taslaktır; yalnızca yayınladığınız veya linkini/PIN şifresini paylaştığınız dosyalar dışarıdan görülür.

---

### Kendi Bilgisayarınızda Çalıştırma

1. **Ayar Dosyasını Hazırlayın:**  
   Proje klasöründeki `.env.example` dosyasını kopyalayıp `.env` adıyla kaydedin:
   ```env
   PORT=3001
   GOOGLE_CLIENT_ID=
   JWT_SECRET=
   CORS_ORIGIN=http://localhost:3001
   ```
   *(Sadece kullanıcı adı ve şifre ile giriş yapacaksanız `GOOGLE_CLIENT_ID` satırını boş bırakabilirsiniz. `JWT_SECRET` boş bırakılırsa ilk açılışta otomatik ve güvenli olarak üretilir.)*

2. **Programı Başlatın:**
   - **Windows (Tek Tıkla):** `Server Başlat.bat` dosyasına çift tıklayın.
   - **Komut Satırı / Node.js:**
     ```bash
     node ./app/server.mjs
     ```
     *(Bilgisayarınızda Node.js kurulu değilse Windows paketindeki `./runtime/node.exe ./app/server.mjs` komutunu kullanabilirsiniz.)*

3. **Tarayıcıdan Açın:**  
   [http://localhost:3001](http://localhost:3001) adresine girin; ilk kurulumu tamamlayıp hemen ilk sanal klasörünüzü oluşturmaya başlayabilirsiniz.

---

### Lisans (Türkçe)

Bu proje **MIT Lisansı** ile açık kaynak olarak paylaşılmıştır ([LICENSE](./LICENSE)). İsteyen herkes özgürce kullanabilir, geliştirebilir ve kendi sunucusunda barındırabilir.

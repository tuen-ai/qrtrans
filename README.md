# QRTRANS — 閃爍 QR 離線檔案傳輸

用快速閃爍嘅二維碼喺兩部裝置之間傳檔案。**唔使網絡、唔使藍牙、唔使配對** ——
一邊播、一邊用鏡頭掃，資料就係咁樣經光傳過去。

```
[電腦網頁]  檔案 → gzip → 切 block → fountain 編碼 → 逐幀畫成 QR ▓▒░▓▒░
                                                              ↓ 光
[手機鏡頭]  掃描 → 解 QR → fountain 解碼 → gunzip → 驗 SHA-256 → 下載
```

雙向嘅：兩邊都可以做發送端或者接收端。

**可以裝落主畫面**，裝咗之後連載入 app 都唔使上網 —— 真正嘅完全離線。

---

## 🔒 私隱

**你揀嘅檔案永遠唔會離開你部裝置。**

呢個唔係一句宣傳，係整個架構嘅約束，而且有自動化測試守住：

| 保證 | 點樣做到 |
|---|---|
| 零後端 | 純靜態網頁。冇 API、冇伺服器、冇資料庫 |
| 零網絡請求 | 原始碼入面完全冇 `fetch` / `XHR` / `WebSocket` / `sendBeacon`（service worker 代理同源請求除外） |
| 零第三方 | QR 解碼用嘅 wasm 自我托管，唔行 CDN。冇字型、冇 analytics、冇 error reporting |
| CSP 鎖死 | `connect-src 'self'` 令外送請求由瀏覽器層面擋住；`img-src` 亦都唔放行外部網域，連 CSS 都做唔到外送通道 |
| **worker 都受 CSP 管** | `<meta>` CSP 管唔到 worker，而 worker 正正揸住檔案同鏡頭畫面。所以 worker 一律經 `spawnWorker` 開：有 service worker 就由佢喺 worker script 加 CSP header，冇就用 `blob:` 啟動器繼承頁面 CSP |
| 產物層面阻斷 | build 時將依賴內建嘅 CDN 後備網址改成無效 scheme —— 就算覆寫被搞爛，結果都係即刻失敗而唔係靜靜雞出街 |
| 唔准被 iframe 包住 | service worker 加 `frame-ancestors 'none'`；第一次開（未有 SW）用 JS 擋 |

GitHub Pages 只係 host 程式碼（程式碼本身係公開嘅）。檔案內容只存在於瀏覽器記憶體同螢幕像素。

> 傳輸靠光學空氣間隙。只要冇人喺你隔籬用相機影住個畫面，內容本身就係私密嘅。

驗證方法：

```bash
npm test          # 私隱測試 + 真瀏覽器每個測試都攔截晒對外請求，斷言零外部請求
```

私隱測試唔係 grep 幾個字咁簡單：原始碼係用 TypeScript 編譯器剝走註解之後
再認識別字（`fetch?.()`、別名、`globalThis['fetch']` 都捉到）；CSP 逐條指令
對死；build 產物入面嘅網址用白名單、網絡 API 嘅出現次數固定 —— 依賴升級
偷偷加咗出街嘅程式碼都會即刻爆。仲有一個真瀏覽器測試，專登開一個會試圖
出街嘅 worker，證明兩條開 worker 嘅路都真係俾 CSP 擋住。

Service worker 亦都受同一套約束：佢係整個 app 入面唯一可以攔截所有請求嘅嘢，
所以係手寫嘅（唔用 Workbox），只有幾十行，而且有測試守住佢**只准同源 GET**。

自己再確認一次：開 DevTools 的 Network 面板，全程傳一個檔案 —— 除咗最初載入 app 同 wasm，應該一個請求都冇。

---

## 用法

1. **電腦**開網頁 → 「發送」→ 揀檔案 → 開始播放
2. **手機**開同一條網址 → 「接收」→ 開啟鏡頭 → 對正個閃緊嘅 QR
3. 收齊自動驗 SHA-256，然後下載

### 裝成 app

- **Android / Chrome / Edge**：頁面上面會出「安裝」掣，撳一下就得
- **iPhone / Safari**：分享 → 加入主畫面（iOS 冇安裝 API，只可以自己撳）
- **桌面 Chrome / Edge**：網址列右邊嘅安裝圖示

裝咗之後全部資源（連 1MB 嘅 QR 解碼 wasm）都會 precache 落機，
飛行模式一樣開得到、用得到。網絡卡住（有訊號但冇回應）都唔會白畫面 ——
4 秒內就會出返 cache 入面嘅版本。

有新版本嘅時候頂部會出「更新」提示，撳咗先會換（傳緊嘢會先問）。新版本
一定要成套檔案都下載成功先會接手，唔會出現「換咗版本但 wasm 冇落到」、
離線用唔到嘅情況。

### 揀啱設定

**最密嘅 QR 唔係最快。** 因為真正嘅硬底線係「每個模組要有 3 個相機像素」
（實測跌到 2 就係 0%，唔係差啲）。喺 1080p 鏡頭之下可用模組總數大約 324，
所以碼細啲、排多幾個，總吞吐反而高。1080p 實測：

| 組合 | 相機每模組 | 一次解到 | 單 worker 吞吐 |
|---|---|---|---|
| 極速 v40 單碼 | 5 px | 1/1 | 153 KB/s |
| **平衡 v27 2×2** | 3 px | 4/4 | **232 KB/s** ← 預設 |
| 穩陣 v20 3×3 | 3 px | 9/9 | 214 KB/s |
| 平衡 v27 3×3 | 2 px | **0/9** | 0 |
| 極速 v40 2×2 | 2 px | **0/4** | 0 |

發送頁面會按你揀嘅組合計出 1080p 鏡頭大約有幾多 px/模組，低過 3 就會警告
（門檻同上面個表有測試對住，唔會再夾錯）。

多碼並排嘅時候，帶檔名同 SHA-256 嘅 manifest 會**輪流**喺每一格出現 ——
以前 2×2 會永遠釘死喺左上角，嗰格一反光就收齊晒都完成唔到。

**幀率預設 30fps，而唔係 60fps。** LCD 有響應時間，連續幀會拖影 ——
60fps 但掉一半幀，比 30fps 全收到更慢。收唔到就調低，唔好調高。

其他貼士：螢幕亮度較高、熄咗自動亮度；維持成個 QR 連白邊都喺鏡頭畫面入面。
兩邊都會自動申請 Wake Lock，唔使驚傳到一半熄屏。

**⚠ 閃光警告：** 播放時 QR 會每秒閃 10–60 次（黑白高對比），有機會誘發光敏性
癲癇。第一次播之前會問一次；系統揀咗「減少動態效果」就會預設用最慢嘅 10fps。

**收到一半停咗唔使由頭嚟過。** 撳錯停止、轉咗 tab 再返嚟，再開鏡頭就會接住
之前收到嘅 block。鏡頭俾系統截斷咗（例如第個 app 用咗鏡頭）亦會自動重開一次。

### 揀鏡頭（多鏡頭手機好重要）

接收端開咗鏡頭之後，上面會有個鏡頭選擇器。**唔好用超廣角。**

`facingMode: 'environment'` 係由瀏覽器決定用邊個後置鏡頭，而多鏡頭手機
好多時會揀超廣角 —— 桶形畸變會扭曲模組網格，而且同樣距離下主體佔嘅像素
少一截，直接撞穿「每模組 3 像素」條底線。

仲有一個更隱蔽嘅：iOS 嘅「Dual / Triple Camera」係**虛擬**鏡頭，會按距離
自己切換實體鏡頭。掃到一半突然由主鏡跳去超廣角，解碼率會無端端插水，
而且睇落好似「靠近咗反而掃唔到」。

所以選擇器會幫每個鏡頭評分，最適合嗰個排頭，唔建議嗰啲會標明。
揀咗會記住，下次自動用返（記住嗰個鏡頭唔見咗就自動用返預設）。
**換鏡頭唔會丟失已收到嘅進度** —— 收到嘅 block 同用邊個鏡頭無關，可以
掃到一半先換。

---

## 佢點解快得起嚟

### Fountain code（LT）而唔係循環重播

冇回傳通道 —— 發送端唔知接收端收到乜。傳統做法係由 block 0 播到 N 再由頭播，
掉咗一幀就要等成個 cycle。Fountain code 每一幀都係一個新嘅隨機組合，
接收端收夠**任何** ~1.1×K 個就砌得返，掉幀完全免疫。

實測（模擬相機掉幀）：

| 情況 | 總共要播 |
|---|---|
| 掉 20%，K=1000 | 1.46 × K 幀 |
| 掉 20%，K=3000 | 1.34 × K 幀 |
| 掉 35%，K=3000 | 1.64 × K 幀 |

同場實測過「先播一輪完整 block，再用 fountain 補漏」嘅方案：
只喺**零掉幀**時贏，喺真實嘅 20–40% 掉幀率之下反而慢 30–76%。所以維持純 LT。

Seed 就係一切：包入面只帶一個 4-byte seed，接收端用同一個 PRNG 推導返
呢個包 XOR 咗邊幾個 block —— index 清單唔使傳。

### 多碼並排

一個畫面排 N×N 個**完全獨立**嘅 fountain 包，接收端一次過解晒。
實測多符號解碼幾乎唔使額外時間（2×2 同 1×1 一樣快 24 vs 26 ms）——
即係四個碼一個價。

### 釘死 QR mask pattern

規格要求編碼器試晒 8 個 mask、逐個計罰分再揀最好 —— v40 即係
8 × 177² 次評估，佔咗編碼時間九成以上。任何 mask 都合法，而我哋嘅內容
係 fountain XOR 出嚟嘅近似隨機資料，本身就唔會出現 mask 想避開嘅大片
同色區。

| 檔位 | 自動揀 mask | 釘死 | 倍數 |
|---|---|---|---|
| 極速 v40-L | 30.7 ms/幀（33 fps 上限） | 2.3 ms（433 fps） | 13.3× |
| 平衡 v27-L | 14.2 ms（70 fps） | 1.0 ms（995 fps） | 14.1× |
| 穩陣 v20-M | 7.2 ms（139 fps） | 0.4 ms（2883 fps） | 20.7× |

代價量過：喺 3px/module + 模糊 + ±40 雜訊嘅邊緣條件下，8 個 mask 解碼率
都喺 96–98%，自動揀係 98%。即係最多蝕 2 個百分點 —— 而嗰 2% 正正就係
fountain code 免費吸收嘅嘢。

### 每個熱路徑都搬離主線程

- **發送**：fountain 產包 + QR 編碼喺 worker，維持 8 幀緩衝。主線程每幀只做 `setMatrix`（查表將模組寫入 ImageData，一個像素一次寫 4 byte）同一次 `drawImage`。可以開幾個 worker，各自負責 `frameIndex % workerCount === workerId` 嗰批 —— fountain 包獨立、次序無所謂，所以完全唔使協調
- **接收**：2–4 個解碼 worker 輪流食幀；全部忙就**直接掉幀唔排隊**（排隊只會令延遲愈滾愈大）。取幀用嘅 canvas 只會變大唔會變細 —— ROI 每幀郁一兩個像素，以前每次都重配 backing store
- **統計面板 250ms 節流** —— 每幀寫 DOM 會實測拖低 decode fps

接收端統計嘅 `CAPTURE MS` 係主線程每幀取幀（`drawImage` + `getImageData`）
平均用幾耐。喺實機睇到佢長期高過 8 ms 而 `CAPTURE FPS` 跌，就係主線程
追唔到 —— 嗰陣先值得將取幀搬入 worker（要處理 iOS 嘅 VideoFrame 限制）。

### ROI 鎖定

一解到就記住 QR 喺畫面邊度，之後只解嗰一小舊，解碼速度翻幾倍。
連續 15 幀失敗就解鎖，返去掃全畫面。

### 唔起眼但好緊要嘅細節

- **QR 版本固定**，唔用 Auto —— 否則每幀大細會變，鏡頭不停重新對焦
- **canvas 盡量用模組數嘅整數倍** —— 整數倍損失喺 15% 以內先用，否則填滿可用空間；兩種都熄咗 smoothing，永遠冇灰邊
- **二進位直接用 byte mode 餵 `Uint8Array` 畀 node-qrcode** —— 當文字 UTF-8 編碼會令容量打對折兼搞爛資料；唔經字串，亦唔會多出 ECI header 蝕位（qr-roundtrip 有測）
- **讀 zxing 嘅 `.bytes` 而唔係 `.text`** —— 同上，`.text` 會做字集轉換
- **每幀有 CRC-32** —— QR 有 Reed-Solomon，但仍然有機會「成功解碼但內容錯」。一個壞包餵入 peeling 解碼器會靜靜雞污染一連串 block
- **DATA 幀自述** —— 每幀都帶 blockCount 同 payloadSize，接收端第一個解到嘅幀就開始砌，唔使等 manifest。blockSize 由幀長度推導返，唔使佔位
- **認 session 要 sessionId 同串流參數全部對得上** —— sessionId 得 16 bit，發送端換檔重播有 1/65536 機會撞號；淨睇 id 就會將兩個檔案溝入同一個解碼器。陌生幀要**連續**見到 3 個先切換，兩部機同時入鏡唔會不停來回切換
- **CRC 唔係認證** —— 一個特登砌出嚟嘅幀可以話 K = 四十億。所以 K 同原檔大細有絕對上限，解 gzip 亦以 manifest 講嘅大細做上限（擋壓縮炸彈）
- **gzip 要慳到一整個 block 先用** —— 幀數一樣嘅話，接收端就唔使多行一次解壓
- **進度條數收到幾多幀，唔數解咗幾多 block** —— LT peeling 係後置爆發嘅，實測收到 75% 需要嘅幀先解出 1.9% block。用 block 數就會由頭到尾釘死喺 0% 再彈到 100%
- **iOS 相機要 `frameRate: {exact}`** —— 用 `ideal` 佢會靜靜雞畀返 30fps 而且唔報錯
- **rVFC 要 generation counter** —— 已排隊嘅 callback 會活過 `stop()` 並喺下一條 stream 復活，變成兩條 capture loop
- **列鏡頭一定要喺攞到權限之後** —— 未授權嘅話 `enumerateDevices()` 嘅 label 全部係空字串（防指紋追蹤），用戶就會見到一堆「鏡頭 1 / 鏡頭 2」揀唔落手
- **指定鏡頭要用 `deviceId: {exact}`** —— 用 `ideal` 嘅話瀏覽器可以照樣揀第二個，用戶明明揀咗主鏡結果又係超廣角

---

## 開發

```bash
npm install
npm run dev -- --host      # HTTPS dev server，手機喺同一個 Wi-Fi 就連得到
npm test                   # 全部測試
npm run build              # 出 dist/
```

手機要用鏡頭一定要 secure context，所以 dev server 行 HTTPS（自簽證書，
手機第一次會問你信唔信）。

### 架構

```
src/
├─ protocol/     兩端共用嘅編碼核心 —— 呢度改壞咗兩邊就對唔上
│  ├─ prng.ts        SplitMix32（相鄰 seed 完全去相關）
│  ├─ soliton.ts     Robust Soliton + seed → block index 推導
│  ├─ lt-encoder.ts  無限噴泉
│  ├─ lt-decoder.ts  增量 peeling 解碼
│  ├─ frame.ts       MANIFEST / DATA 幀格式 + CRC + 上限
│  ├─ schedule.ts    發送端「每格播乜」（worker 同測試共用）
│  ├─ session.ts     接收端「信邊啲幀」嘅狀態機（唔掂 DOM，可以單元測試）
│  └─ crc32.ts, xor.ts
├─ codec/        File ↔ gzip ↔ SHA-256 ↔ manifest；收返嚟嘅檔名／MIME 消毒
├─ render/       qr-encode（編碼 + 檔位）、qr-painter（排版）、grid-advice、camera、wake-lock
├─ workers/      spawn（唯一開 worker 嘅地方）、encode.worker、decode.worker（zxing）
├─ ui/           sender、receiver、stats、install（安裝同更新提示）、dom
└─ sw.ts         service worker（precache 清單、cache 版本、CSP 由 Vite 插件喺 build 時填入）
```

### 測試

| 檔案 | 測乜 |
|---|---|
| `protocol.test.ts` | PRNG 決定性同均勻度、CRC 已知向量、**兩端 index 推導一致性**、幀格式逐 bit 翻轉、CRC 啱但內容唔合理（版本、K 上限、長度欄位）都要拒、長檔名保留副檔名 |
| `schedule.test.ts` | manifest 輪流喺每一格出現、幾個 worker × 幾格冇撞 seed |
| `session.test.ts` | 接收端認 session：撞號唔溝檔、連續先切換、完成只報一次、配唔到記憶體唔搞爛狀態 |
| `lt.test.ts` | LT 端到端：掉包 0–50%、亂序到達、隨機模糊測試、overhead 迴歸門檻、冗餘包計數 |
| `codec.test.ts` | 壞 gzip、截短、長度唔啱、壓縮炸彈、冇 unhandled rejection、檔名／MIME 消毒 |
| `qr-roundtrip.test.ts` | 任意二進位 → QR → zxing → 一模一樣。滿載、全 0x00/0xFF、高位 byte、容量邊界、確認冇 ECI |
| `grid.test.ts` | 發送端真正嘅多碼排版，每一格都解得到；px/模組警告同實測表一致 |
| `loopback.test.ts` | 真 File → gzip → fountain → QR 圖 → zxing → LT → gunzip → SHA-256，用真正嘅 `FrameSchedule` 同 `ReceiveSession` |
| `browser.test.ts` | 真 Chromium，**每個測試都攔截晒對外請求**：發送端；**2×2 + 兩個 worker 嘅真實畫面拎嚟解碼**；**worker CSP 探針**；離線、**更新要成套裝好先接手**、網絡卡住；**假鏡頭（Y4M 影片）跑完整接收端**；換鏡頭同停咗再開都唔會丟失進度；UI 細節 |
| `progress.test.ts` | 證明進度條真係線性推進、單調不減、完成一定到 100% |
| `camera.test.ts` | rVFC 殭屍迴圈、開緊鏡頭嗰陣停止唔會留低開住嘅鏡頭、onFrame 掟錯唔會斷、track 被截斷會通知；相機約束階梯；鏡頭評分同列舉 |
| `wake-lock.test.ts` | 重疊 request／release 唔會漏低 sentinel、返到前台重新攞 |
| `encode-perf.test.ts` | 直接讀 QR format info 確認 mask 釘死喺 4（防止有人改返去自動揀，慢 13 倍） |
| `privacy.test.ts` | 私隱防線：原始碼（剝走註解）冇外送 API、CSP 逐條對死、所有 worker 經 spawnWorker、SW 只准同源、產物網址白名單同網絡 API 次數 |
| `pwa.test.ts` | manifest 欄位、圖示齊全、sw.js 檔名穩定、precache 涵蓋 worker 同 wasm、SW 嘅 CSP 同 index.html 一致、cache 版本跟內容走 |

每個守住 bug 嘅測試都用「故意將修正還原」驗證過會失敗 —— 冇牙嘅測試比冇測試更差，
因為佢會令人以為有人守住。

---

## 限制

- 建議 8 MB 以內。再大就播好耐，而且接收端會食唔少記憶體。硬上限係 1 GB 或者 262,144 個 block
- 播放時會高速閃爍，有光敏性癲癇風險（見上面「閃光警告」）
- 需要 HTTPS 先用得鏡頭
- iPhone 請用 Safari。部分 app 內置瀏覽器（IG / FB / 微信）唔畀開鏡頭
- 冇加密。air gap 本身已經幾私密，但如果想防旁人偷影，可以將檔案自己先加密再傳
- 離線只係指「唔使網絡」——「發送」同「接收」始終要兩部機，一部播一部掃

## 靈感同致謝

概念參考 mrdoob 分享嘅 **DECIMEN — Fountain QR File Transfer**。

後來對照咗
[bashalarmistalt/decimen-optical-transfer](https://github.com/bashalarmistalt/decimen-optical-transfer)
嘅實作，佢哋 README 列嘅「hard-won details」好有價值，其中幾項直接令呢個
專案修正咗真問題：進度條要數收幀數、iOS 相機要 `exact` 幀率、rVFC 殭屍
迴圈、Wake Lock、釘死 mask pattern、自述式表頭。

有一項驗證後**唔適用**：佢哋為咗 `Math.log` 跨引擎差異手寫咗確定性 log。
嗰個問題源自佢哋直接攞 Float64 CDF 同 float 比大細；我哋將 CDF 量化成
uint32 桶，實測安全邊際到 1e-12 相對誤差（比引擎實際差異大 4 個數量級）。
改為加黃金向量測試釘死分佈。

## 授權

MIT

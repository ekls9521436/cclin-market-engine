# cclin-market-engine (v1.0.0)

獨立的雙北房市行情與配對算分引擎，透過 **GitHub Pages** 提供靜態 JSON 行情摘要與純前端算分函式，並以 **GitHub Actions** 定時自動化更新，供 `C.C.LIN CRM` 直接串接使用。

## 專案結構

```text
cclin-market-engine/
├── .github/
│   └── workflows/
│       └── update-market.yml # 每週定時排程＋手動觸發自動更新工作流
├── data/
│   ├── raw/                  # 放置內政部實價登錄原始 CSV / JSON 檔案
│   └── market-summary.json   # 彙整後的靜態市場行情數據（版本 1.0.0）
├── scripts/
│   └── build-summary.js      # Node.js 統計腳本（零外部套件依賴）
├── engine/
│   └── scoring.js            # 純前端配對與市場接受度算分模組
└── README.md
```

## 更新實價登錄數據

1. 前往內政部不動產交易實價登錄網下載 CSV（或整理後的 JSON）原始檔。
2. 將檔案放入 `data/raw/` 資料夾內。
3. 執行統計腳本重新產生 `data/market-summary.json`：

```bash
# 預設彙整「台北市中山區」
node scripts/build-summary.js

# 彙整原始檔內出現的所有行政區（建議搭配完整底稿使用，覆寫最乾淨）
node scripts/build-summary.js --all

# 一次指定多個台北市行政區
node scripts/build-summary.js --city 台北市 --districts 中山區,大安區,信義區

# 擴充新北市行政區，並保留既有已統計的行政區
node scripts/build-summary.js --city 新北市 --districts 板橋區,新店區 --merge
```

> 註：目前 `data/market-summary.json`（`version: "1.0.0"`）內為「台北市中山區」示範數據；若 `data/raw/` 內尚無 CSV/JSON 檔案，腳本會提示並保留現有 JSON 不會誤覆寫。

## 自動化更新（GitHub Actions）

倉庫內已設定 [`.github/workflows/update-market.yml`](.github/workflows/update-market.yml)：

- **定時排程**：每週一 `01:00 UTC`（台灣時間週一 `09:00`）自動執行。
- **手動觸發**：可在 GitHub 倉庫 **Actions → Update Market Summary → Run workflow** 一鍵執行，並可自訂傳給 `build-summary.js` 的參數（預設 `--all`）。
- **自動提交**：若有數據變動，機器人會自動將更新後的 `data/market-summary.json` commit 並 push 回分支（訊息附帶 `[skip ci]` 避免重複觸發 CI）。

> 若之後要串接外部實價周報 API，可新增 `scripts/fetch-raw.js`，並取消 workflow 中該步驟的註解。

## 在 `C.C.LIN CRM` 中串接

GitHub Pages 網址：
- 行情 JSON：`https://ekls9521436.github.io/cclin-market-engine/data/market-summary.json`
- 算分模組：`https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js`

### 1. 引入算分模組

```html
<script src="https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js"></script>
```

載入後即可透過全域物件 `window.CCLinMarketEngine` 呼叫四個函式。

### 2. 讀取最新行情（含防快取）並執行算分

GitHub Pages 與瀏覽器皆可能快取 JSON，建議在 CRM 的「開發 → 市調」分頁與「↻ 更新行情」按鈕加上時間戳與 `cache: "no-store"`：

```js
const BASE_URL = 'https://ekls9521436.github.io/cclin-market-engine';

async function fetchLatestMarketSummary() {
  const url = `${BASE_URL}/data/market-summary.json?t=${Date.now()}`;
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function runMatching(property, demands) {
  const marketSummary = await fetchLatestMarketSummary();

  // 可於除錯或畫面顯示比對更新日期與樣本數
  console.log('market updatedAt:', marketSummary.updatedAt);

  // 單組內部配對分數 (0–100)
  const matchScore = CCLinMarketEngine.calcInternalMatchScore(property, demands[0]);

  // 物件外部可賣程度 / 客需外部市場接受度 (0–100)
  const sellability = CCLinMarketEngine.calcMarketFitScore(property, marketSummary);
  const marketAcceptance = CCLinMarketEngine.calcMarketFitScore(demands[0], marketSummary);

  // 雙向排序：物件 -> 客需由高到低
  const rankedDemands = CCLinMarketEngine.rankDemandsForProperty(property, demands);

  // 雙向排序：客需 -> 物件由高到低
  // const rankedProperties = CCLinMarketEngine.rankPropertiesForDemand(demands[0], properties);

  return { matchScore, sellability, marketAcceptance, rankedDemands };
}
```

### 欄位參考

- **物件 (`property`)**：`district`, `road` / `address`, `price` (萬), `rooms`, `size` (坪), `age` (年), `buildingType`
- **客需 (`demand`)**：`districts` (字串或陣列), `roadKeywords` (字串或陣列), `budgetMin`, `budgetMax` (萬), `roomsMin`, `roomsMax`, `sizeMin`, `sizeMax` (坪), `maxAge` (年), `buildingType`

## 啟用 GitHub Pages

1. 在 GitHub 建立新 repo（名稱 `cclin-market-engine`，設為 Public）。
2. 將此資料夾推送至 `main` 分支：
   ```bash
   git init
   git add .
   git commit -m "chore: release cclin-market-engine v1.0.0"
   git branch -M main
   git remote add origin https://github.com/ekls9521436/cclin-market-engine.git
   git push -u origin main
   ```
3. 進入 repo 的 **Settings → Pages**。
4. 在 **Build and deployment → Source** 選擇 **Deploy from a branch**。
5. Branch 選擇 `main`、資料夾選擇 `/ (root)`，點擊 **Save**。
6. 等待約 1–2 分鐘生效後，打開瀏覽器確認 `https://ekls9521436.github.io/cclin-market-engine/data/market-summary.json` 可正常讀取，再至 CRM「開發 → 市調」按「↻ 更新行情」驗證。

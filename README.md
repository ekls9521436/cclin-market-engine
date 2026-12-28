# cclin-market-engine

獨立的雙北房市行情與配對算分引擎，透過 **GitHub Pages** 提供靜態 JSON 行情摘要與純前端算分函式，供 `C.C.LIN CRM` 直接串接使用。

## 專案結構

```text
cclin-market-engine/
├── data/
│   ├── raw/                  # 放置內政部實價登錄原始 CSV / JSON 檔案
│   └── market-summary.json   # 彙整後的靜態市場行情數據（供前端直接讀取）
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

# 一次指定多個台北市行政區
node scripts/build-summary.js --city 台北市 --districts 中山區,大安區,信義區

# 擴充新北市行政區，並保留既有已統計的行政區
node scripts/build-summary.js --city 新北市 --districts 板橋區,新店區 --merge

# 彙整原始檔內出現的所有行政區
node scripts/build-summary.js --all
```

> 註：目前 `data/market-summary.json` 內為「台北市中山區」示範數據；若 `data/raw/` 內尚無 CSV/JSON 檔案，腳本會提示並保留現有 JSON 不會誤覆寫。

## 在 `C.C.LIN CRM` 中串接

啟用 GitHub Pages 後，假設網址為 `https://<你的帳號>.github.io/cclin-market-engine/`。

### 1. 引入算分模組

```html
<script src="https://<你的帳號>.github.io/cclin-market-engine/engine/scoring.js"></script>
```

載入後即可透過全域物件 `window.CCLinMarketEngine` 呼叫四個函式。

### 2. 讀取市場行情並執行算分

```js
const BASE_URL = 'https://<你的帳號>.github.io/cclin-market-engine';

async function runMatching(property, demands) {
  const res = await fetch(`${BASE_URL}/data/market-summary.json`);
  const marketSummary = await res.json();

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

1. 在 GitHub 建立新 repo（名稱建議 `cclin-market-engine`，設為 Public）。
2. 將此資料夾推送至 `main` 分支：
   ```bash
   git init
   git add .
   git commit -m "chore: init cclin-market-engine"
   git branch -M main
   git remote add origin https://github.com/<你的帳號>/cclin-market-engine.git
   git push -u origin main
   ```
3. 進入 repo 的 **Settings → Pages**。
4. 在 **Build and deployment → Source** 選擇 **Deploy from a branch**。
5. Branch 選擇 `main`、資料夾選擇 `/ (root)`，點擊 **Save**。
6. 等待約 1–2 分鐘後即可透過以下網址存取：
   - 行情 JSON：`https://<你的帳號>.github.io/cclin-market-engine/data/market-summary.json`
   - 算分模組：`https://<你的帳號>.github.io/cclin-market-engine/engine/scoring.js`

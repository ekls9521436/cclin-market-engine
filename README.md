# 房地產市調引擎 V1.1.0 (`cclin-market-engine`)

獨立的**雙北房市行情與配對算分引擎**，透過 **GitHub Actions** 自動抓取雙北官方實價登錄開放資料並重算，經由 **GitHub Pages** 提供靜態 JSON 行情摘要與純前端算分函式，供 `C.C.LIN CRM` 直接串接使用。

## 專案結構

```text
cclin-market-engine/
├── .github/
│   └── workflows/
│       └── update-market.yml # 每週三自動抓取雙北資料＋手動上傳重算工作流
├── data/
│   ├── raw/                  # 放置實價登錄原始 CSV / JSON（自動抓取與手動皆支援）
│   └── market-summary.json   # 彙整後的靜態市場行情數據（V1.1.0）
├── scripts/
│   ├── fetch-raw.js          # 雙北實價登錄自動抓取腳本（零外部依賴）
│   └── build-summary.js      # 多格式解析與統計腳本（零外部依賴）
├── engine/
│   └── scoring.js            # 純前端配對與市場接受度算分模組
└── README.md
```

## 雙北官方自動資料源

| 縣市 | 資料集 | 更新頻率 | 端點 |
| :--- | :--- | :--- | :--- |
| **台北市** | [臺北市實價周報](https://data.taipei/dataset/detail?id=a9a97996-3a55-46c8-9076-e5ebdefad6dc) | 每 7 日（週三上午） | `https://data.taipei/api/v1/dataset/2979c431-7a32-4067-9af2-e716cd825c4b?scope=resourceAquire` |
| **新北市** | [不動產實價登錄資訊-買賣案件](https://data.ntpc.gov.tw/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be) | 每 10 日 | `https://data.ntpc.gov.tw/api/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be/csv` |

`scripts/build-summary.js` 同時相容三種官方格式：
1. **內政部實價登錄季報 CSV**（中文欄位，單位：m² / 元）
2. **臺北市實價周報 CSV / data.taipei API**（`CASE_T` / `DISTRICT` / `FAREA` / `TPRICE` / `UPRICE`，單位：坪 / 萬元，**自動排除租賃案件**）
3. **新北市 OpenAPI CSV / JSON**（`district` / `rps01` / `rps11` / `rps15_area` / `rps21_amountsunitdollars`）

## 本機執行指令

```bash
# 1. 自動抓取雙北最新資料（可選 --source taipei / ntpc / both）
node scripts/fetch-raw.js --source both

# 2. 重新統計輸出 data/market-summary.json
node scripts/build-summary.js --all
```

## 自動化更新（GitHub Actions）

[`.github/workflows/update-market.yml`](.github/workflows/update-market.yml) 提供三種觸發方式：

- **定時排程**：每週三 `02:00 UTC`（台灣時間週三 `10:00`，臺北市周報約於 `09:04` 更新完畢）自動抓取雙北資料並重算發布。
- **上傳即重算**：手動把新的 CSV 丟進 `data/raw/` 時，會立刻自動重算並更新 `data/market-summary.json`（不會重複觸發抓取或無限迴圈）。
- **手動觸發**：可在 **Actions → Update Market Summary → Run workflow** 一鍵執行，並自訂 `source`（`both` / `taipei` / `ntpc` / `skip`）與 `args`（預設 `--all`）。

> 提醒：機器人只會 commit 更新 `data/market-summary.json`（附帶 `[skip ci]`），不會覆蓋你手動上傳到 `data/raw/` 的歷史底稿檔。

## 在 `C.C.LIN CRM` 中串接

- 行情 JSON：`https://ekls9521436.github.io/cclin-market-engine/data/market-summary.json`
- 算分模組：`https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js`

```html
<script src="https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js"></script>
<script>
  const BASE_URL = 'https://ekls9521436.github.io/cclin-market-engine';

  async function fetchLatestMarketSummary() {
    const res = await fetch(`${BASE_URL}/data/market-summary.json?t=${Date.now()}`, {
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
</script>
```

# 房地產市調引擎 V1.0.4 (`cclin-market-engine`)

獨立的實價登錄行情與配對算分引擎，透過 **GitHub Actions** 每週自動抓取官方資料、去重累積**近 6 個月** CSV，並經由 **GitHub Pages** 提供靜態 JSON 行情摘要（**全台 / 22 縣市 / 雙北 41 區**三層彙總）與純前端算分函式，供 `C.C.LIN CRM` 直接串接使用。

## 專案結構

```text
cclin-market-engine/
├── .github/
│   └── workflows/
│       └── update-market.yml      # 每週三自動抓取＋去重累積＋發布工作流
├── data/
│   ├── raw/                       # 收件匣：API 暫存檔／手動上傳 CSV
│   ├── archive/                   # 【自動累積】近 6 個月去重精簡 CSV（UTF-8 BOM，Excel 直開）
│   │   ├── taipei-rolling-6m.csv
│   │   └── ntpc-rolling-6m.csv
│   └── market-summary.json        # 三層彙總行情摘要（V1.0.4，含成交起迄日期）
├── scripts/
│   ├── fetch-raw.js               # 三源抓取腳本（1全國季報 / 2台北市API / 3新北市API）
│   └── build-summary.js           # 多格式解析＋滾動 6 個月去重＋三層統計腳本
├── engine/
│   └── scoring.js                 # 純前端配對與市場接受度算分模組（維持 100% 相容）
└── README.md
```

## V1.0.4 核心升級：實際成交起迄日期

在頂層、`national`、`cities[city]`、`districts[district]` 均新增兩個標準欄位（完全保留既有欄位不變）：
- `oldestTradeDate`：該集合內最早一筆實際成交日期（統一西元 `YYYY-MM-DD`，若原始資料僅有年月則為 `YYYY-MM`）。
- `latestTradeDate`：該集合內最晚一筆實際成交日期（格式同上）。

供 `C.C.LIN CRM (v1.1.5)` 的 `formatMarketRefWindowLabel()` 直接顯示真實成交時間區間。

## V1.0.3 三層彙總與防跨縣市撞名

`data/market-summary.json` 保留所有既有頂層欄位，並升級為三層彙總結構：

1. **`national`（全台彙總）**：以所有通過近 N 個月視窗與去重的有效紀錄彙整（無資料時為 `null`）。
2. **`cities`（台灣 22 縣市彙總）**：Key 為標準化後的縣市名（異體字 `臺` 統一轉 `台`），**僅輸出有實際資料的縣市**。CRM 端直接讀取 `cities["台北市"]`、`cities["新北市"]`，不另存重複欄位。
3. **`districts`（嚴格限雙北 41 區）**：僅收錄 **台北 12 區**與 **新北 29 區**。外縣市同名行政區（如基隆市中山區、信義區、中正區）**只會計入 `cities[該縣市]` 與 `national`，絕不污染 `districts`**。

縣市自動判定順序：
1. 資料列本身含縣市欄位（`縣市` / `city`，正規化 `臺`→`台`）
2. 地址開頭含台灣 22 縣市名稱
3. 內政部實價登錄標準檔名前綴（如 `a_lvr_land` → `台北市`、`c_lvr_land` → `基隆市`、`b_lvr_land` → `台中市` 等 22 縣市代碼）
4. 雙北行政區清單推斷或 `--city` 預設值

## 三大官方資料源

| 編號 | 範圍 | 資料形態 | 更新頻率 | 說明 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **全國（內政部）** | 公開季報 CSV（**無 REST API**） | 每季／每 10 日 | `--source moi --season 115S3 --cities a,f`（按需抓取，避免拖慢日常排程） |
| **2** | **台北市** | 官方 JSON API（臺北市實價周報） | 每 7 日（週三） | 預設自動抓取，自動排除租賃案件 |
| **3** | **新北市** | 官方 OpenAPI CSV（買賣案件） | 每 10 日 | 預設自動抓取（涵蓋 29 區） |

## 仲介實戰欄位（共用統計模組）

`national`、`cities[city]`、`districts[district]` 皆共用同一組核心統計：
- `sampleCount`：有效去重成交筆數
- `oldestTradeDate` / `latestTradeDate`：實際最早／最晚成交日期（`YYYY-MM-DD` 或 `YYYY-MM`）
- `avgUnitPrice`：各建物類型平均單價（萬/坪）
- `medianUnitPrice`：各建物類型**中位數單價**（萬/坪，防單筆豪宅／親友件拉偏）
- `priceRangeP25P75`：各建物類型**常見成交區間**（P25–P75，中間 50% 買家實際買到的價格帶）
- `popularTypes`、`popularSizeRanges`、`popularPriceRanges`：熱銷占比排行

## 自動化更新（GitHub Actions）

[`.github/workflows/update-market.yml`](.github/workflows/update-market.yml)：
- **定時排程**：每週三台灣時間 `10:00`（`02:00 UTC`）自動執行 `fetch-raw.js → build-summary.js --all --months 6`。
- **上傳即重算**：手動丟新 CSV 進 `data/raw/` 時立刻重算。
- **手動觸發**：於 **Actions → Update Market Summary → Run workflow** 選擇 `source`（`both` / `taipei` / `ntpc` / `moi` / `all` / `skip`）。
- 機器人會自動將更新後的 `data/archive/` 與 `data/market-summary.json` commit 回倉庫（附 `[skip ci]`，不會觸發無限迴圈）。

## 本機執行指令

```bash
# 預設抓取雙北（台北市＋新北市）
node scripts/fetch-raw.js --source both

# 按需下載全國內政部季報（例：台北市 a、新北市 f）
node scripts/fetch-raw.js --source moi --season 115S3 --cities a,f

# 去重累積近 6 個月並產出三層彙總 market-summary.json
node scripts/build-summary.js --all --months 6
```

## 在 `C.C.LIN CRM` 中串接

- 行情 JSON：`https://ekls9521436.github.io/cclin-market-engine/data/market-summary.json`
- 算分模組：`https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js`
- V1.0.3 **100% 向下相容** `engine/scoring.js` 與既有 `districts` 結構，CRM 不需修改既有算分邏輯。

# 房地產市調引擎 V1.0.2 (`cclin-market-engine`)

獨立的實價登錄行情與配對算分引擎，透過 **GitHub Actions** 每週自動抓取官方資料、去重累積**近 6 個月** CSV，並經由 **GitHub Pages** 提供靜態 JSON 行情摘要與純前端算分函式，供 `C.C.LIN CRM` 直接串接使用。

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
│   └── market-summary.json        # 最終行情摘要（V1.0.2，含中位數與常見區間 P25–P75）
├── scripts/
│   ├── fetch-raw.js               # 三源抓取腳本（1全國季報 / 2台北市API / 3新北市API）
│   └── build-summary.js           # 多格式解析＋滾動 6 個月去重＋統計腳本
├── engine/
│   └── scoring.js                 # 純前端配對與市場接受度算分模組
└── README.md
```

## 三大官方資料源

| 編號 | 範圍 | 資料形態 | 更新頻率 | 說明 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **全國（內政部）** | 公開季報 CSV（**無 REST API**） | 每季／每 10 日 | `--source moi --season 115S3 --cities a,f`（按需抓取，避免拖慢日常排程） |
| **2** | **台北市** | 官方 JSON API（臺北市實價周報） | 每 7 日（週三） | 預設自動抓取，自動排除租賃案件 |
| **3** | **新北市** | 官方 OpenAPI CSV（買賣案件） | 每 10 日 | 預設自動抓取（涵蓋 29 區） |

## 仲介實戰強化（V1.0.2）

- **滾動 6 個月自動累積（`data/archive/`）**：解決單週 API 輪播樣本太少、均價亂跳的問題，同時避免塞入多年舊資料拉低倉庫效能。存成 UTF-8 BOM CSV，想查明細直接用 Excel 打開不亂碼。
- **保留所有 CRM 舊欄位相容，新增 2 個談價利器**：
  - `medianUnitPrice`：各建物類型**中位數單價**（萬/坪，不受單筆豪宅或親友件拉偏）。
  - `priceRangeP25P75`：各建物類型**常見成交單價區間**（中間 50% 買家實際買到的價格帶）。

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

# 去重累積近 6 個月並重算 market-summary.json
node scripts/build-summary.js --all --months 6
```

## 在 `C.C.LIN CRM` 中串接

- 行情 JSON：`https://ekls9521436.github.io/cclin-market-engine/data/market-summary.json`
- 算分模組：`https://ekls9521436.github.io/cclin-market-engine/engine/scoring.js`
- V1.0.2 **完全向後相容**，CRM 端不用改即可直接運作。

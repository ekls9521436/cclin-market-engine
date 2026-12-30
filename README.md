# 房地產市調引擎 V1.0.5 (`cclin-market-engine`)

獨立的實價登錄行情與配對算分引擎，透過 **GitHub Actions** 定期自動抓取官方資料、去重累積**近 6 個月** CSV，並經由 **GitHub Pages** 提供靜態 JSON 行情摘要（**全台 / 22 縣市 / 雙北 41 區 / 屋齡帶切片**）與 **雙北各區精簡可比成交檔（`data/comps/<行政區>.json`）**，支援 `C.C.LIN CRM` 進行市場比較法估價。

## 專案結構

```text
cclin-market-engine/
├── .github/
│   └── workflows/
│       └── update-market.yml      # 每週三、日 08:08 自動抓取＋累積＋發布工作流
├── data/
│   ├── raw/                       # 收件匣：API 暫存檔／手動上傳 CSV
│   ├── archive/                   # 【自動累積】近 6 個月去重精簡 CSV（UTF-8 BOM，Excel 直開）
│   │   ├── taipei-rolling-6m.csv
│   │   └── ntpc-rolling-6m.csv
│   ├── comps/                     # 【V1.0.5 新增】雙北各區精簡可比成交 JSON（最多 800 筆/區）
│   │   └── <行政區>.json
│   └── market-summary.json        # 三層彙總＋屋齡帶＋compsIndex（V1.0.5）
├── scripts/
│   ├── fetch-raw.js               # 三源抓取腳本（1全國季報 / 2台北市API / 3新北市API）
│   └── build-summary.js           # 多格式解析＋滾動去重＋屋齡帶＋可比成交檔產出腳本
├── engine/
│   └── scoring.js                 # 純前端配對與市場接受度算分模組（維持 100% 相容）
└── README.md
```

## V1.0.5 核心升級

### 1. C 層：建物類型 × 屋齡帶切片（`byTypeAgeBand`）
在 `national`、`cities[city]`、`districts[district]` 新增選填欄位 `byTypeAgeBand`：
- 屋齡分級：`0-15年`（`0 <= age < 15`）、`15-30年`（`15 <= age < 30`）、`30年以上`（`age >= 30`）。
- 無有效屋齡（`null`、`< 0`、`> 120`）僅略過屋齡帶統計，不影響原有指標；無樣本之屋齡帶不輸出以保持精簡。
- 單價口徑：若同時具備有效車位總價（`> 0`）與車位坪數（`> 0`）且扣除後總價／坪數皆 `> 0`，優先採 **拆車位後純屋單價** 計算。

```json
"byTypeAgeBand": {
  "電梯大樓": {
    "0-15年":  { "sampleCount": 42, "avg": 118.4, "median": 116.2, "p25": 105.0, "p75": 129.5 },
    "15-30年": { "sampleCount": 55, "avg": 96.5,  "median": 94.8,  "p25": 86.0,  "p75": 104.2 },
    "30年以上": { "sampleCount": 68, "avg": 78.2,  "median": 76.5,  "p25": 68.0,  "p75": 85.4 }
  }
}
```

### 2. A / B 層：雙北各區精簡可比成交檔（`data/comps/<行政區>.json`）與 `compsIndex`
- 僅限 **雙北 41 區**（與 `districts` 相同白名單，防外縣市同名區污染）。
- `market-summary.json` 頂層新增 `compsIndex`（讓前端先判斷哪些區有檔案，避免無效 404）：
  ```json
  "compsIndex": {
    "baseUrl": "data/comps/",
    "districts": { "中山區": 248, "松山區": 195 }
  }
  ```
- 每區最多保留最新 **800 筆**（依 `d` 由新到舊排序），單行精簡 JSON 輸出以最小化體積。

#### `items` 欄位對照表（嚴格去個資）

| Key | 說明 | 型別 / 備註 |
| :---: | :--- | :--- |
| `d` | 實際成交日期 | `YYYY-MM-DD` 或 `YYYY-MM` |
| `cm` | 社區名稱 | 字串，無則 `""` |
| `rd` | 純路段名 | 只留 `XX大道/路/街(+X段)`，**嚴格剝除巷、弄、號、樓、室** |
| `t` | 標準化建物類型 | `電梯大樓` / `華廈` / `公寓` / `套房` / `透天厝` / `其他` |
| `u` | 單價（萬/坪） | 小數 1 位；有拆車位資訊時為純屋單價 |
| `p` | 總價（萬） | 小數 1 位 |
| `s` | 建物移轉總坪數 | 小數 2 位（車位坪數另記於 `pks`） |
| `a` | 成交時屋齡（年） | 整數或 `null` |
| `fl` / `ft` | 移轉樓層 / 總樓層 | 整數或 `null`（自動防呆確保 `fl <= ft`） |
| `rm` | 房數 | 整數或 `null` |
| `pk` | 是否含車位 | `1` 或 `0` |
| `pkp` | 車位總價（萬） | 數值，無則 `0` |
| `pks` | 車位坪數（坪） | 數值，無則 `0` |
| `sp` | 特殊交易備註旗標 | 含親友、員工、二親等、急售、毛胚、增建、含裝潢、法拍等 → `1`，否則 `0` |

## 自動化更新（GitHub Actions）

[`.github/workflows/update-market.yml`](.github/workflows/update-market.yml)：
- **定時排程**：每週三、週日台灣時間 `08:08`（`00:08 UTC`）自動執行 `fetch-raw.js → build-summary.js --all --months 6`（避開整點尖峰）。
- **手動觸發**：於 **Actions → Update Market Summary → Run workflow** 選擇 `source`（`all` / `both` / `taipei` / `ntpc` / `moi` / `skip`）。
- 機器人會自動將 `data/market-summary.json`、`data/archive/` 與 `data/comps/` 一起 commit 推回分支。

## 本機執行指令

```bash
# 預設抓取雙北（台北市＋新北市）
node scripts/fetch-raw.js --source both

# 按需下載全國內政部季報
node scripts/fetch-raw.js --source moi --season 115S3 --cities a,f

# 去重累積近 6 個月，產出三層彙總 + byTypeAgeBand + data/comps/*.json
node scripts/build-summary.js --all --months 6
```

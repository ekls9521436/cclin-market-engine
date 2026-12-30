# 房地產市調引擎 V1.1.1 (`cclin-market-engine`)

從「市場行情統計工具」進化為 **「地址定位＋可比成交＋價格判斷」** 的純靜態實務市調核心。透過 **GitHub Actions** 定期自動抓取雙北與全台實價登錄資料，經由 **GitHub Pages** 提供靜態 JSON 與純前端 JS 模組，供 `C.C.LIN CRM` 直接串接（零資料庫、零 AI API、100% 向下相容 V1.0.x / V1.1.0）。

## V1.1.1 微調內容
- **`data/comps/<行政區>.json` 新增選填地址欄位 `ad`**：來源取自實價登錄原始門牌／區間地址（`rec.address`），自動清除前置重複縣市與行政區（例：`臺北市大安區臥龍街188巷1~30號` → `臥龍街188巷1~30號`）並壓縮多餘空白；若清理後為空或與 `rd` 完全相同則省略以維持體積精簡。原有 `rd`（純路段）與所有既有欄位 100% 保留。
- 版本號同步更新為 `房地產市調引擎 V1.1.1`（`version: "1.1.1"`）。

## 專案結構

```text
cclin-market-engine/
├── .github/
│   └── workflows/
│       └── update-market.yml           # 每日台灣時間 09:17 自動增量檢查＋累積＋發布（V1.1.1）
├── data/
│   ├── raw/                            # 收件匣：API 暫存檔／手動上傳 CSV
│   ├── archive/                        # 滾動 6 個月去重精簡 CSV（含來源、原始識別碼、拓撲欄位）
│   ├── comps/                          # 雙北 41 區精簡可比成交 JSON（依類型平衡保留，最多 800 筆/區，含 `ad`）
│   ├── topology/
│   │   ├── 中山區_B01-1_道路底圖_V1.3.txt # 原始拓撲底圖
│   │   └── zhongshan-b01.json          # 編譯後靜態拓撲 JSON（4 分區 Z1–Z4 / 42 里）
│   └── market-summary.json             # 三層彙總＋屋齡帶＋品質報告＋compsIndex（V1.1.1）
├── scripts/
│   ├── build-topology.js               # B01-1 拓撲底圖轉 JSON 工具
│   ├── fetch-raw.js                    # 三源抓取腳本（全國季報 / 台北市API / 新北市API）
│   └── build-summary.js                # 彙整、去重、異常過濾、拓撲定位與可比成交檔產出
├── engine/
│   ├── topology.js                     # 地址解析、Z1–Z4/里別定位、歧義旗標、兩階段距離
│   ├── comparable.js                   # 5 層可比成交配對＋3 種參考價＋可信度分數
│   └── scoring.js                      # 既有 4 函式（100% 相容）＋ 3 個職責分離市場指標
└── README.md
```

## V1.1.0 核心升級

### 1. 地理位置真正接進配對引擎（[`engine/topology.js`](engine/topology.js)）
- 將 `中山區_B01-1_道路底圖_V1.3.txt` 編譯為靜態 [`data/topology/zhongshan-b01.json`](data/topology/zhongshan-b01.json)（**4 個微型分區 Z1–Z4、42 里**）。
- **兩階段定位**：
  - 第一階段（拓撲底圖）：依「巷＋弄 → 巷 → 門牌單偶區間 → 路段 → 地標」定位 `zoneId`、`zoneName`、`liName`、`matchLevel`；若跨里重複命中則標記 `ambiguous: true` 與 `needsReview: true` 並列出 `candidates`。
  - 第二階段（座標距離）：雙方皆有 `latitude` / `longitude` 時，計算 Haversine 直線距離（公里）。
- `data/comps/中山區.json` 的每筆成交已自動標註 `z`（分區）、`li`（里別）與選填 `amb`（歧義旗標）。

### 2. 三個職責分離的市場指標（[`engine/scoring.js`](engine/scoring.js)）
保留既有 4 個函式（`calcInternalMatchScore`、`calcMarketFitScore`、`rankDemandsForProperty`、`rankPropertiesForDemand`）完全不破壞，並新增：

| 函式 | 指標 | 回答的問題 |
| :--- | :--- | :--- |
| `calcMarketDemandScore(target, marketSummary)` | **市場熱度 %** | 這種產品在區域內有多少市場需求？ |
| `calcPriceCompetitivenessScore(target, benchmark)` | **價格競爭力 %** | 目前開價相對於可比成交是否有競爭力？ |
| `calcComparableConfidenceScore(comparableResult)` | **可比成交可信度 %** | 找到的成交案例有多少真正可比？ |

### 3. 獨立可比成交比較引擎（[`engine/comparable.js`](engine/comparable.js)）
`CCLinComparable.findComparables(target, compsItems, { topology })` 依以下優先順序篩選：
1. `same_community_same_type`（同社區・同類型）— 最高
2. `same_zone_same_type`（同微型區 Z1–Z4・同類型）— 高
3. `adjacent_zone_same_type`（相鄰微型區・同類型）— 高
4. `same_li_similar_spec`（同里・相近屋齡與坪數）— 中
5. `same_district_similar_product`（同行政區・相近產品）— 輔助

輸出內容包含：
- `sampleCount`、`excludedSpecialCount`、`excludedOutlierCount`、`parkingSplitCount`
- `medianUnitPrice`、`avgUnitPrice`、`p25UnitPrice`、`p75UnitPrice`、`tradeDateDistribution`
- **3 種實戰參考價**（`pricing.unitPriceWan` 及有坪數時自動換算 `estimatedTotalWan`）：
  - `quickSalePrice`：快速出售參考價（P25）
  - `fairMarketRange`：合理成交價格區間（P25～P75）
  - `suggestedListPrice`：建議市場開價（P75 × 1.05）
- `confidenceScore`（0–100）與 `confidenceLevel`（`high` / `medium` / `low`）

### 4. 資料品質與產品平衡保留（[`scripts/build-summary.js`](scripts/build-summary.js)）
- 新增 `source`（資料來源）、`rawId`（原始識別碼）、`specialTags`（親友關係、法拍、裝潢、增建、毛胚、急售、合建、瑕疵、其他特殊）。
- 新增異常單價過濾（`< 5` 或 `> 400` 萬/坪），並於 `market-summary.json` 頂層輸出 `quality` 摘要報告。
- `data/comps/<行政區>.json` 改採 **依產品類型保底配額**，避免高交易量的電梯大樓擠掉公寓／華廈／透天厝。

## 增量更新、防覆蓋與模組拆分（V1.1.0 補充規格）

- **資料來源設定化**：[`config/data-sources.json`](config/data-sources.json) 統一管理來源與角色（`moi_transaction` 唯一主源、`taipei_weekly` 台北市補充去重、`ntpc_validation` 新北市僅存 `data/raw/validation/` 作交叉驗證，**不直接併入主庫以免重複計算**）。
- **版本與 checksum 紀錄**：[`data/metadata.json`](data/metadata.json) 追蹤各來源 `last_checked_at`、`last_success_at`、`record_count`、`checksum`、`status`、`error_message` 與驗證狀態。
- **Self-healing 防覆蓋閘門**：[`scripts/validate-data.js`](scripts/validate-data.js) 會先驗證暫存候選檔（筆數歸零、低於上一版 30% 驟降、日期倒置、異常價格），**通過才原子替換正式 `market-summary.json`**，失敗則保留上一版有效資料。
- **獨立資料模組（`data/modules/`）**：
  - `transactions.json`：全台買賣主層（預留 `presale` / `rental`）。
  - `geo-index.json`：雙北精細精度與中山 B01 拓撲索引（`marketScope` / `geoPrecision`）。
  - `building-index.json`、`land-index.json`：第二／三階段預留空殼結構。
- **每日增量排程**：[`.github/workflows/update-market.yml`](.github/workflows/update-market.yml) 每日台灣時間 `09:17`（`17 1 * * *`）自動檢查官方 checksum，有變動才重算並發布。

## 本機指令

```bash
# 重新編譯中山區 B01-1 拓撲底圖 JSON
node scripts/build-topology.js

# 增量同步官方來源（自動重試＋SHA-256 checksum 檢查）
node scripts/sync-sources.js --source all

# 去重累積、拓撲定位、產出暫存候選檔與獨立模組
node scripts/build-summary.js --all --months 6 --output data/market-summary.tmp.json

# 驗證並原子替換正式 market-summary.json
node scripts/validate-data.js --candidate data/market-summary.tmp.json --target data/market-summary.json --promote
```

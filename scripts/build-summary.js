#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.0.2 — 多格式解析、滾動 6 個月去重累積與行情統計腳本
 *
 * 功能：
 *   1. 同時相容 3 種官方格式：
 *      - 內政部實價登錄季報 CSV（中文欄位，單位：m² / 元）
 *      - 臺北市實價周報 CSV / data.taipei API（CASE_T / DISTRICT / FAREA / TPRICE / UPRICE，自動排除租賃）
 *      - 新北市 OpenAPI CSV / JSON（district / rps01 / rps11 / rps15_area / rps21_amountsunitdollars）
 *   2. 自動將 data/archive/（既有累積檔）與 data/raw/（新抓取或手動放入的檔案）合併去重，
 *      依交易日期篩選「近 N 個月（預設 6 個月）」寫回 data/archive/*-rolling-6m.csv（UTF-8 BOM，Excel 直開不亂碼）。
 *   3. 輸出完全相容 C.C.LIN CRM 的 data/market-summary.json，並額外提供仲介實戰欄位：
 *      - medianUnitPrice：各建物類型中位數單價（萬/坪，防豪宅/親友件極端值拉歪）
 *      - priceRangeP25P75：各建物類型常見成交單價區間（P25–P75，中間 50% 買家實際買到的價格帶）
 *
 * 使用方式：
 *   node scripts/build-summary.js --all
 *   node scripts/build-summary.js --districts 中山區,大安區 --city 台北市
 *   node scripts/build-summary.js --all --months 6
 *   node scripts/build-summary.js --all --no-archive
 *
 * 無任何外部 npm 依賴，僅使用 Node.js 內建模組。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INPUT_DIR = path.join(ROOT_DIR, 'data', 'raw');
const DEFAULT_ARCHIVE_DIR = path.join(ROOT_DIR, 'data', 'archive');
const DEFAULT_OUTPUT_FILE = path.join(ROOT_DIR, 'data', 'market-summary.json');
const SQM_TO_PING = 0.3025;
const UTF8_BOM = '\uFEFF';
const ENGINE_LABEL = '房地產市調引擎 V1.0.4';
const ENGINE_VERSION = '1.0.4';

const TAIWAN_CITIES = [
  '台北市', '新北市', '基隆市', '桃園市', '新竹市', '新竹縣',
  '苗栗縣', '台中市', '彰化縣', '南投縣', '雲林縣', '嘉義市',
  '嘉義縣', '台南市', '高雄市', '屏東縣', '宜蘭縣', '花蓮縣',
  '台東縣', '澎湖縣', '金門縣', '連江縣',
];

const TAIWAN_CITY_SET = new Set(TAIWAN_CITIES);

const MOI_CITY_CODE_MAP = {
  a: '台北市',
  b: '台中市',
  c: '基隆市',
  d: '台南市',
  e: '高雄市',
  f: '新北市',
  g: '宜蘭縣',
  h: '桃園市',
  i: '嘉義市',
  j: '新竹縣',
  k: '苗栗縣',
  m: '南投縣',
  n: '彰化縣',
  o: '新竹市',
  p: '雲林縣',
  q: '嘉義縣',
  t: '屏東縣',
  u: '花蓮縣',
  v: '台東縣',
  w: '金門縣',
  x: '澎湖縣',
  z: '連江縣',
};

const ARCHIVE_HEADERS = [
  'dedupKey',
  'city',
  'district',
  'tradeDate',
  'buildingType',
  'areaPing',
  'totalPriceWan',
  'unitPriceWan',
  'floor',
  'address',
];

const SIZE_BUCKETS = [
  { range: '15坪以下', min: 0, max: 15 },
  { range: '15-25坪', min: 15, max: 25 },
  { range: '25-35坪', min: 25, max: 35 },
  { range: '35-50坪', min: 35, max: 50 },
  { range: '50坪以上', min: 50, max: null },
];

const PRICE_BUCKETS = [
  { range: '1500萬以下', min: 0, max: 1500 },
  { range: '1500-2500萬', min: 1500, max: 2500 },
  { range: '2500-3500萬', min: 2500, max: 3500 },
  { range: '3500萬以上', min: 3500, max: null },
];

const TAIPEI_DISTRICTS = new Set([
  '中正區', '大同區', '中山區', '松山區', '大安區', '萬華區',
  '信義區', '士林區', '北投區', '內湖區', '南港區', '文山區',
]);

const NEW_TAIPEI_DISTRICTS = new Set([
  '板橋區', '三重區', '中和區', '永和區', '新莊區', '新店區',
  '土城區', '蘆洲區', '樹林區', '汐止區', '鶯歌區', '三峽區',
  '淡水區', '瑞芳區', '五股區', '泰山區', '林口區', '深坑區',
  '石碇區', '坪林區', '三芝區', '石門區', '八里區', '平溪區',
  '雙溪區', '貢寮區', '金山區', '萬里區', '烏來區',
]);

function parseArgs(argv) {
  const args = {
    inputDir: DEFAULT_INPUT_DIR,
    archiveDir: DEFAULT_ARCHIVE_DIR,
    outputFile: DEFAULT_OUTPUT_FILE,
    districts: ['中山區'],
    city: '台北市',
    months: 6,
    all: false,
    merge: false,
    writeArchive: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--districts' && argv[i + 1]) {
      args.districts = argv[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === '--city' && argv[i + 1]) {
      args.city = argv[i + 1].trim();
      i += 1;
    } else if (token === '--input' && argv[i + 1]) {
      args.inputDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--archive' && argv[i + 1]) {
      args.archiveDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--output' && argv[i + 1]) {
      args.outputFile = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--months' && argv[i + 1]) {
      const m = Number(argv[i + 1]);
      if (Number.isFinite(m) && m > 0) args.months = Math.round(m);
      i += 1;
    } else if (token === '--all') {
      args.all = true;
    } else if (token === '--merge') {
      args.merge = true;
    } else if (token === '--no-archive') {
      args.writeArchive = false;
    } else if (token === '--help' || token === '-h') {
      printUsage();
      process.exit(0);
    }
  }

  return args;
}

function printUsage() {
  console.log(`
使用方式:
  node scripts/build-summary.js [選項]

選項:
  --districts <list>  指定行政區（逗號分隔），預設: 中山區
  --city <name>       指定預設縣市名稱，預設: 台北市
  --months <n>        滾動累積與統計時間窗（月），預設: 6
  --all               彙整所有出現的行政區
  --merge             與現有 market-summary.json 合併（保留其他行政區）
  --no-archive        不寫回 data/archive/*-rolling-6m.csv
  --input <dir>       原始 CSV/JSON 資料夾，預設: data/raw
  --archive <dir>     累積檔資料夾，預設: data/archive
  --output <file>     輸出 JSON 路徑，預設: data/market-summary.json
  -h, --help          顯示說明
`);
}

/**
 * 符合 RFC 4180 的 CSV 解析器（支援雙引號欄位、換行、UTF-8 BOM）
 */
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim());
  const records = [];

  for (let r = 1; r < rows.length; r += 1) {
    const cols = rows[r];
    if (cols.every((c) => !c || !c.trim())) continue;

    // 跳過內政部實價登錄 CSV 第二列英文欄位說明列
    if (r === 1 && cols[0] && cols[0].toLowerCase().includes('villages')) {
      continue;
    }

    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      if (headers[c]) {
        obj[headers[c]] = (cols[c] ?? '').trim();
      }
    }
    records.push(obj);
  }

  return records;
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsvText(records) {
  const lines = [ARCHIVE_HEADERS.join(',')];
  for (const rec of records) {
    lines.push(ARCHIVE_HEADERS.map((h) => escapeCsvCell(rec[h] ?? '')).join(','));
  }
  return `${UTF8_BOM}${lines.join('\n')}\n`;
}

function toNumber(val) {
  if (val === null || val === undefined || val === '') return NaN;
  const num = Number(String(val).replace(/,/g, '').trim());
  return Number.isFinite(num) ? num : NaN;
}

function round1(num) {
  return Math.round(num * 10) / 10;
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function normalizeBuildingType(rawType) {
  const s = String(rawType || '').trim();
  if (!s) return '其他';
  if (s.includes('套房')) return '套房';
  if (s.includes('住宅大樓') || s.includes('電梯大樓') || s.includes('大樓')) return '電梯大樓';
  if (s.includes('華廈')) return '華廈';
  if (s.includes('公寓')) return '公寓';
  if (s.includes('透天')) return '透天厝';
  return '其他';
}

function normalizeCityName(raw) {
  const s = String(raw || '').trim().replace(/臺/g, '台');
  if (!s) return '';
  if (TAIWAN_CITY_SET.has(s)) return s;
  return s;
}

function detectCityFromAddress(address) {
  const s = String(address || '').trim().replace(/臺/g, '台');
  if (!s) return '';
  for (const city of TAIWAN_CITIES) {
    if (s.startsWith(city)) return city;
  }
  return '';
}

function detectCityFromFileName(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  if (!base) return '';

  // 內政部標準檔名前綴，例：a_lvr_land_a.csv / f_lvr_land_a.csv
  let m = base.match(/^([a-z])_lvr_land/);
  if (m && MOI_CITY_CODE_MAP[m[1]]) {
    return MOI_CITY_CODE_MAP[m[1]];
  }

  // fetch-raw.js 下載命名，例：moi-115s3-a.csv
  m = base.match(/^moi-\d+s\d+-([a-z])(?:\.|$|-)/);
  if (m && MOI_CITY_CODE_MAP[m[1]]) {
    return MOI_CITY_CODE_MAP[m[1]];
  }

  return '';
}

function resolveCity(row, address, district, sourceFileName, fallbackCity) {
  // (1) 資料列本身有縣市欄位
  const rowCity = normalizeCityName(pickField(row, ['縣市', 'city']));
  if (rowCity) return rowCity;

  // (2) 地址開頭含台灣 22 縣市名稱
  const addrCity = detectCityFromAddress(address);
  if (addrCity) return addrCity;

  // (3) 內政部實價登錄標準檔名前綴
  const fileCity = detectCityFromFileName(sourceFileName);
  if (fileCity) return fileCity;

  // (4) 雙北行政區推斷或預設 fallbackCity
  return inferCity(district, normalizeCityName(fallbackCity));
}

function inferCity(district, fallbackCity) {
  if (TAIPEI_DISTRICTS.has(district)) return '台北市';
  if (NEW_TAIPEI_DISTRICTS.has(district)) return '新北市';
  return normalizeCityName(fallbackCity);
}

function pickField(row, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      const val = row[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return val;
      }
    }
  }
  return '';
}

/**
 * 將民國或西元日期統一轉成 YYYY-MM-DD（無法解析則回傳空字串）
 * 支援例：1150915, 115/09, 115-09-15, 11509, 2026-09-15, 2026/09/15
 */
function parseTradeDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // 已是 YYYY-MM-DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?/);
  if (m) {
    const year = Number(m[1]);
    const month = String(m[2]).padStart(2, '0');
    const day = String(m[3] || '01').padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // 民國年 YYY/MM/DD or YYY/MM
  m = s.match(/^(\d{2,3})[-/](\d{1,2})(?:[-/](\d{1,2}))?/);
  if (m) {
    const year = Number(m[1]) + 1911;
    const month = String(m[2]).padStart(2, '0');
    const day = String(m[3] || '01').padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // 純數字民國年：YYYMMDD（7碼）或 YYYMM（5碼）
  const digits = s.replace(/\D/g, '');
  if (digits.length === 7 || digits.length === 6) {
    const year = Number(digits.slice(0, digits.length - 4)) + 1911;
    const month = digits.slice(-4, -2);
    const day = digits.slice(-2);
    if (Number(month) >= 1 && Number(month) <= 12) {
      return `${year}-${month}-${day}`;
    }
  }
  if (digits.length === 5 || digits.length === 4) {
    const year = Number(digits.slice(0, digits.length - 2)) + 1911;
    const month = digits.slice(-2);
    if (Number(month) >= 1 && Number(month) <= 12) {
      return `${year}-${month}-01`;
    }
  }

  return '';
}

/**
 * 與 parseTradeDate 相同，但若原始資料僅有年月（無日）則回傳 YYYY-MM，避免補假日期 -01
 */
function parseTradeDateDisplay(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // 已是 YYYY-MM-DD 或 YYYY-MM
  let m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/);
  if (m) {
    const year = Number(m[1]);
    const month = String(m[2]).padStart(2, '0');
    return m[3] ? `${year}-${month}-${String(m[3]).padStart(2, '0')}` : `${year}-${month}`;
  }

  // 民國年 YYY/MM/DD or YYY/MM
  m = s.match(/^(\d{2,3})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/);
  if (m) {
    const year = Number(m[1]) + 1911;
    const month = String(m[2]).padStart(2, '0');
    return m[3] ? `${year}-${month}-${String(m[3]).padStart(2, '0')}` : `${year}-${month}`;
  }

  // 純數字民國年：YYYMMDD（7碼/6碼）或 YYYMM（5碼/4碼）
  const digits = s.replace(/\D/g, '');
  if (digits.length === 7 || digits.length === 6) {
    const year = Number(digits.slice(0, digits.length - 4)) + 1911;
    const month = digits.slice(-4, -2);
    const day = digits.slice(-2);
    if (Number(month) >= 1 && Number(month) <= 12) {
      return `${year}-${month}-${day}`;
    }
  }
  if (digits.length === 5 || digits.length === 4) {
    const year = Number(digits.slice(0, digits.length - 2)) + 1911;
    const month = digits.slice(-2);
    if (Number(month) >= 1 && Number(month) <= 12) {
      return `${year}-${month}`;
    }
  }

  return parseTradeDate(raw);
}

function makeDedupKey(rec) {
  if (rec.dedupKey) return rec.dedupKey;
  return [
    rec.city,
    rec.district,
    rec.tradeDate || '',
    String(rec.address || '').replace(/\s+/g, ''),
    String(rec.floor || '').replace(/\s+/g, ''),
    round1(rec.areaPing),
    round1(rec.totalPriceWan),
  ].join('|');
}

/**
 * 將單筆實價登錄原始資料列轉成標準格式。
 * 相容 4 種格式：archive CSV / 內政部季報 / 臺北市實價周報 / 新北市 OpenAPI
 */
function normalizeRecord(row, fallbackCity, options = {}) {
  const district = String(
    pickField(row, ['鄉鎮市區', '行政區(DISTRICT)', '行政區', 'DISTRICT', 'district'])
  ).trim();
  if (!district) return null;

  // 排除臺北市實價周報裡的租賃案件
  const caseType = String(
    pickField(row, ['成交案件類型(CASE_T)', '成交案件類型', 'CASE_T', 'case_t'])
  ).trim();
  if (caseType && caseType.includes('租賃')) {
    return null;
  }

  // 排除純土地 / 純車位
  const tradeTarget = String(
    pickField(row, [
      '交易標的',
      '交易標的/租賃標的(CASE_F)',
      '交易標的/租賃標的',
      'CASE_F',
      'case_f',
      'rps01',
      'target',
    ])
  ).trim();
  if (tradeTarget && !tradeTarget.includes('房地') && !tradeTarget.includes('建物')) {
    return null;
  }

  const buildingType = normalizeBuildingType(
    pickField(row, ['建物型態', '建物型態(BUITYPE)', 'BUITYPE', 'buitype', 'rps11', 'buildingType', 'type'])
  );

  // 面積（坪）
  let areaPing = toNumber(
    pickField(row, [
      'areaPing',
      '建物移轉總面積(坪)/租賃總面積(坪)(FAREA)',
      '建物移轉總面積(坪)',
      '建物坪數',
      'FAREA',
      'farea',
      'size',
    ])
  );
  if (!Number.isFinite(areaPing)) {
    const areaSqm = toNumber(
      pickField(row, ['建物移轉總面積平方公尺', 'rps15_area', 'areaSqm'])
    );
    if (Number.isFinite(areaSqm)) {
      areaPing = areaSqm * SQM_TO_PING;
    }
  }

  // 總價（萬元）
  let totalPriceWan = toNumber(
    pickField(row, [
      'totalPriceWan',
      '交易總價(萬元)/租賃總價(萬元)(TPRICE)',
      '交易總價(萬元)',
      '總價萬元',
      'TPRICE',
      'tprice',
      'price',
    ])
  );
  if (!Number.isFinite(totalPriceWan)) {
    const totalPriceNtd = toNumber(
      pickField(row, ['總價元', 'rps21_amountsunitdollars', 'totalPriceNtd', 'totalPrice'])
    );
    if (Number.isFinite(totalPriceNtd)) {
      totalPriceWan = totalPriceNtd / 10000;
    }
  }

  // 單價（萬/坪）
  let unitPriceWan = toNumber(
    pickField(row, [
      'unitPriceWan',
      '交易單價(萬元/坪)/租賃單價(元/坪)(UPRICE)',
      '交易單價(萬元/坪)',
      '單價萬坪',
      'UPRICE',
      'uprice',
    ])
  );
  if (!Number.isFinite(unitPriceWan)) {
    const unitPriceSqm = toNumber(
      pickField(row, ['單價元平方公尺', 'rps22_amountsunitdollars', 'unitPricePerSqm'])
    );
    if (Number.isFinite(unitPriceSqm) && unitPriceSqm > 0) {
      unitPriceWan = (unitPriceSqm / SQM_TO_PING) / 10000;
    } else if (Number.isFinite(totalPriceWan) && Number.isFinite(areaPing) && areaPing > 0) {
      unitPriceWan = totalPriceWan / areaPing;
    }
  }

  if ((!Number.isFinite(unitPriceWan) || unitPriceWan <= 0) && totalPriceWan > 0 && areaPing > 0) {
    unitPriceWan = totalPriceWan / areaPing;
  }

  if (
    !Number.isFinite(areaPing) || areaPing <= 0 ||
    !Number.isFinite(totalPriceWan) || totalPriceWan <= 0 ||
    !Number.isFinite(unitPriceWan) || unitPriceWan <= 0
  ) {
    return null;
  }

  const rawTradeDate = pickField(row, [
    'tradeDate',
    '交易年月日',
    '交易年月(SDATE)',
    '交易年月',
    'SDATE',
    'sdate',
    'rps07_yyymmddroc',
  ]);
  const tradeDate = parseTradeDate(rawTradeDate);
  const tradeDateDisplay = parseTradeDateDisplay(rawTradeDate);
  const address = String(
    pickField(row, [
      'address',
      '土地區段位置建物區段門牌',
      '土地區段位置或建物區門牌(LOCATION)',
      '土地區段位置或建物區門牌',
      'LOCATION',
      'location',
      'rps02',
    ])
  ).trim();
  const city = resolveCity(row, address, district, options.sourceFileName, fallbackCity);
  const floor = String(
    pickField(row, ['floor', '移轉層次', '移轉層次(SBUILD)', 'SBUILD', 'sbuild', 'rps09'])
  ).trim();

  const normalized = {
    dedupKey: String(row.dedupKey || '').trim(),
    city,
    district,
    tradeDate,
    tradeDateDisplay,
    buildingType,
    areaPing: round2(areaPing),
    totalPriceWan: round1(totalPriceWan),
    unitPriceWan: round1(unitPriceWan),
    floor,
    address,
  };
  normalized.dedupKey = makeDedupKey(normalized);
  return normalized;
}

function getCutoffDateIso(months, now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()));
  return d.toISOString().slice(0, 10);
}

/**
 * 合併並去重（同 key 以較完整或較新讀入者覆蓋），並保留近 N 個月資料
 */
function deduplicateAndFilterWindow(records, months, now = new Date()) {
  const cutoffIso = getCutoffDateIso(months, now);
  const byKey = new Map();

  for (const rec of records) {
    if (rec.tradeDate && rec.tradeDate < cutoffIso) continue;
    byKey.set(rec.dedupKey, rec);
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const da = a.tradeDate || '';
    const db = b.tradeDate || '';
    if (da !== db) return db.localeCompare(da);
    return a.district.localeCompare(b.district, 'zh-Hant');
  });
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  if (sortedNums.length === 1) return sortedNums[0];
  const idx = (sortedNums.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;
  return sortedNums[lo] * (1 - weight) + sortedNums[hi] * weight;
}

function findBucket(value, buckets) {
  for (const b of buckets) {
    const aboveMin = value >= b.min;
    const belowMax = b.max === null || value < b.max;
    if (aboveMin && belowMax) return b;
  }
  return buckets[buckets.length - 1];
}

/**
 * 計算紀錄集合中的實際最早與最晚成交日期
 * - 若原始資料含日，格式為 YYYY-MM-DD
 * - 若原始資料僅有年月，格式為 YYYY-MM
 */
function computeTradeDateRange(records) {
  let oldestKey = '';
  let oldestVal = null;
  let latestKey = '';
  let latestVal = null;

  for (const rec of records) {
    const display = String(rec?.tradeDateDisplay || rec?.tradeDate || '').trim();
    if (!display) continue;
    // 用於排序比較的鍵：若僅 YYYY-MM，補 -01 僅供比大小，不更動回傳顯示值
    const compareKey = /^\d{4}-\d{2}$/.test(display) ? `${display}-01` : (rec?.tradeDate || display);
    if (!oldestKey || compareKey < oldestKey) {
      oldestKey = compareKey;
      oldestVal = display;
    }
    if (!latestKey || compareKey > latestKey) {
      latestKey = compareKey;
      latestVal = display;
    }
  }

  return {
    oldestTradeDate: oldestVal,
    latestTradeDate: latestVal,
  };
}

/**
 * 共用核心統計函式：計算單一集合紀錄的 sampleCount、起迄成交日、平均/中位數單價、P25–P75 區間與熱銷排行
 */
function computeStatsBlock(records) {
  const count = records.length;
  const { oldestTradeDate, latestTradeDate } = computeTradeDateRange(records);

  // 1. 各建物類型單價（平均 / 中位數 / P25–P75 常見區間）與占比
  const typeStats = new Map();
  for (const rec of records) {
    const entry = typeStats.get(rec.buildingType) || { units: [], sumUnit: 0, count: 0 };
    entry.units.push(rec.unitPriceWan);
    entry.sumUnit += rec.unitPriceWan;
    entry.count += 1;
    typeStats.set(rec.buildingType, entry);
  }

  const avgUnitPrice = {};
  const medianUnitPrice = {};
  const priceRangeP25P75 = {};
  const popularTypes = [];

  for (const [name, stat] of typeStats.entries()) {
    const sorted = stat.units.slice().sort((a, b) => a - b);
    avgUnitPrice[name] = round1(stat.sumUnit / stat.count);
    medianUnitPrice[name] = round1(percentile(sorted, 0.5));
    priceRangeP25P75[name] = {
      p25: round1(percentile(sorted, 0.25)),
      p75: round1(percentile(sorted, 0.75)),
    };
    popularTypes.push({
      name,
      ratio: round1((stat.count / count) * 100),
    });
  }
  popularTypes.sort((a, b) => b.ratio - a.ratio);

  // 2. 熱銷坪數帶排行
  const sizeCounts = new Map(SIZE_BUCKETS.map((b) => [b.range, 0]));
  for (const rec of records) {
    const bucket = findBucket(rec.areaPing, SIZE_BUCKETS);
    sizeCounts.set(bucket.range, (sizeCounts.get(bucket.range) || 0) + 1);
  }
  const popularSizeRanges = SIZE_BUCKETS.map((b) => ({
    range: b.range,
    min: b.min,
    max: b.max,
    ratio: round1(((sizeCounts.get(b.range) || 0) / count) * 100),
  })).sort((a, b) => b.ratio - a.ratio);

  // 3. 熱銷總價帶排行
  const priceCounts = new Map(PRICE_BUCKETS.map((b) => [b.range, 0]));
  for (const rec of records) {
    const bucket = findBucket(rec.totalPriceWan, PRICE_BUCKETS);
    priceCounts.set(bucket.range, (priceCounts.get(bucket.range) || 0) + 1);
  }
  const popularPriceRanges = PRICE_BUCKETS.map((b) => ({
    range: b.range,
    min: b.min,
    max: b.max,
    ratio: round1(((priceCounts.get(b.range) || 0) / count) * 100),
  })).sort((a, b) => b.ratio - a.ratio);

  return {
    sampleCount: count,
    oldestTradeDate,
    latestTradeDate,
    avgUnitPrice,
    medianUnitPrice,
    priceRangeP25P75,
    popularTypes,
    popularSizeRanges,
    popularPriceRanges,
  };
}

function computeDistrictSummary(district, records) {
  const city = normalizeCityName(records[0]?.city) || inferCity(district, '台北市');
  return {
    city,
    district,
    ...computeStatsBlock(records),
  };
}

function computeCitySummary(city, records) {
  const normalizedCity = normalizeCityName(city);
  return {
    city: normalizedCity,
    label: normalizedCity,
    ...computeStatsBlock(records),
  };
}

function computeNationalSummary(records) {
  if (!records || records.length === 0) return null;
  return {
    scope: 'national',
    label: '全台',
    ...computeStatsBlock(records),
  };
}

/**
 * 判斷紀錄是否屬於雙北 41 區（嚴格防跨縣市同名行政區污染）
 */
function isDualCityDistrictRecord(rec) {
  const city = normalizeCityName(rec?.city);
  const district = String(rec?.district || '').trim();
  if (!district) return false;
  if (city === '台北市' && TAIPEI_DISTRICTS.has(district)) return true;
  if (city === '新北市' && NEW_TAIPEI_DISTRICTS.has(district)) return true;
  return false;
}

/**
 * 建立 V1.0.3 三層彙總結構：national / cities / districts
 */
function buildMarketSummary(merged, options = {}) {
  const {
    all = true,
    targetDistricts = ['中山區'],
    months = 6,
    existingDistricts = {},
    existingCities = {},
    updatedAt = new Date().toISOString().slice(0, 10),
  } = options;

  const targetSet = new Set(targetDistricts);

  // 1. 全台彙總
  const national = computeNationalSummary(merged);

  // 2. 台灣 22 縣市彙總（僅輸出有實際資料的縣市）
  const cityGroups = new Map();
  for (const rec of merged) {
    const city = normalizeCityName(rec.city);
    if (!TAIWAN_CITY_SET.has(city)) continue;
    const list = cityGroups.get(city) || [];
    list.push(rec);
    cityGroups.set(city, list);
  }

  const nextCities = { ...existingCities };
  for (const city of TAIWAN_CITIES) {
    const list = cityGroups.get(city);
    if (list && list.length > 0) {
      nextCities[city] = computeCitySummary(city, list);
    }
  }

  // 3. 雙北 41 區彙總（嚴格排除外縣市同名行政區）
  const districtGroups = new Map();
  for (const rec of merged) {
    if (!isDualCityDistrictRecord(rec)) continue;
    if (!all && !targetSet.has(rec.district)) continue;
    const list = districtGroups.get(rec.district) || [];
    list.push(rec);
    districtGroups.set(rec.district, list);
  }

  const nextDistricts = { ...existingDistricts };
  for (const [district, list] of districtGroups.entries()) {
    nextDistricts[district] = computeDistrictSummary(district, list);
  }

  return {
    updatedAt,
    engine: ENGINE_LABEL,
    version: ENGINE_VERSION,
    windowMonths: months,
    oldestTradeDate: national?.oldestTradeDate ?? null,
    latestTradeDate: national?.latestTradeDate ?? null,
    note: `由 scripts/build-summary.js 依近 ${months} 個月去重實價登錄資料自動計算產生（含全台、縣市與雙北 41 區三層彙總）。`,
    national,
    cities: nextCities,
    districts: nextDistricts,
    _meta: {
      cityCount: cityGroups.size,
      districtCount: districtGroups.size,
    },
  };
}

function loadRecordsFromDir(dir, fallbackCity) {
  if (!fs.existsSync(dir)) {
    return { files: [], records: [] };
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(csv|json)$/i.test(f))
    .sort();

  const records = [];
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const content = fs.readFileSync(fullPath, 'utf8');
    let rawRows = [];

    if (file.toLowerCase().endsWith('.csv')) {
      rawRows = parseCsv(content);
    } else if (file.toLowerCase().endsWith('.json')) {
      const parsed = JSON.parse(content);
      rawRows = Array.isArray(parsed)
        ? parsed
        : (parsed.data || parsed.records || parsed.result?.results || []);
    }

    for (const row of rawRows) {
      const normalized = normalizeRecord(row, fallbackCity, { sourceFileName: file });
      if (normalized) records.push(normalized);
    }
  }

  return { files, records };
}

function writeRollingArchives(archiveDir, records, months) {
  fs.mkdirSync(archiveDir, { recursive: true });
  const taipei = [];
  const ntpc = [];
  const other = [];

  for (const rec of records) {
    const city = normalizeCityName(rec.city);
    if (city === '台北市') {
      taipei.push(rec);
    } else if (city === '新北市') {
      ntpc.push(rec);
    } else {
      other.push(rec);
    }
  }

  const written = [];
  if (taipei.length > 0) {
    const file = path.join(archiveDir, `taipei-rolling-${months}m.csv`);
    fs.writeFileSync(file, toCsvText(taipei), 'utf8');
    written.push({ file, count: taipei.length });
  }
  if (ntpc.length > 0) {
    const file = path.join(archiveDir, `ntpc-rolling-${months}m.csv`);
    fs.writeFileSync(file, toCsvText(ntpc), 'utf8');
    written.push({ file, count: ntpc.length });
  }
  if (other.length > 0) {
    const file = path.join(archiveDir, `other-rolling-${months}m.csv`);
    fs.writeFileSync(file, toCsvText(other), 'utf8');
    written.push({ file, count: other.length });
  }
  return written;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const archived = loadRecordsFromDir(args.archiveDir, args.city);
  const raw = loadRecordsFromDir(args.inputDir, args.city);

  const totalFiles = archived.files.length + raw.files.length;
  if (totalFiles === 0) {
    console.log(`[build-summary] 在 ${args.archiveDir} 與 ${args.inputDir} 找不到任何 CSV 或 JSON 檔案。`);
    console.log('[build-summary] 未覆寫現有輸出檔案。請放入實價登錄檔案後再重新執行。');
    return;
  }

  // 先載入既有 archive，再用 raw 覆蓋/補充，最後去重並保留近 N 個月
  const merged = deduplicateAndFilterWindow(
    [...archived.records, ...raw.records],
    args.months
  );

  if (args.writeArchive && merged.length > 0) {
    const saved = writeRollingArchives(args.archiveDir, merged, args.months);
    for (const item of saved) {
      console.log(`[build-summary] 已更新累積檔：${item.file}（${item.count} 筆，近 ${args.months} 個月去重）`);
    }
  }

  if (merged.length === 0) {
    console.warn(`[build-summary] 已處理 ${totalFiles} 個檔案，但近 ${args.months} 個月內無有效資料。`);
    return;
  }

  let existingDistricts = {};
  let existingCities = {};
  if (args.merge && fs.existsSync(args.outputFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(args.outputFile, 'utf8'));
      existingDistricts = existing.districts || {};
      existingCities = existing.cities || {};
    } catch (err) {
      console.warn(`[build-summary] 讀取既有檔案失敗，將忽略 --merge：${err.message}`);
    }
  }

  const built = buildMarketSummary(merged, {
    all: args.all,
    targetDistricts: args.districts,
    months: args.months,
    existingDistricts,
    existingCities,
  });
  const { _meta, ...output } = built;

  fs.mkdirSync(path.dirname(args.outputFile), { recursive: true });
  fs.writeFileSync(args.outputFile, `${JSON.stringify(output, null, 2)}\n`, 'utf8');

  console.log(`[build-summary] 完成！${ENGINE_LABEL}（統計區間：近 ${args.months} 個月，去重後共 ${merged.length} 筆）`);
  console.log(
    `[build-summary] 涵蓋縣市：${_meta.cityCount} 個｜雙北行政區：${_meta.districtCount} 區 -> ${args.outputFile}`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  TAIWAN_CITIES,
  MOI_CITY_CODE_MAP,
  TAIPEI_DISTRICTS,
  NEW_TAIPEI_DISTRICTS,
  parseCsv,
  parseTradeDate,
  parseTradeDateDisplay,
  normalizeBuildingType,
  normalizeCityName,
  detectCityFromAddress,
  detectCityFromFileName,
  resolveCity,
  normalizeRecord,
  deduplicateAndFilterWindow,
  isDualCityDistrictRecord,
  computeTradeDateRange,
  computeStatsBlock,
  computeDistrictSummary,
  computeCitySummary,
  computeNationalSummary,
  buildMarketSummary,
  toCsvText,
};

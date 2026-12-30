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
const DEFAULT_COMPS_DIR = path.join(ROOT_DIR, 'data', 'comps');
const DEFAULT_MODULES_DIR = path.join(ROOT_DIR, 'data', 'modules');
const DEFAULT_TOPOLOGY_FILE = path.join(ROOT_DIR, 'data', 'topology', 'zhongshan-b01.json');
const DEFAULT_OUTPUT_FILE = path.join(ROOT_DIR, 'data', 'market-summary.json');
const SQM_TO_PING = 0.3025;
const UTF8_BOM = '\uFEFF';
const ENGINE_LABEL = '房地產市調引擎 V1.1.1';
const ENGINE_VERSION = '1.1.1';
const MAX_COMPS_PER_DISTRICT = 800;
const MIN_REASONABLE_UNIT_PRICE = 5;   // 萬/坪，過濾明顯異常低價
const MAX_REASONABLE_UNIT_PRICE = 400; // 萬/坪，過濾明顯異常高價

const MARKET_SCOPE = {
  taipei: 'detailed',
  newTaipei: 'detailed',
  otherCities: 'district',
};

const GEO_PRECISION = {
  detailed: ['city', 'district', 'li', 'zone', 'road', 'address', 'coordinate'],
  district: ['city', 'district'],
};

let Topology = null;
try {
  Topology = require(path.join(ROOT_DIR, 'engine', 'topology.js'));
} catch (_) {
  Topology = null;
}

const AGE_BANDS = [
  { key: '0-15年', min: 0, max: 15 },
  { key: '15-30年', min: 15, max: 30 },
  { key: '30年以上', min: 30, max: null },
];

const SPECIAL_NOTE_REGEX = /親友|員工|二親等|關係人|共有人|特殊關係|急售|急買|毛胚|增建|含裝潢|裝潢|法拍|瑕疵|未登記|頂樓加蓋|陽台外推|夾層|債權|抵償|借名|合建|解除契約|地上權/;

const SPECIAL_TAG_RULES = [
  { tag: '親友關係', regex: /親友|員工|二親等|關係人|共有人|特殊關係/ },
  { tag: '法拍', regex: /法拍/ },
  { tag: '裝潢', regex: /含裝潢|裝潢/ },
  { tag: '增建', regex: /增建|頂樓加蓋|陽台外推|夾層|未登記/ },
  { tag: '毛胚', regex: /毛胚/ },
  { tag: '急售', regex: /急售|急買/ },
  { tag: '合建', regex: /合建/ },
  { tag: '瑕疵', regex: /瑕疵/ },
  { tag: '其他特殊', regex: /債權|抵償|借名|解除契約|地上權/ },
];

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
  'tradeDateDisplay',
  'community',
  'road',
  'age',
  'floorNum',
  'totalFloors',
  'rooms',
  'hasParking',
  'parkingPriceWan',
  'parkingAreaPing',
  'isSpecial',
  'source',
  'rawId',
  'specialTags',
  'zoneId',
  'liName',
  'topologyVersion',
  'ambiguous',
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
    compsDir: DEFAULT_COMPS_DIR,
    modulesDir: DEFAULT_MODULES_DIR,
    outputFile: DEFAULT_OUTPUT_FILE,
    districts: ['中山區'],
    city: '台北市',
    months: 6,
    all: false,
    merge: false,
    writeArchive: true,
    writeComps: true,
    writeModules: true,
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
    } else if (token === '--comps' && argv[i + 1]) {
      args.compsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--modules' && argv[i + 1]) {
      args.modulesDir = path.resolve(argv[i + 1]);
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
    } else if (token === '--no-comps') {
      args.writeComps = false;
    } else if (token === '--no-modules') {
      args.writeModules = false;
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

const CHINESE_DIGITS = {
  零: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseChineseFloorNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
  }
  const s = String(raw).trim();
  if (!s || s === '全' || s.includes('地下')) return null;

  // 若為「五層,六層」等多層移轉，取第一層
  const firstPart = s.split(/[,，、~～-]/)[0].trim();

  // 先嘗試阿拉伯數字
  const numMatch = firstPart.match(/(\d+)/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }

  // 解析中文數字（例：七層 -> 7, 十層 -> 10, 十四層 -> 14, 二十三層 -> 23）
  const cnMatch = firstPart.match(/([零一二兩三四五六七八九十百]+)/);
  if (!cnMatch) return null;
  const cn = cnMatch[1];

  let total = 0;
  let current = 0;
  for (const ch of cn) {
    if (ch in CHINESE_DIGITS) {
      current = CHINESE_DIGITS[ch];
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    }
  }
  total += current;
  return total > 0 ? total : null;
}

function parseFloorPair(rawFloor, rawTotalFloors, explicitFl, explicitFt) {
  let fl = toNumber(explicitFl);
  fl = Number.isFinite(fl) && fl > 0 ? Math.round(fl) : parseChineseFloorNumber(rawFloor);

  let ft = toNumber(explicitFt);
  ft = Number.isFinite(ft) && ft > 0 ? Math.round(ft) : parseChineseFloorNumber(rawTotalFloors);

  // 防呆：若移轉樓層大於總樓層，自動對調以確保 fl <= ft
  if (fl !== null && ft !== null && fl > 0 && ft > 0 && fl > ft) {
    const tmp = fl;
    fl = ft;
    ft = tmp;
  }

  return { fl, ft };
}

/**
 * 嚴格提取純路段名（保留 XX大道／路／街＋X段），徹底剝除縣市、行政區、巷、弄、號、樓、室
 */
function extractPureRoadName(address, city, district) {
  let s = String(address || '').trim().replace(/臺/g, '台');
  if (!s) return '';

  // 剝除開頭縣市名稱
  const normCity = normalizeCityName(city);
  if (normCity && s.startsWith(normCity)) {
    s = s.slice(normCity.length).trim();
  } else {
    for (const c of TAIWAN_CITIES) {
      if (s.startsWith(c)) {
        s = s.slice(c.length).trim();
        break;
      }
    }
  }

  // 剝除開頭行政區名稱
  const normDist = String(district || '').trim();
  if (normDist && s.startsWith(normDist)) {
    s = s.slice(normDist.length).trim();
  }

  // 剝除開頭里/鄰名稱（例：中原里民生東路二段 -> 民生東路二段）
  const liMatch = s.match(/^([^路街大道\d]{1,4}里)(?:\d+鄰)?/);
  if (liMatch) {
    s = s.slice(liMatch[0].length).trim();
  }

  // 先切掉 巷/弄/號/樓/室 之後的內容，避免誤抓
  const head = s.split(/[巷弄號樓室之\d]/)[0];

  // 優先匹配「XX大道／路／街（＋X段）」
  const roadMatch = s.match(/^([^巷弄號樓室\s]+?(?:大道|路|街)(?:[一二三四五六七八九十\d]+段)?)/);
  if (roadMatch) {
    return roadMatch[1].trim();
  }

  // 次佳：若無路名但有不含數字/門牌的純地名/街廓文字
  const cleanHead = head.trim();
  if (cleanHead && !/[巷弄號樓室]/.test(cleanHead)) {
    return cleanHead.replace(/^[0-9]+/, '').trim();
  }
  return '';
}

function computeAgeAtTrade(rawCompletion, tradeDateIso, rawExplicitAge) {
  const explicit = toNumber(rawExplicitAge);
  if (Number.isFinite(explicit)) {
    const rounded = Math.round(explicit);
    return rounded >= 0 && rounded <= 120 ? rounded : null;
  }

  const completionIso = parseTradeDate(rawCompletion);
  if (!completionIso) return null;

  const refIso = tradeDateIso || new Date().toISOString().slice(0, 10);
  const compMs = Date.parse(`${completionIso}T00:00:00Z`);
  const refMs = Date.parse(`${refIso}T00:00:00Z`);
  if (!Number.isFinite(compMs) || !Number.isFinite(refMs)) return null;

  const diffYears = (refMs - compMs) / (365.25 * 24 * 3600 * 1000);
  const age = diffYears < 0 && diffYears > -1 ? 0 : Math.floor(diffYears);
  if (age < 0 || age > 120) return null;
  return age;
}

/**
 * 單價口徑：若同時具有效車位總價（>0）與車位坪數（>0）且扣除後總價/坪數皆 >0，
 * 優先回傳拆車位後純屋單價（萬/坪）
 */
function computeUnitPriceExcludingParking({
  totalPriceWan,
  areaPing,
  unitPriceWan,
  parkingPriceWan,
  parkingAreaPing,
}) {
  if (parkingPriceWan > 0 && parkingAreaPing > 0) {
    const netPrice = totalPriceWan - parkingPriceWan;
    const netArea = areaPing - parkingAreaPing;
    if (netPrice > 0 && netArea > 0) {
      return netPrice / netArea;
    }
  }
  return unitPriceWan;
}

function hasSpecialNote(note, rawFlag) {
  const flagStr = String(rawFlag ?? '').trim();
  if (flagStr === '1' || flagStr === '0') return Number(flagStr);
  return SPECIAL_NOTE_REGEX.test(String(note || '')) ? 1 : 0;
}

function classifySpecialTags(note, rawTags) {
  if (rawTags && String(rawTags).trim()) {
    return String(rawTags)
      .split(/[|,，、]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const text = String(note || '');
  if (!text) return [];
  const tags = [];
  for (const rule of SPECIAL_TAG_RULES) {
    if (rule.regex.test(text)) tags.push(rule.tag);
  }
  return tags;
}

function inferSourceFromFileName(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  if (!base) return 'manual';
  if (base.includes('rolling')) return 'archive';
  if (base.includes('taipei-weekly') || base.includes('rpweekdata')) return 'taipei_api';
  if (base.includes('ntpc-sales')) return 'ntpc_openapi';
  if (/_lvr_land/i.test(base) || /^moi-\d+s\d+/i.test(base)) return 'moi_csv';
  return 'manual';
}

function loadTopologyIfExists(filePath = DEFAULT_TOPOLOGY_FILE) {
  if (!Topology || !filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.warn(`[build-summary] 讀取拓撲底圖失敗（將略過定位）：${err.message}`);
    return null;
  }
}

function findAgeBand(age) {
  if (age === null || age === undefined || !Number.isFinite(age) || age < 0 || age > 120) {
    return null;
  }
  for (const band of AGE_BANDS) {
    if (age >= band.min && (band.max === null || age < band.max)) {
      return band;
    }
  }
  return null;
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
      '土地位置建物門牌',
      '土地位置建物門牌(LOCATION)',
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
  const rawTotalFloors = pickField(row, ['總樓層數', '總樓層數(TBUILD)', 'TBUILD', 'tbuild', 'rps10']);
  const { fl: floorNum, ft: totalFloors } = parseFloorPair(floor, rawTotalFloors, row.floorNum, row.totalFloors);

  const community = String(
    pickField(row, ['community', '社區名稱', '建案名稱', '預售屋建案名稱(BUILD_NAME)', 'BUILD_NAME', 'build_name'])
  ).replace(/\s+/g, ' ').trim();
  const road = String(row.road || '').trim() || extractPureRoadName(address, city, district);

  const rawCompletion = pickField(row, ['建築完成年月', '建築完成年月(FDATE)', 'FDATE', 'fdate', 'rps14_yyymmddroc']);
  const age = computeAgeAtTrade(rawCompletion, tradeDate, row.age);

  const rawRooms = toNumber(
    pickField(row, ['rooms', '建物現況格局-房', '建物現況格局_房(BUILD_R)', 'BUILD_R', 'build_r', 'rps16_quantity'])
  );
  const rooms = Number.isFinite(rawRooms) && rawRooms >= 0 ? Math.round(rawRooms) : null;

  // 車位資訊（相容 Archive / 台北市周報[萬,坪] / 內政部與新北市[元,m²]）
  const rawParkingType = String(
    pickField(row, ['車位類別', '車位類別及數量(PARKTYPE)', 'PARKTYPE', 'parktype', 'rps23'])
  ).trim();

  let parkingPriceWan = toNumber(
    pickField(row, ['parkingPriceWan', '車位移轉總價(萬元)/車位租賃總價(元)(PPRICE)', '車位移轉總價(萬元)', 'PPRICE', 'pprice'])
  );
  if (!Number.isFinite(parkingPriceWan)) {
    const parkingPriceNtd = toNumber(pickField(row, ['車位總價元', 'rps25_amountsunitdollars']));
    parkingPriceWan = Number.isFinite(parkingPriceNtd) && parkingPriceNtd > 0 ? parkingPriceNtd / 10000 : 0;
  } else if (parkingPriceWan < 0) {
    parkingPriceWan = 0;
  }

  let parkingAreaPing = toNumber(
    pickField(row, ['parkingAreaPing', '車位移轉總面積(坪)/車位租賃總面積(坪)(PAREA)', '車位移轉總面積(坪)', 'PAREA', 'parea'])
  );
  if (!Number.isFinite(parkingAreaPing)) {
    const parkingAreaSqm = toNumber(pickField(row, ['車位移轉總面積平方公尺', 'rps24_area']));
    parkingAreaPing = Number.isFinite(parkingAreaSqm) && parkingAreaSqm > 0 ? parkingAreaSqm * SQM_TO_PING : 0;
  } else if (parkingAreaPing < 0) {
    parkingAreaPing = 0;
  }

  const explicitHasParking = String(row.hasParking ?? '').trim();
  const hasParking =
    explicitHasParking === '1' || explicitHasParking === '0'
      ? Number(explicitHasParking)
      : (rawParkingType || parkingPriceWan > 0 || parkingAreaPing > 0 || tradeTarget.includes('車位') ? 1 : 0);

  // 優先使用拆車位後純屋單價
  const effectiveUnitPrice = computeUnitPriceExcludingParking({
    totalPriceWan,
    areaPing,
    unitPriceWan,
    parkingPriceWan,
    parkingAreaPing,
  });

  // 異常單價檢查（避免極端錯誤資料進入估價與統計）
  if (
    !options.skipAnomalyCheck &&
    (effectiveUnitPrice < MIN_REASONABLE_UNIT_PRICE || effectiveUnitPrice > MAX_REASONABLE_UNIT_PRICE)
  ) {
    if (options.qualityStats) {
      options.qualityStats.rejectedAnomalyCount = (options.qualityStats.rejectedAnomalyCount || 0) + 1;
    }
    return null;
  }

  const note = String(pickField(row, ['備註', '備註(RMNOTE)', 'RMNOTE', 'rmnote', 'rps26'])).trim();
  const specialTagsArr = classifySpecialTags(note, row.specialTags);
  const isSpecial = specialTagsArr.length > 0 ? 1 : hasSpecialNote(note, row.isSpecial);

  const source = String(row.source || '').trim() || inferSourceFromFileName(options.sourceFileName);
  const rawId = String(
    pickField(row, ['rawId', '編號', 'rps27', '_id', 'serialNumber', '移轉編號', 'rps32'])
  ).trim();

  // V1.1.0：若有拓撲底圖且為目標行政區，自動定位 Z1–Z4 與里別
  let zoneId = String(row.zoneId || '').trim();
  let liName = String(row.liName || '').trim();
  let topologyVersion = String(row.topologyVersion || '').trim();
  let ambiguous = String(row.ambiguous ?? '').trim() === '1' ? 1 : 0;

  if (!zoneId && Topology && options.topology && city === options.topology.city && district === options.topology.district) {
    const geo = Topology.locateAddress(address || `${city}${district}${road}`, options.topology);
    if (geo && geo.zoneId) {
      zoneId = geo.zoneId;
      liName = geo.liName || '';
      topologyVersion = geo.topologyVersion || options.topology.topologyVersion || '';
      ambiguous = geo.ambiguous ? 1 : 0;
    }
  }

  const normalized = {
    dedupKey: String(row.dedupKey || '').trim(),
    city,
    district,
    tradeDate,
    tradeDateDisplay,
    buildingType,
    areaPing: round2(areaPing),
    totalPriceWan: round1(totalPriceWan),
    unitPriceWan: round1(effectiveUnitPrice),
    floor,
    address,
    community,
    road,
    age,
    floorNum,
    totalFloors,
    rooms,
    hasParking,
    parkingPriceWan: parkingPriceWan > 0 ? round1(parkingPriceWan) : 0,
    parkingAreaPing: parkingAreaPing > 0 ? round2(parkingAreaPing) : 0,
    isSpecial,
    source,
    rawId,
    specialTags: specialTagsArr.join('|'),
    zoneId,
    liName,
    topologyVersion,
    ambiguous,
  };
  normalized.dedupKey = makeDedupKey(normalized);
  return normalized;
}

function getCutoffDateIso(months, now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()));
  return d.toISOString().slice(0, 10);
}

function recordCompletenessScore(rec) {
  let score = 0;
  if (rec.address) score += 8;
  if (rec.road) score += 6;
  if (rec.zoneId) score += 5;
  if (rec.liName) score += 4;
  if (rec.community) score += 2;
  if (rec.rawId) score += 3;
  if (rec.age !== null && rec.age !== undefined) score += 2;
  if (rec.floorNum !== null && rec.floorNum !== undefined) score += 1;
  if (rec.totalFloors !== null && rec.totalFloors !== undefined) score += 1;
  if (rec.parkingPriceWan > 0 && rec.parkingAreaPing > 0) score += 1;
  return score;
}

function makeCoreSignature(rec) {
  return [
    rec.city,
    rec.district,
    rec.tradeDate || '',
    String(rec.floor || '').replace(/\s+/g, ''),
    round1(rec.areaPing),
    round1(rec.totalPriceWan),
  ].join('|');
}

function pickMoreCompleteRecord(prev, next) {
  const prevScore = recordCompletenessScore(prev);
  const nextScore = recordCompletenessScore(next);
  if (nextScore > prevScore) return next;
  if (prevScore > nextScore) return prev;
  // 同完整度時，優先採新讀入者（raw 覆蓋 archive）
  return next;
}

/**
 * 合併並去重（優先保留 address / road / zoneId / liName 非空的較完整紀錄），
 * 並以 rawId 與核心交易簽章自動回填舊 archive 中的空地址 moi_csv 紀錄。
 */
function deduplicateAndFilterWindow(records, months, now = new Date()) {
  const cutoffIso = getCutoffDateIso(months, now);
  const byKey = new Map();
  const keyByRawId = new Map();
  const emptyAddrKeysBySig = new Map();
  const fullAddrKeysBySig = new Map();

  for (const rec of records) {
    if (rec.tradeDate && rec.tradeDate < cutoffIso) continue;

    // 1. 相同 dedupKey 直接擇優保留
    if (byKey.has(rec.dedupKey)) {
      byKey.set(rec.dedupKey, pickMoreCompleteRecord(byKey.get(rec.dedupKey), rec));
      continue;
    }

    // 2. 相同 rawId（跨空地址/有地址重抓同一筆）擇優合併
    const rawIdKey = rec.rawId ? `${rec.city}|${rec.district}|${rec.rawId}` : '';
    if (rawIdKey && keyByRawId.has(rawIdKey)) {
      const existingKey = keyByRawId.get(rawIdKey);
      const prev = byKey.get(existingKey);
      const winner = pickMoreCompleteRecord(prev, rec);
      if (winner.dedupKey !== existingKey) {
        byKey.delete(existingKey);
        byKey.set(winner.dedupKey, winner);
        keyByRawId.set(rawIdKey, winner.dedupKey);
      } else {
        byKey.set(existingKey, winner);
      }
      continue;
    }

    // 3. 若無 rawId，利用核心交易簽章將「空地址舊紀錄」與「有地址新紀錄」合并回填
    const sig = makeCoreSignature(rec);
    if (rec.address) {
      if (emptyAddrKeysBySig.has(sig)) {
        const oldEmptyKey = emptyAddrKeysBySig.get(sig);
        const oldRec = byKey.get(oldEmptyKey);
        if (oldRec && !oldRec.address) {
          byKey.delete(oldEmptyKey);
          emptyAddrKeysBySig.delete(sig);
        }
      }
      byKey.set(rec.dedupKey, rec);
      if (rawIdKey) keyByRawId.set(rawIdKey, rec.dedupKey);
      fullAddrKeysBySig.set(sig, rec.dedupKey);
      continue;
    }

    // 目前這筆是空地址：若同簽章已有有地址紀錄，直接略過避免覆蓋
    if (fullAddrKeysBySig.has(sig)) {
      continue;
    }

    byKey.set(rec.dedupKey, rec);
    if (rawIdKey) keyByRawId.set(rawIdKey, rec.dedupKey);
    emptyAddrKeysBySig.set(sig, rec.dedupKey);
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

  // 4. C 層：建物類型 × 屋齡帶統計（0-15年 / 15-30年 / 30年以上）
  const ageBandGroups = new Map();
  for (const rec of records) {
    const band = findAgeBand(rec.age);
    if (!band) continue;
    let typeMap = ageBandGroups.get(rec.buildingType);
    if (!typeMap) {
      typeMap = new Map();
      ageBandGroups.set(rec.buildingType, typeMap);
    }
    const list = typeMap.get(band.key) || [];
    list.push(rec.unitPriceWan);
    typeMap.set(band.key, list);
  }

  const byTypeAgeBand = {};
  for (const [bType, typeMap] of ageBandGroups.entries()) {
    const typeOut = {};
    for (const band of AGE_BANDS) {
      const units = typeMap.get(band.key);
      if (!units || units.length === 0) continue;
      const sorted = units.slice().sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      typeOut[band.key] = {
        sampleCount: sorted.length,
        avg: round1(sum / sorted.length),
        median: round1(percentile(sorted, 0.5)),
        p25: round1(percentile(sorted, 0.25)),
        p75: round1(percentile(sorted, 0.75)),
      };
    }
    if (Object.keys(typeOut).length > 0) {
      byTypeAgeBand[bType] = typeOut;
    }
  }

  const block = {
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
  if (Object.keys(byTypeAgeBand).length > 0) {
    block.byTypeAgeBand = byTypeAgeBand;
  }
  return block;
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
 * 清理可比成交原始地址供 `ad` 欄位使用：
 *   - 去掉前置重複的縣市與行政區（支援 臺/台 混用）
 *   - 連續空白壓縮為單一空白並 trim
 *   - 若清理後為空或與 `rd` 完全相同則回傳空字串（省略 `ad` 以節省體積）
 */
function formatCompAddress(rawAddress, city, district, road) {
  let s = String(rawAddress || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  const esc = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cityToPat = (c) => esc(String(c || '').trim()).replace(/[台臺]/g, '[台臺]');
  const cNorm = normalizeCityName(city);
  const dNorm = String(district || '').trim();

  if (cNorm && dNorm) {
    s = s.replace(new RegExp(`^${cityToPat(cNorm)}\\s*${esc(dNorm)}\\s*`), '');
  } else if (cNorm) {
    s = s.replace(new RegExp(`^${cityToPat(cNorm)}\\s*`), '');
  }
  if (dNorm) {
    s = s.replace(new RegExp(`^${esc(dNorm)}\\s*`), '');
  }

  s = s.replace(/\s+/g, ' ').trim();
  const rd = String(road || '').trim();
  if (!s || (rd && s === rd)) return '';
  return s;
}

/**
 * 轉換單筆紀錄為精簡可比成交項目（嚴格去個資、統一 key 名稱供 CRM 解析）
 */
function toCompactCompItem(rec) {
  const rd = String(rec.road || '');
  const ad = formatCompAddress(rec.address, rec.city, rec.district, rd);
  return {
    d: String(rec.tradeDateDisplay || rec.tradeDate || ''),
    cm: String(rec.community || ''),
    rd,
    ...(ad ? { ad } : {}),
    t: String(rec.buildingType || '其他'),
    u: round1(rec.unitPriceWan),
    p: round1(rec.totalPriceWan),
    s: round2(rec.areaPing),
    a: rec.age === null || rec.age === undefined ? null : Math.round(rec.age),
    fl: rec.floorNum === null || rec.floorNum === undefined ? null : Math.round(rec.floorNum),
    ft: rec.totalFloors === null || rec.totalFloors === undefined ? null : Math.round(rec.totalFloors),
    rm: rec.rooms === null || rec.rooms === undefined ? null : Math.round(rec.rooms),
    pk: rec.hasParking ? 1 : 0,
    pkp: rec.parkingPriceWan > 0 ? round1(rec.parkingPriceWan) : 0,
    pks: rec.parkingAreaPing > 0 ? round2(rec.parkingAreaPing) : 0,
    sp: rec.isSpecial ? 1 : 0,
    ...(rec.zoneId ? { z: rec.zoneId } : {}),
    ...(rec.liName ? { li: rec.liName } : {}),
    ...(rec.ambiguous ? { amb: 1 } : {}),
    ...(rec.specialTags ? { spt: String(rec.specialTags).split('|').filter(Boolean) } : {}),
  };
}

function compareByTradeDateDesc(a, b) {
  const da = String(a.tradeDateDisplay || a.tradeDate || '');
  const db = String(b.tradeDateDisplay || b.tradeDate || '');
  const ka = /^\d{4}-\d{2}$/.test(da) ? `${da}-01` : (a.tradeDate || da);
  const kb = /^\d{4}-\d{2}$/.test(db) ? `${db}-01` : (b.tradeDate || db);
  if (ka !== kb) return kb.localeCompare(ka);
  return b.totalPriceWan - a.totalPriceWan;
}

/**
 * 依產品類型平衡保留名額（避免高交易量的電梯大樓把公寓/華廈/透天厝擠出 800 筆上限）
 */
function selectBalancedComps(sorted, maxPerDistrict, minPerType = 40) {
  if (sorted.length <= maxPerDistrict) return sorted;

  const byType = new Map();
  for (const rec of sorted) {
    const t = rec.buildingType || '其他';
    const arr = byType.get(t) || [];
    arr.push(rec);
    byType.set(t, arr);
  }

  const picked = new Set();
  // 第一輪：每個建物類型保底最新 minPerType 筆
  for (const arr of byType.values()) {
    for (let i = 0; i < Math.min(arr.length, minPerType); i += 1) {
      picked.add(arr[i]);
    }
  }

  // 第二輪：剩餘名額依成交日期由新到舊補滿
  for (const rec of sorted) {
    if (picked.size >= maxPerDistrict) break;
    picked.add(rec);
  }

  return Array.from(picked).sort(compareByTradeDateDesc).slice(0, maxPerDistrict);
}

/**
 * 依雙北 41 區產出精簡可比成交 JSON 資料與頂層 compsIndex
 */
function buildDistrictComps(merged, options = {}) {
  const {
    maxPerDistrict = MAX_COMPS_PER_DISTRICT,
    updatedAt = new Date().toISOString().slice(0, 10),
  } = options;

  const groups = new Map();
  for (const rec of merged) {
    if (!isDualCityDistrictRecord(rec)) continue;
    const list = groups.get(rec.district) || [];
    list.push(rec);
    groups.set(rec.district, list);
  }

  const files = {};
  const indexDistricts = {};

  for (const [district, list] of groups.entries()) {
    const sorted = list.slice().sort(compareByTradeDateDesc);
    const sliced = selectBalancedComps(sorted, maxPerDistrict);
    const { oldestTradeDate, latestTradeDate } = computeTradeDateRange(sliced);
    const city = normalizeCityName(sliced[0]?.city) || inferCity(district, '台北市');
    const items = sliced.map(toCompactCompItem);

    files[district] = {
      version: ENGINE_VERSION,
      city,
      district,
      updatedAt,
      oldestTradeDate,
      latestTradeDate,
      count: items.length,
      items,
    };
    indexDistricts[district] = items.length;
  }

  return {
    compsIndex: {
      baseUrl: 'data/comps/',
      districts: indexDistricts,
    },
    files,
  };
}

function writeDistrictComps(compsDir, compsFiles) {
  fs.mkdirSync(compsDir, { recursive: true });
  let maxBytes = 0;
  let maxDistrict = '';
  const written = [];

  for (const [district, payload] of Object.entries(compsFiles)) {
    const filePath = path.join(compsDir, `${district}.json`);
    const content = JSON.stringify(payload);
    fs.writeFileSync(filePath, content, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > maxBytes) {
      maxBytes = bytes;
      maxDistrict = district;
    }
    written.push({ district, filePath, count: payload.count, bytes });
  }

  return { written, maxBytes, maxDistrict };
}

/**
 * 建立 V1.0.5 三層彙總結構：national / cities / districts + compsIndex
 */
function buildMarketSummary(merged, options = {}) {
  const {
    all = true,
    targetDistricts = ['中山區'],
    months = 6,
    existingDistricts = {},
    existingCities = {},
    existingCompsIndex = null,
    compsIndex = null,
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

  const mergedCompsDistricts = {
    ...(existingCompsIndex?.districts || {}),
    ...(compsIndex?.districts || {}),
  };

  const sourceCounts = {};
  const specialCountsByTag = {};
  let topologyTaggedCount = 0;
  let ambiguousCount = 0;

  for (const rec of merged) {
    const src = rec.source || 'manual';
    sourceCounts[src] = (sourceCounts[src] || 0) + 1;
    if (rec.zoneId) topologyTaggedCount += 1;
    if (rec.ambiguous) ambiguousCount += 1;
    if (rec.specialTags) {
      for (const tag of String(rec.specialTags).split('|').filter(Boolean)) {
        specialCountsByTag[tag] = (specialCountsByTag[tag] || 0) + 1;
      }
    }
  }

  const quality = {
    topologyVersion: options.topologyVersion || null,
    topologyTaggedCount,
    ambiguousCount,
    rejectedAnomalyCount: options.qualityStats?.rejectedAnomalyCount || 0,
    sources: sourceCounts,
    specialCountsByTag,
  };

  // 為各縣市與雙北行政區附上顯式精度標記
  for (const [cityName, cityObj] of Object.entries(nextCities)) {
    const isDetailed = cityName === '台北市' || cityName === '新北市';
    cityObj.geoPrecision = isDetailed ? 'detailed' : 'district';
  }
  for (const distObj of Object.values(nextDistricts)) {
    distObj.geoPrecision = 'detailed';
  }

  return {
    updatedAt,
    engine: ENGINE_LABEL,
    version: ENGINE_VERSION,
    windowMonths: months,
    marketScope: MARKET_SCOPE,
    geoPrecision: GEO_PRECISION,
    oldestTradeDate: national?.oldestTradeDate ?? null,
    latestTradeDate: national?.latestTradeDate ?? null,
    note: `由 scripts/build-summary.js 依近 ${months} 個月去重實價登錄資料自動計算產生（含全台、縣市、雙北 41 區、屋齡帶切片、拓撲定位與精簡可比成交索引）。`,
    quality,
    compsIndex: {
      baseUrl: compsIndex?.baseUrl || existingCompsIndex?.baseUrl || 'data/comps/',
      districts: mergedCompsDistricts,
    },
    national,
    cities: nextCities,
    districts: nextDistricts,
    _meta: {
      cityCount: cityGroups.size,
      districtCount: districtGroups.size,
    },
  };
}

function writeJsonAtomic(filePath, obj, pretty = true) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  const content = pretty ? `${JSON.stringify(obj, null, 2)}\n` : JSON.stringify(obj);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 拆分輸出獨立資料模組至 data/modules/（按頻率各自更新，不影響既有 market-summary.json）
 */
function writeModularOutputs(modulesDir, output, topology) {
  fs.mkdirSync(modulesDir, { recursive: true });

  // 1. transactions.json：買賣主層（預留預售與租賃介面）
  writeJsonAtomic(path.join(modulesDir, 'transactions.json'), {
    schemaVersion: ENGINE_VERSION,
    updatedAt: output.updatedAt,
    windowMonths: output.windowMonths,
    oldestTradeDate: output.oldestTradeDate,
    latestTradeDate: output.latestTradeDate,
    primarySource: 'moi_transaction',
    marketScope: MARKET_SCOPE,
    quality: output.quality,
    sales: {
      national: output.national,
      cities: output.cities,
      districts: output.districts,
    },
    presale: null,
    rental: null,
  }, false);

  // 2. geo-index.json：雙北精細精度與中山 B01 拓撲索引，外縣市僅維持行政區層級
  const detailedCities = ['台北市', '新北市'];
  const districtCities = Object.keys(output.cities || {}).filter((c) => !detailedCities.includes(c));
  writeJsonAtomic(path.join(modulesDir, 'geo-index.json'), {
    schemaVersion: ENGINE_VERSION,
    updatedAt: output.updatedAt,
    marketScope: MARKET_SCOPE,
    geoPrecision: GEO_PRECISION,
    detailed: {
      cities: detailedCities,
      districts: Object.keys(output.districts || {}),
      topology: topology
        ? {
            district: topology.district,
            version: topology.topologyVersion,
            zoneCount: topology.zoneCount,
            liCount: topology.liCount,
            path: 'data/topology/zhongshan-b01.json',
          }
        : null,
      addressCoordinatesReady: false,
      note: '門牌座標（台北市 119 MB / 新北市 200 萬筆）將於下一階段以 Actions 暫存區索引化接入。',
    },
    districtOnly: {
      cities: districtCities,
    },
  }, true);

  // 3. building-index.json（預留空殼：雙北建照/使照）
  const buildingFile = path.join(modulesDir, 'building-index.json');
  if (!fs.existsSync(buildingFile)) {
    writeJsonAtomic(buildingFile, {
      schemaVersion: ENGINE_VERSION,
      updatedAt: output.updatedAt,
      status: 'reserved',
      scope: ['台北市', '新北市'],
      note: '第二階段預留：雙北建造執照與使用執照摘要（竣工日期、構造、樓層、戶數、停車空間）。',
      items: {},
    }, true);
  }

  // 4. land-index.json（預留空殼：雙北土地使用分區）
  const landFile = path.join(modulesDir, 'land-index.json');
  if (!fs.existsSync(landFile)) {
    writeJsonAtomic(landFile, {
      schemaVersion: ENGINE_VERSION,
      updatedAt: output.updatedAt,
      status: 'reserved',
      scope: ['台北市', '新北市'],
      note: '第三階段預留：雙北土地使用分區與管制資訊。',
      items: {},
    }, true);
  }
}

function loadRecordsFromDir(dir, fallbackCity, extraOptions = {}) {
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
      const normalized = normalizeRecord(row, fallbackCity, {
        sourceFileName: file,
        topology: extraOptions.topology || null,
        qualityStats: extraOptions.qualityStats || null,
      });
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
  const topology = loadTopologyIfExists();
  const qualityStats = { rejectedAnomalyCount: 0 };

  if (topology) {
    console.log(
      `[build-summary] 已載入拓撲底圖：${topology.district} V${topology.topologyVersion}（${topology.zoneCount} 分區 / ${topology.liCount} 里）`
    );
  }

  const archived = loadRecordsFromDir(args.archiveDir, args.city, { topology, qualityStats });
  const raw = loadRecordsFromDir(args.inputDir, args.city, { topology, qualityStats });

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
  let existingCompsIndex = null;
  if (args.merge && fs.existsSync(args.outputFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(args.outputFile, 'utf8'));
      existingDistricts = existing.districts || {};
      existingCities = existing.cities || {};
      existingCompsIndex = existing.compsIndex || null;
    } catch (err) {
      console.warn(`[build-summary] 讀取既有檔案失敗，將忽略 --merge：${err.message}`);
    }
  }

  const updatedAt = new Date().toISOString().slice(0, 10);
  const { compsIndex, files: compsFiles } = buildDistrictComps(merged, {
    maxPerDistrict: MAX_COMPS_PER_DISTRICT,
    updatedAt,
  });

  if (args.writeComps && Object.keys(compsFiles).length > 0) {
    const compsResult = writeDistrictComps(args.compsDir, compsFiles);
    const maxKb = (compsResult.maxBytes / 1024).toFixed(1);
    console.log(
      `[build-summary] 已產出精簡可比成交檔：${compsResult.written.length} 區 -> ${args.compsDir}` +
      `（最大單檔：${compsResult.maxDistrict}.json ${maxKb} KB）`
    );
  }

  const built = buildMarketSummary(merged, {
    all: args.all,
    targetDistricts: args.districts,
    months: args.months,
    existingDistricts,
    existingCities,
    existingCompsIndex,
    compsIndex,
    qualityStats,
    topologyVersion: topology?.topologyVersion || null,
    updatedAt,
  });
  const { _meta, ...output } = built;

  if (args.writeModules) {
    writeModularOutputs(args.modulesDir, output, topology);
    console.log(`[build-summary] 已更新獨立資料模組 -> ${args.modulesDir}`);
  }

  writeJsonAtomic(args.outputFile, output, true);

  console.log(
    `[build-summary] 完成！${ENGINE_LABEL}（近 ${args.months} 個月去重共 ${merged.length} 筆｜` +
    `異常過濾 ${qualityStats.rejectedAnomalyCount} 筆｜拓撲定位 ${output.quality.topologyTaggedCount} 筆）`
  );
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
  AGE_BANDS,
  MAX_COMPS_PER_DISTRICT,
  parseCsv,
  parseTradeDate,
  parseTradeDateDisplay,
  parseChineseFloorNumber,
  parseFloorPair,
  extractPureRoadName,
  computeAgeAtTrade,
  computeUnitPriceExcludingParking,
  hasSpecialNote,
  findAgeBand,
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
  toCompactCompItem,
  buildDistrictComps,
  writeDistrictComps,
  buildMarketSummary,
  toCsvText,
};

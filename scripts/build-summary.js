#!/usr/bin/env node
/**
 * cclin-market-engine — 實價登錄數據彙整腳本
 *
 * 讀取 data/raw/ 內的內政部實價登錄 CSV 或 JSON 原始檔，
 * 篩選指定行政區後計算各建物類型參考單價與熱銷分布占比，
 * 輸出為供 GitHub Pages 靜態託管的 data/market-summary.json。
 *
 * 使用方式：
 *   node scripts/build-summary.js
 *   node scripts/build-summary.js --districts 中山區,大安區 --city 台北市
 *   node scripts/build-summary.js --districts 板橋區 --city 新北市 --merge
 *   node scripts/build-summary.js --all
 *
 * 無任何外部 npm 依賴，僅使用 Node.js 內建模組。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INPUT_DIR = path.join(ROOT_DIR, 'data', 'raw');
const DEFAULT_OUTPUT_FILE = path.join(ROOT_DIR, 'data', 'market-summary.json');
const SQM_TO_PING = 0.3025;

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

// 預設縣市對照（方便 --all 或未指定 --city 時自動識別雙北常見行政區）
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
    outputFile: DEFAULT_OUTPUT_FILE,
    districts: ['中山區'],
    city: '台北市',
    all: false,
    merge: false,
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
    } else if (token === '--output' && argv[i + 1]) {
      args.outputFile = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--all') {
      args.all = true;
    } else if (token === '--merge') {
      args.merge = true;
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
  --city <name>       指定縣市名稱，預設: 台北市
  --all               彙整原始檔中出現的所有行政區
  --merge             與現有 market-summary.json 合併（保留其他行政區）
  --input <dir>       原始 CSV/JSON 資料夾，預設: data/raw
  --output <file>     輸出 JSON 路徑，預設: data/market-summary.json
  -h, --help          顯示說明
`);
}

/**
 * 簡易且符合 RFC 4180 的 CSV 解析器（支援雙引號欄位、換行、UTF-8 BOM）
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
    if (
      r === 1 &&
      cols[0] &&
      cols[0].toLowerCase().includes('villages')
    ) {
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

function toNumber(val) {
  if (val === null || val === undefined || val === '') return NaN;
  const num = Number(String(val).replace(/,/g, '').trim());
  return Number.isFinite(num) ? num : NaN;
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

function inferCity(district, fallbackCity) {
  if (TAIPEI_DISTRICTS.has(district)) return '台北市';
  if (NEW_TAIPEI_DISTRICTS.has(district)) return '新北市';
  return fallbackCity;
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
 * 將單筆實價登錄原始資料列轉成標準格式。
 * 同時相容 3 種官方格式：
 *   1. 內政部實價登錄季報 CSV（中文欄位，單位：m² / 元）
 *   2. 臺北市實價周報 CSV / data.taipei API（CASE_T / DISTRICT / FAREA / TPRICE / UPRICE，單位：坪 / 萬元）
 *   3. 新北市資料開放平臺 OpenAPI CSV / JSON（district / rps01 / rps11 / rps15_area / rps21_amountsunitdollars）
 */
function normalizeRecord(row, fallbackCity) {
  const district = String(
    pickField(row, ['鄉鎮市區', '行政區(DISTRICT)', '行政區', 'DISTRICT', 'district'])
  ).trim();
  if (!district) return null;

  // 若有「成交案件類型」欄位（臺北市實價周報混有買賣／預售屋／租賃），排除租賃案件
  const caseType = String(
    pickField(row, ['成交案件類型(CASE_T)', '成交案件類型', 'CASE_T', 'case_t'])
  ).trim();
  if (caseType && caseType.includes('租賃')) {
    return null;
  }

  // 若有「交易標的」欄位，僅納入包含房地或建物的住宅類交易（排除純土地/純車位）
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

  // 面積（坪）：優先讀取已是「坪」的欄位（如臺北市周報 FAREA），否則將 m² 換算為坪
  let areaPing = toNumber(
    pickField(row, [
      '建物移轉總面積(坪)/租賃總面積(坪)(FAREA)',
      '建物移轉總面積(坪)',
      '建物坪數',
      'FAREA',
      'farea',
      'areaPing',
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

  // 總價（萬元）：優先讀取已是「萬元」的欄位（如臺北市周報 TPRICE），否則將元換算為萬元
  let totalPriceWan = toNumber(
    pickField(row, [
      '交易總價(萬元)/租賃總價(萬元)(TPRICE)',
      '交易總價(萬元)',
      '總價萬元',
      'TPRICE',
      'tprice',
      'totalPriceWan',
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

  // 單價（萬/坪）：優先讀取已是「萬元/坪」的欄位（如臺北市周報 UPRICE），否則換算或由總價/坪數反推
  let unitPriceWan = toNumber(
    pickField(row, [
      '交易單價(萬元/坪)/租賃單價(元/坪)(UPRICE)',
      '交易單價(萬元/坪)',
      '單價萬坪',
      'UPRICE',
      'uprice',
      'unitPriceWan',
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

  // 若單價異常缺失或為 0，用總價/坪數補算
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

  const city = String(pickField(row, ['縣市', 'city'])).trim() || inferCity(district, fallbackCity);

  return {
    city,
    district,
    buildingType,
    areaPing,
    totalPriceWan,
    unitPriceWan,
  };
}

function round1(num) {
  return Math.round(num * 10) / 10;
}

function findBucket(value, buckets) {
  for (const b of buckets) {
    const aboveMin = value >= b.min;
    const belowMax = b.max === null || value < b.max;
    if (aboveMin && belowMax) return b;
  }
  return buckets[buckets.length - 1];
}

function computeDistrictSummary(district, records) {
  const count = records.length;
  const city = records[0]?.city || inferCity(district, '台北市');

  // 1. 各建物類型平均單價（萬/坪）與數量
  const typeStats = new Map();
  for (const rec of records) {
    const entry = typeStats.get(rec.buildingType) || { sumUnit: 0, count: 0 };
    entry.sumUnit += rec.unitPriceWan;
    entry.count += 1;
    typeStats.set(rec.buildingType, entry);
  }

  const avgUnitPrice = {};
  const popularTypes = [];
  for (const [name, stat] of typeStats.entries()) {
    avgUnitPrice[name] = round1(stat.sumUnit / stat.count);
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
    city,
    district,
    sampleCount: count,
    avgUnitPrice,
    popularTypes,
    popularSizeRanges,
    popularPriceRanges,
  };
}

function loadRawRecords(inputDir, fallbackCity) {
  if (!fs.existsSync(inputDir)) {
    return { files: [], records: [] };
  }

  const files = fs
    .readdirSync(inputDir)
    .filter((f) => /\.(csv|json)$/i.test(f))
    .sort();

  const records = [];
  for (const file of files) {
    const fullPath = path.join(inputDir, file);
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
      const normalized = normalizeRecord(row, fallbackCity);
      if (normalized) records.push(normalized);
    }
  }

  return { files, records };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { files, records } = loadRawRecords(args.inputDir, args.city);

  if (files.length === 0) {
    console.log(`[build-summary] 在 ${args.inputDir} 找不到任何 CSV 或 JSON 原始檔。`);
    console.log('[build-summary] 未覆寫現有輸出檔案。請放入實價登錄檔案後再重新執行。');
    return;
  }

  const targetSet = new Set(args.districts);
  const grouped = new Map();

  for (const rec of records) {
    if (!args.all && !targetSet.has(rec.district)) continue;
    const list = grouped.get(rec.district) || [];
    list.push(rec);
    grouped.set(rec.district, list);
  }

  if (grouped.size === 0) {
    console.warn(
      `[build-summary] 已讀取 ${files.length} 個檔案（有效筆數 ${records.length}），` +
      `但找不到符合行政區 [${args.all ? '全部' : args.districts.join(', ')}] 的資料。`
    );
    return;
  }

  let existingDistricts = {};
  if (args.merge && fs.existsSync(args.outputFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(args.outputFile, 'utf8'));
      existingDistricts = existing.districts || {};
    } catch (err) {
      console.warn(`[build-summary] 讀取既有檔案失敗，將忽略 --merge：${err.message}`);
    }
  }

  const nextDistricts = { ...existingDistricts };
  for (const [district, list] of grouped.entries()) {
    nextDistricts[district] = computeDistrictSummary(district, list);
  }

  const output = {
    updatedAt: new Date().toISOString().slice(0, 10),
    engine: '房地產市調引擎 V1.1.0',
    version: '1.1.0',
    note: '由 scripts/build-summary.js 依雙北實價登錄原始檔自動計算產生。',
    districts: nextDistricts,
  };

  fs.mkdirSync(path.dirname(args.outputFile), { recursive: true });
  fs.writeFileSync(args.outputFile, `${JSON.stringify(output, null, 2)}\n`, 'utf8');

  console.log(`[build-summary] 完成！已處理 ${files.length} 個檔案。`);
  for (const [district, list] of grouped.entries()) {
    console.log(`  - ${district}: ${list.length} 筆有效成交紀錄`);
  }
  console.log(`[build-summary] 輸出檔案：${args.outputFile}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseCsv,
  normalizeBuildingType,
  normalizeRecord,
  computeDistrictSummary,
};

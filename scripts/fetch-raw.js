#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.0.2 — 三源實價登錄自動抓取腳本
 *
 * 支援 3 類官方免費開放資料來源（免 API Key）：
 *   1. 全國（內政部實價登錄季報 CSV，無 REST API，採公開批次 CSV 下載網址）：
 *      https://plvr.land.moi.gov.tw/DownloadSeason?season=115S3&fileName=a_lvr_land_a.csv
 *      （常用縣市代碼：a=台北市, f=新北市, c=基隆市, h=桃園市, b=台中市, d=台南市, e=高雄市）
 *   2. 台北市（臺北市資料大平臺「臺北市實價周報」JSON API，每週三更新）：
 *      https://data.taipei/api/v1/dataset/2979c431-7a32-4067-9af2-e716cd825c4b?scope=resourceAquire
 *   3. 新北市（新北市資料開放平臺「不動產實價登錄資訊-買賣案件」CSV API，每 10 日更新）：
 *      https://data.ntpc.gov.tw/api/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be/csv
 *
 * 使用方式：
 *   node scripts/fetch-raw.js                    # 預設抓取 both（台北市＋新北市）
 *   node scripts/fetch-raw.js --source taipei
 *   node scripts/fetch-raw.js --source ntpc
 *   node scripts/fetch-raw.js --source moi --season 115S3 --cities a,f
 *   node scripts/fetch-raw.js --source all       # 全抓（台北市＋新北市＋內政部季報）
 *
 * 需要 Node.js 18+（使用內建 fetch，零外部套件依賴）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const RAW_DIR = path.join(ROOT_DIR, 'data', 'raw');

const MOI_SEASON_BASE_URL = 'https://plvr.land.moi.gov.tw/DownloadSeason';
const TAIPEI_API_URL =
  'https://data.taipei/api/v1/dataset/2979c431-7a32-4067-9af2-e716cd825c4b?scope=resourceAquire';
const NTPC_CSV_URL =
  'https://data.ntpc.gov.tw/api/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be/csv';

const TAIPEI_PAGE_SIZE = 1000;
const TAIPEI_MAX_PAGES = 20;

const MOI_CITY_NAMES = {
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

function getPreviousRocSeason(date = new Date()) {
  const rocYear = date.getFullYear() - 1911;
  const month = date.getMonth() + 1;
  const currentQ = Math.ceil(month / 3);
  if (currentQ === 1) return `${rocYear - 1}S4`;
  return `${rocYear}S${currentQ - 1}`;
}

function parseArgs(argv) {
  const args = {
    source: 'both', // both | taipei | ntpc | moi | all | skip
    outDir: RAW_DIR,
    season: getPreviousRocSeason(),
    cities: ['a', 'f'],
    strict: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--source' && argv[i + 1]) {
      args.source = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (token === '--out' && argv[i + 1]) {
      args.outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--season' && argv[i + 1]) {
      args.season = argv[i + 1].trim().toUpperCase();
      i += 1;
    } else if (token === '--cities' && argv[i + 1]) {
      args.cities = argv[i + 1]
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      i += 1;
    } else if (token === '--strict') {
      args.strict = true;
    }
  }
  return args;
}

async function fetchWithTimeout(url, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'cclin-market-engine/1.0.2 (GitHub Actions)',
        Accept: 'application/json, text/csv, */*',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 來源 1：全國（內政部實價登錄季報 CSV，依指定季別與縣市代碼下載）
 */
async function fetchMoiSeasonCsv(outDir, season, cities) {
  console.log(`[fetch-raw] [1/全國] 開始下載內政部季報 ${season}（縣市：${cities.join(', ')}）...`);
  let totalFiles = 0;

  for (const code of cities) {
    const fileName = `${code}_lvr_land_a.csv`;
    const url = `${MOI_SEASON_BASE_URL}?season=${encodeURIComponent(season)}&fileName=${encodeURIComponent(fileName)}`;
    const cityLabel = MOI_CITY_NAMES[code] || code;

    try {
      const res = await fetchWithTimeout(url, 60000);
      const text = await res.text();
      const trimmed = text.replace(/^\uFEFF/, '').trim();
      if (!trimmed || trimmed.startsWith('<') || trimmed.split(/\r?\n/).length < 3) {
        throw new Error('回傳內容非有效實價 CSV（可能該季尚未發布）');
      }

      const outFile = path.join(outDir, `moi-${season}-${code}.csv`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(outFile, text, 'utf8');
      totalFiles += 1;
      console.log(`  - ✅ ${cityLabel} (${code}) 已寫入 ${outFile}`);
    } catch (err) {
      console.warn(`  - ⚠️ ${cityLabel} (${code}) 下載失敗：${err.message}`);
    }
  }

  if (totalFiles === 0) {
    throw new Error(`內政部季報 ${season} 無任何縣市下載成功`);
  }
  return totalFiles;
}

/**
 * 來源 2：台北市（臺北市實價周報 JSON API）
 */
async function fetchTaipeiWeekly(outDir) {
  console.log('[fetch-raw] [2/台北市] 開始抓取「臺北市實價周報」API ...');
  const allRows = [];
  let offset = 0;
  let totalCount = null;

  for (let page = 0; page < TAIPEI_MAX_PAGES; page += 1) {
    const url = `${TAIPEI_API_URL}&limit=${TAIPEI_PAGE_SIZE}&offset=${offset}`;
    const res = await fetchWithTimeout(url);
    const json = await res.json();

    const result = json && json.result;
    const rows = result && Array.isArray(result.results) ? result.results : null;
    if (!rows) {
      throw new Error('台北市 API 回傳格式非預期（找不到 result.results）');
    }

    if (totalCount === null && Number.isFinite(Number(result.count))) {
      totalCount = Number(result.count);
    }

    allRows.push(...rows);
    console.log(
      `  - 第 ${page + 1} 頁：取得 ${rows.length} 筆（累計 ${allRows.length}${totalCount !== null ? ` / ${totalCount}` : ''}）`
    );

    if (rows.length < TAIPEI_PAGE_SIZE) break;
    offset += TAIPEI_PAGE_SIZE;
    if (totalCount !== null && offset >= totalCount) break;
  }

  if (allRows.length === 0) {
    throw new Error('台北市 API 回傳 0 筆資料，取消寫入以保留舊檔');
  }

  const outFile = path.join(outDir, 'taipei-weekly.json');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    outFile,
    `${JSON.stringify({ source: 'data.taipei', fetchedAt: new Date().toISOString(), count: allRows.length, data: allRows }, null, 2)}\n`,
    'utf8'
  );
  console.log(`[fetch-raw] ✅ 台北市周報已寫入 ${outFile}（共 ${allRows.length} 筆）`);
  return allRows.length;
}

/**
 * 來源 3：新北市（不動產實價登錄資訊-買賣案件 CSV API）
 */
async function fetchNtpcSales(outDir) {
  console.log('[fetch-raw] [3/新北市] 開始抓取「新北市不動產實價登錄-買賣案件」CSV ...');
  const res = await fetchWithTimeout(NTPC_CSV_URL, 90000);
  const text = await res.text();
  const trimmed = text.replace(/^\uFEFF/, '').trim();

  if (!trimmed || trimmed.startsWith('<')) {
    throw new Error('新北市 API 回傳內容不是有效的 CSV（可能為維護頁或錯誤頁）');
  }

  const lineCount = trimmed.split(/\r?\n/).length;
  if (lineCount < 2) {
    throw new Error('新北市 CSV 資料筆數不足，取消寫入以保留舊檔');
  }

  const outFile = path.join(outDir, 'ntpc-sales.csv');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outFile, text, 'utf8');
  console.log(`[fetch-raw] ✅ 新北市買賣實價已寫入 ${outFile}（約 ${lineCount - 1} 列）`);
  return lineCount - 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.source === 'skip') {
    console.log('[fetch-raw] source=skip，跳過抓取外部資料。');
    return;
  }

  const tasks = [];
  if (args.source === 'moi' || args.source === 'all') {
    tasks.push({ name: 'moi', run: () => fetchMoiSeasonCsv(args.outDir, args.season, args.cities) });
  }
  if (args.source === 'taipei' || args.source === 'both' || args.source === 'all') {
    tasks.push({ name: 'taipei', run: () => fetchTaipeiWeekly(args.outDir) });
  }
  if (args.source === 'ntpc' || args.source === 'both' || args.source === 'all') {
    tasks.push({ name: 'ntpc', run: () => fetchNtpcSales(args.outDir) });
  }

  let succeeded = 0;
  let failed = 0;

  for (const task of tasks) {
    try {
      await task.run();
      succeeded += 1;
    } catch (err) {
      failed += 1;
      console.warn(`[fetch-raw] ⚠️ ${task.name} 抓取失敗：${err.message}`);
    }
  }

  if (args.strict && failed > 0) {
    process.exitCode = 1;
    return;
  }

  if (succeeded === 0 && failed > 0) {
    console.warn('[fetch-raw] 外部來源皆抓取失敗；將保留現有 data/raw/ 與 data/archive/ 檔案供後續流程繼續處理。');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[fetch-raw] 未預期錯誤：${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  MOI_SEASON_BASE_URL,
  TAIPEI_API_URL,
  NTPC_CSV_URL,
  getPreviousRocSeason,
};

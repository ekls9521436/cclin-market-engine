#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.1.0 — 雙北實價登錄自動抓取腳本
 *
 * 支援兩個官方免費開放資料來源（免 API Key）：
 *   1. 台北市：臺北市資料大平臺「臺北市實價周報」JSON API（每週三更新）
 *      https://data.taipei/api/v1/dataset/2979c431-7a32-4067-9af2-e716cd825c4b?scope=resourceAquire
 *   2. 新北市：新北市資料開放平臺「不動產實價登錄資訊-買賣案件」CSV API（每 10 日更新）
 *      https://data.ntpc.gov.tw/api/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be/csv
 *
 * 使用方式：
 *   node scripts/fetch-raw.js
 *   node scripts/fetch-raw.js --source taipei
 *   node scripts/fetch-raw.js --source ntpc
 *   node scripts/fetch-raw.js --source both
 *
 * 需要 Node.js 18+（使用內建 fetch，零外部套件依賴）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const RAW_DIR = path.join(ROOT_DIR, 'data', 'raw');

const TAIPEI_API_URL =
  'https://data.taipei/api/v1/dataset/2979c431-7a32-4067-9af2-e716cd825c4b?scope=resourceAquire';
const NTPC_CSV_URL =
  'https://data.ntpc.gov.tw/api/datasets/acce802d-58cc-4dff-9e7a-9ecc517f78be/csv';

const TAIPEI_PAGE_SIZE = 1000;
const TAIPEI_MAX_PAGES = 20; // 安全上限，避免無窮分頁（最多 20,000 筆）

function parseArgs(argv) {
  const args = {
    source: 'both',
    outDir: RAW_DIR,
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
        'User-Agent': 'cclin-market-engine/1.1.0 (GitHub Actions)',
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

async function fetchTaipeiWeekly(outDir) {
  console.log('[fetch-raw] 開始抓取「台北市實價周報」API ...');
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

async function fetchNtpcSales(outDir) {
  console.log('[fetch-raw] 開始抓取「新北市不動產實價登錄-買賣案件」CSV ...');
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
  if (args.source === 'taipei' || args.source === 'both') {
    tasks.push({ name: 'taipei', run: () => fetchTaipeiWeekly(args.outDir) });
  }
  if (args.source === 'ntpc' || args.source === 'both') {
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
    console.warn('[fetch-raw] 外部來源皆抓取失敗；將保留現有 data/raw/ 檔案供後續流程繼續處理。');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[fetch-raw] 未預期錯誤：${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  TAIPEI_API_URL,
  NTPC_CSV_URL,
};

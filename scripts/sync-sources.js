#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.1.0 — 增量同步與自動重試抓取腳本（scripts/sync-sources.js）
 *
 * 設計重點：
 *   1. 讀取 config/data-sources.json，依 enabled 與 role 分流處理：
 *      - role="primary"    -> 內政部實價登錄買賣季報（寫入 data/raw/moi-*.csv）
 *      - role="supplement" -> 臺北市實價周報 API（寫入 data/raw/taipei-weekly.json，與主庫去重）
 *      - role="validation" -> 新北市 OpenAPI（寫入 data/raw/validation/ntpc-sales.csv，僅供交叉驗證，不併入主庫！）
 *   2. 自動重試（最多 3 次，指數退避）。
 *   3. SHA-256 checksum 增量檢查：官方內容未變更時標記 unchanged，跳過無效重建。
 *   4. Self-healing：下載或解析失敗時保留上一版有效檔案，寫入錯誤至 data/metadata.json。
 *
 * 使用方式：
 *   node scripts/sync-sources.js
 *   node scripts/sync-sources.js --source all
 *   node scripts/sync-sources.js --force
 *
 * 需要 Node.js 18+（使用內建 fetch 與 crypto，零外部套件依賴）。
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = path.join(ROOT_DIR, 'config', 'data-sources.json');
const DEFAULT_METADATA = path.join(ROOT_DIR, 'data', 'metadata.json');
const RAW_DIR = path.join(ROOT_DIR, 'data', 'raw');
const VALIDATION_DIR = path.join(RAW_DIR, 'validation');

const TAIPEI_PAGE_SIZE = 1000;
const TAIPEI_MAX_PAGES = 20;

function parseArgs(argv) {
  const args = {
    config: DEFAULT_CONFIG,
    metadata: DEFAULT_METADATA,
    source: 'all', // all | moi | taipei | ntpc | skip
    season: getPreviousRocSeason(),
    cities: null,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--config' && argv[i + 1]) {
      args.config = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--metadata' && argv[i + 1]) {
      args.metadata = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--source' && argv[i + 1]) {
      args.source = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (token === '--season' && argv[i + 1]) {
      args.season = argv[i + 1].trim().toUpperCase();
      i += 1;
    } else if (token === '--cities' && argv[i + 1]) {
      args.cities = argv[i + 1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      i += 1;
    } else if (token === '--force') {
      args.force = true;
    }
  }
  return args;
}

function getPreviousRocSeason(date = new Date()) {
  const rocYear = date.getFullYear() - 1911;
  const month = date.getMonth() + 1;
  const currentQ = Math.ceil(month / 3);
  if (currentQ === 1) return `${rocYear - 1}S4`;
  return `${rocYear}S${currentQ - 1}`;
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, { timeoutMs = 45000, maxRetries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'cclin-market-engine/1.1.0 (GitHub Actions Incremental Sync)',
          Accept: 'application/json, text/csv, */*',
        },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        const delayMs = 1500 * Math.pow(2, attempt - 1);
        console.warn(`[sync-sources] 第 ${attempt} 次連線失敗（${err.message}），${delayMs}ms 後重試...`);
        await sleep(delayMs);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('連線失敗');
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function updateSourceMeta(meta, id, name, role, patch) {
  if (!meta.sources) meta.sources = {};
  const prev = meta.sources[id] || {
    name,
    role,
    last_checked_at: null,
    last_success_at: null,
    source_updated_at: null,
    record_count: 0,
    checksum: null,
    status: 'pending',
    error_message: null,
  };
  meta.sources[id] = {
    ...prev,
    name: name || prev.name,
    role: role || prev.role,
    ...patch,
  };
}

async function syncMoi(src, args, meta) {
  const nowIso = new Date().toISOString();
  const cities = args.cities || src.defaultCities || ['a', 'f'];
  const combinedHash = crypto.createHash('sha256');
  let okFiles = 0;
  let totalLines = 0;
  const writtenBuffers = [];

  for (const code of cities) {
    const fileName = `${code}_lvr_land_a.csv`;
    const url = `${src.baseUrl}?season=${encodeURIComponent(args.season)}&fileName=${encodeURIComponent(fileName)}`;
    try {
      const res = await fetchWithRetry(url, { timeoutMs: 60000 });
      const text = await res.text();
      const trimmed = text.replace(/^\uFEFF/, '').trim();
      const lines = trimmed.split(/\r?\n/);
      if (!trimmed || trimmed.startsWith('<') || lines.length < 3) {
        continue;
      }
      combinedHash.update(`${code}:${text}`);
      totalLines += Math.max(0, lines.length - 2);
      okFiles += 1;
      writtenBuffers.push({
        target: path.join(RAW_DIR, `moi-${args.season}-${code}.csv`),
        content: text,
      });
    } catch (err) {
      console.warn(`[sync-sources] [moi] 縣市 ${code} 失敗：${err.message}`);
    }
  }

  if (okFiles === 0) {
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      status: 'failed',
      error_message: `內政部季報 ${args.season} 無任何縣市下載成功`,
    });
    return { changed: false, ok: false };
  }

  const nextChecksum = combinedHash.digest('hex');
  const prevChecksum = meta.sources?.[src.id]?.checksum || null;
  if (!args.force && prevChecksum && prevChecksum === nextChecksum) {
    console.log(`[sync-sources] [moi] 季報 ${args.season} checksum 未變動，略過寫入。`);
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      status: 'unchanged',
      error_message: null,
    });
    return { changed: false, ok: true };
  }

  for (const item of writtenBuffers) {
    writeAtomic(item.target, item.content);
  }
  console.log(`[sync-sources] ✅ [moi] 更新完成（${args.season}｜${okFiles} 縣市｜約 ${totalLines} 筆）`);
  updateSourceMeta(meta, src.id, src.name, src.role, {
    last_checked_at: nowIso,
    last_success_at: nowIso,
    source_updated_at: args.season,
    record_count: totalLines,
    checksum: nextChecksum,
    status: 'success',
    error_message: null,
  });
  return { changed: true, ok: true };
}

async function syncTaipei(src, args, meta) {
  const nowIso = new Date().toISOString();
  const allRows = [];
  let offset = 0;
  let totalCount = null;

  try {
    for (let page = 0; page < TAIPEI_MAX_PAGES; page += 1) {
      const url = `${src.url}&limit=${TAIPEI_PAGE_SIZE}&offset=${offset}`;
      const res = await fetchWithRetry(url, { timeoutMs: 45000 });
      const json = await res.json();
      const rows = json?.result?.results;
      if (!Array.isArray(rows)) {
        throw new Error('台北市 API 回傳格式非預期（缺少 result.results）');
      }
      if (totalCount === null && Number.isFinite(Number(json.result.count))) {
        totalCount = Number(json.result.count);
      }
      allRows.push(...rows);
      if (rows.length < TAIPEI_PAGE_SIZE) break;
      offset += TAIPEI_PAGE_SIZE;
      if (totalCount !== null && offset >= totalCount) break;
    }

    if (allRows.length === 0) {
      throw new Error('台北市 API 回傳 0 筆資料，保留上一版有效檔');
    }

    const payload = JSON.stringify({
      source: 'data.taipei',
      fetchedAt: nowIso,
      count: allRows.length,
      data: allRows,
    });
    const nextChecksum = sha256(JSON.stringify(allRows));
    const prevChecksum = meta.sources?.[src.id]?.checksum || null;

    if (!args.force && prevChecksum && prevChecksum === nextChecksum) {
      console.log('[sync-sources] [taipei_weekly] checksum 未變動，略過寫入。');
      updateSourceMeta(meta, src.id, src.name, src.role, {
        last_checked_at: nowIso,
        status: 'unchanged',
        error_message: null,
      });
      return { changed: false, ok: true };
    }

    writeAtomic(path.join(RAW_DIR, 'taipei-weekly.json'), `${payload}\n`);
    console.log(`[sync-sources] ✅ [taipei_weekly] 更新完成（${allRows.length} 筆）`);
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      last_success_at: nowIso,
      record_count: allRows.length,
      checksum: nextChecksum,
      status: 'success',
      error_message: null,
    });
    return { changed: true, ok: true };
  } catch (err) {
    console.warn(`[sync-sources] ⚠️ [taipei_weekly] 失敗：${err.message}`);
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      status: 'failed',
      error_message: err.message,
    });
    return { changed: false, ok: false };
  }
}

async function syncNtpcValidation(src, args, meta) {
  const nowIso = new Date().toISOString();
  try {
    const res = await fetchWithRetry(src.url, { timeoutMs: 90000 });
    const text = await res.text();
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    const lines = trimmed.split(/\r?\n/);

    if (!trimmed || trimmed.startsWith('<') || lines.length < 2) {
      throw new Error('新北市交叉驗證 CSV 無效或筆數不足');
    }

    const nextChecksum = sha256(text);
    const prevChecksum = meta.sources?.[src.id]?.checksum || null;
    const count = lines.length - 1;

    if (!args.force && prevChecksum && prevChecksum === nextChecksum) {
      console.log('[sync-sources] [ntpc_validation] checksum 未變動，略過寫入。');
      updateSourceMeta(meta, src.id, src.name, src.role, {
        last_checked_at: nowIso,
        status: 'unchanged',
        error_message: null,
      });
      return { changed: false, ok: true };
    }

    // 重要：存入 data/raw/validation/，絕不混入主庫 data/raw/ 以避免重複計算
    writeAtomic(path.join(VALIDATION_DIR, 'ntpc-sales.csv'), text);
    console.log(`[sync-sources] ✅ [ntpc_validation] 交叉驗證檔已更新（約 ${count} 筆，獨立存放於 data/raw/validation/）`);
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      last_success_at: nowIso,
      record_count: count,
      checksum: nextChecksum,
      status: 'success',
      error_message: null,
    });
    return { changed: false, ok: true }; // validation-only does not require rebuilding primary stats
  } catch (err) {
    console.warn(`[sync-sources] ⚠️ [ntpc_validation] 失敗：${err.message}`);
    updateSourceMeta(meta, src.id, src.name, src.role, {
      last_checked_at: nowIso,
      status: 'failed',
      error_message: err.message,
    });
    return { changed: false, ok: false };
  }
}

function emitGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    fs.appendFileSync(outPath, `${key}=${value}\n`, 'utf8');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.source === 'skip') {
    console.log('[sync-sources] source=skip，跳過同步外部來源。');
    emitGithubOutput('has_changes', 'true');
    return;
  }

  const config = readJsonSafe(args.config, { sources: [] });
  const meta = readJsonSafe(args.metadata, {
    schemaVersion: '1.1.0',
    engine: '房地產市調引擎 V1.1.0',
    sources: {},
  });

  let anyChanged = false;
  for (const src of config.sources || []) {
    if (!src.enabled) continue;
    if (args.source !== 'all') {
      if (args.source === 'moi' && src.id !== 'moi_transaction') continue;
      if (args.source === 'taipei' && src.id !== 'taipei_weekly') continue;
      if (args.source === 'ntpc' && src.id !== 'ntpc_validation') continue;
    }

    let outcome = { changed: false, ok: true };
    if (src.id === 'moi_transaction') {
      outcome = await syncMoi(src, args, meta);
    } else if (src.id === 'taipei_weekly') {
      outcome = await syncTaipei(src, args, meta);
    } else if (src.id === 'ntpc_validation') {
      outcome = await syncNtpcValidation(src, args, meta);
    }
    if (outcome.changed) anyChanged = true;
  }

  meta.updatedAt = new Date().toISOString();
  writeAtomic(args.metadata, `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`[sync-sources] 完成｜SYNC_HAS_CHANGES=${anyChanged}`);
  emitGithubOutput('has_changes', anyChanged ? 'true' : 'false');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[sync-sources] 未預期錯誤：${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  sha256,
  getPreviousRocSeason,
};

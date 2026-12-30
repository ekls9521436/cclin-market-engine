#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.1.0 — Self-healing 資料驗證與防覆蓋閘門（scripts/validate-data.js）
 *
 * 職責：
 *   1. 驗證候選 market-summary.json（可先寫入暫存檔，通過才原子替換正式檔）。
 *   2. 筆數歸零、或相較上一版驟降超過 70%（低於 30%）時中止發布，保留上一版有效資料。
 *   3. 檢查異常價格、日期倒置/缺漏，並將結果與警告寫入 data/metadata.json。
 *
 * 使用方式：
 *   node scripts/validate-data.js
 *   node scripts/validate-data.js --candidate data/market-summary.tmp.json --target data/market-summary.json --promote
 *
 * 零外部依賴，僅使用 Node.js 內建模組。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_TARGET = path.join(ROOT_DIR, 'data', 'market-summary.json');
const DEFAULT_METADATA = path.join(ROOT_DIR, 'data', 'metadata.json');
const MIN_UNIT_PRICE = 5;
const MAX_UNIT_PRICE = 400;
const MIN_RETENTION_RATIO = 0.3;

function parseArgs(argv) {
  const args = {
    candidate: DEFAULT_TARGET,
    target: DEFAULT_TARGET,
    metadata: DEFAULT_METADATA,
    promote: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--candidate' && argv[i + 1]) {
      args.candidate = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--target' && argv[i + 1]) {
      args.target = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--metadata' && argv[i + 1]) {
      args.metadata = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--promote') {
      args.promote = true;
    }
  }
  return args;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function validateSummaryObject(candidate, previous = null) {
  const errors = [];
  const warnings = [];

  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, errors: ['候選檔案不是有效的 JSON 物件'], warnings };
  }

  if (!candidate.version) errors.push('缺少 version 欄位');
  if (!candidate.districts || typeof candidate.districts !== 'object') {
    errors.push('缺少 districts 物件');
  }
  if (!candidate.cities || typeof candidate.cities !== 'object') {
    warnings.push('缺少 cities 物件（可能為舊版格式）');
  }

  const newCount = Number(candidate.national?.sampleCount ?? 0);
  if (!Number.isFinite(newCount) || newCount <= 0) {
    // 若無 national，退回加總 districts
    const distSum = Object.values(candidate.districts || {}).reduce(
      (sum, d) => sum + (Number(d?.sampleCount) || 0),
      0
    );
    if (distSum <= 0) {
      errors.push('有效成交筆數歸零（中止發布以保護舊資料）');
    }
  }

  // 防筆數驟降檢查（僅在上一版已有足夠樣本時啟用）
  const prevCount = Number(previous?.national?.sampleCount ?? 0);
  if (prevCount >= 20 && newCount > 0 && newCount < prevCount * MIN_RETENTION_RATIO) {
    errors.push(
      `全台樣本數異常驟降（${prevCount} -> ${newCount}，低於上一版 30%），已中止覆蓋`
    );
  }

  // 檢查日期斷層 / 倒置
  const oldest = candidate.oldestTradeDate || candidate.national?.oldestTradeDate || '';
  const latest = candidate.latestTradeDate || candidate.national?.latestTradeDate || '';
  if (!oldest || !latest) {
    warnings.push('缺少 oldestTradeDate 或 latestTradeDate');
  } else if (oldest > latest) {
    errors.push(`成交日期區間倒置（oldest=${oldest} > latest=${latest}）`);
  }

  // 檢查異常單價
  const checkPriceMap = (label, mapObj) => {
    if (!mapObj || typeof mapObj !== 'object') return;
    for (const [bType, price] of Object.entries(mapObj)) {
      const p = Number(price);
      if (!Number.isFinite(p) || p < MIN_UNIT_PRICE || p > MAX_UNIT_PRICE) {
        warnings.push(`${label} 的「${bType}」單價異常：${price} 萬/坪`);
      }
    }
  };

  if (candidate.national) {
    checkPriceMap('全台', candidate.national.avgUnitPrice);
    checkPriceMap('全台中位數', candidate.national.medianUnitPrice);
  }
  for (const [dist, info] of Object.entries(candidate.districts || {})) {
    checkPriceMap(dist, info?.medianUnitPrice || info?.avgUnitPrice);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

function updateMetadataValidation(metadataPath, result) {
  const meta = readJsonSafe(metadataPath) || {
    schemaVersion: '1.1.0',
    engine: '房地產市調引擎 V1.1.0',
    sources: {},
  };
  meta.validation = {
    status: result.ok ? (result.warnings.length > 0 ? 'warning' : 'passed') : 'failed',
    warnings: result.warnings,
    errors: result.errors,
    checkedAt: new Date().toISOString(),
  };
  meta.lastBuildStatus = result.ok ? 'success' : 'failed';
  fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
  fs.writeFileSync(metadataPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const candidate = readJsonSafe(args.candidate);
  const previous = args.candidate !== args.target ? readJsonSafe(args.target) : null;

  const result = validateSummaryObject(candidate, previous);
  updateMetadataValidation(args.metadata, result);

  if (result.warnings.length > 0) {
    console.warn(`[validate-data] ⚠️ 發現 ${result.warnings.length} 項警告：`);
    for (const w of result.warnings.slice(0, 10)) {
      console.warn(`  - ${w}`);
    }
  }

  if (!result.ok) {
    console.error(`[validate-data] ❌ 驗證失敗（共 ${result.errors.length} 項錯誤），已保留上一版正式資料：`);
    for (const e of result.errors) {
      console.error(`  - ${e}`);
    }
    process.exitCode = 1;
    return;
  }

  if (args.promote && args.candidate !== args.target) {
    fs.mkdirSync(path.dirname(args.target), { recursive: true });
    fs.renameSync(args.candidate, args.target);
    console.log(`[validate-data] ✅ 驗證通過並已原子替換正式檔：${args.target}`);
  } else {
    console.log(`[validate-data] ✅ 驗證通過：${args.candidate}`);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  validateSummaryObject,
  updateMetadataValidation,
};

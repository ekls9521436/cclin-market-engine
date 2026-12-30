#!/usr/bin/env node
/**
 * 房地產市調引擎 V1.1.0 — 中山區 B01-1 拓撲底圖轉換腳本
 *
 * 將文字版 data/topology/中山區_B01-1_道路底圖_V1.3.txt 轉換為
 * 供前端 engine/topology.js 與 scripts/build-summary.js 使用的靜態 JSON：
 *   data/topology/zhongshan-b01.json
 *
 * 使用方式：
 *   node scripts/build-topology.js
 *
 * 零外部依賴，僅使用 Node.js 內建模組。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INPUT = path.join(ROOT_DIR, 'data', 'topology', '中山區_B01-1_道路底圖_V1.3.txt');
const DEFAULT_OUTPUT = path.join(ROOT_DIR, 'data', 'topology', 'zhongshan-b01.json');

const SECTION_CN = { '1': '一段', '2': '二段', '3': '三段', '4': '四段', '5': '五段' };
const NUM_CN = { '1': '一', '2': '二', '3': '三', '4': '四', '5': '五' };

// 依拓撲底圖四極邊界建立相鄰分區關係
const ZONE_ADJACENCY = {
  Z1: ['Z2', 'Z3'],
  Z2: ['Z3', 'Z1'],
  Z3: ['Z2', 'Z4', 'Z1'],
  Z4: ['Z3'],
};

// 臺北市中山區官方名稱為「街」的路段（B01 底圖省略「街」字）
const STREET_NAMES = new Set([
  '一江', '中原', '五常', '伊通', '合江', '四平', '天津', '安東', '德惠', '撫順',
  '朱崙', '濱江', '玉門', '興安', '華陰', '農安', '通北', '遼寧', '錦州', '錦西',
  '雙城',
]);

/**
 * 將 B01 縮寫路名正規化為完整中文路名
 * 例：中山北4 -> 中山北路四段、南京東3 -> 南京東路三段、市民二 -> 市民大道二段、錦州 -> 錦州街、北安 -> 北安路
 */
function expandRoadName(token) {
  const s = String(token || '').trim();
  if (!s) return '';

  // 已含大道／路／街者直接回傳
  if (/(?:大道|路|街)(?:[一二三四五六七八九十]+段)?$/.test(s)) {
    return s;
  }

  // 特殊大道
  let m = s.match(/^(市民|堤頂)([一二三四五1-5])$/);
  if (m) {
    const sec = SECTION_CN[m[2]] || `${m[2]}段`;
    return `${m[1]}大道${sec}`;
  }

  // X路 + 數字段（例：中山北4、長安東1、南京東3、新生北2、建國北1、民權東2、民生東3、復興南1、八德2）
  m = s.match(/^(中山北|長安東|長安西|南京東|南京西|新生北|建國北|建國南|民權東|民權西|民生東|民生西|民族東|民族西|復興南|復興北|八德)([1-5])$/);
  if (m) {
    return `${m[1]}路${SECTION_CN[m[2]]}`;
  }

  // 敬業一/二/三/四、樂群二/三（為「路」名本身而非段）
  m = s.match(/^(敬業|樂群)([一二三四五1-5])$/);
  if (m) {
    const n = NUM_CN[m[2]] || m[2];
    return `${m[1]}${n}路`;
  }

  // 官方名稱為「街」者補「街」
  if (STREET_NAMES.has(s)) {
    return `${s}街`;
  }

  // 其他標準路名補「路」
  return `${s}路`;
}

/**
 * 切分以空白分隔的道路區塊（忽略括號內的空白）
 */
function splitRoadEntries(roadText) {
  const entries = [];
  let buf = '';
  let depthParen = 0;
  let depthBrace = 0;

  for (let i = 0; i < roadText.length; i += 1) {
    const ch = roadText[i];
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);

    if (/\s/.test(ch) && depthParen === 0 && depthBrace === 0) {
      if (buf.trim()) entries.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) entries.push(buf.trim());
  return entries;
}

/**
 * 切分逗號分隔的項目（忽略大括號內的逗號）
 */
function splitTopLevelCommas(str) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function parseNumberSpec(spec) {
  const oddRanges = [];
  const evenRanges = [];
  const inlineLanes = [];
  if (!spec) return { oddRanges, evenRanges, inlineLanes };

  const tokens = splitTopLevelCommas(spec);
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/臨/g, '').trim();
    if (!tok) continue;

    // 內嵌巷弄，例如 1{1..3,11,12,30} 或 326{285}
    const laneMatch = tok.match(/^(\d+)\{([^}]+)\}$/);
    if (laneMatch) {
      inlineLanes.push(parseLaneToken(tok));
      continue;
    }

    // 偶數前綴 E392-456 或 E2
    const isEven = /^E/i.test(tok);
    const body = isEven ? tok.slice(1) : tok;

    // 解析區間或單號（忽略之號尾碼如 49-3 -> 49, 325-325-4 -> 325..325）
    const parts = body.match(/\d+/g);
    if (!parts || parts.length === 0) continue;

    let min = Number(parts[0]);
    let max = min;

    // 處理如 47-409（min < max 且符合區間）或 392-456
    if (parts.length >= 2) {
      const second = Number(parts[1]);
      if (second >= min && second > 10) {
        max = second;
      } else if (body.includes('-') && parts.length === 2 && second >= min) {
        max = second;
      }
      // 處理像 57-77-5（區間 57-77）
      if (parts.length === 3 && second > min) {
        max = second;
      }
    }

    if (isEven) {
      evenRanges.push([min, max]);
    } else {
      oddRanges.push([min, max]);
    }
  }

  return { oddRanges, evenRanges, inlineLanes };
}

function parseLaneToken(rawTok) {
  const tok = String(rawTok || '').trim();
  const m = tok.match(/^(\d+)\{([^}]+)\}$/);
  if (!m) {
    const num = Number((tok.match(/(\d+)/) || [])[1]);
    return Number.isFinite(num) ? { lane: num } : null;
  }

  const lane = Number(m[1]);
  const alleySpec = m[2];
  const alleys = [];

  for (const part of alleySpec.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const parity = p.includes('雙') ? 'even' : (p.includes('單') ? 'odd' : null);
    const rangeMatch = p.match(/(\d+)(?:\.\.|-)(\d+)/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      const entry = { min: Math.min(a, b), max: Math.max(a, b) };
      if (parity) entry.parity = parity;
      alleys.push(entry);
    } else {
      const single = Number((p.match(/(\d+)/) || [])[1]);
      if (Number.isFinite(single)) {
        const entry = { min: single, max: single };
        if (parity) entry.parity = parity;
        alleys.push(entry);
      }
    }
  }

  return { lane, alleys };
}

function parseRoadEntry(entry) {
  const m = entry.match(/^([^\(+]+)(?:\(([^)]*)\))?(?:\+(.*))?$/);
  if (!m) return null;

  const rawRoad = m[1].trim();
  const road = expandRoadName(rawRoad);
  const { oddRanges, evenRanges, inlineLanes } = parseNumberSpec(m[2] || '');

  const lanes = [...inlineLanes];
  if (m[3]) {
    for (const laneTok of splitTopLevelCommas(m[3])) {
      const parsed = parseLaneToken(laneTok);
      if (parsed) lanes.push(parsed);
    }
  }

  const obj = { road, raw: rawRoad };
  if (oddRanges.length > 0) obj.odd = oddRanges;
  if (evenRanges.length > 0) obj.even = evenRanges;
  if (lanes.length > 0) obj.lanes = lanes;
  return obj;
}

function parseTopologyText(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let version = '1.3';
  const zones = {};
  const lis = [];
  let currentZoneId = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      const vm = line.match(/V(\d+(?:\.\d+)*)/i);
      if (vm) version = vm[1];
      continue;
    }

    // Zone header: [Z1:大直水岸山麓] !N:... !S:... !W:... !E:...
    if (line.startsWith('[')) {
      const zm = line.match(/^\[(Z\d+):([^\]]+)\]\s*(.*)$/);
      if (zm) {
        const id = zm[1].trim();
        const name = zm[2].trim();
        const borderText = zm[3] || '';
        const borders = {};
        for (const dir of ['N', 'S', 'W', 'E']) {
          const bm = borderText.match(new RegExp(`!${dir}:([^!]+)`));
          if (bm) borders[dir] = bm[1].trim();
        }
        zones[id] = {
          id,
          name,
          borders,
          adjacentZones: ZONE_ADJACENCY[id] || [],
          liCount: 0,
        };
        currentZoneId = id;
      }
      continue;
    }

    // Li entry: @里名|地標1,地標2: 道路...
    if (line.startsWith('@') && currentZoneId) {
      const lm = line.match(/^@([^|]+)\|([^:]+):\s*(.*)$/);
      if (lm) {
        const liName = lm[1].trim();
        const landmarks = lm[2]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const roadEntries = splitRoadEntries(lm[3] || '')
          .map(parseRoadEntry)
          .filter(Boolean);

        lis.push({
          zoneId: currentZoneId,
          zoneName: zones[currentZoneId].name,
          liName,
          landmarks,
          roads: roadEntries,
        });
        zones[currentZoneId].liCount += 1;
      }
    }
  }

  return {
    city: '台北市',
    district: '中山區',
    source: '中山區_B01-1_道路底圖_V1.3.txt',
    topologyVersion: version,
    updatedAt: new Date().toISOString().slice(0, 10),
    zoneCount: Object.keys(zones).length,
    liCount: lis.length,
    zones,
    lis,
  };
}

function main() {
  const inputFile = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_INPUT;
  const outputFile = process.argv[3] ? path.resolve(process.argv[3]) : DEFAULT_OUTPUT;

  const text = fs.readFileSync(inputFile, 'utf8');
  const topology = parseTopologyText(text);

  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, `${JSON.stringify(topology, null, 2)}\n`, 'utf8');

  const sizeKb = (fs.statSync(outputFile).size / 1024).toFixed(1);
  console.log(
    `[build-topology] ✅ 轉換完成！V${topology.topologyVersion}｜` +
    `${topology.zoneCount} 分區｜${topology.liCount} 里 -> ${outputFile} (${sizeKb} KB)`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  expandRoadName,
  parseTopologyText,
};

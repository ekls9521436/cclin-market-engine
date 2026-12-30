/**
 * 房地產市調引擎 V1.1.0 — 地理位置定位與拓撲關聯模組
 *
 * 純 JavaScript 實作，零外部套件或 API 依賴。
 * 同時支援瀏覽器全域變數（window.CCLinTopology）與 Node.js CommonJS。
 *
 * 兩階段地理定位策略：
 *   - 第一階段（拓撲底圖）：依 B01 拓撲規則判定 分區(Z1–Z4)、里別、路段、巷弄、門牌，並支援歧義與人工覆核旗標。
 *   - 第二階段（座標距離）：若雙方皆具備經緯度，計算 Haversine 直線距離（公里）。
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CCLinTopology = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SECTION_MAP = {
    '1': '一', '2': '二', '3': '三', '4': '四', '5': '五',
    '一': '一', '二': '二', '三': '三', '四': '四', '五': '五',
  };

  function normalizeText(str) {
    return String(str || '').trim().replace(/臺/g, '台');
  }

  function normalizeRoadName(rawRoad) {
    let s = normalizeText(rawRoad).replace(/\s+/g, '');
    if (!s) return '';
    // 將「南京東路3段」統一成「南京東路三段」
    s = s.replace(/([1-5])段/g, (_, d) => `${SECTION_MAP[d] || d}段`);
    return s;
  }

  /**
   * 解析台灣地址，擷取縣市、行政區、路段、巷、弄、門牌號
   */
  function parseTaiwanAddress(rawAddress) {
    const original = normalizeText(rawAddress);
    if (!original) {
      return {
        city: '',
        district: '',
        liHint: '',
        road: '',
        lane: null,
        alley: null,
        houseNumber: null,
        houseNumberRange: null,
        subNumber: null,
        floor: null,
        raw: '',
      };
    }

    let rest = original.replace(/\s+/g, '');
    let city = '';
    let district = '';

    const cityMatch = rest.match(/^(.{2}[市縣])/);
    if (cityMatch) {
      city = cityMatch[1];
      rest = rest.slice(city.length);
    }

    const distMatch = rest.match(/^([^路街\d]{1,3}[區鄉鎮市])/);
    if (distMatch) {
      district = distMatch[1];
      rest = rest.slice(district.length);
    }

    // 臺北市周報常見地址格式會包含里別（例：中原里民生東路二段48號）
    let liHint = '';
    const liMatch = rest.match(/^([^路街大道\d]{1,4}里)(?:\d+鄰)?/);
    if (liMatch) {
      liHint = liMatch[1].replace(/里$/, '');
      rest = rest.slice(liMatch[0].length);
    }

    let road = '';
    const roadMatch = rest.match(/^([^巷弄號樓室\d]+?(?:大道|路|街)(?:[一二三四五六七八九十\d]+段)?)/);
    if (roadMatch) {
      road = normalizeRoadName(roadMatch[1]);
      rest = rest.slice(roadMatch[1].length);
    }

    const laneMatch = rest.match(/(\d+)巷/);
    const alleyMatch = rest.match(/(\d+)弄/);
    // 支援 MOI 實價登錄遮罩門牌區間（例：1~30號、31~60號、151~180號）
    const rangeMatch = rest.match(/(\d+)\s*[~～\-]\s*(\d+)\s*號/);
    const numMatch = !rangeMatch ? rest.match(/(\d+)(?:之(\d+))?號/) : null;
    const floorMatch = rest.match(/(\d+)樓/);

    let houseNumberRange = null;
    let houseNumber = null;
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      houseNumberRange = [start, end];
      if (start === end) {
        houseNumber = start;
      }
    } else if (numMatch) {
      houseNumber = Number(numMatch[1]);
    } else if (!laneMatch && !alleyMatch) {
      // 處理無「號」但結尾只有數字門牌的簡寫
      const bareNum = rest.match(/^(\d+)/);
      if (bareNum) houseNumber = Number(bareNum[1]);
    }

    return {
      city,
      district,
      liHint,
      road,
      lane: laneMatch ? Number(laneMatch[1]) : null,
      alley: alleyMatch ? Number(alleyMatch[1]) : null,
      houseNumber,
      houseNumberRange,
      subNumber: numMatch && numMatch[2] ? Number(numMatch[2]) : null,
      floor: floorMatch ? Number(floorMatch[1]) : null,
      raw: original,
    };
  }

  function numberInRanges(num, ranges) {
    if (!Number.isFinite(num) || !Array.isArray(ranges)) return false;
    for (const r of ranges) {
      const min = Array.isArray(r) ? r[0] : r.min;
      const max = Array.isArray(r) ? r[1] : r.max;
      if (num >= min && num <= max) return true;
    }
    return false;
  }

  function rangeHasParityOverlap(start, end, parity, ranges) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Array.isArray(ranges)) return false;
    const s = Math.min(start, end);
    const e = Math.max(start, end);
    for (const r of ranges) {
      const min = Array.isArray(r) ? r[0] : r.min;
      const max = Array.isArray(r) ? r[1] : r.max;
      const lo = Math.max(s, min);
      const hi = Math.min(e, max);
      if (lo > hi) continue;
      if (lo < hi) return true;
      const wantRem = parity === 'even' ? 0 : 1;
      if (lo % 2 === wantRem) return true;
    }
    return false;
  }

  function alleyMatches(alley, alleySpecs) {
    if (!Number.isFinite(alley) || !Array.isArray(alleySpecs)) return false;
    for (const spec of alleySpecs) {
      if (alley < spec.min || alley > spec.max) continue;
      if (spec.parity === 'odd' && alley % 2 === 0) continue;
      if (spec.parity === 'even' && alley % 2 !== 0) continue;
      return true;
    }
    return false;
  }

  function matchRoadEntry(parsed, roadEntry) {
    const entryRoad = normalizeRoadName(roadEntry.road);
    if (!parsed.road || parsed.road !== entryRoad) return null;

    // 1. 巷 + 弄 精確比對（最高優先）
    if (parsed.lane !== null && Array.isArray(roadEntry.lanes)) {
      const laneSpec = roadEntry.lanes.find((l) => l.lane === parsed.lane);
      if (laneSpec) {
        if (parsed.alley !== null && Array.isArray(laneSpec.alleys) && laneSpec.alleys.length > 0) {
          if (alleyMatches(parsed.alley, laneSpec.alleys)) {
            return { score: 100, level: 'alley' };
          }
        }
        return { score: 90, level: 'lane' };
      }
    }

    // 2. 單一門牌單偶數區間比對
    if (parsed.houseNumber !== null) {
      const n = parsed.houseNumber;
      const isEven = n % 2 === 0;
      if (isEven && numberInRanges(n, roadEntry.even)) {
        return { score: 82, level: 'houseNumber' };
      }
      if (!isEven && numberInRanges(n, roadEntry.odd)) {
        return { score: 82, level: 'houseNumber' };
      }
      // 容錯：若門牌落在未標註單偶的區間中
      if (!isEven && numberInRanges(n, roadEntry.even)) {
        return { score: 50, level: 'houseNumber_parity_mismatch' };
      }
      if (isEven && numberInRanges(n, roadEntry.odd)) {
        return { score: 50, level: 'houseNumber_parity_mismatch' };
      }
    }

    // 2b. MOI 遮罩門牌區間重疊比對（例：1~30號、31~60號）
    if (Array.isArray(parsed.houseNumberRange) && parsed.houseNumberRange.length === 2) {
      const [start, end] = parsed.houseNumberRange;
      if (
        rangeHasParityOverlap(start, end, 'odd', roadEntry.odd) ||
        rangeHasParityOverlap(start, end, 'even', roadEntry.even)
      ) {
        return { score: 80, level: 'houseNumberRange' };
      }
    }

    // 3. 僅路段名稱吻合
    return { score: 30, level: 'road' };
  }

  /**
   * 依拓撲底圖定位地址，回傳標準地理識別物件（含歧義與人工覆核旗標）
   */
  function locateAddress(rawAddress, topology) {
    const parsed = typeof rawAddress === 'string'
      ? parseTaiwanAddress(rawAddress)
      : {
          city: normalizeText(rawAddress?.city),
          district: normalizeText(rawAddress?.district),
          liHint: normalizeText(rawAddress?.liHint || rawAddress?.liName || '').replace(/里$/, ''),
          road: normalizeRoadName(rawAddress?.road),
          lane: rawAddress?.lane ?? null,
          alley: rawAddress?.alley ?? null,
          houseNumber: rawAddress?.houseNumber ?? null,
          houseNumberRange: Array.isArray(rawAddress?.houseNumberRange) ? rawAddress.houseNumberRange : null,
          latitude: rawAddress?.latitude ?? null,
          longitude: rawAddress?.longitude ?? null,
          raw: normalizeText(rawAddress?.address || rawAddress?.raw || ''),
        };

    const base = {
      city: parsed.city || topology?.city || '',
      district: parsed.district || topology?.district || '',
      zoneId: null,
      zoneName: null,
      liName: null,
      liHint: parsed.liHint || '',
      road: parsed.road || '',
      lane: parsed.lane ?? null,
      alley: parsed.alley ?? null,
      houseNumber: parsed.houseNumber ?? null,
      houseNumberRange: parsed.houseNumberRange ?? null,
      latitude: typeof rawAddress === 'object' && rawAddress?.latitude != null ? Number(rawAddress.latitude) : null,
      longitude: typeof rawAddress === 'object' && rawAddress?.longitude != null ? Number(rawAddress.longitude) : null,
      topologyVersion: topology?.topologyVersion || null,
      matchLevel: 'none',
      ambiguous: false,
      needsReview: false,
      candidates: [],
    };

    if (!topology || !Array.isArray(topology.lis)) {
      return base;
    }

    // 若明確指定其他行政區，不套用中山拓撲
    if (
      parsed.district &&
      topology.district &&
      parsed.district !== topology.district
    ) {
      return {
        ...base,
        topologyVersion: null,
        matchLevel: 'out_of_scope',
      };
    }

    const hits = [];
    for (const li of topology.lis) {
      let best = null;
      if (parsed.road && Array.isArray(li.roads)) {
        for (const roadEntry of li.roads) {
          const m = matchRoadEntry(parsed, roadEntry);
          if (m && (!best || m.score > best.score)) {
            best = m;
          }
        }
      }

      // 若無道路匹配，嘗試地標關鍵字
      if (!best && parsed.raw && Array.isArray(li.landmarks)) {
        const hitLandmark = li.landmarks.find((lm) => lm && parsed.raw.includes(lm));
        if (hitLandmark) {
          best = { score: 40, level: 'landmark' };
        }
      }

      if (best) {
        hits.push({
          zoneId: li.zoneId,
          zoneName: li.zoneName,
          liName: li.liName,
          score: best.score,
          level: best.level,
        });
      }
    }

    if (hits.length === 0) {
      // 若路段與地標皆未命中，但地址帶有里別提示，直接利用 liHint 對應
      if (parsed.liHint) {
        const liMatch = topology.lis.find((l) => l.liName === parsed.liHint);
        if (liMatch) {
          return {
            ...base,
            city: topology.city || base.city,
            district: topology.district || base.district,
            zoneId: liMatch.zoneId,
            zoneName: liMatch.zoneName,
            liName: liMatch.liName,
            matchLevel: 'liHint',
            ambiguous: false,
            needsReview: true,
            candidates: [{
              zoneId: liMatch.zoneId,
              zoneName: liMatch.zoneName,
              liName: liMatch.liName,
              matchLevel: 'liHint',
            }],
          };
        }
      }
      return {
        ...base,
        needsReview: Boolean(parsed.road),
      };
    }

    hits.sort((a, b) => b.score - a.score);
    let topScore = hits[0].score;
    let topHits = hits.filter((h) => h.score === topScore);

    // 若有里別提示（liHint），於歧義或低分（僅路段吻合）時輔助精準收斂
    if (parsed.liHint) {
      const topLiHits = topHits.filter((h) => h.liName === parsed.liHint);
      if (topLiHits.length > 0 && topHits.length > 1) {
        topHits = topLiHits;
      } else if (topScore < 80) {
        const anyLiHits = hits.filter((h) => h.liName === parsed.liHint);
        if (anyLiHits.length > 0) {
          topHits = anyLiHits;
          topScore = Math.max(topScore, 75);
        }
      }
    }

    const ambiguous = topHits.length > 1;
    const needsReview = ambiguous || topScore < 75;

    return {
      ...base,
      city: topology.city || base.city,
      district: topology.district || base.district,
      zoneId: topHits[0].zoneId,
      zoneName: topHits[0].zoneName,
      liName: topHits[0].liName,
      matchLevel: topHits[0].level,
      ambiguous,
      needsReview,
      candidates: topHits.map((h) => ({
        zoneId: h.zoneId,
        zoneName: h.zoneName,
        liName: h.liName,
        matchLevel: h.level,
      })),
    };
  }

  /**
   * 計算兩組經緯度的直線距離（Haversine，公里）
   */
  function haversineDistanceKm(lat1, lng1, lat2, lng2) {
    const a1 = Number(lat1);
    const o1 = Number(lng1);
    const a2 = Number(lat2);
    const o2 = Number(lng2);
    if (![a1, o1, a2, o2].every(Number.isFinite)) return null;

    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(a2 - a1);
    const dLng = toRad(o2 - o1);
    const s =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(a1)) * Math.cos(toRad(a2)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  function areZonesAdjacent(zoneA, zoneB, topology) {
    if (!zoneA || !zoneB || zoneA === zoneB) return false;
    const zInfo = topology?.zones?.[zoneA];
    if (zInfo && Array.isArray(zInfo.adjacentZones)) {
      return zInfo.adjacentZones.includes(zoneB);
    }
    // 預設中山 B01 相鄰關係備援
    const fallback = {
      Z1: ['Z2', 'Z3'],
      Z2: ['Z3', 'Z1'],
      Z3: ['Z2', 'Z4', 'Z1'],
      Z4: ['Z3'],
    };
    return Array.isArray(fallback[zoneA]) && fallback[zoneA].includes(zoneB);
  }

  /**
   * 兩階段地理關聯分數（0–100）
   *   - Stage 1（拓撲）：同里(100) / 同區同路(92) / 同區(82) / 相鄰區(62) / 同行政區(45) / 跨區(15)
   *   - Stage 2（座標）：雙方皆有經緯度時，依直線距離計算分數並結合拓撲結果
   */
  function calcTopologyRelation(geoA, geoB, topology) {
    if (!geoA || !geoB) {
      return { relation: 'unknown', score: 50, distanceKm: null };
    }

    const distA = normalizeText(geoA.district);
    const distB = normalizeText(geoB.district);
    const roadA = normalizeRoadName(geoA.road);
    const roadB = normalizeRoadName(geoB.road);
    const zoneA = geoA.zoneId || geoA.z || null;
    const zoneB = geoB.zoneId || geoB.z || null;
    const liA = geoA.liName || geoA.li || null;
    const liB = geoB.liName || geoB.li || null;

    let relation = 'different_district';
    let topoScore = 15;

    if (liA && liB && liA === liB && (!distA || !distB || distA === distB)) {
      relation = 'same_li';
      topoScore = 100;
    } else if (zoneA && zoneB && zoneA === zoneB && roadA && roadB && roadA === roadB) {
      relation = 'same_road_same_zone';
      topoScore = 92;
    } else if (zoneA && zoneB && zoneA === zoneB) {
      relation = 'same_zone';
      topoScore = 82;
    } else if (zoneA && zoneB && areZonesAdjacent(zoneA, zoneB, topology)) {
      relation = 'adjacent_zone';
      topoScore = 62;
    } else if (distA && distB && distA === distB) {
      if (roadA && roadB && roadA === roadB) {
        relation = 'same_road_same_district';
        topoScore = 78;
      } else {
        relation = 'same_district';
        topoScore = 45;
      }
    }

    // 第二階段：有座標時計算直線距離
    const latA = geoA.latitude ?? geoA.lat;
    const lngA = geoA.longitude ?? geoA.lng;
    const latB = geoB.latitude ?? geoB.lat;
    const lngB = geoB.longitude ?? geoB.lng;
    const distanceKm = haversineDistanceKm(latA, lngA, latB, lngB);

    if (distanceKm !== null) {
      let distScore = 15;
      if (distanceKm <= 0.3) distScore = 100;
      else if (distanceKm <= 0.6) distScore = 90;
      else if (distanceKm <= 1.0) distScore = 80;
      else if (distanceKm <= 1.8) distScore = 65;
      else if (distanceKm <= 3.0) distScore = 45;
      else distScore = 25;

      return {
        relation,
        score: Math.round(distScore * 0.65 + topoScore * 0.35),
        distanceKm: Math.round(distanceKm * 100) / 100,
      };
    }

    return {
      relation,
      score: topoScore,
      distanceKm: null,
    };
  }

  return {
    normalizeRoadName,
    parseTaiwanAddress,
    locateAddress,
    haversineDistanceKm,
    areZonesAdjacent,
    calcTopologyRelation,
  };
});

/**
 * 房地產市調引擎 V1.1.0 — 市場比較法可比成交配對引擎（engine/comparable.js）
 *
 * 純 JavaScript 實作，零外部套件或 API 依賴。
 * 同時支援瀏覽器全域變數（window.CCLinComparable）與 Node.js CommonJS。
 *
 * 配對優先順序：
 *   1. same_community_same_type       同社區、同建物類型（最高）
 *   2. same_zone_same_type            同微型區域（Z1–Z4）、同建物類型（高）
 *   3. adjacent_zone_same_type        相鄰微型區域、同建物類型（高）
 *   4. same_li_similar_spec           同里、相近屋齡與坪數（中）
 *   5. same_district_similar_product  同行政區、相近產品（輔助）
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    let topologyMod = null;
    try {
      topologyMod = require('./topology.js');
    } catch (_) {
      topologyMod = null;
    }
    module.exports = factory(topologyMod);
  } else {
    root.CCLinComparable = factory(root.CCLinTopology || null);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Topology) {
  'use strict';

  const TIER_META = {
    same_community_same_type: { rank: 1, label: '同社區・同類型', weight: 1.0 },
    same_zone_same_type: { rank: 2, label: '同微型區・同類型', weight: 0.85 },
    adjacent_zone_same_type: { rank: 3, label: '相鄰微型區・同類型', weight: 0.72 },
    same_li_similar_spec: { rank: 4, label: '同里・相近屋齡坪數', weight: 0.65 },
    same_district_similar_product: { rank: 5, label: '同行政區・相近產品', weight: 0.45 },
  };

  function round1(num) {
    return Number.isFinite(num) ? Math.round(num * 10) / 10 : null;
  }

  function toNum(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeText(str) {
    return String(str || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  function normalizeBuildingType(rawType) {
    const s = String(rawType || '').trim();
    if (!s) return '';
    if (s.includes('套房')) return '套房';
    if (s.includes('住宅大樓') || s.includes('電梯大樓') || s.includes('大樓')) return '電梯大樓';
    if (s.includes('華廈')) return '華廈';
    if (s.includes('公寓')) return '公寓';
    if (s.includes('透天')) return '透天厝';
    return s;
  }

  function percentile(sortedNums, p) {
    if (!sortedNums.length) return null;
    if (sortedNums.length === 1) return sortedNums[0];
    const idx = (sortedNums.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const w = idx - lo;
    return sortedNums[lo] * (1 - w) + sortedNums[hi] * w;
  }

  function resolveGeo(obj, topology) {
    const zoneId = obj.zoneId || obj.z || null;
    const liName = obj.liName || obj.li || null;
    if (zoneId || liName) {
      return {
        city: obj.city || topology?.city || '',
        district: obj.district || topology?.district || '',
        zoneId,
        liName,
        road: obj.road || obj.rd || '',
      };
    }

    if (Topology && topology && (obj.address || obj.road || obj.rd)) {
      const addrStr = obj.address || `${obj.city || ''}${obj.district || ''}${obj.road || obj.rd || ''}`;
      return Topology.locateAddress(addrStr, topology);
    }

    return {
      city: obj.city || '',
      district: obj.district || '',
      zoneId: null,
      liName: null,
      road: obj.road || obj.rd || '',
    };
  }

  function areAdjacent(zoneA, zoneB, topology) {
    if (!zoneA || !zoneB || zoneA === zoneB) return false;
    if (Topology && typeof Topology.areZonesAdjacent === 'function') {
      return Topology.areZonesAdjacent(zoneA, zoneB, topology);
    }
    const zInfo = topology?.zones?.[zoneA];
    if (zInfo && Array.isArray(zInfo.adjacentZones)) {
      return zInfo.adjacentZones.includes(zoneB);
    }
    return false;
  }

  function classifyTier(target, targetGeo, comp, compGeo, topology, ageDiff, sizeRatio) {
    const targetComm = normalizeText(target.community || target.cm);
    const compComm = normalizeText(comp.cm || comp.community);
    const targetType = normalizeBuildingType(target.buildingType || target.type || target.t);
    const compType = normalizeBuildingType(comp.t || comp.buildingType || comp.type);

    const sameType = Boolean(targetType && compType && targetType === compType);
    const sameComm = Boolean(targetComm && compComm && (targetComm === compComm || targetComm.includes(compComm) || compComm.includes(targetComm)));
    const sameZone = Boolean(targetGeo.zoneId && compGeo.zoneId && targetGeo.zoneId === compGeo.zoneId);
    const adjZone = Boolean(targetGeo.zoneId && compGeo.zoneId && areAdjacent(targetGeo.zoneId, compGeo.zoneId, topology));
    const sameLi = Boolean(targetGeo.liName && compGeo.liName && targetGeo.liName === compGeo.liName);

    const ageClose = ageDiff === null || ageDiff <= 12;
    const sizeClose = sizeRatio === null || sizeRatio <= 0.35;

    // 1. 同社區、同建物類型
    if (sameComm && sameType) return 'same_community_same_type';
    // 2. 同微型區域、同建物類型
    if (sameZone && sameType) return 'same_zone_same_type';
    // 3. 相鄰微型區域、同建物類型
    if (adjZone && sameType) return 'adjacent_zone_same_type';
    // 4. 同里、相近屋齡與坪數
    if (sameLi && ageClose && sizeClose) return 'same_li_similar_spec';
    // 5. 同行政區、相近產品
    if (sameType || (ageClose && sizeClose)) return 'same_district_similar_product';

    return null;
  }

  function calcSimilarity(tier, ageDiff, sizeRatio, floorDiff, roadSame) {
    let score = (TIER_META[tier]?.weight || 0.4) * 100;

    if (roadSame) score += 5;
    if (ageDiff !== null) {
      if (ageDiff <= 5) score += 5;
      else if (ageDiff <= 10) score += 1;
      else if (ageDiff <= 20) score -= 5;
      else score -= 12;
    }
    if (sizeRatio !== null) {
      if (sizeRatio <= 0.15) score += 5;
      else if (sizeRatio <= 0.3) score += 0;
      else if (sizeRatio <= 0.5) score -= 6;
      else score -= 12;
    }
    if (floorDiff !== null && floorDiff > 8) {
      score -= 3;
    }

    return Math.max(0, Math.min(100, Math.round(score)));
  }

  function computeConfidenceScore(comparables, excludedSpecialCount, totalCandidates) {
    const n = comparables.length;
    if (n === 0) return 0;

    // 1. 樣本數分數（上限 40）
    const countScore = Math.min(40, (Math.log2(n + 1) / Math.log2(16)) * 40);

    // 2. 可比層級品質分數（上限 35）
    const avgTierWeight =
      comparables.reduce((sum, c) => sum + (TIER_META[c.tier]?.weight || 0.4), 0) / n;
    const tierScore = avgTierWeight * 35;

    // 3. 價格集中度分數（P75 - P25 與中位數比率，上限 15）
    const units = comparables.map((c) => c.item.u).sort((a, b) => a - b);
    const med = percentile(units, 0.5);
    const spread = med > 0 ? (percentile(units, 0.75) - percentile(units, 0.25)) / med : 1;
    const spreadScore = spread <= 0.15 ? 15 : spread <= 0.25 ? 11 : spread <= 0.4 ? 7 : 3;

    // 4. 乾淨度分數（特殊交易排除後比例，上限 10）
    const cleanRatio = totalCandidates > 0 ? 1 - Math.min(0.6, excludedSpecialCount / totalCandidates) : 1;
    const cleanScore = cleanRatio * 10;

    return Math.max(0, Math.min(100, Math.round(countScore + tierScore + spreadScore + cleanScore)));
  }

  /**
   * 執行市場比較法，找出最值得比較的可比成交與三種參考價格
   */
  function findComparables(target, compsItems, options = {}) {
    const {
      topology = null,
      excludeSpecial = true,
      excludeOutliers = true,
      maxResults = 15,
      minPreferredSamples = 5,
    } = options;

    if (!target || !Array.isArray(compsItems)) {
      return {
        target: target || null,
        sampleCount: 0,
        excludedSpecialCount: 0,
        excludedOutlierCount: 0,
        parkingSplitCount: 0,
        medianUnitPrice: null,
        avgUnitPrice: null,
        p25UnitPrice: null,
        p75UnitPrice: null,
        tradeDateDistribution: {},
        pricing: null,
        confidenceScore: 0,
        confidenceLevel: 'low',
        comparables: [],
      };
    }

    const targetGeo = resolveGeo(target, topology);
    const targetAge = toNum(target.age ?? target.a);
    const targetSize = toNum(target.size ?? target.area ?? target.ping ?? target.s);
    const targetFloor = toNum(target.floor ?? target.floorNum ?? target.fl);
    const targetRoad = String(targetGeo.road || target.road || target.rd || '').trim();

    let excludedSpecialCount = 0;
    const candidates = [];

    for (const item of compsItems) {
      const unit = toNum(item.u);
      if (unit === null || unit <= 0) continue;

      if (excludeSpecial && (item.sp === 1 || item.isSpecial === 1)) {
        excludedSpecialCount += 1;
        continue;
      }

      const compGeo = resolveGeo(item, topology);
      const compAge = toNum(item.a ?? item.age);
      const compSize = toNum(item.s ?? item.areaPing);
      const compFloor = toNum(item.fl ?? item.floorNum);

      const ageDiff = targetAge !== null && compAge !== null ? Math.abs(compAge - targetAge) : null;
      const sizeDiff = targetSize !== null && compSize !== null ? Math.abs(compSize - targetSize) : null;
      const sizeRatio = targetSize !== null && targetSize > 0 && sizeDiff !== null ? sizeDiff / targetSize : null;
      const floorDiff = targetFloor !== null && compFloor !== null ? Math.abs(compFloor - targetFloor) : null;
      const roadSame = Boolean(targetRoad && (item.rd || compGeo.road) && targetRoad === (item.rd || compGeo.road));

      const tier = classifyTier(target, targetGeo, item, compGeo, topology, ageDiff, sizeRatio);
      if (!tier) continue;

      const similarity = calcSimilarity(tier, ageDiff, sizeRatio, floorDiff, roadSame);
      candidates.push({
        tier,
        tierRank: TIER_META[tier].rank,
        tierLabel: TIER_META[tier].label,
        similarity,
        diffs: {
          ageDiff: ageDiff !== null ? Math.round(ageDiff) : null,
          sizeDiff: sizeDiff !== null ? Math.round(sizeDiff * 100) / 100 : null,
          floorDiff: floorDiff !== null ? Math.round(floorDiff) : null,
        },
        geo: {
          zoneId: compGeo.zoneId,
          liName: compGeo.liName,
          road: item.rd || compGeo.road || '',
        },
        item,
      });
    }

    // 排序：層級優先 -> 相似度高到低 -> 成交日期新到舊
    candidates.sort((a, b) => {
      if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      return String(b.item.d || '').localeCompare(String(a.item.d || ''));
    });

    // 若高層級已有足夠樣本，仍可限制為最相關的前 maxResults 筆
    let selected = candidates.slice(0, maxResults);
    if (candidates.length >= minPreferredSamples) {
      const topTiered = candidates.filter((c) => c.tierRank <= 4);
      if (topTiered.length >= minPreferredSamples) {
        selected = topTiered.slice(0, maxResults);
      }
    }

    // IQR 極端值排除（樣本數 >= 8 時啟用）
    let excludedOutlierCount = 0;
    if (excludeOutliers && selected.length >= 8) {
      const sortedAll = selected.map((c) => c.item.u).sort((a, b) => a - b);
      const q1 = percentile(sortedAll, 0.25);
      const q3 = percentile(sortedAll, 0.75);
      const iqr = q3 - q1;
      const lo = q1 - 1.5 * iqr;
      const hi = q3 + 1.5 * iqr;
      const filtered = selected.filter((c) => c.item.u >= lo && c.item.u <= hi);
      if (filtered.length >= 3) {
        excludedOutlierCount = selected.length - filtered.length;
        selected = filtered;
      }
    }

    const units = selected.map((c) => c.item.u).sort((a, b) => a - b);
    const p25 = percentile(units, 0.25);
    const median = percentile(units, 0.5);
    const p75 = percentile(units, 0.75);
    const avg = units.length > 0 ? units.reduce((s, v) => s + v, 0) / units.length : null;

    const tradeDateDistribution = {};
    let parkingSplitCount = 0;
    for (const c of selected) {
      const ym = String(c.item.d || '').slice(0, 7);
      if (ym) {
        tradeDateDistribution[ym] = (tradeDateDistribution[ym] || 0) + 1;
      }
      if (c.item.pkp > 0 && c.item.pks > 0) {
        parkingSplitCount += 1;
      }
    }

    const quickUnit = p25 !== null ? round1(p25) : null;
    const medUnit = median !== null ? round1(median) : null;
    const listUnit = p75 !== null ? round1(p75 * 1.05) : null;

    const pricing = units.length > 0
      ? {
          unitPriceWan: {
            quickSalePrice: quickUnit,
            fairMarketRange: { min: round1(p25), max: round1(p75) },
            suggestedListPrice: listUnit,
            median: medUnit,
          },
          ...(targetSize && targetSize > 0
            ? {
                estimatedTotalWan: {
                  quickSalePrice: Math.round(quickUnit * targetSize),
                  fairMarketRange: {
                    min: Math.round(round1(p25) * targetSize),
                    max: Math.round(round1(p75) * targetSize),
                  },
                  suggestedListPrice: Math.round(listUnit * targetSize),
                  median: Math.round(medUnit * targetSize),
                },
              }
            : {}),
        }
      : null;

    const confidenceScore = computeConfidenceScore(
      selected,
      excludedSpecialCount,
      selected.length + excludedSpecialCount
    );
    const confidenceLevel = confidenceScore >= 75 ? 'high' : confidenceScore >= 45 ? 'medium' : 'low';

    return {
      target: {
        ...target,
        geo: targetGeo,
      },
      sampleCount: selected.length,
      excludedSpecialCount,
      excludedOutlierCount,
      parkingSplitCount,
      medianUnitPrice: medUnit,
      avgUnitPrice: round1(avg),
      p25UnitPrice: round1(p25),
      p75UnitPrice: round1(p75),
      tradeDateDistribution,
      pricing,
      confidenceScore,
      confidenceLevel,
      comparables: selected,
    };
  }

  return {
    TIER_META,
    findComparables,
  };
});

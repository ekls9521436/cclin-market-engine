/**
 * cclin-market-engine — 前端獨立配對與市場接受度算分模組
 *
 * 純 JavaScript 實作，無任何外部套件或 API 依賴。
 * 同時支援瀏覽器全域變數（window.CCLinMarketEngine）與 Node.js CommonJS。
 *
 * 提供函式：
 *   - calcInternalMatchScore(property, demand) -> 0..100 整數
 *   - calcMarketFitScore(target, marketSummary) -> 0..100 整數
 *   - rankDemandsForProperty(property, demands) -> 依分數由高到低排序
 *   - rankPropertiesForDemand(demand, properties) -> 依分數由高到低排序
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CCLinMarketEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const WEIGHTS = {
    location: 25, // 距離（行政區 / 路段關鍵字）
    budget: 25,   // 預算 / 總價
    rooms: 20,    // 格局（房數）
    size: 15,     // 坪數
    age: 15,      // 屋齡
  };

  function clampScore(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  function toNum(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    const match = String(val).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    return match ? Number(match[0]) : null;
  }

  function normalizeText(str) {
    return String(str || '').trim().toLowerCase();
  }

  function toArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
    return String(val)
      .split(/[,，、/\s]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  /**
   * 維度 1：距離（行政區 / 路段關鍵字）
   */
  function scoreLocation(property, demand) {
    const pDistrict = normalizeText(property.district);
    const pText = normalizeText([property.district, property.road, property.address, property.community].join(' '));

    const dDistricts = toArray(demand.districts || demand.district).map(normalizeText);
    const dKeywords = toArray(demand.roadKeywords || demand.keywords || demand.road).map(normalizeText);

    if (dDistricts.length === 0 && dKeywords.length === 0) return null;

    let districtHit = false;
    if (dDistricts.length > 0 && pDistrict) {
      districtHit = dDistricts.some((d) => pDistrict === d || pDistrict.includes(d) || d.includes(pDistrict));
    }

    let keywordHitCount = 0;
    if (dKeywords.length > 0 && pText) {
      keywordHitCount = dKeywords.filter((kw) => pText.includes(kw)).length;
    }

    if (dDistricts.length > 0 && dKeywords.length > 0) {
      if (districtHit && keywordHitCount > 0) return 100;
      if (districtHit) return 75;
      if (keywordHitCount > 0) return 55;
      return 10;
    }

    if (dDistricts.length > 0) {
      return districtHit ? 100 : 15;
    }

    // 僅有路段關鍵字
    if (keywordHitCount > 0) {
      return Math.min(100, 75 + (keywordHitCount / dKeywords.length) * 25);
    }
    return 15;
  }

  /**
   * 維度 2：預算（萬元）
   */
  function scoreBudget(property, demand) {
    const price = toNum(property.price ?? property.totalPrice ?? property.totalPriceWan);
    if (price === null || price <= 0) return null;

    const min = toNum(demand.budgetMin ?? demand.priceMin);
    const max = toNum(demand.budgetMax ?? demand.priceMax ?? demand.budget);

    if (min === null && max === null) return null;

    // 只有上限預算
    if (min === null && max !== null) {
      if (price <= max) return 100;
      const overRatio = (price - max) / max;
      if (overRatio <= 0.1) return 80;
      if (overRatio <= 0.2) return 55;
      if (overRatio <= 0.35) return 30;
      return 10;
    }

    // 只有下限預算
    if (min !== null && max === null) {
      if (price >= min) return 100;
      const underRatio = (min - price) / min;
      return clampScore(100 - underRatio * 200);
    }

    // 同時有上下限
    if (price >= min && price <= max) return 100;
    if (price < min) {
      const underRatio = (min - price) / min;
      return clampScore(95 - underRatio * 150);
    }
    const overRatio = (price - max) / max;
    if (overRatio <= 0.1) return 80;
    if (overRatio <= 0.2) return 55;
    if (overRatio <= 0.35) return 30;
    return 10;
  }

  /**
   * 維度 3：格局（房數）
   */
  function scoreRooms(property, demand) {
    const rooms = toNum(property.rooms ?? property.roomCount ?? property.layout);
    if (rooms === null) return null;

    const min = toNum(demand.roomsMin ?? demand.minRooms);
    const max = toNum(demand.roomsMax ?? demand.maxRooms);
    const target = toNum(demand.rooms ?? demand.layout);

    if (min === null && max === null && target === null) return null;

    if (min !== null || max !== null) {
      const lo = min !== null ? min : 0;
      const hi = max !== null ? max : Infinity;
      if (rooms >= lo && rooms <= hi) return 100;
      const diff = rooms < lo ? lo - rooms : rooms - hi;
      if (diff <= 1) return 60;
      return 20;
    }

    const diff = Math.abs(rooms - target);
    if (diff === 0) return 100;
    if (diff === 1) return 65;
    return 20;
  }

  /**
   * 維度 4：坪數（坪）
   */
  function scoreSize(property, demand) {
    const size = toNum(property.size ?? property.area ?? property.ping ?? property.areaPing);
    if (size === null || size <= 0) return null;

    const min = toNum(demand.sizeMin ?? demand.areaMin ?? demand.pingMin);
    const max = toNum(demand.sizeMax ?? demand.areaMax ?? demand.pingMax);
    const target = toNum(demand.size ?? demand.area ?? demand.ping);

    if (min === null && max === null && target === null) return null;

    if (min !== null || max !== null) {
      const lo = min !== null ? min : 0;
      const hi = max !== null ? max : Infinity;
      if (size >= lo && size <= hi) return 100;
      const diff = size < lo ? lo - size : size - hi;
      const base = Math.max(lo || hi || size, 15);
      const ratio = diff / base;
      if (ratio <= 0.15) return 75;
      if (ratio <= 0.3) return 50;
      return 20;
    }

    const ratio = Math.abs(size - target) / Math.max(target, 1);
    if (ratio <= 0.1) return 100;
    if (ratio <= 0.2) return 80;
    if (ratio <= 0.35) return 55;
    return 20;
  }

  /**
   * 維度 5：屋齡（年）
   */
  function scoreAge(property, demand) {
    const age = toNum(property.age ?? property.buildingAge);
    if (age === null || age < 0) return null;

    const maxAge = toNum(demand.maxAge ?? demand.ageMax);
    if (maxAge === null) return null;

    if (age <= maxAge) return 100;
    const over = age - maxAge;
    if (over <= 5) return 75;
    if (over <= 10) return 50;
    if (over <= 20) return 30;
    return 10;
  }

  /**
   * 核心函式 1：計算單組「物件 × 客需」的內部配對分數（0–100 整數）
   */
  function calcInternalMatchScore(property, demand) {
    if (!property || !demand) return 0;

    const dimensions = [
      { key: 'location', score: scoreLocation(property, demand), weight: WEIGHTS.location },
      { key: 'budget', score: scoreBudget(property, demand), weight: WEIGHTS.budget },
      { key: 'rooms', score: scoreRooms(property, demand), weight: WEIGHTS.rooms },
      { key: 'size', score: scoreSize(property, demand), weight: WEIGHTS.size },
      { key: 'age', score: scoreAge(property, demand), weight: WEIGHTS.age },
    ];

    const active = dimensions.filter((d) => d.score !== null);
    if (active.length === 0) return 50;

    const totalWeight = active.reduce((sum, d) => sum + d.weight, 0);
    const weightedSum = active.reduce((sum, d) => sum + d.score * d.weight, 0);

    return clampScore(weightedSum / totalWeight);
  }

  /**
   * 將單一指標占比轉為相對於該行政區最高占比的 0–100 熱度分數
   */
  function ratioToFitScore(ratio, list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    const maxRatio = Math.max(...list.map((item) => Number(item.ratio) || 0));
    if (maxRatio <= 0) return null;
    const normalized = (Number(ratio) || 0) / maxRatio;
    // 以開根號柔化曲線，讓次熱門區間不會分數過低
    return clampScore(Math.pow(normalized, 0.7) * 100);
  }

  function resolveDistrictSummary(target, marketSummary) {
    if (!marketSummary) return null;
    if (marketSummary.popularTypes || marketSummary.popularSizeRanges || marketSummary.popularPriceRanges) {
      return marketSummary;
    }

    const districtsMap = marketSummary.districts || {};
    const targetDistrict = (
      target.district ||
      (Array.isArray(target.districts) ? target.districts[0] : '') ||
      ''
    ).trim();

    if (targetDistrict && districtsMap[targetDistrict]) {
      return districtsMap[targetDistrict];
    }

    // 模糊比對（例如「台北市中山區」對應 key「中山區」）
    if (targetDistrict) {
      const matchedKey = Object.keys(districtsMap).find(
        (key) => targetDistrict.includes(key) || key.includes(targetDistrict)
      );
      if (matchedKey) return districtsMap[matchedKey];
    }

    return null;
  }

  function normalizeTypeKeyword(rawType) {
    const s = String(rawType || '').trim();
    if (!s) return '';
    if (s.includes('套房')) return '套房';
    if (s.includes('住宅大樓') || s.includes('電梯大樓') || s.includes('大樓')) return '電梯大樓';
    if (s.includes('華廈')) return '華廈';
    if (s.includes('公寓')) return '公寓';
    if (s.includes('透天')) return '透天厝';
    return s;
  }

  function findRangeRatio(value, ranges) {
    if (value === null || !Array.isArray(ranges) || ranges.length === 0) return null;
    for (const item of ranges) {
      const min = item.min !== undefined && item.min !== null ? Number(item.min) : -Infinity;
      const max = item.max !== undefined && item.max !== null ? Number(item.max) : Infinity;
      if (value >= min && value < max) {
        return Number(item.ratio) || 0;
      }
    }
    return null;
  }

  /**
   * 取得目標（物件或客需）的代表坪數 / 總價，用於對照市場區間
   */
  function getRepresentativeValue(target, singleKeys, minKeys, maxKeys) {
    for (const key of singleKeys) {
      const v = toNum(target[key]);
      if (v !== null) return v;
    }
    let min = null;
    let max = null;
    for (const key of minKeys) {
      const v = toNum(target[key]);
      if (v !== null) {
        min = v;
        break;
      }
    }
    for (const key of maxKeys) {
      const v = toNum(target[key]);
      if (v !== null) {
        max = v;
        break;
      }
    }
    if (min !== null && max !== null) return (min + max) / 2;
    return max !== null ? max : min;
  }

  /**
   * 核心函式 2：計算物件的「外部可賣程度 %」或客需的「外部市場接受度 %」（0–100 整數）
   */
  function calcMarketFitScore(target, marketSummary) {
    if (!target || !marketSummary) return 0;

    const districtData = resolveDistrictSummary(target, marketSummary);
    if (!districtData) return 0;

    const parts = [];

    // 1. 建物類型熱度（權重 35）
    const rawType = target.buildingType || target.type || (Array.isArray(target.types) ? target.types[0] : '');
    if (rawType && Array.isArray(districtData.popularTypes)) {
      const normalizedType = normalizeTypeKeyword(rawType);
      const match = districtData.popularTypes.find(
        (t) => t.name === normalizedType || t.name.includes(normalizedType) || normalizedType.includes(t.name)
      );
      const ratio = match ? match.ratio : 0;
      const fit = ratioToFitScore(ratio, districtData.popularTypes);
      if (fit !== null) parts.push({ score: fit, weight: 35 });
    }

    // 2. 坪數帶熱度（權重 30）
    const sizeVal = getRepresentativeValue(
      target,
      ['size', 'area', 'ping', 'areaPing'],
      ['sizeMin', 'areaMin', 'pingMin'],
      ['sizeMax', 'areaMax', 'pingMax']
    );
    if (sizeVal !== null && Array.isArray(districtData.popularSizeRanges)) {
      const ratio = findRangeRatio(sizeVal, districtData.popularSizeRanges);
      if (ratio !== null) {
        const fit = ratioToFitScore(ratio, districtData.popularSizeRanges);
        if (fit !== null) parts.push({ score: fit, weight: 30 });
      }
    }

    // 3. 總價帶熱度（權重 35）
    const priceVal = getRepresentativeValue(
      target,
      ['price', 'totalPrice', 'totalPriceWan', 'budget'],
      ['budgetMin', 'priceMin'],
      ['budgetMax', 'priceMax']
    );
    if (priceVal !== null && Array.isArray(districtData.popularPriceRanges)) {
      const ratio = findRangeRatio(priceVal, districtData.popularPriceRanges);
      if (ratio !== null) {
        const fit = ratioToFitScore(ratio, districtData.popularPriceRanges);
        if (fit !== null) parts.push({ score: fit, weight: 35 });
      }
    }

    if (parts.length === 0) return 50;

    const totalWeight = parts.reduce((sum, p) => sum + p.weight, 0);
    const weightedSum = parts.reduce((sum, p) => sum + p.score * p.weight, 0);

    return clampScore(weightedSum / totalWeight);
  }

  /**
   * 雙向排序 1：指定物件 → 將所有客需依配對分數由高到低排序
   */
  function rankDemandsForProperty(property, demands) {
    if (!property || !Array.isArray(demands)) return [];
    return demands
      .map((demand) => ({
        demand,
        score: calcInternalMatchScore(property, demand),
      }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * 雙向排序 2：指定客需 → 將所有物件依配對分數由高到低排序
   */
  function rankPropertiesForDemand(demand, properties) {
    if (!demand || !Array.isArray(properties)) return [];
    return properties
      .map((property) => ({
        property,
        score: calcInternalMatchScore(property, demand),
      }))
      .sort((a, b) => b.score - a.score);
  }

  return {
    calcInternalMatchScore,
    calcMarketFitScore,
    rankDemandsForProperty,
    rankPropertiesForDemand,
  };
});

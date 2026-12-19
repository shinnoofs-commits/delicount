import { getDay } from 'date-fns';
import holiday_jp from '@holiday-jp/holiday_jp';
import {
  type Product,
  type Store,
  type Transaction,
  type WasteEntry,
  type WeatherType,
  type DailyAbcDayEntry,
  type DailyAbcProductSummary,
  defaultCategories,
} from '@/lib/types';

export function normalizeProductName(name?: string): string {
  if (!name) return '';
  return String(name)
    .replace(/[\s\u3000]+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .trim()
    .toLowerCase();
}

export function normalizeProductCode(code?: string): string {
  if (!code) return '';
  return String(code).replace(/^0+/, '').trim();
}

/**
 * スマレジのバンドル販売時に自動生成されるダミー明細行かどうかを判定する。
 * 実商品行側にバンドル按分後の netAmount / discountRate が既に反映されているため、
 * ダミー行を集計から除外することで二重計上を防止する。
 */
export function isBundleDummyItem(name?: string): boolean {
  if (!name) return false;
  const normalized = String(name).replace(/[\s\u3000]+/g, '');
  return (
    normalized.includes('お買い得3p') ||
    normalized.includes('お買い得2p') ||
    normalized.includes('バンドル値引')
  );
}

/**
 * 集計ロジック改訂バージョン基準日時。
 * これより古い updatedAt を持つ monthly_abc_boxes は自動的に最新ロジックで再構築する。
 */
export const ABC_BOX_MIN_UPDATED_AT = '2026-12-19T11:00:00.000Z';

export interface ProductLookupIndexes {
  productMapByStore: Map<string, Map<string, Product>>;
  productCodeMapByStore: Map<string, Map<string, Product>>;
  productNameMapByStore: Map<string, Map<string, Product>>;
  masterCodeMap: Map<string, Product>;
  masterNameMap: Map<string, Product>;
  masterIdMap: Map<string, Product>;
  validMasterCategories: Set<string>;
}

export function buildProductLookupIndexes(products: Product[], stores?: Store[]): ProductLookupIndexes {
  const productMapByStore = new Map<string, Map<string, Product>>();
  const productCodeMapByStore = new Map<string, Map<string, Product>>();
  const productNameMapByStore = new Map<string, Map<string, Product>>();
  const masterCodeMap = new Map<string, Product>();
  const masterNameMap = new Map<string, Product>();
  const masterIdMap = new Map<string, Product>();

  products.forEach((p) => {
    const normName = normalizeProductName(p.name);
    const normCode = normalizeProductCode(p.productCode);

    if (p.storeId === 'master' || (p as any).isMaster) {
      masterIdMap.set(p.id, p);
      if (normCode) masterCodeMap.set(normCode, p);
      if (normName && !masterNameMap.has(normName)) masterNameMap.set(normName, p);
    }

    if (!productMapByStore.has(p.storeId)) productMapByStore.set(p.storeId, new Map());
    if (!productCodeMapByStore.has(p.storeId)) productCodeMapByStore.set(p.storeId, new Map());
    if (!productNameMapByStore.has(p.storeId)) productNameMapByStore.set(p.storeId, new Map());

    productMapByStore.get(p.storeId)!.set(p.id, p);
    if (normCode) {
      productCodeMapByStore.get(p.storeId)!.set(normCode, p);
    }
    if (normName && !productNameMapByStore.get(p.storeId)!.has(normName)) {
      productNameMapByStore.get(p.storeId)!.set(normName, p);
    }
  });

  const masterStore = stores?.find((s) => s.id === 'master' || s.isMaster);
  const validMasterCategories = new Set(
    (masterStore?.categories || defaultCategories)
      .filter((c) => c && c.trim() && c !== '未分類')
      .map((c) => c.trim())
  );

  return {
    productMapByStore,
    productCodeMapByStore,
    productNameMapByStore,
    masterCodeMap,
    masterNameMap,
    masterIdMap,
    validMasterCategories,
  };
}

export function resolveMasterCategory(
  indexes: ProductLookupIndexes,
  code?: string,
  name?: string,
  id?: string,
  fallbackCat?: string
): string {
  const normCode = normalizeProductCode(code);
  const normName = normalizeProductName(name);

  let candidate: string | null = null;
  if (normCode && indexes.masterCodeMap.has(normCode)) {
    const cat = indexes.masterCodeMap.get(normCode)?.category;
    if (cat && cat.trim()) candidate = cat.trim();
  } else if (normName && indexes.masterNameMap.has(normName)) {
    const cat = indexes.masterNameMap.get(normName)?.category;
    if (cat && cat.trim()) candidate = cat.trim();
  } else if (id && indexes.masterIdMap.has(id)) {
    const cat = indexes.masterIdMap.get(id)?.category;
    if (cat && cat.trim()) candidate = cat.trim();
  } else if (fallbackCat && fallbackCat.trim()) {
    candidate = fallbackCat.trim();
  }

  if (candidate && indexes.validMasterCategories.has(candidate)) {
    return candidate;
  }
  return '未分類';
}

export function resolveProductId(
  indexes: ProductLookupIndexes,
  storeId: string,
  id: string,
  code?: string,
  name?: string
): string {
  const normalizedId = normalizeProductCode(id);
  const normalizedCode = normalizeProductCode(code);
  const normalizedName = normalizeProductName(name);

  if (normalizedName) {
    const prodByName = indexes.productNameMapByStore.get(storeId)?.get(normalizedName);
    if (prodByName) return prodByName.id;
    const masterByName = indexes.masterNameMap.get(normalizedName);
    if (masterByName) return masterByName.id;
  }

  let targetCode = normalizedCode;
  if (!targetCode) {
    const prod = indexes.productMapByStore.get(storeId)?.get(id);
    if (prod?.productCode) {
      targetCode = normalizeProductCode(prod.productCode);
    } else if (normalizedId && /^\d+$/.test(normalizedId)) {
      targetCode = normalizedId;
    }
  }

  if (targetCode) {
    const representativeProd = indexes.productCodeMapByStore.get(storeId)?.get(targetCode);
    if (representativeProd) return representativeProd.id;
    const masterProd = indexes.masterCodeMap.get(targetCode);
    if (masterProd) return masterProd.id;
  }

  const found = indexes.productMapByStore.get(storeId)?.get(id);
  if (found) return found.id;

  return id;
}

/**
 * 1店舗・1日分の取引データと廃棄データから、廃棄クロス分析用の日次サマリー（DailyAbcDayEntry）を構築する。
 * 既存の /abc-analysis ページの計算ロジックと完全一致する集計を行う。
 */
export function buildDailyAbcEntry(params: {
  storeId: string;
  dateKey: string; // YYYY-MM-DD
  transactions: Transaction[];
  wasteEntries: WasteEntry[];
  indexes: ProductLookupIndexes;
}): DailyAbcDayEntry {
  const { storeId, dateKey, transactions, wasteEntries, indexes } = params;

  let weather: WeatherType = 'sunny';
  const stockCheckMap = new Map<string, Map<number, { quantity: number; value: number }>>();
  const salesMap = new Map<
    string,
    {
      regSales: number;
      d20Sales: number;
      d30Sales: number;
      d40Sales: number;
      totalSalesValue: number;
      grossSalesValue: number;
      regSalesValue: number;
    }
  >();
  const synthesizedProducts = new Map<string, { name: string; category: string; price: number; code?: string }>();
  const dailyProductData = new Map<
    string,
    {
      s20: number | null;
      s20Value: number;
      s30: number | null;
      s30Value: number;
      s40: number | null;
      s40Value: number;
      waste: number;
      wasteValue: number;
    }
  >();

  // 1. STOCK_CHECK transactions
  transactions.forEach((tx) => {
    if (tx.entryType !== 'STOCK_CHECK') return;
    const discValue = tx.discount?.value || 0;
    if (discValue === 0) return;

    (tx.items || []).forEach((item) => {
      const currentProductId = resolveProductId(indexes, storeId, item.productId, item.productCode, item.name);
      const baseProductId = currentProductId.split('__')[0];
      const product = indexes.productMapByStore.get(storeId)?.get(baseProductId);
      const price = item.unitPrice ?? (product?.price || 0);
      const cat = resolveMasterCategory(
        indexes,
        item.productCode || product?.productCode,
        item.name || product?.name,
        product?.id || item.productId,
        product?.category
      );

      synthesizedProducts.set(currentProductId, {
        name: product?.name || item.name,
        category: cat,
        price,
        code: item.productCode || product?.productCode,
      });

      if (!stockCheckMap.has(currentProductId)) stockCheckMap.set(currentProductId, new Map());
      const existing = stockCheckMap.get(currentProductId)!.get(discValue) || { quantity: 0, value: 0 };
      stockCheckMap.get(currentProductId)!.set(discValue, {
        quantity: existing.quantity + item.quantity,
        value: existing.value + item.quantity * price,
      });
    });
  });

  // 2. SALE transactions
  transactions.forEach((tx) => {
    if (tx.entryType !== 'SALE') return;

    const txItems = tx.items || [];
    // 旧フォーマットデータ（discountAmount未保存）における内税バンドル取引の内税混入を自動補正するための事前集計
    let legacyBundleTaxIncluded = 0;
    let legacyBundleNetSum = 0;
    const bundleParentItems = txItems.filter((it) => {
      const n = String(it.name || '').replace(/[\s\u3000]+/g, '');
      return n.includes('お買い得3p') || n.includes('お買い得2p');
    });
    if (bundleParentItems.length > 0) {
      // 親セット行（例: unitPrice 1080, netAmount 1000）の差額が、まさにそのバンドル分の内税額（80円）
      legacyBundleTaxIncluded = bundleParentItems.reduce(
        (sum, it) => sum + Math.max(0, (it.unitPrice || 0) * (it.quantity || 0) - (it.netAmount ?? 0)),
        0
      );
      legacyBundleNetSum = txItems
        .filter((it) => !isBundleDummyItem(it.name) && it.discountAmount === undefined)
        .reduce((sum, it) => sum + (it.netAmount ?? 0), 0);
    }

    txItems.forEach((item) => {
      // バンドル用ダミー行（お買い得3p/2p・バンドル値引）は二重計上防止のため除外
      if (isBundleDummyItem(item.name)) return;

      const currentProductId = resolveProductId(indexes, storeId, item.productId, item.productCode, item.name);
      if (!salesMap.has(currentProductId)) {
        salesMap.set(currentProductId, {
          regSales: 0,
          d20Sales: 0,
          d30Sales: 0,
          d40Sales: 0,
          totalSalesValue: 0,
          grossSalesValue: 0,
          regSalesValue: 0,
        });
      }
      const s = salesMap.get(currentProductId)!;
      const qty = item.quantity;
      const discRate = item.discountRate || 0;
      const baseProductId = currentProductId.split('__')[0];
      const product = indexes.productMapByStore.get(storeId)?.get(baseProductId);

      // 部門打ち（unitPrice === 0 かつ netAmount あり）も含め、スマレジ実売上（netAmount）を最優先
      const hasRawUnitPrice = item.unitPrice !== undefined && item.unitPrice !== null;
      const fallbackPrice = hasRawUnitPrice ? item.unitPrice : (product?.price || 0);
      const itemNetValue =
        item.netAmount !== undefined && item.netAmount !== null
          ? item.netAmount
          : fallbackPrice * qty * (1 - discRate);

      // 定価ベース金額の算出：
      // 1) スマレジ公式値引額（discountAmount）がある新データは net + discountAmount（内税・外税・部門打ちすべて1円単位で一致）
      // 2) 旧データは実単価ベースから内税バンドルの消費税按分を差し引いて補正
      let itemGrossValue = 0;
      if (item.discountAmount !== undefined && item.discountAmount !== null) {
        itemGrossValue = itemNetValue + item.discountAmount;
      } else {
        itemGrossValue =
          hasRawUnitPrice && item.unitPrice > 0
            ? item.unitPrice * qty
            : hasRawUnitPrice && item.unitPrice === 0
              ? itemNetValue
              : (product?.price || 0) * qty;
        if (legacyBundleTaxIncluded > 0 && legacyBundleNetSum > 0 && itemNetValue > 0) {
          itemGrossValue -= legacyBundleTaxIncluded * (itemNetValue / legacyBundleNetSum);
        }
      }

      const effectiveUnitPrice =
        hasRawUnitPrice && item.unitPrice > 0
          ? item.unitPrice
          : qty !== 0 && itemNetValue !== 0
            ? Math.round(Math.abs(itemNetValue / qty))
            : product?.price || 0;

      const cat = resolveMasterCategory(
        indexes,
        item.productCode || product?.productCode,
        item.name || product?.name,
        product?.id || item.productId,
        product?.category
      );

      synthesizedProducts.set(currentProductId, {
        name: product?.name || item.name,
        category: cat,
        price: effectiveUnitPrice,
        code: item.productCode || product?.productCode,
      });

      s.totalSalesValue += itemNetValue;
      s.grossSalesValue += itemGrossValue;

      const actualDiscRate =
        itemGrossValue > 0 && itemNetValue < itemGrossValue
          ? (itemGrossValue - itemNetValue) / itemGrossValue
          : 0;

      if (actualDiscRate <= 0.001) {
        s.regSales += qty;
        s.regSalesValue += itemNetValue;
      } else if (actualDiscRate <= 0.25) {
        s.d20Sales += qty;
      } else if (actualDiscRate <= 0.35) {
        s.d30Sales += qty;
      } else {
        s.d40Sales += qty;
      }
    });
  });

  // 3. Waste entries
  wasteEntries.forEach((entry) => {
    if (entry.weather) {
      weather = entry.weather;
    }

    (entry.items || []).forEach((item) => {
      const currentProductId = resolveProductId(indexes, storeId, item.productId, item.productCode, item.name);
      let current = dailyProductData.get(currentProductId);
      if (!current) {
        current = { s20: null, s20Value: 0, s30: null, s30Value: 0, s40: null, s40Value: 0, waste: 0, wasteValue: 0 };
        dailyProductData.set(currentProductId, current);
      }
      current.waste += item.quantity;
      const baseProductId = currentProductId.split('__')[0];
      const product = indexes.productMapByStore.get(storeId)?.get(baseProductId);
      const price = item.unitPrice ?? (product?.price || 0);

      const cat = resolveMasterCategory(
        indexes,
        item.productCode || product?.productCode,
        item.name || product?.name,
        product?.id || item.productId,
        product?.category
      );

      synthesizedProducts.set(currentProductId, {
        name: product?.name || item.name,
        category: cat,
        price,
        code: item.productCode || product?.productCode,
      });

      current.wasteValue += item.quantity * price;
    });
  });

  stockCheckMap.forEach((milestones, productId) => {
    let item = dailyProductData.get(productId);
    if (!item) {
      item = { s20: null, s20Value: 0, s30: null, s30Value: 0, s40: null, s40Value: 0, waste: 0, wasteValue: 0 };
      dailyProductData.set(productId, item);
    }
    const m20 = milestones.get(20);
    if (m20) {
      item.s20 = m20.quantity;
      item.s20Value = m20.value;
    }
    const m30 = milestones.get(30);
    if (m30) {
      item.s30 = m30.quantity;
      item.s30Value = m30.value;
    }
    const m40 = milestones.get(40);
    if (m40) {
      item.s40 = m40.quantity;
      item.s40Value = m40.value;
    }
  });

  salesMap.forEach((_, productId) => {
    if (!dailyProductData.has(productId)) {
      dailyProductData.set(productId, {
        s20: null,
        s20Value: 0,
        s30: null,
        s30Value: 0,
        s40: null,
        s40Value: 0,
        waste: 0,
        wasteValue: 0,
      });
    }
  });

  // Merge by normalized product name within the day
  const mergedItems = new Map<string, DailyAbcProductSummary>();

  dailyProductData.forEach((dailyData, productId) => {
    const baseProductId = productId.split('__')[0];
    const product = indexes.productMapByStore.get(storeId)?.get(baseProductId);
    const synth = synthesizedProducts.get(productId);
    if (!product && !synth) return;

    const productName = (product?.name || synth?.name || '不明な商品').trim();
    const normName = normalizeProductName(productName);
    const productCategory = resolveMasterCategory(
      indexes,
      product?.productCode || synth?.code,
      productName,
      product?.id || baseProductId,
      synth?.category || product?.category
    );
    const price = synth?.price && synth.price > 0 ? synth.price : (product?.price || 0);
    const costPrice = product?.costPrice || 0;

    const { s20, s20Value, s30, s30Value, s40, s40Value, waste } = dailyData;
    const directSales = salesMap.get(productId);

    let regSales = 0;
    let d20Sales = 0;
    let d30Sales = 0;
    let d40Sales = 0;

    if (directSales) {
      regSales = directSales.regSales;
      d20Sales = directSales.d20Sales;
      d30Sales = directSales.d30Sales;
      d40Sales = directSales.d40Sales;
    } else {
      regSales = 0;
      d20Sales = s20 !== null ? Math.max(0, s20 - (s30 ?? s40 ?? waste)) : 0;
      d30Sales = s30 !== null ? Math.max(0, s30 - (s40 ?? waste)) : 0;
      d40Sales = s40 !== null ? Math.max(0, s40 - waste) : 0;
    }

    const totalSalesQty = regSales + d20Sales + d30Sales + d40Sales;
    const production = totalSalesQty + waste;
    const prodCostVal = production * costPrice;

    let prodVal = 0;
    let actualVal = 0;
    let regVal = 0;

    if (directSales) {
      actualVal = directSales.totalSalesValue;
      prodVal = directSales.grossSalesValue + waste * price;
      regVal = directSales.regSalesValue;
    } else {
      prodVal = production * price;
      regVal = regSales * price;
      const getAvgPrice = (qty: number, val: number) => (qty > 0 ? val / qty : price);
      const d20Val = d20Sales * getAvgPrice(s20 ?? 0, s20Value) * 0.8;
      const d30Val = d30Sales * getAvgPrice(s30 ?? 0, s30Value) * 0.7;
      const d40Val = d40Sales * getAvgPrice(s40 ?? 0, s40Value) * 0.6;
      actualVal = regVal + d20Val + d30Val + d40Val;
    }

    const existing = mergedItems.get(normName);
    if (!existing) {
      const summary: DailyAbcProductSummary = {
        id: product?.id || productId,
        name: productName,
        cat: productCategory,
        price,
        cost: costPrice,
        prod: production,
        reg: regSales,
        d20: d20Sales,
        d30: d30Sales,
        d40: d40Sales,
        waste,
        prodVal: Math.round(prodVal),
        prodCostVal: Math.round(prodCostVal),
        actualVal: Math.round(actualVal),
        regVal: Math.round(regVal),
      };
      const code = product?.productCode || synth?.code;
      if (code) summary.code = code;
      mergedItems.set(normName, summary);
    } else {
      if (existing.price === 0 && price > 0) existing.price = price;
      if (existing.cost === 0 && costPrice > 0) existing.cost = costPrice;
      if (existing.cat === '未分類' && productCategory !== '未分類') existing.cat = productCategory;
      existing.prod += production;
      existing.reg += regSales;
      existing.d20 += d20Sales;
      existing.d30 += d30Sales;
      existing.d40 += d40Sales;
      existing.waste += waste;
      existing.prodVal += Math.round(prodVal);
      existing.prodCostVal += Math.round(prodCostVal);
      existing.actualVal += Math.round(actualVal);
      existing.regVal += Math.round(regVal);
    }
  });

  const entryDate = new Date(`${dateKey}T00:00:00`);
  const isHoliday = holiday_jp.isHoliday(entryDate);
  const dow = isHoliday ? 7 : getDay(entryDate);

  return {
    dow,
    weather,
    items: Array.from(mergedItems.values()),
  };
}

export interface AggregatedAbcResult {
  products: any[];
  dayStats: Record<
    number,
    { waste: number; production: number; regSales: number; discSales: number; prodValue: number; actualValue: number; regValue: number }
  >;
  weatherStats: Record<
    string,
    { waste: number; production: number; regSales: number; discSales: number; prodValue: number; actualValue: number; regValue: number }
  >;
  matrixStats: Record<string, { waste: number; production: number; regSales: number; discSales: number }>;
  categoryStats: Record<
    string,
    { waste: number; production: number; regSales: number; discSales: number; prodValue: number; actualValue: number; regValue: number }
  >;
  totalWaste: number;
  totalProduction: number;
  totalRegSales: number;
  totalD20Sales: number;
  totalD30Sales: number;
  totalD40Sales: number;
  totalDiscSales: number;
  totalProdCostRate: number;
  totalActualCostRate: number;
}

/**
 * 複数の MonthlyAbcBox から指定期間（validDatesSet）の集計結果を高速に構築する。
 * ブラウザ側では単純加算のみで完了するため、6か月〜1年分でも数ミリ秒で動作する。
 */
export function aggregateMonthlyAbcBoxes(params: {
  boxes: import('@/lib/types').MonthlyAbcBox[];
  validDates: string[];
  selectedCategory: string;
  indexes: ProductLookupIndexes;
  weatherKeys: string[];
}): AggregatedAbcResult {
  const { boxes, validDates, selectedCategory, indexes, weatherKeys } = params;

  const validDateSet = new Set(validDates);
  const productStatsAll = new Map<string, any>();
  const dayStats: AggregatedAbcResult['dayStats'] = {};
  const weatherStats: AggregatedAbcResult['weatherStats'] = {};
  const matrixStats: AggregatedAbcResult['matrixStats'] = {};
  const categoryStats: AggregatedAbcResult['categoryStats'] = {};

  for (let i = 0; i < 8; i++) {
    dayStats[i] = { waste: 0, production: 0, regSales: 0, discSales: 0, prodValue: 0, actualValue: 0, regValue: 0 };
  }
  weatherKeys.forEach((w) => {
    weatherStats[w] = { waste: 0, production: 0, regSales: 0, discSales: 0, prodValue: 0, actualValue: 0, regValue: 0 };
  });

  // 商品ごとの最新マスタカテゴリー解決結果をメモ化（数百件分だけ）
  const categoryCache = new Map<string, string>();

  for (const box of boxes) {
    if (!box?.days) continue;
    const storeId = box.storeId;

    for (const [dateKey, dayEntry] of Object.entries(box.days)) {
      if (!validDateSet.has(dateKey)) continue;
      const dow = dayEntry.dow;
      const weather = dayEntry.weather || 'sunny';
      const items = dayEntry.items;
      if (!items || items.length === 0) continue;

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const normStatsName = normalizeProductName(item.name);
        const statsKey = `${storeId}|${normStatsName}`;

        let productCategory = categoryCache.get(statsKey);
        if (productCategory === undefined) {
          productCategory = resolveMasterCategory(indexes, item.code, item.name, item.id, item.cat);
          categoryCache.set(statsKey, productCategory);
        }

        let stats = productStatsAll.get(statsKey);
        if (!stats) {
          stats = {
            id: item.id,
            code: item.code || '',
            storeId,
            name: item.name,
            category: productCategory,
            price: item.price || 0,
            costPrice: item.cost || 0,
            production: 0,
            regSales: 0,
            d20Sales: 0,
            d30Sales: 0,
            d40Sales: 0,
            waste: 0,
            prodValue: 0,
            actualValue: 0,
            regValue: 0,
            prodCostValue: 0,
            regDow: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 },
            d20Dow: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 },
            dDiscDow: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 },
            wasteDow: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 },
            prodDow: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 },
          };
          productStatsAll.set(statsKey, stats);
        } else {
          if (stats.price === 0 && item.price > 0) stats.price = item.price;
          if (stats.costPrice === 0 && item.cost > 0) stats.costPrice = item.cost;
          if (stats.category === '未分類' && productCategory !== '未分類') stats.category = productCategory;
        }

        const discSalesTotal = item.d20 + item.d30 + item.d40;

        stats.production += item.prod;
        stats.regSales += item.reg;
        stats.d20Sales += item.d20;
        stats.d30Sales += item.d30;
        stats.d40Sales += item.d40;
        stats.waste += item.waste;
        stats.prodValue += item.prodVal;
        stats.prodCostValue += item.prodCostVal;
        stats.actualValue += item.actualVal;
        stats.regValue += item.regVal;

        stats.prodDow[dow] += item.prod;
        stats.regDow[dow] += item.reg;
        stats.dDiscDow[dow] += discSalesTotal;
        stats.wasteDow[dow] += item.waste;

        if (!categoryStats[productCategory]) {
          categoryStats[productCategory] = {
            waste: 0,
            production: 0,
            regSales: 0,
            discSales: 0,
            prodValue: 0,
            actualValue: 0,
            regValue: 0,
          };
        }
        const catStat = categoryStats[productCategory];
        catStat.production += item.prod;
        catStat.waste += item.waste;
        catStat.regSales += item.reg;
        catStat.discSales += discSalesTotal;
        catStat.prodValue += item.prodVal;
        catStat.actualValue += item.actualVal;
        catStat.regValue += item.regVal;

        const isSelectedCat = selectedCategory === 'all' || productCategory === selectedCategory;
        if (isSelectedCat) {
          const ds = dayStats[dow];
          if (ds) {
            ds.production += item.prod;
            ds.waste += item.waste;
            ds.regSales += item.reg;
            ds.discSales += discSalesTotal;
            ds.prodValue += item.prodVal;
            ds.actualValue += item.actualVal;
            ds.regValue += item.regVal;
          }

          if (!weatherStats[weather]) {
            weatherStats[weather] = {
              waste: 0,
              production: 0,
              regSales: 0,
              discSales: 0,
              prodValue: 0,
              actualValue: 0,
              regValue: 0,
            };
          }
          const ws = weatherStats[weather];
          ws.production += item.prod;
          ws.waste += item.waste;
          ws.regSales += item.reg;
          ws.discSales += discSalesTotal;
          ws.prodValue += item.prodVal;
          ws.actualValue += item.actualVal;
          ws.regValue += item.regVal;

          const matrixKey = `${dow}-${weather}`;
          if (!matrixStats[matrixKey]) {
            matrixStats[matrixKey] = { waste: 0, production: 0, regSales: 0, discSales: 0 };
          }
          const ms = matrixStats[matrixKey];
          ms.production += item.prod;
          ms.waste += item.waste;
          ms.regSales += item.reg;
          ms.discSales += discSalesTotal;
        }
      }
    }
  }

  const productsForDisplay = Array.from(productStatsAll.values()).filter(
    (p) => selectedCategory === 'all' || p.category === selectedCategory
  );

  let totalProduction = 0;
  let totalWaste = 0;
  let totalRegSales = 0;
  let totalD20Sales = 0;
  let totalD30Sales = 0;
  let totalD40Sales = 0;
  let totalDiscSales = 0;
  let totalProdValue = 0;
  let totalProdCostValue = 0;
  let totalActualValue = 0;

  for (let i = 0; i < productsForDisplay.length; i++) {
    const p = productsForDisplay[i];
    totalProduction += p.production;
    totalWaste += p.waste;
    totalRegSales += p.regSales;
    totalD20Sales += p.d20Sales;
    totalD30Sales += p.d30Sales;
    totalD40Sales += p.d40Sales;
    totalDiscSales += p.d20Sales + p.d30Sales + p.d40Sales;
    totalProdValue += p.prodValue;
    totalProdCostValue += p.prodCostValue;
    totalActualValue += p.actualValue;
  }

  const totalProdCostRate = totalProdValue > 0 ? (totalProdCostValue / totalProdValue) * 100 : 0;
  const totalActualCostRate = totalActualValue > 0 ? (totalProdCostValue / totalActualValue) * 100 : 0;

  return {
    products: productsForDisplay,
    dayStats,
    weatherStats,
    matrixStats,
    categoryStats,
    totalWaste,
    totalProduction,
    totalRegSales,
    totalD20Sales,
    totalD30Sales,
    totalD40Sales,
    totalDiscSales,
    totalProdCostRate,
    totalActualCostRate,
  };
}

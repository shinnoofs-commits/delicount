import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase-admin';
import { loadStoresAndProductsAdmin } from '@/lib/abc-box-server';
import { normalizeProductCode, resolveMasterCategory } from '@/lib/abc-box';
import { checkApiRateLimit, getClientIp, verifyOptionalSyncKey } from '@/lib/security-guard';

export const maxDuration = 60;

const STORE_ALIAS_MAP: Array<{ id: string; name: string; keywords: string[] }> = [
  { id: 'MyIPMYpz2OvqHJFH4zwc', name: '本厚木店', keywords: ['本厚木', '厚木', 'hon-atsugi', 'atsugi'] },
  { id: '539lvCjZRUUrhxw1uy88', name: '港南台店', keywords: ['港南台', 'konandai'] },
  { id: 'vBENyaqdzHcG6upmNIj6', name: '西川口店', keywords: ['西川口', '川口', 'nishikawaguchi'] },
];

function resolveTargetStores(storeInput?: string): Array<{ id: string; name: string }> {
  const raw = String(storeInput || '').trim();
  if (!raw || /^(全店|全店舗|全社|all)$/i.test(raw)) {
    return STORE_ALIAS_MAP.map(({ id, name }) => ({ id, name }));
  }
  const byId = STORE_ALIAS_MAP.find((s) => s.id === raw);
  if (byId) return [{ id: byId.id, name: byId.name }];
  const lower = raw.toLowerCase();
  const matched = STORE_ALIAS_MAP.filter((s) =>
    s.keywords.some((kw) => lower.includes(kw.toLowerCase()))
  );
  if (matched.length > 0) return matched.map(({ id, name }) => ({ id, name }));
  return [];
}

function buildDateList(startDate: string, endDate: string): string[] {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [];
  }
  const dates: string[] = [];
  const cur = new Date(start.getTime());
  while (cur <= end && dates.length < 62) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

function extractJstHour(rawDate: any): number | null {
  if (!rawDate) return null;
  let d: Date | null = null;
  if (typeof rawDate?.toDate === 'function') {
    d = rawDate.toDate();
  } else if (typeof rawDate?._seconds === 'number') {
    d = new Date(rawDate._seconds * 1000);
  } else if (typeof rawDate?.seconds === 'number') {
    d = new Date(rawDate.seconds * 1000);
  } else if (typeof rawDate === 'string' || typeof rawDate === 'number') {
    d = new Date(rawDate);
  } else if (rawDate instanceof Date) {
    d = rawDate;
  }
  if (!d || Number.isNaN(d.getTime())) return null;
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return jst.getUTCHours();
}

function normalizeText(s?: string): string {
  return String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/**
 * POST /api/query-sales
 * 期間・時間帯・店舗・カテゴリー別の全商品実販売数集計API（1-Box daily_transactions 直読み）
 */
export async function POST(req: NextRequest) {
  try {
    if (!verifyOptionalSyncKey(req)) {
      return NextResponse.json({ success: false, error: 'Unauthorized sync key' }, { status: 401 });
    }
    const ip = getClientIp(req);
    const rate = checkApiRateLimit(`query-sales:${ip}`, 60, 10 * 60 * 1000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, error: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec) } }
      );
    }

    const body = await req.json().catch(() => ({}));
    const storeInput = body.store || body.storeId || '';
    const startDate = String(body.startDate || body.date || '').trim();
    const endDate = String(body.endDate || startDate).trim();
    const startHour =
      body.startHour !== undefined && body.startHour !== null && body.startHour !== ''
        ? Number(body.startHour)
        : null;
    const endHour =
      body.endHour !== undefined && body.endHour !== null && body.endHour !== ''
        ? Number(body.endHour)
        : null;
    const categoryFilter = String(body.category || '').trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return NextResponse.json(
        { success: false, error: 'startDate と endDate は YYYY-MM-DD 形式で指定してください。' },
        { status: 400 }
      );
    }

    const targetStores = resolveTargetStores(storeInput);
    if (targetStores.length === 0) {
      return NextResponse.json(
        { success: false, error: `対象店舗「${storeInput}」が見つかりません（本厚木店・港南台店・西川口店から指定してください）。` },
        { status: 400 }
      );
    }

    const dates = buildDateList(startDate, endDate);
    if (dates.length === 0) {
      return NextResponse.json(
        { success: false, error: '日付範囲が不正です（startDate <= endDate、最大62日間）。' },
        { status: 400 }
      );
    }

    const { indexes } = await loadStoresAndProductsAdmin(targetStores.map((s) => s.id));
    const normCategoryFilter = normalizeText(categoryFilter);

    const productAgg = new Map<
      string,
      {
        code: string;
        name: string;
        category: string;
        totalQuantity: number;
        regularQuantity: number;
        discountedQuantity: number;
        netSalesAmount: number;
      }
    >();
    const observedCategories = new Set<string>();
    const daysWithData = new Set<string>();
    let matchedTransactionsCount = 0;

    for (const st of targetStores) {
      const snaps = await Promise.all(
        dates.map((d) =>
          adminDb.collection('stores').doc(st.id).collection('daily_transactions').doc(d).get()
        )
      );

      snaps.forEach((snap, idx) => {
        if (!snap.exists) return;
        const dateStr = dates[idx];
        const data = snap.data() as any;
        const txs: any[] = Array.isArray(data?.transactions) ? data.transactions : [];
        if (txs.length > 0) daysWithData.add(dateStr);

        for (const tx of txs) {
          if (tx?.entryType === 'STOCK_CHECK') continue;

          // 時間帯フィルタ（例: 10:00〜16:00 => JST hour >= 10 && hour < 16）
          if (startHour !== null || endHour !== null) {
            const h = extractJstHour(tx?.date);
            if (h === null) continue;
            if (startHour !== null && h < startHour) continue;
            if (endHour !== null && h >= endHour) continue;
          }

          let txHadMatch = false;
          const items: any[] = Array.isArray(tx?.items) ? tx.items : [];
          for (const it of items) {
            const rawCode = String(it?.productCode || it?.productId || '').trim();
            const code = normalizeProductCode(rawCode) || rawCode;
            const rawName = String(it?.name || '').trim();
            if (!code || code === '50001' || code === '50002' || rawName.includes('レジ袋')) {
              continue;
            }

            const masterProd =
              indexes.masterCodeMap.get(code) ||
              indexes.productCodeMapByStore.get(st.id)?.get(code);
            const officialName = masterProd?.name || rawName || code;
            const category = resolveMasterCategory(
              indexes,
              code,
              officialName,
              it?.productId,
              it?.category || masterProd?.category
            );
            observedCategories.add(category);

            if (normCategoryFilter) {
              const normCat = normalizeText(category);
              const normName = normalizeText(officialName);
              const catMatches =
                normCat === normCategoryFilter ||
                normCat.includes(normCategoryFilter) ||
                normCategoryFilter.includes(normCat);
              // カテゴリー名一致を優先。未分類の場合のみ商品名補助一致を許可
              if (!catMatches && !(normCat === '未分類' && normName.includes(normCategoryFilter))) {
                continue;
              }
            }

            const qty = Number(it?.quantity || 0);
            if (!Number.isFinite(qty) || qty === 0) continue;

            const netAmt =
              it?.netAmount !== undefined && it?.netAmount !== null
                ? Number(it.netAmount)
                : Number(it?.netUnitPrice ?? it?.unitPrice ?? 0) * qty;

            const existing = productAgg.get(code) || {
              code,
              name: officialName,
              category,
              totalQuantity: 0,
              regularQuantity: 0,
              discountedQuantity: 0,
              netSalesAmount: 0,
            };
            existing.totalQuantity += qty;
            if (it?.wasDiscounted) {
              existing.discountedQuantity += qty;
            } else {
              existing.regularQuantity += qty;
            }
            existing.netSalesAmount += Number.isFinite(netAmt) ? netAmt : 0;
            productAgg.set(code, existing);
            txHadMatch = true;
          }

          if (txHadMatch) matchedTransactionsCount += 1;
        }
      });
    }

    const items = Array.from(productAgg.values())
      .filter((p) => p.totalQuantity > 0)
      .sort((a, b) => b.totalQuantity - a.totalQuantity || a.code.localeCompare(b.code));

    const totalQuantity = items.reduce((s, i) => s + i.totalQuantity, 0);
    const totalRegularQuantity = items.reduce((s, i) => s + i.regularQuantity, 0);
    const totalDiscountedQuantity = items.reduce((s, i) => s + i.discountedQuantity, 0);
    const totalNetSalesAmount = Math.round(items.reduce((s, i) => s + i.netSalesAmount, 0));

    return NextResponse.json({
      success: true,
      source: 'DELICOUNT_FIRESTORE_DAILY_TRANSACTIONS_1BOX',
      query: {
        stores: targetStores.map((s) => s.name),
        startDate,
        endDate,
        requestedDays: dates.length,
        daysWithDataCount: daysWithData.size,
        daysWithData: Array.from(daysWithData).sort(),
        startHour,
        endHour,
        timeRangeLabel:
          startHour !== null || endHour !== null
            ? `${startHour ?? 0}:00〜${endHour ?? 24}:00 (JST ${startHour ?? 0}:00〜${(endHour ?? 24) - 1}:59)`
            : '全時間帯',
        category: categoryFilter || '全カテゴリー',
      },
      summary: {
        productCount: items.length,
        matchedTransactionsCount,
        totalQuantity,
        totalRegularQuantity,
        totalDiscountedQuantity,
        totalNetSalesAmount,
      },
      availableCategories: Array.from(observedCategories).sort(),
      items,
    });
  } catch (err: any) {
    console.error('Error in /api/query-sales:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

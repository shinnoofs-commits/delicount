import { adminDb } from '@/lib/firebase-admin';
import {
  type Product,
  type ProductBox,
  type Store,
  type Transaction,
  type WasteEntry,
  type DailyTransactionBox,
  type DailyWasteBox,
  type MonthlyAbcBox,
} from '@/lib/types';
import {
  buildProductLookupIndexes,
  buildDailyAbcEntry,
  type ProductLookupIndexes,
} from '@/lib/abc-box';

function toJsDate(val: any): Date {
  if (!val) return new Date();
  if (val instanceof Date) return val;
  if (typeof val === 'object' && typeof val.toDate === 'function') return val.toDate();
  return new Date(val);
}

export async function loadStoresAndProductsAdmin(targetStoreIds?: string[]): Promise<{
  stores: Store[];
  products: Product[];
  indexes: ProductLookupIndexes;
}> {
  const storesSnap = await adminDb.collection('stores').get();
  const stores: Store[] = storesSnap.docs.map((doc) => ({ id: doc.id, ...doc.data() } as Store));

  const storeIdsToLoad = Array.from(
    new Set(['master', ...(targetStoreIds && targetStoreIds.length > 0 ? targetStoreIds : stores.map((s) => s.id))])
  );

  const products: Product[] = [];
  await Promise.all(
    storeIdsToLoad.map(async (storeId) => {
      const boxSnap = await adminDb.collection('stores').doc(storeId).collection('product_boxes').get();
      boxSnap.docs.forEach((doc) => {
        const box = doc.data() as ProductBox;
        if (box.products && Array.isArray(box.products)) {
          box.products.forEach((p) => {
            products.push({ ...p, storeId });
          });
        }
      });
    })
  );

  const indexes = buildProductLookupIndexes(products, stores);
  return { stores, products, indexes };
}

/**
 * 指定された店舗・日付（YYYY-MM-DD）の1日分を再集計し、
 * 該当月の monthly_abc_boxes/{YYYY-MM} の days[dateStr] のみをマージ更新する。
 */
export async function rebuildDailyInMonthlyAbcBox(
  storeId: string,
  dateStr: string,
  prebuiltIndexes?: ProductLookupIndexes
): Promise<{ month: string; dateStr: string; itemCount: number }> {
  const indexes = prebuiltIndexes || (await loadStoresAndProductsAdmin([storeId])).indexes;
  const monthStr = dateStr.slice(0, 7); // YYYY-MM

  const [txSnap, wasteSnap] = await Promise.all([
    adminDb.collection('stores').doc(storeId).collection('daily_transactions').doc(dateStr).get(),
    adminDb.collection('stores').doc(storeId).collection('daily_wastes').doc(dateStr).get(),
  ]);

  let txs: Transaction[] = [];
  if (txSnap.exists) {
    const data = txSnap.data() as DailyTransactionBox;
    if (data.transactions && Array.isArray(data.transactions)) {
      txs = data.transactions.map((t) => ({
        ...t,
        storeId,
        date: toJsDate(t.date),
      }));
    }
  }

  let wasteEntries: WasteEntry[] = [];
  if (wasteSnap.exists) {
    const data = wasteSnap.data() as DailyWasteBox;
    const boxDate = toJsDate(data.date);
    if (data.entries && Array.isArray(data.entries)) {
      wasteEntries = data.entries.map((e) => ({
        ...e,
        storeId,
        date: boxDate,
      }));
    }
  }

  const dayEntry = buildDailyAbcEntry({
    storeId,
    dateKey: dateStr,
    transactions: txs,
    wasteEntries,
    indexes,
  });

  const monthlyRef = adminDb.collection('stores').doc(storeId).collection('monthly_abc_boxes').doc(monthStr);
  await monthlyRef.set(
    {
      id: monthStr,
      storeId,
      month: monthStr,
      updatedAt: new Date().toISOString(),
      days: {
        [dateStr]: dayEntry,
      },
    },
    { merge: true }
  );

  return { month: monthStr, dateStr, itemCount: dayEntry.items.length };
}

/**
 * 指定店舗の既存の全 daily_transactions / daily_wastes から monthly_abc_boxes を一括構築する。
 * 既存コレクションは読み取りのみで一切変更しない。
 */
export async function rebuildAllMonthlyAbcBoxesForStore(
  storeId: string,
  prebuiltIndexes?: ProductLookupIndexes
): Promise<{
  storeId: string;
  monthsBuilt: number;
  daysBuilt: number;
  maxDocBytes: number;
  monthDetails: { month: string; days: number; bytes: number }[];
}> {
  const indexes = prebuiltIndexes || (await loadStoresAndProductsAdmin([storeId])).indexes;

  const [txColSnap, wasteColSnap] = await Promise.all([
    adminDb.collection('stores').doc(storeId).collection('daily_transactions').get(),
    adminDb.collection('stores').doc(storeId).collection('daily_wastes').get(),
  ]);

  const txByDate = new Map<string, Transaction[]>();
  txColSnap.docs.forEach((doc) => {
    const dateStr = doc.id;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    const data = doc.data() as DailyTransactionBox;
    if (data.transactions && Array.isArray(data.transactions)) {
      txByDate.set(
        dateStr,
        data.transactions.map((t) => ({
          ...t,
          storeId,
          date: toJsDate(t.date),
        }))
      );
    }
  });

  const wasteByDate = new Map<string, WasteEntry[]>();
  wasteColSnap.docs.forEach((doc) => {
    const dateStr = doc.id;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    const data = doc.data() as DailyWasteBox;
    const boxDate = toJsDate(data.date);
    if (data.entries && Array.isArray(data.entries)) {
      wasteByDate.set(
        dateStr,
        data.entries.map((e) => ({
          ...e,
          storeId,
          date: boxDate,
        }))
      );
    }
  });

  const allDates = Array.from(new Set([...txByDate.keys(), ...wasteByDate.keys()])).sort();
  const monthlyMap = new Map<string, MonthlyAbcBox>();

  const nowIso = new Date().toISOString();
  for (const dateStr of allDates) {
    const monthStr = dateStr.slice(0, 7);
    if (!monthlyMap.has(monthStr)) {
      monthlyMap.set(monthStr, {
        id: monthStr,
        storeId,
        month: monthStr,
        updatedAt: nowIso,
        days: {},
      });
    }
    const dayEntry = buildDailyAbcEntry({
      storeId,
      dateKey: dateStr,
      transactions: txByDate.get(dateStr) || [],
      wasteEntries: wasteByDate.get(dateStr) || [],
      indexes,
    });
    if (dayEntry.items.length > 0) {
      monthlyMap.get(monthStr)!.days[dateStr] = dayEntry;
    }
  }

  let maxDocBytes = 0;
  let daysBuilt = 0;
  const monthDetails: { month: string; days: number; bytes: number }[] = [];

  for (const [monthStr, box] of monthlyMap.entries()) {
    const dayKeys = Object.keys(box.days);
    if (dayKeys.length === 0) continue;

    const bytes = Buffer.byteLength(JSON.stringify(box), 'utf8');
    if (bytes > maxDocBytes) maxDocBytes = bytes;
    daysBuilt += dayKeys.length;
    monthDetails.push({ month: monthStr, days: dayKeys.length, bytes });

    const monthlyRef = adminDb.collection('stores').doc(storeId).collection('monthly_abc_boxes').doc(monthStr);
    await monthlyRef.set(box);
  }

  return {
    storeId,
    monthsBuilt: monthDetails.length,
    daysBuilt,
    maxDocBytes,
    monthDetails,
  };
}

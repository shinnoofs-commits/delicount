'use client';

import { useEffect, useState, useMemo } from 'react';
import { format, startOfMonth, endOfMonth, addMonths } from 'date-fns';
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { useFirestore, useUser } from '@/firebase';
import { useAdmin } from '@/hooks/useAdmin';
import { useStores } from '@/contexts/store-context';
import { useStoreSelection } from '@/contexts/store-selection-context';
import { useProducts } from '@/contexts/product-context';
import { ABC_BOX_MIN_UPDATED_AT, buildDailyAbcEntry, buildProductLookupIndexes } from '@/lib/abc-box';
import type {
  DailyTransactionBox,
  DailyWasteBox,
  MonthlyAbcBox,
  Transaction,
  WasteEntry,
} from '@/lib/types';

// モジュールレベルのメモリキャッシュ（画面遷移や日付微調整でも再取得をゼロにする）
const monthlyBoxCache = new Map<string, MonthlyAbcBox | null>();

export function invalidateMonthlyAbcBoxCache(storeId?: string, month?: string) {
  if (!storeId) {
    monthlyBoxCache.clear();
    return;
  }
  if (month) {
    monthlyBoxCache.delete(`${storeId}_${month}`);
    return;
  }
  for (const key of monthlyBoxCache.keys()) {
    if (key.startsWith(`${storeId}_`)) {
      monthlyBoxCache.delete(key);
    }
  }
}

function getMonthKeysInRange(from: Date, to: Date): string[] {
  const months: string[] = [];
  let cursor = startOfMonth(from);
  const endMonth = startOfMonth(to);
  while (cursor <= endMonth) {
    months.push(format(cursor, 'yyyy-MM'));
    cursor = addMonths(cursor, 1);
  }
  return months;
}

function toJsDate(val: any): Date {
  if (!val) return new Date();
  if (val instanceof Date) return val;
  if (typeof val === 'object' && typeof val.toDate === 'function') return val.toDate();
  return new Date(val);
}

export function useMonthlyAbcBoxes(from?: Date, to?: Date) {
  const firestore = useFirestore();
  const { user, isUserLoading } = useUser();
  const { isAdmin, isAdminLoading } = useAdmin();
  const { userStore, stores, loading: storesLoading } = useStores();
  const { selectedStoreIds } = useStoreSelection();
  const { products, loading: productsLoading } = useProducts();

  const [boxes, setBoxes] = useState<MonthlyAbcBox[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [progressText, setProgressText] = useState<string>('');

  const targetStoreIds = useMemo(() => {
    return Array.from(new Set(isAdmin ? selectedStoreIds : userStore ? [userStore.id] : []));
  }, [isAdmin, selectedStoreIds, userStore]);

  const monthKeys = useMemo(() => {
    if (!from) return [];
    const effectiveTo = to || from;
    return getMonthKeysInRange(from, effectiveTo);
  }, [from, to]);

  const storeIdsKey = targetStoreIds.join(',');
  const monthsKey = monthKeys.join(',');

  const productIndexes = useMemo(() => {
    return buildProductLookupIndexes(products, stores);
  }, [products, stores]);

  useEffect(() => {
    if (!firestore || !user || isUserLoading || isAdminLoading || storesLoading || productsLoading) {
      if (!isUserLoading && !user) setLoading(false);
      return;
    }

    if (targetStoreIds.length === 0 || monthKeys.length === 0) {
      setBoxes([]);
      setLoading(false);
      setProgressText('');
      return;
    }

    let isCancelled = false;

    const cachedResults: MonthlyAbcBox[] = [];
    const missingPairs: { storeId: string; month: string }[] = [];

    for (const storeId of targetStoreIds) {
      for (const month of monthKeys) {
        const cacheKey = `${storeId}_${month}`;
        if (monthlyBoxCache.has(cacheKey)) {
          const cached = monthlyBoxCache.get(cacheKey);
          if (cached) cachedResults.push(cached);
        } else {
          missingPairs.push({ storeId, month });
        }
      }
    }

    // すべてメモリキャッシュに揃っていれば即座に反映（0ms）
    if (missingPairs.length === 0) {
      setBoxes(cachedResults);
      setLoading(false);
      setProgressText('');
      return;
    }

    setLoading(true);
    setProgressText(`月次サマリーBoxを読み込み中 (0/${missingPairs.length})...`);

    const fetchOrBuildMissing = async () => {
      try {
        const fetchedBoxes: MonthlyAbcBox[] = [];
        const needBuildPairs: { storeId: string; month: string }[] = [];
        // ローカル検証環境（localhost）では本番Firestoreへ書き戻さず、メモリキャッシュのみで安全に検証する
        const isLocalhost = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
        let canWriteToFirestore = !isLocalhost;

        // 1. まず Firestore の monthly_abc_boxes から並列取得を試みる
        const directResults = await Promise.all(
          missingPairs.map(async ({ storeId, month }) => {
            try {
              const ref = doc(firestore, 'stores', storeId, 'monthly_abc_boxes', month);
              const snap = await getDoc(ref);
              return { storeId, month, exists: snap.exists(), box: snap.exists() ? (snap.data() as MonthlyAbcBox) : null };
            } catch (err: any) {
              if (err?.code === 'permission-denied') {
                canWriteToFirestore = false;
              }
              return { storeId, month, exists: false, box: null };
            }
          })
        );

        if (isCancelled) return;

        for (const r of directResults) {
          const isUpToDate = r.exists && r.box && typeof r.box.updatedAt === 'string' && r.box.updatedAt >= ABC_BOX_MIN_UPDATED_AT;
          if (isUpToDate && r.box) {
            monthlyBoxCache.set(`${r.storeId}_${r.month}`, r.box);
            fetchedBoxes.push(r.box);
          } else {
            needBuildPairs.push({ storeId: r.storeId, month: r.month });
          }
        }

        // 2. 未生成の月がある場合、月単位で順次（メインスレッドをブロックしないよう小休止を挟みつつ）構築＆キャッシュ保存
        if (needBuildPairs.length > 0) {
          let builtCount = 0;
          for (const { storeId, month } of needBuildPairs) {
            if (isCancelled) return;
            setProgressText(`月次Boxを生成・キャッシュ中 (${builtCount + 1}/${needBuildPairs.length}: ${month})...`);

            // UIスレッドに描画機会を譲ってフリーズを防止
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (isCancelled) return;

            const [yearNum, monthNum] = month.split('-').map(Number);
            const mStart = startOfMonth(new Date(yearNum, monthNum - 1, 1));
            const mEnd = endOfMonth(mStart);

            const [txSnap, wasteSnap] = await Promise.all([
              getDocs(
                query(
                  collection(firestore, 'stores', storeId, 'daily_transactions'),
                  where('date', '>=', mStart),
                  where('date', '<=', mEnd)
                )
              ),
              getDocs(
                query(
                  collection(firestore, 'stores', storeId, 'daily_wastes'),
                  where('date', '>=', mStart),
                  where('date', '<=', mEnd)
                )
              ),
            ]);

            if (isCancelled) return;

            const txByDate = new Map<string, Transaction[]>();
            txSnap.docs.forEach((d) => {
              const dateStr = d.id;
              if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
              const data = d.data() as DailyTransactionBox;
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
            wasteSnap.docs.forEach((d) => {
              const dateStr = d.id;
              if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
              const data = d.data() as DailyWasteBox;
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
            const days: MonthlyAbcBox['days'] = {};

            for (const dateStr of allDates) {
              const dayEntry = buildDailyAbcEntry({
                storeId,
                dateKey: dateStr,
                transactions: txByDate.get(dateStr) || [],
                wasteEntries: wasteByDate.get(dateStr) || [],
                indexes: productIndexes,
              });
              if (dayEntry.items.length > 0) {
                days[dateStr] = dayEntry;
              }
            }

            if (Object.keys(days).length > 0) {
              const builtBox: MonthlyAbcBox = {
                id: month,
                storeId,
                month,
                updatedAt: new Date().toISOString(),
                days,
              };
              monthlyBoxCache.set(`${storeId}_${month}`, builtBox);
              fetchedBoxes.push(builtBox);

              // ルールが有効な環境では Firestore にも永続化（次回から0.1秒で読める）
              if (canWriteToFirestore) {
                const monthlyRef = doc(firestore, 'stores', storeId, 'monthly_abc_boxes', month);
                setDoc(monthlyRef, builtBox).catch(() => {
                  // ルール未デプロイ等で保存不可でも画面表示は継続
                  canWriteToFirestore = false;
                });
              }
            } else {
              // 過去月（当月以外）でデータ0件なら空キャッシュ
              const currentMonthStr = format(new Date(), 'yyyy-MM');
              if (month < currentMonthStr) {
                monthlyBoxCache.set(`${storeId}_${month}`, null);
              }
            }

            builtCount++;
          }
        }

        if (!isCancelled) {
          setBoxes([...cachedResults, ...fetchedBoxes]);
          setLoading(false);
          setProgressText('');
        }
      } catch (err) {
        console.error('[useMonthlyAbcBoxes] Fetch/Build error:', err);
        if (!isCancelled) {
          setBoxes(cachedResults);
          setLoading(false);
          setProgressText('');
        }
      }
    };

    fetchOrBuildMissing();

    return () => {
      isCancelled = true;
    };
  }, [firestore, user, isUserLoading, isAdminLoading, storesLoading, productsLoading, storeIdsKey, monthsKey, productIndexes]);

  return { boxes, loading, progressText };
}

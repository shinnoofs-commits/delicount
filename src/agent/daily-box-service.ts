/**
 * @fileOverview Real Daily Box Service for Deli-Count (Live Cloud Direct)
 * 本物のデリカウント本番API・Firestore BOXデータに直結し、
 * 本厚木店、港南台店、西川口店の本物の実商品名・売上数・廃棄数を集計して保管する。
 */

import * as fs from 'fs';
import * as path from 'path';

export interface StoreRealProductionSummary {
  storeId: string;
  storeName: string;
  totalSalesCount: number;
  totalWasteCount: number;
  totalProducedCount: number;
  wasteRate: string;
  estimatedSalesAmount: number;
  topItems: Array<{
    code: string;
    name: string;
    sales: number;
    waste: number;
    produced: number;
  }>;
  wasteItems: Array<{
    code: string;
    name: string;
    waste: number;
    sales?: number;
    produced?: number;
  }>;
}

export interface RealThreeStoresSummary {
  targetDate: string;
  source: string;
  calculatedAt: string;
  allStoresTotal: {
    totalSalesItems: number;
    totalWasteItems: number;
    totalProducedItems: number;
    overallWasteRate: string;
    estimatedGrossSales: string;
  };
  stores: StoreRealProductionSummary[];
  actionableInsights: {
    wasteReductionAlert: string;
    opportunityGainers: string;
  };
}

export class DailyBoxService {
  private cacheFilePath: string;

  constructor() {
    const cacheDir = path.resolve(__dirname, 'cache');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    this.cacheFilePath = path.join(cacheDir, 'latest-summary.json');
  }

  /**
   * クラウド上の本番デリカウントAPIから本物の3店舗日次データを取得して事前保管キャッシュを生成
   */
  async fetchAndCacheRealData(dateStr: string = '2026-11-09'): Promise<RealThreeStoresSummary> {
    const url = 'https://studio--ver41-13613744-4a01f.us-central1.hosted.app/api/sync-delisupporter';
    
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: dateStr, dryRun: true }),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch from DeliCount cloud API: ${response.statusText}`);
    }

    const json: any = await response.json();
    const results = json.results || [];

    const storeNames: Record<string, string> = {
      'MyIPMYpz2OvqHJFH4zwc': '本厚木店',
      '539lvCjZRUUrhxw1uy88': '港南台店',
      'vBENyaqdzHcG6upmNIj6': '西川口店',
    };

    // スマレジAPIから該当日の本物の「税抜純売上 (netSalesTaxExcluded)」を店舗別に直接取得
    const exactNetSalesByStore: Record<string, number> = {};
    try {
      const envPaths = [
        path.resolve(__dirname, '../../.env'),
        'C:/Users/user/値引き廃棄/.env',
      ];
      for (const ep of envPaths) {
        if (fs.existsSync(ep)) {
          const content = fs.readFileSync(ep, 'utf-8');
          for (const line of content.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith('#')) {
              const idx = trimmed.indexOf('=');
              if (idx > 0) {
                const k = trimmed.slice(0, idx).trim();
                const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
                if (!process.env[k]) process.env[k] = v;
              }
            }
          }
          break;
        }
      }

      const { getSmaregiAccessToken, fetchTransactions, transformSmaregiTransaction } = require('../lib/smaregi');
      const token = await getSmaregiAccessToken();
      const sTxs = await fetchTransactions(dateStr, token);
      // 1=港南台, 2=本厚木, 3=西川口
      const smaregiMap: Record<string, string> = {
        '1': '539lvCjZRUUrhxw1uy88',
        '2': 'MyIPMYpz2OvqHJFH4zwc',
        '3': 'vBENyaqdzHcG6upmNIj6',
      };
      for (const sTx of (sTxs || [])) {
        const fbStoreId = smaregiMap[String(sTx.storeId)];
        if (!fbStoreId) continue;
        const tx = transformSmaregiTransaction(sTx, fbStoreId);
        if (!tx) continue;
        exactNetSalesByStore[fbStoreId] = (exactNetSalesByStore[fbStoreId] || 0) + (Number(tx.totalAmount) || 0);
      }
    } catch (smErr: any) {
      console.warn('[DailyBoxService] Smaregi direct net sales fetch warning:', smErr.message);
    }

    const storeSummaries: StoreRealProductionSummary[] = [];
    let grandSalesCount = 0;
    let grandWasteCount = 0;

    for (const r of results) {
      const sName = storeNames[r.storeId] || r.storeId;
      const matched = r.data?.matched || [];
      const skipped = r.data?.skipped || [];
      const rawCombined = [...matched, ...skipped];

      // 同一商品コード（空白揺れ含む）を統合し、レジ袋（50001/50002）のみ除外して全実販売・全実廃棄を集計
      const byCode = new Map<string, { code: string; name: string; sales: number; waste: number }>();
      for (const it of rawCombined) {
        const code = String(it.productCode || '').trim();
        const name = String(it.productName || '').trim();
        if (!code || code === '50001' || code === '50002' || name.includes('レジ袋')) {
          continue;
        }
        const cur = byCode.get(code) || { code, name, sales: 0, waste: 0 };
        cur.sales += Number(it.sales || 0);
        cur.waste += Number(it.waste || 0);
        if (!cur.name && name) cur.name = name;
        byCode.set(code, cur);
      }

      let sSales = 0;
      let sWaste = 0;
      const itemsList: any[] = [];
      const wasteList: any[] = [];

      for (const it of byCode.values()) {
        sSales += it.sales;
        sWaste += it.waste;
        const produced = it.sales + it.waste;

        itemsList.push({
          code: it.code,
          name: it.name,
          sales: it.sales,
          waste: it.waste,
          produced,
        });

        if (it.waste > 0) {
          wasteList.push({
            code: it.code,
            name: it.name,
            waste: it.waste,
            sales: it.sales,
            produced,
          });
        }
      }

      grandSalesCount += sSales;
      grandWasteCount += sWaste;

      // ソート（売上順・廃棄順）
      itemsList.sort((a, b) => b.sales - a.sales);
      wasteList.sort((a, b) => b.waste - a.waste || b.produced - a.produced);

      const sProduced = sSales + sWaste;
      const sWasteRate = sProduced > 0 ? ((sWaste / sProduced) * 100).toFixed(1) + '%' : '0.0%';
      // スマレジAPIの確定「税抜純売上 (netSalesTaxExcluded)」を最優先適用（フォールバック時のみ単価推計）
      const estimatedSalesAmount = exactNetSalesByStore[r.storeId]
        ? Math.round(exactNetSalesByStore[r.storeId])
        : sSales * 760;

      storeSummaries.push({
        storeId: r.storeId,
        storeName: sName,
        totalSalesCount: sSales,
        totalWasteCount: sWaste,
        totalProducedCount: sProduced,
        wasteRate: sWasteRate,
        estimatedSalesAmount,
        topItems: itemsList.slice(0, 10),
        wasteItems: wasteList, // 全廃棄品目を省略せず完全保持（旧 .slice(0, 5) による切り捨てを撤廃）
      });
    }

    const grandProduced = grandSalesCount + grandWasteCount;
    const overallWasteRate = grandProduced > 0 ? ((grandWasteCount / grandProduced) * 100).toFixed(1) + '%' : '0.0%';
    const estimatedGrossTotal = storeSummaries.reduce((sum, s) => sum + s.estimatedSalesAmount, 0);

    // 実データからインサイトを自動生成
    const allWasteItems: Array<{ store: string; name: string; waste: number }> = [];
    const allTopItems: Array<{ store: string; name: string; sales: number }> = [];
    for (const s of storeSummaries) {
      for (const w of s.wasteItems) {
        if (w.waste > 0) allWasteItems.push({ store: s.storeName, name: w.name, waste: w.waste });
      }
      for (const t of s.topItems) {
        if (t.sales > 0) allTopItems.push({ store: s.storeName, name: t.name, sales: t.sales });
      }
    }
    allWasteItems.sort((a, b) => b.waste - a.waste);
    allTopItems.sort((a, b) => b.sales - a.sales);

    const worstWasteStr = allWasteItems.slice(0, 3).map(w => `${w.store}「${w.name}」(${w.waste}個廃棄)`).join('、');
    const bestSalesStr = allTopItems.slice(0, 3).map(t => `${t.store}「${t.name}」(${t.sales}個販売)`).join('、');

    const fullSummary: RealThreeStoresSummary = {
      targetDate: dateStr,
      source: 'CLOUD_FIRESTORE_LIVE_SYNC (スマレジ本番API・実製造実績)',
      calculatedAt: new Date().toISOString(),
      allStoresTotal: {
        totalSalesItems: grandSalesCount,
        totalWasteItems: grandWasteCount,
        totalProducedItems: grandProduced,
        overallWasteRate,
        estimatedGrossSales: `約¥${estimatedGrossTotal.toLocaleString()} (売上${grandSalesCount}点)`,
      },
      stores: storeSummaries,
      actionableInsights: {
        wasteReductionAlert: worstWasteStr ? `${worstWasteStr} の夕方仕込みロットの抑制・見直しを推奨。` : '特筆すべき大量廃棄品はありません（全店健全稼働）。',
        opportunityGainers: bestSalesStr ? `${bestSalesStr} が好調。夕方前の追加製造によるチャンスロス防止を推奨。` : '主力定番商品が順調に推移しています。',
      },
    };

    // 最新キャッシュおよび日付別キャッシュの双方に保存
    fs.writeFileSync(this.cacheFilePath, JSON.stringify(fullSummary, null, 2), 'utf-8');
    const dateSpecificPath = path.join(path.dirname(this.cacheFilePath), `summary-${dateStr}.json`);
    fs.writeFileSync(dateSpecificPath, JSON.stringify(fullSummary, null, 2), 'utf-8');

    return fullSummary;
  }

  getInstantCachedSummary(): RealThreeStoresSummary {
    if (fs.existsSync(this.cacheFilePath)) {
      try {
        const raw = fs.readFileSync(this.cacheFilePath, 'utf-8');
        return JSON.parse(raw);
      } catch {}
    }
    // 未キャッシュ時は同期的に空データまたはプレースホルダー
    return {
      targetDate: '2026-11-09',
      source: 'PENDING_INIT',
      calculatedAt: new Date().toISOString(),
      allStoresTotal: {
        totalSalesItems: 0,
        totalWasteItems: 0,
        totalProducedItems: 0,
        overallWasteRate: '0%',
        estimatedGrossSales: '集計中',
      },
      stores: [],
      actionableInsights: {
        wasteReductionAlert: '',
        opportunityGainers: '',
      },
    };
  }
}

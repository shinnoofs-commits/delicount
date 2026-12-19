import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase-admin';
import { checkApiRateLimit, getClientIp } from '@/lib/security-guard';
import type { DailyWasteBox, ProductBox, WeatherType } from '@/lib/types';

export const dynamic = 'force-dynamic';

const VALID_WEATHERS = new Set<WeatherType>(['sunny', 'cloudy', 'rainy', 'snowy']);

/**
 * 日報システム（sfs-daily-report）店舗コード ⇔ デリカウント Firestore storeId 対応表
 * 環境変数 DAILY_REPORT_STORE_MAP_JSON（例: {"12":"539lvCjZRUUrhxw1uy88"}）で追加・上書きも可能
 */
const DEFAULT_STORE_CODE_TO_ID: Record<string, string> = {
  '12': '539lvCjZRUUrhxw1uy88',  // 港南台店
  '202': 'MyIPMYpz2OvqHJFH4zwc', // 本厚木店
  '204': 'vBENyaqdzHcG6upmNIj6', // 西川口店
};

function resolveFirestoreStoreId(storeCode: string): string | null {
  const map: Record<string, string> = { ...DEFAULT_STORE_CODE_TO_ID };
  const rawOverride = process.env.DAILY_REPORT_STORE_MAP_JSON?.trim();
  if (rawOverride) {
    try {
      const parsed = JSON.parse(rawOverride);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            map[String(k).trim()] = v.trim();
          }
        }
      }
    } catch {
      // 不正なJSONの場合はデフォルトマップを維持
    }
  }
  return map[storeCode] || null;
}

/**
 * 専用APIキー（DAILY_REPORT_WASTE_API_KEY）による Fail-Closed 認証
 * 未設定時は必ず false（503）とし、無認証アクセスを一切許可しない。
 */
function verifyWasteApiKey(req: NextRequest): { ok: boolean; status: 200 | 401 | 503; error?: string } {
  const expected = process.env.DAILY_REPORT_WASTE_API_KEY?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'DAILY_REPORT_WASTE_API_KEY is not configured on Delicount server.',
    };
  }

  const provided =
    req.headers.get('x-daily-report-api-key')?.trim() ||
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ||
    '';

  if (!provided) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const matched = crypto.timingSafeEqual(expectedBuf, providedBuf);
  return matched ? { ok: true, status: 200 } : { ok: false, status: 401, error: 'Unauthorized' };
}

function normalizeCode(code?: string): string {
  const raw = String(code || '').trim();
  if (!raw) return '';
  return /^\d+$/.test(raw) ? raw.replace(/^0+/, '') || '0' : raw;
}

async function loadFallbackPriceLookup(firestoreStoreId: string): Promise<{
  byId: Map<string, number>;
  byCode: Map<string, number>;
}> {
  const byId = new Map<string, number>();
  const byCode = new Map<string, number>();

  for (const targetId of ['master', firestoreStoreId]) {
    const snap = await adminDb.collection('stores').doc(targetId).collection('product_boxes').get();
    snap.docs.forEach((docSnap) => {
      const box = docSnap.data() as ProductBox;
      if (!Array.isArray(box?.products)) return;
      for (const p of box.products) {
        const price = Number(p?.price ?? 0);
        if (!Number.isFinite(price) || price < 0) continue;
        if (p?.id) byId.set(String(p.id), price);
        const normCode = normalizeCode(p?.productCode);
        if (normCode) byCode.set(normCode, price);
      }
    });
  }

  return { byId, byCode };
}

/**
 * GET /api/integrations/daily-waste?storeCode=202&date=YYYY-MM-DD
 * 日報システム連携専用：指定店舗・日付の「定価税抜売価ベースの廃棄合計金額」と「天気（weather）」のみを読み取り専用で返却する。
 * 商品明細・担当者UID・売上データ等は一切返却しない。
 */
export async function GET(req: NextRequest) {
  const auth = verifyWasteApiKey(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const ip = getClientIp(req);
  const rate = checkApiRateLimit(`daily-waste-integration:${ip}`, 60, 10 * 60 * 1000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(rate.retryAfterSec),
        },
      }
    );
  }

  const storeCode = String(req.nextUrl.searchParams.get('storeCode') || '').trim();
  const date = String(req.nextUrl.searchParams.get('date') || '').trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    return NextResponse.json(
      { error: 'date must be in YYYY-MM-DD format.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const firestoreStoreId = resolveFirestoreStoreId(storeCode);
  if (!firestoreStoreId) {
    return NextResponse.json(
      { error: `Unsupported specialty storeCode: ${storeCode}` },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const wasteSnap = await adminDb
      .collection('stores')
      .doc(firestoreStoreId)
      .collection('daily_wastes')
      .doc(date)
      .get();

    if (!wasteSnap.exists) {
      return NextResponse.json(
        {
          storeCode,
          date,
          hasData: false,
          wasteAmount: 0,
          weather: null,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const box = wasteSnap.data() as DailyWasteBox;
    const entries = Array.isArray(box?.entries) ? box.entries : [];
    if (entries.length === 0) {
      return NextResponse.json(
        {
          storeCode,
          date,
          hasData: false,
          wasteAmount: 0,
          weather: null,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    let fallbackLookup: { byId: Map<string, number>; byCode: Map<string, number> } | null = null;
    let totalSellingPrice = 0;
    let latestWeather: WeatherType | null = null;

    for (const entry of entries) {
      if (entry?.weather && VALID_WEATHERS.has(entry.weather)) {
        latestWeather = entry.weather;
      }

      const items = Array.isArray(entry?.items) ? entry.items : [];
      for (const item of items) {
        const qty = Number(item?.quantity ?? 0);
        if (!Number.isFinite(qty) || qty <= 0) continue;

        let unitPrice: number | null =
          item?.unitPrice !== undefined && item?.unitPrice !== null && Number.isFinite(Number(item.unitPrice))
            ? Number(item.unitPrice)
            : null;

        // 旧データ等で unitPrice が未保持の場合のみ商品マスタを参照
        if (unitPrice === null) {
          if (!fallbackLookup) {
            fallbackLookup = await loadFallbackPriceLookup(firestoreStoreId);
          }
          const rawProductId = String(item?.productId || '').split('__')[0];
          const normCode = normalizeCode(item?.productCode);
          unitPrice =
            (rawProductId ? fallbackLookup.byId.get(rawProductId) : undefined) ??
            (normCode ? fallbackLookup.byCode.get(normCode) : undefined) ??
            0;
        }

        if (unitPrice > 0) {
          totalSellingPrice += qty * unitPrice;
        }
      }
    }

    const wasteAmount = Math.max(0, Math.round(totalSellingPrice));

    return NextResponse.json(
      {
        storeCode,
        date,
        hasData: true,
        wasteAmount,
        weather: latestWeather,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err: any) {
    console.error('[daily-waste integration] Failed to read waste summary:', err);
    return NextResponse.json(
      { error: 'Failed to read waste amount from Delicount.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { adminAuth, adminDb } from '@/lib/firebase-admin';
import { rebuildDailyInMonthlyAbcBox } from '@/lib/abc-box-server';
import type { MonthlyAbcBox } from '@/lib/types';

async function verifyUserAndStoreAccess(request: NextRequest, requestedStoreIds: string[]) {
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  const token = authHeader.slice(7);
  let decoded;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch {
    return { error: NextResponse.json({ error: 'Invalid token' }, { status: 401 }) };
  }

  const uid = decoded.uid;
  const adminDoc = await adminDb.collection('roles_admin').doc(uid).get();
  const isAdmin = adminDoc.exists || decoded.email === 'shinnoofs@gmail.com';

  if (isAdmin) {
    return { uid, isAdmin: true, allowedStoreIds: requestedStoreIds };
  }

  // Non-admin: restrict to stores owned by this user
  const ownedSnap = await adminDb.collection('stores').where('userId', '==', uid).get();
  const ownedIds = new Set(ownedSnap.docs.map((d) => d.id));
  const allowedStoreIds = requestedStoreIds.filter((id) => ownedIds.has(id));

  return { uid, isAdmin: false, allowedStoreIds };
}

/**
 * GET /api/abc-boxes?storeIds=id1,id2&months=2026-06,2026-07
 * 認証済みユーザーに対し、指定店舗・指定月の monthly_abc_boxes を一括返却する。
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const storeIdsParam = searchParams.get('storeIds') || '';
    const monthsParam = searchParams.get('months') || '';

    const requestedStoreIds = storeIdsParam
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const months = monthsParam
      .split(',')
      .map((m) => m.trim())
      .filter((m) => /^\d{4}-\d{2}$/.test(m));

    if (requestedStoreIds.length === 0 || months.length === 0) {
      return NextResponse.json({ boxes: [] });
    }

    const authResult = await verifyUserAndStoreAccess(request, requestedStoreIds);
    if ('error' in authResult && authResult.error) return authResult.error;

    const { allowedStoreIds } = authResult;
    if (allowedStoreIds.length === 0) {
      return NextResponse.json({ boxes: [] });
    }

    const refs: FirebaseFirestore.DocumentReference[] = [];
    for (const storeId of allowedStoreIds) {
      for (const month of months) {
        refs.push(adminDb.collection('stores').doc(storeId).collection('monthly_abc_boxes').doc(month));
      }
    }

    const snaps = refs.length > 0 ? await adminDb.getAll(...refs) : [];
    const boxes: MonthlyAbcBox[] = [];
    snaps.forEach((snap) => {
      if (snap.exists) {
        boxes.push(snap.data() as MonthlyAbcBox);
      }
    });

    return NextResponse.json({ boxes });
  } catch (error: any) {
    console.error('[GET /api/abc-boxes] Error:', error);
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
  }
}

/**
 * POST /api/abc-boxes
 * Body: { storeId: string, date: string (YYYY-MM-DD) }
 * 廃棄入力・修正時に対象日1日分のみ月次Boxを再集計・更新する。
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const storeId = typeof body?.storeId === 'string' ? body.storeId.trim() : '';
    const dateStr = typeof body?.date === 'string' ? body.date.trim() : '';

    if (!storeId || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return NextResponse.json({ error: 'Invalid storeId or date (YYYY-MM-DD)' }, { status: 400 });
    }

    const authResult = await verifyUserAndStoreAccess(request, [storeId]);
    if ('error' in authResult && authResult.error) return authResult.error;

    if (!authResult.allowedStoreIds.includes(storeId)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const result = await rebuildDailyInMonthlyAbcBox(storeId, dateStr);
    return NextResponse.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[POST /api/abc-boxes] Error:', error);
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
  }
}

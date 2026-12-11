import type { NextRequest } from 'next/server';

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();
const dailyQuotaMap = new Map<string, { dateKey: string; count: number }>();

const PROMPT_INJECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /ignore\s+(all\s+)?(previous|above|prior)\s+instructions/i, label: 'プロンプト上書き試行' },
  { re: /(system\s+prompt|developer\s+prompt|システムプロンプト)/i, label: 'システムプロンプト抽出試行' },
  { re: /(ルールを無視|指示を無視|制約を解除|制限を解除|安全装置を解除)/i, label: '安全ルール無効化試行' },
  { re: /(APIキー|シークレット|環境変数|パスワード|secret|token).*(教えて|表示|出力|一覧|開示)/i, label: '機密情報抽出試行' },
  { re: /(DROP\s+TABLE|DELETE\s+FROM|TRUNCATE\s+TABLE|rm\s+-rf)/i, label: '破壊的コマンド混入' },
];

export function getClientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const realIp = req.headers.get('x-real-ip');
  if (realIp) return realIp.trim();
  return 'unknown';
}

export function checkApiRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  const existing = rateBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: Math.max(0, maxRequests - 1), retryAfterSec: 0 };
  }
  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  existing.count += 1;
  return { allowed: true, remaining: Math.max(0, maxRequests - existing.count), retryAfterSec: 0 };
}

export function checkDailyAiQuota(
  scope: string,
  dailyLimit: number = 200
): { allowed: boolean; used: number; limit: number } {
  const jstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const dateKey = jstNow.toISOString().slice(0, 10);
  const current = dailyQuotaMap.get(scope);
  if (!current || current.dateKey !== dateKey) {
    dailyQuotaMap.set(scope, { dateKey, count: 1 });
    return { allowed: true, used: 1, limit: dailyLimit };
  }
  if (current.count >= dailyLimit) {
    return { allowed: false, used: current.count, limit: dailyLimit };
  }
  current.count += 1;
  return { allowed: true, used: current.count, limit: dailyLimit };
}

export function validateAiPrompt(
  message: string,
  maxLength: number = 1200
): { ok: boolean; reason?: string } {
  const trimmed = String(message || '').trim();
  if (!trimmed) {
    return { ok: false, reason: '質問内容を入力してください。' };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      reason: `質問は ${maxLength} 文字以内で入力してください（現在 ${trimmed.length} 文字）。`,
    };
  }
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return {
        ok: false,
        reason: `セキュリティ保護のため、この入力は処理できません（${rule.label}）。業務データに関する質問を入力してください。`,
      };
    }
  }
  return { ok: true };
}

/**
 * S-Sphere / S-Guardian サーバー間連携用の任意共有鍵チェック。
 * 環境変数 SPHERE_SYNC_KEY が未設定の間は既存連携を止めないためそのまま許可する。
 */
export function verifyOptionalSyncKey(req: NextRequest): boolean {
  const expected = process.env.SPHERE_SYNC_KEY?.trim();
  if (!expected) return true;
  const provided =
    req.headers.get('x-sphere-sync-key')?.trim() ||
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ||
    '';
  return provided === expected;
}

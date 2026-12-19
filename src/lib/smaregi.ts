import { Transaction, TransactionItem } from './types';

const SMAREGI_CONTRACT_ID = process.env.SMAREGI_CONTRACT_ID!;
const SMAREGI_CLIENT_ID = process.env.SMAREGI_CLIENT_ID!;
const SMAREGI_CLIENT_SECRET = process.env.SMAREGI_CLIENT_SECRET!;

const TOKEN_URL = `https://id.smaregi.jp/app/${SMAREGI_CONTRACT_ID}/token`;
const API_URL = `https://api.smaregi.jp/${SMAREGI_CONTRACT_ID}/pos/transactions`;

/**
 * Gets an OAuth2 access token for Smaregi Platform API using Client Credentials Grant
 */
export async function getSmaregiAccessToken(): Promise<string> {
  const credentials = Buffer.from(`${SMAREGI_CLIENT_ID}:${SMAREGI_CLIENT_SECRET}`).toString('base64');
  
  const body = new URLSearchParams();
  body.append('grant_type', 'client_credentials');
  body.append('scope', 'pos.products:read pos.transactions:read pos.stores:read');

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    cache: 'no-store',
  });

  if (!response.ok) {
    const err = await response.text();
    console.error('Smaregi Auth Error:', err);
    throw new Error(`Failed to obtain Smaregi access token: ${err}`);
  }

  const data = await response.json();
  return data.access_token;
}

/**
 * Fetches transactions from Smaregi for a given date (YYYY-MM-DD)
 */
export async function fetchTransactions(dateStr: string, accessToken: string) {
  const fromTime = `${dateStr}T00:00:00+09:00`;
  const toTime = `${dateStr}T23:59:59+09:00`;
  
  const allTransactions = [];
  let page = 1;
  const limit = 100;

  while (true) {
    const url = new URL(API_URL);
    url.searchParams.append('transaction_date_time-from', fromTime);
    url.searchParams.append('transaction_date_time-to', toTime);
    url.searchParams.append('with_details', 'all');
    url.searchParams.append('limit', limit.toString());
    url.searchParams.append('page', page.toString());

    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
      }
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('Smaregi API Error:', err);
      throw new Error(`Failed to fetch transactions from Smaregi: ${err}`);
    }

    const data = await response.json();
    if (!Array.isArray(data) || data.length === 0) {
      break; // No more transactions
    }

    allTransactions.push(...data);
    
    if (data.length < limit) {
      break; // Last page
    }
    
    page++;
  }

  return allTransactions;
}

/**
 * Transforms a Smaregi transaction into our app's `Transaction` type
 * Standardized on 税抜純売上 (Net Sales Tax-Excluded)
 */
export function transformSmaregiTransaction(sTx: any, storeId: string): Transaction | null {
  // 取消済み取引を確実に除外（スマレジ Platform API v1 の取消フィールドは cancelDivision === '1'）
  if (
    String(sTx.cancelDivision) === '1' ||
    String(sTx.cancelFlag) === '1' ||
    String(sTx.disposeDivision) === '1'
  ) {
    return null;
  }

  // If the transaction is a return (transactionHeadDivision = 2), quantities and amounts should be negative
  const isReturn = String(sTx.transactionHeadDivision) === '2';
  const multiplier = isReturn ? -1 : 1;

  const items: TransactionItem[] = [];
  
  let totalSubtotal = 0; // 定価税抜総額
  let sumSingleDiscount = 0;
  let sumNetExclusive = 0; // 明細の税抜純売上合計

  if (sTx.details && Array.isArray(sTx.details)) {
    for (const detail of sTx.details) {
      const rawQty = Number(detail.quantity || 0);
      const qty = rawQty * multiplier;
      const unitPrice = Number(detail.price || 0);
      
      // Sum up all forms of discounts applied to this item
      const itemUnitDiscount = Number(detail.unitDiscountSum || 0);
      const proportionalDiscount = Number(detail.discountPriceProportional || 0);
      const couponProportional = Number(detail.discountCouponProportional || 0);
      const bundleProportional = Number(detail.productBundleProportional || 0);
      const bargainProportional = Number(detail.bargainDiscountProportional || 0);

      const totalItemDiscount = itemUnitDiscount + proportionalDiscount + couponProportional + bundleProportional + bargainProportional;
      const signedItemDiscount = totalItemDiscount * multiplier;
      const itemBasePrice = unitPrice * qty;
      const taxDivision = detail.taxDivision !== undefined && detail.taxDivision !== null ? String(detail.taxDivision) : undefined;
      
      const pCode = detail.productCode || '';
      const pName = detail.productName || '';
      const pCategory = detail.categoryName || '';

      const normNameForBundle = pName.replace(/[\s\u3000]+/g, '');
      const isBundleDummy =
        normNameForBundle.includes('お買い得3p') ||
        normNameForBundle.includes('お買い得2p') ||
        normNameForBundle.includes('バンドル値引');

      // Net tax-exclusive calculation:
      // Smaregi API provides discountedSalesPriceTotalTaxExclusive for exact net sales (tax-excluded)
      let itemNetExclusive = 0;
      if (detail.discountedSalesPriceTotalTaxExclusive !== undefined && detail.discountedSalesPriceTotalTaxExclusive !== null) {
        itemNetExclusive = Number(detail.discountedSalesPriceTotalTaxExclusive) * multiplier;
      } else {
        itemNetExclusive = itemBasePrice - signedItemDiscount;
      }

      // 定価ベース総額（内税商品 taxDivision === '0' は税込単価から内税が混入しないよう net + discount で算出）
      const itemGrossForStats =
        taxDivision === '0'
          ? itemNetExclusive + signedItemDiscount
          : unitPrice > 0
            ? itemBasePrice
            : itemNetExclusive;

      if (!isBundleDummy) {
        sumSingleDiscount += totalItemDiscount;
        totalSubtotal += itemGrossForStats;
        sumNetExclusive += itemNetExclusive;
      }

      let netUnitPrice = unitPrice;
      if (detail.discountedSalesPriceTaxExclusive !== undefined && detail.discountedSalesPriceTaxExclusive !== null) {
        netUnitPrice = Number(detail.discountedSalesPriceTaxExclusive);
      } else if (qty !== 0) {
        netUnitPrice = Math.round(itemNetExclusive / qty);
      }

      let itemDiscRate = 0;
      if (Math.abs(itemGrossForStats) > 0) {
        itemDiscRate = Math.max(0, signedItemDiscount / itemGrossForStats);
      }

      items.push({
        productId: pCode, // Fallback ID
        productCode: pCode,
        name: pName,
        quantity: qty,
        unitPrice: unitPrice, // 定価
        netUnitPrice: netUnitPrice, // 値引後税抜単価
        netAmount: itemNetExclusive, // 税抜純売上
        discountAmount: signedItemDiscount, // スマレジ公式値引額
        ...(taxDivision !== undefined ? { taxDivision } : {}),
        wasDiscounted: (totalItemDiscount > 0 || itemNetExclusive < itemGrossForStats),
        discountRate: itemDiscRate,
        category: pCategory
      });
    }
  }

  // Taxes
  const taxExclude = Number(sTx.taxExclude || 0) * multiplier;
  const taxInclude = Number(sTx.taxInclude || 0) * multiplier;
  const taxAmount = taxExclude + taxInclude;
  const taxInclusiveTotal = Number(sTx.total || 0) * multiplier;

  // Head-level discounts
  const headDiscount = (Number(sTx.subtotalDiscountPrice || 0) + Number(sTx.couponDiscount || 0) + Number(sTx.pointDiscount || 0)) * multiplier;
  const totalDiscountAmount = Math.max(sumSingleDiscount, Math.abs(headDiscount));

  // Determine Net Sales Tax-Excluded (税抜純売上)
  // Formula: 税込総支払額 (total) - 消費税額 (taxAmount)
  // or sum of itemNetExclusive
  let netSalesTaxExcluded = 0;
  if (taxInclusiveTotal !== 0) {
    netSalesTaxExcluded = taxInclusiveTotal - taxAmount;
  } else {
    netSalesTaxExcluded = sumNetExclusive || (totalSubtotal - totalDiscountAmount);
  }

  return {
    id: sTx.transactionHeadId, // unique tx ID
    storeId: storeId,
    date: new Date(sTx.transactionDateTime), // e.g. 2026-06-16T12:34:56+09:00
    items,
    totalAmount: netSalesTaxExcluded, // ★ 税抜純売上を基準値とする
    finalAmount: netSalesTaxExcluded, // ★ 税抜純売上
    grossAmount: totalSubtotal, // 定価税抜総額
    taxAmount: taxAmount, // 消費税額
    taxInclusiveAmount: taxInclusiveTotal, // 税込総支払額
    discount: totalDiscountAmount > 0 ? { type: 'amount', value: totalDiscountAmount } : null,
    paymentMethod: 'Cash', // Defaulting to Cash
    entryType: 'SALE'
  };
}


export type User = {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'employee';
};

export type Store = {
  id: string;
  name: string;
  email: string;
  userId: string;
  isAdmin?: boolean;
  isMaster?: boolean;
  categories?: string[];
}

export type AdminRole = {
  id: string; // This will be the user's UID
  name: string;
  email: string;
  role: 'admin';
}

export type Category = string;

export const defaultCategories = [
  '温惣菜',
  '冷惣菜',
  '弁当',
  'どんぶり',
  '揚げ物',
  'おこわ',
  '唐揚げ',
  'サラダ',
];

export type Material = {
  name: string;
  quantity: number;
}

export type Container = {
  name: string;
  quantity: number;
}

export type DailyProduction = {
  sun: number;
  mon: number;
  tue: number;
  wed: number;
  thu: number;
  fri: number;
  sat: number;
  holiday: number;
};

export type Product = {
  id: string;
  storeId: string;
  name: string;
  price: number;
  costPrice: number;
  productCode: string;
  category: string;
  pricePattern?: string;
  isFixedPrice?: boolean;
  materials?: Material[];
  containers?: Container[];
  dailyProductionSunny?: DailyProduction;
  dailyProductionRainy?: DailyProduction;
  isActive?: boolean;
};

export type ProductBox = {
  id: string; // The category string (e.g. "米飯")
  storeId: string;
  category: string;
  products: Product[];
  updatedAt: Date;
};

export type CartItem = {
  product: Product;
  quantity: number;
};

export type TransactionItem = {
  productId: string;
  productCode?: string;
  name: string;
  quantity: number;
  unitPrice: number; // 定価税抜単価（内税商品は税込単価）
  netUnitPrice?: number; // 値引後税抜単価
  netAmount?: number; // 値引後税抜売上合計（税抜純売上）
  discountAmount?: number; // スマレジ公式値引額（単品＋小計按分＋バンドル按分＋クーポン等）
  taxDivision?: string; // '0':内税, '1':外税, '2':非課税
  wasDiscounted: boolean;
  discountRate?: number;
  category?: string;
};

/** 
 * Transaction represents either a legacy sale or a "Stock Check" at a discount milestone.
 * For the new workflow, it stores the quantity of stock REMAINING when a discount starts.
 */
export type Transaction = {
  id: string;
  storeId: string;
  date: Date;
  items: TransactionItem[];
  totalAmount: number; // 税抜純売上
  grossAmount?: number; // 定価税抜総額
  taxAmount?: number; // 消費税額
  taxInclusiveAmount?: number; // 税込支払総額
  discount: {
    type: 'percentage' | 'amount';
    value: number;
  } | null;
  finalAmount: number;
  paymentMethod: 'Cash' | 'Credit Card' | 'E-Money' | 'QR Code' | 'Points';
  entryType?: 'SALE' | 'STOCK_CHECK';
};

export type DailyTransactionBox = {
  id: string; // YYYY-MM-DD
  storeId: string;
  date: Date;
  transactions: Transaction[];
};

export type WasteItem = {
  productId: string;
  productCode?: string;
  name: string;
  quantity: number;
  costPrice: number;
  unitPrice?: number;
};

export type WeatherType = 'sunny' | 'cloudy' | 'rainy' | 'snowy';

export type WasteEntry = {
  id: string;
  storeId: string;
  userId: string;
  date: Date;
  items: WasteItem[];
  totalWasteCost: number;
  weather?: WeatherType;
};

export type DailyWasteBox = {
  id: string; // YYYY-MM-DD
  storeId: string;
  date: Date;
  entries: WasteEntry[];
};

export type ProductionItem = {
  productId: string;
  productCode?: string;
  name: string;
  quantity: number;
  unitPrice?: number;
};

export type ProductionEntry = {
  id: string;
  storeId: string;
  userId: string;
  date: Date;
  items: ProductionItem[];
  totalProductionCount: number;
  entryType?: 'ADDITIONAL';
};

export type DailyAbcProductSummary = {
  id: string;
  name: string;
  code?: string;
  cat: string;
  price: number;
  cost: number;
  prod: number;
  reg: number;
  d20: number;
  d30: number;
  d40: number;
  waste: number;
  prodVal: number;
  prodCostVal: number;
  actualVal: number;
  regVal: number;
};

export type DailyAbcDayEntry = {
  dow: number; // 0(日)〜6(土), 7(祝)
  weather: WeatherType;
  items: DailyAbcProductSummary[];
};

export type MonthlyAbcBox = {
  id: string; // YYYY-MM
  storeId: string;
  month: string; // YYYY-MM
  updatedAt: string; // ISO string
  days: Record<string, DailyAbcDayEntry>; // key: YYYY-MM-DD
};

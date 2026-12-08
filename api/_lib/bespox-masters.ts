/**
 * ERP 主檔查詢介面 v0 的 ERP 端換算：客戶主檔、產品主檔 → 給選布平台的 JSON。
 *
 * 端點在 api/integrations/bespox/customers.ts 與 products.ts；這裡是純函式、不碰網路，方便單獨驗證。
 * 欄位命名與庫存介面合約一致：snake_case、時間為 ISO 8601 含時區。
 *
 * **只給列在這裡的欄位**（選布平台是對外系統，寧可少給、要用再開；2026-12-08 使用者核定範圍）：
 *   - 客戶：識別（系統編號、代碼）、名稱、國家、狀態、聯絡窗口。
 *     不給：負責人、公司／發票地址、傳真、統編與稅率、付款條件、交期、聯絡窗口的銀行帳戶
 *   - 產品：識別、皇加品名、類別、規格、顏色。
 *     不給：客戶品名與所屬客戶（哪個產品是哪家客戶的不外流）、進價、售價、各廠商胚布編號、
 *     入庫條碼前段、縮率實績、色樣編號與染整廠
 *
 * api/ 以獨立的 tsconfig 檢查、不認得 @/ 路徑，故此處以最小型別重寫，不 import 前端程式；
 * src/types/index.ts 的 Customer／Product／PRODUCT_CATEGORIES 改了，這裡要一起改。
 */
import { taipeiIso } from './bespox-inventory'

// ---------- ERP 快照裡的資料形狀（只列用得到的欄位） ----------

export interface CustomerContactRow {
  name: string
  title?: string
  email?: string
  phone?: string
  mobile?: string
  shippingAddress?: string
}

export interface CustomerRow {
  id: string
  code: string
  shortName: string
  country?: string
  fullNameCN: string
  fullNameEN: string
  contacts?: CustomerContactRow[]
  status?: string
}

export interface DigitalColorRow {
  lab?: { l: number; a: number; b: number }
  hex?: string
  cmyk?: { c: number; m: number; y: number; k: number }
}

export interface ColorRow {
  color: string
  lastUsedAt?: string
  digital?: DigitalColorRow
}

export interface MasterProductRow {
  id: string
  productCode: string
  productName: string
  categoryCode: string
  sortNo: string
  material: string
  greigeSpec: string
  finishedSpec: string
  colors?: ColorRow[]
  thicknessMm: number
  characteristics: string
  width: number
  widthSpec?: string
  widthTolerancePct: number
  weightGY: number
  weightTolerancePct: number
  weightMY: number
  originalRollStandardYard: number
}

// ---------- 回應的資料形狀 ----------

export interface CustomerItem {
  customer_id: string
  code: string
  short_name: string
  full_name_cn: string
  full_name_en: string
  country: string | null
  status: string
  contacts: {
    name: string
    title: string | null
    email: string | null
    phone: string | null
    mobile: string | null
    shipping_address: string | null
  }[]
}

export interface ProductItem {
  product_id: string
  product_code: string
  branch_no: string
  product_name: string
  category: { code: string; name_zh: string | null; name_en: string | null }
  material: string
  greige_spec: string
  finished_spec: string
  characteristics: string
  width_inch: number
  width_spec: string | null
  width_tolerance_pct: number
  weight_g_per_yard: number
  weight_g_per_meter: number
  weight_tolerance_pct: number
  thickness_mm: number
  original_roll_standard_yard: number
  colors: {
    color: string
    hex: string | null
    lab: { l: number; a: number; b: number } | null
    cmyk: { c: number; m: number; y: number; k: number } | null
    last_used_at: string | null
  }[]
}

export interface MasterResult<T> {
  generated_at: string
  /** 符合條件的總筆數（分頁前） */
  total: number
  items: T[]
}

/** 與 src/types/index.ts 的 PRODUCT_CATEGORIES 相同 */
const PRODUCT_CATEGORIES: Record<string, { zh: string; en: string }> = {
  '1': { zh: '緞布', en: 'Satin' },
  '2': { zh: '垂彈緞布／奎特', en: 'Stretch Satin & Crepe' },
  '3': { zh: '色紗', en: 'Yarn Dyed' },
  '4': { zh: '米卡多／山東綢', en: 'Mikado & Slub' },
  '5': { zh: '塔夫塔／裡布', en: 'Taffeta & Lining' },
  '6': { zh: '雪紡', en: 'Chiffon' },
  '7': { zh: '歐根紗', en: 'Organdy' },
  '8': { zh: '菱角網／六角網', en: 'Tulle' },
  '9': { zh: '硬網／彈網', en: 'Hard & Stretch Tulle' },
  '10': { zh: '變化網', en: 'Design Tulle' },
  '11': { zh: '拉西魯', en: 'Raschel' },
  '12': { zh: '緹花', en: 'Jacquards' },
  '13': { zh: '針織', en: 'Knit' },
  '14': { zh: '印花／壓摺', en: 'Printing & Crinkle' },
  '15': { zh: '環保系列產品／膚麗娟', en: 'Eco Friendly' },
  '16': { zh: '法國蕾絲', en: 'French Lace' },
  '17': { zh: '皇加300CM產品', en: 'RORICA 300CM' },
  '18': { zh: '繽紛系列', en: 'Fancy Fabric' },
  '19': { zh: '材料配件', en: 'Accessories' },
}

/** 主檔的舊資料未設定客戶狀態者視為 B level（src/types/index.ts） */
const DEFAULT_CUSTOMER_STATUS = 'B level'

const orNull = (v: string | undefined): string | null => (v == null || v.trim() === '' ? null : v)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** 快照裡的時間是 UTC（…Z）；對外一律轉成台北時間含時區，無法解析者回 null */
function toTaipei(v: string | undefined): string | null {
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : taipeiIso(d)
}

/** 關鍵字比對：不分大小寫、前後空白不計；任一欄位包含即算符合 */
function matches(keyword: string | undefined, fields: (string | undefined)[]): boolean {
  if (!keyword) return true
  const k = keyword.trim().toLowerCase()
  if (!k) return true
  return fields.some((f) => (f ?? '').toLowerCase().includes(k))
}

function page<T>(rows: T[], limit: number | undefined, offset: number): T[] {
  return limit == null ? rows.slice(offset) : rows.slice(offset, offset + limit)
}

export interface PageQuery {
  /** 不帶即回傳全部 */
  limit?: number
  offset: number
}

export interface CustomerQuery extends PageQuery {
  customerIds?: string[]
  codes?: string[]
  statuses?: string[]
  keyword?: string
}

export interface ProductQuery extends PageQuery {
  productIds?: string[]
  productCodes?: string[]
  categoryCodes?: string[]
  keyword?: string
}

const inSet = (values: string[] | undefined) => (values && values.length ? new Set(values) : undefined)

function toCustomerItem(c: CustomerRow): CustomerItem {
  return {
    customer_id: c.id,
    code: text(c.code),
    short_name: text(c.shortName),
    full_name_cn: text(c.fullNameCN),
    full_name_en: text(c.fullNameEN),
    country: orNull(c.country),
    status: c.status ?? DEFAULT_CUSTOMER_STATUS,
    contacts: (c.contacts ?? []).map((ct) => ({
      name: text(ct.name),
      title: orNull(ct.title),
      email: orNull(ct.email),
      phone: orNull(ct.phone),
      mobile: orNull(ct.mobile),
      shipping_address: orNull(ct.shippingAddress),
    })),
  }
}

/**
 * 產品的歷史色號在 ERP 裡是「顏色＋染整廠」一筆；選布平台只關心這個產品做過哪些顏色，
 * 故同一顏色合併成一筆：取最近使用的那筆時間，數位色值取最近一筆有登記的。
 */
function toColors(colors: ColorRow[] | undefined): ProductItem['colors'] {
  const byColor = new Map<string, { lastUsedAt?: string; digital?: DigitalColorRow; digitalAt?: string }>()
  ;(colors ?? []).forEach((c) => {
    const name = text(c.color).trim()
    if (!name) return
    const cur = byColor.get(name) ?? {}
    if (c.lastUsedAt && (!cur.lastUsedAt || c.lastUsedAt > cur.lastUsedAt)) cur.lastUsedAt = c.lastUsedAt
    const hasDigital = c.digital && (c.digital.hex || c.digital.lab || c.digital.cmyk)
    if (hasDigital && (!cur.digital || (c.lastUsedAt ?? '') > (cur.digitalAt ?? ''))) {
      cur.digital = c.digital
      cur.digitalAt = c.lastUsedAt ?? ''
    }
    byColor.set(name, cur)
  })
  return [...byColor.entries()].map(([color, v]) => ({
    color,
    hex: v.digital?.hex ?? null,
    lab: v.digital?.lab ?? null,
    cmyk: v.digital?.cmyk ?? null,
    last_used_at: toTaipei(v.lastUsedAt),
  }))
}

function toProductItem(p: MasterProductRow): ProductItem {
  const category = PRODUCT_CATEGORIES[p.categoryCode]
  return {
    product_id: p.id,
    product_code: text(p.productCode),
    branch_no: text(p.sortNo),
    product_name: text(p.productName),
    category: { code: text(p.categoryCode), name_zh: category?.zh ?? null, name_en: category?.en ?? null },
    material: text(p.material),
    greige_spec: text(p.greigeSpec),
    finished_spec: text(p.finishedSpec),
    characteristics: text(p.characteristics),
    width_inch: num(p.width),
    width_spec: orNull(p.widthSpec),
    width_tolerance_pct: num(p.widthTolerancePct),
    weight_g_per_yard: num(p.weightGY),
    weight_g_per_meter: num(p.weightMY),
    weight_tolerance_pct: num(p.weightTolerancePct),
    thickness_mm: num(p.thicknessMm),
    original_roll_standard_yard: num(p.originalRollStandardYard),
    colors: toColors(p.colors),
  }
}

/** 客戶主檔。條件之間為「且」，同一條件的多個值為「或」；查不到的編號直接省略、不回錯誤。 */
export function buildCustomers(customers: CustomerRow[], now: Date, query: CustomerQuery): MasterResult<CustomerItem> {
  const ids = inSet(query.customerIds)
  const codes = inSet(query.codes?.map((c) => c.toLowerCase()))
  const statuses = inSet(query.statuses)
  const rows = customers.filter(
    (c) =>
      (!ids || ids.has(c.id)) &&
      (!codes || codes.has(text(c.code).toLowerCase())) &&
      (!statuses || statuses.has(c.status ?? DEFAULT_CUSTOMER_STATUS)) &&
      matches(query.keyword, [c.code, c.shortName, c.fullNameCN, c.fullNameEN]),
  )
  return { generated_at: taipeiIso(now), total: rows.length, items: page(rows, query.limit, query.offset).map(toCustomerItem) }
}

/** 產品主檔。條件之間為「且」，同一條件的多個值為「或」；查不到的編號直接省略、不回錯誤。 */
export function buildProducts(products: MasterProductRow[], now: Date, query: ProductQuery): MasterResult<ProductItem> {
  const ids = inSet(query.productIds)
  const codes = inSet(query.productCodes)
  const categories = inSet(query.categoryCodes)
  const rows = products.filter(
    (p) =>
      (!ids || ids.has(p.id)) &&
      (!codes || codes.has(p.productCode)) &&
      (!categories || categories.has(p.categoryCode)) &&
      // 關鍵字不比對客戶品名：那一欄不對外，也不能讓人用搜尋反推
      matches(query.keyword, [p.productName, p.productCode, p.id]),
  )
  return { generated_at: taipeiIso(now), total: rows.length, items: page(rows, query.limit, query.offset).map(toProductItem) }
}

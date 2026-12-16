import dayjs, { type Dayjs } from 'dayjs'
import type { DocKey } from './permissions'
import { effectivePiStatus, piAutoVoidAt } from './pi'
import {
  draftApprovalState,
  effectivePurchaseOrderStatus,
  noticeItemShippedYard,
  packingNoticeApprovalState,
  shippingOrderNoticeIds,
} from './workflow'
import type {
  AbnormalNotice,
  DyeOrder,
  DyeRequest,
  GoodsReceipt,
  PackingNotice,
  ProformaInvoice,
  PurchaseOrder,
  SecondaryProcessingOrder,
  ShippingOrder,
} from '@/types'

/**
 * 儀表板「單據」視角（2026/12/16）。只算數字、不碰畫面。
 *
 * 單據本身只記了部分時間（建立、送簽、核准、生效、簽回…），沒有「每次狀態異動的時間」；
 * 通知中心的異動紀錄只留最近 200 筆，不能拿來算。所以：
 * - 「進入目前狀態的時間」用最貼近的欄位，沒有就退回建立日或單號裡的日期，並標記為估算；
 * - 「完成時間」也是推算：表1 取最後一張已完成表8 的出貨日，表2／表4／表5 取對應表6 的入庫日。
 *
 * 表7 布疋條碼是一卷一張的標籤，不是流程單據，不列入。
 */

export type FlowDoc = Exclude<DocKey, '表7'>

export const FLOW_DOCS: FlowDoc[] = ['PI', '表1', '表2', '表3', '表4', '表5', '表6', '表8', '表9']

export const FLOW_DOC_LABELS: Record<FlowDoc, string> = {
  PI: 'PI 單',
  表1: '表1 包裝通知單',
  表2: '表2 訂購單',
  表3: '表3 打色通知單',
  表4: '表4 染整單',
  表5: '表5 二次加工單',
  表6: '表6 入庫單',
  表8: '表8 出貨單',
  表9: '表9 異常通知單',
}

const ROUTES: Record<FlowDoc, string> = {
  PI: '/proforma-invoice',
  表1: '/packing-notice',
  表2: '/purchase-order',
  表3: '/dye-request',
  表4: '/dye-order',
  表5: '/secondary-processing',
  表6: '/goods-receipt',
  表8: '/shipping-order',
  表9: '/abnormal-notice',
}

/** 停留天數分段（天）：0–7、8–14、15–30、30 以上 */
export const AGE_BUCKETS = [
  { key: 'w1', label: '7 天內', max: 7 },
  { key: 'w2', label: '8–14 天', max: 14 },
  { key: 'm1', label: '15–30 天', max: 30 },
  { key: 'm1+', label: '30 天以上', max: Infinity },
] as const

/** 停留超過這麼多天就列入「卡關」清單 */
export const STUCK_DAYS = 14

/**
 * 「執行中」的狀態：生產、出貨本來就要好幾週，停得久不代表卡住，
 * 改看期限（逾期單據）判斷，不列入卡關清單。
 */
const IN_PROGRESS_STATES: Partial<Record<FlowDoc, string[]>> = {
  表1: ['生效'],
  表2: ['已簽回'],
  表4: ['生效'],
  表5: ['生效'],
}

export interface DocRow {
  doc: FlowDoc
  id: string
  to: string
  /** 畫面上的狀態；草稿已送簽者顯示「待簽核」，表2／PI 依時間推算的逾期狀態也算 */
  state: string
  open: boolean
  createdAt?: string
  /** 生效（或核准）時間；沒有這個階段的單據留空 */
  effectiveAt?: string
  /** 推算的完成時間 */
  completedAt?: string
  /** 期限：表1 交期、表2／表4／表5 期限、表8 出貨日、PI 報價有效期限 */
  dueAt?: string
  dueLabel?: string
  /** 進入目前狀態的時間 */
  since?: string
  sinceEstimated: boolean
  /** 停在這個狀態本來就正常（生產中、出貨中），不算卡關 */
  inProgress: boolean
  /** 所屬的表1（PI 可對到多張） */
  rootIds: string[]
  customerId?: string
  productKeys: string[]
  colors: string[]
}

export interface FlowDocsInput {
  proformaInvoices: ProformaInvoice[]
  packingNotices: PackingNotice[]
  purchaseOrders: PurchaseOrder[]
  dyeRequests: DyeRequest[]
  dyeOrders: DyeOrder[]
  secondaryProcessingOrders: SecondaryProcessingOrder[]
  goodsReceipts: GoodsReceipt[]
  shippingOrders: ShippingOrder[]
  abnormalNotices: AbnormalNotice[]
}

/** 單號裡的日期（ORD-20261212-903…），沒有就 undefined */
function idDate(id: string): string | undefined {
  const m = /(20\d{2})(\d{2})(\d{2})/.exec(id)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined
}

function latest(dates: (string | undefined)[]): string | undefined {
  return dates.filter((d): d is string => !!d).sort().at(-1)
}

/** 第一個有值的時間；用到第二個以後的退路就算估算 */
function pick(...dates: (string | undefined)[]): { since?: string; estimated: boolean } {
  const i = dates.findIndex((d) => !!d)
  return i < 0 ? { since: undefined, estimated: true } : { since: dates[i], estimated: i > 0 }
}

/** 最後一次退回的時間：退回後重新起算草稿停留時間 */
function lastRejection(doc: { rejections?: { at: string }[] }): string | undefined {
  return latest((doc.rejections ?? []).map((r) => r.at))
}

export function flowDocRows(input: FlowDocsInput): DocRow[] {
  const { proformaInvoices, packingNotices, purchaseOrders, dyeRequests, dyeOrders, secondaryProcessingOrders, goodsReceipts, shippingOrders, abnormalNotices } =
    input
  const noticeById = new Map(packingNotices.map((n) => [n.id, n]))
  const shippingById = new Map(shippingOrders.map((s) => [s.id, s]))
  const dyeById = new Map(dyeOrders.map((d) => [d.id, d]))
  const poById = new Map(purchaseOrders.map((p) => [p.id, p]))

  // 表2／表4／表5 的完成日：對應表6（已完成）最晚的入庫日
  const receiptDone = new Map<string, string>()
  for (const r of goodsReceipts) {
    if (r.status !== '已完成' || !r.relatedDocId) continue
    const cur = receiptDone.get(r.relatedDocId)
    if (!cur || r.receiptDate > cur) receiptDone.set(r.relatedDocId, r.receiptDate)
  }
  // 表1 的完成日：最後一張已完成表8 的出貨日
  const shippedDone = new Map<string, string>()
  for (const s of shippingOrders) {
    if (s.status !== '已完成') continue
    for (const nid of shippingOrderNoticeIds(s)) {
      const cur = shippedDone.get(nid)
      if (!cur || s.shipDate > cur) shippedDone.set(nid, s.shipDate)
    }
  }

  // 沒有自己客戶／產品欄位的單據，沿用所屬表1 的
  const rootInfo = (ids: string[]) => {
    const notices = ids.map((id) => noticeById.get(id)).filter((n): n is PackingNotice => !!n)
    return {
      customerId: notices[0]?.customerId,
      productKeys: [...new Set(notices.flatMap((n) => n.items.flatMap((i) => [i.productId ?? i.roricaProductName, i.roricaProductName])))],
      colors: [...new Set(notices.flatMap((n) => n.items.map((i) => i.color)))],
    }
  }
  const keysOf = (items: { productId?: string; roricaProductName?: string }[]) =>
    [...new Set(items.flatMap((i) => [i.productId, i.roricaProductName]).filter((k): k is string => !!k))]

  const rows: DocRow[] = []
  const base = (doc: FlowDoc, id: string) => ({ doc, id, to: `${ROUTES[doc]}/${id}` })

  for (const pi of proformaInvoices) {
    const state = effectivePiStatus(pi)
    const s =
      state === '待簽回'
        ? pick(pi.approvedAt, pi.createdAt)
        : state === '已簽回'
          ? pick(pi.signedBackAt, pi.approvedAt)
          : state === '已逾期'
            ? pick(pi.quoteValidUntil)
            : pick(lastRejection(pi as { rejections?: { at: string }[] }) ?? pi.createdAt)
    const rootIds = [...new Set(pi.packingNoticeIds ?? [])]
    rows.push({
      ...base('PI', pi.id),
      state,
      open: state !== '已轉換' && state !== '已作廢',
      createdAt: pi.createdAt,
      effectiveAt: pi.approvedAt,
      completedAt: state === '已轉換' ? (pi.convertedAt ?? pi.signedBackAt) : state === '已作廢' ? (pi.voidedAt ?? piAutoVoidAt(pi.createdAt).toISOString()) : undefined,
      dueAt: state === '待簽回' || state === '已逾期' ? pi.quoteValidUntil : undefined,
      dueLabel: '報價有效期限',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: false,
      rootIds,
      customerId: pi.customerId,
      productKeys: keysOf(pi.items),
      colors: [...new Set(pi.items.map((i) => i.color))],
    })
  }

  for (const n of packingNotices) {
    const approval = packingNoticeApprovalState(n)
    const state = n.status === '草稿' && approval === '待簽核' ? '待簽核' : n.status
    const s =
      state === '待簽核'
        ? pick(n.submittedAt, n.createdAt)
        : state === '生效'
          ? pick(n.effectiveAt, n.approvedAt, n.createdAt)
          : state === '草稿'
            ? pick(lastRejection(n) ?? n.createdAt)
            : pick(n.manualClose?.at, shippedDone.get(n.id))
    rows.push({
      ...base('表1', n.id),
      state,
      open: n.status !== '已完成',
      createdAt: n.createdAt,
      effectiveAt: n.effectiveAt ?? (n.status !== '草稿' ? n.approvedAt : undefined),
      completedAt: n.status === '已完成' ? (n.manualClose?.at ?? shippedDone.get(n.id)) : undefined,
      dueAt: n.status !== '已完成' ? n.expectedDeliveryAt : undefined,
      dueLabel: '交期',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: IN_PROGRESS_STATES.表1!.includes(state),
      rootIds: [n.id],
      customerId: n.customerId,
      productKeys: keysOf(n.items),
      colors: [...new Set(n.items.map((i) => i.color))],
    })
  }

  for (const po of purchaseOrders) {
    const eff = effectivePurchaseOrderStatus(po)
    const state = po.status === '草稿' && draftApprovalState(po) === '待簽核' ? '待簽核' : eff
    const sent = po.approvedAt ?? po.effectiveAt
    const s =
      state === '待簽核'
        ? pick(po.submittedAt, po.createdAt)
        : state === '待簽回' || state === '已逾期'
          ? pick(sent, po.createdAt)
          : state === '已簽回'
            ? pick(po.signedAt, sent, po.createdAt)
            : state === '草稿'
              ? pick(lastRejection(po) ?? po.createdAt)
              : pick(receiptDone.get(po.id))
    const root = rootInfo([po.parentId])
    // 胚布送染整：完成日看那張表4 的入庫
    const viaDye = dyeOrders.filter((d) => d.purchaseOrderId === po.id).map((d) => receiptDone.get(d.id))
    rows.push({
      ...base('表2', po.id),
      state,
      open: po.status !== '已完成',
      createdAt: po.createdAt,
      effectiveAt: sent,
      completedAt: po.status === '已完成' ? latest([receiptDone.get(po.id), ...viaDye]) : undefined,
      dueAt: po.status !== '已完成' ? po.dueDate : undefined,
      dueLabel: '期限',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: IN_PROGRESS_STATES.表2!.includes(state),
      rootIds: [po.parentId],
      customerId: root.customerId,
      productKeys: keysOf(po.items).length > 0 ? keysOf(po.items) : root.productKeys,
      colors: po.items.length > 0 ? [...new Set(po.items.map((i) => i.color))] : root.colors,
    })
  }

  for (const r of dyeRequests) {
    const lastSample = latest((r.colorSampleSubmissions ?? []).map((x) => x.submittedAt))
    const s = r.status === '色卡送樣確認' ? pick(lastSample, r.requestDate) : r.status === '已完成' ? pick(r.colorSampleConfirmedAt) : pick(r.requestDate)
    const root = rootInfo([r.parentId])
    rows.push({
      ...base('表3', r.id),
      state: r.status,
      open: r.status !== '已完成',
      createdAt: r.requestDate,
      effectiveAt: r.status !== '草稿' ? r.requestDate : undefined,
      completedAt: r.status === '已完成' ? r.colorSampleConfirmedAt : undefined,
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: false,
      rootIds: [r.parentId],
      customerId: root.customerId,
      productKeys: [...new Set([r.productId, ...root.productKeys])],
      colors: root.colors,
    })
  }

  for (const d of dyeOrders) {
    const state = d.status === '草稿' && draftApprovalState(d) === '待簽核' ? '待簽核' : d.status
    const root = rootInfo([d.parentId])
    const created = idDate(d.id) ?? noticeById.get(d.parentId)?.effectiveAt
    const s =
      state === '待簽核'
        ? pick(d.submittedAt, created)
        : state === '生效'
          ? pick(d.effectiveAt, d.approvedAt, created)
          : state === '草稿'
            ? pick(lastRejection(d), undefined, created)
            : pick(receiptDone.get(d.id))
    rows.push({
      ...base('表4', d.id),
      state,
      open: d.status !== '已完成',
      createdAt: created,
      effectiveAt: d.effectiveAt ?? d.approvedAt,
      completedAt: d.status === '已完成' ? receiptDone.get(d.id) : undefined,
      dueAt: d.status !== '已完成' ? d.dueDate : undefined,
      dueLabel: '期限',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: IN_PROGRESS_STATES.表4!.includes(state),
      rootIds: [d.parentId],
      customerId: root.customerId,
      productKeys: [...new Set([d.productId, d.productName, ...root.productKeys].filter((k): k is string => !!k))],
      colors: d.items.length > 0 ? [...new Set(d.items.map((i) => i.color))] : root.colors,
    })
  }

  for (const sp of secondaryProcessingOrders) {
    const s = sp.status === '生效' ? pick(sp.effectiveAt, sp.createdAt) : sp.status === '草稿' ? pick(sp.createdAt) : pick(receiptDone.get(sp.id))
    const root = rootInfo([sp.parentId])
    rows.push({
      ...base('表5', sp.id),
      state: sp.status,
      open: sp.status !== '已完成',
      createdAt: sp.createdAt,
      effectiveAt: sp.effectiveAt,
      completedAt: sp.status === '已完成' ? receiptDone.get(sp.id) : undefined,
      dueAt: sp.status !== '已完成' ? sp.dueDate : undefined,
      dueLabel: '期限',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: IN_PROGRESS_STATES.表5!.includes(sp.status),
      rootIds: [sp.parentId],
      customerId: sp.customerId ?? root.customerId,
      productKeys: keysOf(sp.items).length > 0 ? keysOf(sp.items) : root.productKeys,
      colors: sp.items.length > 0 ? [...new Set(sp.items.map((i) => i.color))] : root.colors,
    })
  }

  for (const g of goodsReceipts) {
    // 關聯單據的產品比表1 精準（同一張表1 可能有多個產品）
    const related = g.relatedDocId ? (poById.get(g.relatedDocId) ?? dyeById.get(g.relatedDocId)) : undefined
    const root = rootInfo([g.parentId])
    const relatedKeys = related
      ? 'items' in related && related.items.length > 0 && 'roricaProductName' in related.items[0]
        ? keysOf(related.items as { productId?: string; roricaProductName: string }[])
        : [(related as DyeOrder).productId, (related as DyeOrder).productName].filter((k): k is string => !!k)
      : []
    rows.push({
      ...base('表6', g.id),
      state: g.status,
      open: g.status !== '已完成',
      createdAt: g.receiptDate,
      completedAt: g.status === '已完成' ? g.receiptDate : undefined,
      since: g.receiptDate,
      sinceEstimated: g.status !== '草稿',
      inProgress: false,
      rootIds: [g.parentId],
      customerId: root.customerId,
      productKeys: relatedKeys.length > 0 ? relatedKeys : root.productKeys,
      colors: root.colors,
    })
  }

  for (const so of shippingOrders) {
    const rootIds = shippingOrderNoticeIds(so)
    const root = rootInfo(rootIds)
    // 表8 沒有建立時間（單號取自主表1），以主表1 生效日（還沒生效就用建立日）估算
    const root1 = noticeById.get(so.parentId)
    const created = root1?.effectiveAt ?? root1?.createdAt
    const s = so.status === '已完成' ? pick(so.shipDate) : pick(lastRejection(so), undefined, created)
    const own = so.items.map((i) => i.roricaProductName).filter((k): k is string => !!k)
    rows.push({
      ...base('表8', so.id),
      state: so.status,
      open: so.status !== '已完成',
      createdAt: created,
      completedAt: so.status === '已完成' ? so.shipDate : undefined,
      dueAt: so.status !== '已完成' ? so.shipDate : undefined,
      dueLabel: '出貨日',
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: false,
      rootIds,
      customerId: so.customerId,
      productKeys: [...new Set([...own, ...root.productKeys])],
      colors: [...new Set(so.items.map((i) => i.color).filter((c): c is string => !!c))],
    })
  }

  for (const a of abnormalNotices) {
    const s = a.status === '處理中' ? pick(a.approvedAt, a.createdAt) : a.status === '已完成' ? pick(a.completedAt) : pick(lastRejection(a) ?? a.createdAt)
    // 所屬表1：經由原出貨單，或染單／訂購單
    const via = a.shippingOrderId
      ? shippingById.get(a.shippingOrderId)?.parentId
      : a.dyeOrderId
        ? dyeById.get(a.dyeOrderId)?.parentId
        : a.purchaseOrderId
          ? poById.get(a.purchaseOrderId)?.parentId
          : undefined
    rows.push({
      ...base('表9', a.id),
      state: a.status,
      open: a.status !== '已完成',
      createdAt: a.createdAt,
      effectiveAt: a.approvedAt,
      completedAt: a.completedAt,
      since: s.since,
      sinceEstimated: s.estimated,
      inProgress: false,
      rootIds: via ? [via] : [],
      customerId: a.customerId,
      productKeys: [a.productId, a.productName].filter((k): k is string => !!k),
      colors: [a.color],
    })
  }

  return rows
}

export function daysSince(date: string | undefined, today: Dayjs = dayjs()): number | undefined {
  if (!date) return undefined
  return Math.max(0, today.startOf('day').diff(dayjs(date).startOf('day'), 'day'))
}

export function ageBucket(days: number): (typeof AGE_BUCKETS)[number]['key'] {
  return AGE_BUCKETS.find((b) => days <= b.max)!.key
}

/** 卡關：停留超過門檻、且不是本來就要跑很久的執行中狀態 */
export function isStuck(row: DocRow, today: Dayjs = dayjs()): boolean {
  const d = daysSince(row.since, today)
  return row.open && !row.inProgress && d != null && d > STUCK_DAYS
}

/** 逾期天數：未完成且期限已過；沒逾期回 undefined */
export function overdueDays(row: DocRow, today: Dayjs = dayjs()): number | undefined {
  if (!row.open || !row.dueAt) return undefined
  const d = today.startOf('day').diff(dayjs(row.dueAt).startOf('day'), 'day')
  return d > 0 ? d : undefined
}

/** 處理週期的定義：從哪個時間到哪個時間 */
export interface CycleDef {
  key: string
  doc: FlowDoc
  label: string
  start: (r: DocRow, raw: RawLookup) => string | undefined
  end: (r: DocRow, raw: RawLookup) => string | undefined
}

/** 週期要用到 DocRow 沒有的欄位（簽回時間、色卡確認時間），從原始單據查 */
export interface RawLookup {
  pi: Map<string, ProformaInvoice>
  po: Map<string, PurchaseOrder>
}

export function rawLookup(input: FlowDocsInput): RawLookup {
  return {
    pi: new Map(input.proformaInvoices.map((p) => [p.id, p])),
    po: new Map(input.purchaseOrders.map((p) => [p.id, p])),
  }
}

export const CYCLES: CycleDef[] = [
  { key: 'pi-sign', doc: 'PI', label: '建立 → 客戶簽回', start: (r) => r.createdAt, end: (r, raw) => raw.pi.get(r.id)?.signedBackAt },
  { key: 'n-approve', doc: '表1', label: '建立 → 生效', start: (r) => r.createdAt, end: (r) => r.effectiveAt },
  { key: 'n-ship', doc: '表1', label: '生效 → 出貨完成', start: (r) => r.effectiveAt, end: (r) => r.completedAt },
  { key: 'po-sign', doc: '表2', label: '送出 → 廠商簽回', start: (r) => r.effectiveAt ?? r.createdAt, end: (r, raw) => raw.po.get(r.id)?.signedAt },
  { key: 'po-done', doc: '表2', label: '送出 → 完成（入庫）', start: (r) => r.effectiveAt ?? r.createdAt, end: (r) => r.completedAt },
  { key: 'dr-done', doc: '表3', label: '送出 → 色卡確認', start: (r) => r.effectiveAt, end: (r) => r.completedAt },
  { key: 'do-done', doc: '表4', label: '生效 → 完成（入庫）', start: (r) => r.effectiveAt, end: (r) => r.completedAt },
  { key: 'sp-done', doc: '表5', label: '生效 → 完成（入庫）', start: (r) => r.effectiveAt, end: (r) => r.completedAt },
  { key: 'ab-done', doc: '表9', label: '受理 → 完成', start: (r) => r.createdAt, end: (r) => r.completedAt },
]

export interface CycleStat {
  def: CycleDef
  count: number
  avg?: number
  median?: number
  longest?: { id: string; to: string; days: number }
}

/** 週期：結束時間落在期間內的單據才算（例如「這段期間完成的表4，平均花了幾天」） */
export function cycleStats(rows: DocRow[], raw: RawLookup, from: Dayjs, to: Dayjs): CycleStat[] {
  return CYCLES.map((def) => {
    const samples: { id: string; to: string; days: number }[] = []
    for (const r of rows) {
      if (r.doc !== def.doc) continue
      const s = def.start(r, raw)
      const e = def.end(r, raw)
      if (!s || !e) continue
      const end = dayjs(e)
      if (end.isBefore(from) || !end.isBefore(to)) continue
      const days = Math.max(0, end.startOf('day').diff(dayjs(s).startOf('day'), 'day'))
      samples.push({ id: r.id, to: r.to, days })
    }
    if (samples.length === 0) return { def, count: 0 }
    const sorted = samples.map((x) => x.days).sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return {
      def,
      count: samples.length,
      avg: sorted.reduce((a, b) => a + b, 0) / sorted.length,
      median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
      longest: samples.reduce((a, b) => (b.days > a.days ? b : a)),
    }
  })
}

/** 表1 出貨進度：已出貨 ÷ 下單量（0–1） */
export function noticeShippedRatio(n: PackingNotice, shippingOrders: ShippingOrder[]): number {
  const ordered = n.items.reduce((s, i) => s + i.yard, 0)
  if (ordered <= 0) return 0
  const shipped = n.items.reduce((s, i) => s + Math.min(i.yard, noticeItemShippedYard(n.id, i, shippingOrders)), 0)
  return Math.min(1, shipped / ordered)
}

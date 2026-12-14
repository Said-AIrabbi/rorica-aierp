import dayjs from 'dayjs'
import { isNoticeItemFullyShipped, noticeItemScheduledYard, noticeItemShippedYard } from './workflow'
import type { DyeOrder, PackingNotice, PurchaseOrder, SecondaryProcessingOrder, ShippingOrder } from '@/types'

/**
 * 儀表板的「已訂未出」與「生產中」（2026/12/14，主文件決策199）。只算數字、不碰畫面。
 *
 * 兩者都是「現在」的狀態，和庫存一樣不受期間篩選影響。
 * 產品鍵與出貨明細相同：有產品分支（productId）用分支，沒有才退回皇加品名。
 */

/** 表1 一列明細還沒出完的量 */
export interface OpenOrderLine {
  noticeId: string
  itemId: string
  customerId: string
  productKey: string
  productName: string
  color: string
  /** 下單量（Y） */
  orderedYard: number
  /** 已出貨（已完成的表8） */
  shippedYard: number
  /** 已排上表8（草稿或已建立）但還沒出 */
  scheduledYard: number
  /** 還沒排上任何表8 */
  unscheduledYard: number
  /** 未出合計＝已排未出＋未排 */
  remainingYard: number
  /** 表1 交期 */
  dueDate: string
}

/**
 * 已訂未出：只算「生效」的表1（草稿、待簽核還沒核准；已完成含管理層手動結案）。
 * 每列未出＝下單量－已出貨；已出完（含容許誤差，決策163）的列不算。
 * 已排／未排沿用表8 的剩餘未排量算法（決策163）。
 */
export function openOrderLines(notices: PackingNotice[], shippingOrders: ShippingOrder[]): OpenOrderLine[] {
  const lines: OpenOrderLine[] = []
  for (const notice of notices) {
    if (notice.status !== '生效') continue
    for (const item of notice.items) {
      if (isNoticeItemFullyShipped(notice.id, item, notice.tolerance, shippingOrders)) continue
      const shipped = noticeItemShippedYard(notice.id, item, shippingOrders)
      const remaining = Math.max(0, item.yard - shipped)
      if (remaining <= 1e-6) continue
      const scheduledOnly = Math.max(0, noticeItemScheduledYard(notice.id, item, shippingOrders) - shipped)
      const scheduled = Math.min(remaining, scheduledOnly)
      lines.push({
        noticeId: notice.id,
        itemId: item.id,
        customerId: notice.customerId,
        productKey: item.productId ?? item.roricaProductName,
        productName: item.roricaProductName,
        color: item.color,
        orderedYard: item.yard,
        shippedYard: shipped,
        scheduledYard: scheduled,
        unscheduledYard: remaining - scheduled,
        remainingYard: remaining,
        dueDate: notice.expectedDeliveryAt,
      })
    }
  }
  return lines
}

/** 未出量合計 */
export function openOrderTotals(lines: OpenOrderLine[]) {
  return lines.reduce(
    (t, l) => ({
      remaining: t.remaining + l.remainingYard,
      scheduled: t.scheduled + l.scheduledYard,
      unscheduled: t.unscheduled + l.unscheduledYard,
    }),
    { remaining: 0, scheduled: 0, unscheduled: 0 },
  )
}

/** 交期距今天數：負數為已逾期 */
export function daysUntil(date: string, today = dayjs()): number {
  return dayjs(date).startOf('day').diff(today.startOf('day'), 'day')
}

/** 生產中的一筆：還沒入庫、將來會變成成品庫存的量 */
export interface InProductionLine {
  source: '表2' | '表4' | '表5'
  docId: string
  productKey: string
  productName: string
  color: string
  yard: number
}

/**
 * 生產中＝還沒入庫的成品：
 * - 表2 成品訂單：已送出、還沒完成（待簽回／已簽回／已逾期）的明細數量
 * - 表4 染整單：生效中的明細成品數量
 * - 表5 二次加工單：生效中的明細數量
 * 表2 胚布訂單不算：胚布本身不是成品，送染的部分會由表4 計入，避免重複。
 */
export function inProductionLines(
  purchaseOrders: PurchaseOrder[],
  dyeOrders: DyeOrder[],
  secondaryOrders: SecondaryProcessingOrder[],
): InProductionLine[] {
  const lines: InProductionLine[] = []
  for (const po of purchaseOrders) {
    if (po.type !== '成品' || po.status === '草稿' || po.status === '已完成') continue
    for (const item of po.items) {
      lines.push({
        source: '表2',
        docId: po.id,
        productKey: item.productId ?? item.roricaProductName,
        productName: item.roricaProductName,
        color: item.color,
        yard: item.yard,
      })
    }
  }
  for (const dye of dyeOrders) {
    if (dye.status !== '生效') continue
    for (const item of dye.items) {
      lines.push({
        source: '表4',
        docId: dye.id,
        productKey: dye.productId ?? dye.productName,
        productName: dye.productName,
        color: item.color,
        yard: item.finishedQty,
      })
    }
  }
  for (const sp of secondaryOrders) {
    if (sp.status !== '生效') continue
    for (const item of sp.items) {
      lines.push({
        source: '表5',
        docId: sp.id,
        productKey: item.productId ?? item.roricaProductName,
        productName: item.roricaProductName,
        color: item.color,
        yard: item.yard,
      })
    }
  }
  return lines
}

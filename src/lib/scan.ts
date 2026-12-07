import { rollYard } from '@/lib/inventory'
import type { FabricLabel, ShippingOrderItem } from '@/types'

/**
 * 掃描槍輸入的整理：掃描槍是鍵盤模式，輸入法在全形或小寫時字元會跑掉，
 * 這裡轉回半形、去掉空白、統一大寫，再拿去比對入庫條碼。
 */
export function normalizeScan(raw: string): string {
  return raw.normalize('NFKC').replace(/\s+/g, '').toUpperCase()
}

/** 依掃到的字串找布卷：比對入庫條碼，不分大小寫 */
export function findLabelByScan(labels: FabricLabel[], raw: string): FabricLabel | undefined {
  const code = normalizeScan(raw)
  if (!code) return undefined
  return labels.find((l) => l.rollCode.toUpperCase() === code)
}

export type ShippingScanResult =
  | { ok: true; row: number; label: FabricLabel }
  | { ok: false; message: string }

/**
 * 表8 掃條碼加入布卷：決定這一卷該放進哪一列明細，放不進去時回報原因。
 * 規則比下拉選單嚴：品名或顏色不符的捲一律不收（下拉選單仍可手動挑）。
 * 同品名同色有多列時（訂貨入庫的出貨單是一卷一列），先找還沒挑捲、數量剛好等於這一卷長度的那一列；
 * 沒有再放進第一列「還沒挑足數量」的；都挑足就不再自動加。
 */
export function resolveShippingScan(input: {
  raw: string
  labels: FabricLabel[]
  items: ShippingOrderItem[]
  rollDraft: string[][]
  /** 這一卷放進這一列時，是否被其他表1 的預留鎖住 */
  heldBy: (item: ShippingOrderItem, rollCode: string) => string | undefined
}): ShippingScanResult {
  const code = normalizeScan(input.raw)
  if (!code) return { ok: false, message: '沒有讀到條碼，請再掃一次' }
  const label = findLabelByScan(input.labels, code)
  if (!label) return { ok: false, message: `查無入庫條碼 ${code}` }

  const usedRow = input.rollDraft.findIndex((codes) => codes.includes(label.rollCode))
  if (usedRow !== -1) return { ok: false, message: `${label.rollCode} 已經在本單第 ${usedRow + 1} 列` }

  if (label.status === '已完成' || label.status === '已終止' || label.status === '瑕疵／報廢') {
    return { ok: false, message: `${label.rollCode} 狀態為「${label.status}」，不可出貨` }
  }

  const rows = input.items
    .map((item, row) => ({ item, row }))
    .filter(({ item }) => item.roricaProductName === label.productName && item.color === label.color)
  if (rows.length === 0) {
    return {
      ok: false,
      message: `${label.rollCode} 是 ${label.productName}／${label.color}，本單沒有這個品名和顏色的明細`,
    }
  }

  const pickedYard = (row: number) =>
    (input.rollDraft[row] ?? []).reduce((sum, c) => {
      const picked = input.labels.find((l) => l.rollCode === c)
      return sum + (picked ? rollYard(picked) : 0)
    }, 0)
  const open = rows.filter(({ item, row }) => pickedYard(row) < item.yard)
  const scannedYard = rollYard(label)
  const target =
    open.find(({ item, row }) => (input.rollDraft[row] ?? []).length === 0 && Math.abs(item.yard - scannedYard) < 0.01) ?? open[0]
  if (!target) {
    return {
      ok: false,
      message: `${label.rollCode} 對應的第 ${rows.map((r) => r.row + 1).join('、')} 列已挑足數量；要再加入請用該列的下拉選單`,
    }
  }

  const noticeId = input.heldBy(target.item, label.rollCode)
  if (noticeId) return { ok: false, message: `${label.rollCode} 已預留給其他表1（${noticeId}），不可出貨` }

  return { ok: true, row: target.row, label }
}

import dayjs, { type Dayjs } from 'dayjs'
import type { FabricLabel, StockReservation } from '@/types'
import { meterToYard } from '@/lib/units'

/**
 * 布卷長度換算成碼。布卷以實測單位記錄（Yard 或 Meter），需求量與預留量一律以碼計，
 * 比較、加總前都要先換算——否則以公尺入庫的布卷會被少算約 9%，配貨時多配一捲。
 */
export function rollYard(roll: Pick<FabricLabel, 'length' | 'unit'>): number {
  return roll.unit === 'Meter' ? meterToYard(roll.length) : roll.length
}

/** 庫存預留時效：逾期自動釋放 */
export const STOCK_RESERVATION_DAYS = 14

/** 接疋判斷基準：零星捲加總需等於原疋標準尺寸整數倍，最多幾捲（幾次接合） */
export const MAX_SPLICING_ROLLS = 3

export function reservationExpiresAt(createdAt: string | Date | Dayjs) {
  return dayjs(createdAt).add(STOCK_RESERVATION_DAYS, 'day')
}

/** 庫存預留是否已逾 14 天效期未出貨 */
export function isReservationExpired(
  reservation: Pick<StockReservation, 'status' | 'expiresAt' | 'pendingEffective'>,
): boolean {
  if (reservation.status !== '預留中') return false
  // 表1 還沒生效：效期尚未起算，不會逾期
  if (reservation.pendingEffective) return false
  return dayjs().isAfter(dayjs(reservation.expiresAt))
}

/** 顯示用「有效狀態」：逾期未出貨的預留，畫面上呈現為已釋放（時效到自動釋放，不允許人工強制超賣覆蓋） */
export function effectiveReservationStatus(reservation: Pick<StockReservation, 'status' | 'expiresAt' | 'pendingEffective'>): StockReservation['status'] {
  return isReservationExpired(reservation) ? '已釋放' : reservation.status
}

/** 出完後仍保留剩料的預留（決策170）：已轉出貨、表1 尚未結案也未手動釋放 */
export function isReservationHolding(reservation: Pick<StockReservation, 'status' | 'holding'>): boolean {
  return reservation.status === '已轉出貨' && Boolean(reservation.holding)
}

/** 這筆預留是否仍鎖著它的布卷：有效（未釋放、未逾期）的預留中，或出完後的剩料保留 */
export function isReservationLocking(reservation: Pick<StockReservation, 'status' | 'expiresAt' | 'holding' | 'pendingEffective'>): boolean {
  return effectiveReservationStatus(reservation) === '預留中' || isReservationHolding(reservation)
}

/** 該布卷條碼目前是否被某張表1 鎖住（決策170 起含出完後的剩料保留） */
export function isRollReserved(rollCode: string, reservations: StockReservation[]): boolean {
  return reservations.some((r) => r.rollCodes.includes(rollCode) && isReservationLocking(r))
}

/** 鎖住這捲的表1 單號（決策170），沒有則 undefined */
export function rollReservedFor(rollCode: string, reservations: StockReservation[]): string | undefined {
  return reservations.find((r) => r.rollCodes.includes(rollCode) && isReservationLocking(r))?.packingNoticeId
}

/** 布卷顯示用狀態（決策170）：在庫但被某張表1 鎖住者顯示「預留中」 */
export function rollDisplayStatus(label: Pick<FabricLabel, 'status' | 'reservedFor'>): string {
  return label.status === '在庫' && label.reservedFor ? '預留中' : label.status
}

/** 可用庫存＝實際庫存（已建立、未使用）－已預留未出貨的布卷 */
/**
 * 可用庫存布卷：需求端帶有產品編號時，只比對同一個產品分支的布卷
 * （同品名不同規格分支不可互相沖抵）；未帶產品編號（全新品項或舊資料）才退回以品名比對。
 */
export function availableFabricLabels(
  productName: string,
  color: string,
  labels: FabricLabel[],
  reservations: StockReservation[],
  productId?: string,
): FabricLabel[] {
  return labels.filter((l) => {
    const sameProduct = productId && l.productId ? l.productId === productId : l.productName === productName
    return sameProduct && l.color === color && l.status === '在庫' && !isRollReserved(l.rollCode, reservations)
  })
}

export function availableQuantity(
  productName: string,
  color: string,
  labels: FabricLabel[],
  reservations: StockReservation[],
): number {
  return availableFabricLabels(productName, color, labels, reservations).reduce((sum, l) => sum + rollYard(l), 0)
}

export interface SplicingCombination {
  rolls: FabricLabel[]
  totalLength: number
}

/**
 * 接疋拼接組合建議：判斷基準為零星捲加總「等於原疋標準尺寸的整數倍」，最多 3 捲（2 次接合），
 * 因為湊出剛好整疋，天生無耗損。湊不出整數倍時回傳 null——依 PRD 決策5，此時不接疋，
 * 改為整捲＋裁切分開出貨（見 allocateWholeRolls），裁剩的零碼布留庫存等待下次湊單。
 * 本函式僅提供「建議」，是否採用由人工最終確認（PRD 決策1），不直接建立庫存預留。
 */
export function suggestSplicingCombination(
  requiredQty: number,
  availableRolls: FabricLabel[],
  standardSize: number,
): SplicingCombination | null {
  if (!(standardSize > 0)) return null
  const sorted = [...availableRolls].sort((a, b) => rollYard(a) - rollYard(b))
  let best: SplicingCombination | null = null

  function combinations(start: number, chosen: FabricLabel[]) {
    if (chosen.length > 0) {
      const totalLength = Number(chosen.reduce((sum, r) => sum + rollYard(r), 0).toFixed(2))
      // 需同時滿足：足夠出貨、且剛好落在原疋標準尺寸的整數倍上（無耗損）
      if (totalLength >= requiredQty && isMultipleOf(totalLength, standardSize)) {
        if (!best || totalLength < best.totalLength) best = { rolls: [...chosen], totalLength }
      }
    }
    if (chosen.length >= MAX_SPLICING_ROLLS) return
    for (let i = start; i < sorted.length; i += 1) {
      chosen.push(sorted[i])
      combinations(i + 1, chosen)
      chosen.pop()
    }
  }

  combinations(0, [])
  return best
}

/**
 * 自訂拼接組合的檢核（生管自己挑捲時用）。
 *
 * 分兩種：**擋下**的是做不出來的組合（沒選、總量不足出不了貨）；
 * **提醒**的是做得出來但生管要自己承擔後果的（超過 3 捲＝接合次數變多、
 * 湊不到整疋＝會產生裁剩的零碼布）。
 *
 * 提醒不卡控——系統的自動建議只找「剛好整疋、最多 3 捲」那種無耗損組合，
 * 但現場常有系統算不到的考量（同批染缸、同一支布的前後段、客戶指定捲號），
 * 生管知道自己在做什麼，規則不該把人擋死。比照決策22 的「出警示不卡控」慣例。
 */
export interface SplicingCheck {
  /** 有值即不可執行 */
  errors: string[]
  /** 可執行，但要讓生管看到後果 */
  warnings: string[]
  totalLength: number
}

export function checkCustomSplicing(
  rolls: FabricLabel[],
  requiredQty: number,
  standardSize: number,
): SplicingCheck {
  const errors: string[] = []
  const warnings: string[] = []
  const totalLength = Number(rolls.reduce((sum, r) => sum + rollYard(r), 0).toFixed(2))

  if (rolls.length === 0) errors.push('請至少選擇一捲布')
  if (rolls.length > 0 && totalLength < requiredQty) {
    errors.push(
      `選取的 ${rolls.length} 捲合計 ${totalLength} 碼，不足需求量 ${requiredQty} 碼，無法出貨`,
    )
  }

  if (rolls.length > MAX_SPLICING_ROLLS) {
    warnings.push(
      `已選 ${rolls.length} 捲（${rolls.length - 1} 次接合），超過系統建議的 ${MAX_SPLICING_ROLLS} 捲上限`,
    )
  }
  if (standardSize > 0 && rolls.length > 0 && !isMultipleOf(totalLength, standardSize)) {
    const leftover = Number((totalLength - requiredQty).toFixed(2))
    warnings.push(
      `合計 ${totalLength} 碼不是原疋標準尺寸 ${standardSize} 碼的整數倍` +
        (leftover > 0 ? `，出貨後將裁剩約 ${leftover} 碼零碼布` : ''),
    )
  }

  return { errors, warnings, totalLength }
}

/**
 * 這個組合是不是剛好落在整疋上（無耗損）。
 * 畫面要用它區分兩種拼接建議：湊得出整疋的、與湊不出而以整捲＋裁切配的。
 */
export function isExactMultipleOfStandard(totalLength: number, standardSize: number): boolean {
  if (!(standardSize > 0)) return false
  return isMultipleOf(totalLength, standardSize)
}

/** 浮點長度的整數倍判斷：容許 0.01 碼的誤差，避免 50.0 + 50.0 !== 100 這類浮點誤差誤判 */
function isMultipleOf(total: number, unit: number): boolean {
  const ratio = total / unit
  return Math.abs(ratio - Math.round(ratio)) < 0.0001 && Math.round(ratio) >= 1
}

/**
 * 不接疋時的整捲配貨：可用庫存（實際庫存－已預留未出貨）是以加總計算的，
 * 故只要總量足夠即可出貨——取整捲直到覆蓋需求量，最後一捲不足整支時於出貨時裁切，
 * 裁剩的零碼布留庫存等待下次湊單（PRD 決策5）。總量不足則回傳 null，該筆明細走無現貨路徑。
 */
export function allocateWholeRolls(requiredQty: number, availableRolls: FabricLabel[]): FabricLabel[] | null {
  // 由大到小取用，讓需要裁切的捲數降到最低
  const sorted = [...availableRolls].sort((a, b) => rollYard(b) - rollYard(a))
  const chosen: FabricLabel[] = []
  let total = 0
  for (const roll of sorted) {
    if (total >= requiredQty) break
    chosen.push(roll)
    total += rollYard(roll)
  }
  return total >= requiredQty ? chosen : null
}

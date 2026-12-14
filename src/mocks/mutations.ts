import dayjs from 'dayjs'
import { yardToMeter, yardWeightToMeterWeight } from '@/lib/units'
import { COLOR_RATIO_MAX, MARKING_SHAPES, PI_CURRENCIES } from '@/types'
import {
  allocateWholeRolls,
  availableFabricLabels,
  checkCustomSplicing,
  rollYard,
  isReservationHolding,
  isReservationLocking,
  isRollReserved,
  rollReservedFor,
  reservationExpiresAt,
  suggestSplicingCombination,
} from '@/lib/inventory'
import {
  distinctPoNos,
  piItemsForNotice,
  canConvertPi,
  effectivePiStatus,
  isPiOnManualHold,
  piOverwriteRule,
  piQuantityItems,
  piQuoteValidUntil,
} from '@/lib/pi'
import { activeBankAccounts, defaultBankAccountFor, resolvePiBankAccount } from '@/lib/company'
import {
  buildSecondaryProcessingPackaging,
  DEFAULT_SHRINKAGE_PCT,
  defaultRollYard,
  draftApprovalState,
  goodsReceiptShrinkageRate,
  inDyeQtyFromShrinkage,
  purchaseItemDyePlan,
  recommendedShrinkage,
  shrinkagePctOf,
  ABNORMAL_CLAIM_MONTHS,
  effectivePurchaseOrderStatus,
  isNoticeItemFullyShipped,
  isPackingNoticeFullyShipped,
  isWithinAbnormalClaimWindow,
  normalizeAddress,
  noticeItemRemainingYard,
  noticeItemScheduleCap,
  noticeItemScheduledYard,
  noticeItemShippedYard,
  abnormalCloseBlockers,
  abnormalFamily,
  shippingItemNoticeId,
  shippingOrderNoticeIds,
  sameMarkings,
  dyeItemNoticeId,
  dyeOrderNoticeIds,
  purchaseItemNoticeId,
  purchaseOrderDyeOrders,
  purchaseOrderItemSourceId,
  purchaseOrderNoticeIds,
  purchaseOrderReceipts,
  receiptNoticeItems,
  packingNoticeApprovalState,
  packingNoticeLocks,
  vendorGreigeCodeOf,
} from '@/lib/workflow'
import {
  assertCanAct,
  assertCanMaintainMaster,
  assertCanReleaseReservation,
  EXCLUDABLE_MASTERS,
  MASTER_LABELS,
  canDoActionByRoles,
  canMaintainMasterByRoles,
  canSeeFieldGroup,
  canSeeFieldGroupByRoles,
  type DocAction,
  type DocKey,
  type FieldGroup,
  type MasterKey,
} from '@/lib/permissions'
import { validateDigitalColor } from '@/lib/digital-color'
import { hasSampleCode } from '@/lib/colors'
import { getCurrentAccount, requireCurrentAccount } from './session'
import { markDocumentEventsRead, recordDocumentChanges } from './document-events'
import type {
  DigitalColor,
  DocumentWithdrawal,
  AbnormalHandling,
  AbnormalNotice,
  Account,
  ActualReceiptComparison,
  CompanyBankAccount,
  CompanyProfile,
  Customer,
  CustomerContact,
  DyeOrder,
  DyeOrderItem,
  DyeRequest,
  FabricLabel,
  GoodsReceipt,
  GoodsReceiptRoll,
  PackingNotice,
  PackingNoticeItem,
  PackingNoticeMarking,
  PiCurrency,
  Product,
  ShrinkageRecord,
  ProformaInvoice,
  ProformaInvoiceItem,
  PurchaseOrder,
  PurchaseOrderItem,
  SecondaryProcessingItem,
  SecondaryProcessingOrder,
  ReturnedRoll,
  SplicingSuggestion,
  Vendor,
  ShippingOrder,
  ShippingOrderItem,
  StockReservation,
} from '@/types'
import {
  abnormalNotices,
  accounts,
  customers,
  dyeOrders,
  dyeRequests,
  fabricLabels,
  goodsReceipts,
  packingNotices,
  persistSessionSnapshot,
  products,
  companyProfile,
  proformaInvoices,
  purchaseOrders,
  resolveProduct,
  primaryContactPhone,
  receiptSourceVendorId,
  secondaryProcessingOrders,
  shippingOrders,
  splicingSuggestions,
  stockReservations,
  vendors,
} from './data'

/**
 * Prototype 用的假網路延遲；所有 mutation 皆以此函式回傳結果，
 * 故在此統一寫入本次瀏覽分頁的 sessionStorage 暫存快照（見 data.ts），
 * 讓使用者可連貫測試表1→表8整條流程且重新整理頁面不掉資料，分頁關閉後則自動清除、不污染預設模擬資料。
 */
function delay<T>(value: T, ms = 300): Promise<T> {
  // 先比對異動、再存檔：通知本身也是快照的一部分，順序反過來會慢一拍才同步出去
  recordDocumentChanges()
  persistSessionSnapshot()
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

/**
 * 把通知標成已讀（記錄到目前帳號的已讀時間點）。
 * 走 mutation 而非純前端狀態，是因為已讀要跟著資料走——換一台裝置不該又看到同一批紅點。
 */
export function markNotificationsRead(): Promise<void> {
  const account = requireCurrentAccount()
  markDocumentEventsRead(account.id)
  return delay(undefined, 0)
}

/**
 * 撤回草稿的共同前置（主文件決策132）：權限、原因、紀錄。
 *
 * 三件事都比照現有的退回（決策二：比照現有退回）——原因必填、歷次不覆蓋、不設次數上限。
 * 原因必填的理由在撤回上和退回一樣重要，只是讀的人不同：
 * 退回是給對方看「你哪裡要改」，撤回是給**日後的自己與稽核**看「這張單為什麼送出去又收回來」。
 * 單據已經對外送出過，少了這一行就只剩一個無法解釋的狀態跳躍。
 */
function buildWithdrawal(doc: DocKey, reason: string): DocumentWithdrawal {
  const account = requireCurrentAccount()
  assertCanAct(account, doc, '撤回草稿')
  const trimmed = reason.trim()
  if (!trimmed) throw new Error('撤回原因必填——單據已經送出過，沒有原因就只剩一個無法解釋的狀態跳躍')
  return { at: new Date().toISOString(), byAccountId: account.id, reason: trimmed }
}

function pad(n: number, len = 3) {
  return String(n).padStart(len, '0')
}

// ---------- 表1 包裝通知單 ----------

/** 明細輸入：既有列帶 id（沿用不重編），新增列不帶 id */
export type PackingNoticeItemInput = Omit<PackingNoticeItem, 'id' | 'meter'> & { id?: string }

export interface PackingNoticeInput {
  /** 客戶名稱：文字輸入，符合既有客戶簡稱/全稱則沿用，否則自動建立新客戶主檔並給予編號 */
  customerName: string
  customerOrderNo: string
  expectedDeliveryAt: string
  sampleQty: number
  sampleQtyNote?: string
  shipMethod: PackingNotice['shipMethod']
  shipMethodNote?: string
  labelTypes: PackingNotice['labelTypes']
  packagingType: PackingNotice['packagingType']
  tolerance: PackingNotice['tolerance']
  items: PackingNoticeItemInput[]
  /** 明細數量的輸入單位基準（Yard／Meter），供畫面與列印比照建單時的呈現 */
  itemUnit?: 'Yard' | 'Meter'
  /** 明細單價的幣別（決策143）：僅直接建立的表1 採用；由 PI 轉來者一律沿用 PI 幣別 */
  currency?: PiCurrency
  allowSplicing?: boolean
  markings: PackingNoticeMarking[]
  embossing: PackingNotice['embossing']
  edgeCut: boolean
}

/**
 * 明細建構：**既有列一律沿用原本的明細 id**。
 * 下游（表4 的 sourceItemId、庫存預留的 packingNoticeItemId、表8 的 sourceItemId）都以此 id 對位，
 * 若每次存檔都重新編號，使用者刪掉中間一列後，L2 就會變成原本 L3 的品項，下游會悄悄對到別的東西。
 * 新增的列才給新號，且流水號接在目前最大值之後，不與既有列重號。
 */
function buildItems(id: string, items: PackingNoticeItemInput[]): PackingNoticeItem[] {
  let maxSeq = items.reduce((max, item) => {
    const seq = Number(/-L(\d+)$/.exec(item.id ?? '')?.[1] ?? 0)
    return seq > max ? seq : max
  }, 0)
  items.forEach((item, i) => {
    if (item.unitPrice != null && (!Number.isFinite(item.unitPrice) || item.unitPrice < 0)) {
      throw new Error(`第 ${i + 1} 項的單價需為 0 以上的數字`)
    }
  })
  return items.map((item) => ({
    ...item,
    id: item.id ?? `${id}-L${(maxSeq += 1)}`,
    meter: Number(yardToMeter(item.yard).toFixed(1)),
    // 彩條：空字串不存，最多 3 組（客人指定1～3）
    colorRatios: (item.colorRatios ?? []).map((v) => v.trim()).filter(Boolean).slice(0, COLOR_RATIO_MAX),
  }))
}

/**
 * 看不到售價的帳號存檔時，保留各列原本的單價（決策142）。
 *
 * 讀取端已依欄位可見性把單價從他拿到的資料裡拿掉，他送回來的明細自然沒有這個欄位——
 * 照單全收就等於把單價洗成空白，而他在畫面上根本看不到自己洗掉了什麼。
 * 出廠預設下能改表1 的業務與管理員都看得到售價，但管理員可用個別排除拿掉某人的售價可見性，
 * 故仍在資料層擋。依明細 id 對回原值；新增的列本來就沒有單價，維持空白。
 */
function keepHiddenNoticePrices(
  current: PackingNotice,
  items: PackingNoticeItemInput[],
): PackingNoticeItemInput[] {
  if (canSeeFieldGroup(getCurrentAccount(), '售價')) return items
  return items.map((item) => ({
    ...item,
    unitPrice: item.id ? current.items.find((i) => i.id === item.id)?.unitPrice : undefined,
  }))
}

function assertNoticeCurrency(currency: PiCurrency): PiCurrency {
  if (!PI_CURRENCIES.includes(currency)) throw new Error(`不支援的幣別：${currency}`)
  return currency
}

/**
 * 表1 存檔後的幣別（決策143）。
 *
 * - 由 PI 轉來者：一律沿用原值（即 PI 幣別），輸入值不採用——幣別跟著報價走
 * - 直接建立者：**僅草稿階段可改**。生效時表8 草稿已自動建立並記下當時的幣別，
 *   此後再改表1 的幣別，兩張單的同一筆價格就對到不同幣別
 * - 沒帶幣別（如看不到售價的帳號存檔，畫面上沒有這個欄位）：維持原值
 */
function nextNoticeCurrency(current: PackingNotice, requested: PiCurrency | undefined): PiCurrency | undefined {
  if (current.sourcePiId || requested === undefined) return current.currency
  const before = current.currency ?? 'NTD'
  if (requested === before) return current.currency
  if (current.status !== '草稿') {
    throw new Error(`表1 已生效，幣別不可再改（目前為 ${before}）——售價已帶往出貨單`)
  }
  return assertNoticeCurrency(requested)
}

/** 燙金（多選）帶入表2/表4時，以頓號連接顯示 */
function embossingDisplay(embossing: PackingNotice['embossing']): string {
  return embossing.join('、')
}

/**
 * 客戶欄位開放文字輸入：輸入名稱若與既有客戶簡稱或全稱完全相同則沿用該客戶；
 * 完全查無則視為全新客戶，單據建立時自動建立客戶主檔並給予編號（其餘欄位留待日後補齊，
 * 交期預設天數比照全公司統一14天）。
 */
function resolveCustomerByName(name: string): Customer {
  const trimmed = name.trim()
  // 表1 客戶欄位選的是客戶代碼，先比代碼；PI 轉表1 等仍帶簡稱的路徑再比簡稱／全名
  const existing =
    customers.find((c) => c.code === trimmed) ??
    customers.find((c) => c.shortName === trimmed || c.fullNameCN === trimmed)
  // 已歇業客戶不可再開新單：畫面已將其排除於選單之外，此處擋下手動輸入名稱的情況
  if (existing?.status === '已歇業') {
    throw new Error(`客戶「${existing.shortName}」主檔狀態為已歇業，不可開立新單據`)
  }
  if (existing) {
    /**
     * 潛客一有表1 就是成交了，當場升為 C level（決策51，2026/09/24）。
     * 這條路徑同時涵蓋 PI 回簽轉表1 與直接建表1 兩種情形——判準是「有沒有表1」，
     * 不是「從哪裡來」。等級待業務後續評定，先給最低的 C。
     * 已經是 A／B 的客戶不動，避免把老客戶降級。
     */
    if (existing.status === '潛客') {
      const idx = customers.findIndex((c) => c.id === existing.id)
      customers[idx] = { ...existing, status: 'C level' }
      return customers[idx]
    }
    return existing
  }

  // 由表1 建單當下自動建檔的新客戶：直接成交，不經潛客階段
  return createCustomerFromName(trimmed, 'C level')
}

/** 只知道名稱時的建檔：其餘欄位待主檔補齊，編號一律由系統給 */
function createCustomerFromName(trimmed: string, status: Customer['status']): Customer {
  const customer: Customer = {
    id: `CUST-${pad(customers.length + 1)}`,
    code: `C${pad(customers.length + 1)}`,
    shortName: trimmed,
    fullNameCN: trimmed,
    fullNameEN: '',
    personInCharge: '',
    personInChargePhone: '',
    // 聯絡資訊待主檔補齊：建單當下只知道客戶名稱
    contacts: [],
    address: '',
    invoiceAddress: '',
    taxId: '',
    foreignTaxId: '',
    taxRate: '',
    paymentTerms: '',
    leadTimeDays: 14,
    status,
  }
  customers.push(customer)
  return customer
}

/**
 * 系統自動查詢與判斷庫存：可用庫存＝實際庫存－已預留未出貨。
 * 足夠則自動建立庫存預留紀錄（綁定客戶／捲號批次／14天效期）；不接疋時僅接受單一捲即可覆蓋
 * 需求量的整捲，可接疋時依接疋規則提供拼接組合建議。
 *
 * **決策118（2026/09/21）：預留與下游草稿脫鉤。**
 * 庫存預留維持在草稿建立的當下（庫存要先卡住，否則簽核期間該批布會被其他訂單挑走），
 * 但表2 訂購單草稿與表8 出貨單草稿改為表1 轉「生效」時才建立——未經核准的單不應讓
 * 生管與倉管看到下游工作。`withDownstream` 即這道開關：草稿階段傳 false，
 * 生效後的重算（例如凍結期內改明細）仍傳 true，讓下游跟著更新。
 */
function autoReserveStockForNotice(notice: PackingNotice, keepExpiresAt?: string, withDownstream = true): void {
  const outOfStockItems: PackingNoticeItem[] = []

  notice.items.forEach((item) => {
    const available = availableFabricLabels(item.roricaProductName, item.color, fabricLabels, stockReservations, item.productId)

    // 可接疋的訂單：先看零星捲能不能剛好湊出原疋標準尺寸的整數倍（無耗損）。
    // 湊得出來只「提供建議」不自動預留，待生管確認採用（PRD 決策1）；
    // 湊不出來就依 PRD 決策5 不接疋，落到下方整捲＋裁切的配貨邏輯。
    if (notice.allowSplicing) {
      const product = resolveProduct(item.productId, item.roricaProductName)
      const standardSize = product?.originalRollStandardYard ?? 0
      const combo = suggestSplicingCombination(item.yard, available, standardSize)
      if (combo) {
        splicingSuggestions.unshift({
          id: `${item.id}-SPL1`,
          packingNoticeId: notice.id,
          packingNoticeItemId: item.id,
          customerId: notice.customerId,
          productName: item.roricaProductName,
          productId: item.productId,
          color: item.color,
          requiredQty: item.yard,
          rollCodes: combo.rolls.map((r) => r.rollCode),
          totalLength: combo.totalLength,
          standardSize,
          status: '待確認',
          createdAt: dayjs().toISOString(),
        })
        return
      }
    }

    // 不接疋（或湊不出整數倍）：可用庫存以加總計算，取整捲直到覆蓋需求量，
    // 最後一捲不足整支者於出貨時裁切，裁剩的零碼布留庫存等待下次湊單。
    const chosen = allocateWholeRolls(item.yard, available)
    if (!chosen) {
      outOfStockItems.push(item)
      return
    }

    /**
     * 決策121：**可接疋的單，只要配到一捲以上就要生管確認**，不自動預留。
     *
     * 決策5 原本讓系統在湊不出整疋時自動改整捲＋裁切，但那等於系統自己決定了
     * 要接幾捲、裁掉多少碼，全程沒有人看過——而接疋與裁切要不要接受是客戶的事。
     * 故改為掛一筆「待確認」的建議（內容就是系統本來要配的那一組），
     * 由生管確認採用、改自訂組合、或改判不接疋。
     *
     * 不可接疋的單不受影響：客戶已經說了不接，整捲＋裁切就是決策5 定好的作法，
     * 沒有判斷餘地。單捲即可覆蓋需求量者也不受影響——沒有接合，不構成決定。
     */
    if (notice.allowSplicing && chosen.length > 1) {
      const product = resolveProduct(item.productId, item.roricaProductName)
      splicingSuggestions.unshift({
        id: `${item.id}-SPL${splicingSuggestions.filter((x) => x.packingNoticeItemId === item.id).length + 1}`,
        packingNoticeId: notice.id,
        packingNoticeItemId: item.id,
        customerId: notice.customerId,
        productName: item.roricaProductName,
        productId: item.productId,
        color: item.color,
        requiredQty: item.yard,
        rollCodes: chosen.map((r) => r.rollCode),
        totalLength: Number(chosen.reduce((sum, r) => sum + rollYard(r), 0).toFixed(2)),
        standardSize: product?.originalRollStandardYard ?? 0,
        status: '待確認',
        createdAt: dayjs().toISOString(),
      })
      return
    }

    reserveRollsForItem(notice, item, chosen, keepExpiresAt, withDownstream)
  })

  if (withDownstream && outOfStockItems.length > 0) {
    autoCreatePurchaseOrderDraft(notice, outOfStockItems)
  }
}

/**
 * 建立庫存預留紀錄（綁定客戶／記錄捲號批次／14天效期逾期自動釋放）。
 * `withDownstream` 為 true 時一併建立／併入表8 出貨單草稿——有庫存路徑貨已在庫存中，
 * 是表8 兩個進入點之一；表1 仍是草稿時傳 false（決策118）。
 * 拼接出貨時捲號組合完整記錄於出貨明細的 rollCodes，供日後客訴回溯。
 */
function reserveRollsForItem(
  notice: PackingNotice,
  item: PackingNoticeItem,
  chosen: FabricLabel[],
  keepExpiresAt?: string,
  withDownstream = true,
): StockReservation {
  const qty = Number(chosen.reduce((sum, r) => sum + rollYard(r), 0).toFixed(2))
  const createdAt = dayjs().toISOString()
  const reservation: StockReservation = {
    id: `${item.id}-RES${stockReservations.filter((r) => r.packingNoticeItemId === item.id).length + 1}`,
    packingNoticeId: notice.id,
    packingNoticeItemId: item.id,
    customerId: notice.customerId,
    productName: item.roricaProductName,
    color: item.color,
    rollCodes: chosen.map((r) => r.rollCode),
    qty,
    unit: 'Yard',
    status: '預留中',
    createdAt,
    // 重算時沿用原本的到期日（決策50：效期不重置），首次建立才由建立日起算 14 天
    expiresAt: keepExpiresAt ?? reservationExpiresAt(createdAt).toISOString(),
    // 表1 還是草稿：先卡住庫存，14 天等表1 轉「生效」那天才起算（見 startReservationCountdownOnEffective）
    pendingEffective: notice.status === '草稿' ? true : undefined,
  }
  stockReservations.unshift(reservation)

  if (!withDownstream) return reservation

  const product = resolveProduct(item.productId, item.roricaProductName)
  autoCreateOrAppendShippingOrder(notice.id, notice.customerId, [
    {
      sourceItemId: item.id,
      customerProductName: item.customerProductName,
      roricaProductName: item.roricaProductName,
      color: item.color,
      // 不預帶預留的捲號：實際出哪幾卷由倉管出貨時掃描決定，出貨完成時預留再改掛過去
      rollCodes: [],
      // 出貨數量以訂單需求量為準；整捲＋裁切時最後一捲裁剩的零碼布留庫存
      yard: item.yard,
      meter: Number(yardToMeter(item.yard).toFixed(1)),
      unitPrice: defaultShippingPrice(notice, item, product),
      note: item.note,
    },
  ])
  return reservation
}

/**
 * 生管確認採用系統建議的拼接組合（PRD 決策1：拼接組合由系統提供建議，非全自動執行，仍由人工最終確認）。
 * 確認後才真正建立庫存預留與出貨單草稿明細，並記錄實際使用的捲號組合。
 */
export function confirmSplicingSuggestion(id: string): Promise<SplicingSuggestion> {
  assertCanAct(getCurrentAccount(), '表1', '確認拼接組合')
  const idx = splicingSuggestions.findIndex((sg) => sg.id === id)
  if (idx === -1) throw new Error(`拼接建議 ${id} 不存在`)
  const suggestion = splicingSuggestions[idx]
  if (suggestion.status !== '待確認') throw new Error('此拼接建議已處理過')
  const notice = packingNotices.find((n) => n.id === suggestion.packingNoticeId)
  const item = notice?.items.find((i) => i.id === suggestion.packingNoticeItemId)
  if (!notice || !item) throw new Error('找不到對應的包裝通知單明細')

  // 建議產生後、確認前，同一批布卷可能已被其他包裝通知單預留走，故以「可用庫存」重新驗證（已預留者不算可用）
  const rolls = fabricLabels.filter(
    (l) => suggestion.rollCodes.includes(l.rollCode) && l.status === '在庫' && !isRollReserved(l.rollCode, stockReservations),
  )
  if (rolls.length !== suggestion.rollCodes.length) throw new Error('建議的布卷已被其他單據使用，請重新查詢庫存')

  // 決策118：表1 還是草稿時只配貨、不建下游，等簽核生效才一起建
  reserveRollsForItem(notice, item, rolls, undefined, notice.status !== '草稿')
  const updated: SplicingSuggestion = { ...suggestion, status: '已採用', decidedAt: dayjs().toISOString() }
  splicingSuggestions[idx] = updated
  return delay(updated)
}

/**
 * 生管判定不採用拼接建議：改為整捲＋裁切分開出貨（裁剩零碼布留庫存待下次湊單）；
 * 整捲加總仍不足時，該筆明細改走無現貨路徑，觸發表2訂購單草稿。
 */
/**
 * 自訂拼接組合（主文件決策17、決策120）。
 *
 * **以表1 明細為鍵，而不是以拼接建議為鍵**——因為要涵蓋兩種情境：
 *   ① 系統湊得出整疋 → 有一筆「待確認」的建議，生管可改挑別的捲
 *   ② 系統湊不出整疋但庫存總量夠 → 依決策5 自動以整捲＋裁切配貨，**沒有建議可按**。
 *      但那等於系統自己決定了要接幾捲、裁掉多少，而接疋與裁切要不要接受是**客戶**的事，
 *      不是系統或生管的事。故此入口也開放給這種明細，讓生管重挑並留下依據。
 *
 * 檢核見 checkCustomSplicing()：做不出來的（沒選、總量不足）擋下；
 * 做得出來但有代價的（超過 3 捲、湊不到整疋會留零碼布）只提醒，不卡控——
 * 採不採用由生管決定，系統記下是誰、什麼時候決定的（decidedAt＋操作帳號）即可。
 */
export function applyCustomSplicingCombination(
  noticeId: string,
  itemId: string,
  rollCodes: string[],
  note?: string,
): Promise<SplicingSuggestion> {
  assertCanAct(getCurrentAccount(), '表1', '確認拼接組合')
  const notice = packingNotices.find((n) => n.id === noticeId)
  const item = notice?.items.find((i) => i.id === itemId)
  if (!notice || !item) throw new Error('找不到對應的包裝通知單明細')
  assertPackingNoticeUnlocked(notice)

  const pending = splicingSuggestions.find(
    (sg) => sg.packingNoticeItemId === itemId && sg.status === '待確認',
  )

  // 這筆明細目前的預留要先釋放，否則它佔著的捲會被當成「不可用」而挑不到自己
  const own = stockReservations.filter((r) => r.packingNoticeItemId === itemId && r.status === '預留中')
  const releasedAt = dayjs().toISOString()
  own.forEach((r) => {
    const i = stockReservations.findIndex((x) => x.id === r.id)
    stockReservations[i] = { ...stockReservations[i], status: '已釋放', releasedAt }
  })

  const restore = () => {
    own.forEach((r) => {
      const i = stockReservations.findIndex((x) => x.id === r.id)
      stockReservations[i] = { ...stockReservations[i], status: '預留中', releasedAt: undefined }
    })
  }

  const available = availableFabricLabels(
    item.roricaProductName,
    item.color,
    fabricLabels,
    stockReservations,
    item.productId,
  )
  let chosen: FabricLabel[]
  try {
    chosen = rollCodes.map((code) => {
      const roll = available.find((l) => l.rollCode === code)
      if (!roll) throw new Error(`布卷 ${code} 已被其他單據使用或不在可用庫存中，請重新查詢`)
      return roll
    })
    const standardSize = resolveProduct(item.productId, item.roricaProductName)?.originalRollStandardYard ?? 0
    const { errors } = checkCustomSplicing(chosen, item.yard, pending?.standardSize ?? standardSize)
    if (errors.length > 0) throw new Error(errors.join('；'))
  } catch (error) {
    // 檢核沒過就把原本的預留放回去——不能因為改到一半失敗，反而讓這筆明細變成沒有配貨
    restore()
    throw error
  }

  // 效期沿用原預留的最早到期日（決策31：重算不重置效期，避免以改版變相延長鎖庫）
  const keepExpiresAt = own
    .map((r) => r.expiresAt)
    .sort()
    .find(Boolean)
  // 決策118：表1 還是草稿時只配貨、不建下游，等簽核生效才一起建
  reserveRollsForItem(notice, item, chosen, keepExpiresAt, notice.status !== '草稿')

  const totalLength = Number(chosen.reduce((sum, r) => sum + rollYard(r), 0).toFixed(2))
  const standardSize =
    pending?.standardSize ?? resolveProduct(item.productId, item.roricaProductName)?.originalRollStandardYard ?? 0
  const decidedAt = dayjs().toISOString()

  if (pending) {
    const idx = splicingSuggestions.findIndex((sg) => sg.id === pending.id)
    // 記下實際採用的組合，而非系統原本建議的那一組——日後客訴回溯看的是這一筆
    const updated: SplicingSuggestion = {
      ...pending,
      rollCodes: chosen.map((r) => r.rollCode),
      totalLength,
      status: '已採用',
      decidedAt,
      customised: true,
      note: note?.trim() || undefined,
    }
    splicingSuggestions[idx] = updated
    return delay(updated)
  }

  // 情境②：本來沒有建議（系統自動配好的），補一筆紀錄，讓這個決定也留在稽核軌跡上
  const record: SplicingSuggestion = {
    id: `${item.id}-SPL${splicingSuggestions.filter((x) => x.packingNoticeItemId === item.id).length + 1}`,
    packingNoticeId: notice.id,
    packingNoticeItemId: item.id,
    customerId: notice.customerId,
    productName: item.roricaProductName,
    productId: item.productId,
    color: item.color,
    requiredQty: item.yard,
    rollCodes: chosen.map((r) => r.rollCode),
    totalLength,
    standardSize,
    status: '已採用',
    createdAt: decidedAt,
    decidedAt,
    customised: true,
    note: note?.trim() || undefined,
  }
  splicingSuggestions.unshift(record)
  return delay(record)
}

export function rejectSplicingSuggestion(id: string): Promise<SplicingSuggestion> {
  assertCanAct(getCurrentAccount(), '表1', '確認拼接組合')
  const idx = splicingSuggestions.findIndex((sg) => sg.id === id)
  if (idx === -1) throw new Error(`拼接建議 ${id} 不存在`)
  const suggestion = splicingSuggestions[idx]
  if (suggestion.status !== '待確認') throw new Error('此拼接建議已處理過')
  const notice = packingNotices.find((n) => n.id === suggestion.packingNoticeId)
  const item = notice?.items.find((i) => i.id === suggestion.packingNoticeItemId)
  if (!notice || !item) throw new Error('找不到對應的包裝通知單明細')

  const available = availableFabricLabels(item.roricaProductName, item.color, fabricLabels, stockReservations, item.productId)
  const chosen = allocateWholeRolls(item.yard, available)
  // 決策118：表1 還是草稿時只配貨、不建下游，等簽核生效才一起建
  const withDownstream = notice.status !== '草稿'
  if (chosen) {
    // 改為整捲裁切屬新的一次配貨，效期自今天起算，不沿用舊到期日
    reserveRollsForItem(notice, item, chosen, undefined, withDownstream)
  } else if (withDownstream) {
    autoCreatePurchaseOrderDraft(notice, [item])
  }

  const updated: SplicingSuggestion = { ...suggestion, status: '已改為整捲裁切', decidedAt: dayjs().toISOString() }
  splicingSuggestions[idx] = updated
  return delay(updated)
}

/**
 * 無庫存路徑：系統於表1判斷「無庫存」時自動建立表2訂購單草稿（非生管手動開單）。
 * 只帶「庫存不足」的明細逐列（1:1）進來——已預留到現貨的品項不需要再採購，
 * 否則會對同一批貨重複下單。狀態為「草稿」，類型/廠商等欄位留待生管透過
 * completePurchaseOrderDraft() 補齊後送簽，管理層簽核並送出才轉「待簽回」（決策153）。建立後由通知中心提示生管有新草稿待處理。
 */
function autoCreatePurchaseOrderDraft(notice: PackingNotice, outOfStockItems: PackingNoticeItem[]): void {
  if (outOfStockItems.length === 0) return
  if (purchaseOrders.some((p) => p.parentId === notice.id)) return
  const id = `${notice.id}-P1`
  const items: PurchaseOrderItem[] = outOfStockItems.map((item) => ({
    id: `${id}-${item.id}`,
    customerProductName: item.customerProductName,
    roricaProductName: item.roricaProductName,
    productId: item.productId,
    color: item.color,
    yard: item.yard,
    meter: item.meter,
    packingMethod: item.packingMethod,
    fixedLengthMeter: item.fixedLengthMeter,
    processingMethod: item.processingMethod,
    processingMethodNote: item.processingMethodNote,
    // 彩條唯讀帶入自表1 該筆明細
    colorRatios: item.colorRatios,
    note: item.note,
    sourceItemId: item.id,
    sourceNoticeId: notice.id,
  }))
  const draft: PurchaseOrder = {
    id,
    parentId: notice.id,
    type: '胚布',
    vendorId: '',
    status: '草稿',
    createdAt: dayjs().toISOString(),
    dueDate: dayjs().add(14, 'day').toISOString(),
    note: '',
    items,
    embossing: embossingDisplay(notice.embossing),
  }
  purchaseOrders.unshift(draft)
}

export function createPackingNotice(input: PackingNoticeInput): Promise<PackingNotice> {
  assertCanAct(getCurrentAccount(), '表1', '建立')
  // 管理層不得建立表1（權限規格決策38）——本檢查在 assertCanAct 內
  const today = dayjs()
  const countToday = packingNotices.filter((n) => n.id.startsWith(`ORD-${today.format('YYYYMMDD')}`)).length
  const id = `ORD-${today.format('YYYYMMDD')}-${pad(countToday + 1)}`
  const customer = resolveCustomerByName(input.customerName)
  const notice: PackingNotice = {
    id,
    customerId: customer.id,
    customerOrderNo: input.customerOrderNo.trim(),
    status: '草稿',
    // 決策118：新建的表1 一律從「未送簽」起步，要業務按送簽才進管理層的待簽清單
    approvalState: '未送簽',
    createdByAccountId: requireCurrentAccount().id,
    createdAt: today.toISOString(),
    expectedDeliveryAt: input.expectedDeliveryAt,
    sampleQty: input.sampleQty,
    sampleQtyNote: input.sampleQtyNote?.trim() || undefined,
    shipMethod: input.shipMethod,
    shipMethodNote: input.shipMethod.includes('其他') ? input.shipMethodNote : undefined,
    labelTypes: input.labelTypes,
    packagingType: input.packagingType,
    tolerance: input.tolerance,
    items: buildItems(id, input.items),
    itemUnit: input.itemUnit ?? 'Yard',
    currency: assertNoticeCurrency(input.currency ?? 'NTD'),
    allowSplicing: input.allowSplicing ?? false,
    markings: input.markings,
    embossing: input.embossing,
    edgeCut: input.edgeCut,
  }
  packingNotices.unshift(notice)
  // 決策118：草稿只鎖庫存、不產生任何下游單據
  autoReserveStockForNotice(notice, undefined, false)
  return delay(notice)
}

/** 取得表1 並確認存在，回傳索引（各簽核動作共用） */
function requirePackingNotice(id: string): number {
  const idx = packingNotices.findIndex((n) => n.id === id)
  if (idx === -1) throw new Error(`包裝通知單 ${id} 不存在`)
  return idx
}

/** 有任何未解除的鎖就擋下（權限規格決策30：以鎖定清單判斷，不以個別旗標判斷） */
function assertPackingNoticeUnlocked(notice: PackingNotice): void {
  const locks = packingNoticeLocks(notice)
  if (locks.length > 0) {
    throw new Error(`本單因「${locks.map((l) => l.source).join('；')}」鎖定，不可異動`)
  }
}

/**
 * 表1 送簽（決策118）：草稿轉唯讀，進入管理層的待簽清單。
 * 送簽前業務可反覆編輯草稿；送簽後要改，得先請管理層退回。
 * 庫存預留不因送簽而變動、效期不重置（權限規格決策31）。
 */
export function submitPackingNoticeForApproval(id: string): Promise<PackingNotice> {
  assertCanAct(getCurrentAccount(), '表1', '送簽')
  const idx = requirePackingNotice(id)
  const notice = packingNotices[idx]
  assertPackingNoticeUnlocked(notice)
  if (notice.status !== '草稿') throw new Error('僅「草稿」狀態的包裝通知單需要送簽')
  packingNotices[idx] = { ...notice, approvalState: '待簽核', submittedAt: dayjs().toISOString() }
  return delay(packingNotices[idx])
}

/**
 * 表1 簽核（決策118）：簽核通過即轉「生效」。
 *
 * 事務邊界（權限規格第七章第 6 節）分兩段：
 *   交易內（全成或全不成）——①狀態改生效並寫入簽核者與時間；②解除待簽核鎖；③寫下生效時間戳
 *     （7 個工作天凍結期與 Phase 2 交期 Day 0 皆讀此欄位，不另行計算或儲存）
 *   交易外（自動重試）——④建立表2 訂購單草稿（僅無庫存品項）；⑤建立表8 出貨單草稿；⑥發送通知
 * 原型沒有真實交易，但保留這個分段與冪等鍵：連點兩下只會得到同一張草稿。
 *
 * 簽核動作本身以狀態為條件（狀態須為草稿且旗標為待簽核），第二次點擊直接擋下。
 */
export function approvePackingNotice(id: string): Promise<PackingNotice> {
  const idx = requirePackingNotice(id)
  const notice = packingNotices[idx]
  const account = requireCurrentAccount()
  // 建單者不得自行簽核（權限規格第七章第 1 節）
  assertCanAct(account, '表1', '簽核', notice.createdByAccountId)
  if (notice.manualHoldPiId) {
    throw new Error(`本單因取代版 PI ${notice.manualHoldPiId} 待人工處理而凍結，待管理層裁決後才可簽核`)
  }
  if (notice.status !== '草稿') throw new Error('本單已經生效，不需要再簽核')
  if (packingNoticeApprovalState(notice) !== '待簽核') throw new Error('本單尚未送簽，無法簽核')

  const now = dayjs().toISOString()
  const updated: PackingNotice = {
    ...notice,
    status: '生效',
    approvalState: '已簽核',
    approvedAt: now,
    approvedByAccountId: account.id,
    // 生效時間戳只寫一次：凍結期與 Phase 2 的 Day 0 都讀這一欄
    effectiveAt: notice.effectiveAt ?? now,
  }
  packingNotices[idx] = updated

  // ↓ 以下為「交易外」：失敗不影響表1 已經生效這件事
  applyPiDueDateOnEffective(updated)
  startReservationCountdownOnEffective(updated.id, now)
  createDownstreamDraftsOnEffective(updated)
  return delay(packingNotices[idx])
}

/**
 * 表1 退回草稿（決策118、權限規格決策37）：回到業務手上可編輯。
 * 退回原因必填、每次寫入異動紀錄不覆蓋前次、不設次數上限；
 * **庫存預留不釋放**——退回只是把工作丟回去改，貨還是要卡著。
 */
export function rejectPackingNotice(id: string, reason: string): Promise<PackingNotice> {
  const idx = requirePackingNotice(id)
  const notice = packingNotices[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表1', '退回')
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，業務無從修正')
  if (notice.status !== '草稿' || packingNoticeApprovalState(notice) !== '待簽核') {
    throw new Error('僅「待簽核」的包裝通知單可退回草稿')
  }
  packingNotices[idx] = {
    ...notice,
    approvalState: '未送簽',
    rejections: [
      ...(notice.rejections ?? []),
      { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() },
    ],
  }
  return delay(packingNotices[idx])
}

/**
 * 表1 生效時才建立的下游草稿（決策118 的「交易外」那一段）。
 *
 * 冪等鍵——表8 以「表1單號」為唯一鍵（autoCreateOrAppendShippingOrder 會併入既有草稿）、
 * 表2 以「表1單號＋來源明細 id」為唯一鍵。重試或連點兩下只會得到同一張草稿。
 */
/** 表1 轉「生效」：草稿階段建立的預留從這一天起算 14 天效期；已經起算過的不重算 */
function startReservationCountdownOnEffective(noticeId: string, at: string): void {
  stockReservations.forEach((r, i) => {
    if (r.packingNoticeId !== noticeId || !r.pendingEffective) return
    stockReservations[i] = { ...r, pendingEffective: undefined, expiresAt: reservationExpiresAt(at).toISOString() }
  })
}

function createDownstreamDraftsOnEffective(notice: PackingNotice): void {
  const outOfStockItems: PackingNoticeItem[] = []

  notice.items.forEach((item) => {
    const reserved = stockReservations.some(
      (r) => r.packingNoticeItemId === item.id && r.status === '預留中',
    )
    if (!reserved) {
      // 沒有預留到現貨者走無庫存路徑；已在拼接建議待確認中的明細此時也還沒預留，
      // 由生管確認拼接或改整捲裁切時再補上（見 confirmSplicingSuggestion）
      const pendingSplicing = splicingSuggestions.some(
        (x) => x.packingNoticeItemId === item.id && x.status === '待確認',
      )
      if (!pendingSplicing) outOfStockItems.push(item)
      return
    }
    // 冪等：這筆明細已經在表8 草稿裡就不再加一次
    const alreadyShipping = shippingOrders.some(
      (o) => o.parentId === notice.id && o.items.some((i) => i.sourceItemId === item.id),
    )
    if (alreadyShipping) return

    const product = resolveProduct(item.productId, item.roricaProductName)
    autoCreateOrAppendShippingOrder(notice.id, notice.customerId, [
      {
        sourceItemId: item.id,
        customerProductName: item.customerProductName,
        roricaProductName: item.roricaProductName,
        color: item.color,
        // 不預帶預留的捲號（同上）：由倉管出貨時掃描帶入
        rollCodes: [],
        yard: item.yard,
        meter: Number(yardToMeter(item.yard).toFixed(1)),
        unitPrice: defaultShippingPrice(notice, item, product),
        note: item.note,
      },
    ])
  })

  if (outOfStockItems.length > 0) {
    autoCreatePurchaseOrderDraft(notice, outOfStockItems)
  }
}

/**
 * 明細異動後重算庫存預留（Phase 2 決策50；表1 自身編輯亦適用）。
 * 先釋放這張表1 目前仍預留中的紀錄，再依新明細重新配貨——
 * 不重算的話，預留仍綁在舊的明細列 id 上，數量改小沒有釋放、品項換掉還會對到不相干的布。
 * **效期不重置**：沿用原本最早的一筆到期日，避免以改版變相延長鎖庫。
 */
function recalcReservationsForNotice(notice: PackingNotice): void {
  const current = stockReservations.filter((r) => r.packingNoticeId === notice.id && r.status === '預留中')
  const keepExpiresAt = current
    .map((r) => r.expiresAt)
    .sort()
    .find(Boolean)
  const now = dayjs().toISOString()
  current.forEach((r) => {
    const idx = stockReservations.findIndex((x) => x.id === r.id)
    stockReservations[idx] = { ...stockReservations[idx], status: '已釋放', releasedAt: now }
  })
  // 決策118：表1 還是草稿時不建下游；已生效者（凍結期內仍可改明細）則讓下游跟著更新
  autoReserveStockForNotice(notice, keepExpiresAt, notice.status !== '草稿')
}

/** 手動釋放庫存預留（例如客戶取消需求）；14天效期到期則由 effectiveReservationStatus 自動視為已釋放 */
/** 表1 結案（出完或手動結案）時，出完後保留的剩料一併放出（決策170） */
function releaseNoticeHoldings(noticeId: string, at: string): void {
  stockReservations.forEach((r, i) => {
    if (r.packingNoticeId === noticeId && isReservationHolding(r)) {
      stockReservations[i] = { ...r, holding: false, releasedAt: at }
    }
  })
}

export function releaseStockReservation(id: string): Promise<StockReservation> {
  assertCanReleaseReservation(getCurrentAccount())
  const idx = stockReservations.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`庫存預留紀錄 ${id} 不存在`)
  const current = stockReservations[idx]
  // 出完後保留的剩料（決策170）：手動釋放只解除保留，「已轉出貨」的事實不改
  const updated: StockReservation = isReservationHolding(current)
    ? { ...current, holding: false, releasedAt: dayjs().toISOString() }
    : { ...current, status: '已釋放', releasedAt: dayjs().toISOString() }
  stockReservations[idx] = updated
  return delay(updated)
}

export function updatePackingNotice(id: string, input: PackingNoticeInput): Promise<PackingNotice> {
  assertCanAct(getCurrentAccount(), '表1', '編輯草稿')
  const idx = requirePackingNotice(id)
  // 鎖定清單一次擋掉三種來源：待簽核唯讀（決策118）、人工凍結（Phase 2 決策27、39）、
  // 生效後 7 個工作天凍結（主文件決策38）。畫面已擋，此處為資料層守門。
  assertPackingNoticeUnlocked(packingNotices[idx])
  const customer = resolveCustomerByName(input.customerName)
  const updated: PackingNotice = {
    ...packingNotices[idx],
    customerId: customer.id,
    customerOrderNo: input.customerOrderNo.trim(),
    expectedDeliveryAt: input.expectedDeliveryAt,
    sampleQty: input.sampleQty,
    sampleQtyNote: input.sampleQtyNote?.trim() || undefined,
    shipMethod: input.shipMethod,
    shipMethodNote: input.shipMethod.includes('其他') ? input.shipMethodNote : undefined,
    labelTypes: input.labelTypes,
    packagingType: input.packagingType,
    tolerance: input.tolerance,
    items: buildItems(id, keepHiddenNoticePrices(packingNotices[idx], input.items)),
    itemUnit: input.itemUnit ?? packingNotices[idx].itemUnit ?? 'Yard',
    currency: nextNoticeCurrency(packingNotices[idx], input.currency),
    allowSplicing: input.allowSplicing ?? packingNotices[idx].allowSplicing,
    markings: input.markings,
    embossing: input.embossing,
    edgeCut: input.edgeCut,
  }
  packingNotices[idx] = updated
  // 明細可能被改量或刪列，預留必須跟著重算（效期沿用原到期日，不因編輯而展延）
  recalcReservationsForNotice(updated)
  return delay(updated)
}

/**
 * PI 交期的 Day 0 落地（決策36、49）：某張表1 轉生效時，若它是該 PI 底下第一張生效的表1，
 * 就以它的生效日為 Day 0，把該 PI 所有表1 的「出貨日期」一次改寫為 生效日＋交期天數。
 * 全批共用同一個到期日，不因後續分批建單而各自重算；之後人工調整的出貨日期不再被覆寫
 * （因為 Day 0 已經確定，本函式只在「第一張生效」那一刻跑一次）。
 */
function applyPiDueDateOnEffective(notice: PackingNotice): void {
  if (!notice.sourcePiId || !notice.effectiveAt) return
  const pi = proformaInvoices.find((x) => x.id === notice.sourcePiId)
  if (!pi) return
  const alreadyEffective = packingNotices.some(
    (n) => n.id !== notice.id && n.sourcePiId === pi.id && n.effectiveAt,
  )
  if (alreadyEffective) return
  const dueDate = dayjs(notice.effectiveAt).add(pi.leadTimeDays, 'day').format('YYYY-MM-DD')
  packingNotices.forEach((n, i) => {
    if (n.sourcePiId === pi.id) packingNotices[i] = { ...packingNotices[i], expectedDeliveryAt: dueDate }
  })
}

/**
 * 表1 狀態機（草稿→生效→已完成）。
 *
 * **決策118 之後，「生效」不再由這裡進入**——生效權在管理層的簽核動作上（approvePackingNotice），
 * 業務自己不能讓表1 生效。本函式保留給「已完成」與系統內部的狀態回寫。
 */
export function setPackingNoticeStatus(id: string, status: PackingNotice['status']): Promise<PackingNotice> {
  const idx = requirePackingNotice(id)
  if (status === '生效' && packingNotices[idx].status === '草稿') {
    throw new Error('表1 須經管理層簽核才能生效——請先送簽，再由管理層簽核（決策118）')
  }
  if (packingNotices[idx].manualHoldPiId) {
    throw new Error(`本單因取代版 PI ${packingNotices[idx].manualHoldPiId} 待人工處理而凍結，待管理層裁決後才可變更狀態`)
  }
  const updated: PackingNotice = {
    ...packingNotices[idx],
    status,
    // 生效日決定凍結旗標的起算點，故僅第一次離開草稿時記錄，之後不再變動
    effectiveAt: status !== '草稿' ? (packingNotices[idx].effectiveAt ?? dayjs().toISOString()) : packingNotices[idx].effectiveAt,
  }
  packingNotices[idx] = updated
  // 第一張表1 生效即確定 PI 交期的 Day 0，應出貨日於此統一落地
  applyPiDueDateOnEffective(updated)
  return delay(packingNotices[idx])
}

/**
 * 表1 手動結案（決策163）：出貨量未達「下單量－容許誤差下限」、但確定不再出貨時，由管理層填原因結案。
 * 容許誤差選「其他」的表1 系統讀不懂範圍，短交只能走這條。
 * 還有「已建立」的表8 時不可結案——貨正要出，結了案那張單出完就沒有表1 可對。
 */
export function closePackingNotice(id: string, reason: string): Promise<PackingNotice> {
  const account = requireCurrentAccount()
  assertCanAct(account, '表1', '結案')
  const idx = requirePackingNotice(id)
  const notice = packingNotices[idx]
  if (notice.status !== '生效') throw new Error('僅「生效」的包裝通知單可手動結案')
  if (!reason.trim()) throw new Error('結案原因必填——短交或取消餘量要留下理由')
  const pending = shippingOrders.filter(
    (o) => o.status === '已建立' && !o.sourceAbnormalId && shippingOrderNoticeIds(o).includes(id),
  )
  if (pending.length > 0) {
    throw new Error(`尚有已建立未出貨的出貨單 ${pending.map((o) => o.id).join('、')}，請先出貨或退回後再結案`)
  }
  packingNotices[idx] = {
    ...notice,
    status: '已完成',
    manualClose: { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() },
  }
  // 不再出貨：這張表1 還綁著的預留一併釋放，布卷回到可用庫存
  const releasedAt = dayjs().toISOString()
  stockReservations.forEach((r, i) => {
    if (r.packingNoticeId === id && r.status === '預留中') stockReservations[i] = { ...r, status: '已釋放', releasedAt }
    // 出完後保留的剩料（決策170）一併放出
    else if (r.packingNoticeId === id && isReservationHolding(r)) stockReservations[i] = { ...r, holding: false, releasedAt }
  })
  return delay(packingNotices[idx])
}

// ---------- 表2 訂購單 ----------

export interface PurchaseOrderInput {
  parentId: string
  type: PurchaseOrder['type']
  /** 是否委外染整：僅「胚布」類型適用 */
  hasDyeVendor?: boolean
  /** 賣方（供應商／染整廠），選自廠商資料主檔 */
  vendorId: string
  /** 染整廠：開關打開後才填，格式為「染整廠名稱＋廠點」；可與賣方為不同廠商 */
  dyeVendorId?: string
  dueDate: string
  note: string
  /** 單價：訂購單專屬額外欄位，可編輯；鍵值為來源表1明細列 id */
  itemUnitPrices: Record<string, number | undefined>
  /** 廠商品名（決策158）：開放文字輸入；鍵值為來源表1明細列 id */
  itemVendorProductNames?: Record<string, string | undefined>
  /**
   * 本張要做的表1 明細 id（決策148）：一張表1 可分批開多張表2，不做的品項於表單清除。
   * 未傳時帶入表1 全部明細（維持既有行為）。
   */
  itemIds?: string[]
}

/**
 * 手動建立訂購單入口（供無自動觸發情境時，生管仍可直接開單）；系統於表1判斷「無庫存」時
 * 已會自動建立草稿（見 autoCreatePurchaseOrderDraft／completePurchaseOrderDraft），非此路徑。
 * 明細與表1包裝通知單一致，逐列（1:1）帶入、非合併為一筆；手動建單時可清除本張不做的品項（決策148），
 * 一張表1 因此可分批開多張表2。每筆明細記下來源表1 明細 id，供下一張標記「已轉換訂購單」。
 */
export function createPurchaseOrder(input: PurchaseOrderInput): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '建立')
  const notice = packingNotices.find((n) => n.id === input.parentId)
  if (!notice) throw new Error(`包裝通知單 ${input.parentId} 不存在`)
  const id = nextPurchaseOrderId(input.parentId)
  // 只取表單上保留的品項（決策148）；順序依表1，不依傳入順序
  const chosen = input.itemIds ? notice.items.filter((item) => input.itemIds!.includes(item.id)) : notice.items
  if (input.itemIds) {
    const unknown = input.itemIds.filter((itemId) => !notice.items.some((i) => i.id === itemId))
    if (unknown.length > 0) throw new Error(`明細 ${unknown.join('、')} 不屬於包裝通知單 ${notice.id}`)
  }
  if (chosen.length === 0) throw new Error('訂購單至少要有一筆明細')
  const items: PurchaseOrderItem[] = chosen.map((item) => ({
    id: `${id}-${item.id}`,
    sourceItemId: item.id,
    sourceNoticeId: notice.id,
    customerProductName: item.customerProductName,
    roricaProductName: item.roricaProductName,
    productId: item.productId,
    color: item.color,
    yard: item.yard,
    meter: item.meter,
    packingMethod: item.packingMethod,
    fixedLengthMeter: item.fixedLengthMeter,
    processingMethod: item.processingMethod,
    processingMethodNote: item.processingMethodNote,
    // 彩條唯讀帶入自表1 該筆明細
    colorRatios: item.colorRatios,
    unitPrice: input.itemUnitPrices[item.id],
    vendorProductName: cleanText(input.itemVendorProductNames?.[item.id]),
    note: item.note,
  }))
  const order: PurchaseOrder = {
    id,
    parentId: input.parentId,
    type: input.type,
    hasDyeVendor: input.type === '胚布' ? Boolean(input.hasDyeVendor) : undefined,
    vendorId: input.vendorId,
    // 染整廠僅在「是否填入染整廠商」開關打開時記錄，與賣方各自獨立
    dyeVendorId: input.type === '胚布' && input.hasDyeVendor ? input.dyeVendorId : undefined,
    // 手動建單也先存草稿（決策153）：原本建單當下即轉待簽回，等於繞過簽核關卡
    status: '草稿',
    approvalState: '未送簽',
    createdAt: dayjs().toISOString(),
    dueDate: input.dueDate,
    note: input.note,
    items,
    embossing: embossingDisplay(notice.embossing),
  }
  purchaseOrders.unshift(order)
  return delay(order)
}

/**
 * 表2 單號（決策163）：`主表1-P{n}`，n 取該主表1 現有最大序號＋1——
 * 合併時被移空的草稿會刪除，用張數＋1 會撞到既有單號。
 */
function nextPurchaseOrderId(parentId: string): string {
  const prefix = `${parentId}-P`
  const maxSeq = purchaseOrders.reduce((max, p) => {
    if (!p.id.startsWith(prefix)) return max
    const n = Number(p.id.slice(prefix.length))
    return Number.isInteger(n) && n > max ? n : max
  }, 0)
  return `${prefix}${maxSeq + 1}`
}

/** 表1 明細 id 全系統唯一（`表1單號-L{n}`），由 id 找回它屬於哪張表1 */
function locateNoticeItem(itemId: string | undefined): { notice: PackingNotice; item: PackingNoticeItem } | undefined {
  if (!itemId) return undefined
  for (const notice of packingNotices) {
    const item = notice.items.find((i) => i.id === itemId)
    if (item) return { notice, item }
  }
  return undefined
}

/** 由表1 明細組出一列表2 明細（欄位與表1 一致，單價與廠商品名留空待生管填） */
function purchaseLineFromNotice(orderId: string, notice: PackingNotice, item: PackingNoticeItem): PurchaseOrderItem {
  return {
    id: `${orderId}-${item.id}`,
    sourceItemId: item.id,
    sourceNoticeId: notice.id,
    customerProductName: item.customerProductName,
    roricaProductName: item.roricaProductName,
    productId: item.productId,
    color: item.color,
    yard: item.yard,
    meter: item.meter,
    packingMethod: item.packingMethod,
    fixedLengthMeter: item.fixedLengthMeter,
    processingMethod: item.processingMethod,
    processingMethodNote: item.processingMethodNote,
    colorRatios: item.colorRatios,
    note: item.note,
  }
}

/** 合併單的燙金：各表1 不同時以「／」並列，相同則只寫一次 */
function mergedEmbossing(noticeIds: string[]): string | undefined {
  const values = [
    ...new Set(
      noticeIds
        .map((id) => packingNotices.find((n) => n.id === id))
        .map((n) => (n ? embossingDisplay(n.embossing) : undefined))
        .filter((v): v is string => Boolean(v && v.trim())),
    ),
  ]
  return values.length > 0 ? values.join('／') : undefined
}

/** 表2 草稿是否還在生管手上（未送簽）：只有這種草稿可以被移出或移入明細 */
const isOpenPurchaseDraft = (o: PurchaseOrder) => o.status === '草稿' && draftApprovalState(o) === '未送簽'

/**
 * 表2 草稿加入其他表1 的明細（決策163）：同一家廠商的貨合成一張訂購單。
 *
 * 表2 的明細與表1 一列對一列、不拆數量，所以合併就是把整列搬過來：
 * 該列若還在別張「未送簽」的表2 草稿上（例如表1 生效時自動建立的草稿），就從那張移過來，移空的草稿刪除；
 * 已送簽、已簽核送出的表2 上的列不能動——那張單已經在管理層或廠商手上。
 * 廠商、類型、染整廠是單頭欄位，加進來的列一律照本單，不另做比對。
 */
export function addPurchaseOrderItemsFromNotices(
  id: string,
  itemIds: string[],
): Promise<{ order: PurchaseOrder; removedDraftIds: string[] }> {
  assertCanAct(getCurrentAccount(), '表2', '編輯草稿')
  const current = purchaseOrders.find((p) => p.id === id)
  if (!current) throw new Error(`訂購單 ${id} 不存在`)
  if (!isOpenPurchaseDraft(current)) throw new Error('僅未送簽的草稿可加入明細')
  if (itemIds.length === 0) throw new Error('請至少勾選一筆明細')

  const located = [...new Set(itemIds)].map((itemId) => {
    const found = locateNoticeItem(itemId)
    if (!found) throw new Error(`查無表1 明細 ${itemId}`)
    if (found.notice.status !== '生效') throw new Error(`${found.notice.id} 尚未生效或已結案，不可加入訂購單`)
    const holder = purchaseOrders.find((p) =>
      p.items.some((i) => purchaseItemNoticeId(p, i) === found.notice.id && purchaseOrderItemSourceId(i, found.notice) === itemId),
    )
    if (holder?.id === id) throw new Error(`${found.item.roricaProductName}／${found.item.color} 已在本單`)
    if (holder && !isOpenPurchaseDraft(holder)) {
      throw new Error(`${found.notice.id} 的 ${found.item.roricaProductName}／${found.item.color} 已在訂購單 ${holder.id}（已送簽或已送出），不可移動`)
    }
    return { ...found, holderId: holder?.id }
  })

  // 從其他未送簽草稿移出
  const removed: string[] = []
  const holders = new Set(located.map((l) => l.holderId).filter((v): v is string => Boolean(v)))
  holders.forEach((holderId) => {
    const idx = purchaseOrders.findIndex((p) => p.id === holderId)
    const moving = new Set(located.filter((l) => l.holderId === holderId).map((l) => l.item.id))
    const holder = purchaseOrders[idx]
    const sourceOf = (i: PurchaseOrderItem) =>
      purchaseOrderItemSourceId(i, packingNotices.find((n) => n.id === purchaseItemNoticeId(holder, i))) ?? ''
    const items = holder.items.filter((i) => !moving.has(sourceOf(i)))
    if (items.length === 0) {
      purchaseOrders.splice(idx, 1)
      removed.push(holderId)
    } else {
      purchaseOrders[idx] = { ...holder, items }
    }
  })

  const idx = purchaseOrders.findIndex((p) => p.id === id)
  const order = purchaseOrders[idx]
  const items = [...order.items, ...located.map((l) => purchaseLineFromNotice(order.id, l.notice, l.item))]
  const updated: PurchaseOrder = { ...order, items }
  updated.embossing = mergedEmbossing(purchaseOrderNoticeIds(updated)) ?? order.embossing
  purchaseOrders[idx] = updated
  return delay({ order: updated, removedDraftIds: removed })
}

/**
 * 從表2 草稿移除某張合併進來的表1（決策163）：該表1 的明細全部拿掉，回到「尚未開訂購單」，
 * 生管可以再開一張或併到別張。主表1 不可移除——單號取自它。
 */
export function removeNoticeFromPurchaseOrder(id: string, noticeId: string): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '編輯草稿')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  if (!isOpenPurchaseDraft(current)) throw new Error('僅未送簽的草稿可調整明細')
  if (noticeId === current.parentId) throw new Error('主表1 不可移除——單號取自它')
  const items = current.items.filter((i) => purchaseItemNoticeId(current, i) !== noticeId)
  if (items.length === current.items.length) throw new Error(`本單沒有 ${noticeId} 的明細`)
  const updated: PurchaseOrder = { ...current, items }
  updated.embossing = mergedEmbossing(purchaseOrderNoticeIds(updated)) ?? current.embossing
  purchaseOrders[idx] = updated
  return delay(updated)
}

/**
 * 刪除表2 明細的單一項（2026-11-30 使用者要求）：表1 轉過來的草稿也可以逐項拿掉不訂的品項。
 *
 * 規則比照移除整張表1：僅未送簽的草稿；主表1 至少要留一項（單號取自它，見 removeNoticeFromPurchaseOrder）。
 * 被刪的列回到表1 未下訂的狀態——「已在哪張訂購單」是以明細即時推算，不另存旗標，
 * 所以之後可用「從其他表1 加入明細」再加回本單或併到別張。
 */
export function removePurchaseOrderItem(id: string, itemId: string): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '編輯草稿')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  if (!isOpenPurchaseDraft(current)) throw new Error('僅未送簽的草稿可調整明細')
  const target = current.items.find((i) => i.id === itemId)
  if (!target) throw new Error(`本單沒有明細 ${itemId}`)
  const items = current.items.filter((i) => i.id !== itemId)
  const noticeOf = (i: PurchaseOrderItem) => purchaseItemNoticeId(current, i)
  if (noticeOf(target) === current.parentId && !items.some((i) => noticeOf(i) === current.parentId)) {
    throw new Error(
      items.length === 0
        ? '這是本單最後一項明細，不可刪除'
        : `這是主表1 ${current.parentId} 的最後一項明細，不可刪除（單號取自主表1）`,
    )
  }
  const updated: PurchaseOrder = { ...current, items }
  updated.embossing = mergedEmbossing(purchaseOrderNoticeIds(updated)) ?? current.embossing
  purchaseOrders[idx] = updated
  return delay(updated)
}

export interface PurchaseOrderDraftCompletionInput {
  type: PurchaseOrder['type']
  hasDyeVendor?: boolean
  vendorId: string
  dyeVendorId?: string
  dueDate: string
  note: string
  itemUnitPrices: Record<string, number | undefined>
  /** 廠商品名（決策158）：鍵值為表2 明細列 id；未傳的列維持原值 */
  itemVendorProductNames?: Record<string, string | undefined>
  /** 顏色（2026-11-30 起草稿可手填）：鍵值為表2 明細列 id；未傳或空白的列維持原值（顏色不可清空） */
  itemColors?: Record<string, string | undefined>
  /**
   * 預期縮率（%）與指染數量（碼）（2026/12/14）：僅「胚布＋委外染整」使用，鍵值為表2 明細列 id；
   * 未傳的列維持原值。訂購單先算好，表4 由本單建立時照帶、不再重算。
   */
  itemShrinkagePcts?: Record<string, number | undefined>
  itemInDyeQtys?: Record<string, number | undefined>
}

/** 自由文字欄位：只有空白視為沒填 */
function cleanText(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** 表2 草稿存檔共用：單價、廠商品名、顏色、預期縮率與指染數量逐列套上，未傳的列維持原值 */
function applyPurchaseOrderItemDrafts(items: PurchaseOrderItem[], input: PurchaseOrderDraftCompletionInput) {
  const dyePlanned = input.type === '胚布' && Boolean(input.hasDyeVendor)
  return items.map((item) => {
    const pct = input.itemShrinkagePcts?.[item.id]
    const inDye = input.itemInDyeQtys?.[item.id]
    if (pct != null && (!Number.isFinite(pct) || pct < 0 || pct >= 100)) {
      throw new Error(`${item.roricaProductName}／${item.color}：預期縮率須介於 0～99.9%`)
    }
    if (inDye != null && (!Number.isFinite(inDye) || inDye < 0)) {
      throw new Error(`${item.roricaProductName}／${item.color}：指染數量需大於等於 0`)
    }
    return {
      ...item,
      // 不委外染整的訂購單沒有縮率可言：改成成品單或關掉染整廠開關時一併清掉，免得表4 誤帶舊值
      expectedShrinkagePct: dyePlanned ? (pct ?? item.expectedShrinkagePct) : undefined,
      inDyeQty: dyePlanned ? (inDye ?? item.inDyeQty) : undefined,
      color: cleanText(input.itemColors?.[item.id]) ?? item.color,
      unitPrice: input.itemUnitPrices[item.id] ?? item.unitPrice,
      vendorProductName:
        input.itemVendorProductNames && item.id in input.itemVendorProductNames
          ? cleanText(input.itemVendorProductNames[item.id])
          : item.vendorProductName,
    }
  })
}

/**
 * 胚布＋委外染整的表2 送簽時寫定每列的預期縮率與指染數量（2026/12/14）：
 * 畫面上沒動過的列只是顯示推薦值、尚未存進單據，送簽時補上，管理層簽的就是表4 之後照帶的數字。
 */
function freezePurchaseDyePlan(items: PurchaseOrderItem[], dyeVendorId: string | undefined): PurchaseOrderItem[] {
  return items.map((item) => ({
    ...item,
    ...purchaseItemDyePlan(
      item,
      recommendedShrinkage(resolveProduct(item.productId, item.roricaProductName), dyeVendorId)?.pct,
    ),
  }))
}

/**
 * 生管補齊表2 草稿（廠商／類型／交期／單價等）並送簽（決策153）：草稿轉唯讀，進入管理層的待簽清單。
 * 狀態仍是草稿——要等管理層「簽核並送出」才轉待簽回、送到廠商手上。
 */
export function completePurchaseOrderDraft(id: string, input: PurchaseOrderDraftCompletionInput): Promise<PurchaseOrder> {
  const account = requireCurrentAccount()
  assertCanAct(account, '表2', '編輯草稿')
  assertCanAct(account, '表2', '送簽')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可送簽')
  if (draftApprovalState(current) !== '未送簽') throw new Error('本單已送簽，等待管理層簽核')
  if (!input.vendorId) throw new Error('請先選擇賣方再送簽')
  if (!input.dueDate) throw new Error('請先填寫交期再送簽')
  const drafted = applyPurchaseOrderItemDrafts(current.items, input)
  const items =
    input.type === '胚布' && input.hasDyeVendor ? freezePurchaseDyePlan(drafted, input.dyeVendorId) : drafted
  // 胚布單列印不印皇加品名、只印廠商品名（2026-11-30）：沒填廠商品名，賣方拿到單子不知道是哪一項，送簽時擋下
  if (input.type === '胚布') {
    const missing = items.filter((i) => !i.vendorProductName?.trim())
    if (missing.length > 0) {
      throw new Error(
        `胚布單送簽前請填寫每一列的廠商品名（列印只印廠商品名）：${missing.map((i) => `${i.roricaProductName}／${i.color}`).join('、')} 尚未填寫`,
      )
    }
  }
  const updated: PurchaseOrder = {
    ...current,
    type: input.type,
    hasDyeVendor: input.type === '胚布' ? Boolean(input.hasDyeVendor) : undefined,
    vendorId: input.vendorId,
    dyeVendorId: input.type === '胚布' && input.hasDyeVendor ? input.dyeVendorId : undefined,
    dueDate: input.dueDate,
    note: input.note,
    items,
    approvalState: '待簽核',
    submittedAt: dayjs().toISOString(),
    submittedByAccountId: account.id,
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

/**
 * 表2 簽核並送出（決策153）：待簽核 → 待簽回，送到廠商手上。
 *
 * - 生效日（凍結 7 個工作天的起點）只寫一次：撤回後重新簽核不重寫（決策132）
 * - 簽核時間每次覆寫：逾期 2 天自最新一次簽核起算——撤回重簽等於重新送出，廠商從這次才收到
 * - 職責分離以送簽者判斷；具管理層角色者不受約束（決策131），生管主管可簽自己送簽的單
 */
export function approvePurchaseOrder(id: string): Promise<PurchaseOrder> {
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表2', '簽核並送出', current.submittedByAccountId)
  if (current.status !== '草稿') throw new Error('本單已經送出，不需要再簽核')
  if (draftApprovalState(current) !== '待簽核') throw new Error('本單尚未送簽，無法簽核')
  // 表2 改過的顏色要同步回表1（2026-11-30）：先檢查，全部可改才動，避免改一半
  const colorSync = purchaseOrderColorChanges(current)
  const now = dayjs().toISOString()
  const updated: PurchaseOrder = {
    ...current,
    status: '待簽回',
    approvalState: '已簽核',
    approvedAt: now,
    approvedByAccountId: account.id,
    effectiveAt: current.effectiveAt ?? now,
  }
  purchaseOrders[idx] = updated
  applyPurchaseOrderColorChanges(colorSync)
  recordPurchaseOrderColors(updated, now)
  return delay(updated)
}

interface NoticeColorChange {
  noticeIdx: number
  itemId: string
  color: string
}

/**
 * 表2 明細顏色與來源表1 明細不同的列（表2 草稿可手填顏色，2026-11-30）。
 *
 * 簽核送出時表1 那一列跟著改成表2 的顏色——入庫的布卷顏色與出貨挑布都依表1 明細，不同步會對不起來。
 * 該列若已預留現貨（預留中）或有待確認的拼接建議，鎖住的是舊顏色的布卷，不能直接改色：擋下並說明。
 */
function purchaseOrderColorChanges(order: PurchaseOrder): NoticeColorChange[] {
  const changes: NoticeColorChange[] = []
  const blocked: string[] = []
  for (const item of order.items) {
    const color = item.color?.trim()
    if (!color) continue
    const noticeIdx = packingNotices.findIndex((n) => n.id === purchaseItemNoticeId(order, item))
    if (noticeIdx === -1) continue
    const notice = packingNotices[noticeIdx]
    const sourceId = purchaseOrderItemSourceId(item, notice)
    const source = notice.items.find((n) => n.id === sourceId)
    if (!source || source.color === color) continue
    const locked =
      stockReservations.some((r) => r.packingNoticeItemId === source.id && r.status === '預留中') ||
      splicingSuggestions.some((s) => s.packingNoticeItemId === source.id && s.status === '待確認')
    if (locked) blocked.push(`${notice.id} 的 ${source.roricaProductName}／${source.color}`)
    else changes.push({ noticeIdx, itemId: source.id, color })
  }
  if (blocked.length > 0) {
    throw new Error(
      `表2 改了顏色，但表1 這幾列已預留現貨（鎖的是原顏色的布卷），不能跟著改色：${blocked.join('、')}。請先釋放預留，或把表2 的顏色改回原顏色。`,
    )
  }
  return changes
}

function applyPurchaseOrderColorChanges(changes: NoticeColorChange[]): void {
  for (const c of changes) {
    const notice = packingNotices[c.noticeIdx]
    packingNotices[c.noticeIdx] = {
      ...notice,
      items: notice.items.map((i) => (i.id === c.itemId ? { ...i, color: c.color } : i)),
    }
  }
}

/**
 * 表2 簽核送出時，把明細的顏色記進產品主檔的歷史色號（2026-11-30 使用者要求）。
 *
 * 廠商：胚布單有指定染整廠時記染整廠（顏色是在那裡染出來的），其餘記表2 的賣方。
 * 同色同廠已有紀錄只更新最後使用日——色樣編號是表3／表4 打色確認來的，表2 不覆蓋；
 * 沒有紀錄則新增一筆，色樣編號留空（表2 不產生色樣編號）。
 */
function recordPurchaseOrderColors(order: PurchaseOrder, now: string): void {
  const vendorId = order.type === '胚布' && order.hasDyeVendor && order.dyeVendorId ? order.dyeVendorId : order.vendorId
  if (!vendorId) return
  for (const item of order.items) {
    const color = item.color?.trim()
    if (!color) continue
    const product = resolveProduct(item.productId, item.roricaProductName)
    const pIdx = product ? products.findIndex((p) => p.id === product.id) : -1
    if (pIdx === -1) continue
    const colors = [...products[pIdx].colors]
    const hIdx = colors.findIndex((c) => c.color === color && c.dyeVendorId === vendorId)
    if (hIdx === -1) colors.push({ color, dyeVendorId: vendorId, lastUsedAt: now, sampleCode: '' })
    else colors[hIdx] = { ...colors[hIdx], lastUsedAt: now }
    products[pIdx] = { ...products[pIdx], colors }
  }
}

/** 表2 退回草稿（決策153，規則同表1）：待簽核 → 未送簽，回到生管手上可編輯；原因必填、逐次留存 */
export function rejectPurchaseOrder(id: string, reason: string): Promise<PurchaseOrder> {
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表2', '退回')
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，生管無從修正')
  if (current.status !== '草稿' || draftApprovalState(current) !== '待簽核') {
    throw new Error('僅「待簽核」的訂購單可退回草稿')
  }
  const updated: PurchaseOrder = {
    ...current,
    approvalState: '未送簽',
    rejections: [...(current.rejections ?? []), { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() }],
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

/**
 * 表2 草稿的手動儲存：欄位與送出時相同，但不改狀態、不寫生效日。
 * 使用者可分多次補齊資料，沒按儲存就維持原狀（送出另走 completePurchaseOrderDraft）。
 */
/**
 * 表2 撤回草稿（決策132）：待簽回 → 草稿。
 *
 * 兩個刻意的限制：
 *   ①**已簽回／已逾期不可撤回**。已簽回是廠商真的回了，已逾期依決策21 效果等同已確認——
 *     兩者都代表這張單對外已經成立，打回草稿等於當作沒下過單。表2 不設作廢（決策三），
 *     故這種情形只能走完流程或另開異常處理，不在本動作範圍。
 *   ②**凍結時鐘不重算**。effectiveAt 保留原值（送出當下寫入，7 個工作天自此起算），
 *     否則撤回一次就多七天可改的空窗，凍結旗標形同虛設。比照 PI 退回不重算報價效期。
 */
export function withdrawPurchaseOrder(id: string, reason: string): Promise<PurchaseOrder> {
  const withdrawal = buildWithdrawal('表2', reason)
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  if (current.status !== '待簽回') throw new Error('僅「待簽回」的訂購單可撤回草稿')
  // 狀態欄位可能還是待簽回，但 2 日未簽回即視為已逾期（決策21），以實際狀態為準
  if (effectivePurchaseOrderStatus(current) !== '待簽回') {
    throw new Error('本單已逾期（效果等同已確認），不可撤回——對外已成立的單請走正常流程')
  }
  const updated: PurchaseOrder = {
    ...current,
    status: '草稿',
    // 撤回後須重新送簽、重新簽核（決策153）
    approvalState: '未送簽',
    withdrawals: [...(current.withdrawals ?? []), withdrawal],
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

export function savePurchaseOrderDraft(id: string, input: PurchaseOrderDraftCompletionInput): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '編輯草稿')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改')
  if (draftApprovalState(current) === '待簽核') throw new Error('本單已送簽，草稿唯讀；要修改請先請管理層退回')
  const updated: PurchaseOrder = {
    ...current,
    type: input.type,
    hasDyeVendor: input.type === '胚布' ? Boolean(input.hasDyeVendor) : undefined,
    // 賣方在草稿階段允許留空（系統自動建立的草稿本來就沒有賣方，待生管補齊）
    vendorId: input.vendorId,
    dyeVendorId: input.type === '胚布' && input.hasDyeVendor ? input.dyeVendorId : undefined,
    dueDate: input.dueDate,
    note: input.note,
    items: applyPurchaseOrderItemDrafts(current.items, input),
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

/**
 * 大貨樣確認送樣（成品類型專用）：比照表4，不通過不設次數上限，
 * 通過後記錄大貨樣確認日，作為訂購單進入「已完成」狀態的判定條件。
 */
export function submitPurchaseOrderLargeSample(id: string, result: '通過' | '不通過', reason?: string): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '結案')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const current = purchaseOrders[idx]
  const submission = {
    id: `${current.id}-SAMPLE${(current.largeSampleSubmissions?.length ?? 0) + 1}`,
    submittedAt: dayjs().toISOString(),
    result,
    reason: result === '不通過' ? reason : undefined,
  }
  const updated: PurchaseOrder = {
    ...current,
    largeSampleSubmissions: [...(current.largeSampleSubmissions ?? []), submission],
    largeSampleConfirmedAt: result === '通過' ? submission.submittedAt : current.largeSampleConfirmedAt,
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

/** 賣方（供應商／染整廠）簽回訂購單；2日內未簽回則系統自動標記為已逾期，效果等同已確認 */
export function signPurchaseOrder(id: string): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '登記簽回')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const updated: PurchaseOrder = {
    ...purchaseOrders[idx],
    status: '已簽回',
    signedAt: dayjs().toISOString(),
  }
  purchaseOrders[idx] = updated
  return delay(updated)
}

function nextGoodsReceiptId(parentId: string) {
  const existingForParent = goodsReceipts.filter((r) => r.parentId === parentId).length
  return `${parentId}-R${existingForParent + 1}`
}

/**
 * 建立表6入庫單草稿，倉管人員自動帶入具倉管角色的帳號。
 * 關聯單據以實際單號記錄（成品訂單／胚布訂單／染單／二次加工單），入庫確認後結案的就是這一張。
 */
function createGoodsReceiptDraft(
  parentId: string,
  source: GoodsReceipt['source'],
  related: { type: GoodsReceipt['relatedDocType']; id: string },
  pledgedQty?: number,
): void {
  const warehouseAccount = accounts.find((a) => a.roles.includes('倉管')) ?? accounts[0]
  goodsReceipts.unshift({
    id: nextGoodsReceiptId(parentId),
    parentId,
    source,
    relatedDocType: related.type,
    relatedDocId: related.id,
    vendorId: receiptSourceVendorId({ relatedDocType: related.type, relatedDocId: related.id }),
    status: '草稿',
    receiptDate: dayjs().toISOString(),
    operatorAccountId: warehouseAccount.id,
    rolls: [],
    pledgedQty,
  })
}

/**
 * 染整完成時自動建立表5二次加工單草稿：加工廠與加工單價留白待生管補齊。
 * 已經在某張二次加工單（含人工建立的）上的明細不重複建立（決策163 起逐列判斷）——
 * 同一張表1 的明細可能分在兩張染單，第二張結案時它自己的加工品項仍要開出來。
 */
function autoCreateSecondaryProcessingDraft(parentId: string, candidates: PackingNoticeItem[], dyeOrderId: string): void {
  const notice = packingNotices.find((n) => n.id === parentId)
  const sourceItems = candidates.filter(
    (item) => !secondaryProcessingOrders.some((o) => o.items.some((i) => i.sourceItemId === item.id)),
  )
  if (!notice || sourceItems.length === 0) return

  const id = nextSecondaryProcessingId(parentId)
  secondaryProcessingOrders.unshift({
    id,
    parentId,
    // 記錄來源染單，讓下游入庫單可沿「入庫單→二次加工單→染單」回推到正確的那一張染單
    dyeOrderId,
    customerId: notice.customerId,
    status: '草稿',
    createdAt: dayjs().toISOString(),
    dueDate: notice.expectedDeliveryAt,
    vendorId: '',
    items: sourceItems.map((item, i) => ({
      id: `${id}-L${i + 1}`,
      sourceItemId: item.id,
      customerProductName: item.customerProductName,
      roricaProductName: item.roricaProductName,
      productId: item.productId,
      color: item.color,
      yard: item.yard,
      meter: item.meter,
      processingMethod: item.processingMethod,
      processingMethodNote: item.processingMethodNote,
      // 彩條唯讀帶入自表1 該筆明細
      colorRatios: item.colorRatios,
      note: item.note,
    })),
    packaging: buildSecondaryProcessingPackaging(notice),
  })
}

/** 表5 單號：`表1單號-X{n}`，n 取最大序號＋1（決策163：同一張表1 可能由不同染單各開一張） */
function nextSecondaryProcessingId(parentId: string): string {
  const prefix = `${parentId}-X`
  const maxSeq = secondaryProcessingOrders.reduce((max, o) => {
    if (!o.id.startsWith(prefix)) return max
    const n = Number(o.id.slice(prefix.length))
    return Number.isInteger(n) && n > max ? n : max
  }, 0)
  return `${prefix}${maxSeq + 1}`
}

/** 直採大貨的來源分類：依訂購單類型（成品／胚布）對應入庫單觸發來源，僅未委外染整路徑適用 */
function goodsReceiptSourceForPurchaseOrder(type: PurchaseOrder['type']): GoodsReceipt['source'] {
  return type === '成品' ? '直採大貨-成品' : '直採大貨-胚布'
}

/**
 * 依「客戶＋皇加品名（產品分支）＋顏色＋染整廠」查詢歷史色號，回傳結果依三種情境分流：
 * 1) 查得到且12個月內使用過：直接沿用，色樣編號自動帶入。
 * 2) 查得到但超過12個月未使用（「重新覆色」情境）：仍沿用舊色號並記錄最後使用日，
 *    由畫面提醒使用者可沿用或自行建立表3重新覆色，**不自動開立表3**。
 * 3) 完全查無：自動觸發表3打色通知單委託染整廠打色（平行進行，非開染單前置條件），色樣編號留空，
 *    並回傳該張表3的單號記錄於染單明細，作為色樣編號的來源（表3與染單為1:N）。
 * 色號非通用碼：換一家染整廠即視為無色號，即使顏色相同；同品名的不同規格分支亦各自獨立，
 * 故一律優先以產品編號解析商品主檔，查無才退回以品名＋客戶比對。
 */
function resolveDyeOrderItemSampleCode(
  parentId: string,
  customerId: string,
  productId: string | undefined,
  roricaProductName: string,
  color: string,
  dyeVendorId: string,
): { sampleCode?: string; lastUsedAt?: string; dyeRequestId?: string } {
  const product = resolveProductForCustomer(productId, roricaProductName, customerId)
  // 只有有色樣編號的才算歷史色號；表2 手填記下的顏色（沒有色樣編號）當新顏色，照常開表3 打色（2026-11-30）
  const historical = product?.colors.find((c) => c.color === color && c.dyeVendorId === dyeVendorId && hasSampleCode(c))
  if (historical) return { sampleCode: historical.sampleCode, lastUsedAt: historical.lastUsedAt }

  // 完全查無色號：同一張表1、同一產品分支、同一染整廠的待打色顏色併入同一張表3的色號清單，
  // 不是每個顏色各開一張單（表3本來就是一張單掛一份可新增／刪除的色號清單）。
  const openRequest = dyeRequests.find(
    (d) =>
      d.parentId === parentId &&
      d.dyeVendorId === dyeVendorId &&
      d.productId === (product?.id ?? roricaProductName) &&
      d.status !== '已完成',
  )
  if (openRequest) {
    if (!openRequest.colors.some((c) => c.color === color)) {
      openRequest.colors = [
        ...openRequest.colors,
        { id: `${openRequest.id}-C${openRequest.colors.length + 1}`, color },
      ]
    }
    return { dyeRequestId: openRequest.id }
  }

  const id = nextDyeRequestId(parentId)
  dyeRequests.unshift({
    id,
    parentId,
    buyer: '皇加',
    dyeVendorId,
    requestDate: dayjs().toISOString(),
    productId: product?.id ?? roricaProductName,
    // 胚布編號是廠商的叫法：帶產品主檔登記的這家染整廠編號，沒登記留空（不帶主檔的入庫條碼欄）
    greigeFabricCode: vendorGreigeCodeOf(product, dyeVendorId),
    colors: buildDyeRequestColors(id, [color]),
    status: '草稿',
  })
  return { dyeRequestId: id }
}

/**
 * 表3打色通知單的子序號：主號貫穿下以 -C{n}（Color card）自成一組流水號。
 * 不與染單共用 -D，否則同一張表1底下的打色通知單與染整單會出現相同單號。
 */
/**
 * 表4 單號：`主表1-D{n}`，n 取該主表1 現有最大序號＋1（決策163）——
 * 合併的表4 主表1 不一定是這張，用張數＋1 會撞號。
 */
function nextDyeOrderId(parentId: string): string {
  const prefix = `${parentId}-D`
  const maxSeq = dyeOrders.reduce((max, d) => {
    if (!d.id.startsWith(prefix)) return max
    const n = Number(d.id.slice(prefix.length))
    return Number.isInteger(n) && n > max ? n : max
  }, 0)
  return `${prefix}${maxSeq + 1}`
}

function nextDyeRequestId(parentId: string): string {
  return `${parentId}-C${dyeRequests.filter((d) => d.parentId === parentId).length + 1}`
}

/**
 * 依產品編號解析商品主檔；查無編號時以「皇加品名＋客戶」比對——
 * 歷史色號的查詢鍵包含客戶，故不可只用品名撈到別家客戶的同名商品。
 */
function resolveProductForCustomer(productId: string | undefined, productName: string, customerId: string) {
  if (productId) {
    const byId = products.find((p) => p.id === productId)
    if (byId) return byId
  }
  return products.find((p) => p.productName === productName.trim() && p.customerId === customerId)
}

/**
 * 觸發訂購單後續履行流程。分流規則：
 * 「成品」或「胚布未委外染整」→ 建立表6入庫單草稿（來源：直採大貨-成品／胚布）；
 * 「胚布已委外染整」→ 依明細品名分組，逐品名建立表4染整單草稿（訂購單結案後開染單，與有胚匯流）；
 *   每筆色號依「客戶＋皇加品名＋顏色＋染整廠」自動查詢歷史色號，查無則平行觸發表3打色通知單，
 *   非開染單前置條件。
 * 注意：此動作本身「不會」將訂購單標記為已完成——三條路徑各自的完成判定改由下游單據
 * （表6入庫單／表4染整單）完成時回頭結案（見 setGoodsReceiptStatus／submitDyeOrderLargeSample）。
 */
export function triggerPurchaseOrderFulfillment(id: string): Promise<PurchaseOrder> {
  assertCanAct(getCurrentAccount(), '表2', '建立後續單據')
  const idx = purchaseOrders.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`訂購單 ${id} 不存在`)
  const order = purchaseOrders[idx]

  // 未簽回（含尚未送出的草稿）不得觸發後續單據，與畫面按鈕的顯示條件一致；逾期未簽回視同已確認
  const effective = effectivePurchaseOrderStatus(order)
  if (effective !== '已簽回' && effective !== '已逾期') {
    throw new Error('訂購單尚未簽回，無法觸發後續流程')
  }

  if (order.type === '成品' && !order.largeSampleConfirmedAt) {
    throw new Error('大貨樣尚未確認通過，無法觸發入庫流程')
  }

  if (order.type === '胚布' && order.hasDyeVendor) {
    if (purchaseOrderDyeOrders(order, dyeOrders).length > 0) {
      throw new Error('已建立染整單，無需重複觸發')
    }
    // 受託加工廠為訂購單指定的「染整廠」；未填時才退回賣方（同一家廠商兼供應與染整的情況）
    const dyeVendorId = order.dyeVendorId || order.vendorId
    // 依產品分支分組：同品名不同規格分支是不同商品，不可併在同一張染單
    const groups = new Map<string, PurchaseOrderItem[]>()
    order.items.forEach((item) => {
      const key = item.productId ?? item.roricaProductName
      const list = groups.get(key) ?? []
      list.push(item)
      groups.set(key, list)
    })
    /**
     * 合併的表2（決策163）開出的表4 依產品分組後仍可能跨多張表1——同一產品＋同一染整廠本來就該一起投染。
     * 表4 的主表1 取該組第一列的來源，各列記自己的來源表1；並記下來源表2 單號，到貨與結案都靠它對應。
     */
    groups.forEach((groupItems) => {
      const parentId = purchaseItemNoticeId(order, groupItems[0])
      const dyeOrderId = nextDyeOrderId(parentId)
      const productName = groupItems[0].roricaProductName
      const productId = groupItems[0].productId
      // 成分／胚布規格／成品規格依明細的產品分支自動帶入（唯讀）
      const product = resolveProduct(productId, productName)
      const items: DyeOrderItem[] = groupItems.map((item, i) => {
        const itemNoticeId = purchaseItemNoticeId(order, item)
        const notice = packingNotices.find((n) => n.id === itemNoticeId)
        // 歷史色號以客戶為鍵：合併單各列可能是不同客戶，各用自己表1 的客戶查
        const resolved = resolveDyeOrderItemSampleCode(
          itemNoticeId,
          notice?.customerId ?? '',
          item.productId,
          productName,
          item.color,
          dyeVendorId,
        )
        return {
          id: `${dyeOrderId}-L${i + 1}`,
          colorRatios: item.colorRatios,
          // 來源表1 明細：新資料直接讀；舊資料沒有時以欄位回頭對出來
          sourceItemId:
            purchaseOrderItemSourceId(item, notice) ??
            notice?.items.find((ni) => ni.productId === item.productId && ni.color === item.color && ni.yard === item.yard)?.id,
          sourceNoticeId: itemNoticeId,
          color: item.color,
          sampleCode: resolved.sampleCode,
          sampleCodeLastUsedAt: resolved.lastUsedAt,
          dyeRequestId: resolved.dyeRequestId,
          // 單卷碼數＝該筆明細的定碼長度換算碼數（每一卷應有的碼數），非整批商品總數
          rollYard: defaultRollYard(item.fixedLengthMeter) ?? undefined,
          fabricMaterial: product?.material,
          fabricSpec: product?.greigeSpec,
          finishedSpec: product?.finishedSpec,
          unitPrice: item.unitPrice,
          // 成品數量＝該列應產出量。預期縮率與指染數量由表2 先算好、原值帶入，表4 不再重算（2026/12/14）；
          // 表2 沒有存值的舊單才依推薦值推算，算法與表2 相同
          finishedQty: item.yard,
          ...purchaseItemDyePlan(item, recommendedShrinkage(product, dyeVendorId)?.pct),
        }
      })
      dyeOrders.unshift({
        id: dyeOrderId,
        parentId,
        purchaseOrderId: order.id,
        status: '草稿',
        dueDate: order.dueDate,
        productName,
        productId,
        embossing: order.embossing,
        vendorId: dyeVendorId,
        items,
        unit: 'Yard',
      })
    })
    return delay(order)
  }

  // 以關聯單號判斷是否已開過——同一張表1 分批開了兩張表2 時，第二張也要能開自己的入庫單
  if (purchaseOrderReceipts(order, goodsReceipts).length > 0) {
    throw new Error('已建立入庫單，無需重複觸發')
  }
  createGoodsReceiptDraft(order.parentId, goodsReceiptSourceForPurchaseOrder(order.type), {
    type: order.type === '成品' ? '成品訂單' : '胚布訂單',
    id: order.id,
  })
  return delay(order)
}

// ---------- 表3 打色通知單 ----------

/**
 * 表3 撤回草稿（決策132）：已送出 → 草稿。
 *
 * 色卡一旦開始送樣確認就不可撤回——那代表染廠已經打完色、樣品已經在桌上，
 * 收回單子不會讓那次打色消失，只會讓紀錄對不上。
 * 反之「已送出但染廠還沒回」是真正需要撤回的時機（送錯廠、顏色填錯）。
 * 系統無從得知染廠是否已經開工，故原因必填，由生管自己說明。
 */
export function withdrawDyeRequest(id: string, reason: string): Promise<DyeRequest> {
  const withdrawal = buildWithdrawal('表3', reason)
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  const current = dyeRequests[idx]
  if (current.status !== '已送出') throw new Error('僅「已送出」的打色通知單可撤回草稿')
  if (current.colorSampleSubmissions?.length || current.colorSampleConfirmedAt) {
    throw new Error('已進入色卡送樣確認，不可撤回——染廠已打色，收回單子不會讓那次打色消失')
  }
  const updated: DyeRequest = {
    ...current,
    status: '草稿',
    withdrawals: [...(current.withdrawals ?? []), withdrawal],
  }
  dyeRequests[idx] = updated
  return delay(updated)
}

export function sendDyeRequest(id: string): Promise<void> {
  assertCanAct(getCurrentAccount(), '表3', '送出')
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  dyeRequests[idx] = { ...dyeRequests[idx], status: '已送出' }
  return delay(undefined)
}

export interface DyeRequestInput {
  parentId: string
  dyeVendorId: string
  /** 皇加品名：文字輸入／選自商品資料主檔；查得到主檔則沿用其 id 與胚布編號，否則直接記錄品名 */
  productName: string
  /** 產品編號：選定產品分支時由畫面帶入，可精準指到規格分支；全新品名留空 */
  productId?: string
  /** 色號清單：建單時僅輸入顏色名稱，色樣編號由染廠提供，待回覆後於詳情頁補填 */
  colors: string[]
  note?: string
}

/**
 * 建單當下僅登記待打色的顏色，色樣編號留空——該編號為染整廠打色完成後回覆的實體追蹤碼，
 * 非系統可自行產生，由生管於表3詳情頁手動補填（見 updateDyeRequestColors）。
 */
function buildDyeRequestColors(requestId: string, colorNames: string[]): DyeRequest['colors'] {
  return colorNames.map((color, i) => ({
    id: `${requestId}-C${i + 1}`,
    color,
  }))
}

export interface DyeRequestColorInput {
  id?: string
  color: string
  sampleCode?: string
}

/**
 * 更新色號清單：染整廠回覆後由生管補填顏色／色樣編號，或因重新覆色追加新列（不設次數上限）。
 * 已完成的打色通知單不再提供修改。
 */
export function updateDyeRequestColors(id: string, colors: DyeRequestColorInput[]): Promise<DyeRequest> {
  assertCanAct(getCurrentAccount(), '表3', '建立')
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  const current = dyeRequests[idx]
  if (current.status === '已完成') throw new Error('已完成的打色通知單不可修改色號清單')
  const updated: DyeRequest = {
    ...current,
    colors: colors.map((c, i) => ({
      id: c.id ?? `${id}-C${i + 1}`,
      color: c.color.trim(),
      sampleCode: c.sampleCode?.trim() || undefined,
      // 數位色值另由 updateDyeRequestDigitalColor 維護，這裡只帶過去、不讓清單的儲存把它洗掉
      digital: c.id ? current.colors.find((x) => x.id === c.id)?.digital : undefined,
    })),
  }
  dyeRequests[idx] = updated
  return delay(updated)
}

/**
 * 登記單一色號列的數位色值（顏色圖示＋LAB／HEX／CMYK 電腦色號）。
 *
 * **結案後仍可補登**：數位色值是對已確認顏色的量測紀錄，不改變打色結果本身——
 * 分光儀讀數往往在色卡通過之後才量，不應被「已完成即鎖定」擋掉。
 * 已完成的單據會同步寫進商品主檔的歷史色號，業務與生管在主檔、表1 就看得到。
 * 傳入空值即清除。
 */
export function updateDyeRequestDigitalColor(
  id: string,
  entryId: string,
  input: DigitalColor,
): Promise<DyeRequest> {
  const account = getCurrentAccount()
  assertCanAct(account, '表3', '建立')
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  const current = dyeRequests[idx]
  const entry = current.colors.find((c) => c.id === entryId)
  if (!entry) throw new Error('找不到這一列色號，請先儲存色號清單')

  const validated = validateDigitalColor(input)
  const digital = validated && {
    ...validated,
    recordedAt: dayjs().toISOString(),
    recordedByAccountId: account?.id,
  }
  const updated: DyeRequest = {
    ...current,
    colors: current.colors.map((c) => (c.id === entryId ? { ...c, digital } : c)),
  }
  dyeRequests[idx] = updated

  if (current.status === '已完成' && entry.sampleCode) {
    const pIdx = products.findIndex((p) => p.id === current.productId)
    if (pIdx !== -1) {
      const colors = [...products[pIdx].colors]
      const hIdx = colors.findIndex((hc) => hc.color === entry.color && hc.dyeVendorId === current.dyeVendorId)
      if (hIdx === -1) {
        // 色卡通過時才會建立歷史色號；少了這筆（如通過時尚未填色樣編號）就在此補上
        colors.push({
          color: entry.color,
          dyeVendorId: current.dyeVendorId,
          lastUsedAt: current.colorSampleConfirmedAt ?? dayjs().toISOString(),
          sampleCode: entry.sampleCode,
          digital,
        })
      } else if (colors[hIdx].sampleCode === entry.sampleCode) {
        colors[hIdx] = { ...colors[hIdx], digital }
      }
      // 同色同廠但色樣編號已被較新的打色取代：不動主檔，免得舊量測值蓋掉現行色號
      products[pIdx] = { ...products[pIdx], colors }
    }
  }
  return delay(updated)
}

/**
 * 在商品主檔直接登記某一筆歷史色號的電腦色號。
 * 用於沒經過表3 的舊色號（系統上線前就有的顏色），或事後補量、更正。
 * 以「顏色＋染整廠」指到那一筆（主檔的歷史色號即以此為鍵）。傳入空值即清除。
 * 與表3 是同一份資料：之後若再從表3 登記同一筆，以後寫入者為準。
 */
export function updateProductColorDigital(
  productId: string,
  color: string,
  dyeVendorId: string,
  input: DigitalColor,
): Promise<Product> {
  const account = getCurrentAccount()
  assertCanMaintainMaster(account, '商品')
  const idx = products.findIndex((p) => p.id === productId)
  if (idx === -1) throw new Error(`商品 ${productId} 不存在`)
  const hIdx = products[idx].colors.findIndex((c) => c.color === color && c.dyeVendorId === dyeVendorId)
  if (hIdx === -1) throw new Error(`找不到歷史色號「${color}」`)
  const validated = validateDigitalColor(input)
  const digital = validated && { ...validated, recordedAt: dayjs().toISOString(), recordedByAccountId: account?.id }
  const colors = [...products[idx].colors]
  colors[hIdx] = { ...colors[hIdx], digital }
  products[idx] = { ...products[idx], colors }
  return delay(products[idx])
}

/**
 * 成品規格：本單自行登記的手動欄位，已完成的單據不再修改。
 * 只寫在表3，不動商品主檔——要不要納入主檔是結案後的另一個決定（見 applyDyeRequestFinishedSpec）。
 */
export function updateDyeRequestFinishedSpec(id: string, finishedSpec: string): Promise<DyeRequest> {
  assertCanAct(getCurrentAccount(), '表3', '建立')
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  if (dyeRequests[idx].status === '已完成') throw new Error('已完成的打色通知單不可修改成品規格')
  const updated: DyeRequest = { ...dyeRequests[idx], finishedSpec: finishedSpec.trim() || undefined }
  dyeRequests[idx] = updated
  return delay(updated)
}

/**
 * 將本單登記的成品規格納入商品資料主檔。
 *
 * 限單據**結案（已完成）** 後才可套用：打色可能被退回重打，中途的規格還不算數。
 * 動作為人工觸發而非結案時自動寫入——主檔規格是所有後續單據的依據，
 * 要不要以這次打色結果為準，由生管判斷。
 */
export function applyDyeRequestFinishedSpec(id: string): Promise<Product> {
  assertCanAct(getCurrentAccount(), '表3', '確認色卡')
  const request = dyeRequests.find((d) => d.id === id)
  if (!request) throw new Error(`打色通知單 ${id} 不存在`)
  if (request.status !== '已完成') throw new Error('打色通知單結案（已完成）後才可納入商品主檔')
  const spec = request.finishedSpec?.trim()
  if (!spec) throw new Error('本單尚未填寫成品規格')
  const idx = products.findIndex((p) => p.id === request.productId)
  if (idx === -1) throw new Error(`商品 ${request.productId} 不存在`)
  const updated: Product = { ...products[idx], finishedSpec: spec }
  products[idx] = updated
  return delay(updated)
}

/**
 * 表3 的胚布編號納入產品主檔（2026-11-30，比照成品規格）：結案後由人工確認，
 * 寫進主檔「各廠商胚布編號」裡本單染整廠那一筆（沒有就新增）。不自動回寫——草稿裡改的值未必是最後定案。
 */
export function applyDyeRequestGreigeCode(id: string): Promise<Product> {
  assertCanAct(getCurrentAccount(), '表3', '確認色卡')
  const request = dyeRequests.find((d) => d.id === id)
  if (!request) throw new Error(`打色通知單 ${id} 不存在`)
  if (request.status !== '已完成') throw new Error('打色通知單結案（已完成）後才可納入商品主檔')
  const code = request.greigeFabricCode?.trim()
  if (!code) throw new Error('本單尚未填寫胚布編號')
  const idx = products.findIndex((p) => p.id === request.productId)
  if (idx === -1) throw new Error(`商品 ${request.productId} 不存在`)
  const list = products[idx].vendorGreigeCodes ?? []
  const vendorGreigeCodes = list.some((v) => v.vendorId === request.dyeVendorId)
    ? list.map((v) => (v.vendorId === request.dyeVendorId ? { ...v, code } : v))
    : [...list, { vendorId: request.dyeVendorId, code }]
  const updated: Product = { ...products[idx], vendorGreigeCodes }
  products[idx] = updated
  return delay(updated)
}

export interface DyeRequestDraftInput {
  dyeVendorId: string
  requestDate: string
  note?: string
  /**
   * 胚布編號（2026-11-30 起草稿可改）：只改這張表3，不回寫產品主檔、不影響入庫條碼；
   * 同一張表1、同一產品的表4 預設帶這個值（見 dyeOrderGreigeCode）。未傳時維持原值。
   */
  greigeFabricCode?: string
}

/** 表3 草稿階段的單頭手動更新：送出染整廠後即固定，不再開放修改 */
export function updateDyeRequestDraft(id: string, input: DyeRequestDraftInput): Promise<DyeRequest> {
  assertCanAct(getCurrentAccount(), '表3', '建立')
  const idx = dyeRequests.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  const current = dyeRequests[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改')
  const updated: DyeRequest = {
    ...current,
    dyeVendorId: input.dyeVendorId,
    requestDate: input.requestDate,
    note: input.note?.trim() ? input.note : undefined,
    greigeFabricCode:
      input.greigeFabricCode === undefined ? current.greigeFabricCode : input.greigeFabricCode.trim() || undefined,
  }
  dyeRequests[idx] = updated
  return delay(updated)
}

export function createDyeRequest(input: DyeRequestInput): Promise<DyeRequest> {
  assertCanAct(getCurrentAccount(), '表3', '建立')
  // 表3的子序號為 -C{n}，與表4染單的 -D{n} 分開，避免同一主號下單號相撞
  const id = nextDyeRequestId(input.parentId)
  // 品名比對得到商品資料主檔時沿用其 id（供後續帶出胚布編號等資訊），全新品名則直接記錄品名字串
  const product = resolveProduct(input.productId, input.productName)
  const request: DyeRequest = {
    id,
    parentId: input.parentId,
    buyer: '皇加',
    dyeVendorId: input.dyeVendorId,
    requestDate: dayjs().toISOString(),
    productId: product?.id ?? input.productName.trim(),
    // 胚布編號是廠商的叫法：帶產品主檔登記的這家染整廠編號，沒登記留空（不帶主檔的入庫條碼欄）
    greigeFabricCode: vendorGreigeCodeOf(product, input.dyeVendorId),
    colors: buildDyeRequestColors(id, input.colors),
    note: input.note,
    status: '草稿',
  }
  dyeRequests.unshift(request)
  return delay(request)
}

/**
 * 色卡送樣確認：完整送樣子流程，不通過不設次數上限，選「不通過」後該筆鎖定、自動新增下一筆。
 * 通過後打色通知單狀態變更為「已完成」，並將色樣編號回填至對應染單（若染單已先行開立且色號欄位仍空白）。
 */
export function submitDyeRequestColorSample(id: string, result: '通過' | '不通過', reason?: string): Promise<DyeRequest> {
  assertCanAct(getCurrentAccount(), '表3', '確認色卡')
  const idx = dyeRequests.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`打色通知單 ${id} 不存在`)
  const current = dyeRequests[idx]
  // 通過即結案、色號清單隨之鎖定，之後無法再補填；色樣編號沒填齊就通過，染單與歷史色號都回填不到
  if (result === '通過') {
    if (current.colors.length === 0) throw new Error('色號清單沒有任何顏色，請先新增色號並儲存，再登記通過')
    const missing = current.colors.filter((c) => !c.sampleCode)
    if (missing.length > 0) {
      throw new Error(
        `尚有色號未填色樣編號（${missing.map((c) => c.color || '未命名').join('、')}），請先填寫並按「儲存色號清單」，再登記通過`,
      )
    }
  }
  const submission = {
    id: `${current.id}-SAMPLE${(current.colorSampleSubmissions?.length ?? 0) + 1}`,
    submittedAt: dayjs().toISOString(),
    result,
    reason: result === '不通過' ? reason : undefined,
  }
  const updated: DyeRequest = {
    ...current,
    colorSampleSubmissions: [...(current.colorSampleSubmissions ?? []), submission],
    colorSampleConfirmedAt: result === '通過' ? submission.submittedAt : current.colorSampleConfirmedAt,
    status: result === '通過' ? '已完成' : '色卡送樣確認',
  }
  dyeRequests[idx] = updated

  if (result === '通過') {
    dyeOrders.forEach((order, oi) => {
      if (order.parentId !== updated.parentId) return
      const items = order.items.map((item) => {
        if (item.sampleCode) return item
        // 僅回填已實際填入色樣編號的色號列，避免把尚未補填的空值蓋進染單
        const match = updated.colors.find((c) => c.color === item.color && c.sampleCode)
        // 一併記錄色樣編號來源於哪張表3（表3與染單為1:N，外鍵記在染單端）
        return match ? { ...item, sampleCode: match.sampleCode, dyeRequestId: updated.id } : item
      })
      dyeOrders[oi] = { ...order, items }
    })

    // 色樣編號回填為新的歷史色號紀錄（客戶＋皇加品名＋顏色＋染整廠），供後續查得使用
    const productIdx = products.findIndex((pr) => pr.id === updated.productId)
    if (productIdx !== -1) {
      const now = dayjs().toISOString()
      const colors = [...products[productIdx].colors]
      updated.colors.forEach((c) => {
        if (!c.sampleCode) return
        const existing = colors.findIndex((hc) => hc.color === c.color && hc.dyeVendorId === updated.dyeVendorId)
        const record = {
          color: c.color,
          dyeVendorId: updated.dyeVendorId,
          lastUsedAt: now,
          sampleCode: c.sampleCode,
          digital: c.digital,
        }
        if (existing === -1) colors.push(record)
        else colors[existing] = record
      })
      products[productIdx] = { ...products[productIdx], colors }
    }
  }

  return delay(updated)
}

// ---------- 表4 染整單 ----------

/** 明細單列輸入：僅需輸入色彩與各項描述性欄位，數量以該列應產出的「成品數量」起算 */
export interface DyeOrderItemInput {
  /** 來源表1 明細 id：分批建單時用於標記哪些品項已開過染單 */
  sourceItemId?: string
  color: string
  /** 廠商品名（決策158）：開放文字輸入、非必填 */
  vendorProductName?: string
  sampleCode?: string
  /** 勾選「無色號」：明確表示此列尚無色號，跳過歷史色號查詢，亦不自動觸發表3 */
  noSampleCode?: boolean
  colorMatchStandard?: string
  rollYard?: number
  fabricMaterial?: string
  fabricSpec?: string
  finishedSpec?: string
  unitPrice?: number
  /** 成品數量：該列應產出的成品數量（原稱待染數量） */
  finishedQty: number
  /** 指染數量（決策159）：未填時依預期縮率由成品數量推算 */
  inDyeQty?: number
  /** 預期縮率（%，決策159）：未填為 5 */
  expectedShrinkagePct?: number
}

export interface DyeOrderInput {
  parentId: string
  vendorId: string
  dueDate: string
  productName: string
  /** 產品編號：畫面選定產品分支時帶入，歷史色號查詢與規格帶入皆優先以此解析 */
  productId?: string
  internalContact?: string
  note?: string
  greigeFabricCode?: string
  shippingSampleQty?: number
  unit: DyeOrder['unit']
  items: DyeOrderItemInput[]
}

/** 建立染整單草稿：生管可直接開單，不需等待表3或色號判斷完成，此時尚未觸發委外加工 */
/**
 * 表4 明細的預期縮率與指染數量（決策159、160）：縮率未填時取同一產品＋同一染整廠的實績平均，
 * 沒有實績用預設 5%；指染數量未填依縮率由成品數量推算。有填就照填的——三個欄位皆可手動改。
 */
function shrinkageFields(
  finishedQty: number,
  shrinkagePct?: number,
  inDyeQty?: number,
  recommend?: { product?: Product; dyeVendorId?: string },
) {
  const pct =
    shrinkagePct ?? recommendedShrinkage(recommend?.product, recommend?.dyeVendorId)?.pct ?? DEFAULT_SHRINKAGE_PCT
  return { expectedShrinkagePct: pct, inDyeQty: inDyeQty ?? inDyeQtyFromShrinkage(finishedQty, pct) }
}

export function createDyeOrder(input: DyeOrderInput): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '建立')
  const notice = packingNotices.find((n) => n.id === input.parentId)
  if (!notice) throw new Error(`包裝通知單 ${input.parentId} 不存在`)
  const id = nextDyeOrderId(input.parentId)
  const items: DyeOrderItem[] = input.items.map((item, i) => {
    // 勾選「無色號」或已手動指定色樣編號時，皆不再查詢歷史色號（亦不觸發表3）
    const resolved = item.noSampleCode
      ? { sampleCode: undefined, lastUsedAt: undefined, dyeRequestId: undefined }
      : item.sampleCode
        ? { sampleCode: item.sampleCode, lastUsedAt: undefined, dyeRequestId: undefined }
        : resolveDyeOrderItemSampleCode(
            input.parentId,
            notice.customerId,
            input.productId,
            input.productName,
            item.color,
            input.vendorId,
          )
    return {
      id: `${id}-L${i + 1}`,
      sourceItemId: item.sourceItemId,
      sourceNoticeId: input.parentId,
      // 彩條唯讀：一律回頭取來源表1 明細的值，不接受畫面傳入
      colorRatios: notice.items.find((ni) => ni.id === item.sourceItemId)?.colorRatios,
      color: item.color,
      vendorProductName: cleanText(item.vendorProductName),
      sampleCode: resolved.sampleCode,
      sampleCodeLastUsedAt: resolved.lastUsedAt,
      dyeRequestId: resolved.dyeRequestId,
      colorMatchStandard: item.colorMatchStandard,
      // 單卷碼數：畫面未填時取表1對應明細的定碼長度換算碼數
      // 以來源明細 id 對回表1，不用索引——畫面上分批建單時明細不一定是表1 的前幾列
      rollYard:
        item.rollYard ?? defaultRollYard(notice.items.find((ni) => ni.id === item.sourceItemId)?.fixedLengthMeter) ?? undefined,
      fabricMaterial: item.fabricMaterial,
      fabricSpec: item.fabricSpec,
      finishedSpec: item.finishedSpec,
      unitPrice: item.unitPrice,
      finishedQty: item.finishedQty,
      ...shrinkageFields(item.finishedQty, item.expectedShrinkagePct, item.inDyeQty, {
        product: resolveProduct(input.productId, input.productName),
        dyeVendorId: input.vendorId,
      }),
    }
  })
  const order: DyeOrder = {
    id,
    parentId: input.parentId,
    status: '草稿',
    dueDate: input.dueDate,
    productName: input.productName,
    productId: input.productId,
    embossing: embossingDisplay(notice.embossing),
    vendorId: input.vendorId,
    internalContact: input.internalContact,
    note: input.note,
    items,
    greigeFabricCode: input.greigeFabricCode,
    shippingSampleQty: input.shippingSampleQty,
    unit: input.unit,
  }
  dyeOrders.unshift(order)
  return delay(order)
}

/** 表4 草稿是否還在生管手上（未送簽）：只有這種草稿可以被移出或移入明細 */
const isOpenDyeDraft = (o: DyeOrder) => o.status === '草稿' && draftApprovalState(o) === '未送簽'

/** 表1 明細是否就是這張表4 的產品：有產品編號就比編號（同品名不同規格分支是不同商品），否則比品名 */
function isSameDyeProduct(order: Pick<DyeOrder, 'productId' | 'productName'>, item: PackingNoticeItem): boolean {
  return order.productId && item.productId ? order.productId === item.productId : order.productName === item.roricaProductName
}

/**
 * 表4 草稿加入其他表1 的明細（決策163）：同一產品＋同一染整廠的布一起投染。
 *
 * 只收同一產品（染整廠是單頭欄位，加進來的列一律照本單）；不同產品不合併。
 * 表4 明細與表1 一列對一列，整列搬過來：還在別張「未送簽」表4 草稿上的列從那張移過來，移空的草稿刪除；
 * 已送簽、已生效的表4 上的列不能動。色號依該列自己表1 的客戶查（歷史色號以客戶為鍵）。
 */
export function addDyeOrderItemsFromNotices(
  id: string,
  itemIds: string[],
): Promise<{ order: DyeOrder; removedDraftIds: string[] }> {
  assertCanAct(getCurrentAccount(), '表4', '編輯草稿')
  const current = dyeOrders.find((d) => d.id === id)
  if (!current) throw new Error(`染整單 ${id} 不存在`)
  if (!isOpenDyeDraft(current)) throw new Error('僅未送簽的草稿可加入明細')
  if (itemIds.length === 0) throw new Error('請至少勾選一筆明細')

  const located = [...new Set(itemIds)].map((itemId) => {
    const found = locateNoticeItem(itemId)
    if (!found) throw new Error(`查無表1 明細 ${itemId}`)
    if (found.notice.status !== '生效') throw new Error(`${found.notice.id} 尚未生效或已結案，不可加入染整單`)
    if (!isSameDyeProduct(current, found.item)) {
      throw new Error(`${found.notice.id} 的 ${found.item.roricaProductName} 與本單產品不同，不同產品不可合併在同一張染整單`)
    }
    const holder = dyeOrders.find((d) => d.items.some((i) => i.sourceItemId === itemId))
    if (holder?.id === id) throw new Error(`${found.item.roricaProductName}／${found.item.color} 已在本單`)
    if (holder && !isOpenDyeDraft(holder)) {
      throw new Error(`${found.notice.id} 的 ${found.item.color} 已在染整單 ${holder.id}（已送簽或已生效），不可移動`)
    }
    return { ...found, holderId: holder?.id }
  })

  const removed: string[] = []
  new Set(located.map((l) => l.holderId).filter((v): v is string => Boolean(v))).forEach((holderId) => {
    const idx = dyeOrders.findIndex((d) => d.id === holderId)
    const moving = new Set(located.filter((l) => l.holderId === holderId).map((l) => l.item.id))
    const items = dyeOrders[idx].items.filter((i) => !moving.has(i.sourceItemId ?? ''))
    if (items.length === 0) {
      dyeOrders.splice(idx, 1)
      removed.push(holderId)
    } else {
      dyeOrders[idx] = { ...dyeOrders[idx], items }
    }
  })

  const idx = dyeOrders.findIndex((d) => d.id === id)
  const order = dyeOrders[idx]
  const product = resolveProduct(order.productId, order.productName)
  let seq = order.items.reduce((max, i) => {
    const n = Number(i.id.slice(i.id.lastIndexOf('-L') + 2))
    return Number.isInteger(n) && n > max ? n : max
  }, 0)
  const newItems: DyeOrderItem[] = located.map(({ notice, item }) => {
    const resolved = resolveDyeOrderItemSampleCode(
      notice.id,
      notice.customerId,
      order.productId,
      order.productName,
      item.color,
      order.vendorId,
    )
    seq += 1
    return {
      id: `${order.id}-L${seq}`,
      sourceItemId: item.id,
      sourceNoticeId: notice.id,
      colorRatios: item.colorRatios,
      color: item.color,
      sampleCode: resolved.sampleCode,
      sampleCodeLastUsedAt: resolved.lastUsedAt,
      dyeRequestId: resolved.dyeRequestId,
      rollYard: defaultRollYard(item.fixedLengthMeter) ?? undefined,
      fabricMaterial: product?.material,
      fabricSpec: product?.greigeSpec,
      finishedSpec: product?.finishedSpec,
      finishedQty: item.yard,
      ...shrinkageFields(item.yard, undefined, undefined, { product, dyeVendorId: order.vendorId }),
    }
  })
  const updated: DyeOrder = { ...order, items: [...order.items, ...newItems] }
  updated.embossing = mergedEmbossing(dyeOrderNoticeIds(updated)) ?? order.embossing
  dyeOrders[idx] = updated
  return delay({ order: updated, removedDraftIds: removed })
}

/** 從表4 草稿移除某張合併進來的表1（決策163）；主表1 不可移除——單號取自它 */
export function removeNoticeFromDyeOrder(id: string, noticeId: string): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '編輯草稿')
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (!isOpenDyeDraft(current)) throw new Error('僅未送簽的草稿可調整明細')
  if (noticeId === current.parentId) throw new Error('主表1 不可移除——單號取自它')
  const items = current.items.filter((i) => dyeItemNoticeId(current, i) !== noticeId)
  if (items.length === current.items.length) throw new Error(`本單沒有 ${noticeId} 的明細`)
  const updated: DyeOrder = { ...current, items }
  updated.embossing = mergedEmbossing(dyeOrderNoticeIds(updated)) ?? current.embossing
  dyeOrders[idx] = updated
  return delay(updated)
}

/**
 * 更新染單各列色樣編號：染單不受表3卡控，此欄位在結案（已完成）前皆可修改，
 * 不限於表3回填的時機——生管拿到染整廠回覆即可直接於染單補填或更正。
 */
export function updateDyeOrderSampleCodes(id: string, sampleCodeByItem: Record<string, string>): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '編輯草稿')
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (current.status === '已完成') throw new Error('已完成的染整單不可修改色樣編號')
  const updated: DyeOrder = {
    ...current,
    items: current.items.map((item) => {
      if (!(item.id in sampleCodeByItem)) return item
      const next = sampleCodeByItem[item.id].trim()
      // 手動改動後即脫離歷史色號沿用關係，一併清除重新覆色提醒的依據
      return next === (item.sampleCode ?? '')
        ? item
        : { ...item, sampleCode: next || undefined, sampleCodeLastUsedAt: undefined }
    }),
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/**
 * 表4 草稿的明細欄位：加工單價與指染數量（2026/09/24）。
 *
 * 兩欄都是建單當下才知道的資訊——單價要跟染整廠談過、指染數量看胚布在不在廠，
 * 系統帶不出來，故草稿階段留給人補。**僅草稿可改**：轉生效等於已對外發包，
 * 單價變成雙方談定的價格，指染數量則改由胚布到貨（confirmGreigeArrival）
 * 與結案歸零這兩個時點推動，不再手改。
 *
 * 未出現在 input 裡的明細一律原樣保留，只送有改到的那幾列。
 */
export interface DyeOrderItemDraftInput {
  /** 留空（undefined）代表清除單價，回到「未談定」 */
  unitPrice?: number
  inDyeQty?: number
  /** 成品數量（決策159 起草稿可改）：未傳時維持原值 */
  finishedQty?: number
  /** 預期縮率（%，決策159）：未傳時維持原值 */
  expectedShrinkagePct?: number
  /** 廠商品名（決策158）：有傳這個鍵才更新，空白即清除 */
  vendorProductName?: string
}

export function updateDyeOrderItems(id: string, itemsById: Record<string, DyeOrderItemDraftInput>): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '編輯草稿')
  const idx = dyeOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改加工單價與指染數量')
  if (draftApprovalState(current) === '待簽核') throw new Error('本單已送簽，草稿唯讀；要修改請先請管理層退回')

  for (const [itemId, input] of Object.entries(itemsById)) {
    if (!current.items.some((i) => i.id === itemId)) throw new Error(`染整單 ${id} 沒有明細 ${itemId}`)
    if (input.unitPrice != null && (!Number.isFinite(input.unitPrice) || input.unitPrice < 0)) {
      throw new Error('加工單價不可為負數')
    }
    if (input.inDyeQty != null && (!Number.isFinite(input.inDyeQty) || input.inDyeQty < 0)) {
      throw new Error('指染數量不可為負數')
    }
    if (input.finishedQty != null && (!Number.isFinite(input.finishedQty) || input.finishedQty < 0)) {
      throw new Error('成品數量不可為負數')
    }
    if (input.expectedShrinkagePct != null && (!Number.isFinite(input.expectedShrinkagePct) || input.expectedShrinkagePct < 0)) {
      throw new Error('預期縮率不可為負數')
    }
    if (input.expectedShrinkagePct != null && input.expectedShrinkagePct >= 100) {
      throw new Error('預期縮率須小於 100%')
    }
  }

  const updated: DyeOrder = {
    ...current,
    items: current.items.map((item) => {
      const input = itemsById[item.id]
      if (!input) return item
      return {
        ...item,
        unitPrice: input.unitPrice,
        // 指染數量沒有「未填」這個狀態（三段式庫存要拿它去加總），留空即 0
        inDyeQty: input.inDyeQty ?? 0,
        finishedQty: input.finishedQty ?? item.finishedQty,
        expectedShrinkagePct: input.expectedShrinkagePct ?? item.expectedShrinkagePct,
        vendorProductName: 'vendorProductName' in input ? cleanText(input.vendorProductName) : item.vendorProductName,
      }
    }),
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/**
 * 生管確認後正式建單：狀態變為生效，此時才觸發委外加工。
 * 三段式庫存此時「不」變動——委外染整路徑的胚布直送染整廠、不經皇加倉庫，
 * 染單建立當下不需要胚布已到貨，要等胚布實際到廠確認才登記指染數量，
 * 見 confirmGreigeArrival。
 */
export interface DyeOrderDraftInput {
  dueDate: string
  vendorId: string
  shippingSampleQty?: number
  internalContact?: string
  note?: string
  /**
   * 收布編號（＝廠商給的胚布編號，2026-11-30 起草稿可改）：只影響本單。
   * 空字串＝不另外填，畫面與列印改帶同一張表1、同一產品的表3，或產品主檔這家廠商的編號（見 dyeOrderGreigeCode）；未傳時維持原值。
   */
  greigeFabricCode?: string
}

/** 表4 草稿階段的單頭手動更新：確認正式建單（轉生效）後回復唯讀 */
export function updateDyeOrderDraft(id: string, input: DyeOrderDraftInput): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '編輯草稿')
  const idx = dyeOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改')
  if (draftApprovalState(current) === '待簽核') throw new Error('本單已送簽，草稿唯讀；要修改請先請管理層退回')
  const updated: DyeOrder = {
    ...current,
    dueDate: input.dueDate,
    vendorId: input.vendorId,
    shippingSampleQty: input.shippingSampleQty,
    internalContact: input.internalContact?.trim() ? input.internalContact : undefined,
    note: input.note?.trim() ? input.note : undefined,
    greigeFabricCode:
      input.greigeFabricCode === undefined ? current.greigeFabricCode : input.greigeFabricCode.trim() || undefined,
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/**
 * 表4 撤回生效（決策132）：生效 → 草稿。
 *
 * **胚布到貨後不可撤回**（皇加指定）：greigeArrivedAt 一有值就代表布已經可以下鍋，
 * 轉生效當下登記的指染數量也已經成立。此時收回單子救不了已經投入的布，
 * 只會讓庫存的兩段（成品數量／指染數量）與單據狀態互相矛盾。
 * 真的要處理，該走的是異常而不是撤回。
 */
export function withdrawDyeOrder(id: string, reason: string): Promise<DyeOrder> {
  const withdrawal = buildWithdrawal('表4', reason)
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (current.status !== '生效') throw new Error('僅「生效」的染整單可撤回草稿')
  if (current.greigeArrivedAt) {
    throw new Error('胚布已到貨（已登記指染），不可撤回——布已可投入染整，收回單子救不了已經下鍋的布')
  }
  const updated: DyeOrder = {
    ...current,
    status: '草稿',
    // 撤回後須重新送簽、重新簽核（決策153）
    approvalState: '未送簽',
    withdrawals: [...(current.withdrawals ?? []), withdrawal],
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/** 表4 送簽（決策153）：草稿轉唯讀，進入管理層的待簽清單；狀態仍是草稿 */
export function submitDyeOrderForApproval(id: string): Promise<DyeOrder> {
  const account = requireCurrentAccount()
  assertCanAct(account, '表4', '送簽')
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可送簽')
  if (draftApprovalState(current) !== '未送簽') throw new Error('本單已送簽，等待管理層簽核')
  if (!current.vendorId) throw new Error('請先選擇委外加工廠再送簽')
  const updated: DyeOrder = {
    ...current,
    approvalState: '待簽核',
    submittedAt: dayjs().toISOString(),
    submittedByAccountId: account.id,
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/** 表4 退回草稿（決策153，規則同表1）：待簽核 → 未送簽；原因必填、逐次留存 */
export function rejectDyeOrder(id: string, reason: string): Promise<DyeOrder> {
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表4', '退回')
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，生管無從修正')
  if (current.status !== '草稿' || draftApprovalState(current) !== '待簽核') {
    throw new Error('僅「待簽核」的染整單可退回草稿')
  }
  const updated: DyeOrder = {
    ...current,
    approvalState: '未送簽',
    rejections: [...(current.rejections ?? []), { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() }],
  }
  dyeOrders[idx] = updated
  return delay(updated)
}

/**
 * 表4 簽核並送出（決策153）：待簽核 → 生效，取代原本生管的「確認正式建單」。
 * 生效當下觸發的事照舊（依胚布到貨日補登指染數量）；職責分離以送簽者判斷，管理層不受約束（決策131）。
 */
export function approveDyeOrder(id: string): Promise<DyeOrder> {
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表4', '簽核並送出', current.submittedByAccountId)
  if (current.status !== '草稿') throw new Error('本單已經生效，不需要再簽核')
  if (draftApprovalState(current) !== '待簽核') throw new Error('本單尚未送簽，無法簽核')
  const now = dayjs().toISOString()
  const updated: DyeOrder = {
    ...current,
    status: '生效',
    approvalState: '已簽核',
    approvedAt: now,
    approvedByAccountId: account.id,
    effectiveAt: now,
  }
  dyeOrders[idx] = updated

  // 染單晚於入庫單建立時（胚布已先買進來放庫存的「有胚」情境），
  // 轉生效當下依關聯胚布訂單的到貨日補登指染數量，不必再等下一張入庫單
  const arrivedPO = updated.purchaseOrderId
    ? purchaseOrders.find((po) => po.id === updated.purchaseOrderId && po.greigeArrivedAt)
    : purchaseOrders.find((po) => po.parentId === updated.parentId && po.type === '胚布' && po.greigeArrivedAt)
  if (arrivedPO?.greigeArrivedAt) applyGreigeArrivalToDyeOrder(idx, arrivedPO.greigeArrivedAt)

  return delay(dyeOrders[idx])
}

/**
 * 胚布到貨登記指染：由胚布訂單的表6入庫單結案時觸發，非染單自身的人工動作。
 * 貨到才代表胚布可投入染整，故此時才把各列的成品數量整批登記為指染數量
 * （成品數量本身不動，它是該列應產出的量）；已完成的染單不再變動。
 */
function applyGreigeArrivalToDyeOrder(idx: number, arrivedAt: string): void {
  const current = dyeOrders[idx]
  if (current.status === '已完成') return
  dyeOrders[idx] = {
    ...current,
    greigeArrivedAt: current.greigeArrivedAt ?? arrivedAt,
    /**
     * 指染數量不再覆蓋為成品數量（決策161，覆蓋決策159 的到貨規則）：
     * 成品數量是扣掉縮率之後的實際數字，指染數量是為了達到成品數量而抓的容許值，兩者本來就不同；
     * 到貨就把指染改成成品，等於把多抓的縮率份量抹掉，投胚量與縮率實績也跟著失真。
     * 只有還沒有指染數量的列（本欄位改意義前的舊單）依預期縮率補上
     */
    items: current.items.map((item) =>
      item.inDyeQty > 0 ? item : { ...item, inDyeQty: inDyeQtyFromShrinkage(item.finishedQty, shrinkagePctOf(item)) },
    ),
  }
}

/**
 * 胚布入庫結案時，連動這張胚布表2 對應的染單登記胚布到貨（指染數量照舊，決策161）。
 * 決策163 起以染單記的來源表2 單號對應；舊資料沒有單號時才退回「同一張主表1」。
 */
function applyGreigeArrivalForPurchaseOrder(po: PurchaseOrder, arrivedAt: string): void {
  dyeOrders.forEach((order, idx) => {
    if (order.purchaseOrderId ? order.purchaseOrderId !== po.id : order.parentId !== po.parentId) return
    if (order.status === '草稿') return
    applyGreigeArrivalToDyeOrder(idx, arrivedAt)
  })
}

/**
 * 大貨樣確認送樣：完整送樣子流程，不通過不設次數上限，選「不通過」後該筆鎖定不可修改、自動新增下一筆送樣紀錄。
 * 「通過」為染單結案的唯一判定條件，通過的當下同時發生兩件事（無需另一道人工結案動作）：
 * 1) 染單狀態變更為「已完成」，各列指染數量歸零（貨已染完，不再在染整中）；
 * 2) 建立表6入庫單草稿（來源：委外加工）。
 * 另回頭結案關聯的表2胚布送染整訂購單。實際交付數量的對照另由表6入庫確認時記錄，不在此登記。
 */
export function submitDyeOrderLargeSample(id: string, result: '通過' | '不通過', reason?: string): Promise<DyeOrder> {
  assertCanAct(getCurrentAccount(), '表4', '結案')
  const idx = dyeOrders.findIndex((d) => d.id === id)
  if (idx === -1) throw new Error(`染整單 ${id} 不存在`)
  const current = dyeOrders[idx]
  const submission = {
    id: `${current.id}-SAMPLE${(current.largeSampleSubmissions?.length ?? 0) + 1}`,
    submittedAt: dayjs().toISOString(),
    result,
    reason: result === '不通過' ? reason : undefined,
  }
  const submissions = [...(current.largeSampleSubmissions ?? []), submission]

  if (result !== '通過') {
    const rejected: DyeOrder = { ...current, largeSampleSubmissions: submissions }
    dyeOrders[idx] = rejected
    return delay(rejected)
  }

  // 投胚量：無 OCR 廠商單據標示值時，取染單各列的指染數量合計（決策160）——
  // 指染數量自決策159 起就是「投入染整的胚布量」；舊單沒有指染數量（為 0）的列退回成品數量
  const pledgedQty = current.items.reduce((sum, item) => sum + (item.inDyeQty || item.finishedQty), 0)
  const updated: DyeOrder = {
    ...current,
    largeSampleSubmissions: submissions,
    largeSampleConfirmedAt: submission.submittedAt,
    status: '已完成',
    // 指染數量不再歸零（決策159）：它記的是當初投了多少胚布去染，結案後仍要能與實際入庫數量對照縮率
  }
  dyeOrders[idx] = updated

  /**
   * 染整完成後的去向分岔：
   * 來源表1明細有指定「加工方法」的品項，染完還要送二次加工，貨不會直接進倉，
   * 故改為自動建立表5二次加工單草稿，入庫單留待表5結案時才建立；
   * 沒有加工方法的品項則維持原本做法，直接建立表6入庫單草稿。
   * 一張染單同時含兩種品項時兩張單都會建立，各自帶各自的品項與投胚量。
   */
  /**
   * 判斷染單各列是否需要二次加工：以來源表1 明細 id 對回（合併單各列來自不同表1，決策163）；
   * 舊資料沒有來源 id 時，退回在主表1 以「產品分支（查無則品名）＋顏色」比對，不用索引位置。
   */
  const sourceItemOf = (item: DyeOrderItem) =>
    locateNoticeItem(item.sourceItemId)?.item ??
    (packingNotices.find((n) => n.id === dyeItemNoticeId(updated, item))?.items ?? []).find(
      (n) =>
        n.color === item.color &&
        (updated.productId && n.productId ? n.productId === updated.productId : n.roricaProductName === updated.productName),
    )
  const plainPledgedQty = updated.items.reduce(
    (sum, item) => (sourceItemOf(item)?.processingMethod ? sum : sum + item.finishedQty),
    0,
  )
  /**
   * 需要二次加工的品項只取「本張染單自己的明細」——同一張表1可能有多張染單（依產品分支分組），
   * 若直接掃全表1的明細，沒有加工品項的那張染單結案時也會誤建二次加工單，
   * 並把來源染單記成自己，導致下游入庫單沿鏈回推到錯的染單。
   */
  const processingSourceItems = updated.items
    .map((item) => sourceItemOf(item))
    .filter((item): item is PackingNoticeItem => Boolean(item?.processingMethod))

  /**
   * 二次加工單依來源表1 各開一張（決策163）：加工廠要照客戶的包裝要求作業，包裝設定是跟著表1 走的，
   * 合併的染單結案時不能把兩張表1 的貨開在同一張表5。
   */
  const processingByNotice = new Map<string, PackingNoticeItem[]>()
  processingSourceItems.forEach((item) => {
    const noticeId = locateNoticeItem(item.id)?.notice.id ?? updated.parentId
    processingByNotice.set(noticeId, [...(processingByNotice.get(noticeId) ?? []), item])
  })
  processingByNotice.forEach((items, noticeId) => autoCreateSecondaryProcessingDraft(noticeId, items, updated.id))

  if (processingSourceItems.length === 0 || plainPledgedQty > 0) {
    createGoodsReceiptDraft(
      updated.parentId,
      '委外加工',
      { type: '染單', id: updated.id },
      processingSourceItems.length === 0 ? pledgedQty : plainPledgedQty,
    )
  }

  /**
   * 胚布訂單－送染整：被動監聽關聯的表4染單狀態變為「已完成」，回頭結案表2訂購單（非訂購單自身動作）。
   * 一張表2 依產品可能開出好幾張表4，**全部**完成才結案表2（決策163，原本第一張完成就結案）。
   */
  const poIdx = updated.purchaseOrderId
    ? purchaseOrders.findIndex((p) => p.id === updated.purchaseOrderId)
    : purchaseOrders.findIndex((p) => p.parentId === updated.parentId && p.type === '胚布' && p.hasDyeVendor)
  if (poIdx !== -1 && purchaseOrderDyeOrders(purchaseOrders[poIdx], dyeOrders).every((d) => d.status === '已完成')) {
    purchaseOrders[poIdx] = { ...purchaseOrders[poIdx], status: '已完成' }
  }

  return delay(updated)
}

// ---------- 表6 入庫單 ----------

export function updateGoodsReceiptRolls(id: string, rolls: GoodsReceiptRoll[]): Promise<GoodsReceipt> {
  assertCanAct(getCurrentAccount(), '表6', '複核')
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  const updated: GoodsReceipt = { ...goodsReceipts[idx], rolls }
  goodsReceipts[idx] = updated
  return delay(updated)
}

/** 更新投胚量：優先取 OCR 辨識廠商單據標示值，此處為人工覆核／輸入介面 */
export function updateGoodsReceiptPledgedQty(id: string, pledgedQty: number | undefined): Promise<GoodsReceipt> {
  assertCanAct(getCurrentAccount(), '表6', '複核')
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  const updated: GoodsReceipt = { ...goodsReceipts[idx], pledgedQty }
  goodsReceipts[idx] = updated
  return delay(updated)
}

/** 用途：人工選擇的分類欄位，比照舊系統代碼 */
export function updateGoodsReceiptPurpose(id: string, purpose: GoodsReceipt['purpose']): Promise<GoodsReceipt> {
  assertCanAct(getCurrentAccount(), '表6', '複核')
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  const updated: GoodsReceipt = { ...goodsReceipts[idx], purpose }
  goodsReceipts[idx] = updated
  return delay(updated)
}

export interface GoodsReceiptVendorInfoInput {
  vendorId?: string
  vendorShipmentNo?: string
  vendorShipDate?: string
  receiptAttachmentName?: string
}

/** 廠商名稱／廠商出貨單號／出貨日期（OCR辨識）／原始收據附件，此處為人工覆核／輸入介面 */
export function updateGoodsReceiptVendorInfo(id: string, input: GoodsReceiptVendorInfoInput): Promise<GoodsReceipt> {
  assertCanAct(getCurrentAccount(), '表6', '複核')
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  const updated: GoodsReceipt = { ...goodsReceipts[idx], ...input }
  goodsReceipts[idx] = updated
  return delay(updated)
}

/**
 * 將入庫的每一卷對應回表1包裝通知單的明細列：
 * 1) 布卷本身已指定來源明細（OCR 比對或倉管人工指定）者優先採用；
 * 2) 其餘依明細順序「填滿一列的碼數再換下一列」配額，避免用輪替（i % 明細數）把
 *    第 n 卷隨機套到第 n 筆明細上，造成品名／顏色／規格分支張冠李戴。
 */
function assignRollsToNoticeItems(receipt: GoodsReceipt, items: PackingNoticeItem[]): (PackingNoticeItem | undefined)[] {
  const remaining = items.map((item) => item.yard)
  let cursor = 0
  return receipt.rolls.map((roll) => {
    if (roll.sourceItemId) {
      const explicit = items.find((i) => i.id === roll.sourceItemId)
      if (explicit) return explicit
    }
    if (items.length === 0) return undefined
    while (cursor < items.length - 1 && remaining[cursor] <= 0) cursor += 1
    const item = items[cursor]
    remaining[cursor] -= roll.length
    return item
  })
}

/** 依入庫單關聯上游的表1 明細，推算每卷布卷應對應的品名／顏色／規格分支 */
function buildFabricLabelsForReceipt(receipt: GoodsReceipt): { label: FabricLabel; sourceItemId?: string }[] {
  const items = receiptNoticeItems(receipt, { packingNotices, purchaseOrders, dyeOrders, secondaryProcessingOrders })
  const assigned = assignRollsToNoticeItems(receipt, items)
  /**
   * 條碼流水號在同一「胚布編號」下全域接續，不直接沿用廠商單據上的卷號——
   * 不同廠商（染整廠／加工廠／供應商）的單據卷號各自從 1 起算，同一支胚布編號的兩張入庫單
   * 會產生一模一樣的條碼，出貨扣帳時以捲號比對就會重複扣到同一捲。
   * 廠商單據上的卷號仍完整保留於入庫單 rolls.rollNo，不會遺失。
   */
  const seqByPrefix = new Map<string, number>()
  const nextSeq = (prefix: string): number => {
    if (!seqByPrefix.has(prefix)) {
      seqByPrefix.set(
        prefix,
        fabricLabels
          .filter((l) => rollCodePrefixAndSeq(l.rollCode).prefix === prefix)
          .reduce((max, l) => Math.max(max, rollCodePrefixAndSeq(l.rollCode).seq), 0),
      )
    }
    const seq = (seqByPrefix.get(prefix) ?? 0) + 1
    seqByPrefix.set(prefix, seq)
    return seq
  }
  return receipt.rolls.map((roll, i) => {
    const item = assigned[i]
    const product = item ? resolveProduct(item.productId, item.roricaProductName) : undefined
    // 條碼／序號格式為「胚布編號＋流水號」，如 T3268305-01
    const codePrefix = product?.greigeFabricCode ?? item?.roricaProductName ?? receipt.id
    return {
      sourceItemId: item?.id,
      label: {
        id: `${receipt.id}-L${roll.rollNo}`,
        receiptId: receipt.id,
        rollCode: `${codePrefix}-${pad(nextSeq(codePrefix), 2)}`,
        productName: item?.roricaProductName ?? product?.productName ?? '未指定品名',
        // 帶上產品編號，庫存比對才能區分同品名的不同規格分支
        productId: product?.id,
        composition: product?.material,
        color: item?.color ?? '未指定',
        width: product?.width ?? 0,
        // 幅寬原文供標籤列印（決策115）；主檔未提供原文時留空，標籤退回印 width
        widthSpec: product?.widthSpec,
        // 批號為廠商單據上的批次號，由 OCR 帶入或倉管補填；未提供則留空，不自行造號
        batchCode: roll.batchCode,
        // 倉儲版號：入庫單布卷明細必填，原值帶進布卷資料（不印在實體標籤上）
        storagePalletNo: roll.storagePalletNo?.trim() || undefined,
        length: roll.length,
        unit: 'Yard',
        status: '在庫',
      },
    }
  })
}

/**
 * 由入庫單沿關聯鏈解析出「本張入庫單對應的那一張染單」。
 * 委外加工路徑有兩個觸發點：染單結案（關聯單據＝染單）與二次加工單結案（關聯單據＝二次加工單，
 * 需再經 dyeOrderId 轉一手）。同一張表1可能有多張染單（依產品分支分組），
 * 故一律以單號解析，不可用「主號＋已完成」抓第一張，否則會貼到錯的染單。
 * 舊資料沒有關聯單號時，才退回以主號比對已完成的染單。
 */
/**
 * 縮率實績（決策160）：委外加工的入庫單確認入庫時，把這次的實際縮率記到商品主檔。
 * 每次都記一筆、不覆蓋；同一張入庫單只記一次（重複確認不會重複記）。
 * 沒有投胚量算不出縮率時不記——寧可少一筆，也不要記一個錯的數字拉偏平均。
 */
function recordShrinkage(receipt: GoodsReceipt, dyeOrder: DyeOrder): void {
  const rate = goodsReceiptShrinkageRate(receipt)
  if (rate === null || !receipt.pledgedQty) return
  const product = resolveProduct(dyeOrder.productId, dyeOrder.productName)
  if (!product) return
  const pIdx = products.findIndex((p) => p.id === product.id)
  if (pIdx === -1 || products[pIdx].shrinkageRecords?.some((r) => r.receiptId === receipt.id)) return
  const record: ShrinkageRecord = {
    receiptId: receipt.id,
    dyeOrderId: dyeOrder.id,
    dyeVendorId: dyeOrder.vendorId,
    pledgedQty: receipt.pledgedQty,
    receivedQty: receipt.rolls.reduce((sum, r) => sum + r.length, 0),
    ratePct: Math.round(rate * 1000) / 10,
    recordedAt: dayjs().toISOString(),
  }
  products[pIdx] = { ...products[pIdx], shrinkageRecords: [...(products[pIdx].shrinkageRecords ?? []), record] }
}

function resolveDyeOrderIndexForReceipt(receipt: GoodsReceipt): number {
  if (receipt.relatedDocType === '染單' && receipt.relatedDocId) {
    return dyeOrders.findIndex((d) => d.id === receipt.relatedDocId)
  }
  if (receipt.relatedDocType === '二次加工單' && receipt.relatedDocId) {
    const spo = secondaryProcessingOrders.find((o) => o.id === receipt.relatedDocId)
    if (spo?.dyeOrderId) return dyeOrders.findIndex((d) => d.id === spo.dyeOrderId)
    // 人工開立的二次加工單沒有來源染單，僅能以主號回推
    return dyeOrders.findIndex((d) => d.parentId === receipt.parentId && d.status === '已完成')
  }
  return dyeOrders.findIndex((d) => d.parentId === receipt.parentId && d.status === '已完成')
}

/**
 * 標記入庫單狀態；標記為「已完成」時：
 * 1) 依規則觸發表7布卷條碼標籤（每卷入庫布卷各一張），並自動建立／併入表8出貨單草稿
 *    （無庫存路徑：貨剛入庫才匯入表8，兩個進入點之一）；
 * 2) 委外加工送染整路徑：於表1包裝通知單、表4染整單新增「實際入庫數量對照」區塊；
 * 3) 純採購路徑（直採大貨-成品／胚布）：回頭結案對應的表2訂購單，
 *    委外加工路徑則不需再結案（表4染單於大貨樣通過當下已完成）。
 */
/**
 * 表6 退回複核（決策132；動作本身是「撤回草稿」，皇加指定畫面文字為「退回複核」）：
 * 已複核 → 草稿。
 *
 * **確認入庫之後不可退回。** 入庫會產生布卷與條碼標籤，並把明細併進表8 出貨單；
 * 退回只改這張單的狀態，不會讓那些布卷與標籤一併消失。
 * 而布卷狀態「一律只能經由單據觸發改變」是稽核軌跡的底線（主文件決策61-3），
 * 由這裡去刪布卷等於自己把那條底線鑽掉。入庫錯了要沖正，該是另一張單的事。
 */
export function withdrawGoodsReceiptReview(id: string, reason: string): Promise<GoodsReceipt> {
  const withdrawal = buildWithdrawal('表6', reason)
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  const current = goodsReceipts[idx]
  if (current.status !== '已複核') throw new Error('僅「已複核」的入庫單可退回複核')
  const updated: GoodsReceipt = {
    ...current,
    status: '草稿',
    withdrawals: [...(current.withdrawals ?? []), withdrawal],
  }
  goodsReceipts[idx] = updated
  return delay(updated)
}

export function setGoodsReceiptStatus(id: string, status: GoodsReceipt['status']): Promise<GoodsReceipt> {
  // 複核與確認入庫是矩陣上兩個獨立動作，分開檢查——個別排除其一時才擋得住
  assertCanAct(getCurrentAccount(), '表6', status === '已複核' ? '複核' : '確認入庫')
  const idx = goodsReceipts.findIndex((r) => r.id === id)
  if (idx === -1) throw new Error(`入庫單 ${id} 不存在`)
  if (status === '已複核' && goodsReceipts[idx].rolls.some((r) => r.ocrConfidence === '低' && !r.reviewed)) {
    throw new Error('尚有低信心度欄位待人工複核，請先勾選「已人工複核」')
  }
  // 倉儲版號必填（2026/12/14）：複核與完成入庫都檢查——早於本欄位就已複核的單，要先退回複核補填
  const missingPallet = goodsReceipts[idx].rolls.filter((r) => !r.storagePalletNo?.trim())
  if (missingPallet.length > 0) {
    throw new Error(
      `尚有 ${missingPallet.length} 卷未填倉儲版號（疋號 ${missingPallet.map((r) => r.rollNo).join('、')}）` +
        (status === '已複核' ? '，請先填寫' : '，請先退回複核補填'),
    )
  }
  const updated: GoodsReceipt = { ...goodsReceipts[idx], status }
  goodsReceipts[idx] = updated

  if (status === '已完成' && !fabricLabels.some((l) => l.receiptId === updated.id)) {
    const built = buildFabricLabelsForReceipt(updated)
    fabricLabels.unshift(...built.map((b) => b.label))

    /**
     * 布卷併入表8 草稿：依每卷對應的表1 明細，分別併入**各自表1** 的出貨單草稿（決策163）——
     * 合併的表2／表4 入庫的貨屬於好幾張表1，不能全丟進主表1 那張。對不到明細的卷才歸主表1。
     *
     * 一卷一列、數量為該卷長度，但不預帶條碼——與有現貨路徑同一套做法，由倉管出貨時掃描帶入；
     * 這批卷改以庫存預留鎖給這張表1（出別卷時預留跟著換，見 rebindReservationToShippedRolls）。
     */
    const groups = new Map<string, { notice: PackingNotice; item?: PackingNoticeItem; sourceItemId?: string; labels: FabricLabel[] }>()
    built.forEach(({ label, sourceItemId }) => {
      const located = locateNoticeItem(sourceItemId)
      const notice = located?.notice ?? packingNotices.find((n) => n.id === updated.parentId)
      if (!notice) return
      const key = `${notice.id}|${sourceItemId ?? ''}|${label.productName}|${label.color}`
      const group = groups.get(key) ?? { notice, item: located?.item, sourceItemId, labels: [] }
      group.labels.push(label)
      groups.set(key, group)
    })
    groups.forEach(({ notice, item: sourceItem, sourceItemId, labels }) => {
      const first = labels[0]
      const yard = Number(labels.reduce((sum, l) => sum + rollYard(l), 0).toFixed(2))

      // 預留給這張表1：同一項明細已有預留（分批入庫）就併進去，否則新建
      if (sourceItem) {
        const resIdx = stockReservations.findIndex((r) => r.packingNoticeItemId === sourceItem.id && r.status === '預留中')
        if (resIdx !== -1) {
          const r = stockReservations[resIdx]
          stockReservations[resIdx] = {
            ...r,
            rollCodes: [...new Set([...r.rollCodes, ...labels.map((l) => l.rollCode)])],
            qty: Number((r.qty + yard).toFixed(2)),
          }
        } else {
          reserveRollsForItem(notice, sourceItem, labels, undefined, false)
        }
      }

      const product = resolveProduct(first.productId ?? sourceItem?.productId, first.productName)
      autoCreateOrAppendShippingOrder(
        notice.id,
        notice.customerId,
        labels.map((label) => {
          const rollLength = Number(rollYard(label).toFixed(2))
          return {
            sourceItemId,
            sourceNoticeId: notice.id,
            customerProductName: sourceItem?.customerProductName,
            roricaProductName: label.productName,
            color: label.color,
            rollCodes: [],
            yard: rollLength,
            meter: Number(yardToMeter(rollLength).toFixed(1)),
            unitPrice: defaultShippingPrice(notice, sourceItem, product),
            note: sourceItem?.note,
          }
        }),
      )
    })
  }

  if (status === '已完成' && updated.source === '委外加工') {
    const actualQty = updated.rolls.reduce((sum, r) => sum + r.length, 0)
    const comparison: ActualReceiptComparison = {
      id: `${updated.id}-CMP`,
      receiptId: updated.id,
      recordedAt: dayjs().toISOString(),
      actualQty,
      unit: 'Yard',
    }
    const noticeIdx = packingNotices.findIndex((n) => n.id === updated.parentId)
    if (noticeIdx !== -1) {
      packingNotices[noticeIdx] = {
        ...packingNotices[noticeIdx],
        actualReceiptComparisons: [...(packingNotices[noticeIdx].actualReceiptComparisons ?? []), comparison],
      }
    }
    const dyeOrderIdx = resolveDyeOrderIndexForReceipt(updated)
    if (dyeOrderIdx !== -1) {
      dyeOrders[dyeOrderIdx] = {
        ...dyeOrders[dyeOrderIdx],
        actualReceiptComparisons: [...(dyeOrders[dyeOrderIdx].actualReceiptComparisons ?? []), comparison],
      }
      recordShrinkage(updated, dyeOrders[dyeOrderIdx])
    }
  }

  /**
   * 結案關聯單據：以入庫單記錄的關聯單號直接結案（舊資料沒有關聯單號時，才退回以主號＋來源類型反推）。
   * 委外加工路徑的上游（染單／二次加工單）在入庫前就已經完成，入庫單只是伴隨動作，不需再結案；
   * 訂購單則相反——入庫完成才是訂購單完成的前提。
   */
  if (status === '已完成' && (updated.source === '直採大貨-成品' || updated.source === '直採大貨-胚布')) {
    const type = updated.source === '直採大貨-成品' ? '成品' : '胚布'
    const poIdx = updated.relatedDocId
      ? purchaseOrders.findIndex((p) => p.id === updated.relatedDocId)
      : purchaseOrders.findIndex((p) => p.parentId === updated.parentId && p.type === type)
    if (poIdx !== -1) {
      const arrivedAt = dayjs().toISOString()
      purchaseOrders[poIdx] = {
        ...purchaseOrders[poIdx],
        status: '已完成',
        // 胚布訂單：入庫結案即代表該批胚布已到貨，可投入染整
        greigeArrivedAt: type === '胚布' ? (purchaseOrders[poIdx].greigeArrivedAt ?? arrivedAt) : purchaseOrders[poIdx].greigeArrivedAt,
      }
      // 胚布到貨連動：這張表2 對應的染單登記到貨（決策163 起以來源表2 單號對應）
      if (type === '胚布') applyGreigeArrivalForPurchaseOrder(purchaseOrders[poIdx], arrivedAt)
    }
  }

  return delay(updated)
}

// ---------- 表7 布卷條碼標籤 ----------
// 表7 非系統畫面／表單，僅為列印在標籤紙上、貼附於布捲上的實體身分標籤；
// 以下邏輯對應的是入庫/分割等實體事件觸發時，系統內部須同步更新的條碼紀錄。

/** 布卷條碼「胚布編號＋流水號」中的流水號部分（最後一個 "-" 之後） */
function rollCodePrefixAndSeq(rollCode: string): { prefix: string; seq: number } {
  const idx = rollCode.lastIndexOf('-')
  const prefix = rollCode.slice(0, idx)
  const seq = Number(rollCode.slice(idx + 1))
  return { prefix, seq: Number.isNaN(seq) ? 0 : seq }
}

/** 同一條碼前綴下的下一個流水號；條碼與記錄識別碼都不可撞到既有的 */
function nextRollSeq(prefix: string, receiptId: string, floor = 0): number {
  let seq =
    fabricLabels
      .filter((l) => rollCodePrefixAndSeq(l.rollCode).prefix === prefix)
      .reduce((max, l) => Math.max(max, rollCodePrefixAndSeq(l.rollCode).seq), floor) + 1
  while (fabricLabels.some((l) => l.id === `${receiptId}-L${seq}` || l.rollCode === `${prefix}-${pad(seq, 2)}`)) seq += 1
  return seq
}

function assertValidLoss(lossLength: number): void {
  if (!(lossLength >= 0)) throw new Error('損耗長度不可為負數')
}

/**
 * 分割布卷（一捲拆成多捲）：原條碼標記為終止狀態，不可再用於出貨等後續操作，但保留紀錄供追溯，
 * 同時記一筆長度異動（異動前原長度→異動後0，原因「已分割」）；
 * 分割產生的新捲條碼直接接續當時最大可用流水號（非原編號的子序號），各自依分割後的長度建立新條碼。
 *
 * 損耗（決策165）：裁切會吃掉一段布，預設 0。第二捲＝原長度－第一捲－損耗，損耗記在第二捲上。
 */
export function splitFabricLabel(id: string, firstLength: number, lossLength = 0): Promise<FabricLabel[]> {
  assertCanAct(getCurrentAccount(), '表7', '分割布卷')
  const idx = fabricLabels.findIndex((l) => l.id === id)
  if (idx === -1) throw new Error(`入庫條碼標籤 ${id} 不存在`)
  const original = fabricLabels[idx]
  if (original.status !== '在庫') throw new Error('僅「在庫」狀態的布卷可以分割')
  // 預留中的布卷（決策170）：預留記的是這個條碼，分割後原條碼終止，預留就指向不存在的捲
  const holder = rollReservedFor(original.rollCode, stockReservations)
  if (holder) throw new Error(`布卷已預留給表1 ${holder}，不可分割；如需分割請先釋放預留`)
  assertValidLoss(lossLength)
  if (!(firstLength > 0) || firstLength + lossLength >= original.length) {
    throw new Error('分割長度＋損耗需大於 0 且小於原布卷長度')
  }
  const secondLength = Number((original.length - firstLength - lossLength).toFixed(2))

  const { prefix, seq: originalSeq } = rollCodePrefixAndSeq(original.rollCode)
  const maxSeq = nextRollSeq(prefix, original.receiptId, originalSeq) - 1

  const now = dayjs().toISOString()
  const terminated: FabricLabel = {
    ...original,
    status: '已終止',
    length: 0,
    lengthHistory: [
      ...(original.lengthHistory ?? []),
      { at: now, beforeLength: original.length, afterLength: 0, reason: lossLength > 0 ? `已分割（損耗 ${lossLength}）` : '已分割' },
    ],
  }
  fabricLabels[idx] = terminated

  const newLabels: FabricLabel[] = [firstLength, secondLength].map((length, i) => ({
    id: `${original.receiptId}-L${maxSeq + i + 1}`,
    receiptId: original.receiptId,
    rollCode: `${prefix}-${pad(maxSeq + i + 1, 2)}`,
    productName: original.productName,
    // 保留產品連結：少了它，新捲在布卷列表就沒有產品編號，庫存比對也分不出是哪個規格分支
    productId: original.productId,
    composition: original.composition,
    color: original.color,
    width: original.width,
    widthSpec: original.widthSpec,
    batchCode: original.batchCode,
    // 分割後兩捲通常還在同一板上，先沿用原捲的倉儲版號
    storagePalletNo: original.storagePalletNo,
    length,
    unit: original.unit,
    status: '在庫',
    splitFromRollCode: original.rollCode,
    lossLength: i === 1 ? lossLength : 0,
  }))
  fabricLabels.unshift(...newLabels)
  return delay(newLabels)
}

/** 可與指定布卷合併的對象：同產品分支、同顏色、同單位、「在庫」且還有長度 */
export function isMergeableRoll(base: FabricLabel, other: FabricLabel): boolean {
  return (
    other.status === '在庫' &&
    other.length > 0 &&
    other.unit === base.unit &&
    other.color === base.color &&
    (base.productId ? other.productId === base.productId : other.productName === base.productName)
  )
}

/**
 * 合併布卷（決策165）：多捲併成一捲，產生新條碼，原條碼全部終止（保留紀錄供追溯）。
 * 新捲長度＝各捲長度合計－損耗（預設 0），損耗記在新捲上。
 * 只能合併同產品分支、同顏色、同單位的「在庫」布卷；已被預留、未完成的出貨單或異常單引用的不可合併——
 * 那些單據記的是舊條碼，合併後會指向已終止的捲。已完成的出貨單只是歷史（部分出貨後的餘捲，決策166），不擋。
 * 新條碼沿用第一捲的條碼前綴，流水號接續該前綴目前最大值。
 */
export function mergeFabricLabels(ids: string[], lossLength = 0): Promise<FabricLabel> {
  assertCanAct(getCurrentAccount(), '表7', '合併布卷')
  const unique = [...new Set(ids)]
  if (unique.length < 2) throw new Error('至少要選兩捲才能合併')
  const sources = unique.map((id) => {
    const label = fabricLabels.find((l) => l.id === id)
    if (!label) throw new Error(`入庫條碼標籤 ${id} 不存在`)
    return label
  })
  const [first] = sources
  for (const label of sources) {
    if (label.status !== '在庫' || !(label.length > 0)) throw new Error(`布卷 ${label.rollCode} 不是可用的「在庫」布卷`)
    if (label !== first && !isMergeableRoll(first, label)) {
      throw new Error(`布卷 ${label.rollCode} 與 ${first.rollCode} 不可合併：須同皇加品名、同顏色、同單位`)
    }
    const hit = rollReferences(label, { openShippingOnly: true }).find((r) => r.ids.length > 0)
    if (hit) {
      throw new Error(`布卷「${label.rollCode}」已被${hit.where}引用（${hit.ids.slice(0, 3).join('、')}），不可合併`)
    }
  }
  assertValidLoss(lossLength)
  const total = sources.reduce((sum, l) => sum + l.length, 0)
  if (lossLength >= total) throw new Error('損耗長度需小於合併前的總長度')

  const { prefix } = rollCodePrefixAndSeq(first.rollCode)
  const seq = nextRollSeq(prefix, first.receiptId)
  const rollCode = `${prefix}-${pad(seq, 2)}`
  const now = dayjs().toISOString()

  for (const label of sources) {
    const idx = fabricLabels.indexOf(label)
    fabricLabels[idx] = {
      ...label,
      status: '已終止',
      length: 0,
      mergedIntoRollCode: rollCode,
      lengthHistory: [
        ...(label.lengthHistory ?? []),
        { at: now, beforeLength: label.length, afterLength: 0, reason: `已合併至 ${rollCode}` },
      ],
    }
  }

  const batchCodes = [...new Set(sources.map((l) => l.batchCode).filter(Boolean))]
  const merged: FabricLabel = {
    id: `${first.receiptId}-L${seq}`,
    receiptId: first.receiptId,
    rollCode,
    productName: first.productName,
    productId: first.productId,
    composition: first.composition,
    color: first.color,
    width: first.width,
    widthSpec: first.widthSpec,
    // 批號不同的布併在一起，標籤上要看得出來源有哪幾批
    batchCode: batchCodes.length > 0 ? batchCodes.join('、') : undefined,
    // 倉儲版號沿用目前這捲（第一捲）；來源捲放在不同板時，合併後請在「編輯布卷資料」改成實際位置
    storagePalletNo: first.storagePalletNo,
    length: Number((total - lossLength).toFixed(2)),
    unit: first.unit,
    status: '在庫',
    mergedFromRollCodes: sources.map((l) => l.rollCode),
    lossLength,
  }
  fabricLabels.unshift(merged)
  return delay(merged)
}

/**
 * 標記布卷為瑕疵／報廢（布卷資料主檔的另一個終態）。
 * 標記後該捲不可再被任何訂單挑選——可用庫存查詢只取「在庫」的布卷，
 * 出貨結案時亦會擋下明細中含瑕疵捲的出貨單（見 completeShippingOrder）。
 * 已完成／已終止／已標記過的布卷不再開放標記。
 */
export function markFabricLabelDefective(id: string, note: string): Promise<FabricLabel> {
  assertCanAct(getCurrentAccount(), '表7', '標記瑕疵')
  const idx = fabricLabels.findIndex((l) => l.id === id)
  if (idx === -1) throw new Error(`入庫條碼標籤 ${id} 不存在`)
  const current = fabricLabels[idx]
  if (current.status === '瑕疵／報廢') throw new Error('此布卷已標記為瑕疵／報廢')
  if (current.status === '已完成' || current.status === '已終止') {
    throw new Error('已完成或已終止的布卷不可標記為瑕疵／報廢')
  }
  const updated: FabricLabel = {
    ...current,
    status: '瑕疵／報廢',
    defectedAt: dayjs().toISOString(),
    defectNote: note.trim() || undefined,
  }
  fabricLabels[idx] = updated
  return delay(updated)
}

// ---------- 表8 出貨單 ----------

export type ShippingOrderItemInput = Omit<ShippingOrderItem, 'meter'>

export interface ShippingOrderInput {
  parentId: string
  customerId: string
  isSampleOrder: boolean
  items: ShippingOrderItemInput[]
  purpose?: ShippingOrder['purpose']
}

/**
 * 表1到表8完整流程：表8有兩個自動進入點——有庫存路徑由表1建立庫存預留時直接匯入；
 * 無庫存路徑則等表6入庫單完成才匯入（貨剛入庫）。兩者皆自動建立／併入同一張出貨單草稿
 * （依包裝單明細帶入），若該包裝通知單已有「草稿」狀態的出貨單草稁則併入明細，否則新建一張。
 */
function autoCreateOrAppendShippingOrder(parentId: string, customerId: string, newItems: ShippingOrderItem[]): void {
  if (newItems.length === 0) return
  // 收貨地址沿表1 續帶（決策40）：PI → 表1 → 表8 為同一筆，只在 PI 填一次
  const sourceNotice = packingNotices.find((n) => n.id === parentId)
  // 售價自 PI 單價帶入（決策45）；已自行填過售價的明細不覆蓋
  const withPrice = newItems.map((item) => ({
    ...item,
    // 自動草稿一張表1 一張（決策163），來源表1 即為主表1；明確記下，日後被移進合併單時仍查得到
    sourceNoticeId: item.sourceNoticeId ?? parentId,
    unitPrice: item.unitPrice ?? piUnitPriceForNoticeItem(sourceNotice, item.sourceItemId),
  }))
  const draftIdx = shippingOrders.findIndex((s) => s.parentId === parentId && s.status === '草稿' && !s.sourceAbnormalId)
  if (draftIdx !== -1) {
    shippingOrders[draftIdx] = { ...shippingOrders[draftIdx], items: [...shippingOrders[draftIdx].items, ...withPrice] }
    return
  }
  const warehouseAccount = accounts.find((a) => a.roles.includes('倉管')) ?? accounts[0]
  shippingOrders.unshift({
    id: nextShippingOrderId(parentId),
    parentId,
    customerId,
    shippingAddress: sourceNotice?.shippingAddress,
    // 幣別記在表8 身上（決策143）：看得到售價的財務沒有表1 檢視權，不能顯示時才回頭查
    currency: sourceNotice?.currency ?? 'NTD',
    markingBoxNos: markingBoxNosFromNotice(sourceNotice),
    status: '草稿',
    shipDate: dayjs().toISOString(),
    isSampleOrder: false,
    items: withPrice,
    operatorAccountId: warehouseAccount.id,
  })
}

/**
 * 表8 明細售價：PI 明細的單價隨表1 一路帶到出貨單（決策45），不必在表8 重打一次。
 * 對位鏈為 表8 明細.sourceItemId → 表1 明細.sourcePiItemId → PI 明細.unitPrice；
 * 未經 PI 的表1（或查無對應列）回傳 undefined，售價仍由倉管於草稿階段自行填寫。
 */
/**
 * 表8 的箱/袋號預設值（決策134）：取自表1 各組嘜頭帶下來的箱/袋號（源頭是 PI）。
 *
 * 索引必須對齊表1 的嘜頭組別——表8 的 markingBoxNos 是以位置對應嘜頭的，
 * 若只收集有填的那幾個，第二組的號碼就會跑到第一組的嘜頭上。
 * 全部沒填時回 undefined，不留下一個空陣列。
 */
function markingBoxNosFromNotice(notice: PackingNotice | undefined): string[] | undefined {
  const boxNos = (notice?.markings ?? []).map((m) => m.boxNo?.trim() ?? '')
  return boxNos.some(Boolean) ? boxNos : undefined
}

/**
 * 表8 明細售價的預設值（決策142）。來源順序：
 *   ① 表1 明細單價——自 PI 帶入或直接建立時輸入，是這筆訂單談定的價格
 *   ② 來源 PI 單價——決策142 之前建立的表1 沒有單價欄，仍要能從 PI 對回來
 *   ③ 商品主檔牌價——由呼叫端以 `?? product?.sellPrice` 接在最後
 *
 * 原本三個自動建立表8 明細的地方都**先**填主檔牌價，後面「沒填才用 PI 單價」因此永遠不成立：
 * 只要主檔有牌價，經過 PI 的訂單到了表8 仍是牌價，不是跟客戶談定的價格。
 */
function noticeItemSalePrice(
  notice: PackingNotice | undefined,
  item: PackingNoticeItem | undefined,
): number | undefined {
  if (!item) return undefined
  return item.unitPrice ?? piUnitPriceForNoticeItem(notice, item.id)
}

/**
 * 自動建立的表8 明細售價（決策142、143）：表1 單價 → 來源 PI 單價 → 主檔牌價。
 *
 * **主檔牌價只在表1 為台幣時才採用**：牌價是台幣（Phase 2 決策41）。
 * 美金訂單的某一列沒有單價時若退回牌價，表8 就會出現一個標著 USD 的台幣數字——
 * 寧可留空讓倉管補，也不要一個看起來合理、其實錯了三十倍的價格。
 */
function defaultShippingPrice(
  notice: PackingNotice | undefined,
  item: PackingNoticeItem | undefined,
  product: Product | undefined,
): number | undefined {
  const fromOrder = noticeItemSalePrice(notice, item)
  if (fromOrder !== undefined) return fromOrder
  return (notice?.currency ?? 'NTD') === 'NTD' ? product?.sellPrice : undefined
}

function piUnitPriceForNoticeItem(notice: PackingNotice | undefined, sourceItemId: string | undefined): number | undefined {
  if (!notice?.sourcePiId || !sourceItemId) return undefined
  const noticeItem = notice.items.find((i) => i.id === sourceItemId)
  if (!noticeItem?.sourcePiItemId) return undefined
  const pi = proformaInvoices.find((x) => x.id === notice.sourcePiId)
  return pi?.items.find((i) => i.id === noticeItem.sourcePiItemId)?.unitPrice
}

/**
 * 表8 單號（決策163）：`主表1-S{n}`，n 取該主表1 現有最大序號＋1。
 * 不能用張數＋1——合併時被移空的草稿會刪除，張數變少後新單號就會撞到既有的單。
 */
function nextShippingOrderId(parentId: string): string {
  const prefix = `${parentId}-S`
  const maxSeq = shippingOrders.reduce((max, s) => {
    if (!s.id.startsWith(prefix)) return max
    const n = Number(s.id.slice(prefix.length))
    return Number.isInteger(n) && n > max ? n : max
  }, 0)
  return `${prefix}${maxSeq + 1}`
}

/**
 * 表8 合併的條件（決策163）：同一客戶、同一幣別、同一收貨地址，且表1 已生效。
 * 地址不同就是兩趟貨，不能開成一張單；幣別不同則一張單上的金額加總沒有意義。
 */
function assertMergeableNotice(
  notice: PackingNotice,
  target: { customerId: string; currency: PiCurrency; shippingAddress?: string },
): void {
  if (notice.status !== '生效') throw new Error(`${notice.id} 尚未生效或已結案，不可加入出貨單`)
  if (notice.customerId !== target.customerId) throw new Error(`${notice.id} 的客戶不同，不可合併在同一張出貨單`)
  if ((notice.currency ?? 'NTD') !== target.currency) throw new Error(`${notice.id} 的幣別不同，不可合併在同一張出貨單`)
  if (normalizeAddress(notice.shippingAddress) !== normalizeAddress(target.shippingAddress)) {
    throw new Error(`${notice.id} 的收貨地址與本單不同，不可合併在同一張出貨單`)
  }
}

interface ShippingAllocationRequest {
  noticeId: string
  itemId: string
  qty: number
}

interface ShippingAllocationPlan {
  notice: PackingNotice
  item: PackingNoticeItem
  qty: number
  /** 從其他草稿移過來的量：草稿單號 → 該草稿各列要扣的量（依列序） */
  takes: { orderId: string; lineIndex: number; qty: number }[]
}

/**
 * 排上表8 的量從哪裡來（決策163）：先用剩餘未排量，不夠再從其他草稿移——
 * 自動草稿一張表1 一張、帶滿下單量，要把其中一部分開進另一張出貨單時，原草稿就得扣掉，
 * 否則同一批貨會同時排在兩張單上。再不夠，最多可超排到容許誤差上限，超過即擋下。
 *
 * 只算不動：全部明細都排得出來才一次套用（applyShippingAllocation），不會只移了一半就報錯。
 */
function planShippingAllocation(requests: ShippingAllocationRequest[], targetOrderId?: string): ShippingAllocationPlan[] {
  // 同一列明細可能被要求多次（例如分兩列加入），先合併再算
  const merged = new Map<string, ShippingAllocationRequest>()
  requests.forEach((r) => {
    const key = `${r.noticeId}|${r.itemId}`
    const prev = merged.get(key)
    merged.set(key, prev ? { ...prev, qty: prev.qty + r.qty } : { ...r })
  })
  return [...merged.values()].map((req) => {
    const notice = packingNotices.find((n) => n.id === req.noticeId)
    if (!notice) throw new Error(`包裝通知單 ${req.noticeId} 不存在`)
    const item = notice.items.find((i) => i.id === req.itemId)
    if (!item) throw new Error(`${req.noticeId} 查無明細 ${req.itemId}`)
    if (!(req.qty > 0)) throw new Error(`${item.roricaProductName}／${item.color} 的數量需大於 0`)

    let need = req.qty - noticeItemRemainingYard(notice.id, item, shippingOrders)
    const takes: ShippingAllocationPlan['takes'] = []
    if (need > 1e-6) {
      shippingOrders
        .filter((o) => o.id !== targetOrderId && o.status === '草稿' && !o.sourceAbnormalId)
        .forEach((o) => {
          o.items.forEach((line, lineIndex) => {
            if (need <= 1e-6) return
            if (shippingItemNoticeId(o, line) !== notice.id || line.sourceItemId !== item.id) return
            const take = Math.min(line.yard, need)
            takes.push({ orderId: o.id, lineIndex, qty: take })
            need -= take
          })
        })
    }
    if (need > 1e-6) {
      // 草稿都移完了仍不夠：容許誤差上限內可以超排（入庫常比下單多一點）
      const cap = noticeItemScheduleCap(item, notice.tolerance)
      const scheduledAfter = noticeItemScheduledYard(notice.id, item, shippingOrders) + req.qty - takes.reduce((s, t) => s + t.qty, 0)
      if (scheduledAfter > cap + 1e-6) {
        const room = Math.max(0, cap - (scheduledAfter - req.qty))
        throw new Error(
          `${notice.id} 的 ${item.roricaProductName}／${item.color} 超過可排量：下單 ${item.yard}Y，含容許誤差最多可排 ${cap}Y，本次最多再排 ${Number(room.toFixed(2))}Y（已排在已建立或已完成出貨單上的量不會被移動）`,
        )
      }
    }
    return { notice, item, qty: req.qty, takes }
  })
}

/**
 * 套用排程：從其他草稿扣量，整列移走時捲號一併帶過來；被移空的草稿刪除（草稿尚未成立，沒有下游參照）。
 * 回傳每列明細帶過來的捲號，與被刪除的草稿單號。
 */
function applyShippingAllocation(plans: ShippingAllocationPlan[]): { rollCodes: Map<string, string[]>; removed: string[] } {
  const rollCodes = new Map<string, string[]>()
  const touched = new Set<string>()
  plans.forEach((plan) => {
    const carried: string[] = []
    plan.takes.forEach((t) => {
      const idx = shippingOrders.findIndex((o) => o.id === t.orderId)
      const line = shippingOrders[idx].items[t.lineIndex]
      const left = Number((line.yard - t.qty).toFixed(2))
      // 整列移走才帶捲號；只移一部分時捲號留在原草稿，由倉管在新單上另外挑
      if (left <= 1e-6) carried.push(...line.rollCodes)
      const items = [...shippingOrders[idx].items]
      items[t.lineIndex] = { ...line, yard: left, meter: Number(yardToMeter(left).toFixed(1)) }
      shippingOrders[idx] = { ...shippingOrders[idx], items }
      touched.add(t.orderId)
    })
    rollCodes.set(`${plan.notice.id}|${plan.item.id}`, carried)
  })
  const removed: string[] = []
  touched.forEach((orderId) => {
    const idx = shippingOrders.findIndex((o) => o.id === orderId)
    const items = shippingOrders[idx].items.filter((line) => line.yard > 1e-6)
    if (items.length === 0) {
      shippingOrders.splice(idx, 1)
      removed.push(orderId)
    } else {
      shippingOrders[idx] = { ...shippingOrders[idx], items }
    }
  })
  return { rollCodes, removed }
}

/** 由表1 明細組出一列表8 明細（售價依決策142／143 的順序帶入） */
function shippingLineFromNotice(notice: PackingNotice, item: PackingNoticeItem, qty: number, rollCodes: string[]): ShippingOrderItem {
  return {
    sourceItemId: item.id,
    sourceNoticeId: notice.id,
    customerProductName: item.customerProductName,
    roricaProductName: item.roricaProductName,
    color: item.color,
    rollCodes,
    yard: qty,
    meter: Number(yardToMeter(qty).toFixed(1)),
    unitPrice: defaultShippingPrice(notice, item, resolveProduct(item.productId, item.roricaProductName)),
    note: item.note,
  }
}

/**
 * 建立出貨單：明細以布卷條碼組合記錄（拼接出貨即為實際使用的捲號組合）。
 *
 * 來自表1 的明細（帶 sourceItemId）依決策163 排程：先用剩餘未排量，不夠就從同一列的其他草稿移過來，
 * 最多超排到容許誤差上限。可跨表1（各列帶 sourceNoticeId），條件見 assertMergeableNotice。
 */
export function createShippingOrder(input: ShippingOrderInput): Promise<ShippingOrder & { removedDraftIds?: string[] }> {
  assertCanAct(getCurrentAccount(), '表8', '建立')
  const sourceNotice = packingNotices.find((n) => n.id === input.parentId)
  const currency = sourceNotice?.currency ?? 'NTD'
  const shippingAddress = sourceNotice?.shippingAddress
  // 合併進來的其他表1：同客戶、同幣別、同收貨地址
  const otherNoticeIds = [
    ...new Set(input.items.map((i) => i.sourceNoticeId).filter((id): id is string => !!id && id !== input.parentId)),
  ]
  otherNoticeIds.forEach((noticeId) => {
    const other = packingNotices.find((n) => n.id === noticeId)
    if (!other) throw new Error(`包裝通知單 ${noticeId} 不存在`)
    assertMergeableNotice(other, { customerId: input.customerId, currency, shippingAddress })
  })

  // 先取號再移量：移空而刪除的草稿若剛好是最大序號，新單不可沿用它的單號
  const orderId = nextShippingOrderId(input.parentId)
  const tracked = input.items.filter((item) => item.sourceItemId)
  const plans = planShippingAllocation(
    tracked.map((item) => ({ noticeId: item.sourceNoticeId ?? input.parentId, itemId: item.sourceItemId!, qty: item.yard })),
  )
  const { rollCodes: carried, removed } = applyShippingAllocation(plans)

  const order: ShippingOrder = {
    id: orderId,
    parentId: input.parentId,
    customerId: input.customerId,
    shippingAddress,
    currency,
    markingBoxNos: markingBoxNosFromNotice(sourceNotice),
    status: '草稿',
    shipDate: dayjs().toISOString(),
    isSampleOrder: input.isSampleOrder,
    items: input.items.map((item) => {
      const noticeId = item.sourceItemId ? (item.sourceNoticeId ?? input.parentId) : item.sourceNoticeId
      const notice = noticeId ? packingNotices.find((n) => n.id === noticeId) : sourceNotice
      const key = `${noticeId}|${item.sourceItemId}`
      // 從別張草稿整列移過來的捲號：使用者沒自己挑的話就沿用（只帶給第一列，避免同捲重複出現）
      const inherited = carried.get(key) ?? []
      carried.delete(key)
      return {
        ...item,
        sourceNoticeId: noticeId,
        rollCodes: item.rollCodes.length > 0 ? item.rollCodes : inherited,
        meter: Number(yardToMeter(item.yard).toFixed(1)),
        // 手動建單時沒填售價者，同樣先取表1 單價（決策142）
        unitPrice:
          item.unitPrice ??
          noticeItemSalePrice(
            notice,
            notice?.items.find((i) => i.id === item.sourceItemId),
          ),
      }
    }),
    operatorAccountId: (accounts.find((a) => a.roles.includes('倉管')) ?? accounts[0]).id,
    purpose: input.purpose,
  }
  shippingOrders.unshift(order)
  return delay(removed.length > 0 ? { ...order, removedDraftIds: removed } : order)
}

/**
 * 表8 草稿加入其他表1 的明細（決策163）：合併出貨。
 *
 * 條件同建單：同客戶、同幣別、與本單收貨地址相同（本單地址若在草稿改過，以改過的為準——
 * 貨要一起送到那裡，地址不同的表1 本來就該分開送）。數量依決策163 排程，必要時從其他草稿移過來；
 * 被移空的草稿刪除並回傳單號，畫面上提示使用者。
 */
export function addShippingOrderItemsFromNotices(
  id: string,
  lines: ShippingAllocationRequest[],
): Promise<{ order: ShippingOrder; removedDraftIds: string[] }> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可加入明細')
  if (current.sourceAbnormalId) throw new Error('換貨出貨單不可加入表1 明細')
  if (lines.length === 0) throw new Error('請至少勾選一筆明細')
  const target = { customerId: current.customerId, currency: current.currency ?? 'NTD', shippingAddress: current.shippingAddress }
  ;[...new Set(lines.map((l) => l.noticeId))].forEach((noticeId) => {
    const notice = packingNotices.find((n) => n.id === noticeId)
    if (!notice) throw new Error(`包裝通知單 ${noticeId} 不存在`)
    assertMergeableNotice(notice, target)
  })

  const plans = planShippingAllocation(lines, id)
  const { rollCodes: carried, removed } = applyShippingAllocation(plans)
  const newLines = plans.map((plan) =>
    shippingLineFromNotice(plan.notice, plan.item, plan.qty, carried.get(`${plan.notice.id}|${plan.item.id}`) ?? []),
  )
  // 移量可能動到本單以外的草稿，本單索引要重新找
  const targetIdx = shippingOrders.findIndex((s) => s.id === id)
  const updated: ShippingOrder = { ...shippingOrders[targetIdx], items: [...shippingOrders[targetIdx].items, ...newLines] }
  shippingOrders[targetIdx] = updated
  return delay({ order: updated, removedDraftIds: removed })
}

/**
 * 從表8 草稿移除某張合併進來的表1（決策163）：該表1 的明細全部拿掉，量回到「未排」。
 * 主表1 不可移除——單號、地址、幣別都是它的。
 */
export function removeNoticeFromShippingOrder(id: string, noticeId: string): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可調整明細')
  if (noticeId === current.parentId) throw new Error('主表1 不可移除——單號、收貨地址與幣別都取自它')
  const items = current.items.filter((line) => shippingItemNoticeId(current, line) !== noticeId)
  if (items.length === current.items.length) throw new Error(`本單沒有 ${noticeId} 的明細`)
  const otherMarkingBoxNos = { ...(current.otherMarkingBoxNos ?? {}) }
  delete otherMarkingBoxNos[noticeId]
  const markingOverrides = { ...(current.markingOverrides ?? {}) }
  delete markingOverrides[noticeId]
  const updated: ShippingOrder = {
    ...current,
    items,
    otherMarkingBoxNos: Object.keys(otherMarkingBoxNos).length > 0 ? otherMarkingBoxNos : undefined,
    markingOverrides: Object.keys(markingOverrides).length > 0 ? markingOverrides : undefined,
  }
  shippingOrders[idx] = updated
  return delay(updated)
}

/**
 * 更新出貨單明細：明細由包裝通知單直接帶入後「可微調／刪除」，
 * 供倉管於確認建單前調整實際出貨的品項與數量；已建立之後不再提供修改。
 */
export function updateShippingOrderItems(id: string, items: ShippingOrderItem[]): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可調整明細')
  if (items.length === 0) throw new Error('至少需保留一筆明細')
  assertShippingEditWithinCap(current, items)
  const updated: ShippingOrder = {
    ...current,
    // Yard/Meter 雙單位一律同時記錄，Meter 依 Yard 重新換算
    items: items.map((item) => ({ ...item, meter: Number(yardToMeter(item.yard).toFixed(1)) })),
  }
  shippingOrders[idx] = updated
  return delay(updated)
}

/**
 * 草稿改數量時的上限檢查（決策163）：只檢查**加量**的列——改小、改售價都不擋，
 * 自動草稿由入庫帶進來時本來就可能略超下單量，不能因此連帶改不了別的欄位。
 * 加量後該列在所有表8 的排程總量不得超過「下單量＋容許誤差上限」。
 */
function assertShippingEditWithinCap(current: ShippingOrder, nextItems: ShippingOrderItem[]): void {
  const totals = (items: ShippingOrderItem[]) => {
    const map = new Map<string, number>()
    items.forEach((line) => {
      if (!line.sourceItemId) return
      const key = `${shippingItemNoticeId(current, line)}|${line.sourceItemId}`
      map.set(key, (map.get(key) ?? 0) + line.yard)
    })
    return map
  }
  const before = totals(current.items)
  totals(nextItems).forEach((qty, key) => {
    if (qty <= (before.get(key) ?? 0) + 1e-6) return
    const [noticeId, itemId] = key.split('|')
    const notice = packingNotices.find((n) => n.id === noticeId)
    const item = notice?.items.find((i) => i.id === itemId)
    if (!notice || !item) return
    const cap = noticeItemScheduleCap(item, notice.tolerance)
    const elsewhere = noticeItemScheduledYard(noticeId, item, shippingOrders, current.id)
    if (elsewhere + qty > cap + 1e-6) {
      throw new Error(
        `${noticeId} 的 ${item.roricaProductName}／${item.color} 超過可排量：含容許誤差最多 ${cap}Y，其他出貨單已排 ${Number(elsewhere.toFixed(2))}Y，本單最多 ${Number(Math.max(0, cap - elsewhere).toFixed(2))}Y`,
      )
    }
  })
}

/** 簽名欄：處理人／倉管／出貨／業務，比照紙本單據四個簽名欄位 */
export interface ShippingOrderHeaderInput {
  shipDate: string
  isSampleOrder: boolean
  purpose?: ShippingOrder['purpose']
  /** 收貨地址（決策133）：草稿階段可改；留白即不印，不自動退回表1 的值 */
  shippingAddress?: string
  /** 箱/袋號：索引對應來源表1 的嘜頭組別，與單頭一起儲存（不另設專用儲存動作） */
  markingBoxNos?: string[]
  /** 合併進來的其他表1 的箱/袋號（決策163）：鍵為表1 單號 */
  otherMarkingBoxNos?: Record<string, string[]>
}

/** 表8 草稿階段的單頭手動更新：確認建單後回復唯讀（比照明細） */
export function updateShippingOrderHeader(id: string, input: ShippingOrderHeaderInput): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改')
  const updated: ShippingOrder = {
    ...current,
    shipDate: input.shipDate,
    isSampleOrder: input.isSampleOrder,
    purpose: input.purpose,
    /**
     * 收貨地址（決策133）：清空即存為 undefined，列印端據此不印這一列。
     * 不在清空時自動補回表1 的值——使用者刻意刪掉它，系統再填回去只會像是沒存成功。
     */
    shippingAddress: input.shippingAddress?.trim() ? input.shippingAddress.trim() : undefined,
    // 全部留白時不留下空陣列，列印端以「未填不印」判斷
    markingBoxNos: input.markingBoxNos?.some((v) => v.trim()) ? input.markingBoxNos : undefined,
    otherMarkingBoxNos: (() => {
      const kept = Object.entries(input.otherMarkingBoxNos ?? {}).filter(([, v]) => v.some((x) => x.trim()))
      return kept.length > 0 ? Object.fromEntries(kept) : undefined
    })(),
  }
  shippingOrders[idx] = updated
  return delay(updated)
}

/**
 * 表8 填入布疋條碼（決策162）：業務建草稿時不必知道會出哪幾捲，「已建立」後由倉管挑實際出貨的布卷。
 *
 * `rollCodesByItem` 依明細列序對應，長度須與明細相同；可分次填、可留空，
 * 必填檢查放在確認出貨完成（completeShippingOrder），不在這裡——倉管可能分批理貨。
 * 條碼須為現存、尚可出貨的布卷，且未被其他表1 鎖住（決策170：含出完後保留到表1 結案的剩料）。
 * 判斷「其他表1」看每一列自己的來源表1（合併單的列不一定屬於主表1）。
 */
/**
 * 這張表8 上被「其他表1」鎖住的布卷（決策170，取代決策167 的轉移預留）：逐列以該列的來源表1 判斷。
 * 預留給 A 的布整捲歸 A，其他表1 一律不可挑；填條碼與確認出貨完成時都據此擋下。
 */
export function rollsReservedByOtherNotices(
  order: Pick<ShippingOrder, 'parentId' | 'items'>,
  rollCodesByItem: string[][] = order.items.map((i) => i.rollCodes),
): { rollCode: string; reservationId: string; noticeId: string }[] {
  return order.items.flatMap((item, i) => {
    const noticeId = shippingItemNoticeId(order, item)
    return (rollCodesByItem[i] ?? []).flatMap((code) =>
      stockReservations
        .filter((r) => r.packingNoticeId !== noticeId && r.rollCodes.includes(code) && isReservationLocking(r))
        .map((r) => ({ rollCode: code, reservationId: r.id, noticeId: r.packingNoticeId })),
    )
  })
}

export function updateShippingOrderRollCodes(id: string, rollCodesByItem: string[][]): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '填入布疋條碼')
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '已建立') throw new Error('僅「已建立」的出貨單可填入布疋條碼')
  if (rollCodesByItem.length !== current.items.length) throw new Error('布疋條碼與明細列數不符，請重新整理後再試')

  const cleaned = rollCodesByItem.map((codes) => [...new Set(codes.map((c) => c.trim()).filter(Boolean))])
  const all = cleaned.flat()
  const dup = all.filter((c, i) => all.indexOf(c) !== i)
  if (dup.length > 0) throw new Error(`布卷 ${[...new Set(dup)].join('、')} 重複填在多列明細`)
  all.forEach((code) => {
    const label = fabricLabels.find((l) => l.rollCode === code)
    if (!label) throw new Error(`查無入庫條碼 ${code}`)
    if (label.status === '已完成' || label.status === '已終止' || label.status === '瑕疵／報廢') {
      throw new Error(`布卷 ${code} 狀態為「${label.status}」，不可出貨`)
    }
  })
  const held = rollsReservedByOtherNotices(current, cleaned)
  if (held.length > 0) {
    throw new Error(`布卷 ${[...new Set(held.map((h) => h.rollCode))].join('、')} 已預留給其他表1（${[...new Set(held.map((h) => h.noticeId))].join('、')}），不可挑選`)
  }

  const updated: ShippingOrder = {
    ...current,
    items: current.items.map((item, i) => ({ ...item, rollCodes: cleaned[i] })),
  }
  shippingOrders[idx] = updated
  return delay(updated)
}

export interface ShippingOrderMarkingsInput {
  /** 鍵為表1 單號，值為該表1 整組嘜頭（索引對應嘜頭組別） */
  markings: Record<string, PackingNoticeMarking[]>
  /** 鍵為表1 單號，值為各組嘜頭的箱/袋號 */
  boxNos: Record<string, string[]>
}

/**
 * 表8 嘜頭手動修改（決策164）：草稿階段嘜頭各欄位皆可改，連同箱/袋號一起儲存。
 *
 * 只改這張出貨單，不回寫表1（比照收貨地址，決策133）。與表1 內容相同的組別不留覆寫，
 * 之後表1 在凍結前修改嘜頭時，沒改過的出貨單仍跟著表1 走。
 */
export function updateShippingOrderMarkings(id: string, input: ShippingOrderMarkingsInput): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const current = shippingOrders[idx]
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改嘜頭')
  const noticeIds = shippingOrderNoticeIds(current)

  const overrides: Record<string, PackingNoticeMarking[]> = {}
  Object.entries(input.markings).forEach(([noticeId, markings]) => {
    if (!noticeIds.includes(noticeId)) throw new Error(`本單沒有 ${noticeId} 的明細`)
    const original = packingNotices.find((n) => n.id === noticeId)?.markings ?? []
    if (markings.length !== original.length) throw new Error(`${noticeId} 的嘜頭組數不符，請重新整理後再試`)
    markings.forEach((m, i) => {
      if (!MARKING_SHAPES.includes(m.shape)) throw new Error(`嘜頭 ${i + 1} 的形狀不正確`)
      ;[m.grossWeightKg, m.netWeightKg].forEach((w) => {
        if (w != null && !(Number.isFinite(w) && w >= 0)) throw new Error(`嘜頭 ${i + 1} 的重量需為 0 以上的數字`)
      })
    })
    const clean = (m: PackingNoticeMarking): PackingNoticeMarking => ({
      ...m,
      headerText: m.headerText?.trim() || undefined,
      destination: m.destination?.trim() || undefined,
      composition: m.composition?.trim() || undefined,
      origin: m.origin?.trim() || undefined,
      smallMarkingText: m.smallMarkingText?.trim() || undefined,
      hasRoc: m.hasRoc || undefined,
    })
    const cleaned = markings.map(clean)
    // 與表1 一樣就不留覆寫
    if (!sameMarkings(cleaned, original)) overrides[noticeId] = cleaned
  })
  // 沒送來的表1 保留原有覆寫
  Object.entries(current.markingOverrides ?? {}).forEach(([noticeId, markings]) => {
    if (!(noticeId in input.markings) && noticeIds.includes(noticeId)) overrides[noticeId] = markings
  })

  const keep = (v: string[] | undefined) => (v?.some((x) => x.trim()) ? v : undefined)
  const otherBoxNos = Object.fromEntries(
    Object.entries({ ...(current.otherMarkingBoxNos ?? {}), ...input.boxNos })
      .filter(([noticeId, v]) => noticeId !== current.parentId && keep(v)),
  )
  const updated: ShippingOrder = {
    ...current,
    markingOverrides: Object.keys(overrides).length > 0 ? overrides : undefined,
    markingBoxNos: current.parentId in input.boxNos ? keep(input.boxNos[current.parentId]) : current.markingBoxNos,
    otherMarkingBoxNos: Object.keys(otherBoxNos).length > 0 ? otherBoxNos : undefined,
  }
  shippingOrders[idx] = updated
  return delay(updated)
}

export function updateShippingOrderSignatures(id: string, signatures: ShippingOrder['signatures']): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '編輯草稿')
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const updated: ShippingOrder = { ...shippingOrders[idx], signatures }
  shippingOrders[idx] = updated
  return delay(updated)
}

/**
 * 箱/袋號：表8 列印嘜頭用的人工輸入欄位，逐組嘜頭各自填寫。
 * 純屬本張出貨單的列印資訊，不回寫表1、也不影響任何流程判斷。
 */
export function setShippingOrderStatus(id: string, status: ShippingOrder['status']): Promise<ShippingOrder> {
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  // 「改為出貨完成」會觸發扣庫存，僅生管、倉管可按且不得為建單者（權限規格第七章第 1 節、決策61）；
  // 該路徑一律走 completeShippingOrder()，這裡只處理草稿↔已建立
  if (status === '已完成') {
    throw new Error('請改用「確認出貨」——出貨完成會觸發扣庫存，須由生管或倉管執行')
  }
  assertCanAct(getCurrentAccount(), '表8', status === '草稿' ? '退回' : '建立')
  const updated: ShippingOrder = { ...shippingOrders[idx], status }
  shippingOrders[idx] = updated
  return delay(updated)
}

/**
 * 確認出貨完成，並觸發扣庫存：依明細記錄的布卷條碼組合逐捲扣減表7條碼標籤的長度
 * （拼接出貨時一筆明細對應多個捲號，依序扣到出貨量扣完為止；最後一捲不足整支即為裁切，
 * 裁剩的零碼布留在該捲條碼上等待下次湊單）。部分出貨（尚有剩餘長度）維持「在庫」、仍可再被挑選（決策166），
 * 全部出貨（長度歸零）轉為「已完成」，不可逆；每次扣減皆在布卷上記一筆出貨紀錄與一筆長度異動紀錄。
 */
/**
 * 表8 退回草稿（權限規格第四章第 3 節、決策37）：單據已建立但內容有誤，退回讓業務重填。
 *
 * 僅「已建立」可退回——「已完成」代表扣庫存已發生，退回等於要回沖庫存，
 * 性質上屬異常處理，應走表9 而非退回草稿。
 */
export function rejectShippingOrder(id: string, reason: string): Promise<ShippingOrder> {
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  const account = requireCurrentAccount()
  assertCanAct(account, '表8', '退回')
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，業務無從修正')
  const order = shippingOrders[idx]
  if (order.status === '已完成') {
    throw new Error('「已完成」的出貨單不可退回草稿——扣庫存已發生，請改開表9 異常通知單')
  }
  if (order.status !== '已建立') throw new Error('僅「已建立」的出貨單可退回草稿')
  shippingOrders[idx] = {
    ...order,
    status: '草稿',
    rejections: [
      ...(order.rejections ?? []),
      { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() },
    ],
  }
  return delay(shippingOrders[idx])
}

/**
 * 預留改掛到實際出貨的布卷：表8 不預帶預留的捲號，倉管出貨時掃到哪一卷就出哪一卷。
 * 出的不是原本預留的捲時，把預留換過去——實際出的捲加進預留（剩料照決策170 鎖給這張表1），
 * 原本預留但沒用到的捲放回可用庫存。只出了一部分時，沒用到的捲先留到夠涵蓋還沒出的量為止。
 * 出的都是原本預留的捲時不動預留。
 */
function rebindReservationToShippedRolls(
  noticeId: string,
  item: PackingNoticeItem,
  shippedCodes: string[],
  fullyShipped: boolean,
): void {
  const idx = stockReservations.findIndex((r) => r.packingNoticeItemId === item.id && r.status === '預留中')
  if (idx === -1) return
  const reservation = stockReservations[idx]
  const swappedIn = [...new Set(shippedCodes)].filter(
    (code) => !reservation.rollCodes.includes(code) && !isRollReserved(code, stockReservations),
  )
  if (swappedIn.length === 0) return

  const lengthOf = (code: string) => {
    const label = fabricLabels.find((l) => l.rollCode === code)
    return label ? rollYard(label) : 0
  }
  /** 這張表1 出過貨的捲（含這一次）：算「已經用到」，不放回 */
  const usedByNotice = (code: string) =>
    shippedCodes.includes(code) ||
    Boolean(fabricLabels.find((l) => l.rollCode === code)?.shipments?.some((s) => s.noticeId === noticeId))
  const used = reservation.rollCodes.filter(usedByNotice)
  const unused = reservation.rollCodes.filter((code) => !usedByNotice(code))

  const kept: string[] = []
  if (!fullyShipped) {
    const outstanding = item.yard - noticeItemShippedYard(noticeId, item, shippingOrders)
    let covered = [...used, ...swappedIn].reduce((sum, code) => sum + lengthOf(code), 0)
    unused.forEach((code) => {
      if (covered >= outstanding - 1e-6) return
      kept.push(code)
      covered += lengthOf(code)
    })
  }
  stockReservations[idx] = { ...reservation, rollCodes: [...used, ...kept, ...swappedIn] }
}

export function completeShippingOrder(id: string): Promise<ShippingOrder> {
  const idx = shippingOrders.findIndex((s) => s.id === id)
  if (idx === -1) throw new Error(`出貨單 ${id} 不存在`)
  // 建單者不得自行確認出貨——即使某帳號同時具備業務與生管角色（權限規格第七章第 1 節）
  assertCanAct(getCurrentAccount(), '表8', '改為出貨完成', shippingOrders[idx].createdByAccountId)

  // 布疋條碼必填（決策162）：草稿可留空，但每一列都要由倉管填好才能出貨——扣庫存要知道扣哪幾捲
  const missing = shippingOrders[idx].items
    .map((item, i) => (item.rollCodes.length === 0 ? i + 1 : 0))
    .filter(Boolean)
  if (missing.length > 0) {
    throw new Error(`第 ${missing.join('、')} 項明細尚未填入布疋條碼，請倉管補齊後再確認出貨`)
  }

  // 瑕疵／報廢的布卷不可再被任何訂單挑選：明細若含此類捲號，擋下出貨並要求先改捲
  const defective = shippingOrders[idx].items
    .flatMap((item) => item.rollCodes)
    .filter((code) => fabricLabels.some((l) => l.rollCode === code && l.status === '瑕疵／報廢'))
  if (defective.length > 0) {
    throw new Error(`布卷 ${defective.join('、')} 已標記為瑕疵／報廢，不可出貨，請先更換捲號`)
  }

  // 填條碼之後才被別張表1 預留走的捲（決策170）：出貨當下再擋一次
  const heldByOthers = rollsReservedByOtherNotices(shippingOrders[idx])
  if (heldByOthers.length > 0) {
    throw new Error(`布卷 ${[...new Set(heldByOthers.map((h) => h.rollCode))].join('、')} 已預留給其他表1，請先更換捲號`)
  }

  const updated: ShippingOrder = { ...shippingOrders[idx], status: '已完成' }
  shippingOrders[idx] = updated

  const now = dayjs().toISOString()

  /** 這次出貨各表1 明細實際扣到的捲號，供預留改掛使用 */
  const shippedRollsByItem = new Map<string, string[]>()
  updated.items.forEach((item) => {
    let remaining = item.yard
    const spliced = item.rollCodes.length > 1
    item.rollCodes.forEach((rollCode) => {
      if (remaining <= 0) return
      const labelIdx = fabricLabels.findIndex((l) => l.rollCode === rollCode)
      if (labelIdx === -1) return
      const label = fabricLabels[labelIdx]
      const deducted = Math.min(label.length, remaining)
      if (item.sourceItemId && deducted > 0) {
        shippedRollsByItem.set(item.sourceItemId, [...(shippedRollsByItem.get(item.sourceItemId) ?? []), rollCode])
      }
      const afterLength = Number((label.length - deducted).toFixed(2))
      remaining = Number((remaining - deducted).toFixed(2))
      fabricLabels[labelIdx] = {
        ...label,
        length: afterLength,
        status: afterLength <= 0 ? '已完成' : '在庫',
        lengthHistory: [
          ...(label.lengthHistory ?? []),
          { at: now, beforeLength: label.length, afterLength, reason: `${spliced ? '拼接使用' : '出貨'} ${updated.id}` },
        ],
        // 出貨紀錄存在布卷上：一列明細用到多捲時各扣多少只有此刻知道，事後無法從表8 反推
        shipments: [
          ...(label.shipments ?? []),
          {
            at: now,
            shippingOrderId: updated.id,
            noticeId: shippingItemNoticeId(updated, item),
            length: deducted,
            afterLength,
          },
        ],
      }
    })
  })

  /**
   * 表1「已完成」判定（決策163）：本單明細涉及的**每一張**表1 都要檢查——合併單一次可能出好幾張表1 的貨。
   * 每列出貨量達到「下單量－容許誤差下限」即算出完；換貨出貨單是補償不是履約，不回頭結案表1。
   */
  if (!updated.sourceAbnormalId) {
    shippingOrderNoticeIds(updated).forEach((noticeId) => {
      const noticeIdx = packingNotices.findIndex((n) => n.id === noticeId)
      if (noticeIdx === -1) return
      const notice = packingNotices[noticeIdx]
      // 部分出貨時預留留給剩下的量；整列出完才把該列的預留轉為「已轉出貨」，
      // 布卷剩下的長度仍整捲鎖給這張表1（決策170），等表1 結案才放出
      notice.items.forEach((item) => {
        if (!updated.items.some((line) => line.sourceItemId === item.id)) return
        const fullyShipped = isNoticeItemFullyShipped(notice.id, item, notice.tolerance, shippingOrders)
        rebindReservationToShippedRolls(notice.id, item, shippedRollsByItem.get(item.id) ?? [], fullyShipped)
        if (!fullyShipped) return
        stockReservations.forEach((r, i) => {
          if (r.packingNoticeItemId === item.id && r.status === '預留中') {
            stockReservations[i] = { ...r, status: '已轉出貨', holding: true }
          }
        })
      })
      if (notice.status === '生效' && isPackingNoticeFullyShipped(notice, shippingOrders)) {
        packingNotices[noticeIdx] = { ...notice, status: '已完成' }
        releaseNoticeHoldings(notice.id, now)
      }
    })
  }

  return delay(updated)
}

// ---------- 商品資料主檔 ----------

/**
 * 商品資料主檔編輯視窗可輸入的欄位。
 * 「產品編號」「產品序號（分支）」「米重（G/M）」「歷史色號」不在其中：前兩者為建檔時自動產生，
 * 米重依碼重÷0.9144 自動連動且唯讀，歷史色號由表3/表4實際使用時累積，皆不開放手動維護。
 *
 */
export interface ProductInput {
  productName: string
  customerProductName: string
  customerId: string
  categoryCode: Product['categoryCode']

  /** 入庫條碼（原稱胚布編號；條碼前段，見 Product.greigeFabricCode） */
  greigeFabricCode?: string
  /** 各廠商胚布編號（2026-11-30）：未傳時維持原值；空白列存檔時拿掉 */
  vendorGreigeCodes?: Product['vendorGreigeCodes']
  material: string
  greigeSpec: string
  finishedSpec: string
  thicknessMm: number
  characteristics: string
  width: number
  /** 幅寬原文（如 58/60"）：產品表多為範圍寫法，width 只存低標，原文另存此欄 */
  widthSpec?: string
  widthTolerancePct: number
  weightGY: number
  weightTolerancePct: number
  originalRollStandardYard: number
  costPrice?: number
  sellPrice?: number
}

export function updateProduct(id: string, input: ProductInput): Promise<Product> {
  assertCanMaintainMaster(getCurrentAccount(), '商品')
  const idx = products.findIndex((p) => p.id === id)
  if (idx === -1) throw new Error(`商品 ${id} 不存在`)
  if (!input.productName.trim()) throw new Error('皇加品名為必填')

  /**
   * 看不到的價格沿用原值：讀取端已把它拿掉，畫面送回來是 undefined，直接覆寫就會替看不到的人把價格清空。
   * 生管維護商品主檔卻看不到售價，正是這個情形
   */
  const account = getCurrentAccount()
  const updated: Product = {
    ...products[idx],
    ...input,
    sellPrice: canSeeFieldGroup(account, '售價') ? input.sellPrice : products[idx].sellPrice,
    costPrice: canSeeFieldGroup(account, '進價') ? input.costPrice : products[idx].costPrice,
    // 米重為唯讀衍生欄位，一律由碼重重新換算，不接受畫面傳入值
    weightMY: Number(yardWeightToMeterWeight(input.weightGY).toFixed(2)),
    vendorGreigeCodes:
      input.vendorGreigeCodes === undefined
        ? products[idx].vendorGreigeCodes
        : cleanVendorGreigeCodes(input.vendorGreigeCodes),
  }
  products[idx] = updated
  return delay(updated)
}

/** 各廠商胚布編號：去掉沒選廠商或沒填編號的列；同一廠商只能一筆 */
function cleanVendorGreigeCodes(list: NonNullable<Product['vendorGreigeCodes']>): Product['vendorGreigeCodes'] {
  const rows = list.map((v) => ({ vendorId: v.vendorId, code: v.code.trim() })).filter((v) => v.vendorId && v.code)
  const seen = new Set<string>()
  for (const r of rows) {
    if (seen.has(r.vendorId)) throw new Error('各廠商胚布編號：同一家廠商只能登記一筆')
    seen.add(r.vendorId)
  }
  return rows.length > 0 ? rows : undefined
}

// ---------- 表5 二次加工單 ----------

export interface SecondaryProcessingInput {
  /** 來源表1包裝通知單單號 */
  parentId: string
  vendorId: string
  vendorContactPerson?: string
  vendorPhone?: string
  vendorAddress?: string
  internalContact?: string
  dueDate: string
  note?: string
  /** 納入本單的表1明細列 id：只挑需要二次加工的品項，非全部帶入 */
  sourceItemIds: string[]
  /** 加工單價：鍵值為來源表1明細列 id */
  itemUnitPrices: Record<string, number | undefined>
}

/**
 * 建立表5二次加工單：加工明細與包裝設定皆由表1帶入（明細數量、加工方法唯讀，僅加工單價可編輯），
 * 廠商資訊選自廠商資料主檔。同一張表1可開多張（不同加工廠分開發包），故單號流水為 -X{n}。
 */
export function createSecondaryProcessingOrder(input: SecondaryProcessingInput): Promise<SecondaryProcessingOrder> {
  assertCanAct(getCurrentAccount(), '表5', '補齊加工廠')
  const notice = packingNotices.find((n) => n.id === input.parentId)
  if (!notice) throw new Error(`包裝通知單 ${input.parentId} 不存在`)
  if (!input.vendorId) throw new Error('請選擇加工廠')

  const sourceItems = notice.items.filter((item) => input.sourceItemIds.includes(item.id))
  if (sourceItems.length === 0) throw new Error('請至少選擇一筆加工明細')

  const id = nextSecondaryProcessingId(notice.id)

  const order: SecondaryProcessingOrder = {
    id,
    parentId: notice.id,
    customerId: notice.customerId,
    status: '草稿',
    createdAt: dayjs().toISOString(),
    dueDate: input.dueDate,
    vendorId: input.vendorId,
    vendorContactPerson: input.vendorContactPerson,
    vendorPhone: vendorPhoneFor(input.vendorId, input.vendorPhone),
    vendorAddress: input.vendorAddress,
    internalContact: input.internalContact,
    note: input.note,
    items: sourceItems.map((item, i) => ({
      id: `${id}-L${i + 1}`,
      sourceItemId: item.id,
      customerProductName: item.customerProductName,
      roricaProductName: item.roricaProductName,
      productId: item.productId,
      color: item.color,
      yard: item.yard,
      meter: item.meter,
      processingMethod: item.processingMethod,
      processingMethodNote: item.processingMethodNote,
      // 彩條唯讀帶入自表1 該筆明細
      colorRatios: item.colorRatios,
      unitPrice: input.itemUnitPrices[item.id],
      note: item.note,
    })),
    packaging: buildSecondaryProcessingPackaging(notice),
  }
  secondaryProcessingOrders.unshift(order)
  return delay(order)
}

export function setSecondaryProcessingStatus(
  id: string,
  status: SecondaryProcessingOrder['status'],
): Promise<SecondaryProcessingOrder> {
  // 發包與結案是矩陣上兩個獨立動作，分開檢查——個別排除「結案」時才擋得住
  assertCanAct(getCurrentAccount(), '表5', status === '已完成' ? '結案' : '轉生效')
  const idx = secondaryProcessingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`二次加工單 ${id} 不存在`)
  const current = secondaryProcessingOrders[idx]
  if (status === '生效' && !current.vendorId) throw new Error('請先指定加工廠才能發包')

  const updated: SecondaryProcessingOrder = {
    ...current,
    status,
    effectiveAt: status === '草稿' ? current.effectiveAt : (current.effectiveAt ?? dayjs().toISOString()),
  }
  secondaryProcessingOrders[idx] = updated

  // 加工完成即代表貨要進倉：接續建立表6入庫單草稿，讓染整→二次加工→入庫的流程接得起來
  if (status === '已完成' && current.status !== '已完成') {
    const pledgedQty = updated.items.reduce((sum, item) => sum + item.yard, 0)
    createGoodsReceiptDraft(updated.parentId, '委外加工', { type: '二次加工單', id: updated.id }, pledgedQty)
  }

  return delay(updated)
}

/**
 * 表5 撤回生效（決策132）：生效 → 草稿。
 *
 * 與表4 同一條線：來源染單的胚布一到貨就不可撤回。
 * 表5 自己沒有胚布欄位——它是染單的下游，布的狀態要回頭問那張染單（dyeOrderId）。
 * 生管人工建立的表5 沒有來源染單，就沒有這道限制。
 */
export function withdrawSecondaryProcessingOrder(id: string, reason: string): Promise<SecondaryProcessingOrder> {
  const withdrawal = buildWithdrawal('表5', reason)
  const idx = secondaryProcessingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`二次加工單 ${id} 不存在`)
  const current = secondaryProcessingOrders[idx]
  if (current.status !== '生效') throw new Error('僅「生效」的二次加工單可撤回草稿')
  const sourceDyeOrder = current.dyeOrderId ? dyeOrders.find((d) => d.id === current.dyeOrderId) : undefined
  if (sourceDyeOrder?.greigeArrivedAt) {
    throw new Error('來源染單的胚布已到貨，不可撤回——加工對象已經投入，收回單子只會讓紀錄對不上')
  }
  const updated: SecondaryProcessingOrder = {
    ...current,
    status: '草稿',
    withdrawals: [...(current.withdrawals ?? []), withdrawal],
  }
  secondaryProcessingOrders[idx] = updated
  return delay(updated)
}

/** 加工單價與備註：僅草稿狀態可調整，比照表8出貨明細的做法 */
export function updateSecondaryProcessingItems(
  id: string,
  items: SecondaryProcessingItem[],
): Promise<SecondaryProcessingOrder> {
  assertCanAct(getCurrentAccount(), '表5', '補齊加工廠')
  const idx = secondaryProcessingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`二次加工單 ${id} 不存在`)
  if (secondaryProcessingOrders[idx].status !== '草稿') throw new Error('僅草稿狀態可調整明細')
  if (items.length === 0) throw new Error('至少需保留一筆明細')
  const updated: SecondaryProcessingOrder = { ...secondaryProcessingOrders[idx], items }
  secondaryProcessingOrders[idx] = updated
  return delay(updated)
}

// ---------- 客戶資料主檔 ----------

/**
 * 客戶主檔編輯視窗可輸入的欄位。
 * 「系統編號」不在其中：它是建檔時自動產生的主鍵，所有單據以此關聯客戶，一律不可修改；
 * 「客戶代碼」則相反，是對外使用的代號，開放使用者隨時更新，改動不影響既有單據的關聯。
 */
export type CustomerInput = Omit<Customer, 'id'>

export function updateCustomer(id: string, input: CustomerInput): Promise<Customer> {
  assertCanMaintainMaster(getCurrentAccount(), '客戶')
  const idx = customers.findIndex((c) => c.id === id)
  if (idx === -1) throw new Error(`客戶 ${id} 不存在`)
  if (!input.code.trim()) throw new Error('客戶代碼為必填')
  if (!input.shortName.trim()) throw new Error('客戶簡稱為必填')
  // 代碼非主鍵，但仍須全檔唯一，否則對外溝通會指到兩家客戶
  if (customers.some((c) => c.id !== id && c.code.trim() === input.code.trim())) {
    throw new Error(`客戶代碼「${input.code}」已被其他客戶使用`)
  }
  assertCustomerContacts(input.contacts)

  // 只留下有填聯絡人姓名的組別：畫面允許先開一列空白再填，未填者不寫入主檔
  const contacts = keepHiddenContactFields(
    input.contacts.filter((c) => c.name.trim()),
    customers[idx].contacts,
    '客戶聯絡資訊',
  )
  const updated: Customer = { ...customers[idx], ...input, contacts }
  customers[idx] = updated
  return delay(updated)
}

// ---------- 廠商資料主檔 ----------

/** 廠商主檔編輯視窗可輸入的欄位；系統編號為自動產生的主鍵，不在其中 */
export type VendorInput = Omit<Vendor, 'id'>

export function updateVendor(id: string, input: VendorInput): Promise<Vendor> {
  assertCanMaintainMaster(getCurrentAccount(), '廠商')
  const idx = vendors.findIndex((v) => v.id === id)
  if (idx === -1) throw new Error(`廠商 ${id} 不存在`)
  if (!input.code.trim()) throw new Error('廠商代碼為必填')
  if (!input.name.trim()) throw new Error('廠名為必填')
  if (input.types.length === 0) throw new Error('請至少選擇一種廠商類型')
  // 統一編號屬廠商聯絡資訊（決策58）：看不到的人送回來的資料沒有這欄，沿用原值而非當成沒填
  const taxId = input.taxId ?? (canSeeFieldGroup(getCurrentAccount(), '廠商聯絡資訊') ? '' : vendors[idx].taxId)
  if (!taxId.trim()) throw new Error('統一編號為必填')
  assertCustomerContacts(input.contacts)
  if (vendors.some((v) => v.id !== id && v.code.trim() === input.code.trim())) {
    throw new Error(`廠商代碼「${input.code}」已被其他廠商使用`)
  }

  const contacts = keepHiddenContactFields(
    input.contacts.filter((c) => c.name.trim()),
    vendors[idx].contacts,
    '廠商聯絡資訊',
  )
  // 收貨地址、銀行帳戶同屬廠商聯絡資訊：看不到的人送回來沒有這兩欄，沿用原值
  const hidden = !canSeeFieldGroup(getCurrentAccount(), '廠商聯絡資訊')
  const shippingAddress = hidden ? vendors[idx].shippingAddress : input.shippingAddress
  const bankAccount = hidden ? vendors[idx].bankAccount : input.bankAccount
  const updated: Vendor = { ...vendors[idx], ...input, taxId, shippingAddress, bankAccount, contacts }
  vendors[idx] = updated
  return delay(updated)
}

export interface SecondaryProcessingVendorInput {
  vendorId: string
  vendorContactPerson?: string
  vendorPhone?: string
  vendorAddress?: string
  internalContact?: string
  dueDate?: string
  note?: string
}

/**
 * 表5 的廠商電話（決策58）：屬「廠商聯絡資訊」。看得到的人照填寫的存；
 * 看不到的人畫面上沒有這欄，送回來是空的——同一家廠商沿用本單原值，換了廠商就由主檔帶主要聯絡人的電話，
 * 否則看不到的人一存檔就把電話清掉了。
 */
function vendorPhoneFor(vendorId: string, typed: string | undefined, kept?: string): string | undefined {
  if (canSeeFieldGroup(getCurrentAccount(), '廠商聯絡資訊')) return typed
  if (typed?.trim()) return typed
  if (kept) return kept
  return primaryContactPhone(vendors.find((v) => v.id === vendorId)) || undefined
}

/**
 * 廠商資訊：僅草稿狀態可調整。
 * 染整完成時自動建立的二次加工單草稿沒有加工廠，須由生管於此補齊後才能發包。
 */
export function updateSecondaryProcessingVendor(
  id: string,
  input: SecondaryProcessingVendorInput,
): Promise<SecondaryProcessingOrder> {
  assertCanAct(getCurrentAccount(), '表5', '補齊加工廠')
  const idx = secondaryProcessingOrders.findIndex((o) => o.id === id)
  if (idx === -1) throw new Error(`二次加工單 ${id} 不存在`)
  if (secondaryProcessingOrders[idx].status !== '草稿') throw new Error('僅草稿狀態可調整廠商資訊')
  const current = secondaryProcessingOrders[idx]
  const updated: SecondaryProcessingOrder = {
    ...current,
    ...input,
    vendorPhone: vendorPhoneFor(
      input.vendorId,
      input.vendorPhone,
      input.vendorId === current.vendorId ? current.vendorPhone : undefined,
    ),
  }
  secondaryProcessingOrders[idx] = updated
  return delay(updated)
}

// ---------- 表9 異常通知單（客訴／退貨） ----------

export interface AbnormalNoticeInput {
  /** 單據種類：客訴異常＝表9本體；上游追討＝附單（欄位暫時與表9相同） */
  kind: AbnormalNotice['kind']
  /** 附單掛在哪張表9底下；皇加自行發現而主動追討時沒有母單，留空即可 */
  parentAbnormalId?: string
  /** 來源出貨單（表8）：品名、顏色、出貨數量、出貨日期皆由此帶入 */
  shippingOrderId?: string
  /** 出貨單有多筆明細時，指定是哪一筆出問題 */
  shippingOrderItemIndex?: number
  customerId?: string
  abnormalQty: number
  categoryName?: AbnormalNotice['categoryName']
  categoryItem?: string
  issueNote: string
  handling: AbnormalHandling
  /** 勾選「同批未出貨庫存亦有異常」時要一併標記為瑕疵／報廢的條碼 */
  batchDefectRollCodes?: string[]
}

/**
 * 追溯鍵：委外染整走「生產編號」關聯回表4染單；純採購（無染整）沒有生產編號，
 * 改以表2訂購單為追溯鍵（PRD 決策78）。由來源出貨單的主號自動判斷帶哪一個，非使用者自選——
 * 交給人選，純採購的單子照樣會被留成空白，等於沒有追溯鍵。
 */
function resolveAbnormalTrace(
  parentId: string | undefined,
  sourceItemId?: string,
): Pick<AbnormalNotice, 'productionCode' | 'dyeOrderId' | 'purchaseOrderId'> {
  if (!parentId) return {}
  // 合併單（決策163）：先以出貨明細的來源表1 明細找到染它的那張表4，找不到才看表1 底下任一張
  const dyeOrder =
    (sourceItemId ? dyeOrders.find((d) => d.items.some((i) => i.sourceItemId === sourceItemId)) : undefined) ??
    dyeOrders.find((d) => dyeOrderNoticeIds(d).includes(parentId))
  if (dyeOrder) {
    return {
      productionCode: `J${dayjs(dyeOrder.effectiveAt ?? dyeOrder.dueDate).format('YYMMDD')}C`,
      dyeOrderId: dyeOrder.id,
    }
  }
  const purchaseOrder =
    (sourceItemId ? purchaseOrders.find((po) => po.items.some((i) => i.sourceItemId === sourceItemId)) : undefined) ??
    purchaseOrders.find((po) => purchaseOrderNoticeIds(po).includes(parentId))
  return { purchaseOrderId: purchaseOrder?.id }
}

/** 表9主號：AB-YYYYMMDD-NNN，依受理當下日期產生，不繼承原出貨單的主號子序號 */
function nextAbnormalId(at: dayjs.Dayjs): string {
  const prefix = `AB-${at.format('YYYYMMDD')}`
  const countToday = abnormalNotices.filter((n) => n.kind === '客訴異常' && n.id.startsWith(prefix)).length
  return `${prefix}-${pad(countToday + 1)}`
}

export function createAbnormalNotice(input: AbnormalNoticeInput): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '建立')
  // 管理層不得建立表9（權限規格決策38）——本檢查在 assertCanAct 內
  const now = dayjs()
  const source = input.shippingOrderId ? shippingOrders.find((s) => s.id === input.shippingOrderId) : undefined
  if (input.shippingOrderId && !source) throw new Error(`出貨單 ${input.shippingOrderId} 不存在`)
  const item = source?.items[input.shippingOrderItemIndex ?? 0]

  // 客戶簽收後 6 個月內方可提出客訴，逾期不受理；異常通知附單沒有客戶簽收這個起算點，不受此限
  if (input.kind === '客訴異常' && !isWithinAbnormalClaimWindow(source?.shipDate, now.toISOString())) {
    throw new Error(
      `出貨日 ${dayjs(source?.shipDate).format('YYYY/MM/DD')} 已逾 ${ABNORMAL_CLAIM_MONTHS} 個月客訴受理期限，不受理`,
    )
  }
  if (!(input.abnormalQty > 0)) throw new Error('異常數量需大於 0')
  // 上限為原出貨數量；附單（決策168）不受此限——向染整廠追討的可能是整批損失，不只出給客戶的那一段
  if (item && input.kind === '客訴異常' && input.abnormalQty > item.yard) {
    throw new Error(`異常數量不可大於原出貨數量 ${item.yard}`)
  }

  const parent = input.parentAbnormalId ? abnormalNotices.find((n) => n.id === input.parentAbnormalId) : undefined
  if (input.parentAbnormalId && !parent) throw new Error(`異常通知單 ${input.parentAbnormalId} 不存在`)
  // 決策169：附單在主單經管理層批准後才開——追討方向要先定案；皇加自行發現的獨立附單沒有主單，不受此限
  if (parent && !parent.approvedAt) throw new Error(`主單 ${parent.id} 尚未經管理層批准，不可建立附單`)
  if (parent?.status === '已完成') throw new Error(`主單 ${parent.id} 已結案，不可再建立附單`)

  let id: string
  if (input.kind === '上游追討') {
    // 附單編號沿用主號貫穿慣例：有母單取母單主號，皇加自行發現者自產獨立主號，兩者同樣掛 -U{n}
    const base = parent ? parent.id : nextAbnormalId(now)
    const siblings = abnormalNotices.filter((n) => n.kind === '上游追討' && n.id.startsWith(`${base}-U`)).length
    id = `${base}-U${siblings + 1}`
  } else {
    id = nextAbnormalId(now)
  }

  const notice: AbnormalNotice = {
    id,
    kind: input.kind,
    parentAbnormalId: parent?.id,
    status: '受理中',
    createdAt: now.toISOString(),
    noticeDate: now.toISOString(),
    createdByAccountId: (accounts.find((a) => a.roles.includes('業務')) ?? accounts[0]).id,
    customerId: input.customerId ?? source?.customerId,
    // 合併出貨單的各列來自不同表1（決策163），追溯取這一列自己的來源
    ...resolveAbnormalTrace(source && item ? shippingItemNoticeId(source, item) : source?.parentId, item?.sourceItemId),
    shippingOrderId: source?.id,
    shipDate: source?.shipDate,
    productName: item?.roricaProductName ?? '',
    color: item?.color ?? '',
    shippedQty: item?.yard ?? 0,
    unit: 'Yard',
    abnormalQty: input.abnormalQty,
    categoryName: input.categoryName,
    categoryItem: input.categoryItem,
    issueNote: input.issueNote,
    handling: input.handling,
    batchDefectRollCodes: [],
  }
  abnormalNotices.unshift(notice)

  if (input.batchDefectRollCodes && input.batchDefectRollCodes.length > 0) {
    applyBatchDefectMarking(notice, input.batchDefectRollCodes)
  }
  return delay(notice)
}

function requireAbnormalNotice(id: string): number {
  const idx = abnormalNotices.findIndex((n) => n.id === id)
  if (idx === -1) throw new Error(`異常通知單 ${id} 不存在`)
  return idx
}

/**
 * 同批庫存連動標記：把同批未出貨的布卷一併標記為瑕疵／報廢，避免問題庫存繼續被挑選出貨。
 * 已完成／已終止／已標記過的捲直接略過（不是錯誤，只是無從標記），實際標記到的才記回單上。
 */
function applyBatchDefectMarking(notice: AbnormalNotice, rollCodes: string[]): string[] {
  const now = dayjs().toISOString()
  const marked: string[] = []
  rollCodes.forEach((rollCode) => {
    const idx = fabricLabels.findIndex((l) => l.rollCode === rollCode)
    if (idx === -1) return
    const label = fabricLabels[idx]
    if (label.status !== '在庫') return
    fabricLabels[idx] = {
      ...label,
      status: '瑕疵／報廢',
      defectedAt: now,
      defectNote: `同批庫存連動標記（${notice.id}）`,
    }
    marked.push(rollCode)
  })
  const noticeIdx = abnormalNotices.findIndex((n) => n.id === notice.id)
  if (noticeIdx !== -1) {
    const current = abnormalNotices[noticeIdx]
    abnormalNotices[noticeIdx] = {
      ...current,
      batchDefectRollCodes: [...new Set([...current.batchDefectRollCodes, ...marked])],
    }
  }
  return marked
}

export function markAbnormalBatchRolls(id: string, rollCodes: string[]): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '收單處理')
  const idx = requireAbnormalNotice(id)
  if (abnormalNotices[idx].status === '已完成') throw new Error('已完成的異常通知單不可再標記同批庫存')
  const marked = applyBatchDefectMarking(abnormalNotices[idx], rollCodes)
  if (marked.length === 0) throw new Error('選取的布卷皆已出貨完畢、已終止或已標記，無可標記的捲號')
  return delay(abnormalNotices[requireAbnormalNotice(id)])
}

/** 生管回覆與處理方式（可複選）於「受理中」階段編輯 */
export function updateAbnormalNoticeHandling(
  id: string,
  input: {
    handling: AbnormalHandling
    productionReply?: string
    categoryName?: AbnormalNotice['categoryName']
    categoryItem?: string
  },
): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '收單處理')
  const idx = requireAbnormalNotice(id)
  if (abnormalNotices[idx].status === '已完成') throw new Error('已完成的異常通知單不可修改')
  if (abnormalNotices[idx].status === '處理中' && !abnormalNotices[idx].approvedAt) {
    throw new Error('已送管理層批准，批准前不可修改處理方式；如需修改請由管理層退回')
  }
  abnormalNotices[idx] = {
    ...abnormalNotices[idx],
    handling: input.handling,
    productionReply: input.productionReply,
    categoryName: input.categoryName,
    categoryItem: input.categoryItem,
  }
  return delay(abnormalNotices[idx])
}

/**
 * 表9 流程（決策169，2026/10/29）：業務建單（受理中）→ 生管填回覆與處理方式後「進入處理」（處理中、待批准）
 * → **管理層批准** → 執行處理方式、建立附單 → 會計簽核 → 會計結案（主單與附單同步）。
 * 批准針對的是生管提出的處理方式，所以排在生管之後；建單者不得自行批准。
 */
export function approveAbnormalNotice(id: string): Promise<AbnormalNotice> {
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表9', '批准', notice.createdByAccountId)
  if (notice.status !== '處理中') throw new Error('生管尚未按「進入處理」，還不到批准這一步')
  if (notice.approvedAt) throw new Error('本單已批准過')
  abnormalNotices[idx] = { ...notice, approvedAt: dayjs().toISOString(), approvedByAccountId: account.id }
  return delay(abnormalNotices[idx])
}

/**
 * 表9 管理層退回（權限規格決策37；決策169 起退回生管）：處理方式不妥、資訊不足或不應受理時退回。
 * 單據回到「受理中」，由生管修改回覆或處理方式後再按「進入處理」送批准；業務需補資料也在此時修改。
 */
export function rejectAbnormalNotice(id: string, reason: string): Promise<AbnormalNotice> {
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表9', '退回')
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，業務無從修正')
  if (notice.status !== '處理中' || notice.approvedAt) throw new Error('僅「處理中」且尚未批准的異常通知單可退回')
  abnormalNotices[idx] = {
    ...notice,
    status: '受理中',
    processedAt: undefined,
    approvedAt: undefined,
    approvedByAccountId: undefined,
    rejections: [
      ...(notice.rejections ?? []),
      { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() },
    ],
  }
  return delay(abnormalNotices[idx])
}

/**
 * 表9 會計簽核（權限規格決策25；決策169 起所有表9 與附單都要）：財務記錄簽核帳號與時間，是結案的前提。
 * 在管理層批准、且勾選的處理方式都做完之後才簽——會計簽的是最終處理結果。
 * 表單上的會計簽名欄維持唯讀、列印後手簽。
 */
export function signAbnormalNoticeAccounting(id: string): Promise<AbnormalNotice> {
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  const account = requireCurrentAccount()
  assertCanAct(account, '表9', '會計簽核', notice.createdByAccountId)
  if (notice.accountingSignedAt) throw new Error('本單已完成會計簽核')
  const blockers = abnormalCloseBlockers(notice, { skipAccounting: true })
  if (blockers.length > 0) throw new Error(`尚不可會計簽核：${blockers.join('；')}`)
  abnormalNotices[idx] = {
    ...notice,
    accountingSignedAt: dayjs().toISOString(),
    accountingSignedByAccountId: account.id,
  }
  return delay(abnormalNotices[idx])
}

/** 生管「進入處理」（決策169）：生管回覆與處理方式必填，送出後等管理層批准；批准前不可執行任何處理 */
export function startAbnormalProcessing(id: string): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '收單處理')
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  if (notice.status !== '受理中') throw new Error('僅「受理中」的異常通知單可進入處理')
  if (!notice.productionReply?.trim()) throw new Error('請先填寫生管回覆')
  const { returnGoods, deduction, replacement, other } = notice.handling
  if (!returnGoods && !deduction && !replacement && !other) throw new Error('請至少勾選一種處理方式')
  abnormalNotices[idx] = {
    ...notice,
    status: '處理中',
    processedAt: dayjs().toISOString(),
    // 批准與會計簽核都針對這次送出的處理方式：舊流程在受理中就留下的批准／簽核紀錄不沿用，要重新走一次
    approvedAt: undefined,
    approvedByAccountId: undefined,
    accountingSignedAt: undefined,
    accountingSignedByAccountId: undefined,
  }
  return delay(abnormalNotices[idx])
}

/** 退貨路徑：倉管收貨進退貨暫存倉，逐筆登記退回的布卷（條碼遺失者可留空） */
export function registerReturnedRoll(id: string, input: { rollCode?: string; yard: number }): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '退貨收貨複核')
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  if (notice.status !== '處理中') throw new Error('僅「處理中」的異常通知單可登記退回布卷')
  assertAbnormalApproved(notice)
  if (!notice.handling.returnGoods) throw new Error('本單未勾選「退貨」處理方式')
  if (!(input.yard > 0)) throw new Error('退回碼數需大於 0')
  const returned: ReturnedRoll = { rollCode: input.rollCode?.trim() || undefined, yard: input.yard, verdict: '待複核' }
  abnormalNotices[idx] = { ...notice, returnedRolls: [...(notice.returnedRolls ?? []), returned] }
  return delay(abnormalNotices[idx])
}

/**
 * 人工複核判定良品／瑕疵，決定退回布卷的條碼歸宿：
 * - 良品：原條碼「復活」回到「在庫」（已完成的條碼因退貨回到可用，是對「不可逆」原則的正式例外；部分出貨的捲本來就在庫，只加回長度），
 *   長度加回退回碼數並記一筆異動紀錄；
 * - 良品但條碼遺失（登記時未填條碼）：比照分割拆捲的接續流水號規則產生全新條碼，該次退回視為新的入庫事件；
 * - 瑕疵：轉為瑕疵／報廢，不可再被任何訂單挑選（無原條碼者不進庫，僅留紀錄）。
 */
export function reviewReturnedRoll(
  id: string,
  index: number,
  verdict: '良品' | '瑕疵',
  note?: string,
): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '退貨收貨複核')
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  const rolls = [...(notice.returnedRolls ?? [])]
  const returned = rolls[index]
  if (!returned) throw new Error('找不到該筆退回布卷紀錄')
  if (returned.verdict !== '待複核') throw new Error('該筆退回布卷已複核完成')
  assertAbnormalApproved(notice)

  const now = dayjs().toISOString()
  let newRollCode: string | undefined

  if (verdict === '良品') {
    if (returned.rollCode) {
      const labelIdx = fabricLabels.findIndex((l) => l.rollCode === returned.rollCode)
      if (labelIdx === -1) throw new Error(`入庫條碼 ${returned.rollCode} 不存在`)
      const label = fabricLabels[labelIdx]
      if (label.status === '瑕疵／報廢') throw new Error('已標記為瑕疵／報廢的布卷不可復活')
      if (label.status === '已終止') throw new Error('已分割終止的布卷不可復活，請改以遺失條碼方式新建')
      const afterLength = Number((label.length + returned.yard).toFixed(2))
      fabricLabels[labelIdx] = {
        ...label,
        length: afterLength,
        status: '在庫',
        lengthHistory: [
          ...(label.lengthHistory ?? []),
          { at: now, beforeLength: label.length, afterLength, reason: `退貨複核良品復活（${notice.id}）` },
        ],
      }
    } else {
      // 條碼遺失：改開新條碼，流水號接續同一胚布編號目前的最大號
      const sample = fabricLabels.find(
        (l) => (notice.productId && l.productId === notice.productId) || l.productName === notice.productName,
      )
      const prefix = sample ? rollCodePrefixAndSeq(sample.rollCode).prefix : `RTN${dayjs().format('YYMMDD')}`
      const maxSeq = fabricLabels
        .filter((l) => rollCodePrefixAndSeq(l.rollCode).prefix === prefix)
        .reduce((max, l) => Math.max(max, rollCodePrefixAndSeq(l.rollCode).seq), 0)
      newRollCode = `${prefix}-${pad(maxSeq + 1, 2)}`
      fabricLabels.unshift({
        id: `${notice.id}-R${index + 1}`,
        receiptId: notice.id,
        rollCode: newRollCode,
        productName: notice.productName,
        productId: notice.productId ?? sample?.productId,
        composition: sample?.composition,
        color: notice.color,
        width: sample?.width ?? 0,
        widthSpec: sample?.widthSpec,
        length: returned.yard,
        unit: 'Yard',
        status: '在庫',
        lengthHistory: [
          { at: now, beforeLength: 0, afterLength: returned.yard, reason: `退貨良品新建條碼（${notice.id}）` },
        ],
      })
    }
  } else if (returned.rollCode) {
    const labelIdx = fabricLabels.findIndex((l) => l.rollCode === returned.rollCode)
    if (labelIdx !== -1 && fabricLabels[labelIdx].status !== '瑕疵／報廢') {
      fabricLabels[labelIdx] = {
        ...fabricLabels[labelIdx],
        status: '瑕疵／報廢',
        defectedAt: now,
        defectNote: note?.trim() || `退貨複核判定瑕疵（${notice.id}）`,
      }
    }
  }

  rolls[index] = { ...returned, verdict, reviewedAt: now, newRollCode, note: note?.trim() || undefined }
  abnormalNotices[idx] = { ...notice, returnedRolls: rolls }
  return delay(abnormalNotices[idx])
}

/**
 * 補貨換貨：不另開「換貨單」，改以「本單＋新出貨單」兩個獨立動作完成，
 * 新出貨單記錄來源表9單號供追溯換貨事件的完整脈絡。
 */
export function createReplacementShippingOrder(id: string): Promise<ShippingOrder> {
  assertCanAct(getCurrentAccount(), '表8', '建立')
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  const replacement = notice.handling.replacement
  if (!replacement) throw new Error('本單未勾選「補貨換貨」處理方式')
  assertAbnormalApproved(notice)
  if (replacement.shippingOrderId) throw new Error(`已建立換貨出貨單 ${replacement.shippingOrderId}`)
  const source = notice.shippingOrderId ? shippingOrders.find((s) => s.id === notice.shippingOrderId) : undefined
  if (!source) throw new Error('找不到原出貨單，無法建立換貨出貨單')

  const warehouseAccount = accounts.find((a) => a.roles.includes('倉管')) ?? accounts[0]
  const order: ShippingOrder = {
    id: nextShippingOrderId(source.parentId),
    parentId: source.parentId,
    customerId: source.customerId,
    status: '草稿',
    shipDate: dayjs().toISOString(),
    isSampleOrder: false,
    items: [
      {
        customerProductName: source.items[0]?.customerProductName,
        roricaProductName: notice.productName,
        color: notice.color,
        rollCodes: [],
        yard: replacement.yard,
        meter: Number(yardToMeter(replacement.yard).toFixed(1)),
        note: `換貨補出（來源 ${notice.id}）`,
      },
    ],
    operatorAccountId: warehouseAccount.id,
    sourceAbnormalId: notice.id,
  }
  shippingOrders.unshift(order)
  abnormalNotices[idx] = {
    ...notice,
    handling: { ...notice.handling, replacement: { ...replacement, shippingOrderId: order.id } },
  }
  return delay(order)
}

/** 執行處理方式（退貨登記與複核、換貨出貨單）前須經管理層批准：核決在前、執行在後（決策169） */
function assertAbnormalApproved(notice: AbnormalNotice): void {
  if (!notice.approvedAt) throw new Error('本單尚未經管理層批准，不可執行處理方式')
}

/**
 * 會計結案（決策169）：主單與它的所有附單**同步結案**，不論從哪一張按。
 * 每一張都要已批准、處理方式做完、已會計簽核；任何一張不符就整組擋下並列出缺什麼，不會只結一半。
 * 已結案的成員略過。逾 12 個月未結案僅提醒追蹤，不阻擋結案。
 */
export function completeAbnormalNotice(id: string): Promise<AbnormalNotice> {
  assertCanAct(getCurrentAccount(), '表9', '結案')
  const idx = requireAbnormalNotice(id)
  const notice = abnormalNotices[idx]
  if (notice.status === '已完成') throw new Error('本單已結案')
  const family = abnormalFamily(notice, abnormalNotices).filter((n) => n.status !== '已完成')
  const problems = family
    .map((n) => ({ id: n.id, blockers: abnormalCloseBlockers(n) }))
    .filter((p) => p.blockers.length > 0)
  if (problems.length > 0) {
    throw new Error(
      `主單與附單須一起結案，尚不可結案——${problems.map((p) => `${p.id}：${p.blockers.join('、')}`).join('；')}`,
    )
  }
  const now = dayjs().toISOString()
  family.forEach((member) => {
    const i = abnormalNotices.findIndex((n) => n.id === member.id)
    abnormalNotices[i] = { ...abnormalNotices[i], status: '已完成', completedAt: now }
  })
  return delay(abnormalNotices[idx])
}

// ---------- 主檔的新增／刪除（編輯見各主檔的 update*） ----------

/**
 * 主檔識別碼一律由系統產生，格式為「前綴-三位流水號」。
 * 流水號取現有最大值 +1 而非「筆數 +1」——刪除過任何一筆之後，以筆數計會產生重複主鍵。
 */
function nextMasterId(prefix: string, existing: { id: string }[]): string {
  const max = existing.reduce((m, row) => {
    const n = Number(row.id.replace(`${prefix}-`, ''))
    return Number.isFinite(n) ? Math.max(m, n) : m
  }, 0)
  return `${prefix}-${pad(max + 1)}`
}

/** 對外代號（客戶代碼／廠商代碼／帳戶代碼）的預設值，同樣取最大流水號 +1，使用者可自行改寫 */
function nextMasterCode(prefix: string, existing: { code: string }[]): string {
  const max = existing.reduce((m, row) => {
    const n = Number(row.code.replace(prefix, ''))
    return Number.isFinite(n) ? Math.max(m, n) : m
  }, 0)
  return `${prefix}${pad(max + 1)}`
}

/**
 * 主檔刪除一律採「有引用就擋下」，不做連鎖刪除也不留孤兒參照——
 * 單據上的客戶／廠商／商品是歷史事實，刪掉主檔會讓既有單據指向不存在的資料。
 * 已經用過的主檔要停用，正確做法是改狀態或改名，不是刪除。
 */
function assertNotReferenced(label: string, refs: { where: string; ids: string[] }[]): void {
  const hit = refs.find((r) => r.ids.length > 0)
  if (hit) {
    const shown = hit.ids.slice(0, 3).join('、')
    const more = hit.ids.length > 3 ? ` 等 ${hit.ids.length} 筆` : ''
    throw new Error(`${label}已被${hit.where}引用（${shown}${more}），不可刪除；如需停用請改由編輯調整內容`)
  }
}

/** 聯絡資訊中受可見性遮蔽的欄位（field-visibility.ts 客戶與廠商兩處相同） */
const PRIVATE_CONTACT_FIELDS = ['email', 'phone', 'mobile', 'shippingAddress', 'bankAccount'] as const

/**
 * 看不到聯絡資訊的帳號存檔時，把被遮掉的欄位從原資料補回去。
 *
 * 讀取端已把這些欄位拿掉，畫面送回來的聯絡資訊陣列裡就沒有它們；
 * 直接整個陣列覆寫，等於替看不到的人把電話、銀行帳戶全部清空。
 * 以姓名對回原本那一組（同名者依序配對），新加的組別對不到就不補。
 */
function keepHiddenContactFields(
  next: CustomerContact[],
  original: CustomerContact[],
  group: FieldGroup,
): CustomerContact[] {
  if (canSeeFieldGroup(getCurrentAccount(), group)) return next
  const used = new Set<number>()
  return next.map((contact) => {
    const idx = original.findIndex((o, i) => !used.has(i) && o.name.trim() === contact.name.trim())
    if (idx === -1) return contact
    used.add(idx)
    const restored = { ...contact }
    for (const field of PRIVATE_CONTACT_FIELDS) {
      if (!restored[field] && original[idx][field]) restored[field] = original[idx][field]
    }
    return restored
  })
}

/** 聯絡資訊：至少要有一組且填了聯絡人姓名，其餘組別與欄位皆非必填。客戶與廠商主檔共用（決策151） */
function assertCustomerContacts(contacts: CustomerContact[]): void {
  const filled = contacts.filter((c) => c.name.trim())
  if (filled.length === 0) throw new Error('請至少填寫一組聯絡資訊的聯絡人姓名')
}

export function createCustomer(input: CustomerInput): Promise<Customer> {
  assertCanMaintainMaster(getCurrentAccount(), '客戶')
  if (!input.code.trim()) throw new Error('客戶代碼為必填')
  if (!input.shortName.trim()) throw new Error('客戶簡稱為必填')
  assertCustomerContacts(input.contacts)
  if (customers.some((c) => c.code.trim() === input.code.trim())) {
    throw new Error(`客戶代碼「${input.code}」已被其他客戶使用`)
  }
  const customer: Customer = {
    ...input,
    id: nextMasterId('CUST', customers),
    contacts: input.contacts.filter((c) => c.name.trim()),
  }
  customers.unshift(customer)
  return delay(customer)
}

export function deleteCustomer(id: string): Promise<{ id: string }> {
  assertCanMaintainMaster(getCurrentAccount(), '客戶')
  const customer = customers.find((c) => c.id === id)
  if (!customer) throw new Error(`客戶 ${id} 不存在`)
  assertNotReferenced(`客戶「${customer.shortName}」`, [
    { where: '包裝通知單', ids: packingNotices.filter((n) => n.customerId === id).map((n) => n.id) },
    { where: '商品資料主檔', ids: products.filter((p) => p.customerId === id).map((p) => p.id) },
    { where: '出貨單', ids: shippingOrders.filter((s) => s.customerId === id).map((s) => s.id) },
    { where: '庫存預留', ids: stockReservations.filter((r) => r.customerId === id).map((r) => r.id) },
  ])
  customers.splice(customers.indexOf(customer), 1)
  return delay({ id })
}

export function createVendor(input: VendorInput): Promise<Vendor> {
  assertCanMaintainMaster(getCurrentAccount(), '廠商')
  if (!input.code.trim()) throw new Error('廠商代碼為必填')
  if (!input.name.trim()) throw new Error('廠名為必填')
  if (input.types.length === 0) throw new Error('請至少選擇一種廠商類型')
  if (!input.taxId?.trim()) throw new Error('統一編號為必填')
  assertCustomerContacts(input.contacts)
  if (vendors.some((v) => v.code.trim() === input.code.trim())) {
    throw new Error(`廠商代碼「${input.code}」已被其他廠商使用`)
  }
  const vendor: Vendor = {
    ...input,
    id: nextMasterId('VEND', vendors),
    contacts: input.contacts.filter((c) => c.name.trim()),
  }
  vendors.unshift(vendor)
  return delay(vendor)
}

export function deleteVendor(id: string): Promise<{ id: string }> {
  assertCanMaintainMaster(getCurrentAccount(), '廠商')
  const vendor = vendors.find((v) => v.id === id)
  if (!vendor) throw new Error(`廠商 ${id} 不存在`)
  assertNotReferenced(`廠商「${vendor.name}」`, [
    {
      where: '訂購單',
      ids: purchaseOrders.filter((p) => p.vendorId === id || p.dyeVendorId === id).map((p) => p.id),
    },
    { where: '打色通知單', ids: dyeRequests.filter((d) => d.dyeVendorId === id).map((d) => d.id) },
    { where: '染單', ids: dyeOrders.filter((d) => d.vendorId === id).map((d) => d.id) },
    { where: '二次加工單', ids: secondaryProcessingOrders.filter((o) => o.vendorId === id).map((o) => o.id) },
    { where: '入庫單', ids: goodsReceipts.filter((r) => r.vendorId === id).map((r) => r.id) },
  ])
  vendors.splice(vendors.indexOf(vendor), 1)
  return delay({ id })
}

/**
 * 建立商品：產品編號與產品序號皆由系統指派。
 * 序號是「同一皇加品名底下第幾個規格分支」，故取同名同客戶的既有筆數 +1，
 * 讓新建的規格差異自動成為下一個分支，而不是覆蓋既有商品。
 */
export function createProduct(input: ProductInput): Promise<Product> {
  assertCanMaintainMaster(getCurrentAccount(), '商品')
  if (!input.productName.trim()) throw new Error('皇加品名為必填')
  if (!input.customerId) throw new Error('請選擇所屬客戶')
  const branchNo =
    products.filter((p) => p.productName === input.productName.trim() && p.customerId === input.customerId).length + 1
  // 同一皇加品名的新分支沿用既有產品編號；全新品名才給該類別的下一個編號
  const sibling = products.find(
    (p) => p.productName === input.productName.trim() && p.customerId === input.customerId,
  )
  const productCode = sibling?.productCode ?? nextProductCode(input.categoryCode)
  const sortNo = pad(branchNo, 2)
  const product: Product = {
    ...input,
    id: `${productCode}-${sortNo}`,
    productCode,
    sortNo,
    // 歷史色號由表3／表4 實際使用時累積，新建商品一律從空的色卡開始
    colors: [],
    weightMY: Number(yardWeightToMeterWeight(input.weightGY).toFixed(2)),
    vendorGreigeCodes: input.vendorGreigeCodes ? cleanVendorGreigeCodes(input.vendorGreigeCodes) : undefined,
  }
  products.unshift(product)
  return delay(product)
}

export function deleteProduct(id: string): Promise<{ id: string }> {
  assertCanMaintainMaster(getCurrentAccount(), '商品')
  const product = products.find((p) => p.id === id)
  if (!product) throw new Error(`商品 ${id} 不存在`)
  assertNotReferenced(`商品「${product.productName}」`, [
    {
      where: '包裝通知單明細',
      ids: packingNotices.filter((n) => n.items.some((i) => i.productId === id)).map((n) => n.id),
    },
    { where: '布卷資料', ids: fabricLabels.filter((l) => l.productId === id).map((l) => l.rollCode) },
    {
      where: '訂購單明細',
      ids: purchaseOrders.filter((p) => p.items.some((i) => i.productId === id)).map((p) => p.id),
    },
  ])
  products.splice(products.indexOf(product), 1)
  return delay({ id })
}

// ---------- 帳號主檔 ----------

/** 帳號主檔編輯視窗可輸入的欄位；系統編號為自動產生的主鍵，不在其中 */
export type AccountInput = Omit<Account, 'id'>

function assertAccountInput(input: AccountInput, selfId?: string): void {
  if (!input.code.trim()) throw new Error('帳戶代碼為必填')
  if (!input.name.trim()) throw new Error('姓名為必填')
  if (!input.password.trim()) throw new Error('密碼為必填')
  if (input.roles.length === 0) throw new Error('請至少選擇一種角色')
  if (accounts.some((a) => a.id !== selfId && a.code.trim() === input.code.trim())) {
    throw new Error(`帳戶代碼「${input.code}」已被其他帳號使用`)
  }
}

export function createAccount(input: AccountInput): Promise<Account> {
  assertCanMaintainMaster(getCurrentAccount(), '帳號')
  assertAccountInput(input)
  const account: Account = { ...input, id: nextMasterId('ACC', accounts) }
  accounts.unshift(account)
  return delay(account)
}

/**
 * 安全底線（權限規格決策20、第七章第 1 節）：系統至少須保留一個具「帳號管理」權限的**啟用**帳號。
 * 管理員不得把最後一個管理員角色停用、移除該權限或刪除該帳號，否則將無人能再維護系統。
 * 本約束於資料層強制執行，不出現在管理員的設定介面上。
 */
function assertLastAdminSurvives(afterChange: Account[]): void {
  const remaining = afterChange.filter((a) => a.status === '啟用' && a.roles.includes('管理員'))
  if (remaining.length === 0) {
    throw new Error('系統至少須保留一個啟用中的管理員帳號，否則將無人能再維護權限設定（權限規格決策20）')
  }
}

export function updateAccount(id: string, input: AccountInput): Promise<Account> {
  assertCanMaintainMaster(getCurrentAccount(), '帳號')
  const idx = accounts.findIndex((a) => a.id === id)
  if (idx === -1) throw new Error(`帳號 ${id} 不存在`)
  assertAccountInput(input, id)
  const updated: Account = { ...accounts[idx], ...input }
  assertLastAdminSurvives(accounts.map((a, i) => (i === idx ? updated : a)))
  accounts[idx] = updated
  return delay(updated)
}

/**
 * 刪除帳號：已在單據上留下經手紀錄者不可刪除——簽核與經手人是稽核軌跡，
 * 人員離職應改為「停用」（狀態欄），而不是把歷史單據上的經手人抹掉。
 */
/**
 * 個別排除（權限規格決策32）：管理員針對單一帳號勾掉特定動作或欄位群組。
 *
 * 最終權限 ＝（該帳號所有角色的聯集）－（本清單），**排除永遠勝過聯集**。
 * 限制：**只能收緊、不能放寬**——不可用它給某帳號一個其所有角色都沒有的權限，
 * 否則權限來源會分散在兩處、稽核時查不清楚。要放寬就加角色。
 * 故此處逐項驗證：排除的對象必須是該帳號的角色本來就給了的東西。
 */
export function setAccountExclusions(
  id: string,
  exclusions: { actions?: { doc: string; action: string }[]; fieldGroups?: string[]; masters?: string[] },
): Promise<Account> {
  assertCanMaintainMaster(getCurrentAccount(), '帳號')
  const idx = accounts.findIndex((a) => a.id === id)
  if (idx === -1) throw new Error(`帳號 ${id} 不存在`)
  const account = accounts[idx]

  exclusions.actions?.forEach((e) => {
    if (!canDoActionByRoles(account.roles, e.doc as DocKey, e.action as DocAction)) {
      throw new Error(
        `「${account.name}」的角色本來就沒有「${e.doc}－${e.action}」，個別排除只能收緊、不能放寬（決策32）`,
      )
    }
  })
  exclusions.fieldGroups?.forEach((g) => {
    if (!canSeeFieldGroupByRoles(account.roles, g as FieldGroup)) {
      throw new Error(
        `「${account.name}」的角色本來就看不到「${g}」，個別排除只能收緊、不能放寬（決策32）`,
      )
    }
  })
  exclusions.masters?.forEach((master) => {
    if (!EXCLUDABLE_MASTERS.includes(master as MasterKey)) {
      throw new Error('帳號主檔不可排除——排除後可能沒有任何管理員能再修改權限（權限規格決策60）')
    }
    if (!canMaintainMasterByRoles(account.roles, master as MasterKey)) {
      throw new Error(
        `「${account.name}」的角色本來就不能維護「${MASTER_LABELS[master as MasterKey]}」，個別排除只能收緊、不能放寬（決策32）`,
      )
    }
  })

  const updated: Account = { ...account, exclusions }
  accounts[idx] = updated
  return delay(updated)
}

export function deleteAccount(id: string): Promise<{ id: string }> {
  assertCanMaintainMaster(getCurrentAccount(), '帳號')
  const account = accounts.find((a) => a.id === id)
  if (!account) throw new Error(`帳號 ${id} 不存在`)
  assertNotReferenced(`帳號「${account.name}」`, [
    { where: '入庫單經手人', ids: goodsReceipts.filter((r) => r.operatorAccountId === id).map((r) => r.id) },
    { where: '出貨單經手人', ids: shippingOrders.filter((s) => s.operatorAccountId === id).map((s) => s.id) },
  ])
  assertLastAdminSurvives(accounts.filter((a) => a.id !== id))
  accounts.splice(accounts.indexOf(account), 1)
  return delay({ id })
}

/**
 * 下一個產品編號：依「產品類別-流水號」取該類別現有的最大流水號加一。
 * 只認得「類別-數字」的既有編號，類別前綴與所在類別不符者（如列在第二類的 20-60）不列入計算；
 * 萬一算出來的號碼已被占用（例如既有編號本身就跳號），往後找到第一個沒用過的為止。
 */
function nextProductCode(categoryCode: string): string {
  const used = products
    .filter((p) => p.productCode.startsWith(`${categoryCode}-`))
    .map((p) => Number(p.productCode.slice(categoryCode.length + 1).split('-')[0]))
    .filter((n) => Number.isFinite(n))
  let next = (used.length > 0 ? Math.max(...used) : 0) + 1
  while (products.some((p) => p.productCode === `${categoryCode}-${next}`)) next += 1
  return `${categoryCode}-${next}`
}

/** 預設值：新增畫面開啟時帶入的代號，避免使用者自己想編碼規則 */
export const masterDefaults = {
  customerCode: () => nextMasterCode('C', customers),
  /** 新增商品時預覽用：實際編號仍於建檔當下產生 */
  productCode: (categoryCode: string) => nextProductCode(categoryCode),
  vendorCode: () => nextMasterCode('V', vendors),
  accountCode: () => nextMasterCode('A', accounts),
}

// ---------- 布卷資料主檔（表7 條碼） ----------

/**
 * 布卷可修改的欄位。
 *
 * 布卷不開放手動新增：每一捲都必須由入庫單（表6）確認時產生，
 * 憑空建立的布卷沒有來源入庫單，庫存與追溯就斷了。要多一捲請從入庫單新增布卷，
 * 或用分割布卷把既有的一捲拆成兩捲。
 *
 * 條碼編號同樣不可改：它已經印在實體標籤上、貼在布捲上，也被出貨明細引用。
 */
/**
 * 布卷編輯：皇加品名改為從商品資料主檔選「產品分支」，品名／成分／幅寬一律由主檔帶入，
 * 不再開放自由輸入——自由輸入會讓布卷的品名與它掛的產品編號各說各話，
 * 庫存查的是 productId，畫面看的是 productName，兩邊一不一致就對不起來。
 */
export interface FabricLabelInput {
  /** 產品分支（記錄識別碼，如 8-13-02），決定皇加品名、成分、幅寬 */
  productId: string
  color: string
  batchCode?: string
  /** 倉儲版號：手動輸入、非必填，不印在實體標籤上 */
  storagePalletNo?: string
  /** 長度（碼）：更正量測或登打錯誤用；異動一律寫入長度異動紀錄 */
  length: number
  /** 長度更正的原因，會寫進異動紀錄供日後追查 */
  lengthChangeReason?: string
  /** 損耗長度修正（決策165）：只有分割／合併產生的布卷有此欄位 */
  lossLength?: number
}

export function updateFabricLabel(id: string, input: FabricLabelInput): Promise<FabricLabel> {
  assertCanMaintainMaster(getCurrentAccount(), '布卷')
  const idx = fabricLabels.findIndex((l) => l.id === id)
  if (idx === -1) throw new Error(`布卷 ${id} 不存在`)
  const current = fabricLabels[idx]
  const product = products.find((p) => p.id === input.productId)
  if (!product) throw new Error('請從商品資料主檔選擇皇加品名')
  if (!input.color.trim()) throw new Error('顏色為必填')
  // 改掛到別的產品分支＝這捲布換了身分；已被單據用到的捲號不能換，否則預留、出貨、異常單的品名跟著變
  if (product.id !== current.productId) assertRollNotReferenced(current, true)
  if (input.length < 0) throw new Error('長度不可為負數')
  if (input.lossLength !== undefined) assertValidLoss(input.lossLength)
  const lossChanged = input.lossLength !== undefined && input.lossLength !== (current.lossLength ?? 0)

  const lengthChanged = Number(input.length.toFixed(2)) !== Number(current.length.toFixed(2))
  // 長度是庫存與出貨的依據，任何更動都要留下前後值與原因，不可靜默覆蓋
  const lengthHistory = lengthChanged
    ? [
        ...(current.lengthHistory ?? []),
        {
          at: dayjs().toISOString(),
          beforeLength: current.length,
          afterLength: input.length,
          reason:
            input.lengthChangeReason?.trim() ||
            (lossChanged ? `損耗修正 ${current.lossLength ?? 0} → ${input.lossLength}` : '主檔手動更正長度'),
        },
      ]
    : current.lengthHistory

  const updated: FabricLabel = {
    ...current,
    productId: product.id,
    productName: product.productName,
    composition: product.material,
    width: product.width,
    widthSpec: product.widthSpec,
    color: input.color.trim(),
    batchCode: input.batchCode?.trim() || undefined,
    storagePalletNo: input.storagePalletNo?.trim() || undefined,
    length: input.length,
    lengthHistory,
    lossLength: lossChanged ? input.lossLength : current.lossLength,
  }
  fabricLabels[idx] = updated
  return delay(updated)
}

/**
 * 刪除布卷：僅限尚未被任何單據用到的布卷。
 * 已預留、已出貨或已列入異常通知單的捲號代表實體布已經動過，
 * 刪掉會讓那些單據指向不存在的捲號；此時應改用「標記瑕疵／報廢」讓它退出可用庫存。
 */
export function deleteFabricLabel(id: string): Promise<{ id: string }> {
  assertCanMaintainMaster(getCurrentAccount(), '布卷')
  const label = fabricLabels.find((l) => l.id === id)
  if (!label) throw new Error(`布卷 ${id} 不存在`)
  assertRollNotReferenced(label)
  fabricLabels.splice(fabricLabels.indexOf(label), 1)
  return delay({ id })
}

/**
 * 布卷是否已被預留／出貨／異常單用到；用到了就不可刪除，也不可改掛到別的產品分支。
 * 不傳 onChangeProduct 時沿用主檔共用的「不可刪除」訊息。
 */
function assertRollNotReferenced(label: FabricLabel, onChangeProduct = false) {
  const refs = rollReferences(label)
  if (!onChangeProduct) {
    assertNotReferenced(`布卷「${label.rollCode}」`, refs)
    return
  }
  const hit = refs.find((r) => r.ids.length > 0)
  if (hit) {
    throw new Error(
      `布卷「${label.rollCode}」已被${hit.where}引用（${hit.ids.slice(0, 3).join('、')}），不可改掛到別的皇加品名；如為入庫登錯，請先解除引用`,
    )
  }
}

/**
 * 引用這捲布的單據：預留中的庫存預留、出貨單明細、異常通知單。
 * openShippingOnly：只算還沒完成的出貨單——合併時用；刪除與改產品仍算全部（已出過貨的捲不能憑空消失）
 */
function rollReferences(label: FabricLabel, opts: { openShippingOnly?: boolean } = {}): { where: string; ids: string[] }[] {
  return [
    {
      where: '庫存預留',
      ids: stockReservations
        .filter((r) => isReservationLocking(r) && r.rollCodes.includes(label.rollCode))
        .map((r) => r.id),
    },
    {
      where: '出貨單明細',
      ids: shippingOrders
        .filter((s) => !(opts.openShippingOnly && s.status === '已完成'))
        .filter((s) => s.items.some((i) => i.rollCodes.includes(label.rollCode)))
        .map((s) => s.id),
    },
    {
      where: '異常通知單',
      ids: abnormalNotices
        .filter(
          (n) =>
            (n.batchDefectRollCodes ?? []).includes(label.rollCode) ||
            (n.returnedRolls ?? []).some((r) => r.rollCode === label.rollCode),
        )
        .map((n) => n.id),
    },
  ]
}

// ---------- Phase 2：PI 單（Proforma Invoice） ----------

export type ProformaInvoiceItemInput = Omit<ProformaInvoiceItem, 'id' | 'meter'>

export interface ProformaInvoiceInput {
  /** 客戶名稱：查得到主檔則沿用；查無者 PI 階段僅存名稱，不建主檔（決策51） */
  customerName: string
  contactIndex?: number
  /**
   * 新的收貨人：一併寫進客戶主檔的聯絡資訊，PI 再指向它（2026/09/24）。
   *
   * 潛客剛由 PI 建檔時聯絡資訊是空的，若收貨人只能從主檔既有的聯絡人挑，
   * 新客戶的第一張 PI 就填不完——而報價單沒有收貨人是不能發出去的。
   * 決策37 要求收貨人必須是該客戶底下的聯絡人，這裡不是繞過它，
   * 是把「先去主檔建一組、再回來選」這兩步併成一步，結果完全相同。
   */
  newContact?: { name: string; shippingAddress?: string }
  currency: ProformaInvoice['currency']
  tradeTerm: string
  tradeTermNote?: string
  portOfLoading: ProformaInvoice['portOfLoading']
  destination?: string
  leadTimeDays: ProformaInvoice['leadTimeDays']
  leadTimeNote?: string
  paymentTerm: string
  paymentTermNote?: string
  itemUnit?: 'Yard' | 'Meter'
  /** 收款帳戶（決策138）：未指定時依幣別取預設帳戶 */
  bankAccountId?: string
  items: ProformaInvoiceItemInput[]
  markings: PackingNoticeMarking[]
  /** 取代版專用：填入被取代的前一張 PI 單號（決策24） */
  previousPiId?: string
}

/**
 * 本張 PI 要記下哪一個收款帳戶（決策138）。
 *
 * 只存 id，不在草稿階段就複寫內容——草稿還在改，應該看到最新的主檔。
 * 使用者沒選就落到該幣別的預設；選了已停用的帳戶則擋下（停用的不該進新單）。
 */
function resolvePiBankAccountId(
  currency: ProformaInvoice['currency'],
  bankAccountId: string | undefined,
): string | undefined {
  if (bankAccountId) {
    const picked = companyProfile.bankAccounts.find((a) => a.id === bankAccountId)
    if (!picked) throw new Error(`收款帳戶 ${bankAccountId} 不存在`)
    if (picked.status === '停用') throw new Error(`收款帳戶「${picked.bankName}」已停用，不可用於新單`)
    return picked.id
  }
  return defaultBankAccountFor(companyProfile, currency)?.id
}

function buildPiItems(id: string, items: ProformaInvoiceItemInput[]): ProformaInvoiceItem[] {
  return items.map((item, i) => ({
    ...item,
    // 去前後空白（決策175）：畫面的 schema 已處理，這裡擋其他寫入路徑
    poNo: item.poNo.trim(),
    id: `${id}-L${i + 1}`,
    meter: Number(yardToMeter(item.yard).toFixed(1)),
    colorRatios: (item.colorRatios ?? []).map((v) => v.trim()).filter(Boolean).slice(0, COLOR_RATIO_MAX),
  }))
}

/**
 * PI 的客戶（決策51，2026/09/24 修訂）：查無主檔即當場建檔並分類為**潛客**，一樣給編號。
 *
 * 原設計是 PI 階段不建檔、只留名稱，等回簽轉表1 才建。問題是報價往往先發生、
 * 且同一家可能報過好幾次價——不建檔就只剩一個字串，重複報價看不出是同一家，
 * 聯絡窗口、收貨地址、稅務資料也無處可放。改為當場建檔、標為潛客，
 * 與真正成交過的客戶區分開來；回簽轉表1 時再升為 C level（見 resolveCustomerByName）。
 *
 * 已歇業客戶一律擋下（比照 Phase 1 決策88）。
 */
function resolvePiCustomer(name: string): { customerId: string; customerName: string } {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('客戶名稱必填')
  const existing = customers.find((c) => c.shortName === trimmed || c.fullNameCN === trimmed)
  if (existing?.status === '已歇業') {
    throw new Error(`客戶「${existing.shortName}」主檔狀態為已歇業，不可開立新 PI`)
  }
  if (existing) return { customerId: existing.id, customerName: trimmed }
  return { customerId: createCustomerFromName(trimmed, '潛客').id, customerName: trimmed }
}

/**
 * 把 PI 上填的新收貨人寫進客戶主檔，回傳它在 contacts 裡的位置。
 *
 * 同名者視為同一個人並更新其收貨地址，而不是再加一筆——
 * 同一個窗口報價兩次就多一筆同名聯絡人的話，主檔很快就沒法看了。
 */
function upsertCustomerContact(customerId: string, contact: { name: string; shippingAddress?: string }): number {
  const name = contact.name.trim()
  if (!name) throw new Error('收貨人姓名必填')
  const address = contact.shippingAddress?.trim() || undefined
  const idx = customers.findIndex((c) => c.id === customerId)
  if (idx === -1) throw new Error(`客戶 ${customerId} 不存在`)
  const customer = customers[idx]
  const existing = customer.contacts.findIndex((c) => c.name.trim() === name)

  if (existing >= 0) {
    // 沒填地址就保留主檔原有的，不要用空值把既有資料洗掉
    const contacts = customer.contacts.map((c, i) =>
      i === existing ? { ...c, shippingAddress: address ?? c.shippingAddress } : c,
    )
    customers[idx] = { ...customer, contacts }
    return existing
  }

  customers[idx] = { ...customer, contacts: [...customer.contacts, { name, shippingAddress: address }] }
  return customers[idx].contacts.length - 1
}

function piContactAddress(customerId: string | undefined, contactIndex: number | undefined): string | undefined {
  if (!customerId) return undefined
  const customer = customers.find((c) => c.id === customerId)
  return customer?.contacts[contactIndex ?? 0]?.shippingAddress
}

function nextPiId(base: dayjs.Dayjs): string {
  const prefix = `PI-${base.format('YYYYMMDD')}`
  // 同日已開立的張數 +1；三位流水號（每日上限 999 張）經皇加確認足夠（決策33）
  const countToday = proformaInvoices.filter((pi) => pi.id.startsWith(prefix)).length
  return `${prefix}-${pad(countToday + 1)}`
}

export function createProformaInvoice(input: ProformaInvoiceInput): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '建立')
  const today = dayjs()
  // 取代版沿用母單主號加 -RV{n} 尾碼，客戶收到時認得出是同一筆的改版（決策24）
  const previous = input.previousPiId ? proformaInvoices.find((pi) => pi.id === input.previousPiId) : undefined
  const revisionBase = previous ? previous.id.replace(/-RV\d+$/, '') : undefined
  const id = revisionBase
    ? `${revisionBase}-RV${proformaInvoices.filter((pi) => pi.id.startsWith(`${revisionBase}-RV`)).length + 1}`
    : nextPiId(today)
  // 同一條取代鏈上還有案子卡在「待人工處理」時，不得再開下一張取代版（決策27）
  if (previous) {
    const chainRoot = previous.id.replace(/-RV\d+$/, '')
    const pendingCase = proformaInvoices.find(
      (x) => isPiOnManualHold(x) && x.id.replace(/-RV\d+$/, '') === chainRoot,
    )
    if (pendingCase) {
      throw new Error(`${pendingCase.id} 仍在待人工處理，本案處理完畢前不可再建立取代版`)
    }
  }
  const { customerId, customerName } = resolvePiCustomer(input.customerName)
  // 填了新收貨人就先建進主檔，PI 指向它；沒填則沿用選定的既有聯絡人
  const contactIndex = input.newContact?.name?.trim()
    ? upsertCustomerContact(customerId, input.newContact)
    : input.contactIndex

  const pi: ProformaInvoice = {
    id,
    previousPiId: input.previousPiId,
    status: '草稿',
    createdAt: today.toISOString(),
    quoteValidUntil: piQuoteValidUntil(today).toISOString(),
    customerId,
    customerName,
    contactIndex,
    shippingAddress: piContactAddress(customerId, contactIndex),
    currency: input.currency,
    tradeTerm: input.tradeTerm,
    tradeTermNote: input.tradeTermNote?.trim() || undefined,
    portOfLoading: input.portOfLoading,
    destination: input.destination?.trim() || undefined,
    leadTimeDays: input.leadTimeDays,
    leadTimeNote: input.leadTimeNote?.trim() || undefined,
    paymentTerm: input.paymentTerm,
    paymentTermNote: input.paymentTermNote?.trim() || undefined,
    itemUnit: input.itemUnit ?? 'Yard',
    bankAccountId: resolvePiBankAccountId(input.currency, input.bankAccountId),
    items: buildPiItems(id, input.items),
    markings: input.markings,
    packingNoticeIds: [],
  }
  proformaInvoices.unshift(pi)

  if (previous) {
    // 規則3 的擋下**從 PI 就開始**（決策27）：建立取代版的當下即檢查下游，
    // 已對外發出者，新 PI 就地留在草稿並掛上待人工處理，一張表1 都不會被改到。
    const blockers = piBlockingReasons(previous)
    if (blockers.length > 0) {
      const held: ProformaInvoice = {
        ...pi,
        manualHandling: { detectedAt: today.toISOString(), blockedBy: blockers },
      }
      proformaInvoices[0] = held
      // 原 PI 此時**不作廢**——還沒裁決，舊單可能要繼續出貨；連同其表1 一併凍結
      setManualHoldOnNotices(previous, id)
      return delay(held)
    }
    // 未被擋下才走原本的取代流程：原單標記為被取代（決策24）
    const idx = proformaInvoices.findIndex((x) => x.id === previous.id)
    proformaInvoices[idx] = {
      ...proformaInvoices[idx],
      status: '已作廢',
      voidedAt: today.toISOString(),
      voidReason: `由 ${id} 取代`,
      replacedByPiId: id,
    }
  }
  return delay(pi)
}

/**
 * 規則3 的判定（決策26、27）：檢查某張 PI 已轉出的表1，有沒有任何一張的下游已經對外發出。
 * 回傳擋下的原因清單，空陣列代表整批都還沒讓外部廠商動起來。
 */
function piBlockingReasons(source: ProformaInvoice): string[] {
  return source.packingNoticeIds.flatMap((noticeId) => {
    const notice = packingNotices.find((n) => n.id === noticeId)
    if (!notice) return []
    const rule = piOverwriteRule(notice, purchaseOrders, dyeOrders, secondaryProcessingOrders)
    return rule.rule === 3 ? rule.blockers : []
  })
}

/** 待人工處理期間，連同來源 PI 的表1 一起凍結／解除（決策27、39） */
function setManualHoldOnNotices(source: ProformaInvoice, holdPiId: string | undefined): void {
  source.packingNoticeIds.forEach((noticeId) => {
    const idx = packingNotices.findIndex((n) => n.id === noticeId)
    if (idx !== -1) packingNotices[idx] = { ...packingNotices[idx], manualHoldPiId: holdPiId }
  })
}

/** 待人工處理中的 PI 一律不得推進流程（送批准／批准／簽回／套用） */
function assertNotOnManualHold(pi: ProformaInvoice): void {
  if (isPiOnManualHold(pi)) {
    throw new Error(
      `本張 PI 因下游已對外發出而待人工處理，裁決前不得推進：${pi.manualHandling?.blockedBy.join('；') ?? ''}`,
    )
  }
}

function piIndex(id: string): number {
  const idx = proformaInvoices.findIndex((pi) => pi.id === id)
  if (idx === -1) throw new Error(`PI 單 ${id} 不存在`)
  return idx
}

/** 草稿階段才可修改；轉換後一經送出即不可改，需作廢重開（決策6） */
export function updateProformaInvoice(id: string, input: ProformaInvoiceInput): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '編輯草稿')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  if (current.status !== '草稿') throw new Error('僅草稿狀態可修改')
  const { customerId, customerName } = resolvePiCustomer(input.customerName)
  const contactIndex = input.newContact?.name?.trim()
    ? upsertCustomerContact(customerId, input.newContact)
    : input.contactIndex
  const updated: ProformaInvoice = {
    ...current,
    customerId,
    customerName,
    contactIndex,
    shippingAddress: piContactAddress(customerId, contactIndex),
    currency: input.currency,
    tradeTerm: input.tradeTerm,
    tradeTermNote: input.tradeTermNote?.trim() || undefined,
    portOfLoading: input.portOfLoading,
    destination: input.destination?.trim() || undefined,
    leadTimeDays: input.leadTimeDays,
    leadTimeNote: input.leadTimeNote?.trim() || undefined,
    paymentTerm: input.paymentTerm,
    paymentTermNote: input.paymentTermNote?.trim() || undefined,
    itemUnit: input.itemUnit ?? current.itemUnit,
    bankAccountId: resolvePiBankAccountId(input.currency, input.bankAccountId),
    items: buildPiItems(id, input.items),
    markings: input.markings,
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

/**
 * 送出批准：草稿 → 待批准。
 *
 * **此時凍結收款帳戶**（決策138）：送簽是這張單離開草稿的那一刻。
 * 凍結得更晚（例如批准時）的話，待批准期間主檔一改，
 * 管理層看到的就不是業務送出的那一份。
 */
export function submitProformaInvoice(id: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '送簽')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  if (current.status !== '草稿') throw new Error('僅草稿可送出批准')
  const account = resolvePiBankAccount(companyProfile, current)
  const updated: ProformaInvoice = {
    ...current,
    status: '待批准',
    // 複本留整份：日後主檔改了行名或 SWIFT，這張單仍要印出客戶當初被告知的內容
    bankAccountSnapshot: account ? { ...account } : undefined,
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

/**
 * 批准：待批准／已逾期（重新報價）→ 待簽回，並重新起算 14 天報價效期。
 *
 * 核決者原為帳號主檔的「管理層」角色（決策47，不另設董事長角色），
 * **2026/10/05 起業務亦可批准，且可批准自己送簽的 PI**（主文件決策131）——
 * PI 是對外報價、尚未成為訂單，真正的把關點在客戶回簽後轉表1 的那一次管理層簽核。
 */
export function approveProformaInvoice(id: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '批准')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  const effective = effectivePiStatus(current)
  // 已逾期者即為「重新報價」的入口；3 個月自動作廢後 effectivePiStatus 會回傳已作廢，於此一併擋下
  if (effective !== '待批准' && effective !== '已逾期') throw new Error('僅待批准或重新報價（已逾期）的 PI 可批准')
  const now = dayjs()
  const updated: ProformaInvoice = {
    ...current,
    status: '待簽回',
    approvedAt: now.toISOString(),
    // 第一次批准沿用「建單日 +14 天」的原效期；**僅逾期後重新報價**才自批准當下重新起算 14 天
    // （決策1／8：效期以建單日計，重新報價視為新的一次報價）。3 個月自動作廢的時鐘不受影響（決策2）
    quoteValidUntil: effective === '已逾期' ? piQuoteValidUntil(now).toISOString() : current.quoteValidUntil,
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

/**
 * PI 退回（2026/09/23，權限規格決策50）：管理層不批准時打回草稿，交還業務修改。
 *
 * 比照表1 與表9：原因必填、歷次不覆蓋、不設次數上限。
 * 效期不重新起算——退回不是重新報價，14 天仍從建單日算（決策1）；
 * 真要延長效期得走「已逾期後重新報價並批准」那條路，才留得下重新報價的事實。
 */
export function rejectProformaInvoice(id: string, reason: string): Promise<ProformaInvoice> {
  const account = requireCurrentAccount()
  assertCanAct(account, 'PI', '退回')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  if (!reason.trim()) throw new Error('退回原因必填——沒有原因，業務無從修正')
  // 僅「待批准」可退回。「已逾期」看似也該退，但它是**批准之後**等客戶簽回才過期的，
  // 單子早已對外發出，打回草稿等於當作沒報過價——那邊的對應動作是既有的「作廢」
  if (effectivePiStatus(current) !== '待批准') throw new Error('僅待批准的 PI 可退回草稿')
  const updated: ProformaInvoice = {
    ...current,
    status: '草稿',
    // 回到草稿即解除收款帳戶的凍結（決策138）：退回的原因之一就可能是帳戶挑錯了
    bankAccountSnapshot: undefined,
    rejections: [
      ...(current.rejections ?? []),
      { at: dayjs().toISOString(), byAccountId: account.id, reason: reason.trim() },
    ],
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

/** 客戶回簽：待簽回 → 已簽回。附件非必填，不作為卡控（決策48） */
export function markPiSignedBack(id: string, fileName?: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '編輯草稿')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  if (effectivePiStatus(current) !== '待簽回') throw new Error('逾期後不可直接簽回，請先重新報價並批准')
  const updated: ProformaInvoice = {
    ...current,
    status: '已簽回',
    signedBackAt: dayjs().toISOString(),
    signedBackFileName: fileName?.trim() || current.signedBackFileName,
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

/** 表1 由 PI 轉換建立時，PI 沒有的內部生產指示先給預設值，待表1 自行補齊 */
function packingDefaultsFromPi(): Pick<
  PackingNotice,
  'sampleQty' | 'shipMethod' | 'labelTypes' | 'packagingType' | 'tolerance' | 'embossing' | 'edgeCut' | 'allowSplicing'
> {
  return {
    sampleQty: 0,
    shipMethod: ['海運'],
    labelTypes: ['皇加標籤', '客人指定標籤', '工廠原標籤'],
    packagingType: '一般PP袋',
    tolerance: { mode: '±5%' },
    embossing: ['否'],
    edgeCut: false,
    allowSplicing: false,
  }
}

function piItemToPackingItem(item: ProformaInvoiceItem, noticeId: string, index: number): PackingNoticeItem {
  return {
    id: `${noticeId}-L${index + 1}`,
    customerProductName: item.customerProductName,
    roricaProductName: item.roricaProductName,
    // 產品編號與分支隨轉換帶入，下游一律以此解析分支（決策44）
    productId: item.productId,
    color: item.color,
    yard: item.yard,
    meter: item.meter,
    packingMethod: item.packingMethod,
    fixedLengthMeter: item.fixedLengthMeter,
    colorRatios: item.colorRatios,
    note: item.note,
    // 單價隨轉換帶入（決策142）：兩邊都以每碼存放，直接沿用、不換算
    unitPrice: item.unitPrice,
    sourcePiItemId: item.id,
  }
}

/**
 * PI 轉表1（Phase 2 第三章）：
 * - 依 PO 分組，一張表1 只承載一個 PO 號（決策43）
 * - 每張表1 都帶入 PI 的全部嘜頭（決策52）與收貨地址（決策40）
 * - 出貨日期先以「今天＋交期天數」帶入、可修改；真正的應出貨日以第一張表1 的生效日起算（決策36、49）
 * - PI 階段沒建主檔的新客戶，於此時才由表1 的既有機制建檔給號（決策51）
 */
export function convertPiToPackingNotices(id: string): Promise<{ pi: ProformaInvoice; notices: PackingNotice[] }> {
  assertCanAct(getCurrentAccount(), 'PI', '結案')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  if (!canConvertPi(current)) throw new Error('僅「已簽回」的 PI 可轉換為包裝通知單')

  const today = dayjs()
  const customer = resolveCustomerByName(current.customerName)
  // surcharge 不轉入表1（決策157）：它是費用不是布，轉進去會被拿去預留庫存、自動開訂購單。
  // 只有 surcharge 的 PO 也就不會產生表1
  const goods = piQuantityItems(current.items)
  if (goods.length === 0) throw new Error('本張 PI 只有 surcharge，沒有可轉入包裝通知單的商品明細')
  const poNos = distinctPoNos(goods)
  const notices: PackingNotice[] = []

  poNos.forEach((poNo, i) => {
    const noticeId = `ORD-${today.format('YYYYMMDD')}-${pad(
      packingNotices.filter((n) => n.id.startsWith(`ORD-${today.format('YYYYMMDD')}`)).length + 1,
    )}`
    const notice: PackingNotice = {
      id: noticeId,
      customerId: customer.id,
      customerOrderNo: poNo,
      status: '草稿',
      createdAt: today.toISOString(),
      // 暫定值：交期的 Day 0 是「第一張表1 的生效日」（決策36），此刻表1 還是草稿、尚未起算，
      // 故先以今天推算；待第一張表1 轉生效時由 applyPiDueDateOnEffective 統一改寫為正式的應出貨日
      expectedDeliveryAt: today.add(current.leadTimeDays, 'day').format('YYYY-MM-DD'),
      items: goods.filter((item) => item.poNo.trim() === poNo).map((item, j) => piItemToPackingItem(item, noticeId, j)),
      itemUnit: current.itemUnit,
      markings: current.markings,
      sourcePiId: current.id,
      // 明細單價沿用 PI 的幣別（決策142）
      currency: current.currency,
      shippingAddress: current.shippingAddress,
      // PI 轉來的表1 一樣從「未送簽」起步（決策118）：PI 批准的是報價，不是生產指示。
      // 漏了這一欄，這張單會卡在「草稿但顯示已簽核」而永遠生效不了
      approvalState: '未送簽',
      ...packingDefaultsFromPi(),
    }
    packingNotices.unshift(notice)
    autoReserveStockForNotice(notice)
    notices.push(notice)
    void i
  })

  const updated: ProformaInvoice = {
    ...current,
    status: '已轉換',
    convertedAt: today.toISOString(),
    customerId: customer.id,
    packingNoticeIds: notices.map((n) => n.id),
  }
  proformaInvoices[idx] = updated
  return delay({ pi: updated, notices })
}

/** 複製為新 PI（決策24）：內容照抄但視為全新商機，前版單號留空、轉換時另建表1 */
export function copyProformaInvoiceAsNew(id: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '建立')
  const source = proformaInvoices[piIndex(id)]
  return createProformaInvoice({
    customerName: source.customerName,
    contactIndex: source.contactIndex,
    currency: source.currency,
    tradeTerm: source.tradeTerm,
    tradeTermNote: source.tradeTermNote,
    portOfLoading: source.portOfLoading,
    destination: source.destination,
    leadTimeDays: source.leadTimeDays,
    leadTimeNote: source.leadTimeNote,
    paymentTerm: source.paymentTerm,
    paymentTermNote: source.paymentTermNote,
    itemUnit: source.itemUnit,
    items: source.items.map(({ id: _id, meter: _meter, ...rest }) => rest),
    markings: source.markings,
  })
}

/** 作廢並重開（決策24）：取代前一張，原 PI 標記已作廢；新單轉換時不建新表1，改為覆蓋原表1 */
export function voidAndReopenProformaInvoice(id: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '建立')
  const source = proformaInvoices[piIndex(id)]
  return createProformaInvoice({
    customerName: source.customerName,
    contactIndex: source.contactIndex,
    currency: source.currency,
    tradeTerm: source.tradeTerm,
    tradeTermNote: source.tradeTermNote,
    portOfLoading: source.portOfLoading,
    destination: source.destination,
    leadTimeDays: source.leadTimeDays,
    leadTimeNote: source.leadTimeNote,
    paymentTerm: source.paymentTerm,
    paymentTermNote: source.paymentTermNote,
    itemUnit: source.itemUnit,
    items: source.items.map(({ id: _id, meter: _meter, ...rest }) => rest),
    markings: source.markings,
    previousPiId: source.id,
  })
}

export interface PiOverwriteResult {
  pi: ProformaInvoice
  /** 已更新的表1（規則1／2） */
  updated: string[]
  /** 因凍結而略過的表1（規則0） */
  frozen: string[]
  /** 擋下的原因（規則3）；非空時 PI 轉為待人工處理 */
  blocked: string[]
}

/**
 * 取代版 PI 套用至既有表1（Phase 2 第四章）。
 * 事後擋：新 PI 可以正常建立填完，直到這一步才偵測下游狀態——
 * 規則0 凍結略過、規則1／2 直接更新表1 明細、規則3 擋下並轉「待人工處理」同時凍結原 PI 與表1。
 */
export function applyReplacementPi(id: string): Promise<PiOverwriteResult> {
  // 與「轉換為包裝通知單」同一件事（把 PI 落到表1），同一個權限
  assertCanAct(getCurrentAccount(), 'PI', '結案')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  assertNotOnManualHold(current)
  const previousId = current.previousPiId
  if (!previousId) throw new Error('本張 PI 非取代版（無前版 PI 單號），請改用「轉換為包裝通知單」')
  const previous = proformaInvoices.find((pi) => pi.id === previousId)
  if (!previous) throw new Error(`前版 PI ${previousId} 不存在`)
  if (previous.packingNoticeIds.length === 0) throw new Error('前版 PI 尚未轉換為包裝通知單，無需覆蓋')

  const result: PiOverwriteResult = { pi: current, updated: [], frozen: [], blocked: [] }

  // 第一階段：全部判定，先不寫入任何一張表1。
  // 若邊判邊寫，遇到最後一張才擋下時，前面幾張早已被改掉——規則3 講的「維持現狀」就不成立了。
  const pending: { nIdx: number; notice: PackingNotice }[] = []
  previous.packingNoticeIds.forEach((noticeId) => {
    const nIdx = packingNotices.findIndex((n) => n.id === noticeId)
    if (nIdx === -1) return
    const notice = packingNotices[nIdx]
    const rule = piOverwriteRule(notice, purchaseOrders, dyeOrders, secondaryProcessingOrders)
    if (rule.rule === 0) {
      result.frozen.push(rule.reason)
      return
    }
    if (rule.rule === 3) {
      result.blocked.push(...rule.blockers)
      return
    }
    pending.push({ nIdx, notice })
  })

  if (result.blocked.length > 0) {
    // 規則3 通常在建立取代版當下就擋下了；走到這裡代表是**批准／簽回期間**下游才對外發出。
    // 處理方式一致：一張表1 都不寫入，PI 退回草稿並掛上待人工處理，連同其表1 一併凍結（決策27、39）
    const now = dayjs().toISOString()
    proformaInvoices[idx] = {
      ...current,
      status: '草稿',
      manualHandling: { detectedAt: now, blockedBy: result.blocked },
    }
    setManualHoldOnNotices(previous, current.id)
    result.pi = proformaInvoices[idx]
    result.updated = []
    return delay(result)
  }

  // 第二階段：確定沒有任何一張被擋下，才實際覆蓋
  const previousNotices = packingNotices.filter((n) => previous.packingNoticeIds.includes(n.id))
  pending.forEach(({ nIdx, notice }) => {
    // surcharge 不轉入表1（決策157），覆蓋時同樣略過
    const po = notice.customerOrderNo.trim()
    const fallback = pending.find((p) => p.notice.customerOrderNo.trim() === po)!.notice
    const items = piItemsForNotice(piQuantityItems(current.items), notice, previousNotices, fallback.id)
    if (items.length === 0) return
    const updatedNotice: PackingNotice = {
      ...notice,
      items: items.map((item, j) => piItemToPackingItem(item, notice.id, j)),
      itemUnit: current.itemUnit,
      markings: current.markings,
      shippingAddress: current.shippingAddress,
      sourcePiId: current.id,
      // 取代版可能換了幣別；單價整批換新，幣別必須跟著換，否則數字對到錯的幣別
      currency: current.currency,
    }
    packingNotices[nIdx] = updatedNotice
    // 明細換了，預留必須重算（決策50）；效期沿用原到期日，不因改版展延
    recalcReservationsForNotice(updatedNotice)
    result.updated.push(notice.id)
  })

  proformaInvoices[idx] = {
    ...current,
    status: '已轉換',
    convertedAt: dayjs().toISOString(),
    packingNoticeIds: result.updated,
  }
  result.pi = proformaInvoices[idx]
  return delay(result)
}

/**
 * 規則3 的人工裁決（決策28）：
 * 繼續＝依舊 PI 出貨、新建立的取代版作廢刪除；作廢＝整筆終止（原 PI 與取代版皆作廢）。
 * 不設「照客戶要求改」或「另開補單」的第三個出口。
 */
export function resolvePiManualHandling(id: string, resolution: '繼續' | '作廢'): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '批准')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  if (!isPiOnManualHold(current)) throw new Error('本張 PI 不在待人工處理')
  const now = dayjs().toISOString()

  const updated: ProformaInvoice = {
    ...current,
    status: '已作廢',
    voidedAt: now,
    voidReason: resolution === '繼續' ? '管理層裁決：依舊 PI 出貨，本張取代版作廢' : '管理層裁決：整筆終止',
    manualHandling: current.manualHandling
      ? { ...current.manualHandling, resolvedAt: now, resolution }
      : undefined,
  }
  proformaInvoices[idx] = updated

  // 裁決完成，解除表1 的人工凍結（決策39 的第二種凍結來源到此結束）
  packingNotices.forEach((notice, nIdx) => {
    if (notice.manualHoldPiId === current.id) {
      packingNotices[nIdx] = { ...notice, manualHoldPiId: undefined }
    }
  })

  const pIdx = current.previousPiId ? proformaInvoices.findIndex((pi) => pi.id === current.previousPiId) : -1
  if (pIdx !== -1) {
    proformaInvoices[pIdx] =
      resolution === '繼續'
        ? {
            // 繼續：依舊 PI 出貨，維持已轉換（擋下期間本來就沒作廢它，此處僅確保狀態正確）
            ...proformaInvoices[pIdx],
            status: '已轉換',
            voidedAt: undefined,
            voidReason: undefined,
            replacedByPiId: undefined,
          }
        : {
            // 作廢：整筆終止——舊 PI 一併作廢，其表1 停在原狀不再推進（表1 無作廢態，決策38）
            ...proformaInvoices[pIdx],
            status: '已作廢',
            voidedAt: now,
            voidReason: `管理層裁決整筆終止（爭議來源：${current.id}）`,
          }
  }
  return delay(updated)
}

/** 人工作廢（如客戶取消議價）：已轉換者不可作廢，需走取代版流程 */
export function voidProformaInvoice(id: string, reason: string): Promise<ProformaInvoice> {
  assertCanAct(getCurrentAccount(), 'PI', '編輯草稿')
  const idx = piIndex(id)
  const current = proformaInvoices[idx]
  if (current.status === '已轉換') throw new Error('已轉換的 PI 不可直接作廢，請以「作廢並重開」建立取代版')
  const updated: ProformaInvoice = {
    ...current,
    status: '已作廢',
    voidedAt: dayjs().toISOString(),
    voidReason: reason.trim() || '人工作廢',
  }
  proformaInvoices[idx] = updated
  return delay(updated)
}

// ---------- 公司資訊（系統設定，決策136～140） ----------

/** 公司基本資料的可編輯欄位；收款帳戶與異動紀錄另有專用函式，不經由此處 */
export type CompanyProfileInput = Omit<CompanyProfile, 'bankAccounts' | 'changes' | 'updatedAt' | 'updatedBy'>

/** 新增時不帶 id；狀態一律由專用函式切換，不從表單傳入 */
export type CompanyBankAccountInput = Omit<CompanyBankAccount, 'id' | 'status'> & { id?: string }

/**
 * 公司資訊的異動留痕（決策140）。
 *
 * 收款帳戶是整個系統最值得被人改掉的欄位——對外詐騙的標準手法就是改匯款帳號。
 * 通知不在這裡發送：公司資訊已納入 document-events 的比對清單，
 * 由 mutation 的共同出口統一比出「公司資訊 內容已更新」並通知所有人。
 */
function recordCompanyChange(summary: string): void {
  const account = requireCurrentAccount()
  companyProfile.changes = [
    ...companyProfile.changes,
    { at: new Date().toISOString(), actorId: account.id, actorName: account.name, summary },
  ]
  companyProfile.updatedAt = new Date().toISOString()
  companyProfile.updatedBy = account.name
}

function assertCanMaintainCompany(): void {
  assertCanMaintainMaster(requireCurrentAccount(), '公司')
}

/**
 * 匯率（決策172）：1 單位外幣 = ? NTD，全系統一組現行匯率。改動留痕並通知所有人（同公司資訊異動）。
 * 只是換算參考：不改任何單據上的原幣金額。
 */
export function updateCompanyFxRates(
  rates: Partial<Record<Exclude<PiCurrency, 'NTD'>, number>>,
): Promise<CompanyProfile> {
  assertCanMaintainCompany()
  const before = { ...(companyProfile.fxRates ?? {}) }
  const next: Partial<Record<Exclude<PiCurrency, 'NTD'>, number>> = { ...before }
  for (const [currency, value] of Object.entries(rates) as [Exclude<PiCurrency, 'NTD'>, number][]) {
    if (!(value > 0)) throw new Error(`${currency} 匯率需大於 0`)
    next[currency] = value
  }
  const changed = (Object.keys(next) as Exclude<PiCurrency, 'NTD'>[]).filter((c) => before[c] !== next[c])
  if (changed.length === 0) return delay(companyProfile)
  companyProfile.fxRates = next
  recordCompanyChange(`修改匯率：${changed.map((c) => `${c} ${before[c] ?? '-'} → ${next[c]}`).join('、')}`)
  companyProfile.fxUpdatedAt = companyProfile.updatedAt
  companyProfile.fxUpdatedBy = companyProfile.updatedBy
  return delay(companyProfile)
}

/** 公司基本資料（名稱、統編、公司與工廠的地址／電話／傳真）。收款帳戶不在此函式範圍內 */
export function updateCompanyProfile(input: CompanyProfileInput): Promise<CompanyProfile> {
  assertCanMaintainCompany()
  const name = input.name.trim()
  const taxId = input.taxId.trim()
  if (!name) throw new Error('公司名稱必填')
  // 統編印在表2 等對廠商單據上（買方＝皇加），空白會讓廠商無法開立發票
  if (!taxId) throw new Error('統一編號必填——對廠商單據上的買方統編由此帶出')

  const before = { ...companyProfile }
  companyProfile.name = name
  companyProfile.nameEn = input.nameEn.trim()
  companyProfile.taxId = taxId
  companyProfile.address = input.address.trim()
  companyProfile.addressEn = input.addressEn?.trim() || undefined
  companyProfile.phone = input.phone.trim()
  companyProfile.fax = input.fax?.trim() || undefined
  companyProfile.factoryAddress = input.factoryAddress?.trim() || undefined
  companyProfile.factoryPhone = input.factoryPhone?.trim() || undefined
  companyProfile.factoryFax = input.factoryFax?.trim() || undefined

  const changed = (
    ['name', 'nameEn', 'taxId', 'address', 'addressEn', 'phone', 'fax', 'factoryAddress', 'factoryPhone', 'factoryFax'] as const
  ).filter(
    (key) => (before[key] ?? '') !== (companyProfile[key] ?? ''),
  )
  // 沒有任何欄位實際改變時不留紀錄，否則按一下儲存就多一行雜訊
  if (changed.length > 0) recordCompanyChange(`修改公司基本資料：${changed.join('、')}`)
  return delay(companyProfile)
}

/**
 * 預設標記的唯一性由資料層維護（決策137）：
 * 把 B 標為 USD 預設時自動解除 A 的標記，而不是報錯要使用者先去取消。
 */
function enforceDefaultUniqueness(saved: CompanyBankAccount): void {
  companyProfile.bankAccounts = companyProfile.bankAccounts.map((a) => {
    if (a.id === saved.id) return a
    let next = a
    if (saved.isDefault && a.isDefault) next = { ...next, isDefault: false }
    if (saved.isDefaultForCurrency && a.isDefaultForCurrency) {
      // 只跟「同一個幣別」互斥：不同幣別各有自己的預設
      const overlap = (saved.currencies ?? []).some((c) => (a.currencies ?? []).includes(c))
      if (overlap) next = { ...next, isDefaultForCurrency: false }
    }
    return next
  })
}

/** 新增或修改收款帳戶。沒有刪除——停用的帳戶舊單仍要印得出來（決策137） */
export function saveCompanyBankAccount(input: CompanyBankAccountInput): Promise<CompanyBankAccount> {
  assertCanMaintainCompany()
  const required: [keyof CompanyBankAccountInput, string][] = [
    ['bankName', '銀行名稱'],
    ['accountName', '戶名'],
    ['accountNo', '帳號'],
  ]
  for (const [key, label] of required) {
    if (!String(input[key] ?? '').trim()) throw new Error(`${label}必填`)
  }

  const existingIdx = input.id ? companyProfile.bankAccounts.findIndex((a) => a.id === input.id) : -1
  if (input.id && existingIdx === -1) throw new Error(`收款帳戶 ${input.id} 不存在`)

  const base: CompanyBankAccount = {
    id: input.id ?? `BANK-${pad(companyProfile.bankAccounts.length + 1)}`,
    bankName: input.bankName.trim(),
    bankNameEn: input.bankNameEn?.trim() || undefined,
    bankCode: input.bankCode.trim(),
    swift: input.swift.trim(),
    accountName: input.accountName.trim(),
    accountNo: input.accountNo.trim(),
    bankAddress: input.bankAddress?.trim() || undefined,
    currencies: input.currencies && input.currencies.length > 0 ? input.currencies : undefined,
    isDefaultForCurrency: input.isDefaultForCurrency || undefined,
    isDefault: input.isDefault || undefined,
    // 既有帳戶沿用現狀，新帳戶一律啟用
    status: existingIdx >= 0 ? companyProfile.bankAccounts[existingIdx].status : '啟用',
    note: input.note?.trim() || undefined,
  }
  // 幣別沒有選的帳戶標「該幣別預設」沒有意義，會變成一個永遠用不到的標記
  if (base.isDefaultForCurrency && !base.currencies) {
    throw new Error('要標記為幣別預設，請先指定適用幣別；全幣別通用的帳戶請改用「全域預設」')
  }

  if (existingIdx >= 0) {
    companyProfile.bankAccounts = companyProfile.bankAccounts.map((a, i) => (i === existingIdx ? base : a))
  } else {
    companyProfile.bankAccounts = [...companyProfile.bankAccounts, base]
  }
  enforceDefaultUniqueness(base)
  recordCompanyChange(
    `${existingIdx >= 0 ? '修改' : '新增'}收款帳戶 ${base.bankName} ${base.accountNo}`,
  )
  return delay(base)
}

/**
 * 啟用／停用收款帳戶（決策137）。
 *
 * 刻意**不提供刪除**：帳戶一旦被 PI 引用過，刪掉就讓那張單印不出客戶當初被告知的帳戶。
 * 停用者不出現在新單的選項裡，舊單仍印得出來，已足夠。
 */
export function setCompanyBankAccountStatus(
  id: string,
  status: CompanyBankAccount['status'],
): Promise<CompanyBankAccount> {
  assertCanMaintainCompany()
  const idx = companyProfile.bankAccounts.findIndex((a) => a.id === id)
  if (idx === -1) throw new Error(`收款帳戶 ${id} 不存在`)
  const current = companyProfile.bankAccounts[idx]
  if (current.status === status) return delay(current)
  // 最後一個啟用帳戶不得停用：否則新開的 PI 無帳戶可選，而錯誤要到列印時才會被發現
  if (status === '停用' && activeBankAccounts(companyProfile).length <= 1) {
    throw new Error('至少要保留一個啟用的收款帳戶——全部停用後新開的 PI 會無帳戶可印')
  }
  const updated: CompanyBankAccount = { ...current, status }
  companyProfile.bankAccounts = companyProfile.bankAccounts.map((a, i) => (i === idx ? updated : a))
  recordCompanyChange(`${status === '停用' ? '停用' : '啟用'}收款帳戶 ${updated.bankName} ${updated.accountNo}`)
  return delay(updated)
}

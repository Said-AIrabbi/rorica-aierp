import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, AlertTriangle, Lock, Plus, Save, Send, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/shared/PageHeader'
import { WithdrawDraftButton, WithdrawalNotes } from '@/components/shared/WithdrawDraft'
import { ApprovalReviewButtons, ApprovalStatusNotes } from '@/components/shared/DraftApproval'
import { DetailField, DetailGrid } from '@/components/shared/DetailField'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { PrintActions } from '@/components/print/PrintActions'
import { PurchaseOrderPrint } from './PurchaseOrderPrint'
import { PRINT_LANGS, PRINT_LANG_LABELS } from '@/lib/print-lang'
import { AddNoticeItemsToPurchaseDialog } from './AddNoticeItemsToPurchaseDialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/mocks/api'
import { getVendor, primaryContactName, productBranchSuffix, vendorDisplayName } from '@/mocks/data'
import {
  addPurchaseOrderItemsFromNotices,
  removeNoticeFromPurchaseOrder,
  removePurchaseOrderItem,
  savePurchaseOrderDraft,
  approvePurchaseOrder,
  completePurchaseOrderDraft,
  rejectPurchaseOrder,
  signPurchaseOrder,
  submitPurchaseOrderLargeSample,
  triggerPurchaseOrderFulfillment,
  withdrawPurchaseOrder,
} from '@/mocks/mutations'
import { formatDate } from '@/lib/dates'
import { lookupColorSample } from '@/lib/colors'
import { ColorLookupBadge } from '@/components/shared/ColorLookupBadge'
import { BasisQty } from '@/components/shared/BasisQty'
import { formatNumber, meterToYard } from '@/lib/units'
import { colorRatioText,
  draftApprovalState,
  effectivePurchaseOrderStatus,
  freezeDate,
  inDyeQtyFromShrinkage,
  isPurchaseOrderEditable,
  isPurchaseOrderOverdue,
  isPurchaseOrderReadyToTriggerFulfillment,
  PURCHASE_ORDER_OVERDUE_DAYS,
  purchaseItemDyePlan,
  purchaseItemNoticeId,
  purchaseOrderDyeOrders,
  purchaseOrderNoticeIds,
  purchaseOrderReceipts,
  recommendedShrinkage,
} from '@/lib/workflow'
import type { PurchaseOrder } from '@/types'
import { useCurrentAccount } from '@/lib/current-account-context'
import { ReadOnlyNotice } from '@/components/shared/ReadOnlyNotice'

export function PurchaseOrderDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const permissions = useCurrentAccount()
  const { data = [] } = useQuery({ queryKey: ['purchaseOrders'], queryFn: api.purchaseOrders })
  const { data: goodsReceipts = [] } = useQuery({ queryKey: ['goodsReceipts'], queryFn: api.goodsReceipts })
  const { data: dyeOrders = [] } = useQuery({ queryKey: ['dyeOrders'], queryFn: api.dyeOrders })
  const { data: vendors = [] } = useQuery({ queryKey: ['vendors'], queryFn: api.vendors })
  const { data: products = [] } = useQuery({ queryKey: ['products'], queryFn: api.products })
  // 歷史色號的查詢鍵含客戶，故需回頭取來源表1 的客戶（訂購單本身只記主號）
  const { data: packingNotices = [] } = useQuery({ queryKey: ['packingNotices'], queryFn: api.packingNotices })
  const order = data.find((o) => o.id === id)
  const sourceNotice = packingNotices.find((n) => n.id === data.find((o) => o.id === id)?.parentId)
  // 數量以來源表1 的建單基準為主值呈現，另一單位標為換算值；舊資料未記錄者視為 Yard
  const itemUnit = sourceNotice?.itemUnit ?? 'Yard'
  const [rejectReason, setRejectReason] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [draftType, setDraftType] = useState<PurchaseOrder['type']>('胚布')
  const [draftHasDyeVendor, setDraftHasDyeVendor] = useState(false)
  const [draftVendorId, setDraftVendorId] = useState('')
  /** 染整廠：與賣方各自獨立（可能跟A買胚布、送B染），僅「是否填入染整廠商」開關打開時需要 */
  const [draftDyeVendorId, setDraftDyeVendorId] = useState('')
  const [draftDueDate, setDraftDueDate] = useState('')
  const [draftNote, setDraftNote] = useState('')
  /** 明細單價：訂購單專屬的可編輯欄位，草稿階段隨單頭一起儲存 */
  const [draftUnitPrices, setDraftUnitPrices] = useState<Record<string, string>>({})
  /** 明細廠商品名（決策158）：與單價同一時機編輯、同一顆儲存鍵 */
  const [draftVendorNames, setDraftVendorNames] = useState<Record<string, string>>({})
  /** 明細顏色（2026-11-30）：草稿可手填，隨同一顆儲存鍵寫入；簽核送出時記進產品主檔歷史色號 */
  const [draftColors, setDraftColors] = useState<Record<string, string>>({})
  /**
   * 明細預期縮率（%）與指染數量（碼）（2026/12/14）：胚布＋委外染整時才有。訂購單先算好，表4 照帶不重算。
   * 沒存過、使用者也沒動過的列跟著推薦值走（換染整廠就重新推薦）；動過或存過的列不蓋掉。
   */
  const [draftShrink, setDraftShrink] = useState<Record<string, string>>({})
  const [draftInDye, setDraftInDye] = useState<Record<string, string>>({})
  const dyePlanTouched = useRef<Set<string>>(new Set())
  /** 上面幾份明細草稿屬於哪一張單：換單據時整份重帶，同一張單只增減列 */
  const draftOrderId = useRef<string | null>(null)

  /** 縮率推薦值（決策160）：同一產品＋同一染整廠的實績平均；查不到回傳 undefined（由呼叫端退回 5%） */
  const productOfItem = (item: PurchaseOrder['items'][number]) =>
    products.find((p) => p.id === item.productId) ?? products.find((p) => p.productName === item.roricaProductName)
  const recommendedPctOf = (item: PurchaseOrder['items'][number], dyeVendorId: string | undefined) =>
    recommendedShrinkage(productOfItem(item), dyeVendorId || undefined)?.pct

  // 草稿欄位一律由單據現值帶入：草稿可以分多次補齊，重新進頁面要看到上次存的內容
  useEffect(() => {
    if (order && order.status === '草稿') {
      setDraftType(order.type)
      setDraftHasDyeVendor(Boolean(order.hasDyeVendor))
      setDraftVendorId(order.vendorId ?? '')
      setDraftDyeVendorId(order.dyeVendorId ?? '')
      setDraftDueDate(order.dueDate.slice(0, 10))
      setDraftNote(order.note ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id])

  // 明細的單價與廠商品名：換單據時由現值帶入；同一張單明細列數改變（合併加入、移除表1、刪除單項）時
  // 只補上新列、去掉已刪的列，其他列輸入中尚未儲存的內容保留——刪一列不該把別列剛填的單價洗掉
  useEffect(() => {
    if (!order || order.status !== '草稿') return
    const keep = <T,>(prev: Record<string, T>, saved: (i: PurchaseOrder['items'][number]) => T, sameOrder: boolean) =>
      Object.fromEntries(order.items.map((i) => [i.id, sameOrder && i.id in prev ? prev[i.id] : saved(i)]))
    const sameOrder = draftOrderId.current === order.id
    draftOrderId.current = order.id
    setDraftUnitPrices((prev) => keep(prev, (i) => (i.unitPrice != null ? String(i.unitPrice) : ''), sameOrder))
    setDraftVendorNames((prev) => keep(prev, (i) => i.vendorProductName ?? '', sameOrder))
    setDraftColors((prev) => keep(prev, (i) => i.color ?? '', sameOrder))
    if (!sameOrder) dyePlanTouched.current = new Set()
    const plan = (i: PurchaseOrder['items'][number]) => purchaseItemDyePlan(i, recommendedPctOf(i, order.dyeVendorId))
    setDraftShrink((prev) => keep(prev, (i) => String(plan(i).expectedShrinkagePct), sameOrder))
    setDraftInDye((prev) => keep(prev, (i) => String(plan(i).inDyeQty), sameOrder))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.items.length])

  // 換染整廠或產品實績載入後：沒存過也沒動過的列改用新的推薦縮率，指染數量跟著重算
  useEffect(() => {
    if (!order || order.status !== '草稿') return
    const auto = order.items.filter((i) => i.expectedShrinkagePct == null && !dyePlanTouched.current.has(i.id))
    if (auto.length === 0) return
    const plans = auto.map((i) => [i.id, purchaseItemDyePlan({ yard: i.yard }, recommendedPctOf(i, draftDyeVendorId))] as const)
    setDraftShrink((prev) => ({ ...prev, ...Object.fromEntries(plans.map(([k, v]) => [k, String(v.expectedShrinkagePct)])) }))
    setDraftInDye((prev) => ({ ...prev, ...Object.fromEntries(plans.map(([k, v]) => [k, String(v.inDyeQty)])) }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.items.length, draftDyeVendorId, products])

  /** 改縮率即依數量（成品，碼）重算指染數量；直接改指染數量不回推縮率（與表4 相同）。輸入未完成時先不重算 */
  const editShrink = (item: PurchaseOrder['items'][number], value: string) => {
    dyePlanTouched.current.add(item.id)
    setDraftShrink((prev) => ({ ...prev, [item.id]: value }))
    const pct = Number(value)
    if (value.trim() !== '' && Number.isFinite(pct) && pct >= 0 && pct < 100) {
      setDraftInDye((prev) => ({ ...prev, [item.id]: String(inDyeQtyFromShrinkage(item.yard, pct)) }))
    }
  }
  const editInDye = (itemId: string, value: string) => {
    dyePlanTouched.current.add(itemId)
    setDraftInDye((prev) => ({ ...prev, [itemId]: value }))
  }

  /** 合併訂購（決策163）：被移空的草稿會刪除，提示使用者是哪幾張 */
  const addItemsMutation = useMutation({
    mutationFn: (itemIds: string[]) => addPurchaseOrderItemsFromNotices(id!, itemIds),
    onSuccess: async ({ removedDraftIds }) => {
      await queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] })
      setAddOpen(false)
      toast.success(
        removedDraftIds.length > 0
          ? `已加入明細；${removedDraftIds.join('、')} 的明細已全數移入本單，該草稿已刪除`
          : '已加入明細',
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const removeNoticeMutation = useMutation({
    mutationFn: (noticeId: string) => removeNoticeFromPurchaseOrder(id!, noticeId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] })
      toast.success('已移除該表1 的明細，可另開訂購單或併到別張')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  /** 刪除明細單項：被刪的列回到表1 未下訂，可再從「從其他表1 加入明細」加回 */
  const removeItemMutation = useMutation({
    mutationFn: (itemId: string) => removePurchaseOrderItem(id!, itemId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] })
      toast.success('已刪除該項明細；之後可用「從其他表1 加入明細」加回')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const draftPricePayload = () =>
    Object.fromEntries(
      Object.entries(draftUnitPrices).map(([k, v]) => [k, v.trim() === '' ? undefined : Number(v)]),
    )

  /**
   * 縮率／指染數量只送「動過或存過」的列：只是顯示推薦值的列不寫進單據，換染整廠時才能跟著重新推薦；
   * 送簽時資料層會把這些列依最後的染整廠補上推薦值寫定
   */
  const dyePlanPayload = (values: Record<string, string>) =>
    Object.fromEntries(
      (order?.items ?? [])
        .filter((i) => dyePlanTouched.current.has(i.id) || i.expectedShrinkagePct != null || i.inDyeQty != null)
        .map((i) => {
          const v = values[i.id] ?? ''
          return [i.id, v.trim() === '' ? undefined : Number(v)]
        }),
    )

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] }),
      queryClient.invalidateQueries({ queryKey: ['dyeRequests'] }),
      queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
      queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] }),
    ])
  }

  const signMutation = useMutation({
    mutationFn: () => signPurchaseOrder(id!),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已簽回`)
    },
  })

  /** 撤回草稿（決策132）：待簽回→草稿。已逾期與已簽回由資料層擋下 */
  const withdrawMutation = useMutation({
    mutationFn: (reason: string) => withdrawPurchaseOrder(id!, reason),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已撤回為草稿，生管修改後須重新送簽、重新簽核`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const submitSampleMutation = useMutation({
    mutationFn: (input: { result: '通過' | '不通過'; reason?: string }) =>
      submitPurchaseOrderLargeSample(id!, input.result, input.reason),
    onSuccess: async (_updated, input) => {
      await invalidateAll()
      setRejectReason('')
      toast.success(input.result === '通過' ? `${id} 大貨樣已確認通過` : `${id} 大貨樣登記為不通過，已自動新增下一筆送樣紀錄`)
    },
  })

  const triggerMutation = useMutation({
    mutationFn: () => triggerPurchaseOrderFulfillment(id!),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(
        updated.type === '胚布' && updated.hasDyeVendor
          ? `已依明細品名自動建立表4染整單草稿（訂購單將於染整單完成時回頭結案）`
          : `已自動建立表6入庫單草稿（訂購單將於入庫完成時回頭結案）`,
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveDraftMutation = useMutation({
    mutationFn: () =>
      savePurchaseOrderDraft(id!, {
        type: draftType,
        hasDyeVendor: draftHasDyeVendor,
        vendorId: draftVendorId,
        dyeVendorId: draftDyeVendorId || undefined,
        dueDate: draftDueDate,
        note: draftNote,
        itemUnitPrices: draftPricePayload(),
        itemVendorProductNames: draftVendorNames,
        itemColors: draftColors,
        itemShrinkagePcts: dyePlanPayload(draftShrink),
        itemInDyeQtys: dyePlanPayload(draftInDye),
      }),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 草稿已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const completeDraftMutation = useMutation({
    mutationFn: () =>
      completePurchaseOrderDraft(id!, {
        type: draftType,
        hasDyeVendor: draftHasDyeVendor,
        vendorId: draftVendorId,
        dyeVendorId: draftDyeVendorId || undefined,
        dueDate: draftDueDate,
        note: draftNote,
        itemUnitPrices: draftPricePayload(),
        itemVendorProductNames: draftVendorNames,
        itemColors: draftColors,
        itemShrinkagePcts: dyePlanPayload(draftShrink),
        itemInDyeQtys: dyePlanPayload(draftInDye),
      }),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已送簽，等待管理層簽核（草稿此時轉為唯讀）`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  /** 決策153：管理層簽核並送出（轉待簽回，送到廠商手上）或退回 */
  const approveMutation = useMutation({
    mutationFn: () => approvePurchaseOrder(id!),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已簽核並送出，進入待簽回`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const rejectMutation = useMutation({
    mutationFn: (reason: string) => rejectPurchaseOrder(id!, reason),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已退回草稿，回到生管手上可編輯`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (!order) {
    return (
      <div className="text-sm text-muted-foreground">
        找不到單號 {id} 的訂購單。
        <button className="ml-2 text-brand underline" onClick={() => navigate('/purchase-order')}>
          返回列表
        </button>
      </div>
    )
  }

  const vendor = getVendor(order.vendorId)
  const overdue = isPurchaseOrderOverdue(order)
  const editable = isPurchaseOrderEditable(order)
  // 每個操作對應寫入端要求的動作權限（mutations 的 assertCanAct），畫面與後端同一把尺
  // 表2 原本的「送出」拆成依階段命名的兩個動作（決策153）
  const canRecordSignBack = permissions.can('表2', '登記簽回')
  const canCreateDownstream = permissions.can('表2', '建立後續單據')
  const canEditDraft = permissions.can('表2', '編輯草稿')
  const canSubmit = permissions.can('表2', '送簽')
  const canApprove = permissions.can('表2', '簽核並送出')
  const canReject = permissions.can('表2', '退回')
  const approvalState = draftApprovalState(order)
  const approveBlocked = permissions.blockedReason('表2', '簽核並送出', order.submittedByAccountId)
  // 送簽後草稿唯讀：要改得先請管理層退回
  const draftOpen = order.status === '草稿' && approvalState === '未送簽'
  const canClose = permissions.can('表2', '結案')
  const canWithdraw = permissions.can('表2', '撤回草稿')
  const displayStatus = effectivePurchaseOrderStatus(order)
  const readyToTrigger = isPurchaseOrderReadyToTriggerFulfillment(order, goodsReceipts, dyeOrders)
  // 下游單據以單號對應（決策163）：同一張表1 可能分給好幾張表2，不能用主表1 去找
  const linkedDyeOrders = order.hasDyeVendor ? purchaseOrderDyeOrders(order, dyeOrders) : []
  const linkedGoodsReceipt = purchaseOrderReceipts(order, goodsReceipts)[0]
  const noticeIds = purchaseOrderNoticeIds(order)
  const merged = noticeIds.length > 1
  const canMerge = draftOpen && canEditDraft
  /** 歷史色號以客戶為鍵：合併單各列用自己表1 的客戶 */
  const customerOfItem = (item: (typeof order.items)[number]) =>
    packingNotices.find((n) => n.id === purchaseItemNoticeId(order, item))?.customerId
  /** 明細可編輯（與單價、廠商品名同一條件） */
  const itemsEditable = order.status === '草稿' && canEditDraft
  /** 縮率與指染數量兩欄：胚布＋委外染整才出現；可編輯時跟著畫面上尚未存檔的類型與開關走 */
  const showDyePlan = itemsEditable
    ? draftType === '胚布' && draftHasDyeVendor
    : order.type === '胚布' && Boolean(order.hasDyeVendor)

  return (
    <div>
      <Link to="/purchase-order" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink">
        <ArrowLeft className="h-4 w-4" /> 返回訂購單列表
      </Link>

      <PageHeader
        title={order.id}
        formCode="表2"
        description={
          <>
            來源包裝通知單：
            {noticeIds.map((nid, i) => (
              <span key={nid}>
                {i > 0 && '、'}
                <Link to={`/packing-notice/${nid}`} className="text-brand-dark underline">
                  {nid}
                </Link>
              </span>
            ))}
            {merged && '（合併訂購，第一張為主表1）'}
          </>
        }
        actions={
          <>
            <StatusBadge status={displayStatus} className="text-sm" />
            {/* 中文版、英文版分開列印（決策192，比照 PI） */}
            <PrintActions
              compare
              outboundDoc="表2 訂購單"
              sheets={PRINT_LANGS.map((lang) => ({
                key: lang,
                previewTitle: PRINT_LANG_LABELS[lang],
                label: `列印訂購單（${PRINT_LANG_LABELS[lang]}）`,
                sheet: <PurchaseOrderPrint order={order} lang={lang} />,
              }))}
            />
            {!editable && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning">
                <Lock className="h-3 w-3" /> 已凍結
              </span>
            )}
            {order.status === '草稿' && approvalState === '待簽核' && (
              <ApprovalReviewButtons
                docId={order.id}
                canApprove={canApprove}
                canReject={canReject}
                blocked={approveBlocked}
                approveLabel="簽核並送出"
                rejectDescription="退回後本單回到草稿，生管可修改後重新送簽。"
                pending={approveMutation.isPending || rejectMutation.isPending}
                onApprove={() => approveMutation.mutate()}
                onReject={(reason) => rejectMutation.mutate(reason)}
              />
            )}
            {order.status === '待簽回' && !order.signedAt && canRecordSignBack && (
              <Button size="sm" className="bg-brand hover:bg-brand-dark" disabled={signMutation.isPending} onClick={() => signMutation.mutate()}>
                確認已簽回
              </Button>
            )}
            {displayStatus === '待簽回' && !order.signedAt && canWithdraw && (
              <WithdrawDraftButton
                pending={withdrawMutation.isPending}
                description="單據會回到草稿，生管可修改廠商、交期與單價，修改後須重新送簽、重新簽核。凍結時鐘不重算（仍自第一次簽核送出日起算）；廠商已簽回或已逾期的單不可撤回。"
                onConfirm={(reason) => withdrawMutation.mutate(reason)}
              />
            )}
            {readyToTrigger && canCreateDownstream && (
              <Button size="sm" className="bg-brand hover:bg-brand-dark" disabled={triggerMutation.isPending} onClick={() => triggerMutation.mutate()}>
                {order.type === '胚布' && order.hasDyeVendor ? '建立染整單' : '建立入庫單'}
              </Button>
            )}
          </>
        }
      />

      <ReadOnlyNotice doc="表2" />

      {canMerge && (
        <AddNoticeItemsToPurchaseDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          order={order}
          packingNotices={packingNotices}
          purchaseOrders={data}
          pending={addItemsMutation.isPending}
          onConfirm={(itemIds) => addItemsMutation.mutate(itemIds)}
        />
      )}

      <WithdrawalNotes entries={order.withdrawals} />

      <ApprovalStatusNotes
        isDraft={order.status === '草稿'}
        state={approvalState}
        afterApproval="轉待簽回，送到廠商手上"
        rejections={order.rejections}
      />

      {overdue && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            簽核送出超過 {PURCHASE_ORDER_OVERDUE_DAYS} 天仍未簽回，系統已自動標記為「已逾期」，效果視同已確認，不影響後續流程；請業務跟催廠商補簽回。
          </span>
        </div>
      )}

      {!editable && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            已於 {formatDate(freezeDate(order.effectiveAt))} 自動凍結（自生效日起算滿 7 個工作天；草稿狀態尚未送出不受此限），不再提供修改。
          </span>
        </div>
      )}

      {draftOpen && canEditDraft && (
        <Card className="mb-4 border-brand/30">
          <CardHeader>
            <CardTitle className="text-base">草稿：請補齊以下資訊後送簽，管理層簽核後才會送到廠商手上</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>類型</Label>
                <Select
                  value={draftType}
                  onValueChange={(v) => {
                    setDraftType(v as PurchaseOrder['type'])
                    if (v !== '胚布') setDraftHasDyeVendor(false)
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{draftType}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="成品">成品</SelectItem>
                    <SelectItem value="胚布">胚布</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {draftType === '胚布' && (
                <div className="flex items-center gap-2 pt-6">
                  <input
                    id="draftHasDyeVendor"
                    type="checkbox"
                    className="h-4 w-4"
                    checked={draftHasDyeVendor}
                    onChange={(e) => {
                      setDraftHasDyeVendor(e.target.checked)
                      if (!e.target.checked) setDraftDyeVendorId('')
                    }}
                  />
                  <Label htmlFor="draftHasDyeVendor" className="cursor-pointer font-normal">
                    是否填入染整廠商
                  </Label>
                </div>
              )}

              <div className="space-y-1.5">
                <Label>賣方（供應商／染整廠）</Label>
                <Select value={draftVendorId} onValueChange={setDraftVendorId}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="請選擇廠商" />
                  </SelectTrigger>
                  <SelectContent>
                    {vendors.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        {v.name}（{v.types.join('、')}）
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {draftType === '胚布' && draftHasDyeVendor && (
                <div className="space-y-1.5">
                  <Label>染整廠（名稱＋廠點）</Label>
                  <Select value={draftDyeVendorId} onValueChange={setDraftDyeVendorId}>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="請選擇染整廠" />
                    </SelectTrigger>
                    <SelectContent>
                      {vendors
                        .filter((v) => v.types.includes('染整廠'))
                        .map((v) => (
                          <SelectItem key={v.id} value={v.id}>
                            {vendorDisplayName(v)}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="space-y-1.5">
                <Label>交期</Label>
                <Input type="date" value={draftDueDate} onChange={(e) => setDraftDueDate(e.target.value)} />
              </div>

              <div className="space-y-1.5 sm:col-span-2">
                <Label>備註</Label>
                <Textarea rows={2} value={draftNote} onChange={(e) => setDraftNote(e.target.value)} />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              {/* 儲存與送簽分開：草稿可以只存不送，沒按儲存則維持原狀 */}
              <Button
                variant="outline"
                disabled={saveDraftMutation.isPending || completeDraftMutation.isPending}
                onClick={() => saveDraftMutation.mutate()}
              >
                <Save className="mr-1 h-4 w-4" /> 儲存草稿
              </Button>
              <Button
                className="bg-brand hover:bg-brand-dark"
                disabled={
                  saveDraftMutation.isPending ||
                  completeDraftMutation.isPending ||
                  !canSubmit ||
                  !draftVendorId ||
                  !draftDueDate ||
                  (draftType === '胚布' && draftHasDyeVendor && !draftDyeVendorId)
                }
                onClick={() => completeDraftMutation.mutate()}
              >
                <Send className="mr-1 h-4 w-4" /> 送簽
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">單頭資訊</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-4 text-sm text-muted-foreground">統一編號 16784675，抬頭：皇加布業有限公司</p>
          <DetailGrid>
            <DetailField label="類型" value={order.type} />
            {order.type === '胚布' && <DetailField label="是否填入染整廠商" value={order.hasDyeVendor ? '是' : '否'} />}
            <DetailField label="賣方（供應商／染整廠）" value={vendorDisplayName(vendor)} />
            {order.type === '胚布' && order.hasDyeVendor && (
              <DetailField label="染整廠名稱＋廠點" value={vendorDisplayName(getVendor(order.dyeVendorId ?? '')) || '-'} />
            )}
            <DetailField label="廠商聯絡人" value={primaryContactName(vendor) || '-'} />
            <DetailField label="燙金" value={order.embossing} />
            <DetailField label="建立日" value={formatDate(order.createdAt)} />
            <DetailField label="簽回日" value={formatDate(order.signedAt)} />
            <DetailField label="交期" value={formatDate(order.dueDate)} />
            <DetailField label="備註" value={order.note || '-'} />
            {order.type === '胚布' && order.hasDyeVendor ? (
              <DetailField
                label="關聯染整單（表4，完成時回頭結案本單）"
                value={
                  linkedDyeOrders.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {linkedDyeOrders.map((d) => (
                        <Link key={d.id} to={`/dye-order/${d.id}`} className="text-brand-dark underline">
                          {d.id}
                        </Link>
                      ))}
                    </div>
                  ) : (
                    '尚未建立'
                  )
                }
              />
            ) : (
              <DetailField
                label="關聯入庫單（表6，完成時回頭結案本單）"
                value={
                  linkedGoodsReceipt ? (
                    <Link to={`/goods-receipt/${linkedGoodsReceipt.id}`} className="text-brand-dark underline">
                      {linkedGoodsReceipt.id}
                    </Link>
                  ) : (
                    '尚未建立'
                  )
                }
              />
            )}
          </DetailGrid>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">明細（{order.items.length} 項）</CardTitle>
          {showDyePlan && (
            <p className="pt-1 text-xs text-muted-foreground">
              預期縮率預設取同一產品在本單染整廠的縮率實績平均，沒有實績用 5%；指染數量＝數量（碼）÷（1－預期縮率），兩欄皆可手動修改。
              建立染整單（表4）時原值帶入，表4 不再重算。
            </p>
          )}
          {canMerge && (
            <div className="pt-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setAddOpen(true)}>
                <Plus className="mr-1 h-4 w-4" /> 從其他表1 加入明細
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="px-0">
          {merged && (
            <div className="mb-3 flex flex-wrap items-center gap-2 px-4 text-xs text-muted-foreground">
              合併訂購：
              {noticeIds.map((nid) => (
                <span key={nid} className="inline-flex items-center gap-1 rounded border border-border bg-muted px-1.5 py-0.5 text-ink-body">
                  {nid}
                  {nid === order.parentId ? (
                    <span className="text-muted-foreground">（主）</span>
                  ) : (
                    canMerge && (
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-destructive"
                        title={`移除 ${nid} 的明細`}
                        disabled={removeNoticeMutation.isPending}
                        onClick={() => removeNoticeMutation.mutate(nid)}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )
                  )}
                </span>
              ))}
            </div>
          )}
          <div className="overflow-x-auto">
            <Table className="min-w-[44rem]">
              <TableHeader>
                <TableRow>
                  {canMerge && <TableHead className="w-10" aria-label="刪除" />}
                  {merged && <TableHead>來源表1</TableHead>}
                  <TableHead>客戶品名</TableHead>
                  <TableHead>皇加品名</TableHead>
                  <TableHead>廠商品名</TableHead>
                  <TableHead>顏色</TableHead>
                  <TableHead className="text-right">數量 ({itemUnit})</TableHead>
                  {showDyePlan && <TableHead className="text-right">預期縮率</TableHead>}
                  {showDyePlan && <TableHead className="text-right">指染數量 (Y)</TableHead>}
                  <TableHead>色號查詢</TableHead>
                  <TableHead>包裝方式</TableHead>
                  <TableHead className="text-right">定碼長度</TableHead>
                  <TableHead>彩條</TableHead>
                  <TableHead>加工方法</TableHead>
                  <TableHead className="text-right">單價</TableHead>
                  <TableHead>備註</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.items.map((item) => (
                  <TableRow key={item.id}>
                    {/* 刪除單項（2026-11-30）：未送簽草稿才有；主表1 最後一項由資料層擋下並說明原因 */}
                    {canMerge && (
                      <TableCell className="w-10 px-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive hover:text-destructive"
                          title={`刪除 ${item.roricaProductName}／${item.color}`}
                          aria-label={`刪除 ${item.roricaProductName}／${item.color}`}
                          disabled={removeItemMutation.isPending}
                          onClick={() => removeItemMutation.mutate(item.id)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    )}
                    {merged && <TableCell className="whitespace-nowrap">{purchaseItemNoticeId(order, item)}</TableCell>}
                    <TableCell>{item.customerProductName}</TableCell>
                    <TableCell>
                      {item.roricaProductName}
                      {/* 同品名有多個規格分支時附上分支序號，讓明細看得出指的是哪一個 */}
                      <span className="text-muted-foreground">{productBranchSuffix(item.productId)}</span>
                    </TableCell>
                    {/* 廠商品名（決策158）：與單價同樣在草稿時可改，隨「儲存草稿」一起寫入 */}
                    <TableCell>
                      {order.status === '草稿' && canEditDraft ? (
                        <Input
                          className="w-36"
                          placeholder="非必填"
                          value={draftVendorNames[item.id] ?? ''}
                          onChange={(e) => setDraftVendorNames((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        />
                      ) : (
                        item.vendorProductName || '-'
                      )}
                    </TableCell>
                    {/*
                      顏色（2026-11-30）：草稿可手填。簽核送出時①表1 對應那一列同步改成這個顏色（入庫布卷與出貨挑布依表1）
                      ②記進產品主檔歷史顏色——手填的沒有色樣編號，不算歷史色號，開染單時當新顏色打色
                    */}
                    <TableCell>
                      {order.status === '草稿' && canEditDraft ? (
                        <Input
                          className="w-32"
                          value={draftColors[item.id] ?? ''}
                          placeholder={item.color || '顏色'}
                          title="簽核送出時，表1 對應那一列的顏色會一併改成這裡的顏色"
                          onChange={(e) => setDraftColors((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        />
                      ) : (
                        item.color
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <BasisQty yard={item.yard} meter={item.meter} unit={itemUnit} />
                    </TableCell>
                    {/*
                      預期縮率 → 指染數量（2026/12/14，同表4 決策159）：指染數量＝數量（成品，碼）÷（1－預期縮率）。
                      改縮率即重算指染數量，直接改指染數量不回推。表4 由本單建立時原值帶入、不再重算
                    */}
                    {showDyePlan && (
                      <TableCell className="text-right">
                        {itemsEditable ? (
                          <div className="flex items-center justify-end gap-1">
                            <Input
                              type="number"
                              step="0.1"
                              min="0"
                              max="99.9"
                              className="w-16 text-right"
                              value={draftShrink[item.id] ?? ''}
                              onChange={(e) => editShrink(item, e.target.value)}
                            />
                            <span className="text-xs text-muted-foreground">%</span>
                          </div>
                        ) : (
                          `${formatNumber(purchaseItemDyePlan(item, recommendedPctOf(item, order.dyeVendorId)).expectedShrinkagePct, 1)}%`
                        )}
                      </TableCell>
                    )}
                    {showDyePlan && (
                      <TableCell className="text-right">
                        {itemsEditable ? (
                          <Input
                            type="number"
                            step="0.1"
                            min="0"
                            className="w-24 text-right"
                            value={draftInDye[item.id] ?? ''}
                            onChange={(e) => editInDye(item.id, e.target.value)}
                          />
                        ) : (
                          formatNumber(purchaseItemDyePlan(item, recommendedPctOf(item, order.dyeVendorId)).inDyeQty, 1)
                        )}
                      </TableCell>
                    )}
                    <TableCell>
                      {/* 本單已指定染整廠時即為完整四鍵查詢，結論確定；未指定則仍為「視染整廠而定」 */}
                      <ColorLookupBadge
                        showMessage={false}
                        result={lookupColorSample({
                          products,
                          customerId: customerOfItem(item),
                          productId: item.productId,
                          productName: item.roricaProductName,
                          color: item.color,
                          dyeVendorId: order.dyeVendorId,
                          vendorNameOf: (vendorId) => vendorDisplayName(vendors.find((v) => v.id === vendorId)),
                        })}
                      />
                    </TableCell>
                    <TableCell>{item.packingMethod}</TableCell>
                    <TableCell className="text-right">
                      {item.fixedLengthMeter
                        ? `${formatNumber(item.fixedLengthMeter, 1)}M ／ ${formatNumber(meterToYard(item.fixedLengthMeter), 1)}Y`
                        : '-'}
                    </TableCell>
                    <TableCell className="text-xs">{colorRatioText(item.colorRatios)}</TableCell>
                    <TableCell>
                      {item.processingMethod ? (
                        <span className="text-xs">
                          <span className="rounded bg-muted px-1.5 py-0.5 text-ink-body">{item.processingMethod}</span>
                          {item.processingMethodNote ? (
                            <span className="ml-1 text-muted-foreground">{item.processingMethodNote}</span>
                          ) : null}
                        </span>
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {order.status === '草稿' && canEditDraft ? (
                        <Input
                          type="number"
                          step="0.1"
                          min="0"
                          className="ml-auto w-24 text-right"
                          value={draftUnitPrices[item.id] ?? ''}
                          onChange={(e) => setDraftUnitPrices((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        />
                      ) : item.unitPrice != null ? (
                        formatNumber(item.unitPrice, 1)
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground">{item.note || '-'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {order.type === '成品' && (displayStatus === '已簽回' || displayStatus === '已逾期') && (
        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">大貨樣確認送樣（不通過不設次數上限，可反覆送樣；通過後才可觸發表6入庫流程，入庫完成才算已完成）</CardTitle>
          </CardHeader>
          <CardContent>
            {order.largeSampleSubmissions && order.largeSampleSubmissions.length > 0 && (
              <ul className="mb-4 space-y-1.5 text-sm">
                {order.largeSampleSubmissions.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-2 text-ink-body">
                    <span className="text-muted-foreground">{formatDate(s.submittedAt)}</span>
                    <StatusBadge status={s.result} />
                    {s.reason && <span className="text-muted-foreground">（{s.reason}）</span>}
                  </li>
                ))}
              </ul>
            )}
            {!order.largeSampleConfirmedAt && canClose && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs text-muted-foreground">不通過原因（選填，僅登記不通過時使用）</label>
                  <Input
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="例：色差過大，需重新製作大貨樣"
                    className="w-72"
                  />
                </div>
                <Button
                  variant="outline"
                  className="border-destructive text-destructive hover:bg-destructive/10"
                  disabled={submitSampleMutation.isPending}
                  onClick={() => submitSampleMutation.mutate({ result: '不通過', reason: rejectReason || undefined })}
                >
                  登記不通過
                </Button>
                <Button
                  className="bg-brand hover:bg-brand-dark"
                  disabled={submitSampleMutation.isPending}
                  onClick={() => submitSampleMutation.mutate({ result: '通過' })}
                >
                  登記通過
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

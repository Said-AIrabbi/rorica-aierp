import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, AlertTriangle, Plus, Save, Send, X } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/shared/PageHeader'
import { WithdrawDraftButton, WithdrawalNotes } from '@/components/shared/WithdrawDraft'
import { ApprovalReviewButtons, ApprovalStatusNotes } from '@/components/shared/DraftApproval'
import { ReadOnlyNotice } from '@/components/shared/ReadOnlyNotice'
import { useCurrentAccount } from '@/lib/current-account-context'
import { DetailField, DetailGrid } from '@/components/shared/DetailField'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { PrintActions } from '@/components/print/PrintActions'
import { DyeOrderPrint } from './DyeOrderPrint'
import { AddNoticeItemsToDyeDialog } from './AddNoticeItemsToDyeDialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api } from '@/mocks/api'
import { getVendor, primaryContactName, vendorDisplayName } from '@/mocks/data'
import {
  addDyeOrderItemsFromNotices,
  approveDyeOrder,
  createDyeRequest,
  removeNoticeFromDyeOrder,
  rejectDyeOrder,
  submitDyeOrderForApproval,
  submitDyeOrderLargeSample,
  updateDyeOrderDraft,
  updateDyeOrderItems,
  updateDyeOrderSampleCodes,
  withdrawDyeOrder,
} from '@/mocks/mutations'
import { formatDate, isColorStale, COLOR_STALE_MONTHS } from '@/lib/dates'
import { formatNumber, yardToMeter } from '@/lib/units'
import {
  colorRatioText,
  draftApprovalState,
  dyeItemNoticeId,
  dyeOrderGreigeCode,
  dyeOrderNoticeIds,
  rollYardUpperLimit,
  inDyeQtyFromShrinkage,
  shrinkagePctOf,
} from '@/lib/workflow'

export function DyeOrderDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const permissions = useCurrentAccount()
  const { data = [] } = useQuery({ queryKey: ['dyeOrders'], queryFn: api.dyeOrders })
  const { data: packingNotices = [] } = useQuery({ queryKey: ['packingNotices'], queryFn: api.packingNotices })
  const { data: vendors = [] } = useQuery({ queryKey: ['vendors'], queryFn: api.vendors })
  // 胚布編號（2026-11-30）預設帶同一張表1、同一產品的表3，沒有表3 再帶產品主檔登記的這家染整廠編號
  const { data: dyeRequests = [] } = useQuery({ queryKey: ['dyeRequests'], queryFn: api.dyeRequests })
  const { data: products = [] } = useQuery({ queryKey: ['products'], queryFn: api.products })
  const [addOpen, setAddOpen] = useState(false)

  /** 合併投染（決策163）：被移空的草稿會刪除，提示使用者是哪幾張 */
  const addItemsMutation = useMutation({
    mutationFn: (itemIds: string[]) => addDyeOrderItemsFromNotices(id!, itemIds),
    onSuccess: async ({ removedDraftIds }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
        // 新加入的顏色若查無色號會自動開表3
        queryClient.invalidateQueries({ queryKey: ['dyeRequests'] }),
      ])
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
    mutationFn: (noticeId: string) => removeNoticeFromDyeOrder(id!, noticeId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['dyeOrders'] })
      toast.success('已移除該表1 的明細，可另開染整單或併到別張')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const order = data.find((d) => d.id === id)
  const [rejectReason, setRejectReason] = useState('')
  // 色樣編號在染單結案前皆可修改，不限於表3回填的時機
  const [sampleCodeDraft, setSampleCodeDraft] = useState<Record<string, string>>({})
  /**
   * 明細草稿：加工單價與指染數量（決策125）。以字串存，因為輸入到一半的「」與「0」
   * 是兩件事——存成數字時清空會立刻變 0，使用者看到的是自己沒打的數字。
   */
  const [itemDraft, setItemDraft] = useState<
    Record<
      string,
      { unitPrice: string; inDyeQty: string; vendorProductName: string; finishedQty: string; shrinkagePct: string }
    >
  >({})
  /** 單頭草稿：僅草稿且未送簽時可改，送簽後回復唯讀（決策153） */
  const [headDraft, setHeadDraft] = useState({
    dueDate: '',
    vendorId: '',
    shippingSampleQty: '',
    internalContact: '',
    note: '',
    /** 收布編號（＝廠商給的胚布編號）：空白＝不另外填，帶表3／主檔的預設值 */
    greigeFabricCode: '',
  })

  useEffect(() => {
    if (order) {
      setSampleCodeDraft(Object.fromEntries(order.items.map((i) => [i.id, i.sampleCode ?? ''])))
      setItemDraft(
        Object.fromEntries(
          order.items.map((i) => [
            i.id,
            {
              unitPrice: i.unitPrice != null ? String(i.unitPrice) : '',
              inDyeQty: i.inDyeQty ? String(i.inDyeQty) : '',
              vendorProductName: i.vendorProductName ?? '',
              finishedQty: String(i.finishedQty),
              shrinkagePct: String(shrinkagePctOf(i)),
            },
          ]),
        ),
      )
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.items])

  useEffect(() => {
    if (order) {
      setHeadDraft({
        dueDate: order.dueDate.slice(0, 10),
        vendorId: order.vendorId,
        shippingSampleQty: order.shippingSampleQty != null ? String(order.shippingSampleQty) : '',
        internalContact: order.internalContact ?? '',
        note: order.note ?? '',
        greigeFabricCode: order.greigeFabricCode ?? '',
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id])

  const saveHeadMutation = useMutation({
    mutationFn: () =>
      updateDyeOrderDraft(id!, {
        dueDate: headDraft.dueDate,
        vendorId: headDraft.vendorId,
        shippingSampleQty: headDraft.shippingSampleQty.trim() === '' ? undefined : Number(headDraft.shippingSampleQty),
        internalContact: headDraft.internalContact,
        note: headDraft.note,
        greigeFabricCode: headDraft.greigeFabricCode,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['dyeOrders'] })
      toast.success(`${id} 單頭資訊已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const invalidateAll = async () => {
    // 染整單完成時依明細有無加工方法，建立表5二次加工單或表6入庫單草稿，並回頭結案對應的表2訂購單（胚布送染整路徑）
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
      queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] }),
      queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] }),
    ])
  }

  /** 撤回生效（決策132）：生效→草稿；胚布已到貨者由資料層擋下 */
  const withdrawMutation = useMutation({
    mutationFn: (reason: string) => withdrawDyeOrder(id!, reason),
    onSuccess: async (updated) => {
      await invalidateAll()
      toast.success(`${updated.id} 已撤回為草稿，生管修改後須重新送簽、重新簽核`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  /** 決策153 的三個動作：生管送簽 → 管理層簽核並送出（即生效）或退回 */
  const submitMutation = useMutation({
    mutationFn: () => submitDyeOrderForApproval(id!),
    onSuccess: async () => {
      await invalidateAll()
      toast.success('已送簽，等待管理層簽核（草稿此時轉為唯讀）')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const approveMutation = useMutation({
    mutationFn: () => approveDyeOrder(id!),
    onSuccess: async () => {
      await invalidateAll()
      toast.success(`${id} 已簽核並送出，狀態變為生效，已觸發委外加工`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const rejectMutation = useMutation({
    mutationFn: (reason: string) => rejectDyeOrder(id!, reason),
    onSuccess: async () => {
      await invalidateAll()
      toast.success('已退回草稿，回到生管手上可編輯')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  // 大貨樣「通過」即為結案動作：狀態轉已完成、指染轉成品、並依明細去向建立下一張單據，無需另一道人工結案
  const submitSampleMutation = useMutation({
    mutationFn: (input: { result: '通過' | '不通過'; reason?: string }) => submitDyeOrderLargeSample(id!, input.result, input.reason),
    onSuccess: async (_updated, input) => {
      await invalidateAll()
      setRejectReason('')
      toast.success(
        input.result === '通過'
          ? `${id} 大貨樣已通過，染整單已完成；需二次加工的品項已建立表5加工單草稿，其餘已建立表6入庫單草稿`
          : `${id} 大貨樣登記為不通過，已自動新增下一筆送樣紀錄`,
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveSampleCodesMutation = useMutation({
    mutationFn: () => updateDyeOrderSampleCodes(id!, sampleCodeDraft),
    onSuccess: async () => {
      await invalidateAll()
      toast.success(`${id} 色樣編號已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  /**
   * 改明細草稿的某幾格；recalc 為 true（改了縮率或成品數量）時一併重算指染數量（決策159）。
   * 輸入未完成（非數字）時先不重算，免得打字到一半指染數量就被清掉。
   *
   * 由表2 建立的表4 不重算（2026/12/14）：預期縮率與指染數量已在訂購單算好、原值帶入，
   * 表4 上三欄都只是手動修改，改了哪一格就只動那一格。
   */
  const fromPurchaseOrder = Boolean(order?.purchaseOrderId)
  const editItem = (
    itemId: string,
    patch: Partial<{ unitPrice: string; inDyeQty: string; finishedQty: string; shrinkagePct: string }>,
    recalc = false,
  ) =>
    setItemDraft((prev) => {
      const next = { ...prev[itemId], ...patch }
      if (recalc && !fromPurchaseOrder) {
        const finished = Number(next.finishedQty)
        const pct = Number(next.shrinkagePct)
        if (next.finishedQty.trim() !== '' && next.shrinkagePct.trim() !== '' && Number.isFinite(finished) && Number.isFinite(pct)) {
          next.inDyeQty = String(inDyeQtyFromShrinkage(finished, pct))
        }
      }
      return { ...prev, [itemId]: next }
    })

  const saveItemsMutation = useMutation({
    mutationFn: () =>
      updateDyeOrderItems(
        id!,
        Object.fromEntries(
          Object.entries(itemDraft).map(([itemId, d]) => [
            itemId,
            {
              unitPrice: d.unitPrice.trim() === '' ? undefined : Number(d.unitPrice),
              inDyeQty: d.inDyeQty.trim() === '' ? undefined : Number(d.inDyeQty),
              vendorProductName: d.vendorProductName,
              finishedQty: d.finishedQty.trim() === '' ? undefined : Number(d.finishedQty),
              expectedShrinkagePct: d.shrinkagePct.trim() === '' ? undefined : Number(d.shrinkagePct),
            },
          ]),
        ),
      ),
    onSuccess: async () => {
      await invalidateAll()
      toast.success(`${id} 明細已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  // 重新覆色：色號超過12個月未使用時系統僅提醒，由使用者自行決定是否建立表3（非自動開單）
  const recolorMutation = useMutation({
    mutationFn: (input: { colors: string[] }) =>
      createDyeRequest({
        parentId: order!.parentId,
        dyeVendorId: order!.vendorId,
        productName: order!.productName,
        productId: order!.productId,
        colors: input.colors,
        note: `色號超過 ${COLOR_STALE_MONTHS} 個月未使用，重新覆色（來源染單 ${order!.id}）`,
      }),
    onSuccess: async (request) => {
      await queryClient.invalidateQueries({ queryKey: ['dyeRequests'] })
      toast.success(`已建立表3打色通知單 ${request.id}，可前往補齊色號清單`)
      navigate(`/dye-request/${request.id}`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (!order) {
    return (
      <div className="text-sm text-muted-foreground">
        找不到單號 {id} 的染整單。
        <button className="ml-2 text-brand underline" onClick={() => navigate('/dye-order')}>
          返回列表
        </button>
      </div>
    )
  }

  const vendor = getVendor(order.vendorId)
  const totals = order.items.reduce(
    (acc, item) => ({
      finishedQty: acc.finishedQty + item.finishedQty,
      inDyeQty: acc.inDyeQty + item.inDyeQty,
    }),
    { finishedQty: 0, inDyeQty: 0 },
  )
  // 查得到色號但超過12個月未使用＝「重新覆色」情境：系統僅提醒，不自動開立表3
  const staleItems = order.items.filter((item) => isColorStale(item.sampleCodeLastUsedAt))
  // 色樣編號在結案（已完成）前皆可修改，不受表3回填時機限制
  // 每個操作對應寫入端要求的動作權限（mutations 的 assertCanAct），唯讀角色一律只看
  const canEditDraft = permissions.can('表4', '編輯草稿')
  // 決策153：生管送簽、管理層簽核並送出／退回／撤回
  const approvalState = draftApprovalState(order)
  const canSubmit = permissions.can('表4', '送簽')
  const canApprove = permissions.can('表4', '簽核並送出')
  const canReject = permissions.can('表4', '退回')
  const approveBlocked = permissions.blockedReason('表4', '簽核並送出', order.submittedByAccountId)
  // 送簽後草稿唯讀：要改得先請管理層退回
  const draftOpen = order.status === '草稿' && approvalState === '未送簽'
  const greige = dyeOrderGreigeCode(order, dyeRequests, products)
  const canClose = permissions.can('表4', '結案')
  const canWithdraw = permissions.can('表4', '撤回草稿')
  const sampleCodeEditable = order.status !== '已完成' && canEditDraft
  const sampleCodeDirty = order.items.some((i) => (sampleCodeDraft[i.id] ?? '') !== (i.sampleCode ?? ''))
  /**
   * 加工單價與指染數量僅草稿且未送簽時可改（決策125、153）：簽核並送出即已對外發包，
   * 單價成為雙方談定的價格，指染數量改由胚布到貨與結案歸零推動。
   */
  const itemsEditable = draftOpen && canEditDraft
  const itemsDirty = order.items.some((i) => {
    const d = itemDraft[i.id]
    if (!d) return false
    return (
      d.unitPrice !== (i.unitPrice != null ? String(i.unitPrice) : '') ||
      d.inDyeQty !== (i.inDyeQty ? String(i.inDyeQty) : '') ||
      d.vendorProductName !== (i.vendorProductName ?? '') ||
      d.finishedQty !== String(i.finishedQty) ||
      d.shrinkagePct !== String(shrinkagePctOf(i))
    )
  })
  // 合併投染（決策163）：關聯的表1 由明細推算
  const noticeIds = dyeOrderNoticeIds(order)
  const merged = noticeIds.length > 1
  const canMerge = itemsEditable
  // 單卷碼數上限：依來源表1該筆明細的定碼長度與生產數量容許誤差動態計算（各列用自己的表1）
  const rollLimits = order.items
    .map((item) => {
      const notice = packingNotices.find((n) => n.id === dyeItemNoticeId(order, item))
      const source =
        notice?.items.find((n) => n.id === item.sourceItemId) ?? notice?.items.find((n) => n.color === item.color)
      return notice ? rollYardUpperLimit(source?.fixedLengthMeter, notice.tolerance) : null
    })
    .filter((v): v is number => v != null)
  const rollLimit = rollLimits.length > 0 ? Math.max(...rollLimits) : null

  return (
    <div>
      <Link to="/dye-order" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink">
        <ArrowLeft className="h-4 w-4" /> 返回染整單列表
      </Link>

      <PageHeader
        title={order.id}
        formCode="表4"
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
            {merged && '（合併投染，第一張為主表1）'}
          </>
        }
        actions={
          <>
            <StatusBadge status={order.status} className="text-sm" />
            <PrintActions outboundDoc="表4 染整單" sheets={[{ key: 'doc', label: '列印染單', sheet: <DyeOrderPrint order={order} greigeCode={greige.value} /> }]} />
            {order.status === '生效' && !order.greigeArrivedAt && canWithdraw && (
              <WithdrawDraftButton
                pending={withdrawMutation.isPending}
                description="單據會回到草稿，生管可修改交期、委外加工廠與明細，修改後須重新送簽、重新簽核。胚布一到貨（已登記指染）即不可撤回——布已可投入染整，收回單子救不了已經下鍋的布。"
                onConfirm={(reason) => withdrawMutation.mutate(reason)}
              />
            )}
            {draftOpen && canSubmit && (
              <Button
                size="sm"
                className="bg-brand hover:bg-brand-dark"
                disabled={submitMutation.isPending}
                onClick={() => submitMutation.mutate()}
              >
                <Send className="mr-1 h-4 w-4" /> 送簽
              </Button>
            )}
            {order.status === '草稿' && approvalState === '待簽核' && (
              <ApprovalReviewButtons
                docId={order.id}
                canApprove={canApprove}
                canReject={canReject}
                blocked={approveBlocked}
                approveLabel="簽核並送出（即生效）"
                rejectDescription="退回後本單回到草稿，生管可修改後重新送簽。"
                pending={approveMutation.isPending || rejectMutation.isPending}
                onApprove={() => approveMutation.mutate()}
                onReject={(reason) => rejectMutation.mutate(reason)}
              />
            )}

          </>
        }
      />

      <ReadOnlyNotice doc="表4" />

      {canMerge && (
        <AddNoticeItemsToDyeDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          order={order}
          packingNotices={packingNotices}
          dyeOrders={data}
          pending={addItemsMutation.isPending}
          onConfirm={(itemIds) => addItemsMutation.mutate(itemIds)}
        />
      )}

      <WithdrawalNotes entries={order.withdrawals} />

      <ApprovalStatusNotes
        isDraft={order.status === '草稿'}
        state={approvalState}
        afterApproval="即生效，觸發委外加工"
        rejections={order.rejections}
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">單頭資訊</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailGrid>
            <DetailField label="訂單編號" value={order.parentId} />
            <DetailField label="交期" value={formatDate(order.dueDate)} />
            <DetailField label="品名" value={order.productName} />
            <DetailField label="燙金" value={order.embossing} />
            <DetailField label="生效日" value={formatDate(order.effectiveAt)} />
            {/* 胚布到貨由胚布訂單的表6入庫單結案時觸發，非染單自身的人工動作 */}
            <DetailField
              label="胚布到貨日（入庫單觸發）"
              value={order.greigeArrivedAt ? formatDate(order.greigeArrivedAt) : '胚布尚未到貨（尚未投入染整）'}
            />
            <DetailField label="大貨樣確認日" value={formatDate(order.largeSampleConfirmedAt)} />
          </DetailGrid>
        </CardContent>
      </Card>

      {draftOpen && canEditDraft && (
        <Card className="mt-4 border-brand/30">
          <CardHeader>
            <CardTitle className="text-base">草稿編輯（送簽後回復唯讀）</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label className="text-xs">交期</Label>
                <Input
                  type="date"
                  value={headDraft.dueDate}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, dueDate: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">委託加工廠</Label>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  value={headDraft.vendorId}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, vendorId: e.target.value }))}
                >
                  {vendors
                    .filter((v) => v.types.includes('染整廠'))
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {vendorDisplayName(v)}
                      </option>
                    ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">出貨檢樣（{order.unit}）</Label>
                <Input
                  type="number"
                  step="0.5"
                  min="0"
                  value={headDraft.shippingSampleQty}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, shippingSampleQty: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                {/* 收布編號＝廠商給的胚布編號（2026-11-30）：空白時帶同一張表1、同一產品的表3，沒有表3 帶產品主檔這家廠商的編號 */}
                <Label className="text-xs">收布編號（廠商給的胚布編號）</Label>
                <Input
                  value={headDraft.greigeFabricCode}
                  placeholder={greige.defaultValue ? `空白＝帶 ${greige.defaultValue}` : '表3／主檔都沒有，請手填'}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, greigeFabricCode: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">皇加聯絡窗口</Label>
                <Input
                  value={headDraft.internalContact}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, internalContact: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2 lg:col-span-4">
                <Label className="text-xs">備註</Label>
                <Textarea
                  rows={2}
                  value={headDraft.note}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, note: e.target.value }))}
                />
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              {/* 手動儲存：沒按就維持原狀，離開頁面不會自動寫入 */}
              <Button
                variant="outline"
                size="sm"
                disabled={saveHeadMutation.isPending || !headDraft.dueDate || !headDraft.vendorId}
                onClick={() => saveHeadMutation.mutate()}
              >
                <Save className="mr-1 h-4 w-4" /> 儲存單頭資訊
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {staleItems.length > 0 && (
        <div className="mt-4 flex flex-wrap items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex-1">
            <p>
              下列色號查得到歷史紀錄，但已超過 {COLOR_STALE_MONTHS} 個月未使用，屬「重新覆色」情境：
              {staleItems.map((i) => `${i.color}（${i.sampleCode ?? '-'}）`).join('、')}。
            </p>
            <p className="mt-0.5 text-xs">
              系統已沿用舊色號，未自動開立表3；如需重新覆色，請點右側按鈕自行建立打色通知單。
            </p>
          </div>
          {/* 建立表3 需要表3 的建立權限，與本單的權限分開判斷 */}
          {permissions.can('表3', '建立') && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 border-warning text-warning hover:bg-warning/10"
            disabled={recolorMutation.isPending}
            onClick={() => recolorMutation.mutate({ colors: staleItems.map((i) => i.color) })}
          >
            建立表3重新覆色
          </Button>
          )}
        </div>
      )}

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">明細（三段式庫存追蹤逐列累計）</CardTitle>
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
              合併投染：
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
                  {merged && <TableHead>來源表1</TableHead>}
                  <TableHead>顏色</TableHead>
                  <TableHead>廠商品名</TableHead>
                  <TableHead>色樣編號</TableHead>
                  <TableHead>對色標準</TableHead>
                  <TableHead className="text-right">單卷碼數</TableHead>
                  <TableHead>彩條</TableHead>
                  <TableHead>成分</TableHead>
                  <TableHead>胚布規格</TableHead>
                  <TableHead>成品規格</TableHead>
                  <TableHead className="text-right">加工單價</TableHead>
                  <TableHead className="text-right">指染數量</TableHead>
                  <TableHead className="text-right">預期縮率</TableHead>
                  <TableHead className="text-right">成品數量</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.items.map((item) => (
                  <TableRow key={item.id}>
                    {merged && <TableCell className="whitespace-nowrap">{dyeItemNoticeId(order, item)}</TableCell>}
                    <TableCell className="whitespace-nowrap">{item.color}</TableCell>
                    {/* 廠商品名（決策158）：與加工單價同樣只在草稿可改，同一顆儲存鍵 */}
                    <TableCell>
                      {itemsEditable ? (
                        <Input
                          className="w-36"
                          placeholder="非必填"
                          value={itemDraft[item.id]?.vendorProductName ?? ''}
                          onChange={(e) =>
                            setItemDraft((prev) => ({
                              ...prev,
                              [item.id]: { ...prev[item.id], vendorProductName: e.target.value },
                            }))
                          }
                        />
                      ) : (
                        item.vendorProductName || '-'
                      )}
                    </TableCell>
                    <TableCell>
                      {sampleCodeEditable ? (
                        <div className="flex items-center gap-1">
                          <Input
                            className="w-40"
                            value={sampleCodeDraft[item.id] ?? ''}
                            placeholder="可留空"
                            onChange={(e) => setSampleCodeDraft((prev) => ({ ...prev, [item.id]: e.target.value }))}
                          />
                          {isColorStale(item.sampleCodeLastUsedAt) && (
                            <span
                              className="text-warning"
                              title={`最後使用：${formatDate(item.sampleCodeLastUsedAt)}，超過 ${COLOR_STALE_MONTHS} 個月未使用`}
                            >
                              ⚠
                            </span>
                          )}
                        </div>
                      ) : (
                        <>
                          {item.sampleCode || '-'}
                          {isColorStale(item.sampleCodeLastUsedAt) && (
                            <span
                              className="ml-1 text-warning"
                              title={`最後使用：${formatDate(item.sampleCodeLastUsedAt)}，超過 ${COLOR_STALE_MONTHS} 個月未使用`}
                            >
                              ⚠
                            </span>
                          )}
                        </>
                      )}
                      {/* 色樣編號來源的表3（表3與染單為1:N）；沿用既有色號者無此連結 */}
                      {item.dyeRequestId && (
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          來源：
                          <Link to={`/dye-request/${item.dyeRequestId}`} className="text-brand-dark underline">
                            {item.dyeRequestId}
                          </Link>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>{item.colorMatchStandard || '-'}</TableCell>
                    <TableCell className="text-right">
                      {item.rollYard ? formatNumber(item.rollYard, 1) : '-'}
                      {item.rollYard ? (
                        <span className="ml-1 text-xs text-muted-foreground">
                          （≈ {formatNumber(yardToMeter(item.rollYard), 1)} 米）
                        </span>
                      ) : null}
                    </TableCell>
                    {/* 彩條：唯讀帶入自表1 該筆明細（最多 3 組） */}
                    <TableCell className="text-xs">{colorRatioText(item.colorRatios)}</TableCell>
                    <TableCell>{item.fabricMaterial || '-'}</TableCell>
                    <TableCell>{item.fabricSpec || '-'}</TableCell>
                    <TableCell>{item.finishedSpec || '-'}</TableCell>
                    {/* 加工單價：草稿階段可補（要跟染整廠談過才知道），生效後回復唯讀 */}
                    <TableCell className="text-right">
                      {itemsEditable ? (
                        <Input
                          type="number"
                          step="0.1"
                          min="0"
                          className="w-24 text-right"
                          placeholder="未談定"
                          value={itemDraft[item.id]?.unitPrice ?? ''}
                          onChange={(e) =>
                            setItemDraft((prev) => ({
                              ...prev,
                              [item.id]: { ...prev[item.id], unitPrice: e.target.value },
                            }))
                          }
                        />
                      ) : item.unitPrice != null ? (
                        formatNumber(item.unitPrice, 1)
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    {/* 決策159：指染數量 → 預期縮率 → 成品數量。改縮率或成品數量即重算指染數量，
                        直接改指染數量不回推另外兩欄；由表2 建立的表4 三欄都不連動（已在表2 算好） */}
                    <TableCell className="text-right">
                      {itemsEditable ? (
                        <Input
                          type="number"
                          step="0.1"
                          min="0"
                          className="w-24 text-right"
                          value={itemDraft[item.id]?.inDyeQty ?? ''}
                          onChange={(e) => editItem(item.id, { inDyeQty: e.target.value })}
                        />
                      ) : (
                        formatNumber(item.inDyeQty, 1)
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {itemsEditable ? (
                        <div className="flex items-center justify-end gap-1">
                          <Input
                            type="number"
                            step="0.1"
                            min="0"
                            className="w-16 text-right"
                            value={itemDraft[item.id]?.shrinkagePct ?? ''}
                            onChange={(e) => editItem(item.id, { shrinkagePct: e.target.value }, true)}
                          />
                          <span className="text-xs text-muted-foreground">%</span>
                        </div>
                      ) : (
                        `${formatNumber(shrinkagePctOf(item), 1)}%`
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {itemsEditable ? (
                        <Input
                          type="number"
                          step="0.1"
                          min="0"
                          className="w-24 text-right"
                          value={itemDraft[item.id]?.finishedQty ?? ''}
                          onChange={(e) => editItem(item.id, { finishedQty: e.target.value }, true)}
                        />
                      ) : (
                        formatNumber(item.finishedQty, 1)
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 px-4">
            <p className="text-xs text-muted-foreground">
              合計：成品 {formatNumber(totals.finishedQty, 0)} ／ 指染 {formatNumber(totals.inDyeQty, 0)} {order.unit}
            </p>
            <div className="flex flex-wrap gap-2">
              {/* 兩顆分開存：色樣編號到結案前都能改，單價與指染數量只在草稿可改，可編輯的期間不同 */}
              {itemsEditable && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!itemsDirty || saveItemsMutation.isPending}
                  onClick={() => saveItemsMutation.mutate()}
                >
                  <Save className="mr-1 h-4 w-4" />
                  {saveItemsMutation.isPending ? '儲存中...' : '儲存明細'}
                </Button>
              )}
              {sampleCodeEditable && (
                <Button
                  size="sm"
                  className="bg-brand hover:bg-brand-dark"
                  disabled={!sampleCodeDirty || saveSampleCodesMutation.isPending}
                  onClick={() => saveSampleCodesMutation.mutate()}
                >
                  {saveSampleCodesMutation.isPending ? '儲存中...' : '儲存色樣編號'}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">備註</CardTitle>
        </CardHeader>
        <CardContent>
          {rollLimit != null && (
            <p className="mb-2 text-sm font-medium text-ink">
              單卷不可超過 {rollLimit} Y
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                （依表1定碼長度換算成碼後，加計生產數量容許誤差 {packingNotices.find((n) => n.id === order.parentId)?.tolerance.mode} 上限）
              </span>
            </p>
          )}
          <p className="text-sm text-ink-body">{order.note || '-'}</p>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">使用胚布</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailGrid>
            {/* 收布編號＝廠商給的胚布編號（2026-11-30）：本單有填用本單的，否則帶表3／產品主檔，並標出來源 */}
            <DetailField
              label="收布編號"
              value={
                greige.value
                  ? `${greige.value}${
                      greige.source === 'dye-request'
                        ? `（帶自 ${greige.dyeRequestId}）`
                        : greige.source === 'product'
                          ? '（帶自產品主檔）'
                          : ''
                    }`
                  : '-'
              }
            />
            <DetailField label="成品數量" value={`${formatNumber(totals.finishedQty, 0)} ${order.unit}`} />
            <DetailField
              label="出貨檢樣"
              value={order.shippingSampleQty != null ? `${order.shippingSampleQty} ${order.unit}` : '-'}
            />
          </DetailGrid>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">受託加工廠資訊</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailGrid>
            <DetailField label="公司" value={vendor?.name} />
            <DetailField label="地址" value={vendor?.address} />
            <DetailField label="廠商聯絡人" value={primaryContactName(vendor) || '-'} />
            <DetailField label="皇加聯絡窗口" value={order.internalContact} />
          </DetailGrid>
        </CardContent>
      </Card>

      {order.status !== '草稿' && (
        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">
              大貨樣確認送樣（不通過不設次數上限，可反覆送樣；通過即結案，明細有加工方法者建立表5二次加工單，其餘建立表6入庫單）
            </CardTitle>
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

      {order.actualReceiptComparisons && order.actualReceiptComparisons.length > 0 && (
        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">實際入庫數量對照（供參考，不覆蓋指染/成品計畫數量）</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5 text-sm">
              {order.actualReceiptComparisons.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-2 text-ink-body">
                  <span className="text-muted-foreground">{formatDate(c.recordedAt)}</span>
                  <Link to={`/goods-receipt/${c.receiptId}`} className="text-brand-dark underline">
                    {c.receiptId}
                  </Link>
                  <span>
                    實際交付 {formatNumber(c.actualQty, 0)} {c.unit}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

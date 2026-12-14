import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/shared/PageHeader'
import { WithdrawDraftButton, WithdrawalNotes } from '@/components/shared/WithdrawDraft'
import { ReadOnlyNotice } from '@/components/shared/ReadOnlyNotice'
import { useCurrentAccount } from '@/lib/current-account-context'
import { DetailField, DetailGrid } from '@/components/shared/DetailField'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { PrintActions } from '@/components/print/PrintActions'
import { GoodsReceiptPrint } from './GoodsReceiptPrint'
import { FabricLabelSheets } from '@/features/fabric-label/FabricLabelPrint'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/mocks/api'
import { getAccount, getVendor, productBranchSuffix, receiptSourceVendorId } from '@/mocks/data'
import {
  setGoodsReceiptStatus,
  updateGoodsReceiptPledgedQty,
  updateGoodsReceiptPurpose,
  updateGoodsReceiptRolls,
  updateGoodsReceiptVendorInfo,
  withdrawGoodsReceiptReview,
} from '@/mocks/mutations'
import { formatDate } from '@/lib/dates'
import { formatNumber, formatPercent, yardToMeter } from '@/lib/units'
import { cn } from '@/lib/utils'
import { goodsReceiptShrinkageRate, receiptNoticeItems } from '@/lib/workflow'
import { GOODS_RECEIPT_PURPOSES, type GoodsReceipt, type GoodsReceiptRoll } from '@/types'

const CONFIDENCE_CLASS: Record<string, string> = {
  高: 'text-success',
  低: 'text-warning',
  人工輸入: 'text-muted-foreground',
}
const CONFIDENCE_OPTIONS: GoodsReceiptRoll['ocrConfidence'][] = ['高', '低', '人工輸入']

export function GoodsReceiptDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const permissions = useCurrentAccount()
  const { data = [] } = useQuery({ queryKey: ['goodsReceipts'], queryFn: api.goodsReceipts })
  const { data: vendors = [] } = useQuery({ queryKey: ['vendors'], queryFn: api.vendors })
  const { data: dyeOrders = [] } = useQuery({ queryKey: ['dyeOrders'], queryFn: api.dyeOrders })
  const { data: purchaseOrders = [] } = useQuery({ queryKey: ['purchaseOrders'], queryFn: api.purchaseOrders })
  const { data: packingNotices = [] } = useQuery({ queryKey: ['packingNotices'], queryFn: api.packingNotices })
  const { data: fabricLabels = [] } = useQuery({ queryKey: ['fabricLabels'], queryFn: api.fabricLabels })
  const { data: secondaryProcessingOrders = [] } = useQuery({
    queryKey: ['secondaryProcessingOrders'],
    queryFn: api.secondaryProcessingOrders,
  })
  const receipt = data.find((r) => r.id === id)
  /**
   * 來源表1明細：每一卷入庫布卷都對應其中一列，決定條碼標籤的品名／顏色／規格分支。
   * 取關聯上游單據（表2／表4／表5）上的明細（決策163）——合併單會跨多張表1，分批單只有其中幾列
   */
  const sourceItems = receipt
    ? receiptNoticeItems(receipt, { packingNotices, purchaseOrders, dyeOrders, secondaryProcessingOrders })
    : []
  // 客戶當初下單的單位：本表兩欄皆為實際量測值，故不合併，只標示哪一欄是基準
  const itemUnit = packingNotices.find((n) => n.id === receipt?.parentId)?.itemUnit ?? 'Yard'

  const [rolls, setRolls] = useState<GoodsReceiptRoll[]>([])
  /** 批次指定倉儲版號（2026/12/14）：勾選的布卷列（以列索引記），輸入一個版號一次套用 */
  const [palletSelected, setPalletSelected] = useState<Set<number>>(new Set())
  const [palletInput, setPalletInput] = useState('')
  const [pledgedQty, setPledgedQty] = useState('')
  /** 用途草稿：選了不會立刻寫入，按「儲存用途」才生效 */
  const [purposeDraft, setPurposeDraft] = useState('')
  const [vendorId, setVendorId] = useState('')
  const [vendorShipmentNo, setVendorShipmentNo] = useState('')
  const [vendorShipDate, setVendorShipDate] = useState('')
  const [receiptAttachmentName, setReceiptAttachmentName] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (receipt) {
      setRolls(receipt.rolls)
      setPledgedQty(receipt.pledgedQty ? String(receipt.pledgedQty) : '')
      setVendorId(receipt.vendorId ?? '')
      setVendorShipmentNo(receipt.vendorShipmentNo ?? '')
      setVendorShipDate(receipt.vendorShipDate ? receipt.vendorShipDate.slice(0, 10) : '')
      setReceiptAttachmentName(receipt.receiptAttachmentName)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receipt?.id])

  useEffect(() => {
    if (receipt) setPurposeDraft(receipt.purpose ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receipt?.id, receipt?.purpose])

  // 草稿內容的修改（捲號明細、投胚量、用途、廠商資訊）在寫入端都檢查「複核」，畫面同一把尺
  const canReview = permissions.can('表6', '複核')
  const canConfirm = permissions.can('表6', '確認入庫')
  // 動作本身是「撤回草稿」，畫面文字依皇加指定寫「退回複核」（決策132）
  const canWithdraw = permissions.can('表6', '撤回草稿')
  const editable = receipt?.status === '草稿' && canReview

  /** 退回複核（決策132，動作為撤回草稿）：已複核→草稿；已完成入庫者由資料層擋下 */
  const withdrawMutation = useMutation({
    mutationFn: (reason: string) => withdrawGoodsReceiptReview(id!, reason),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success(`${updated.id} 已退回複核，可修改布卷明細後重新複核`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveRollsMutation = useMutation({
    mutationFn: () => updateGoodsReceiptRolls(id!, rolls),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success('布卷明細已儲存')
    },
  })

  /** 勾選「已人工複核」即自動儲存布卷明細（連同這張表上還沒存的其他修改），不必再按儲存 */
  const autoSaveRollsMutation = useMutation({
    mutationFn: (next: GoodsReceiptRoll[]) => updateGoodsReceiptRolls(id!, next),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success('已自動儲存')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const savePledgedQtyMutation = useMutation({
    mutationFn: () => updateGoodsReceiptPledgedQty(id!, pledgedQty.trim() === '' ? undefined : Number(pledgedQty)),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success('投胚量已儲存')
    },
  })

  const savePurposeMutation = useMutation({
    mutationFn: (purpose: GoodsReceipt['purpose']) => updateGoodsReceiptPurpose(id!, purpose),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success('用途已儲存')
    },
  })

  const saveVendorInfoMutation = useMutation({
    mutationFn: () =>
      updateGoodsReceiptVendorInfo(id!, {
        vendorId: vendorId || undefined,
        vendorShipmentNo: vendorShipmentNo || undefined,
        vendorShipDate: vendorShipDate || undefined,
        receiptAttachmentName,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] })
      toast.success('廠商資訊已儲存')
    },
  })

  const statusMutation = useMutation({
    /** 確認複核：先把畫面上的布卷明細存起來再複核，不必另外按儲存；完成入庫仍是獨立的第二步 */
    mutationFn: async (status: '已複核' | '已完成') => {
      if (status === '已複核') await updateGoodsReceiptRolls(id!, rolls)
      return setGoodsReceiptStatus(id!, status)
    },
    onSuccess: async (updated) => {
      // 入庫確認為「已完成」時會一併建立表7條碼、併入表8出貨單草稿、回頭結案表2訂購單／表1實際入庫對照，須一併刷新
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['goodsReceipts'] }),
        queryClient.invalidateQueries({ queryKey: ['fabricLabels'] }),
        queryClient.invalidateQueries({ queryKey: ['shippingOrders'] }),
        queryClient.invalidateQueries({ queryKey: ['purchaseOrders'] }),
        queryClient.invalidateQueries({ queryKey: ['packingNotices'] }),
        queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
      ])
      toast.success(`${updated.id} 已變更為「${updated.status}」`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (!receipt) {
    return (
      <div className="text-sm text-muted-foreground">
        找不到單號 {id} 的入庫單。
        <button className="ml-2 text-brand underline" onClick={() => navigate('/goods-receipt')}>
          返回列表
        </button>
      </div>
    )
  }

  const operator = getAccount(receipt.operatorAccountId)
  const vendor = receipt.vendorId ? getVendor(receipt.vendorId) : undefined
  // 上游單據（表2／表4／表5）上的廠商：建單時已帶入，這裡用來提示來源與是否被手動改過
  const sourceVendorId = receiptSourceVendorId(receipt)
  const sourceVendor = sourceVendorId ? getVendor(sourceVendorId) : undefined
  /**
   * 關聯單據：優先用入庫單記錄的實際單號（成品訂單／胚布訂單／染單／二次加工單），
   * 這樣才分得出委外加工路徑的兩個觸發點（表4染單結案 vs. 表5二次加工單結案）；
   * 舊資料沒有關聯單號時，才退回以主號＋來源類型反推。
   */
  const RELATED_DOC_PATH: Record<NonNullable<GoodsReceipt['relatedDocType']>, string> = {
    成品訂單: 'purchase-order',
    胚布訂單: 'purchase-order',
    染單: 'dye-order',
    二次加工單: 'secondary-processing',
  }
  const relatedDoc = receipt.relatedDocId
    ? [...purchaseOrders, ...dyeOrders, ...secondaryProcessingOrders].find((d) => d.id === receipt.relatedDocId)
    : receipt.source === '委外加工'
      ? dyeOrders.find((d) => d.parentId === receipt.parentId && d.status === '已完成')
      : receipt.source === '直採大貨-成品'
        ? purchaseOrders.find((p) => p.parentId === receipt.parentId && p.type === '成品')
        : purchaseOrders.find((p) => p.parentId === receipt.parentId && p.type === '胚布')
  const relatedDocType =
    receipt.relatedDocType ??
    (receipt.source === '委外加工' ? '染單' : receipt.source === '直採大貨-成品' ? '成品訂單' : '胚布訂單')
  const relatedDocPath = RELATED_DOC_PATH[relatedDocType]
  /**
   * 沿鏈回推的染單：關聯單據是二次加工單時，經其 dyeOrderId 轉一手；
   * 「實際入庫數量對照」即記錄於這張染單，故一併顯示，方便核對貼對了沒有。
   */
  const chainedDyeOrder =
    relatedDocType === '染單'
      ? dyeOrders.find((d) => d.id === receipt.relatedDocId)
      : relatedDocType === '二次加工單'
        ? (() => {
            const spo = secondaryProcessingOrders.find((o) => o.id === receipt.relatedDocId)
            return spo?.dyeOrderId ? dyeOrders.find((d) => d.id === spo.dyeOrderId) : undefined
          })()
        : undefined
  const totalLength = rolls.reduce((sum, r) => sum + r.length, 0)
  const totalMeter = rolls.reduce((sum, r) => sum + r.meter, 0)
  const shrinkage = goodsReceiptShrinkageRate(receipt)
  const receiptLabels = fabricLabels
    .filter((l) => l.receiptId === receipt.id)
    .sort((a, b) => a.rollCode.localeCompare(b.rollCode))
  const isOutsourced = receipt.source === '委外加工'
  const pendingReviewCount = rolls.filter((r) => r.ocrConfidence === '低' && !r.reviewed).length
  const missingPalletCount = rolls.filter((r) => !r.storagePalletNo?.trim()).length
  const allPalletSelected = rolls.length > 0 && palletSelected.size === rolls.length
  const togglePalletRow = (index: number, on: boolean) =>
    setPalletSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(index)
      else next.delete(index)
      return next
    })
  /** 依對應表1明細勾選：同一品名／顏色的布卷通常放同一板；空字串代表「依數量自動配額」的列 */
  const selectRowsBySourceItem = (sourceItemId: string) =>
    setPalletSelected(new Set(rolls.flatMap((r, i) => ((r.sourceItemId ?? '') === sourceItemId ? [i] : []))))
  const applyPallet = () => {
    const value = palletInput.trim()
    if (!value) return toast.error('請先輸入倉儲版號')
    if (palletSelected.size === 0) return toast.error('請先勾選要套用的布卷')
    const replaced = rolls.filter((r, i) => palletSelected.has(i) && r.storagePalletNo?.trim() && r.storagePalletNo.trim() !== value).length
    setRolls((prev) => prev.map((r, i) => (palletSelected.has(i) ? { ...r, storagePalletNo: value } : r)))
    toast.success(
      `已將 ${palletSelected.size} 卷的倉儲版號設為 ${value}${replaced > 0 ? `（其中 ${replaced} 卷原本是其他版號）` : ''}；記得儲存布卷明細`,
    )
    setPalletSelected(new Set())
  }

  function updateRoll(index: number, patch: Partial<GoodsReceiptRoll>) {
    setRolls((prev) =>
      prev.map((r, i) => {
        if (i !== index) return r
        const next = { ...r, ...patch }
        if (patch.length !== undefined) next.meter = Number(yardToMeter(next.length).toFixed(1))
        return next
      }),
    )
  }

  return (
    <div>
      <Link to="/goods-receipt" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink">
        <ArrowLeft className="h-4 w-4" /> 返回入庫單列表
      </Link>

      <PageHeader
        title={receipt.id}
        formCode="表6"
        description={
          <>
            來源包裝通知單：
            <Link to={`/packing-notice/${receipt.parentId}`} className="text-brand-dark underline">
              {receipt.parentId}
            </Link>
          </>
        }
        actions={
          <>
            <StatusBadge status={receipt.status} className="text-sm" />
            {/*
              入庫單本身為內部驗收存查；表7標籤實務上是整張入庫單一次印完（10捲即10張），
              故第二個列印輸出直接把本單產生的布卷標籤全部依序送出，在連續標籤紙上一張接一張印（決策141）。
            */}
            <PrintActions
              sheets={[
                { key: 'doc', label: '列印入庫單', sheet: <GoodsReceiptPrint receipt={receipt} /> },
                ...(receiptLabels.length > 0
                  ? [
                      {
                        key: 'labels',
                        label: `列印布卷標籤（${receiptLabels.length} 張）`,
                        sheet: <FabricLabelSheets labels={receiptLabels} />,
                      },
                    ]
                  : []),
              ]}
            />
            {receipt.status === '草稿' && canReview && (
              <Button
                size="sm"
                className="bg-brand hover:bg-brand-dark"
                disabled={statusMutation.isPending || rolls.length === 0 || pendingReviewCount > 0}
                onClick={() => statusMutation.mutate('已複核')}
              >
                確認複核
              </Button>
            )}
            {receipt.status === '已複核' && canWithdraw && (
              <WithdrawDraftButton
                label="退回複核"
                pending={withdrawMutation.isPending}
                description="單據會回到草稿，可重新修改布卷明細、投胚量與廠商資訊後再複核。標記完成入庫之後即不可退回——入庫會產生布卷與條碼標籤並併入表8 出貨單，退回不會讓那些一併消失。"
                onConfirm={(reason) => withdrawMutation.mutate(reason)}
              />
            )}
            {receipt.status === '已複核' && canConfirm && (
              <Button size="sm" className="bg-brand hover:bg-brand-dark" disabled={statusMutation.isPending} onClick={() => statusMutation.mutate('已完成')}>
                標記完成入庫
              </Button>
            )}
          </>
        }
      />

      <ReadOnlyNotice doc="表6" />

      <WithdrawalNotes entries={receipt.withdrawals} label="退回複核紀錄" />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">單頭資訊</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailGrid>
            <DetailField label="觸發來源" value={receipt.source} />
            <DetailField
              label={`關聯單據：${relatedDocType}${relatedDocType === '成品訂單' || relatedDocType === '胚布訂單' ? '（入庫確認後一併結案）' : '（上游已完成，入庫為伴隨動作）'}`}
              value={
                relatedDoc ? (
                  <Link to={`/${relatedDocPath}/${relatedDoc.id}`} className="text-brand-dark underline">
                    {relatedDoc.id}
                  </Link>
                ) : (
                  '-'
                )
              }
            />
            {isOutsourced && chainedDyeOrder && relatedDocType === '二次加工單' && (
              <DetailField
                label="所屬染單（沿鏈回推）"
                value={
                  <Link to={`/dye-order/${chainedDyeOrder.id}`} className="text-brand-dark underline">
                    {chainedDyeOrder.id}
                  </Link>
                }
              />
            )}
            <DetailField label="入庫日" value={formatDate(receipt.receiptDate)} />
            <DetailField label="倉管人員" value={operator?.name} />
            {/* 決策117：改記並列印操作帳號姓名，不再依角色推導部門——一個帳號可掛多個角色，推導不出唯一答案 */}
            <DetailField label="入倉部門" value={operator?.name ?? '-'} />
            <DetailField label="廠商名稱" value={vendor?.name ?? '-'} />
            <DetailField label="廠商出貨單號（OCR）" value={receipt.vendorShipmentNo || '-'} />
            <DetailField label="出貨日期（OCR）" value={formatDate(receipt.vendorShipDate)} />
            <DetailField label="布卷總數" value={`${rolls.length} 卷`} />
            <DetailField
              label="長度合計"
              // 兩者皆為收據上的實測加總（非換算），故不合併；建單基準排前面
              value={
                itemUnit === 'Meter'
                  ? `${formatNumber(totalMeter, 1)} Meter ／ ${formatNumber(totalLength, 0)} Yard`
                  : `${formatNumber(totalLength, 0)} Yard ／ ${formatNumber(totalMeter, 1)} Meter`
              }
            />
            {isOutsourced && (
              <DetailField label="縮率" value={shrinkage !== null ? formatPercent(shrinkage) : '待填投胚量後計算'} />
            )}
            <DetailField
              label="用途"
              value={
                editable ? (
                  // 改動先留在本地草稿，按儲存才寫入；未儲存則維持原值
                  <div className="flex flex-wrap items-center gap-2">
                  <select
                    className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                    value={purposeDraft}
                    onChange={(e) => setPurposeDraft(e.target.value)}
                  >
                    <option value="">請選擇</option>
                    {GOODS_RECEIPT_PURPOSES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={savePurposeMutation.isPending || purposeDraft === (receipt.purpose ?? '')}
                    onClick={() => savePurposeMutation.mutate((purposeDraft || undefined) as GoodsReceipt['purpose'])}
                  >
                    儲存用途
                  </Button>
                  </div>
                ) : (
                  (receipt.purpose ?? '-')
                )
              }
            />
          </DetailGrid>
        </CardContent>
      </Card>

      {editable && (
        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">廠商資訊與原始收據附件</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">廠商名稱</label>
                <Select value={vendorId} onValueChange={setVendorId}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="請選擇廠商" />
                  </SelectTrigger>
                  <SelectContent>
                    {vendors.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        {v.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {sourceVendor && (
                  <p className="text-xs text-muted-foreground">
                    {vendorId === sourceVendor.id ? (
                      <>由{receipt.relatedDocType} {receipt.relatedDocId} 帶入，可手動修改</>
                    ) : (
                      <>
                        已手動修改（{receipt.relatedDocType}上為 {sourceVendor.name}）
                        <button type="button" className="ml-1 text-brand underline" onClick={() => setVendorId(sourceVendor.id)}>
                          還原
                        </button>
                      </>
                    )}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">廠商出貨單號（OCR）</label>
                <Input value={vendorShipmentNo} onChange={(e) => setVendorShipmentNo(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">出貨日期（OCR）</label>
                <Input type="date" value={vendorShipDate} onChange={(e) => setVendorShipDate(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">原始收據附件（掃描檔）</label>
                <input
                  type="file"
                  className="block w-full text-sm text-muted-foreground file:mr-2 file:rounded-md file:border file:border-input file:bg-background file:px-2 file:py-1 file:text-sm"
                  onChange={(e) => setReceiptAttachmentName(e.target.files?.[0]?.name)}
                />
                {receiptAttachmentName && <p className="text-xs text-muted-foreground">已選檔案：{receiptAttachmentName}</p>}
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              <Button type="button" variant="outline" size="sm" disabled={saveVendorInfoMutation.isPending} onClick={() => saveVendorInfoMutation.mutate()}>
                儲存廠商資訊
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {isOutsourced && (
        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">投胚量（縮率計算基準）</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-xs text-muted-foreground">
              縮率＝（投胚量－本次入庫總碼數）÷投胚量。優先取 OCR 辨識廠商單據標示值，若無則取染單「使用胚布」的成品數量，此處為人工覆核／輸入介面。
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">投胚量（Yard）</label>
                <Input
                  type="number"
                  step="1"
                  value={pledgedQty}
                  onChange={(e) => setPledgedQty(e.target.value)}
                  className="w-40"
                  disabled={!editable}
                />
              </div>
              {editable && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={savePledgedQtyMutation.isPending}
                  onClick={() => savePledgedQtyMutation.mutate()}
                >
                  儲存投胚量
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <Card className="mt-4">
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-base">布卷明細（OCR 辨識結果，信心度低者建議人工複核）</CardTitle>
            {pendingReviewCount > 0 && (
              <p className="mt-1 text-xs text-warning">{pendingReviewCount} 個欄位待人工複核</p>
            )}
            {missingPalletCount > 0 && (
              <p className="mt-1 text-xs text-destructive">{missingPalletCount} 卷未填倉儲版號（必填，複核前須填齊）</p>
            )}
          </div>
          {editable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setRolls((prev) => [
                  ...prev,
                  { rollNo: String(prev.length + 1), batchCode: '', storagePalletNo: '', length: 0, meter: 0, weight: 0, ocrConfidence: '人工輸入', reviewed: true },
                ])
              }
            >
              <Plus className="mr-1 h-4 w-4" /> 新增布卷
            </Button>
          )}
        </CardHeader>
        <CardContent className="px-0">
          {/*
            批次指定倉儲版號（2026/12/14）：一次入庫很多捲時，勾選要放同一板的布卷（可全選、或依對應表1明細勾選），
            輸入版號一次套用；個別布卷仍可在下方表格直接改。套用只改畫面，按「儲存布卷明細」或複核時才寫入
          */}
          {editable && rolls.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2 border-y border-border bg-muted/40 px-4 py-2 text-sm">
              <span className="font-medium">批次指定倉儲版號</span>
              <select
                className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                value=""
                onChange={(e) => {
                  if (e.target.value === '__all') setPalletSelected(new Set(rolls.map((_, i) => i)))
                  else if (e.target.value === '__missing')
                    setPalletSelected(new Set(rolls.flatMap((r, i) => (r.storagePalletNo?.trim() ? [] : [i]))))
                  else if (e.target.value === '__none') setPalletSelected(new Set())
                  else selectRowsBySourceItem(e.target.value === '__auto' ? '' : e.target.value)
                }}
              >
                <option value="">快速勾選…</option>
                <option value="__all">全部布卷</option>
                <option value="__missing">尚未填版號的布卷</option>
                {sourceItems.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.roricaProductName}
                    {productBranchSuffix(item.productId)}／{item.color}
                  </option>
                ))}
                {rolls.some((r) => !r.sourceItemId) && <option value="__auto">依數量自動配額的布卷</option>}
                <option value="__none">取消勾選</option>
              </select>
              <Input
                className="w-36"
                placeholder="倉儲版號"
                value={palletInput}
                onChange={(e) => setPalletInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applyPallet()
                }}
              />
              <Button type="button" size="sm" variant="outline" disabled={palletSelected.size === 0} onClick={applyPallet}>
                套用到勾選的 {palletSelected.size} 卷
              </Button>
            </div>
          )}
          <div className="overflow-x-auto">
            <Table className="min-w-[44rem]">
              <TableHeader>
                <TableRow>
                  {editable && (
                    <TableHead className="w-10">
                      <input
                        type="checkbox"
                        className="h-4 w-4"
                        aria-label="全選布卷"
                        checked={allPalletSelected}
                        onChange={(e) => setPalletSelected(e.target.checked ? new Set(rolls.map((_, i) => i)) : new Set())}
                      />
                    </TableHead>
                  )}
                  <TableHead>疋號</TableHead>
                  <TableHead>對應表1明細</TableHead>
                  <TableHead>批號</TableHead>
                  <TableHead>
                    倉儲版號<span className="ml-0.5 text-destructive">*</span>
                  </TableHead>
                  <TableHead className="text-right">
                    碼數 (Y)
                    {itemUnit === 'Yard' && <span className="ml-1 text-xs font-normal text-muted-foreground">建單基準</span>}
                  </TableHead>
                  <TableHead className="text-right">
                    米數 (M)
                    {itemUnit === 'Meter' && <span className="ml-1 text-xs font-normal text-muted-foreground">建單基準</span>}
                  </TableHead>
                  <TableHead className="text-right">重量 (KG)</TableHead>
                  <TableHead>OCR 辨識信心度</TableHead>
                  <TableHead>已人工複核</TableHead>
                  {editable && <TableHead className="w-10" />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rolls.map((roll, index) =>
                  editable ? (
                    <TableRow key={index}>
                      <TableCell className="w-10">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          aria-label={`勾選疋號 ${roll.rollNo}`}
                          checked={palletSelected.has(index)}
                          onChange={(e) => togglePalletRow(index, e.target.checked)}
                        />
                      </TableCell>
                      <TableCell>{roll.rollNo}</TableCell>
                      {/* 對應的表1明細列決定這一卷入庫後產生的條碼要掛哪個品名／顏色／規格分支；
                          留白時系統依明細順序與數量自動配額 */}
                      <TableCell>
                        <select
                          className="h-9 max-w-48 rounded-md border border-input bg-background px-2 text-sm"
                          value={roll.sourceItemId ?? ''}
                          onChange={(e) => updateRoll(index, { sourceItemId: e.target.value || undefined })}
                        >
                          <option value="">（依數量自動配額）</option>
                          {sourceItems.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.roricaProductName}
                              {productBranchSuffix(item.productId)}／{item.color}
                            </option>
                          ))}
                        </select>
                      </TableCell>
                      <TableCell>
                        <Input
                          className="w-28"
                          placeholder="如 批3 P017"
                          value={roll.batchCode ?? ''}
                          onChange={(e) => updateRoll(index, { batchCode: e.target.value })}
                        />
                      </TableCell>
                      {/* 倉儲版號：必填，空白時紅框提示；不印在實體標籤上 */}
                      <TableCell>
                        <Input
                          className={cn('w-28', !roll.storagePalletNo?.trim() && 'border-destructive')}
                          placeholder="必填"
                          value={roll.storagePalletNo ?? ''}
                          onChange={(e) => updateRoll(index, { storagePalletNo: e.target.value })}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <Input
                          type="number"
                          className="ml-auto w-24 text-right"
                          value={roll.length}
                          onChange={(e) => updateRoll(index, { length: Number(e.target.value) })}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <Input
                          type="number"
                          step="0.1"
                          className="ml-auto w-24 text-right"
                          value={roll.meter}
                          onChange={(e) => updateRoll(index, { meter: Number(e.target.value) })}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <Input
                          type="number"
                          step="0.1"
                          className="ml-auto w-24 text-right"
                          value={roll.weight}
                          onChange={(e) => updateRoll(index, { weight: Number(e.target.value) })}
                        />
                      </TableCell>
                      <TableCell>
                        <select
                          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                          value={roll.ocrConfidence}
                          onChange={(e) => updateRoll(index, { ocrConfidence: e.target.value as GoodsReceiptRoll['ocrConfidence'] })}
                        >
                          {CONFIDENCE_OPTIONS.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </TableCell>
                      <TableCell>
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={roll.reviewed ?? false}
                          disabled={roll.ocrConfidence !== '低'}
                          onChange={(e) => {
                            const reviewed = e.target.checked
                            updateRoll(index, { reviewed })
                            autoSaveRollsMutation.mutate(rolls.map((r, i) => (i === index ? { ...r, reviewed } : r)))
                          }}
                        />
                      </TableCell>
                      <TableCell>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="text-destructive hover:text-destructive"
                          onClick={() => {
                            setRolls((prev) => prev.filter((_, i) => i !== index))
                            // 勾選以列索引記，刪列後索引會位移，直接清掉免得勾到別列
                            setPalletSelected(new Set())
                          }}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ) : (
                    <TableRow key={index}>
                      <TableCell>{roll.rollNo}</TableCell>
                      <TableCell>
                        {(() => {
                          const item = sourceItems.find((i) => i.id === roll.sourceItemId)
                          return item
                            ? `${item.roricaProductName}${productBranchSuffix(item.productId)}／${item.color}`
                            : '依數量自動配額'
                        })()}
                      </TableCell>
                      <TableCell>{roll.batchCode || '-'}</TableCell>
                      <TableCell>{roll.storagePalletNo?.trim() || <span className="text-destructive">未填</span>}</TableCell>
                      <TableCell className="text-right">{formatNumber(roll.length, 0)}</TableCell>
                      <TableCell className="text-right">{formatNumber(roll.meter, 1)}</TableCell>
                      <TableCell className="text-right">{formatNumber(roll.weight, 1)}</TableCell>
                      <TableCell className={cn('font-medium', CONFIDENCE_CLASS[roll.ocrConfidence])}>
                        {roll.ocrConfidence}
                        {roll.ocrConfidence === '低' && !roll.reviewed && (
                          <span className="ml-1 text-xs text-muted-foreground">（待人工複核）</span>
                        )}
                      </TableCell>
                      <TableCell>{roll.ocrConfidence === '低' ? (roll.reviewed ? '已複核' : '未複核') : '-'}</TableCell>
                    </TableRow>
                  ),
                )}
              </TableBody>
            </Table>
          </div>
          {editable && (
            <div className="mt-3 flex justify-end px-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saveRollsMutation.isPending}
                onClick={() => saveRollsMutation.mutate()}
              >
                儲存布卷明細
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, Combine, Scissors, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/shared/PageHeader'
import { DetailField, DetailGrid } from '@/components/shared/DetailField'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { Barcode } from '@/components/print/Barcode'
import { PrintActions } from '@/components/print/PrintActions'
import { FabricLabelPrint } from './FabricLabelPrint'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/mocks/api'
import { productBranchLabel, productBranchSuffix } from '@/mocks/data'
import { DigitalColorDetail } from '@/components/shared/ColorSwatch'
import { digitalColorFor } from '@/lib/digital-color'
import {
  deleteFabricLabel,
  isMergeableRoll,
  markFabricLabelDefective,
  mergeFabricLabels,
  splitFabricLabel,
  updateFabricLabel,
  type FabricLabelInput,
} from '@/mocks/mutations'
import { DeleteMasterButton } from '@/components/shared/DeleteMasterButton'
import { ReadOnlyNotice } from '@/components/shared/ReadOnlyNotice'
import { useCurrentAccount } from '@/lib/current-account-context'
import { formatDate } from '@/lib/dates'
import { formatNumber, inchToCm } from '@/lib/units'
import { rollLengthText } from '@/components/shared/BasisQty'
import { rollDisplayStatus } from '@/lib/inventory'

/** 長度以該捲實際量測的單位為主值，另一單位為換算值（見 rollLengthText） */
const dualUnitLength = rollLengthText

export function FabricLabelDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const permissions = useCurrentAccount()
  // 表7 的動作（列印標籤／分割／標記瑕疵）看單據權限；編輯與刪除屬布卷主檔維護，看主檔權限——與寫入端同一把尺
  const canPrint = permissions.can('表7', '列印標籤')
  const canSplit = permissions.can('表7', '分割布卷')
  const canMerge = permissions.can('表7', '合併布卷')
  const canMarkDefect = permissions.can('表7', '標記瑕疵')
  const canMaintainRoll = permissions.canMaintain('布卷')
  const { data = [] } = useQuery({ queryKey: ['fabricLabels'], queryFn: api.fabricLabels })
  const { data: products = [] } = useQuery({ queryKey: ['products'], queryFn: api.products })
  const label = data.find((l) => l.id === id)

  const [splitOpen, setSplitOpen] = useState(false)
  const [splitLength, setSplitLength] = useState('')
  // 損耗（決策165）：分割／合併時裁掉的長度，預設 0
  const [splitLoss, setSplitLoss] = useState('0')
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeIds, setMergeIds] = useState<string[]>([])
  const [mergeLoss, setMergeLoss] = useState('0')
  const [defectOpen, setDefectOpen] = useState(false)
  const [defectNote, setDefectNote] = useState('')
  // 布卷資料的可編輯欄位另開視窗：條碼編號與來源入庫單不可改（已印在實體標籤上、被單據引用）
  const [editOpen, setEditOpen] = useState(false)
  const [editDraft, setEditDraft] = useState<FabricLabelInput | null>(null)

  const splitMutation = useMutation({
    mutationFn: (length: number) => splitFabricLabel(id!, length, Number(splitLoss) || 0),
    onSuccess: async (newLabels) => {
      await queryClient.invalidateQueries({ queryKey: ['fabricLabels'] })
      toast.success(`原布卷已終止，已產生新條碼 ${newLabels.map((l) => l.rollCode).join('、')}`)
      setSplitOpen(false)
      setSplitLength('')
      setSplitLoss('0')
      navigate(`/fabric-label/${newLabels[0].id}`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const mergeMutation = useMutation({
    // 目前這捲排第一：新條碼沿用它的前綴
    mutationFn: () => mergeFabricLabels([id!, ...mergeIds], Number(mergeLoss) || 0),
    onSuccess: async (merged) => {
      await queryClient.invalidateQueries({ queryKey: ['fabricLabels'] })
      toast.success(`原布卷已終止，已產生合併後新條碼 ${merged.rollCode}`)
      setMergeOpen(false)
      setMergeIds([])
      setMergeLoss('0')
      navigate(`/fabric-label/${merged.id}`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const editMutation = useMutation({
    mutationFn: () => updateFabricLabel(id!, editDraft!),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: ['fabricLabels'] })
      toast.success(`${updated.rollCode} 布卷資料已更新`)
      setEditOpen(false)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const deleteMutation = useMutation({
    mutationFn: () => deleteFabricLabel(id!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['fabricLabels'] })
      toast.success('布卷資料已刪除')
      navigate('/fabric-label')
    },
    // 已被預留／出貨／異常單引用時由 mutation 層擋下，錯誤訊息含引用的單號
    onError: (error: Error) => toast.error(error.message),
  })

  const defectMutation = useMutation({
    mutationFn: (note: string) => markFabricLabelDefective(id!, note),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: ['fabricLabels'] })
      toast.success(`${updated.rollCode} 已標記為瑕疵／報廢，不再供任何訂單挑選`)
      setDefectOpen(false)
      setDefectNote('')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  // 布卷不另存電腦色號，預覽色一律取自商品主檔（入庫時未記染整廠，故取該色最近一次的紀錄）
  const colorRecord = label
    ? digitalColorFor(
        products.find((p) => p.id === label.productId),
        label.color,
      )
    : undefined

  // 合併對象：同產品分支、同顏色、同單位、「在庫」的其他布卷
  const mergeCandidates = label ? data.filter((l) => l.id !== label.id && !l.reservedFor && isMergeableRoll(label, l)) : []
  const mergeTotal =
    (label?.length ?? 0) + mergeCandidates.filter((l) => mergeIds.includes(l.id)).reduce((s, l) => s + l.length, 0)
  // 損耗可修正的布卷：由分割或合併產生者
  const hasLoss = !!label && (!!label.splitFromRollCode || (label.mergedFromRollCodes?.length ?? 0) > 0)

  if (!label) {
    return (
      <div className="text-sm text-muted-foreground">
        找不到條碼 {id} 的入庫條碼標籤。
        <button className="ml-2 text-brand underline" onClick={() => navigate('/fabric-label')}>
          返回列表
        </button>
      </div>
    )
  }

  return (
    <div>
      <Link
        to="/fabric-label"
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink print:hidden"
      >
        <ArrowLeft className="h-4 w-4" /> 返回布卷資料列表
      </Link>

      <PageHeader
        title={label.rollCode}
        formCode="表7"
        description={
          <>
            來源入庫單：
            <Link to={`/goods-receipt/${label.receiptId}`} className="text-brand-dark underline">
              {label.receiptId}
            </Link>
          </>
        }
        actions={
          <>
            <StatusBadge status={rollDisplayStatus(label)} className="text-sm print:hidden" />
            {label.reservedFor && label.status === '在庫' && (
              <span className="text-xs text-muted-foreground print:hidden">預留給 {label.reservedFor}</span>
            )}
            {canPrint && (
              <PrintActions sheets={[{ key: 'label', label: '列印標籤', sheet: <FabricLabelPrint label={label} /> }]} />
            )}
            {/* 預留中的布卷不可分割／合併（決策170）：預留記的是這個條碼 */}
            {label.status === '在庫' && !label.reservedFor && label.length > 0 && canSplit && (
              <Button size="sm" variant="outline" className="print:hidden" onClick={() => setSplitOpen(true)}>
                <Scissors className="mr-1 h-4 w-4" /> 分割布卷
              </Button>
            )}
            {label.status === '在庫' && !label.reservedFor && label.length > 0 && canMerge && (
              <Button size="sm" variant="outline" className="print:hidden" onClick={() => setMergeOpen(true)}>
                <Combine className="mr-1 h-4 w-4" /> 合併布卷
              </Button>
            )}
            {canMaintainRoll && (
              <Button
                size="sm"
                variant="outline"
                className="print:hidden"
                onClick={() => {
                  setEditDraft({
                    // 舊資料若沒有產品連結，以品名找回主檔；仍找不到就留空，逼使用者從主檔選
                    productId: label.productId ?? products.find((p) => p.productName === label.productName)?.id ?? '',
                    color: label.color,
                    batchCode: label.batchCode,
                    storagePalletNo: label.storagePalletNo,
                    length: label.length,
                    lengthChangeReason: '',
                    lossLength: hasLoss ? (label.lossLength ?? 0) : undefined,
                  })
                  setEditOpen(true)
                }}
              >
                <Pencil className="mr-1 h-4 w-4" /> 編輯布卷資料
              </Button>
            )}
            {canMaintainRoll && (
              <span className="print:hidden">
                <DeleteMasterButton
                  label="布卷"
                  name={label.rollCode}
                  pending={deleteMutation.isPending}
                  onConfirm={() => deleteMutation.mutate()}
                />
              </span>
            )}
            {/* 瑕疵／報廢為布卷的另一個終態；已完成或已終止的布卷不再開放標記 */}
            {label.status === '在庫' && canMarkDefect && (
              <Button size="sm" variant="outline" className="print:hidden" onClick={() => setDefectOpen(true)}>
                <AlertTriangle className="mr-1 h-4 w-4" /> 標記瑕疵／報廢
              </Button>
            )}
          </>
        }
      />

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>編輯布卷 {label.rollCode}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            條碼編號與來源入庫單不可修改：條碼已印在實體標籤上並被出貨明細引用。長度更動會寫入長度異動紀錄。
            皇加品名從商品資料主檔選擇，成分與幅寬隨之帶入，不另外手填。
          </p>
          {editDraft && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label>皇加品名（商品資料主檔的產品分支）</Label>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  value={editDraft.productId}
                  onChange={(e) => setEditDraft({ ...editDraft, productId: e.target.value })}
                >
                  <option value="">請選擇</option>
                  {[...products]
                    .sort((a, b) => a.productName.localeCompare(b.productName) || a.sortNo.localeCompare(b.sortNo))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {productBranchLabel(p)}（產品編號 {p.productCode}）
                      </option>
                    ))}
                </select>
                {editDraft.productId && editDraft.productId !== label.productId && (
                  <p className="text-xs text-warning">
                    改掛到別的產品分支：已被預留、出貨或異常單用到的布卷不可改。條碼編號不會跟著變。
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>顏色</Label>
                <Input
                  list="roll-color-options"
                  value={editDraft.color}
                  onChange={(e) => setEditDraft({ ...editDraft, color: e.target.value })}
                />
                {/* 建議值取自該產品的歷史色號，仍可輸入主檔沒有的顏色（新色尚未打色時） */}
                <datalist id="roll-color-options">
                  {products
                    .find((p) => p.id === editDraft.productId)
                    ?.colors.map((c) => (
                      <option key={`${c.color}-${c.dyeVendorId}`} value={c.color} />
                    ))}
                </datalist>
              </div>
              <div className="space-y-1.5">
                <Label>成分（主檔帶入）</Label>
                <Input value={products.find((p) => p.id === editDraft.productId)?.material ?? ''} disabled />
              </div>
              <div className="space-y-1.5">
                <Label>批號</Label>
                <Input
                  value={editDraft.batchCode ?? ''}
                  onChange={(e) => setEditDraft({ ...editDraft, batchCode: e.target.value })}
                  placeholder="非必填"
                />
              </div>
              {/* 倉儲版號（2026/12/14）：只在系統內查詢用，不印在實體標籤上 */}
              <div className="space-y-1.5">
                <Label>倉儲版號</Label>
                <Input
                  value={editDraft.storagePalletNo ?? ''}
                  onChange={(e) => setEditDraft({ ...editDraft, storagePalletNo: e.target.value })}
                  placeholder="非必填，不印在標籤上"
                />
              </div>
              <div className="space-y-1.5">
                <Label>幅寬（主檔帶入）</Label>
                <Input
                  value={(() => {
                    const p = products.find((x) => x.id === editDraft.productId)
                    return p ? (p.widthSpec ?? `${p.width}"`) : ''
                  })()}
                  disabled
                />
              </div>
              <div className="space-y-1.5">
                <Label>長度（{label.unit}）</Label>
                <Input
                  type="number"
                  step="0.1"
                  min="0"
                  value={editDraft.length}
                  onChange={(e) => setEditDraft({ ...editDraft, length: Number(e.target.value) || 0 })}
                />
              </div>
              {hasLoss && (
                <div className="space-y-1.5">
                  <Label>損耗長度（{label.unit}）</Label>
                  <Input
                    type="number"
                    step="0.1"
                    min="0"
                    value={editDraft.lossLength ?? 0}
                    onChange={(e) => {
                      const loss = Number(e.target.value) || 0
                      // 修正損耗＝長度反向跟著變：多記 1 碼損耗，這捲就少 1 碼；仍可再手動調長度
                      const length = Number((label.length - (loss - (label.lossLength ?? 0))).toFixed(2))
                      setEditDraft({ ...editDraft, lossLength: loss, length: Math.max(0, length) })
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    {label.mergedFromRollCodes?.length ? '合併' : '分割'}時記錄的損耗；修改後長度自動反向調整
                  </p>
                </div>
              )}
              {editDraft.length !== label.length && (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>長度更正原因</Label>
                  <Input
                    value={editDraft.lengthChangeReason ?? ''}
                    onChange={(e) => setEditDraft({ ...editDraft, lengthChangeReason: e.target.value })}
                    placeholder="例：入庫登打錯誤，依實際量測更正"
                  />
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-brand hover:bg-brand-dark"
              disabled={editMutation.isPending || !editDraft?.productId}
              onClick={() => editMutation.mutate()}
            >
              儲存布卷資料
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={splitOpen} onOpenChange={setSplitOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>分割布卷 {label.rollCode}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            分割後原條碼 {label.rollCode}{' '}
            將標記為「已終止」，不可再用於出貨；系統會產生兩張新條碼，流水號接續本入庫單目前最大可用流水號。
          </p>
          <div className="space-y-1.5">
            <Label>
              第一捲分割長度（{label.unit}，原長度 {label.length} {label.unit}）
            </Label>
            <Input
              type="number"
              step="0.1"
              value={splitLength}
              onChange={(e) => setSplitLength(e.target.value)}
              placeholder={`請輸入小於 ${label.length} 的長度`}
            />
          </div>
          <div className="space-y-1.5">
            <Label>損耗計算（{label.unit}，裁切損耗，預設 0）</Label>
            <Input type="number" step="0.1" min="0" value={splitLoss} onChange={(e) => setSplitLoss(e.target.value)} />
          </div>
          {splitLength && Number(splitLength) > 0 && (
            <p className="text-xs text-muted-foreground">
              {Number(splitLength) + (Number(splitLoss) || 0) < label.length
                ? `第二捲將自動產生，長度為 ${(label.length - Number(splitLength) - (Number(splitLoss) || 0)).toFixed(1)} ${label.unit}（原長度－第一捲－損耗）`
                : '第一捲＋損耗需小於原長度'}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSplitOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-brand hover:bg-brand-dark"
              disabled={splitMutation.isPending || !splitLength}
              onClick={() => splitMutation.mutate(Number(splitLength))}
            >
              {splitMutation.isPending ? '分割中...' : '確認分割'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={mergeOpen} onOpenChange={setMergeOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>合併布卷 {label.rollCode}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            合併後 {label.rollCode} 與勾選的布卷都會標記為「已終止」，原條碼捨棄、不可再用於出貨；系統產生一張新條碼。
            只列出同皇加品名、同顏色、同單位且為「在庫」的布卷；已被預留、出貨或異常單用到的布卷不可合併。
          </p>
          {mergeCandidates.length === 0 ? (
            <p className="rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground">
              沒有可與本捲合併的布卷。
            </p>
          ) : (
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border border-border p-2">
              {mergeCandidates.map((l) => (
                <label key={l.id} className="flex items-center gap-2 rounded px-2 py-1 text-sm hover:bg-accent">
                  <input
                    type="checkbox"
                    checked={mergeIds.includes(l.id)}
                    onChange={(e) =>
                      setMergeIds((prev) => (e.target.checked ? [...prev, l.id] : prev.filter((x) => x !== l.id)))
                    }
                  />
                  <span className="font-mono">{l.rollCode}</span>
                  <span className="text-muted-foreground">{dualUnitLength(l.length, l.unit)}</span>
                  {l.batchCode && <span className="text-xs text-muted-foreground">{l.batchCode}</span>}
                </label>
              ))}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>損耗計算（{label.unit}，接疋損耗，預設 0）</Label>
            <Input type="number" step="0.1" min="0" value={mergeLoss} onChange={(e) => setMergeLoss(e.target.value)} />
          </div>
          {mergeIds.length > 0 && (
            <p className="text-xs text-muted-foreground">
              新布卷長度＝{formatNumber(mergeTotal, 1)}（合計）－{formatNumber(Number(mergeLoss) || 0, 1)}（損耗）＝
              <strong className="text-ink">
                {formatNumber(mergeTotal - (Number(mergeLoss) || 0), 1)} {label.unit}
              </strong>
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setMergeOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-brand hover:bg-brand-dark"
              disabled={mergeMutation.isPending || mergeIds.length === 0}
              onClick={() => mergeMutation.mutate()}
            >
              {mergeMutation.isPending ? '合併中...' : `確認合併（${mergeIds.length + 1} 捲）`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={defectOpen} onOpenChange={setDefectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>標記瑕疵／報廢 {label.rollCode}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            標記後本捲進入終態，<strong>不可再被任何訂單挑選</strong>
            ：可用庫存查詢不再取用，出貨單明細若含本捲亦會被擋下。 此動作不可復原，長度與異動紀錄皆完整保留供追溯。
          </p>
          <div className="space-y-1.5">
            <Label>原因（選填）</Label>
            <Input
              value={defectNote}
              onChange={(e) => setDefectNote(e.target.value)}
              placeholder="如：色差過大、破洞、水漬"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDefectOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={defectMutation.isPending}
              onClick={() => defectMutation.mutate(defectNote)}
            >
              {defectMutation.isPending ? '標記中...' : '確認標記'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {label.status === '瑕疵／報廢' && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            本捲已於 {formatDate(label.defectedAt)} 標記為瑕疵／報廢
            {label.defectNote ? `（${label.defectNote}）` : ''}，不再供任何訂單挑選；紀錄保留供追溯。
          </span>
        </div>
      )}

      {/* 部分出貨後長度已變（決策166）：實體標籤印的還是舊長度，提醒重印、不強制 */}
      {label.status === '在庫' && (label.shipments?.length ?? 0) > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-ink-body print:hidden">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>
            本捲已出貨 {label.shipments!.length} 次，目前剩 {dualUnitLength(label.length, label.unit)}
            。實體標籤上印的長度已過時，建議重印標籤。
          </span>
        </div>
      )}

      <ReadOnlyNotice doc="表7" printable={false} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">標籤資訊</CardTitle>
          </CardHeader>
          <CardContent>
            <DetailGrid>
              <DetailField label="入庫條碼" value={label.rollCode} />
              <DetailField label="皇加品名" value={`${label.productName}${productBranchSuffix(label.productId)}`} />
              <DetailField label="成分" value={label.composition ?? '-'} />
              <DetailField label="顏色" value={label.color} />
              {/* 系統畫面以英吋為主並附註公分換算；下方實體標籤列印僅印英吋 */}
              <DetailField
                label="幅寬"
                value={`${label.widthSpec ?? `${label.width}"`}（≈ ${formatNumber(inchToCm(label.width), 1)} cm）`}
              />
              <DetailField label="批" value={label.batchCode ?? '-'} />
              <DetailField label="倉儲版號" value={label.storagePalletNo ?? '-'} />
              <DetailField label="長度（雙單位）" value={dualUnitLength(label.length, label.unit)} />
              <DetailField label="分割來源布卷" value={label.splitFromRollCode ?? '-'} />
              {label.mergedFromRollCodes && label.mergedFromRollCodes.length > 0 && (
                <DetailField label="合併來源布卷" value={label.mergedFromRollCodes.join('、')} />
              )}
              {label.mergedIntoRollCode && <DetailField label="已合併至" value={label.mergedIntoRollCode} />}
              {hasLoss && <DetailField label="損耗長度" value={dualUnitLength(label.lossLength ?? 0, label.unit)} />}
            </DetailGrid>
          </CardContent>
        </Card>

        {/* 電腦色號：唯讀，取自商品主檔此產品此顏色最近一次的歷史色號；要改請到商品主檔 */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-base">電腦色號</CardTitle>
            {label.productId && (
              <Link to={`/masters/products/${label.productId}`} className="text-xs text-brand-dark underline">
                前往商品主檔
              </Link>
            )}
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            <DigitalColorDetail digital={colorRecord?.digital} />
            <p className="text-muted-foreground">
              {colorRecord
                ? `取自商品主檔歷史色號 ${colorRecord.sampleCode}（${label.color}）。`
                : `商品主檔的「${label.color}」尚未登記電腦色號。`}
              色塊為螢幕示意，以實體色卡為準。
            </p>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2 print:hidden">
          <CardHeader>
            <CardTitle className="text-base">出貨紀錄</CardTitle>
          </CardHeader>
          <CardContent>
            {(label.shipments?.length ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground">尚無出貨紀錄。</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs text-muted-foreground">
                      <th className="py-1.5 pr-3 font-normal">出貨日期</th>
                      <th className="py-1.5 pr-3 font-normal">表8 出貨單</th>
                      <th className="py-1.5 pr-3 font-normal">表1 包裝通知單</th>
                      <th className="py-1.5 pr-3 text-right font-normal">本次出貨</th>
                      <th className="py-1.5 text-right font-normal">出貨後剩餘</th>
                    </tr>
                  </thead>
                  <tbody>
                    {label.shipments!.map((s, i) => (
                      <tr key={i} className="border-b border-border/60 last:border-0">
                        <td className="py-1.5 pr-3">{formatDate(s.at)}</td>
                        <td className="py-1.5 pr-3">
                          <Link to={`/shipping-order/${s.shippingOrderId}`} className="text-brand-dark underline">
                            {s.shippingOrderId}
                          </Link>
                        </td>
                        <td className="py-1.5 pr-3">
                          <Link to={`/packing-notice/${s.noticeId}`} className="text-brand-dark underline">
                            {s.noticeId}
                          </Link>
                        </td>
                        <td className="py-1.5 pr-3 text-right">{dualUnitLength(s.length, label.unit)}</td>
                        <td className="py-1.5 text-right">{dualUnitLength(s.afterLength, label.unit)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {label.lengthHistory && label.lengthHistory.length > 0 && (
          <Card className="lg:col-span-2 print:hidden">
            <CardHeader>
              <CardTitle className="text-base">長度異動紀錄</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                {label.lengthHistory.map((change, i) => (
                  <li key={i} className="flex flex-wrap items-center gap-2 text-ink-body">
                    <span className="text-muted-foreground">{formatDate(change.at)}</span>
                    <span>
                      {dualUnitLength(change.beforeLength, label.unit)} →{' '}
                      {dualUnitLength(change.afterLength, label.unit)}
                    </span>
                    <span className="text-muted-foreground">（{change.reason}）</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base print:hidden">
              實體標籤預覽（列印格式：上方條碼＋人讀碼／中段欄位資訊／下方再印一次條碼＋人讀碼）
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="mx-auto max-w-xs rounded-lg border-2 border-dashed border-border bg-surface-muted p-4 print:max-w-none print:border-none print:bg-white print:p-0">
              <div className="rounded-md border border-border bg-white p-4 shadow-sm print:shadow-none">
                {/* 上方條碼＋人讀碼 */}
                <div className="h-10">
                  {/* 實際可掃描的 Code 128 條碼，與列印標籤同一組編碼 */}
                  <Barcode value={label.rollCode} height={10} />
                </div>
                <div className="mt-1 text-center font-mono text-xs tracking-widest text-ink">{label.rollCode}</div>

                {/* 中段欄位資訊 */}
                <div className="mt-3 border-y border-dashed border-border py-3">
                  <div className="text-sm font-semibold text-ink">
                    皇加品名：{label.productName}
                    {productBranchSuffix(label.productId)}
                  </div>
                  <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-1 text-xs text-ink-body">
                    <span className="text-muted-foreground">成分</span>
                    <span>{label.composition ?? '-'}</span>
                    <span className="text-muted-foreground">顏色</span>
                    <span>{label.color}</span>
                    <span className="text-muted-foreground">幅寬</span>
                    <span>{label.width}"</span>
                    <span className="text-muted-foreground">批</span>
                    <span>{label.batchCode ?? '-'}</span>
                    <span className="text-muted-foreground">長度</span>
                    <span>{dualUnitLength(label.length, label.unit)}</span>
                  </div>
                </div>

                {/* 下方再印一次相同條碼＋人讀碼 */}
                <div className="mt-3 h-10">
                  {/* 實際可掃描的 Code 128 條碼，與列印標籤同一組編碼 */}
                  <Barcode value={label.rollCode} height={10} />
                </div>
                <div className="mt-1 text-center font-mono text-xs tracking-widest text-ink">{label.rollCode}</div>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

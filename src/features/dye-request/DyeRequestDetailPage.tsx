import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Plus, Save, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/shared/PageHeader'
import { WithdrawDraftButton, WithdrawalNotes } from '@/components/shared/WithdrawDraft'
import { DetailField, DetailGrid } from '@/components/shared/DetailField'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { PrintActions } from '@/components/print/PrintActions'
import { DyeRequestPrint } from './DyeRequestPrint'
import { DigitalColorEditor } from '@/components/shared/DigitalColorEditor'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { api } from '@/mocks/api'
import { getProduct, getVendor, primaryContactName, vendorDisplayName } from '@/mocks/data'
import {
  applyDyeRequestFinishedSpec,
  applyDyeRequestGreigeCode,
  sendDyeRequest,
  submitDyeRequestColorSample,
  updateDyeRequestColors,
  updateDyeRequestDigitalColor,
  updateDyeRequestDraft,
  updateDyeRequestFinishedSpec,
  type DyeRequestColorInput,
  withdrawDyeRequest,
} from '@/mocks/mutations'
import { formatDate } from '@/lib/dates'
import { useCurrentAccount } from '@/lib/current-account-context'
import { vendorGreigeCodeOf } from '@/lib/workflow'
import type { DigitalColor } from '@/types'
import { ReadOnlyNotice } from '@/components/shared/ReadOnlyNotice'

export function DyeRequestDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const permissions = useCurrentAccount()
  const { data = [] } = useQuery({ queryKey: ['dyeRequests'], queryFn: api.dyeRequests })
  const { data: vendors = [] } = useQuery({ queryKey: ['vendors'], queryFn: api.vendors })
  const request = data.find((d) => d.id === id)
  const [rejectReason, setRejectReason] = useState('')
  // 成品規格草稿：改動只留在本地，按「儲存成品規格」才寫入（未儲存則維持原狀）
  const [specDraft, setSpecDraft] = useState<string | undefined>(undefined)
  /** 單頭草稿：染整廠／委託日／備註／胚布編號，僅草稿狀態可改 */
  const [headDraft, setHeadDraft] = useState({ dyeVendorId: '', requestDate: '', note: '', greigeFabricCode: '' })
  // 色號清單為可編輯草稿：染整廠回覆後由生管補填色樣編號，或因重新覆色追加新列
  const [colorDraft, setColorDraft] = useState<DyeRequestColorInput[]>([])

  useEffect(() => {
    if (request) {
      setColorDraft(request.colors.map((c) => ({ id: c.id, color: c.color, sampleCode: c.sampleCode ?? '' })))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id, request?.colors])

  useEffect(() => {
    if (request) {
      setHeadDraft({
        dyeVendorId: request.dyeVendorId,
        requestDate: request.requestDate.slice(0, 10),
        note: request.note ?? '',
        greigeFabricCode: request.greigeFabricCode ?? '',
      })
      setSpecDraft(undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id])

  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['dyeRequests'] }),
      queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
    ])

  /** 撤回草稿（決策132）：已送出→草稿；色卡已開始送樣確認者由資料層擋下 */
  const withdrawMutation = useMutation({
    mutationFn: (reason: string) => withdrawDyeRequest(id!, reason),
    onSuccess: async (updated) => {
      await invalidate()
      toast.success(`${updated.id} 已撤回為草稿，可修改後重新送出染整廠`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const sendMutation = useMutation({
    mutationFn: () => sendDyeRequest(id!),
    onSuccess: async () => {
      await invalidate()
      toast.success(`${id} 已送出染整廠`)
    },
  })
  const submitSampleMutation = useMutation({
    mutationFn: (input: { result: '通過' | '不通過'; reason?: string }) =>
      submitDyeRequestColorSample(id!, input.result, input.reason),
    onSuccess: async (_updated, input) => {
      await invalidate()
      setRejectReason('')
      toast.success(input.result === '通過' ? `${id} 色卡已確認通過，已回填至對應染單` : `${id} 色卡登記為不通過，已自動新增下一筆送樣紀錄`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveSpecMutation = useMutation({
    mutationFn: (spec: string) => updateDyeRequestFinishedSpec(id!, spec),
    onSuccess: async () => {
      await invalidate()
      setSpecDraft(undefined)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const applySpecMutation = useMutation({
    mutationFn: () => applyDyeRequestFinishedSpec(id!),
    onSuccess: async (product) => {
      await queryClient.invalidateQueries({ queryKey: ['products'] })
      toast.success(`已納入商品主檔 ${product.productName}-${product.sortNo} 的成品規格`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  /** 胚布編號納入產品主檔（比照成品規格）：寫進主檔「各廠商胚布編號」裡本單染整廠那一筆 */
  const applyGreigeMutation = useMutation({
    mutationFn: () => applyDyeRequestGreigeCode(id!),
    onSuccess: async (product) => {
      await queryClient.invalidateQueries({ queryKey: ['products'] })
      toast.success(`已納入商品主檔 ${product.productName}-${product.sortNo} 的各廠商胚布編號`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveHeadMutation = useMutation({
    mutationFn: () => updateDyeRequestDraft(id!, headDraft),
    onSuccess: async () => {
      await invalidate()
      toast.success(`${id} 單頭資訊已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveColorsMutation = useMutation({
    mutationFn: () => updateDyeRequestColors(id!, colorDraft.filter((c) => c.color.trim())),
    onSuccess: async () => {
      await invalidate()
      toast.success(`${id} 色號清單已儲存`)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const saveDigitalMutation = useMutation({
    mutationFn: (input: { entryId: string; digital: DigitalColor }) =>
      updateDyeRequestDigitalColor(id!, input.entryId, input.digital),
    onSuccess: async (updated) => {
      await Promise.all([invalidate(), queryClient.invalidateQueries({ queryKey: ['products'] })])
      toast.success(
        updated.status === '已完成'
          ? '電腦色號已儲存，並同步到商品主檔的歷史色號'
          : '電腦色號已儲存；色卡通過後會一併帶入商品主檔',
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (!request) {
    return (
      <div className="text-sm text-muted-foreground">
        找不到單號 {id} 的打色通知單。
        <button className="ml-2 text-brand underline" onClick={() => navigate('/dye-request')}>
          返回列表
        </button>
      </div>
    )
  }

  const product = getProduct(request.productId)
  const vendor = getVendor(request.dyeVendorId)
  const pending = sendMutation.isPending || submitSampleMutation.isPending
  // 已完成後鎖定色號清單，其餘狀態皆可補填／追加（重新覆色不設次數上限）
  // 每個操作對應寫入端要求的動作權限（mutations 的 assertCanAct），唯讀角色一律只看
  const canCreate = permissions.can('表3', '建立')
  const canSend = permissions.can('表3', '送出')
  const canConfirm = permissions.can('表3', '確認色卡')
  const canWithdraw = permissions.can('表3', '撤回草稿')
  const colorsEditable = request.status !== '已完成' && canCreate
  // 成品規格同樣在結案前可修改；結案後改為唯讀，並開放「納入商品主檔」
  const specEditable = request.status !== '已完成' && canCreate
  /** 單頭僅草稿階段可改：送出染整廠後對方已收到單，內容不應再變動 */
  const headEditable = request.status === '草稿' && canCreate

  return (
    <div>
      <Link
        to="/dye-request"
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink print:hidden"
      >
        <ArrowLeft className="h-4 w-4" /> 返回打色通知單列表
      </Link>

      <PageHeader
        title={request.id}
        formCode="表3"
        description={
          <>
            來源包裝通知單：
            <Link to={`/packing-notice/${request.parentId}`} className="text-brand-dark underline">
              {request.parentId}
            </Link>
          </>
        }
        actions={
          <>
            <StatusBadge status={request.status} className="text-sm print:hidden" />
            {/* 列印格式保留貼色樣布留白區塊（PRD 決策64），畫面不顯示 */}
            <PrintActions sheets={[{ key: 'doc', label: '列印打色通知單', sheet: <DyeRequestPrint request={request} /> }]} />
            {request.status === '已送出' && canWithdraw && (
              <WithdrawDraftButton
                pending={withdrawMutation.isPending}
                description="單據會回到草稿，可修改染整廠與待打色的顏色後重新送出。一旦進入色卡送樣確認即不可撤回——染廠已經打色，收回單子不會讓那次打色消失。"
                onConfirm={(reason) => withdrawMutation.mutate(reason)}
              />
            )}
            {request.status === '草稿' && canSend && (
              <Button size="sm" className="bg-brand hover:bg-brand-dark print:hidden" disabled={pending} onClick={() => sendMutation.mutate()}>
                送出染整廠
              </Button>
            )}
          </>
        }
      />

      <ReadOnlyNotice doc="表3" />

      <WithdrawalNotes entries={request.withdrawals} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">單頭資訊</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailGrid>
            <DetailField label="買方" value={request.buyer} />
            <DetailField label="皇加品名" value={product?.productName ?? request.productId} />
            {/*
              胚布編號（2026-11-30）：廠商的叫法，同一皇加品名每家廠商不同。建單時依染整廠自產品主檔「各廠商胚布編號」帶出，
              沒登記則留空；草稿可改，只改本單；結案後可人工納入產品主檔（比照成品規格）。
            */}
            {headEditable ? (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">胚布編號（廠商的編號）</Label>
                <Input
                  value={headDraft.greigeFabricCode}
                  placeholder={
                    vendorGreigeCodeOf(product, headDraft.dyeVendorId)
                      ? `主檔：${vendorGreigeCodeOf(product, headDraft.dyeVendorId)}`
                      : '主檔未登記此廠商的胚布編號，請手填'
                  }
                  onChange={(e) => setHeadDraft((d) => ({ ...d, greigeFabricCode: e.target.value }))}
                />
              </div>
            ) : (
              <div className="space-y-1">
                <DetailField label="胚布編號（廠商的編號）" value={request.greigeFabricCode || '-'} />
                {request.status === '已完成' && canConfirm && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!request.greigeFabricCode || applyGreigeMutation.isPending}
                      onClick={() => applyGreigeMutation.mutate()}
                    >
                      納入商品主檔胚布編號
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      主檔現值：{vendorGreigeCodeOf(product, request.dyeVendorId) || '-'}
                    </span>
                  </div>
                )}
              </div>
            )}
            {headEditable ? (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">染整廠</Label>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  value={headDraft.dyeVendorId}
                  onChange={(e) =>
                    setHeadDraft((d) => {
                      // 換染整廠時，胚布編號若還是上一家的主檔值（或空白），改帶新一家的主檔值；手動改過的不動
                      const prevAuto = vendorGreigeCodeOf(product, d.dyeVendorId) ?? ''
                      const untouched = d.greigeFabricCode.trim() === '' || d.greigeFabricCode.trim() === prevAuto
                      return {
                        ...d,
                        dyeVendorId: e.target.value,
                        greigeFabricCode: untouched
                          ? (vendorGreigeCodeOf(product, e.target.value) ?? '')
                          : d.greigeFabricCode,
                      }
                    })
                  }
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
            ) : (
              <DetailField label="染整廠" value={vendor?.name} />
            )}
            <DetailField label="染整廠聯絡人" value={primaryContactName(vendor) || '-'} />
            {headEditable ? (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">委託日</Label>
                <Input
                  type="date"
                  value={headDraft.requestDate}
                  onChange={(e) => setHeadDraft((d) => ({ ...d, requestDate: e.target.value }))}
                />
              </div>
            ) : (
              <DetailField label="委託日" value={formatDate(request.requestDate)} />
            )}
            <DetailField label="色卡確認日" value={formatDate(request.colorSampleConfirmedAt)} />
            {headEditable ? (
              <div className="space-y-1 sm:col-span-2">
                <Label className="text-xs text-muted-foreground">備註</Label>
                {/* 多行：列印時依輸入的換行顯示（2026-11-30） */}
                <Textarea
                  rows={3}
                  value={headDraft.note}
                  placeholder="例：色號太久重新覆色"
                  onChange={(e) => setHeadDraft((d) => ({ ...d, note: e.target.value }))}
                />
              </div>
            ) : (
              <DetailField label="備註" value={request.note || '-'} />
            )}
            {/* 成品規格：打色過程中才確定，故於本單手動登記；結案後可人工納入商品主檔 */}
            <div className="space-y-1 sm:col-span-2">
              <Label className="text-xs text-muted-foreground">成品規格（手動輸入）</Label>
              {specEditable ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    className="max-w-md"
                    value={specDraft ?? request.finishedSpec ?? ''}
                    placeholder="例：60&quot; 120G/Y 緞布，打色確認版"
                    onChange={(e) => setSpecDraft(e.target.value)}
                  />
                  {/* 手動儲存：未按儲存則維持原值 */}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      saveSpecMutation.isPending ||
                      specDraft === undefined ||
                      specDraft === (request.finishedSpec ?? '')
                    }
                    onClick={() => saveSpecMutation.mutate(specDraft ?? '')}
                  >
                    <Save className="mr-1 h-4 w-4" /> 儲存成品規格
                  </Button>
                </div>
              ) : (
                <div className="text-sm text-ink-body">{request.finishedSpec || '-'}</div>
              )}
              {request.status === '已完成' && canConfirm && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!request.finishedSpec || applySpecMutation.isPending}
                    onClick={() => applySpecMutation.mutate()}
                  >
                    納入商品主檔成品規格
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    主檔現值：{product?.finishedSpec || '-'}
                  </span>
                </div>
              )}
            </div>
          </DetailGrid>
          {headEditable && (
            <div className="mt-3 flex justify-end">
              <Button
                variant="outline"
                size="sm"
                disabled={saveHeadMutation.isPending || !headDraft.dyeVendorId || !headDraft.requestDate}
                onClick={() => saveHeadMutation.mutate()}
              >
                <Save className="mr-1 h-4 w-4" /> 儲存單頭資訊
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-base">
            色號清單
            {colorsEditable
              ? '（染整廠回覆後補填色樣編號；重新覆色請追加一筆並於備註註記原因）'
              : request.status === '已完成'
                ? '（已完成，不再提供修改）'
                : ''}
          </CardTitle>
          {colorsEditable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="print:hidden"
              onClick={() => setColorDraft([...colorDraft, { color: '', sampleCode: '' }])}
            >
              <Plus className="mr-1 h-4 w-4" /> 新增色號
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {/* 列印版面：保留色卡貼附留白區塊，供染整廠或皇加人工黏貼實體布樣 */}
          <div className="hidden grid-cols-3 gap-3 print:grid">
            {request.colors.map((c) => (
              <div key={c.id} className="rounded-lg border border-border p-3 text-sm">
                <div className="mb-2 h-16 w-full rounded border border-dashed border-border bg-muted/30" aria-hidden />
                <div className="font-medium text-ink">{c.color}</div>
                <div className="text-xs text-muted-foreground">色樣編號：{c.sampleCode || '（待填）'}</div>
              </div>
            ))}
          </div>

          <div className="space-y-3 print:hidden">
            {colorDraft.length === 0 && (
              <p className="text-sm text-muted-foreground">尚無色號，請點右上角「新增色號」登記。</p>
            )}
            {colorDraft.map((c, index) => (
              <div key={c.id ?? `new-${index}`} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-40 flex-1 space-y-1">
                    <Label className="text-xs">顏色</Label>
                    <Input
                      value={c.color}
                      disabled={!colorsEditable}
                      placeholder="例：COL#605 DK.BLUE"
                      onChange={(e) =>
                        setColorDraft(colorDraft.map((x, i) => (i === index ? { ...x, color: e.target.value } : x)))
                      }
                    />
                  </div>
                  <div className="min-w-40 flex-1 space-y-1">
                    <Label className="text-xs">色樣編號（染整廠回覆後填入）</Label>
                    <Input
                      value={c.sampleCode ?? ''}
                      disabled={!colorsEditable}
                      placeholder="例：T0505147-1A"
                      onChange={(e) =>
                        setColorDraft(colorDraft.map((x, i) => (i === index ? { ...x, sampleCode: e.target.value } : x)))
                      }
                    />
                  </div>
                  {colorsEditable && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="shrink-0 text-destructive hover:text-destructive"
                      onClick={() => setColorDraft(colorDraft.filter((_, i) => i !== index))}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
                {/* 顏色圖示＋電腦色號：已存檔的列才能登記（要有列 id 才對得回去），結案後仍可補登 */}
                {c.id && request.colors.some((x) => x.id === c.id) ? (
                  <DigitalColorEditor
                    key={`${c.id}-${request.colors.find((x) => x.id === c.id)?.digital?.recordedAt ?? 'none'}`}
                    value={request.colors.find((x) => x.id === c.id)?.digital}
                    editable={permissions.can('表3', '建立')}
                    pending={saveDigitalMutation.isPending}
                    onSave={(digital) => saveDigitalMutation.mutate({ entryId: c.id!, digital })}
                  />
                ) : (
                  <div className="mt-2 text-xs text-muted-foreground">儲存色號清單後即可登記電腦色號。</div>
                )}
              </div>
            ))}

            {colorsEditable && (
              <div className="flex justify-end">
                <Button
                  className="bg-brand hover:bg-brand-dark"
                  disabled={saveColorsMutation.isPending}
                  onClick={() => saveColorsMutation.mutate()}
                >
                  {saveColorsMutation.isPending ? '儲存中...' : '儲存色號清單'}
                </Button>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {request.status !== '草稿' && (
        <Card className="mt-4 print:hidden">
          <CardHeader>
            <CardTitle className="text-base">色卡送樣確認（不通過不設次數上限，可反覆送樣；通過後狀態變更為已完成並回填染單）</CardTitle>
          </CardHeader>
          <CardContent>
            {request.colorSampleSubmissions && request.colorSampleSubmissions.length > 0 && (
              <ul className="mb-4 space-y-1.5 text-sm">
                {request.colorSampleSubmissions.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-2 text-ink-body">
                    <span className="text-muted-foreground">{formatDate(s.submittedAt)}</span>
                    <StatusBadge status={s.result} />
                    {s.reason && <span className="text-muted-foreground">（{s.reason}）</span>}
                  </li>
                ))}
              </ul>
            )}
            {!request.colorSampleConfirmedAt && canConfirm && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs text-muted-foreground">不通過原因（選填，僅登記不通過時使用）</label>
                  <Input
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="例：色號太久重新覆色"
                    className="w-72"
                  />
                </div>
                <Button
                  variant="outline"
                  className="border-destructive text-destructive hover:bg-destructive/10"
                  disabled={pending}
                  onClick={() => submitSampleMutation.mutate({ result: '不通過', reason: rejectReason || undefined })}
                >
                  登記不通過
                </Button>
                <Button
                  className="bg-brand hover:bg-brand-dark"
                  disabled={pending}
                  onClick={() => submitSampleMutation.mutate({ result: '通過' })}
                >
                  登記通過
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <div className="mt-4 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground print:hidden">
        提醒：色卡（客戶＋皇加品名＋色號＋染整廠）為全新配色時系統自動觸發本單，與表4染整單為平行關係、無先後卡控。
      </div>
    </div>
  )
}

import { useEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import dayjs from 'dayjs'
import { PageHeader } from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/mocks/api'
import { createDyeOrder } from '@/mocks/mutations'
import { getVendor, resolveProduct, vendorDisplayName } from '@/mocks/data'
import { formatNumber, yardToMeter } from '@/lib/units'
import {
  defaultRollYard,
  rollYardUpperLimit,
  DEFAULT_SHRINKAGE_PCT,
  inDyeQtyFromShrinkage,
  purchaseOrderNoticeIds,
  recommendedShrinkage,
} from '@/lib/workflow'
import { dyeOrderFormSchema, type DyeOrderFormValues } from './schema'

export function DyeOrderFormPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: packingNotices = [] } = useQuery({ queryKey: ['packingNotices'], queryFn: api.packingNotices })
  const { data: purchaseOrders = [] } = useQuery({ queryKey: ['purchaseOrders'], queryFn: api.purchaseOrders })
  const { data: vendors = [] } = useQuery({ queryKey: ['vendors'], queryFn: api.vendors })
  const { data: products = [] } = useQuery({ queryKey: ['products'], queryFn: api.products })
  const { data: dyeOrders = [] } = useQuery({ queryKey: ['dyeOrders'], queryFn: api.dyeOrders })

  const {
    register,
    handleSubmit,
    setValue,
    getValues,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<DyeOrderFormValues>({
    resolver: zodResolver(dyeOrderFormSchema),
    defaultValues: {
      parentId: '',
      vendorId: '',
      dueDate: '',
      productName: '',
      internalContact: '',
      note: '',
      greigeFabricCode: '',
      shippingSampleQty: 0.5,
      unit: 'Yard',
      items: [],
    },
  })

  const parentId = watch('parentId')
  const vendorId = watch('vendorId')
  const unit = watch('unit')
  const items = watch('items')
  // 兩個數量欄的合計：明細區塊內與「使用胚布」區塊共用同一組數字，不各算一次
  const sumOf = (key: 'finishedQty' | 'inDyeQty') =>
    items.reduce((sum, item) => sum + (Number(item[key]) || 0), 0)
  const totalFinishedQty = sumOf('finishedQty')
  /** 改成品數量或預期縮率時重算該列指染數量（決策159）；輸入未完成（非數字）時先不動 */
  const recalcInDye = (index: number, finishedQty: number, shrinkagePct: number) => {
    if (!Number.isFinite(finishedQty) || !Number.isFinite(shrinkagePct)) return
    setValue(`items.${index}.inDyeQty`, inDyeQtyFromShrinkage(finishedQty, shrinkagePct))
  }
  const totalInDyeQty = sumOf('inDyeQty')
  const notice = packingNotices.find((n) => n.id === parentId)
  // 有訂購單時，受託加工廠依訂購單選定的加工廠自動帶入且唯讀；「有胚」無訂購單情境才人工選擇
  const relatedPO = notice
    ? purchaseOrders.find((p) => p.hasDyeVendor && purchaseOrderNoticeIds(p).includes(notice.id))
    : undefined
  const vendorLocked = Boolean(relatedPO?.vendorId)
  const dyeVendors = vendors.filter((v) => v.types.includes('染整廠'))
  // 對色標準：以既有染單曾用過的值作為模糊搜尋來源，亦可自由輸入新值
  const colorMatchOptions = Array.from(
    new Set(dyeOrders.flatMap((d) => d.items.map((i) => i.colorMatchStandard)).filter((v): v is string => Boolean(v))),
  )
  // 單卷碼數上限提示：依表1該筆明細的定碼長度與生產數量容許誤差動態計算
  const rollLimits = notice
    ? notice.items.map((i) => rollYardUpperLimit(i.fixedLengthMeter, notice.tolerance)).filter((v): v is number => v != null)
    : []
  const rollLimit = rollLimits.length > 0 ? Math.max(...rollLimits) : null

  /**
   * 同一張表1 的品項可能含多種顏色／材質，需分批開多張表4。
   * 已被其他表4 取用的表1 明細在此標記，避免同一批布重複送染。
   * 舊資料沒有 sourceItemId 時退回以顏色比對，至少不會完全失去提示。
   */
  const usedSourceItems = new Map<string, { orderId: string; status: string }>()
  const usedColors = new Map<string, { orderId: string; status: string }>()
  // 表1 明細 id 全系統唯一，看全部表4——合併單（決策163）的主表1 可能是別張；顏色比對只用在本表1 的舊資料
  dyeOrders.forEach((d) => {
    d.items.forEach((i) => {
      const mark = { orderId: d.id, status: d.status }
      if (i.sourceItemId) usedSourceItems.set(i.sourceItemId, mark)
      else if (d.parentId === parentId) usedColors.set(i.color, mark)
    })
  })
  const usedBy = (item: { sourceItemId?: string; color: string }) =>
    (item.sourceItemId ? usedSourceItems.get(item.sourceItemId) : undefined) ?? usedColors.get(item.color)
  /** 已完成的染單不是「正在染整中」，用詞跟著狀態走 */
  const usedLabel = (status: string) => (status === '已完成' ? '已建單並完成染整' : '已建單正在染整中')

  /** 清除品項：只代表這張表4 不做這一筆，表1 與其他單據不受影響 */
  const removeItem = (index: number) =>
    setValue(
      'items',
      items.filter((_, i) => i !== index),
      { shouldValidate: true },
    )

  useEffect(() => {
    if (!notice) return
    setValue(
      'items',
      notice.items.map((item) => {
        // 成分／胚布規格／成品規格自商品資料主檔依皇加品名自動帶入，帶入後仍可修改
        const product = resolveProduct(item.productId, item.roricaProductName)
        return {
          // 來源表1 明細 id：供「已建單」標記與分批建單判斷
          sourceItemId: item.id,
          color: item.color,
          vendorProductName: '',
          sampleCode: '',
          noSampleCode: false,
          colorMatchStandard: '',
          // 單卷碼數＝該筆明細定碼長度換算的每卷碼數（非整批商品總數）
          rollYard: defaultRollYard(item.fixedLengthMeter) ?? undefined,
          // 成分／胚布規格／成品規格依明細的產品分支自動帶入，唯讀不可改
          fabricMaterial: product?.material ?? '',
          fabricSpec: product?.greigeSpec ?? '',
          finishedSpec: product?.finishedSpec ?? '',
          unitPrice: undefined,
          finishedQty: item.yard,
          // 預期縮率先帶 5%，選定染整廠後由下方的推薦值接手（決策159、160）
          expectedShrinkagePct: DEFAULT_SHRINKAGE_PCT,
          inDyeQty: inDyeQtyFromShrinkage(item.yard, DEFAULT_SHRINKAGE_PCT),
        }
      }),
    )
    setValue('productName', notice.items[0]?.roricaProductName ?? '')
    // 產品編號：歷史色號查詢與規格帶入皆優先以產品分支解析
    setValue('productId', notice.items[0]?.productId)
    const po = purchaseOrders.find((p) => p.hasDyeVendor && purchaseOrderNoticeIds(p).includes(notice.id))
    setValue('dueDate', dayjs(po?.dueDate ?? dayjs().add(14, 'day')).format('YYYY-MM-DD'))
    if (po?.vendorId) setValue('vendorId', po.vendorId, { shouldValidate: true })
    // 明細重新帶入時縮率是 5%：讓下方的推薦值重新接手
    autoShrinkRef.current = DEFAULT_SHRINKAGE_PCT
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice?.id, products.length])

  /**
   * 預期縮率推薦值（決策160）：同一產品＋同一染整廠的縮率實績平均，沒有實績用 5%。
   * 產品或染整廠一變就重新推薦，但**只改還停在上一個推薦值的列**——使用者手動改過的縮率不蓋掉。
   * 實績取自讀取端回傳的商品資料：看不到「生產績效」的帳號讀不到實績，一律 5%。
   */
  const productId = watch('productId')
  const productName = watch('productName')
  const dyeProduct = products.find((p) => p.id === productId) ?? products.find((p) => p.productName === productName)
  const shrinkRecommendation = recommendedShrinkage(dyeProduct, vendorId)
  const recommendedPct = shrinkRecommendation?.pct ?? DEFAULT_SHRINKAGE_PCT
  const autoShrinkRef = useRef(DEFAULT_SHRINKAGE_PCT)
  useEffect(() => {
    const previous = autoShrinkRef.current
    autoShrinkRef.current = recommendedPct
    getValues('items').forEach((item, index) => {
      if (Number(item.expectedShrinkagePct) !== previous) return
      setValue(`items.${index}.expectedShrinkagePct`, recommendedPct)
      setValue(`items.${index}.inDyeQty`, inDyeQtyFromShrinkage(Number(item.finishedQty), recommendedPct))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recommendedPct, notice?.id])

  const mutation = useMutation({
    mutationFn: (values: DyeOrderFormValues) =>
      createDyeOrder({ ...values, dueDate: dayjs(values.dueDate).toISOString() }),
    onSuccess: async (order) => {
      // 若明細色號查無歷史色號，系統會平行自動觸發表3打色通知單，一併刷新
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['dyeOrders'] }),
        queryClient.invalidateQueries({ queryKey: ['dyeRequests'] }),
      ])
      toast.success(`已建立 ${order.id}`)
      navigate(`/dye-order/${order.id}`)
    },
  })

  return (
    <div>
      <Link to="/dye-order" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-ink">
        <ArrowLeft className="h-4 w-4" /> 返回染整單列表
      </Link>

      <PageHeader
        title="新增染整單"
        formCode="表4"
        description="無色卡時亦可直接起單；委外加工廠可直接製作大貨樣；確認後，明細有指定加工方法者觸發表5二次加工單，其餘觸發表6入庫單。明細依表1包裝通知單明細1:1帶入。"
      />

      <form onSubmit={handleSubmit((values) => mutation.mutate(values))} className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">單頭資訊</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1.5">
                <Label>來源包裝通知單</Label>
                <Select value={parentId} onValueChange={(v) => setValue('parentId', v, { shouldValidate: true })}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="請選擇包裝通知單" />
                  </SelectTrigger>
                  <SelectContent>
                    {packingNotices.map((n) => (
                      <SelectItem key={n.id} value={n.id}>
                        {n.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {errors.parentId && <p className="text-xs text-destructive">{errors.parentId.message}</p>}
              </div>

              <div className="space-y-1.5">
                <Label>品名（唯讀，帶入表1）</Label>
                <Input value={watch('productName')} disabled placeholder="請先選擇包裝通知單" />
              </div>

              <div className="space-y-1.5">
                <Label>燙金（唯讀，帶入表1）</Label>
                <Input value={notice?.embossing.join('、') ?? ''} disabled placeholder="請先選擇包裝通知單" />
              </div>

              {/* 彩條已改為明細層級（決策105）：逐筆唯讀帶入，見下方明細區塊 */}

              <div className="space-y-1.5">
                <Label>交期（可手動修改）</Label>
                <Input type="date" {...register('dueDate')} />
                {errors.dueDate && <p className="text-xs text-destructive">{errors.dueDate.message}</p>}
              </div>

              <div className="space-y-1.5">
                <Label>單位</Label>
                <Select value={unit} onValueChange={(v) => setValue('unit', v as 'Yard' | 'Meter')}>
                  <SelectTrigger className="w-full">
                    <SelectValue>{unit}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Yard">Yard</SelectItem>
                    <SelectItem value="Meter">Meter</SelectItem>
                  </SelectContent>
                </Select>
              </div>

            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              明細（依表1明細1:1帶入，逐色/逐批填寫加工資訊）
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                一張表1 可分批開多張表4；本單不做的品項請按右側「清除」移除，不影響表1 與其他單據
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-0">
            {notice && (
              <p className="mb-2 px-4 text-xs text-muted-foreground">
                預期縮率：
                {shrinkRecommendation
                  ? `依「${dyeProduct?.productName ?? productName}」在${vendorDisplayName(vendors.find((v) => v.id === vendorId))}的 ${shrinkRecommendation.count} 筆縮率實績平均，建議 ${formatNumber(shrinkRecommendation.pct, 1)}%`
                  : vendorId
                    ? '這個產品在這家染整廠還沒有縮率實績，先用預設 5%'
                    : '選定委外加工廠後依縮率實績推薦，未選前先用預設 5%'}
                ；指染數量＝成品數量 ÷（1－預期縮率），三欄皆可手動修改。
              </p>
            )}
            {!notice ? (
              <p className="px-4 text-sm text-muted-foreground">請先選擇來源包裝通知單以帶入明細。</p>
            ) : (
              <div className="overflow-x-auto">
                <Table className="min-w-[44rem]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10" />
                      <TableHead>顏色</TableHead>
                      <TableHead>廠商品名</TableHead>
                      <TableHead>色樣編號</TableHead>
                      <TableHead>對色標準</TableHead>
                      <TableHead>單卷碼數</TableHead>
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
                    {items.map((item, index) => (
                      <TableRow key={index}>
                        <TableCell>
                          {/* 清除僅作用於本張表4：表1 明細與其他單據不受影響 */}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="text-destructive hover:text-destructive"
                            title="本單不做此品項（不影響表1）"
                            onClick={() => removeItem(index)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {item.color}
                          {(() => {
                            const used = usedBy(item)
                            if (!used) return null
                            return (
                              <span
                                className="mt-1 flex items-center gap-1 text-xs font-medium text-warning"
                                title={`來源表4：${used.orderId}（${used.status}）`}
                              >
                                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                {usedLabel(used.status)}
                              </span>
                            )
                          })()}
                        </TableCell>
                        <TableCell>
                          <Input className="w-36" placeholder="非必填" {...register(`items.${index}.vendorProductName`)} />
                        </TableCell>
                        <TableCell>
                          <Input
                            className="w-32"
                            {...register(`items.${index}.sampleCode`)}
                            disabled={item.noSampleCode}
                            placeholder={item.noSampleCode ? '不查色號' : '可留空'}
                          />
                          <label className="mt-1 flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
                            <input
                              type="checkbox"
                              className="h-3.5 w-3.5"
                              checked={item.noSampleCode ?? false}
                              onChange={(e) => {
                                setValue(`items.${index}.noSampleCode`, e.target.checked)
                                if (e.target.checked) setValue(`items.${index}.sampleCode`, '')
                              }}
                            />
                            無色號
                          </label>
                        </TableCell>
                        <TableCell>
                          <Combobox
                            className="w-36"
                            value={item.colorMatchStandard ?? ''}
                            onChange={(v) => setValue(`items.${index}.colorMatchStandard`, v)}
                            options={colorMatchOptions}
                            placeholder="輸入或搜尋"
                            emptyText="查無紀錄，可直接使用輸入內容"
                          />
                        </TableCell>
                        <TableCell>
                          {/* 米數換算置於輸入框右側並保留固定寬度，避免出現/消失時推移輸入框位置 */}
                          <div className="flex items-center gap-1.5">
                            {/* 單卷碼數開放到小數點後一位：定碼長度換算成碼本來就帶小數（50M ≈ 54.7Y），只收整數會被瀏覽器擋下 */}
                            <Input type="number" min="0" step="0.1" className="w-20 text-right" {...register(`items.${index}.rollYard`)} />
                            <span className="w-16 shrink-0 text-left text-xs whitespace-nowrap text-muted-foreground">
                              {item.rollYard ? `≈ ${formatNumber(yardToMeter(Number(item.rollYard)), 1)} 米` : ''}
                            </span>
                          </div>
                        </TableCell>
                        {/* 成分／胚布規格／成品規格：依明細的產品分支自動帶入，唯讀不可改，
                            要改請回商品資料主檔維護，避免同一分支的規格在各單據各存一份而不一致 */}
                        <TableCell>
                          <Input className="w-32" disabled {...register(`items.${index}.fabricMaterial`)} />
                        </TableCell>
                        <TableCell>
                          <Input className="w-24" disabled {...register(`items.${index}.fabricSpec`)} />
                        </TableCell>
                        <TableCell>
                          <Input className="w-24" disabled {...register(`items.${index}.finishedSpec`)} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Input type="number" step="0.1" className="w-20 text-right" {...register(`items.${index}.unitPrice`)} />
                        </TableCell>
                        {/* 決策159：指染數量 → 預期縮率 → 成品數量。改縮率或成品數量即重算指染數量；
                            直接改指染數量不回推另外兩欄 */}
                        <TableCell className="text-right">
                          <Input type="number" step="0.1" className="w-24 text-right" {...register(`items.${index}.inDyeQty`)} />
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Input
                              type="number"
                              step="0.1"
                              min="0"
                              className="w-16 text-right"
                              {...register(`items.${index}.expectedShrinkagePct`, {
                                onChange: (e) => recalcInDye(index, Number(items[index]?.finishedQty), Number(e.target.value)),
                              })}
                            />
                            <span className="text-xs text-muted-foreground">%</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            step="0.1"
                            className="w-24 text-right"
                            {...register(`items.${index}.finishedQty`, {
                              onChange: (e) =>
                                recalcInDye(index, Number(e.target.value), Number(items[index]?.expectedShrinkagePct)),
                            })}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                    {/* 合計列放在明細區塊內：兩個數量欄各自加總，逐列填寫時可即時對總數 */}
                    <TableRow className="bg-muted font-medium hover:bg-muted">
                      {/* 刪除鈕欄＋顏色～加工單價共 10 欄併為「合計」，兩個數量各自對齊到自己的欄位下 */}
                      <TableCell colSpan={10} className="text-right">
                        合計
                      </TableCell>
                      <TableCell className="text-right">{totalInDyeQty}</TableCell>
                      <TableCell />
                      <TableCell className="text-right">{totalFinishedQty}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </div>
            )}
            {errors.items?.root && <p className="px-4 text-xs text-destructive">{errors.items.root.message}</p>}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">備註</CardTitle>
          </CardHeader>
          <CardContent>
            {rollLimit != null && (
              <p className="mb-2 text-sm font-medium text-ink">
                單卷不可超過 {rollLimit} Y
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  （依表1定碼長度換算成碼後，加計生產數量容許誤差 {notice?.tolerance.mode} 上限）
                </span>
              </p>
            )}
            <Textarea rows={2} placeholder="例：厚染" {...register('note')} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">使用胚布</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                {/* 收布編號＝廠商給的胚布編號（2026-11-30）：空白時詳情與列印帶同一張表1、同一產品的表3，或產品主檔這家廠商的編號 */}
                <Label>收布編號（廠商給的胚布編號）</Label>
                <Input {...register('greigeFabricCode')} placeholder="空白＝帶表3／產品主檔的編號，如 FM25090018" />
              </div>
              <div className="space-y-1.5">
                <Label>成品數量合計（唯讀，各列加總）</Label>
                <Input disabled value={totalFinishedQty} />
              </div>
              <div className="space-y-1.5">
                <Label>出貨檢樣</Label>
                <Input type="number" step="0.1" min="0" {...register('shippingSampleQty')} />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">受託加工廠資訊</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1.5">
                <Label>委外加工廠{vendorLocked && '（唯讀，依關聯訂購單選定的加工廠帶入）'}</Label>
                {vendorLocked ? (
                  <Input disabled value={getVendor(vendorId)?.name ?? ''} />
                ) : (
                  <Select value={vendorId} onValueChange={(v) => setValue('vendorId', v, { shouldValidate: true })}>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="請選擇染整廠" />
                    </SelectTrigger>
                    <SelectContent>
                      {dyeVendors.map((v) => (
                        <SelectItem key={v.id} value={v.id}>
                          {v.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {errors.vendorId && <p className="text-xs text-destructive">{errors.vendorId.message}</p>}
              </div>

              <div className="space-y-1.5">
                <Label>地址（唯讀，自廠商主檔帶入）</Label>
                <Input disabled value={getVendor(vendorId)?.address ?? ''} placeholder="請先選擇委外加工廠" />
              </div>

              <div className="space-y-1.5">
                <Label>皇加聯絡窗口</Label>
                <Input {...register('internalContact')} placeholder="非必填" />
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => navigate('/dye-order')}>
            取消
          </Button>
          <Button type="submit" className="bg-brand hover:bg-brand-dark" disabled={isSubmitting || mutation.isPending || !notice}>
            {mutation.isPending ? '建立中...' : '建立染整單'}
          </Button>
        </div>
      </form>
    </div>
  )
}

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import dayjs from 'dayjs'
import { ArrowDown, ArrowUp, BarChart3, FlaskConical, PanelRightOpen, RotateCcw, X } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Input } from '@/components/ui/input'
import { api } from '@/mocks/api'
import { useCurrentAccount } from '@/lib/current-account-context'
import {
  abnormalTotals,
  demoShipmentLines,
  groupTotals,
  previousPeriod,
  shipmentLines,
  stockTotals,
  summarize,
  type DashboardDocs,
  type Period,
  type ShipmentLine,
  type Totals,
} from '@/lib/dashboard'
import { inProductionLines, openOrderLines, openOrderTotals } from '@/lib/dashboard-orders'
import { companyFxRates, formatMoney, formatPct, fromNtd, FX_NOTE, integerShares, type FxRates } from '@/lib/money'
import { YARD_TO_METER } from '@/lib/units'
import { PI_CURRENCIES, PRODUCT_CATEGORIES, type PiCurrency, type Product } from '@/types'
import { MultiSelect, type MultiOption } from './MultiSelect'
import { ProductPanel } from './ProductPanel'
import { DocsView } from './DocsView'
import { FLOW_DOC_LABELS, FLOW_DOCS } from '@/lib/dashboard-docs'

/**
 * 首頁儀表板（決策171）。
 *
 * 銷量＝實際出貨；營收、成本一律換成 NTD 計算，再依右上角選的幣別顯示（換算過的金額附匯率提示）。
 * 權限沿用欄位可見性：看不到售價的不顯示營收／售價／毛利，看不到進價或加工費的不顯示成本／毛利。
 * 顯示規則：總金額 NTD 整數、外幣 2 位；每碼單價同；碼數整數；百分比整數（lib/money）。
 *
 * 2026/12/14（主文件決策199）：客戶、產品、顏色改為多選，各自可 ✕ 清除，另有「全部重設」；
 * 篩選條件記在網址上（重新整理不跑掉、可分享）。新增「已訂未出」、客戶別毛利與單一產品檢視（ProductPanel）。
 */
type Preset = 'month' | 'quarter' | 'year' | 'last12' | 'custom'
type Unit = 'Yard' | 'Meter'

const PRESETS: { key: Preset; label: string }[] = [
  { key: 'month', label: '本月' },
  { key: 'quarter', label: '本季' },
  { key: 'year', label: '今年' },
  { key: 'last12', label: '近 12 個月' },
  { key: 'custom', label: '自訂' },
]

const SLICE_COLORS = Array.from({ length: 8 }, (_, i) => `var(--viz-${i + 1})`)
const OTHER_COLOR = 'var(--viz-other)'

function periodOf(preset: Preset, customFrom: string, customTo: string): Period {
  const today = dayjs()
  switch (preset) {
    case 'month':
      return { from: today.startOf('month'), to: today.startOf('month').add(1, 'month') }
    case 'quarter': {
      const from = today.startOf('year').add(Math.floor(today.month() / 3) * 3, 'month')
      return { from, to: from.add(3, 'month') }
    }
    case 'year':
      return { from: today.startOf('year'), to: today.startOf('year').add(1, 'year') }
    case 'last12':
      return { from: today.startOf('month').subtract(11, 'month'), to: today.startOf('month').add(1, 'month') }
    case 'custom': {
      const from = dayjs(customFrom || today.startOf('year').format('YYYY-MM-DD'))
      const to = dayjs(customTo || today.format('YYYY-MM-DD')).add(1, 'day')
      return { from, to: to.isAfter(from) ? to : from.add(1, 'day') }
    }
  }
}

/** 各單據清單；看不到的單據 api 回傳空陣列 */
function useList<T>(key: string, fn: () => Promise<T[]>): T[] {
  return useQuery({ queryKey: [key], queryFn: fn }).data ?? []
}

// 篩選欄位一律白底：頁面背景是米色，用 bg-background 會和背景融在一起、容易被忽略
const selectClass = 'h-9 rounded-md border border-input bg-card px-2 text-sm text-ink shadow-xs'

export function Dashboard() {
  const perms = useCurrentAccount()
  const canPrice = perms.canSee('售價')
  const canCost = perms.canSee('進價') && perms.canSee('加工與委外費用')
  const canMargin = canPrice && canCost

  
  const shippingOrders = useList('shippingOrders', api.shippingOrders)
  const fabricLabels = useList('fabricLabels', api.fabricLabels)
  const goodsReceipts = useList('goodsReceipts', api.goodsReceipts)
  const purchaseOrders = useList('purchaseOrders', api.purchaseOrders)
  const dyeOrders = useList('dyeOrders', api.dyeOrders)
  const secondaryProcessingOrders = useList('secondaryProcessingOrders', api.secondaryProcessingOrders)
  const packingNotices = useList('packingNotices', api.packingNotices)
  const products = useList('products', api.products)
  const customers = useList('customers', api.customers)
  const abnormalNotices = useList('abnormalNotices', api.abnormalNotices)
  const { data: profile } = useQuery({ queryKey: ['companyProfile'], queryFn: api.companyProfile })
  const rates = useMemo(() => companyFxRates(profile), [profile])

  const canSeeOrders = perms.canView('表1')
  // 產品排行可切換依營收／依銷量；看不到售價者只有銷量
  const [productRankMetric, setProductRankMetric] = useState<'revenue' | 'yard'>('revenue')
  const productByQty = !canPrice || productRankMetric === 'yard'

  // ---- 篩選條件記在網址上：重新整理不跑掉，網址可以分享；預設值不寫進網址
  const [params, setParams] = useSearchParams()
  const presetParam = params.get('period') as Preset | null
  const preset: Preset = presetParam && PRESETS.some((p) => p.key === presetParam) ? presetParam : 'year'
  const customFrom = params.get('from') ?? ''
  const customTo = params.get('to') ?? ''
  const customerIds = params.getAll('cust')
  const productKeys = params.getAll('prod')
  const colors = params.getAll('color')
  const curParam = params.get('cur') as PiCurrency | null
  const currency: PiCurrency = curParam && PI_CURRENCIES.includes(curParam) ? curParam : 'NTD'
  const unit: Unit = params.get('unit') === 'Meter' ? 'Meter' : 'Yard'
  const demo = params.get('demo') === '1'
  const panelKey = params.get('pv') ?? ''
  const panelMerged = params.get('merge') === '1'
  // 營運／單據兩個視角（單據視角 2026/12/16）；預設營運，不寫進網址
  const view: 'ops' | 'docs' = params.get('view') === 'docs' ? 'docs' : 'ops'
  const docKeys = params.getAll('doc')
  const update = useCallback(
    (patch: Record<string, string | string[] | undefined>) =>
      setParams(
        (prevParams) => {
          const next = new URLSearchParams(prevParams)
          for (const [k, v] of Object.entries(patch)) {
            next.delete(k)
            if (Array.isArray(v)) v.forEach((x) => next.append(k, x))
            else if (v) next.set(k, v)
          }
          return next
        },
        { replace: true },
      ),
    [setParams],
  )
  const setPreset = (v: Preset) => update({ period: v === 'year' ? undefined : v, ...(v === 'custom' ? {} : { from: undefined, to: undefined }) })
  const isDefault =
    preset === 'year' && customerIds.length === 0 && productKeys.length === 0 && colors.length === 0 && unit === 'Yard' && currency === 'NTD' && !demo && docKeys.length === 0
  const resetAll = () => update({ period: undefined, from: undefined, to: undefined, cust: [], prod: [], color: [], doc: [], unit: undefined, cur: undefined, demo: undefined })
  const openPanel = (key: string) => update({ pv: key, merge: undefined })
  const closePanel = useCallback(() => update({ pv: undefined, merge: undefined }), [update])

  const period = periodOf(preset, customFrom, customTo)
  const prev = previousPeriod(period)
  const trendEnd = period.to.subtract(1, 'day').startOf('month')
  const trendStart = trendEnd.subtract(11, 'month')

  // 一次算完「上一期～本期」與「近 12 個月趨勢」涵蓋的範圍，之後各區塊再各自篩
  const allLines = useMemo<ShipmentLine[]>(() => {
    if (demo) {
      const productList = [...new Map(products.map((p) => [p.productName, { key: p.id, name: p.productName }])).values()].slice(0, 14)
      return demoShipmentLines(
        productList.length > 0 ? productList : [{ key: 'demo-a', name: '示範產品 A' }, { key: 'demo-b', name: '示範產品 B' }],
        customers.length > 0 ? customers.map((c) => c.id) : ['示範客戶'],
        dayjs().startOf('month'),
      )
    }
    const docs: DashboardDocs = {
      shippingOrders,
      fabricLabels,
      goodsReceipts,
      purchaseOrders,
      dyeOrders,
      secondaryProcessingOrders,
      packingNotices,
      products,
      customers,
      abnormalNotices,
    }
    const from = prev.from.isBefore(trendStart) ? prev.from : trendStart
    return shipmentLines(docs, { from, to: period.to }, rates)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demo, shippingOrders, fabricLabels, goodsReceipts, purchaseOrders, dyeOrders, secondaryProcessingOrders, packingNotices, products, customers, abnormalNotices, rates, period.from.valueOf(), period.to.valueOf()])

  // 多選：沒選＝全部；選了多個就全部加總
  const custSet = new Set(customerIds)
  const prodSet = new Set(productKeys)
  const colorSet = new Set(colors)
  const keepLine = (l: { customerId: string; productKey: string; color: string }) =>
    (custSet.size === 0 || custSet.has(l.customerId)) &&
    (prodSet.size === 0 || prodSet.has(l.productKey)) &&
    (colorSet.size === 0 || colorSet.has(l.color))
  // 布卷沒有客戶；產品以分支比對，沒有分支的舊布卷以品名比對（產品鍵本來就是品名）
  const keepLabel = (l: { productId?: string; productName: string; color: string }) =>
    (prodSet.size === 0 || prodSet.has(l.productId ?? '') || prodSet.has(l.productName)) && (colorSet.size === 0 || colorSet.has(l.color))
  const filtered = allLines.filter(keepLine)
  const inRange = (l: ShipmentLine, p: Period) => {
    const d = dayjs(l.shipDate)
    return !d.isBefore(p.from) && d.isBefore(p.to)
  }
  const current = filtered.filter((l) => inRange(l, period))
  const totals = summarize(current)
  const prevTotals = summarize(filtered.filter((l) => inRange(l, prev)))

  // ---- 顯示換算
  const converted = currency !== 'NTD' || totals.hasForeign
  const moneyTitle = converted ? `${FX_NOTE}（${currencyRateText(currency, rates, profile?.fxUpdatedAt)}）` : undefined
  const money = (ntd: number | undefined) => (ntd == null ? '-' : formatMoney(fromNtd(ntd, currency, rates), currency))
  const perUnit = (ntdPerYard: number | undefined) =>
    ntdPerYard == null || !Number.isFinite(ntdPerYard)
      ? '-'
      : formatMoney(fromNtd(unit === 'Meter' ? ntdPerYard / YARD_TO_METER : ntdPerYard, currency, rates), currency)
  const qty = (yard: number) =>
    `${Math.round(unit === 'Meter' ? yard * YARD_TO_METER : yard).toLocaleString('zh-TW')} ${unit === 'Meter' ? 'M' : 'Y'}`
  const unitLabel = unit === 'Meter' ? '米' : '碼'

  const avgPrice = totals.pricedYard > 0 ? totals.revenueNtd / totals.pricedYard : undefined
  const avgCost = totals.costedYard > 0 ? totals.costNtd / totals.costedYard : undefined
  const profit = totals.marginRevenueNtd > 0 ? totals.marginRevenueNtd - totals.marginCostNtd : undefined
  const margin = totals.marginRevenueNtd > 0 && profit != null ? profit / totals.marginRevenueNtd : undefined
  // 毛利只算追得到成本的出貨：卡片上寫出涵蓋多少出貨量、對應多少營收，免得拿「毛利 ÷ 營收」驗算對不上
  const costCoverage = totals.yard > 0 ? Math.min(1, totals.costedYard / totals.yard) : undefined
  const partialCost = costCoverage != null && costCoverage < 0.995
  const prevAvgPrice = prevTotals.pricedYard > 0 ? prevTotals.revenueNtd / prevTotals.pricedYard : undefined
  const prevAvgCost = prevTotals.costedYard > 0 ? prevTotals.costNtd / prevTotals.costedYard : undefined
  const prevProfit = prevTotals.marginRevenueNtd > 0 ? prevTotals.marginRevenueNtd - prevTotals.marginCostNtd : undefined

  // ---- 庫存（目前快照，不受期間影響；選了產品時只看該產品）
  const stock = stockTotals(fabricLabels, keepLabel)

  // ---- 已訂未出（目前狀態，不受期間影響；只算生效的表1，決策199）
  const allOpenLines = useMemo(() => openOrderLines(packingNotices, shippingOrders), [packingNotices, shippingOrders])
  const openLines = allOpenLines.filter(keepLine)
  const open = openOrderTotals(openLines)
  const allProduction = useMemo(
    () => inProductionLines(purchaseOrders, dyeOrders, secondaryProcessingOrders),
    [purchaseOrders, dyeOrders, secondaryProcessingOrders],
  )
  const abnormal = abnormalTotals(
    abnormalNotices,
    period,
    (n) =>
      (custSet.size === 0 || custSet.has(n.customerId ?? '')) &&
      (prodSet.size === 0 || prodSet.has(n.productId ?? '') || prodSet.has(n.productName)) &&
      (colorSet.size === 0 || colorSet.has(n.color)),
  )
  const abnormalRate = totals.yard > 0 ? abnormal.abnormalYard / totals.yard : undefined

  // ---- 趨勢（近 12 個月）
  const months = Array.from({ length: 12 }, (_, i) => trendStart.add(i, 'month'))
  const monthly = groupTotals(filtered, (l) => dayjs(l.shipDate).format('YYYY-MM'))
  const trend = months.map((m) => {
    const t = monthly.get(m.format('YYYY-MM'))
    return {
      month: m.format('YY/MM'),
      qty: t ? (unit === 'Meter' ? t.yard * YARD_TO_METER : t.yard) : 0,
      revenue: t ? fromNtd(t.revenueNtd, currency, rates) : 0,
    }
  })

  // ---- 前 10 名：產品可切換依營收／依銷量，客戶可切換依營收／毛利／毛利率；看不到售價者一律用銷量
  const byProduct = groupTotals(current, (l) => l.productKey)
  const byCustomer = groupTotals(current, (l) => l.customerId)
  const productById = new Map(products.map((p) => [p.id, p]))
  // 產品以分支為單位：同品名有多個分支時附上序號與幅寬，才分得出 44 吋與 72 吋
  const productName = (key: string) => {
    const p = productById.get(key)
    if (!p) return allLines.find((l) => l.productKey === key)?.productName ?? allOpenLines.find((l) => l.productKey === key)?.productName ?? key
    return branchLabel(p, products)
  }
  const customerName = (id: string) => customers.find((c) => c.id === id)?.shortName ?? id
  const productRanking = [...byProduct]
    .map(([k, t]) => ({
      name: productName(k),
      value: productByQty ? t.yard : t.revenueNtd,
      title: [`銷量 ${qty(t.yard)}`, canPrice ? `營收 ${money(t.revenueNtd)}` : undefined].filter(Boolean).join('\n'),
    }))
    .sort((a, b) => b.value - a.value)
  const formatRankValue = (v: number) => (canPrice ? money(v) : qty(v))
  // 客戶別毛利（決策199）：毛利與毛利率只算有成本資料的出貨，與毛利卡片同一個口徑
  const customerRows: CustomerRow[] = [...byCustomer].map(([k, t]) => {
    const profitNtd = t.marginRevenueNtd > 0 ? t.marginRevenueNtd - t.marginCostNtd : undefined
    return {
      name: customerName(k),
      yard: t.yard,
      revenue: t.revenueNtd,
      profit: profitNtd,
      margin: profitNtd != null ? profitNtd / t.marginRevenueNtd : undefined,
      coverage: t.yard > 0 ? Math.min(1, t.costedYard / t.yard) : 0,
    }
  })

  // ---- 篩選選項：客戶、產品取自主檔（產品依類別分組），另補上單據裡有、主檔對不到的
  const customerOptions: MultiOption[] = [
    ...customers.map((c) => ({ value: c.id, label: c.shortName, hint: c.code })),
    ...[...new Set(allLines.map((l) => l.customerId))].filter((id) => !customers.some((c) => c.id === id)).map((id) => ({ value: id, label: id })),
  ]
  const productOptions: MultiOption[] = [
    ...[...products]
      .sort((a, b) => Number(a.categoryCode) - Number(b.categoryCode) || a.productName.localeCompare(b.productName) || a.sortNo.localeCompare(b.sortNo))
      .map((p) => ({ value: p.id, label: branchLabel(p, products), group: categoryLabel(p.categoryCode), hint: `${p.productCode}-${p.sortNo}` })),
    ...[...new Set([...allLines, ...allOpenLines].map((l) => l.productKey))]
      .filter((k) => !productById.has(k))
      .map((k) => ({ value: k, label: k, group: '未對應產品主檔' })),
  ]
  // 顏色選項跟著產品走：選了產品只列該產品出過貨、有訂單或有庫存的顏色
  const colorOptions: MultiOption[] = [
    ...new Set(
      [
        ...[...allLines, ...allOpenLines].filter((l) => prodSet.size === 0 || prodSet.has(l.productKey)).map((l) => l.color),
        ...fabricLabels
          .filter((l) => l.status === '在庫' && (prodSet.size === 0 || prodSet.has(l.productId ?? '') || prodSet.has(l.productName)))
          .map((l) => l.color),
      ].filter(Boolean),
    ),
  ]
    .sort((a, b) => a.localeCompare(b, 'zh-Hant'))
    .map((c) => ({ value: c, label: c }))
  const selectedTags = [
    ...customerIds.map((v) => ({ key: 'cust', v, text: `客戶：${customerOptions.find((o) => o.value === v)?.label ?? v}` })),
    ...productKeys.map((v) => ({ key: 'prod', v, text: `產品：${productName(v)}` })),
    ...colors.map((v) => ({ key: 'color', v, text: `顏色：${v}` })),
    ...docKeys.map((v) => ({ key: 'doc', v, text: `單據：${v}` })),
  ]
  // 單據視角：只列看得到的單據
  const visibleDocs = FLOW_DOCS.filter((d) => perms.canView(d))
  const docOptions: MultiOption[] = visibleDocs.map((d) => ({ value: d, label: FLOW_DOC_LABELS[d] }))
  const removeTag = (key: string, v: string) => update({ [key]: params.getAll(key).filter((x) => x !== v) })

  // ---- 產品檢視（滑出面板）
  const panelProduct = productById.get(panelKey)
  const panelName = panelProduct?.productName ?? productName(panelKey)
  const siblingCount = products.filter((p) => p.productName === panelName).length
  const panelMatch = (l: { productKey: string; productName: string }) =>
    panelMerged ? l.productName === panelName : l.productKey === panelKey
  const panelLabelMatch = (l: { productId?: string; productName: string }) =>
    panelMerged ? l.productName === panelName : l.productId ? l.productId === panelKey : l.productName === panelKey

  const sparse = !demo && current.length < 5

  return (
    <section className="mb-6 overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      {/* 儀表板整體是一張卡片：標題與篩選列在上方，內容區塊用細框分隔、間距收緊 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-5 w-5 text-brand-dark" />
          <h2 className="text-lg font-semibold text-ink">營運儀表板</h2>
          <div className="flex overflow-hidden rounded-md border border-input text-sm" role="tablist" aria-label="儀表板視角">
            {(
              [
                ['ops', '營運'],
                ['docs', '單據'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={view === k}
                onClick={() => update({ view: k === 'docs' ? 'docs' : undefined, pv: undefined, merge: undefined })}
                className={`px-3 py-1 ${view === k ? 'bg-brand text-white' : 'bg-card text-ink hover:bg-muted'}`}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground">
            {period.from.format('YYYY/MM/DD')}～{period.to.subtract(1, 'day').format('YYYY/MM/DD')}
          </span>
        </div>
        {/* 篩選列：同一列、在所有圖表上方 */}
        <div className="flex flex-wrap items-end gap-2">
          <select className={selectClass} value={preset} onChange={(e) => setPreset(e.target.value as Preset)} aria-label="期間">
            {PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
          {preset === 'custom' && (
            <>
              <Input type="date" className="h-9 w-36 bg-card" value={customFrom} onChange={(e) => update({ from: e.target.value })} />
              <span className="pb-2 text-xs text-muted-foreground">～</span>
              <Input type="date" className="h-9 w-36 bg-card" value={customTo} onChange={(e) => update({ to: e.target.value })} />
            </>
          )}
          <MultiSelect label="客戶" allLabel="全部客戶" options={customerOptions} value={customerIds} onChange={(v) => update({ cust: v })} />
          <MultiSelect
            label="產品"
            allLabel="全部產品"
            options={productOptions}
            value={productKeys}
            onChange={(v) => {
              // 換了產品就只留還在新產品底下的顏色，免得篩出空畫面
              const stillValid = new Set(
                [...allLines, ...allOpenLines].filter((l) => v.length === 0 || v.includes(l.productKey)).map((l) => l.color),
              )
              update({ prod: v, color: colors.filter((c) => stillValid.has(c)) })
            }}
          />
          <MultiSelect label="顏色" allLabel="全部顏色" options={colorOptions} value={colors} onChange={(v) => update({ color: v })} />
          {view === 'docs' && <MultiSelect label="單據" allLabel="全部單據" options={docOptions} value={docKeys} onChange={(v) => update({ doc: v })} />}
          {view === 'ops' && (
            <>
              <select className={selectClass} value={unit} onChange={(e) => update({ unit: e.target.value === 'Meter' ? 'Meter' : undefined })} aria-label="單位">
                <option value="Yard">碼（Y）</option>
                <option value="Meter">米（M）</option>
              </select>
              {(canPrice || canCost) && (
                <select
                  className={selectClass}
                  value={currency}
                  onChange={(e) => update({ cur: e.target.value === 'NTD' ? undefined : e.target.value })}
                  aria-label="顯示幣別"
                >
                  {PI_CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              )}
              <label className="flex h-9 items-center gap-1.5 rounded-md border border-input bg-card px-2 text-sm text-ink shadow-xs">
                <input type="checkbox" checked={demo} onChange={(e) => update({ demo: e.target.checked ? '1' : undefined })} />
                示範數據
              </label>
            </>
          )}
          {!isDefault && (
            <button
              type="button"
              className="flex h-9 items-center gap-1 rounded-md border border-input bg-card px-2 text-sm text-ink shadow-xs hover:bg-muted"
              onClick={resetAll}
              title="期間、客戶、產品、顏色、單位、幣別一次回到預設（今年、全部、碼、NTD）"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              全部重設
            </button>
          )}
        </div>
      </div>
      {(selectedTags.length > 0 || (productKeys.length === 1 && !panelKey && view === 'ops')) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2">
          {selectedTags.map((t) => (
            <span key={`${t.key}-${t.v}`} className="flex items-center gap-1 rounded-full border border-border bg-muted/50 py-0.5 pr-1 pl-2.5 text-xs text-ink">
              {t.text}
              <button type="button" className="rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-ink" onClick={() => removeTag(t.key, t.v)} aria-label={`移除${t.text}`}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {productKeys.length === 1 && view === 'ops' && (
            <button
              type="button"
              className="ml-auto flex items-center gap-1 rounded-md border border-brand px-2 py-1 text-xs font-medium text-brand-dark hover:bg-brand/10"
              onClick={() => openPanel(productKeys[0])}
            >
              <PanelRightOpen className="h-3.5 w-3.5" />
              查看「{productName(productKeys[0])}」產品檢視
            </button>
          )}
        </div>
      )}

      {view === 'docs' ? (
        <DocsView
          period={period}
          months={months}
          filter={{ customers: custSet, products: prodSet, colors: colorSet, docs: new Set(docKeys) }}
          visibleDocs={visibleDocs}
          customerName={customerName}
        />
      ) : (
      <div className="space-y-3 p-4">
      {demo && (
        <div className="flex items-start gap-2 rounded-lg border border-accent-blue/30 bg-accent-blue/10 px-3 py-2 text-sm text-ink-body">
          <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-accent-blue" />
          <span>
            目前顯示的是<strong>示範數據</strong>：以固定規則產生的近 12 個月出貨（出貨量、營收、成本、毛利、排名與產品明細），只用來檢視版面與算法，<strong>不影響任何單據</strong>；庫存與表9 仍為實際資料。關閉右上角「示範數據」即回到實際資料。
          </span>
        </div>
      )}
      {sparse && (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          這段期間已完成的出貨只有 {current.length} 筆，圖表會很空。可以調整期間，或勾選右上角「示範數據」看完整版面。
        </p>
      )}

      {/* 重點數字 */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-4 2xl:grid-cols-8">
        <Kpi label="出貨量" value={qty(totals.yard)} delta={change(totals.yard, prevTotals.yard)} />
        {canPrice && (
          <Kpi label="營收" value={money(totals.revenueNtd)} title={moneyTitle} delta={change(totals.revenueNtd, prevTotals.revenueNtd)} />
        )}
        {canPrice && (
          <Kpi label={`平均售價／${unitLabel}`} value={perUnit(avgPrice)} title={moneyTitle} delta={change(avgPrice, prevAvgPrice)} />
        )}
        {canCost && (
          <Kpi
            label={`平均每${unitLabel}成本`}
            value={perUnit(avgCost)}
            title={currency !== 'NTD' ? moneyTitle : undefined}
            delta={change(avgCost, prevAvgCost)}
            invert
          />
        )}
        {canMargin && (
          <Kpi
            label="毛利（毛利率）"
            value={`${money(profit)}`}
            sub={`毛利率 ${formatPct(margin)}`}
            note={partialCost && profit != null ? `依 ${formatPct(costCoverage)} 出貨量計算（對應營收 ${money(totals.marginRevenueNtd)}）` : undefined}
            title={moneyTitle}
            delta={change(profit, prevProfit)}
          />
        )}
        {canSeeOrders && (
          <Kpi
            label="已訂未出"
            value={qty(open.remaining)}
            sub={`已排 ${qty(open.scheduled)}／未排 ${qty(open.unscheduled)}`}
            title="生效中的表1 還沒出完的量（下單量－已出貨；已出完或已結案的列不算）。已排＝已排上表8 但還沒出。目前狀態，不受期間影響。"
          />
        )}
        <Kpi label="可用庫存" value={qty(stock.availableYard)} sub={`預留中 ${qty(stock.reservedYard)}`} />
        <Kpi
          label="表9 異常率"
          value={formatPct(abnormalRate)}
          sub={`客訴異常數量 ${qty(abnormal.abnormalYard)}`}
          title="期間內受理的表9 客訴異常數量 ÷ 期間內出貨量。異常數量不論退貨、扣款或換貨都算；客訴的貨可能是前期出的。"
          invert
        />
      </div>
      {canCost && totals.incompleteReceipts.size > 0 && (
        <p className="text-xs text-muted-foreground">
          有 {totals.incompleteReceipts.size} 批（或未填布卷的出貨）成本資料不完整（缺單價或對不到上游單據），
          {partialCost && <>約 {formatPct(1 - (costCoverage ?? 0))} 出貨量</>}未計入平均成本與毛利；毛利率只代表有成本資料的出貨。
        </p>
      )}

      {/* 趨勢：兩個量級不同的數字分成兩張圖，不做雙軸 */}
      <div className={`grid grid-cols-1 gap-3 ${canPrice ? 'lg:grid-cols-2' : ''}`}>
        <TrendChart title={`每月出貨量（${unit === 'Meter' ? 'M' : 'Y'}）`} data={trend} dataKey="qty" format={(v) => qty(unit === 'Meter' ? v / YARD_TO_METER : v)} />
        {canPrice && (
          <TrendChart
            title={`每月營收（${currency}）`}
            data={trend}
            dataKey="revenue"
            format={(v) => formatMoney(v, currency)}
            note={moneyTitle}
          />
        )}
      </div>

      {/* 前 10 名：圓餅（環狀）＋清單 */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <RankingPie
          title={productByQty ? '銷量前 10 名產品' : '營收前 10 名產品'}
          ranking={productRanking}
          format={productByQty ? qty : formatRankValue}
          note={productByQty ? undefined : moneyTitle}
          extra={
            canPrice ? (
              <select
                className={`${selectClass} h-8`}
                value={productRankMetric}
                onChange={(e) => setProductRankMetric(e.target.value === 'yard' ? 'yard' : 'revenue')}
                aria-label="產品排名依據"
              >
                <option value="revenue">依營收</option>
                <option value="yard">依銷量</option>
              </select>
            ) : undefined
          }
        />
        <CustomerRanking
          rows={customerRows}
          canPrice={canPrice}
          canMargin={canMargin}
          rankBy={(r) => (canPrice ? r.revenue : r.yard)}
          format={formatRankValue}
          money={money}
          note={canPrice ? moneyTitle : undefined}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <StockBar stock={stock} qty={qty} />
        <div className="rounded-lg border border-border">
          <div className="px-3 pt-2.5 pb-1">
            <h3 className="text-sm font-semibold text-ink">表9 異常（期間內客訴）</h3>
          </div>
          <div className="grid grid-cols-2 gap-3 px-3 pb-3 text-sm">
            <Stat label="件數" value={`${abnormal.count} 件`} />
            <Stat label="異常數量" value={qty(abnormal.abnormalYard)} />
            <Stat label="其中退貨" value={qty(abnormal.returnYard)} />
            <Stat label="扣款金額" value={abnormal.hasDeductionAmount ? formatMoney(fromNtd(abnormal.deductionNtd, currency, rates), currency) : '-'} />
            <p className="col-span-2 text-xs text-muted-foreground">
              異常數量為客訴登記的數量（含退貨、扣款、換貨）；其中退貨只計選了退貨的碼數。另列，不影響營收與毛利。
            </p>
          </div>
        </div>
      </div>

      <ProductTable
        lines={current}
        productName={productName}
        canPrice={canPrice}
        canCost={canCost}
        money={money}
        perUnit={perUnit}
        qty={qty}
        unitLabel={unitLabel}
        moneyTitle={moneyTitle}
        toPerUnit={(ntdPerYard) => fromNtd(unit === 'Meter' ? ntdPerYard / YARD_TO_METER : ntdPerYard, currency, rates)}
        toMoney={(ntd) => fromNtd(ntd, currency, rates)}
        toQty={(yard) => (unit === 'Meter' ? yard * YARD_TO_METER : yard)}
        formatMoneyValue={(v) => formatMoney(v, currency)}
        qtyUnit={unit === 'Meter' ? 'M' : 'Y'}
        onOpen={openPanel}
        stockOf={(key) => stockTotals(fabricLabels, (l) => (l.productId ? l.productId === key : l.productName === key)).availableYard}
        abnormalOf={(key) => {
          // 有分支比分支；舊單沒記分支者以品名比（產品鍵本身是品名，或該分支的品名）
          const name = productById.get(key)?.productName ?? key
          return abnormalNotices.filter((n) => {
            const d = dayjs(n.noticeDate)
            const sameProduct = n.productId ? n.productId === key : n.productName === name
            return (
              n.kind === '客訴異常' &&
              sameProduct &&
              (custSet.size === 0 || custSet.has(n.customerId ?? '')) &&
              (colorSet.size === 0 || colorSet.has(n.color)) &&
              !d.isBefore(period.from) &&
              d.isBefore(period.to)
            )
          }).length
        }}
      />
      </div>
      )}
      {view === 'ops' && panelKey && (
        <ProductPanel
          title={panelMerged ? `${panelName}（合併 ${siblingCount} 個分支）` : productName(panelKey)}
          subtitle={
            panelProduct
              ? `${categoryLabel(panelProduct.categoryCode)}　產品編號 ${panelProduct.productCode}${panelMerged ? '' : `　產品序號 ${panelProduct.sortNo}`}`
              : undefined
          }
          canMerge={siblingCount > 1}
          merged={panelMerged}
          onToggleMerge={(m) => update({ merge: m ? '1' : undefined })}
          onClose={closePanel}
          periodText={`${period.from.format('YYYY/MM/DD')}～${period.to.subtract(1, 'day').format('YYYY/MM/DD')}`}
          lines={allLines.filter((l) => panelMatch(l) && inRange(l, period))}
          openLines={canSeeOrders ? allOpenLines.filter(panelMatch) : []}
          production={allProduction.filter(panelMatch)}
          stock={stockTotals(fabricLabels, panelLabelMatch)}
          stockByColor={(c) => stockTotals(fabricLabels, (l) => panelLabelMatch(l) && l.color === c).availableYard}
          stockColors={[...new Set(fabricLabels.filter((l) => l.status === '在庫' && panelLabelMatch(l)).map((l) => l.color))]}
          canSeeOrders={canSeeOrders}
          canPrice={canPrice}
          customerName={customerName}
          qty={qty}
          money={money}
          moneyTitle={moneyTitle}
          trend={(() => {
            const m = groupTotals(allLines.filter(panelMatch), (l) => dayjs(l.shipDate).format('YYYY-MM'))
            const data = months.map((mo) => {
              const t = m.get(mo.format('YYYY-MM'))
              return { month: mo.format('YY/MM'), qty: t ? (unit === 'Meter' ? t.yard * YARD_TO_METER : t.yard) : 0, revenue: 0 }
            })
            return (
              <div className="bg-card">
                <TrendChart
                  title={`每月出貨量（${unit === 'Meter' ? 'M' : 'Y'}，近 12 個月）`}
                  data={data}
                  dataKey="qty"
                  format={(v) => qty(unit === 'Meter' ? v / YARD_TO_METER : v)}
                />
              </div>
            )
          })()}
        />
      )}
    </section>
  )
}

/** 產品分支的顯示名稱：同品名有多個分支時附上序號與幅寬（44 吋、72 吋分得開） */
function branchLabel(p: Product, all: Product[]): string {
  const siblings = all.some((o) => o.id !== p.id && o.productName === p.productName)
  return siblings ? `${p.productName}-${p.sortNo}（${p.width}"）` : p.productName
}

function categoryLabel(code: string): string {
  const c = PRODUCT_CATEGORIES.find((x) => x.code === code)
  return c ? `${c.code}-${c.zh}` : code
}

interface CustomerRow {
  name: string
  yard: number
  revenue: number
  profit?: number
  margin?: number
  /** 有成本資料的出貨量占比：毛利只算這一部分 */
  coverage: number
}

type CustomerMetric = 'revenue' | 'profit' | 'margin'

/**
 * 客戶排行（決策199 加上客戶別毛利）：可切換依營收／依毛利／依毛利率。
 * 營收沿用環狀圖；毛利可能為負、毛利率不能加總，改用橫條清單。毛利只算有成本資料的出貨，涵蓋不足時逐列註明。
 */
function CustomerRanking(props: {
  rows: CustomerRow[]
  canPrice: boolean
  canMargin: boolean
  rankBy: (r: CustomerRow) => number
  format: (v: number) => string
  money: (ntd: number | undefined) => string
  note?: string
}) {
  const { rows, canPrice, canMargin, rankBy, format, money, note } = props
  const [metric, setMetric] = useState<CustomerMetric>('revenue')
  const detail = (r: CustomerRow) =>
    [
      `出貨 ${Math.round(r.yard).toLocaleString('zh-TW')} Y`,
      canPrice ? `營收 ${money(r.revenue)}` : undefined,
      canMargin ? `毛利 ${money(r.profit)}　毛利率 ${formatPct(r.margin)}` : undefined,
      canMargin && r.coverage < 0.995 ? `毛利依 ${formatPct(r.coverage)} 出貨量計算` : undefined,
    ]
      .filter(Boolean)
      .join('\n')
  const control = canMargin ? (
    <select className={`${selectClass} h-8`} value={metric} onChange={(e) => setMetric(e.target.value as CustomerMetric)} aria-label="客戶排名依據">
      <option value="revenue">依營收</option>
      <option value="profit">依毛利</option>
      <option value="margin">依毛利率</option>
    </select>
  ) : undefined

  if (metric === 'revenue' || !canMargin) {
    const ranking = rows.map((r) => ({ name: r.name, value: rankBy(r), title: detail(r) })).sort((a, b) => b.value - a.value)
    return (
      <RankingPie title={canPrice ? '營收前 10 名客戶' : '出貨量前 10 名客戶'} ranking={ranking} format={format} note={note} extra={control} />
    )
  }
  const valueOf = (r: CustomerRow) => (metric === 'profit' ? r.profit : r.margin)
  const ranked = rows.filter((r) => valueOf(r) != null).sort((a, b) => (valueOf(b) ?? 0) - (valueOf(a) ?? 0))
  const top = ranked.slice(0, 10)
  const max = Math.max(...top.map((r) => Math.abs(valueOf(r) ?? 0)), 1e-9)
  const missing = rows.length - ranked.length
  const partial = top.some((r) => r.coverage < 0.995)
  return (
    <div className="rounded-lg border border-border">
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
        <h3 className="text-sm font-semibold text-ink" title={note}>
          {metric === 'profit' ? '毛利前 10 名客戶' : '毛利率前 10 名客戶'}
          {note && <span className="ml-1 cursor-help text-xs font-normal text-muted-foreground">ⓘ</span>}
        </h3>
        {control}
      </div>
      <div className="px-3 pt-2 pb-3">
        {top.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">這段期間沒有可計算毛利的出貨</p>
        ) : (
          <ol className="space-y-1.5 text-xs">
            {top.map((r, i) => {
              const v = valueOf(r) ?? 0
              return (
                <li key={r.name} className="grid grid-cols-[1rem_7rem_1fr_6.5rem] items-center gap-2" title={detail(r)}>
                  <span className="text-muted-foreground">{i + 1}</span>
                  <span className="truncate text-ink-body">{r.name}</span>
                  <span className="h-3 overflow-hidden rounded-sm bg-muted">
                    <span
                      className="block h-full rounded-sm"
                      style={{ width: `${(Math.abs(v) / max) * 100}%`, background: v < 0 ? 'var(--destructive)' : 'var(--viz-1)' }}
                    />
                  </span>
                  <span className="text-right tabular-nums text-ink">
                    {metric === 'profit' ? money(v) : formatPct(v)}
                    {r.coverage < 0.995 && <span className="ml-1 text-muted-foreground">*</span>}
                  </span>
                </li>
              )
            })}
          </ol>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          毛利只算有成本資料的出貨（與毛利卡片同一口徑）{partial && '；* 表示該客戶部分出貨缺成本，滑鼠移上去看涵蓋比例'}
          {missing > 0 && `；另有 ${missing} 個客戶完全沒有成本資料，未列入`}。
        </p>
      </div>
    </div>
  )
}

function currencyRateText(currency: PiCurrency, rates: FxRates, updatedAt?: string): string {
  const shown = currency === 'NTD' ? '外幣營收依公司資訊匯率換算成 NTD' : `1 ${currency} = ${rates[currency]} NTD`
  return updatedAt ? `${shown}，匯率 ${dayjs(updatedAt).format('YYYY/MM/DD')} 更新` : shown
}

/** 與上一期相比；上一期為 0 或算不出來時不顯示 */
function change(cur: number | undefined, prev: number | undefined): number | undefined {
  if (cur == null || prev == null || !Number.isFinite(cur) || !Number.isFinite(prev) || prev === 0) return undefined
  return (cur - prev) / Math.abs(prev)
}

function Kpi(props: { label: string; value: string; sub?: string; note?: string; title?: string; delta?: number; invert?: boolean }) {
  const { label, value, sub, note, title, delta, invert } = props
  // 成本、異常率上升是壞事：箭頭方向照實際增減，顏色反過來
  const good = delta == null ? undefined : invert ? delta < 0 : delta > 0
  return (
    <div className="bg-card px-3 py-2.5">
      <div>
        <div className="text-xs text-muted-foreground">{label}</div>
        <div
          className={`mt-1 whitespace-nowrap text-lg font-semibold text-ink ${title ? 'cursor-help underline decoration-muted-foreground decoration-dotted underline-offset-4' : ''}`}
          title={title}
        >
          {value}
        </div>
        {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
        {note && <div className="text-xs text-muted-foreground">{note}</div>}
        {delta != null && (
          <div className={`mt-1 flex items-center gap-0.5 text-xs ${good ? 'text-success' : 'text-destructive'}`}>
            {delta >= 0 ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />}
            {formatPct(Math.abs(delta))}
            <span className="ml-1 text-muted-foreground">較上一期</span>
          </div>
        )}
      </div>
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-semibold text-ink">{value}</div>
    </div>
  )
}

function TrendChart(props: {
  title: string
  data: { month: string; qty: number; revenue: number }[]
  dataKey: 'qty' | 'revenue'
  format: (v: number) => string
  note?: string
}) {
  const { title, data, dataKey, format, note } = props
  return (
    <div className="rounded-lg border border-border">
      <div className="px-3 pt-2.5">
        <h3 className="text-sm font-semibold text-ink" title={note}>
          {title}
          {note && <span className="ml-1 cursor-help text-xs font-normal text-muted-foreground">ⓘ</span>}
        </h3>
      </div>
      <div className="h-52 px-2 pb-2">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
            <CartesianGrid vertical={false} stroke="var(--viz-grid)" />
            <XAxis dataKey="month" tick={{ fontSize: 11, fill: 'var(--viz-axis)' }} axisLine={false} tickLine={false} />
            <YAxis
              tick={{ fontSize: 11, fill: 'var(--viz-axis)' }}
              axisLine={false}
              tickLine={false}
              width={56}
              tickFormatter={(v: number) => compact(v)}
            />
            <Tooltip
              cursor={{ fill: 'var(--viz-grid)', opacity: 0.5 }}
              formatter={(v) => [format(Number(v)), dataKey === 'qty' ? '出貨量' : '營收']}
              itemStyle={{ color: 'var(--foreground, #0b0b0b)' }}
              labelFormatter={(l) => `20${l}`}
            />
            <Bar dataKey={dataKey} fill="var(--viz-1)" radius={[4, 4, 0, 0]} maxBarSize={28} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

/** 座標軸刻度：千、萬簡寫，不帶小數 */
function compact(v: number): string {
  if (Math.abs(v) >= 10000) return `${Math.round(v / 10000).toLocaleString('zh-TW')}萬`
  if (Math.abs(v) >= 1000) return `${Math.round(v / 1000).toLocaleString('zh-TW')}千`
  return Math.round(v).toLocaleString('zh-TW')
}

/**
 * 前 10 名的環狀圖。類別色只有 8 個（固定順序、不循環），故前 8 名各一色，第 9 名以後併成灰色「其他」；
 * 右側清單完整列出前 10 名的數值與比例，第 9、10 名標示在「其他」裡。比例為整數、合計 100%。
 */
function RankingPie(props: {
  title: string
  ranking: { name: string; value: number; title?: string }[]
  format: (v: number) => string
  note?: string
  /** 標題列右側的控制項（如客戶排名依據） */
  extra?: ReactNode
}) {
  const { title, ranking, format, note, extra } = props
  const total = ranking.reduce((s, r) => s + r.value, 0)
  const top = ranking.slice(0, 8)
  const restValue = ranking.slice(8).reduce((s, r) => s + r.value, 0)
  const slices = [...top.map((r, i) => ({ ...r, color: SLICE_COLORS[i] })), ...(restValue > 0 ? [{ name: '其他', value: restValue, color: OTHER_COLOR }] : [])]
  const shares = integerShares(slices.map((s) => s.value))
  return (
    <div className="rounded-lg border border-border">
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
        <h3 className="text-sm font-semibold text-ink" title={note}>
          {title}
          {note && <span className="ml-1 cursor-help text-xs font-normal text-muted-foreground">ⓘ</span>}
        </h3>
        {extra}
      </div>
      <div className="px-3 pb-3">
        {total <= 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">這段期間沒有資料</p>
        ) : (
          <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[180px_1fr]">
            <div className="h-44">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={slices} dataKey="value" nameKey="name" innerRadius="58%" outerRadius="95%" paddingAngle={1} stroke="var(--card)" strokeWidth={2}>
                    {slices.map((s) => (
                      <Cell key={s.name} fill={s.color} />
                    ))}
                  </Pie>
                  <Tooltip
                    itemStyle={{ color: 'var(--foreground, #0b0b0b)' }}
                    formatter={(v, n) => [`${format(Number(v))}（${shares[slices.findIndex((s) => s.name === n)]}%）`, String(n)]} />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <ol className="space-y-0.5 text-xs">
              {ranking.slice(0, 10).map((r, i) => (
                <li key={r.name} className="flex items-center gap-2" title={r.title}>
                  <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: i < 8 ? SLICE_COLORS[i] : OTHER_COLOR }} />
                  <span className="w-4 text-muted-foreground">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-ink-body">{r.name}</span>
                  <span className="tabular-nums text-ink">{format(r.value)}</span>
                  <span className="w-10 text-right tabular-nums text-muted-foreground">
                    {i < 8 ? `${shares[i]}%` : formatPct(r.value / total)}
                  </span>
                </li>
              ))}
              {restValue > 0 && (
                <li className="flex items-center gap-2 border-t border-border pt-1 text-muted-foreground">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: OTHER_COLOR }} />
                  <span className="flex-1">其他（第 9 名以後，共 {ranking.length - 8} 項）</span>
                  <span className="tabular-nums">{format(restValue)}</span>
                  <span className="w-10 text-right tabular-nums">{shares[shares.length - 1]}%</span>
                </li>
              )}
            </ol>
          </div>
        )}
      </div>
    </div>
  )
}

function StockBar({ stock, qty }: { stock: { availableYard: number; reservedYard: number; defectYard: number }; qty: (y: number) => string }) {
  const parts = [
    { label: '可用', value: stock.availableYard, color: 'var(--viz-1)' },
    { label: '預留中', value: stock.reservedYard, color: 'var(--viz-2)' },
    { label: '瑕疵／報廢', value: stock.defectYard, color: 'var(--viz-other)' },
  ]
  const total = parts.reduce((s, p) => s + p.value, 0)
  const shares = integerShares(parts.map((p) => p.value))
  return (
    <div className="rounded-lg border border-border lg:col-span-2">
      <div className="px-3 pt-2.5 pb-1">
        <h3 className="text-sm font-semibold text-ink">庫存組成（目前）</h3>
      </div>
      <div className="space-y-2 px-3 pb-3">
        {/* 堆疊條：段與段之間留 2px 間隙 */}
        <div className="flex h-5 w-full gap-[2px] overflow-hidden rounded">
          {total > 0 &&
            parts.map((p) =>
              p.value > 0 ? (
                <div key={p.label} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} title={`${p.label} ${qty(p.value)}`} />
              ) : null,
            )}
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
          {parts.map((p, i) => (
            <span key={p.label} className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} />
              <span className="text-muted-foreground">{p.label}</span>
              <span className="font-medium text-ink">{qty(p.value)}</span>
              <span className="text-xs text-muted-foreground">{shares[i]}%</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  )
}

type ChartMetric = 'revenue' | 'yard' | 'margin' | 'cost'

interface ProductRow {
  key: string
  name: string
  t: Totals
  yard: number
  revenue: number
  price?: number
  cost?: number
  margin?: number
  stock: number
  abnormal: number
}

const CHART_TOP = 15
const COST_PARTS = [
  { key: 'greige', label: '胚布', color: 'var(--viz-1)' },
  { key: 'dye', label: '染整', color: 'var(--viz-2)' },
  { key: 'secondary', label: '二次加工', color: 'var(--viz-3)' },
  { key: 'finished', label: '成品直採', color: 'var(--viz-4)' },
] as const

/**
 * 產品明細的圖表檢視：前 15 名橫條圖，單一顏色、由大到小。
 * 「每碼成本」改為堆疊條，拆成胚布／染整／二次加工／成品直採，看得出成本結構；滑鼠移上去看該產品完整數字。
 */
function ProductChart(props: {
  rows: ProductRow[]
  metric: ChartMetric
  canPrice: boolean
  canCost: boolean
  money: (ntd: number | undefined) => string
  perUnit: (ntdPerYard: number | undefined) => string
  qty: (yard: number) => string
  moneyTitle?: string
  toPerUnit: (ntdPerYard: number) => number
  toMoney: (ntd: number) => number
  toQty: (yard: number) => number
  formatMoneyValue: (v: number) => string
  qtyUnit: string
  onOpen: (key: string) => void
}) {
  const { rows, metric, canPrice, canCost, money, perUnit, qty, moneyTitle, toPerUnit, toMoney, toQty, formatMoneyValue, qtyUnit, onOpen } = props
  const openFromBar = (entry: unknown) => {
    const row = (entry as { payload?: { row?: ProductRow } } | undefined)?.payload?.row
    if (row) onOpen(row.key)
  }
  const valueOf = (r: ProductRow) =>
    metric === 'revenue' ? r.revenue : metric === 'yard' ? r.yard : metric === 'margin' ? (r.margin ?? -Infinity) : (r.cost ?? -Infinity)
  const ranked = rows.filter((r) => Number.isFinite(valueOf(r))).sort((a, b) => valueOf(b) - valueOf(a))
  const top = ranked.slice(0, CHART_TOP)
  const perPart = (part: number, t: Totals) => (t.costedYard > 0 ? toPerUnit(part / t.costedYard) : 0)
  const data = top.map((r) => ({
    name: r.name,
    row: r,
    value:
      metric === 'revenue'
        ? toMoney(r.revenue)
        : metric === 'yard'
          ? toQty(r.yard)
          : metric === 'margin'
            ? Math.round((r.margin ?? 0) * 100)
            : 0,
    greige: perPart(r.t.costParts.greige, r.t),
    dye: perPart(r.t.costParts.dye, r.t),
    secondary: perPart(r.t.costParts.secondary, r.t),
    finished: perPart(r.t.costParts.finished, r.t),
  }))
  const fmt = (v: number) =>
    metric === 'revenue' || metric === 'cost'
      ? formatMoneyValue(v)
      : metric === 'yard'
        ? `${Math.round(v).toLocaleString('zh-TW')} ${qtyUnit}`
        : `${v}%`
  const height = Math.max(160, top.length * 26 + 40)
  if (top.length === 0) return <p className="py-6 text-center text-sm text-muted-foreground">這段期間沒有可排名的資料</p>
  return (
    <div className="px-2 pb-2" title={metric === 'revenue' ? moneyTitle : undefined}>
      {metric === 'cost' && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 px-2 pb-1 text-xs text-muted-foreground">
          {COST_PARTS.map((p) => (
            <span key={p.key} className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} />
              {p.label}
            </span>
          ))}
        </div>
      )}
      <div style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 80, bottom: 4, left: 8 }} barCategoryGap={4}>
            <CartesianGrid horizontal={false} stroke="var(--viz-grid)" />
            <XAxis
              type="number"
              tick={{ fontSize: 11, fill: 'var(--viz-axis)' }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(v: number) => (metric === 'margin' ? `${v}%` : compact(v))}
            />
            <YAxis
              type="category"
              dataKey="name"
              width={96}
              tick={{ fontSize: 11, fill: 'var(--foreground, #0b0b0b)' }}
              axisLine={false}
              tickLine={false}
              interval={0}
            />
            <Tooltip
              cursor={{ fill: 'var(--viz-grid)', opacity: 0.5 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const r = (payload[0].payload as { row: ProductRow }).row
                return (
                  <div className="rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
                    <div className="mb-1 font-semibold text-ink">{r.name}</div>
                    <div className="text-ink-body">銷量 {qty(r.yard)}</div>
                    {canPrice && (
                      <div className="text-ink-body">
                        營收 {money(r.revenue)}　平均售價 {perUnit(r.price)}
                      </div>
                    )}
                    {canCost && <div className="text-ink-body">每碼成本 {perUnit(r.cost)}</div>}
                    {canPrice && canCost && <div className="text-ink-body">毛利率 {formatPct(r.margin)}</div>}
                    <div className="text-muted-foreground">
                      可用庫存 {qty(r.stock)}　異常 {r.abnormal} 件
                    </div>
                  </div>
                )
              }}
            />
            {metric === 'cost' ? (
              COST_PARTS.map((p, i) => (
                <Bar
                  key={p.key}
                  dataKey={p.key}
                  stackId="cost"
                  fill={p.color}
                  stroke="var(--card)"
                  strokeWidth={1}
                  radius={i === COST_PARTS.length - 1 ? [0, 4, 4, 0] : 0}
                  maxBarSize={18}
                  cursor="pointer"
                  onClick={openFromBar}
                />
              ))
            ) : (
              <Bar
                dataKey="value"
                fill="var(--viz-1)"
                radius={[0, 4, 4, 0]}
                maxBarSize={18}
                cursor="pointer"
                onClick={openFromBar}
                label={{ position: 'right', fontSize: 11, fill: 'var(--foreground, #0b0b0b)', formatter: (v: unknown) => fmt(Number(v)) }}
              />
            )}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <p className="px-2 text-xs text-muted-foreground">
        點長條可開啟該產品的產品檢視。
        {ranked.length > CHART_TOP && <>共 {ranked.length} 項，只列前 {CHART_TOP} 名；其餘 {ranked.length - CHART_TOP} 項請切換到「表格」。</>}
      </p>
    </div>
  )
}

type SortKey = 'name' | 'yard' | 'revenue' | 'price' | 'cost' | 'margin' | 'stock' | 'abnormal'

function ProductTable(props: {
  lines: ShipmentLine[]
  productName: (key: string) => string
  canPrice: boolean
  canCost: boolean
  money: (ntd: number | undefined) => string
  perUnit: (ntdPerYard: number | undefined) => string
  qty: (yard: number) => string
  unitLabel: string
  moneyTitle?: string
  toPerUnit: (ntdPerYard: number) => number
  toMoney: (ntd: number) => number
  toQty: (yard: number) => number
  formatMoneyValue: (v: number) => string
  qtyUnit: string
  stockOf: (key: string) => number
  abnormalOf: (key: string) => number
  onOpen: (key: string) => void
}) {
  const { lines, productName, canPrice, canCost, money, perUnit, qty, unitLabel, moneyTitle, stockOf, abnormalOf, onOpen } = props
  // 預設圖表檢視：產品一多，表格會把頁面撐得很長（表格檢視則固定高度、內部捲動）
  const [view, setView] = useState<'chart' | 'table'>('chart')
  const metricOptions: { key: ChartMetric; label: string }[] = [
    ...(canPrice ? [{ key: 'revenue' as const, label: '營收' }] : []),
    { key: 'yard', label: '銷量' },
    ...(canPrice && canCost ? [{ key: 'margin' as const, label: '毛利率' }] : []),
    ...(canCost ? [{ key: 'cost' as const, label: `每${unitLabel}成本` }] : []),
  ]
  const [metric, setMetric] = useState<ChartMetric>(canPrice ? 'revenue' : 'yard')
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: canPrice ? 'revenue' : 'yard', desc: true })
  const rows = [...groupTotals(lines, (l) => l.productKey)].map(([key, t]) => {
    const marginRev = t.marginRevenueNtd
    return {
      key,
      name: productName(key),
      t,
      yard: t.yard,
      revenue: t.revenueNtd,
      price: t.pricedYard > 0 ? t.revenueNtd / t.pricedYard : undefined,
      cost: t.costedYard > 0 ? t.costNtd / t.costedYard : undefined,
      margin: marginRev > 0 ? (marginRev - t.marginCostNtd) / marginRev : undefined,
      stock: stockOf(key),
      abnormal: abnormalOf(key),
    }
  })
  rows.sort((a, b) => {
    const av = a[sort.key]
    const bv = b[sort.key]
    const cmp = typeof av === 'string' ? av.localeCompare(String(bv)) : (Number(av ?? -Infinity) - Number(bv ?? -Infinity))
    return sort.desc ? -cmp : cmp
  })
  const head = (key: SortKey, label: string, right = true) => (
    <th
      className={`cursor-pointer whitespace-nowrap px-3 py-2 font-medium ${right ? 'text-right' : 'text-left'}`}
      onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : true }))}
    >
      {label}
      {sort.key === key ? (sort.desc ? ' ▼' : ' ▲') : ''}
    </th>
  )
  const per = (part: number, t: Totals) => (t.costedYard > 0 ? part / t.costedYard : undefined)
  return (
    <div className="rounded-lg border border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2.5 pb-1">
        <h3 className="text-sm font-semibold text-ink">產品明細</h3>
        <div className="flex items-center gap-2">
          {view === 'chart' && (
            <select
              className={`${selectClass} h-8`}
              value={metric}
              onChange={(e) => setMetric(e.target.value as ChartMetric)}
              aria-label="排名依據"
            >
              {metricOptions.map((m) => (
                <option key={m.key} value={m.key}>
                  依{m.label}
                </option>
              ))}
            </select>
          )}
          <div className="flex overflow-hidden rounded-md border border-input bg-card text-sm shadow-xs">
            {(['chart', 'table'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                className={`h-8 px-3 ${view === v ? 'bg-brand text-white' : 'text-ink hover:bg-muted'}`}
              >
                {v === 'chart' ? '圖表' : '表格'}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="pb-1">
        {rows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">這段期間沒有出貨</p>
        ) : view === 'chart' ? (
          <ProductChart
            rows={rows}
            metric={metric}
            canPrice={canPrice}
            canCost={canCost}
            money={money}
            perUnit={perUnit}
            qty={qty}
            moneyTitle={moneyTitle}
            toPerUnit={props.toPerUnit}
            toMoney={props.toMoney}
            toQty={props.toQty}
            formatMoneyValue={props.formatMoneyValue}
            qtyUnit={props.qtyUnit}
            onOpen={onOpen}
          />
        ) : (
          // 表格固定高度、內部捲動，表頭固定
          <div className="max-h-[22rem] overflow-auto">
            <table className="w-full min-w-[56rem] text-sm">
              <thead className="sticky top-0 z-10 bg-muted text-xs text-muted-foreground">
                <tr>
                  {head('name', '產品', false)}
                  {head('yard', '銷量')}
                  {canPrice && head('revenue', '營收')}
                  {canPrice && head('price', `平均售價／${unitLabel}`)}
                  {canCost && head('cost', `每${unitLabel}成本`)}
                  {canCost && <th className="whitespace-nowrap px-3 py-2 text-right font-medium">胚布／染整／加工（成品直採）</th>}
                  {canPrice && canCost && head('margin', '毛利率')}
                  {head('stock', '可用庫存')}
                  {head('abnormal', '異常件數')}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key} className="border-b border-border/60 last:border-0">
                    <td className="px-3 py-2 text-ink">
                      <button type="button" className="text-left text-brand-dark underline-offset-2 hover:underline" onClick={() => onOpen(r.key)} title="開啟產品檢視">
                        {r.name}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(r.yard)}</td>
                    {canPrice && (
                      <td className="px-3 py-2 text-right tabular-nums" title={moneyTitle}>
                        {money(r.revenue)}
                      </td>
                    )}
                    {canPrice && (
                      <td className="px-3 py-2 text-right tabular-nums" title={moneyTitle}>
                        {perUnit(r.price)}
                      </td>
                    )}
                    {canCost && <td className="px-3 py-2 text-right tabular-nums">{perUnit(r.cost)}</td>}
                    {canCost && (
                      <td className="px-3 py-2 text-right text-xs tabular-nums text-muted-foreground">
                        {r.t.costedYard > 0
                          ? r.t.costParts.finished > 0 && r.t.costParts.greige === 0
                            ? `（${perUnit(per(r.t.costParts.finished, r.t))}）`
                            : `${perUnit(per(r.t.costParts.greige, r.t))}／${perUnit(per(r.t.costParts.dye, r.t))}／${perUnit(per(r.t.costParts.secondary, r.t))}`
                          : '-'}
                      </td>
                    )}
                    {canPrice && canCost && <td className="px-3 py-2 text-right tabular-nums">{formatPct(r.margin)}</td>}
                    <td className="px-3 py-2 text-right tabular-nums">{qty(r.stock)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.abnormal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

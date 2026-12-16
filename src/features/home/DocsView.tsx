import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import dayjs, { type Dayjs } from 'dayjs'
import { Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { api } from '@/mocks/api'
import { StatusBadge } from '@/components/shared/StatusBadge'
import {
  AGE_BUCKETS,
  ageBucket,
  cycleStats,
  daysSince,
  FLOW_DOC_LABELS,
  flowDocRows,
  isStuck,
  noticeShippedRatio,
  overdueDays,
  rawLookup,
  STUCK_DAYS,
  type DocRow,
  type FlowDoc,
  type FlowDocsInput,
} from '@/lib/dashboard-docs'
import type { Period } from '@/lib/dashboard'

/**
 * 儀表板「單據」視角（2026/12/16）：
 * A 單據流量、B 卡關單據（上彙總、下明細，點彙總列篩選明細）、C 逾期單據、D 訂單流程進度（以表1 為主軸，含已完成）、E 處理週期。
 *
 * 期間影響 A、D（表1 建立日；未完成的一律列出）、E（結束時間落在期間內）；
 * B、C 是「現在」的狀態，和庫存一樣不受期間影響。
 */

function useList<T>(key: string, fn: () => Promise<T[]>): T[] {
  return useQuery({ queryKey: [key], queryFn: fn }).data ?? []
}

export interface DocsFilter {
  customers: Set<string>
  products: Set<string>
  colors: Set<string>
  /** 沒選＝全部 */
  docs: Set<string>
}

/** 停留天數、卡關清單只露出前幾列，其餘在區塊內捲動 */
const SCROLL_ROWS = 8
/** 捲動時表頭固定在上方 */
const STICKY_HEAD = 'sticky top-0 z-10 bg-card text-xs whitespace-nowrap text-muted-foreground shadow-[inset_0_-1px_0_var(--border)]'

export function DocsView(props: {
  period: Period
  months: Dayjs[]
  filter: DocsFilter
  /** 使用者看得到的單據 */
  visibleDocs: FlowDoc[]
  customerName: (id: string) => string
}) {
  const { period, months, filter, visibleDocs, customerName } = props
  const input: FlowDocsInput = {
    proformaInvoices: useList('proformaInvoices', api.proformaInvoices),
    packingNotices: useList('packingNotices', api.packingNotices),
    purchaseOrders: useList('purchaseOrders', api.purchaseOrders),
    dyeRequests: useList('dyeRequests', api.dyeRequests),
    dyeOrders: useList('dyeOrders', api.dyeOrders),
    secondaryProcessingOrders: useList('secondaryProcessingOrders', api.secondaryProcessingOrders),
    goodsReceipts: useList('goodsReceipts', api.goodsReceipts),
    shippingOrders: useList('shippingOrders', api.shippingOrders),
    abnormalNotices: useList('abnormalNotices', api.abnormalNotices),
  }
  const allRows = useMemo(
    () => flowDocRows(input),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    Object.values(input),
  )
  const raw = useMemo(
    () => rawLookup(input),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [input.proformaInvoices, input.purchaseOrders],
  )
  const today = dayjs()

  const visible = new Set<string>(visibleDocs)
  const matchCommon = (r: DocRow) =>
    (filter.customers.size === 0 || filter.customers.has(r.customerId ?? '')) &&
    (filter.products.size === 0 || r.productKeys.some((k) => filter.products.has(k))) &&
    (filter.colors.size === 0 || r.colors.some((c) => filter.colors.has(c)))
  const rows = allRows.filter((r) => visible.has(r.doc) && (filter.docs.size === 0 || filter.docs.has(r.doc)) && matchCommon(r))
  const shownDocs = visibleDocs.filter((d) => filter.docs.size === 0 || filter.docs.has(d))
  const inPeriod = (d?: string) => !!d && !dayjs(d).isBefore(period.from) && dayjs(d).isBefore(period.to)

  // ---- 重點數字
  const openRows = rows.filter((r) => r.open)
  const stuck = openRows.filter((r) => isStuck(r, today)).sort((a, b) => (daysSince(b.since, today) ?? 0) - (daysSince(a.since, today) ?? 0))
  const overdue = openRows
    .map((r) => ({ r, days: overdueDays(r, today) }))
    .filter((x): x is { r: DocRow; days: number } => x.days != null)
    .sort((a, b) => b.days - a.days)
  const createdInPeriod = rows.filter((r) => inPeriod(r.createdAt)).length
  const completedInPeriod = rows.filter((r) => inPeriod(r.completedAt)).length

  // ---- A 每月流量
  const flow = months.map((m) => {
    const key = m.format('YYYY-MM')
    return {
      month: m.format('YY/MM'),
      created: rows.filter((r) => r.createdAt && dayjs(r.createdAt).format('YYYY-MM') === key).length,
      completed: rows.filter((r) => r.completedAt && dayjs(r.completedAt).format('YYYY-MM') === key).length,
    }
  })
  // 張數圓餅：不分單據，依上方「單據」篩選；每張單只算一次（互斥）。
  // 範圍＝目前未完成的全部＋期間內結束（完成或作廢）的；顏色跟著項目走，已完成同上方長條圖的「完成」
  const PRE_STATES = ['草稿', '待簽核', '待批准']
  const closedInPeriod = rows.filter((r) => !r.open && inPeriod(r.completedAt))
  const countSlices = [
    { name: '未生效', value: openRows.filter((r) => PRE_STATES.includes(r.state)).length, color: 'var(--viz-1)', title: '草稿、待簽核、待批准（目前狀態）' },
    { name: '進行中', value: openRows.filter((r) => !PRE_STATES.includes(r.state)).length, color: 'var(--viz-4)', title: '已核准／生效、還沒完成（目前狀態，不受期間影響）' },
    { name: '已完成', value: closedInPeriod.filter((r) => r.state !== '已作廢').length, color: 'var(--viz-2)', title: '期間內完成（完成時間為推算；PI 已轉換算完成）' },
    { name: '已作廢', value: closedInPeriod.filter((r) => r.state === '已作廢').length, color: 'var(--viz-other)', title: '期間內作廢（只有 PI 會作廢）' },
  ].filter((s) => s.name !== '已作廢' || s.value > 0)
  const countTotal = countSlices.reduce((s, x) => s + x.value, 0)
  const countShares = roundShares(countSlices.map((s) => s.value))

  // ---- B 卡關單據：只列「有卡關單」的狀態（執行中、沒有超過門檻的狀態都不列）
  const STUCK_BUCKETS = AGE_BUCKETS.filter((b) => b.max > STUCK_DAYS)
  const stateGroups = new Map<string, DocRow[]>()
  for (const r of stuck) {
    const k = `${r.doc}\u0000${r.state}`
    stateGroups.set(k, [...(stateGroups.get(k) ?? []), r])
  }
  const stateRows = [...stateGroups.entries()]
    .map(([k, list]) => {
      const [doc, state] = k.split('\u0000') as [FlowDoc, string]
      const buckets = Object.fromEntries(STUCK_BUCKETS.map((b) => [b.key, 0])) as Record<string, number>
      let oldest = 0
      for (const r of list) {
        const d = daysSince(r.since, today) ?? 0
        buckets[ageBucket(d)] += 1
        oldest = Math.max(oldest, d)
      }
      const total = openRows.filter((r) => r.doc === doc && r.state === state).length
      return { doc, state, count: list.length, total, buckets, oldest, estimated: list.some((r) => r.sinceEstimated) }
    })
    .sort((a, b) => visibleDocs.indexOf(a.doc) - visibleDocs.indexOf(b.doc) || b.count - a.count)
  // 點彙總表的一列（或天數區間那格），下方明細只看那一類；篩選後那一類不見了就自動回到全部
  const [pickRaw, setPick] = useState<{ doc: FlowDoc; state: string; bucket?: string } | null>(null)
  const pick = pickRaw && stateRows.some((s) => s.doc === pickRaw.doc && s.state === pickRaw.state) ? pickRaw : null
  const togglePick = (next: { doc: FlowDoc; state: string; bucket?: string }) =>
    setPick(pick && pick.doc === next.doc && pick.state === next.state && pick.bucket === next.bucket ? null : next)
  const stuckShown = pick
    ? stuck.filter((r) => {
        if (r.doc !== pick.doc || r.state !== pick.state) return false
        if (!pick.bucket) return true
        const d = daysSince(r.since, today)
        return d != null && ageBucket(d) === pick.bucket
      })
    : stuck
  const pickLabel = pick ? `${pick.doc} ${pick.state}${pick.bucket ? `・${AGE_BUCKETS.find((b) => b.key === pick.bucket)?.label}` : ''}` : ''

  // ---- D 訂單流程進度
  const canSeeNotices = visible.has('表1')
  const [dState, setDState] = useState<'all' | 'open' | 'done'>('all')
  const byRoot = new Map<string, DocRow[]>()
  for (const r of allRows) {
    if (r.doc === '表1' || !visible.has(r.doc)) continue
    for (const id of r.rootIds) byRoot.set(id, [...(byRoot.get(id) ?? []), r])
  }
  const noticeById = new Map(input.packingNotices.map((n) => [n.id, n]))
  const flowNotices = allRows
    .filter((r) => r.doc === '表1' && matchCommon(r) && (r.open || inPeriod(r.createdAt) || inPeriod(r.completedAt)))
    .filter((r) => (dState === 'open' ? r.open : dState === 'done' ? !r.open : true))
    .sort((a, b) => Number(b.open) - Number(a.open) || (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  const stageDocs = visibleDocs.filter((d) => d !== '表1')

  // ---- E 處理週期
  const cycles = cycleStats(rows, raw, period.from, period.to).filter((c) => shownDocs.includes(c.def.doc))

  const periodText = `${period.from.format('YYYY/MM/DD')}～${period.to.subtract(1, 'day').format('YYYY/MM/DD')}`

  return (
    <div className="space-y-3 p-4">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-5">
        <Num label="未完成單據" value={`${openRows.length} 張`} title="目前還沒完成的單據（不受期間影響）" />
        <Num label={`卡關（停留 > ${STUCK_DAYS} 天）`} value={`${stuck.length} 張`} tone={stuck.length > 0 ? 'warn' : undefined} title="停在同一個狀態超過 14 天；生產、出貨中的單據改看期限，不算卡關" />
        <Num label="逾期單據" value={`${overdue.length} 張`} tone={overdue.length > 0 ? 'danger' : undefined} title="期限已過、還沒完成（表1 交期、表2／表4／表5 期限、表8 出貨日、PI 報價有效期限）" />
        <Num label="期間新建" value={`${createdInPeriod} 張`} />
        <Num label="期間完成" value={`${completedInPeriod} 張`} title="完成時間為推算：表1 取最後一張已完成表8 的出貨日，表2／表4／表5 取對應表6 的入庫日" />
      </div>

      {/* A 單據流量 */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-5">
        <Box title="每月單據流量（近 12 個月）" className="lg:col-span-3">
          <div className="h-56 px-2 pb-2">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={flow} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--viz-grid)" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fill: 'var(--viz-axis)' }} axisLine={false} tickLine={false} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--viz-axis)' }} axisLine={false} tickLine={false} width={36} />
                <Tooltip cursor={{ fill: 'var(--viz-grid)', opacity: 0.5 }} itemStyle={{ color: 'var(--foreground, #0b0b0b)' }} labelFormatter={(l) => `20${l}`} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="created" name="新建" fill="var(--viz-1)" radius={[4, 4, 0, 0]} maxBarSize={18} />
                <Bar dataKey="completed" name="完成" fill="var(--viz-2)" radius={[4, 4, 0, 0]} maxBarSize={18} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Box>
        <Box
          title={`單據張數（${periodText}）`}
          className="lg:col-span-2"
          note={`${shownDocs.length === visibleDocs.length ? '全部單據' : shownDocs.join('、')}，跟著上方「單據」篩選變動。每張單只算一次：未生效、進行中看目前狀態（不受期間影響），已完成、已作廢只算期間內結束的，比例加起來是 100%。`}
        >
          {countTotal === 0 ? (
            <Empty>這段期間沒有單據</Empty>
          ) : (
            <div className="grid grid-cols-1 items-center gap-2 px-3 pb-3 sm:grid-cols-[180px_1fr]">
              <div className="h-48">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={countSlices} dataKey="value" nameKey="name" innerRadius="58%" outerRadius="95%" paddingAngle={1} stroke="var(--card)" strokeWidth={2}>
                      {countSlices.map((s) => (
                        <Cell key={s.name} fill={s.color} />
                      ))}
                    </Pie>
                    <Tooltip
                      itemStyle={{ color: 'var(--foreground, #0b0b0b)' }}
                      formatter={(v, n) => [`${Number(v)} 張（${countShares[countSlices.findIndex((s) => s.name === n)]}%）`, String(n)]}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <ul className="space-y-1.5 text-sm">
                {countSlices.map((s, i) => (
                  <li key={s.name} className="flex items-center gap-2" title={s.title}>
                    <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: s.color }} />
                    <span className="flex-1 text-ink-body">{s.name}</span>
                    <span className="font-medium tabular-nums text-ink">{s.value} 張</span>
                    <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">{countShares[i]}%</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Box>
      </div>

      {/* B 卡關單據：上彙總（只列有卡關的狀態）、下明細，點彙總列篩選明細 */}
      <Box
        title={`卡關單據（停留 > ${STUCK_DAYS} 天，目前未完成）`}
        note={`停留天數＝進入目前狀態到今天，超過 ${STUCK_DAYS} 天算卡關。上方只列有卡關單的狀態：張數是卡關張數（括號內是該狀態目前共幾張），天數是停最久那一張。點某一列（或天數區間那格）下方只看那一類，再點一次回到全部。生產、出貨中的單據（表1 生效、表2 已簽回、表4／表5 生效）本來就要跑好幾週，不算卡關，改看逾期單據。標 ≈ 的狀態沒有記錄進入時間，以建立日或上一階段時間估算。`}
      >
        {stateRows.length === 0 ? (
          <Empty>沒有卡關的單據</Empty>
        ) : (
          <>
            <ScrollRows rows={SCROLL_ROWS} count={stateRows.length} noHorizontal>
              <table className="w-full text-sm">
                <thead className={STICKY_HEAD}>
                  <tr>
                    <th className="px-3 py-1.5 text-left font-medium">單據</th>
                    <th className="px-2 py-1.5 text-left font-medium">狀態</th>
                    <th className="px-2 py-1.5 text-right font-medium" title="卡關張數（該狀態目前共幾張）">卡關張數</th>
                    {STUCK_BUCKETS.map((b) => (
                      <th key={b.key} className="px-2 py-1.5 text-right font-medium">
                        {b.label}
                      </th>
                    ))}
                    <th className="px-3 py-1.5 text-right font-medium" title="停最久那一張的停留天數">天數</th>
                  </tr>
                </thead>
                <tbody>
                  {stateRows.map((s) => {
                    const selected = pick?.doc === s.doc && pick.state === s.state
                    return (
                      <tr
                        key={`${s.doc}-${s.state}`}
                        className={`cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/50 ${selected ? 'bg-amber-50 hover:bg-amber-50' : ''}`}
                        title={selected ? '再點一次回到全部' : '只看這一類的卡關單據'}
                        onClick={() => togglePick({ doc: s.doc, state: s.state })}
                      >
                        <td className="px-3 py-1.5 text-ink">{s.doc}</td>
                        <td className="px-2 py-1.5">
                          <StatusBadge status={s.state} className="whitespace-nowrap" />
                          {s.estimated && <span className="ml-1 text-xs text-muted-foreground" title="部分單據的進入時間為估算">≈</span>}
                        </td>
                        <td className="px-2 py-1.5 text-right whitespace-nowrap tabular-nums">
                          <span className="font-medium">{s.count}</span>
                          <span className="ml-1 text-xs text-muted-foreground">（共 {s.total}）</span>
                        </td>
                        {STUCK_BUCKETS.map((b) => {
                          const n = s.buckets[b.key]
                          const cellPicked = selected && pick.bucket === b.key
                          return (
                            <td
                              key={b.key}
                              className={`px-2 py-1.5 text-right tabular-nums ${n === 0 ? 'text-muted-foreground/50' : 'font-semibold text-amber-700'}`}
                              title={n > 0 ? `只看${b.label}的這一類` : undefined}
                              onClick={
                                n > 0
                                  ? (e) => {
                                      e.stopPropagation()
                                      togglePick({ doc: s.doc, state: s.state, bucket: b.key })
                                    }
                                  : undefined
                              }
                            >
                              <span className={n > 0 ? `rounded px-1 underline decoration-dotted underline-offset-2 ${cellPicked ? 'bg-amber-200' : ''}` : ''}>{n}</span>
                            </td>
                          )
                        })}
                        <td className="px-3 py-1.5 text-right whitespace-nowrap tabular-nums">{s.oldest} 天</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </ScrollRows>
            <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border bg-muted/30 px-3 py-1.5 text-xs">
              <span className="font-semibold text-ink">
                明細・{stuckShown.length} 張
              </span>
              {pick && (
                <>
                  <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-amber-800">{pickLabel}</span>
                  <button type="button" className="text-brand-dark hover:underline" onClick={() => setPick(null)}>
                    看全部
                  </button>
                </>
              )}
            </div>
            <DocList
              items={stuckShown.map((r) => ({ row: r, right: `${daysSince(r.since, today)} 天${r.sinceEstimated ? '（估）' : ''}`, tone: 'warn' as const }))}
              customerName={customerName}
              empty="沒有卡關的單據"
            />
          </>
        )}
      </Box>

      {/* C 逾期 */}
      <Box title="逾期單據（期限已過、尚未完成）">
        <DocList
          items={overdue.map(({ r, days }) => ({
            row: r,
            middle: `${r.dueLabel} ${dayjs(r.dueAt).format('YYYY/MM/DD')}`,
            right: `逾期 ${days} 天`,
            tone: 'danger' as const,
          }))}
          customerName={customerName}
          empty="沒有逾期的單據"
        />
      </Box>

      {/* D 訂單流程進度 */}
      {canSeeNotices && (
        <Box
          title="訂單流程進度（表1）"
          note="列出所有未完成的表1，以及期間內建立或完成的表1。每格是該表1 底下的單據：綠＝全部完成、黃＝進行中、紅＝有逾期；滑鼠移上去看單號與狀態。出貨進度＝已出貨碼數 ÷ 下單碼數。已出貨只算「已完成」的表8（草稿、已建立的表8 還沒出貨，不算）；每列明細最多算到該列下單量，整體最多 100%。手動結案的表1 可能顯示已完成但未滿 100%。"
          extra={
            <div className="flex gap-1">
              {(
                [
                  ['all', '全部'],
                  ['open', '進行中'],
                  ['done', '已完成'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setDState(k)}
                  className={`rounded-md border px-2 py-0.5 text-xs ${dState === k ? 'border-brand bg-brand/10 font-medium text-brand-dark' : 'border-input text-ink hover:bg-muted'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          }
        >
          {flowNotices.length === 0 ? (
            <Empty>沒有符合條件的表1</Empty>
          ) : (
            <ScrollRows rows={SCROLL_ROWS} count={flowNotices.length}>
              <table className="w-full text-sm">
                <thead className={STICKY_HEAD}>
                  <tr>
                    <th className="px-3 py-1.5 text-left font-medium">表1</th>
                    <th className="px-2 py-1.5 text-left font-medium">客戶</th>
                    <th className="px-2 py-1.5 text-left font-medium">狀態</th>
                    <th className="px-2 py-1.5 text-left font-medium">交期</th>
                    <th className="px-2 py-1.5 text-left font-medium" title="出貨進度＝已出貨碼數 ÷ 下單碼數。已出貨只算「已完成」的表8（草稿、已建立的表8 還沒出貨，不算）；每列明細最多算到該列下單量，整體最多 100%。手動結案的表1 可能顯示已完成但未滿 100%。">
                      出貨進度<span className="ml-0.5 cursor-help font-normal">ⓘ</span>
                    </th>
                    {stageDocs.map((d) => (
                      <th key={d} className="px-1.5 py-1.5 text-center font-medium" title={FLOW_DOC_LABELS[d]}>
                        {d}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {flowNotices.map((r) => {
                    const n = noticeById.get(r.id)
                    const ratio = n ? noticeShippedRatio(n, input.shippingOrders) : 0
                    const late = overdueDays(r, today)
                    const children = byRoot.get(r.id) ?? []
                    return (
                      <tr key={r.id} className="border-b border-border/60 last:border-0">
                        <td className="px-3 py-1.5 whitespace-nowrap">
                          <Link to={r.to} className="text-brand-dark hover:underline">
                            {r.id}
                          </Link>
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">{r.customerId ? customerName(r.customerId) : '-'}</td>
                        <td className="px-2 py-1.5">
                          <StatusBadge status={r.state} className="whitespace-nowrap" />
                        </td>
                        <td className={`px-2 py-1.5 whitespace-nowrap tabular-nums ${late ? 'font-medium text-red-700' : ''}`} title={late ? `逾期 ${late} 天` : undefined}>
                          {n ? dayjs(n.expectedDeliveryAt).format('YYYY/MM/DD') : '-'}
                        </td>
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1.5">
                            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
                              <div className="h-full rounded-full bg-[var(--viz-2)]" style={{ width: `${Math.round(ratio * 100)}%` }} />
                            </div>
                            <span className="text-xs tabular-nums text-muted-foreground">{Math.round(ratio * 100)}%</span>
                          </div>
                        </td>
                        {stageDocs.map((d) => (
                          <td key={d} className="px-1.5 py-1.5 text-center">
                            <StageCell rows={children.filter((c) => c.doc === d)} today={today} />
                          </td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </ScrollRows>
          )}
        </Box>
      )}

      {/* E 處理週期 */}
      <Box
        title={`處理週期（${periodText} 完成的單據）`}
        note="天數＝結束時間－開始時間，結束時間落在期間內的單據才算。完成時間為推算（表1 取最後一張已完成表8 的出貨日，表2／表4／表5 取對應表6 的入庫日）；沒有記到時間的單據不列入樣本。"
      >
        <ScrollRows rows={SCROLL_ROWS} count={cycles.length}>
        <table className="w-full text-sm">
          <thead className={STICKY_HEAD}>
            <tr>
              <th className="px-3 py-1.5 text-left font-medium">單據</th>
              <th className="px-2 py-1.5 text-left font-medium">階段</th>
              <th className="px-2 py-1.5 text-right font-medium">件數</th>
              <th className="px-2 py-1.5 text-right font-medium">平均</th>
              <th className="px-2 py-1.5 text-right font-medium">中位數</th>
              <th className="px-3 py-1.5 text-left font-medium">最久</th>
            </tr>
          </thead>
          <tbody>
            {cycles.map((c) => (
              <tr key={c.def.key} className="border-b border-border/60 last:border-0">
                <td className="px-3 py-1.5 text-ink">{FLOW_DOC_LABELS[c.def.doc]}</td>
                <td className="px-2 py-1.5">{c.def.label}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{c.count}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{c.avg != null ? `${c.avg.toFixed(1)} 天` : '-'}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{c.median != null ? `${c.median} 天` : '-'}</td>
                <td className="px-3 py-1.5 text-xs whitespace-nowrap">
                  {c.longest ? (
                    <>
                      <Link to={c.longest.to} className="text-brand-dark hover:underline">
                        {c.longest.id}
                      </Link>
                      <span className="ml-1 text-muted-foreground">{c.longest.days} 天</span>
                    </>
                  ) : (
                    '-'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </ScrollRows>
      </Box>
    </div>
  )
}

function Num(props: { label: string; value: string; title?: string; tone?: 'warn' | 'danger' }) {
  const color = props.tone === 'danger' ? 'text-red-700' : props.tone === 'warn' ? 'text-amber-700' : 'text-ink'
  return (
    <div className="bg-card px-3 py-2.5" title={props.title}>
      <div className="text-xs text-muted-foreground">
        {props.label}
        {props.title && <span className="ml-1 cursor-help">ⓘ</span>}
      </div>
      <div className={`mt-0.5 text-xl font-semibold tabular-nums ${color}`}>{props.value}</div>
    </div>
  )
}

function Box(props: { title: string; note?: string; extra?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={`overflow-hidden rounded-lg border border-border ${props.className ?? ''}`}>
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
        <h3 className="text-sm font-semibold text-ink" title={props.note}>
          {props.title}
          {props.note && <span className="ml-1 cursor-help text-xs font-normal text-muted-foreground">ⓘ</span>}
        </h3>
        {props.extra}
      </div>
      {props.children}
    </div>
  )
}

/** 百分比取整數且加總剛好 100（最大餘數法） */
function roundShares(values: number[]): number[] {
  const total = values.reduce((s, v) => s + v, 0)
  if (total === 0) return values.map(() => 0)
  const raw = values.map((v) => (v / total) * 100)
  const out = raw.map(Math.floor)
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => b.rem - a.rem)
  const missing = 100 - out.reduce((s, v) => s + v, 0)
  for (let k = 0; k < missing; k++) out[order[k].i] += 1
  return out
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3 pb-3 text-sm text-muted-foreground">{children}</p>
}

/** 卡關、逾期共用的清單：只露出前 8 列，其餘在區塊內捲動 */
function DocList(props: {
  items: { row: DocRow; middle?: string; right: string; tone: 'warn' | 'danger' }[]
  customerName: (id: string) => string
  empty: string
}) {
  if (props.items.length === 0) return <Empty>{props.empty}</Empty>
  return (
    <ScrollRows rows={SCROLL_ROWS} count={props.items.length}>
      <table className="w-full text-sm">
        <tbody>
          {props.items.map(({ row, middle, right, tone }) => (
            <tr key={`${row.doc}-${row.id}`} className="border-t border-border/60">
              <td className="px-3 py-1.5 whitespace-nowrap">
                <Link to={row.to} className="text-brand-dark hover:underline">
                  {row.id}
                </Link>
                <span className="ml-1.5 text-xs text-muted-foreground">{row.doc}</span>
              </td>
              <td className="px-2 py-1.5">
                <StatusBadge status={row.state} className="whitespace-nowrap" />
              </td>
              <td className="px-2 py-1.5 text-xs whitespace-nowrap text-muted-foreground">{row.customerId ? props.customerName(row.customerId) : ''}</td>
              <td className="px-2 py-1.5 text-xs whitespace-nowrap text-muted-foreground">{middle}</td>
              <td className={`px-3 py-1.5 text-right text-xs font-medium whitespace-nowrap ${tone === 'danger' ? 'text-red-700' : 'text-amber-700'}`}>{right}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRows>
  )
}

/** 訂單流程進度的一格：沒有單據顯示「–」，有則依完成／進行中／逾期上色 */
function StageCell({ rows, today }: { rows: DocRow[]; today: Dayjs }) {
  if (rows.length === 0) return <span className="text-muted-foreground/40">–</span>
  const done = rows.filter((r) => !r.open).length
  const late = rows.some((r) => overdueDays(r, today) != null)
  const cls = late
    ? 'border-red-300 bg-red-50 text-red-700'
    : done === rows.length
      ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
      : 'border-amber-300 bg-amber-50 text-amber-800'
  const title = rows.map((r) => `${r.id}　${r.state}${overdueDays(r, today) != null ? '（逾期）' : ''}`).join('\n')
  return (
    <span className={`inline-block min-w-9 rounded border px-1 text-xs tabular-nums ${cls}`} title={title}>
      {done === rows.length ? `✓${rows.length > 1 ? rows.length : ''}` : `${done}/${rows.length}`}
    </span>
  )
}

/**
 * 只露出前 rows 列、其餘捲動的容器。各列高度不一（有些列多一行說明），
 * 所以量第 rows+1 列的位置當高度，而不是寫死。
 */
function ScrollRows({ rows, count, noHorizontal, children }: { rows: number; count: number; noHorizontal?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [maxHeight, setMaxHeight] = useState<number>()
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const trs = box.querySelectorAll('tbody tr')
    if (trs.length <= rows) {
      setMaxHeight(undefined)
      return
    }
    const top = box.getBoundingClientRect().top - box.scrollTop
    setMaxHeight(Math.ceil(trs[rows].getBoundingClientRect().top - top))
  }, [rows, count])
  return (
    <div ref={ref} className={noHorizontal ? 'overflow-x-hidden overflow-y-auto' : 'overflow-auto'} style={{ maxHeight }}>
      {children}
    </div>
  )
}

import { useEffect, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { X } from 'lucide-react'
import { summarize, type ShipmentLine, type StockTotals } from '@/lib/dashboard'
import { daysUntil, openOrderTotals, type InProductionLine, type OpenOrderLine } from '@/lib/dashboard-orders'
import { formatPct, integerShares } from '@/lib/money'

/**
 * 單一產品檢視（2026/12/14，主文件決策199）：從右側滑出，不離開儀表板；網址帶著產品，可直接分享。
 * 以產品分支為單位，上方可切換「合併同品名」。
 * 期間出貨跟著儀表板的期間；已訂未出、庫存、生產中是現在的狀態。客戶與顏色篩選不套用，面板內另有依顏色、依客戶的拆分。
 */
export function ProductPanel(props: {
  title: string
  subtitle?: string
  /** 同品名有其他分支時才顯示「合併同品名」切換 */
  canMerge: boolean
  merged: boolean
  onToggleMerge: (merged: boolean) => void
  onClose: () => void
  periodText: string
  /** 期間內出貨（已只剩這個產品） */
  lines: ShipmentLine[]
  openLines: OpenOrderLine[]
  production: InProductionLine[]
  stock: StockTotals
  stockByColor: (color: string) => number
  /** 目前有在庫布卷的顏色：只有庫存、沒有出貨或訂單的顏色也要列出 */
  stockColors: string[]
  /** 看不到表1 的帳號：不顯示已訂未出與未出訂單 */
  canSeeOrders: boolean
  canPrice: boolean
  customerName: (id: string) => string
  qty: (yard: number) => string
  money: (ntd: number | undefined) => string
  moneyTitle?: string
  trend: ReactNode
}) {
  const { lines, openLines, production, stock, canSeeOrders, canPrice, qty, money, customerName, onClose } = props

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const totals = summarize(lines)
  const open = openOrderTotals(openLines)
  const overdue = openLines.filter((l) => daysUntil(l.dueDate) < 0).reduce((s, l) => s + l.remainingYard, 0)
  const sortedOpen = [...openLines].sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.noticeId.localeCompare(b.noticeId))
  const nearest = sortedOpen[0]
  const productionYard = production.reduce((s, l) => s + l.yard, 0)
  const productionBySource = (['表2', '表4', '表5'] as const)
    .map((src) => [src, production.filter((l) => l.source === src).reduce((s, l) => s + l.yard, 0)] as const)
    .filter(([, y]) => y > 0)

  // 依顏色：期間出貨、未出、可用庫存
  const colors = [...new Set([...lines.map((l) => l.color), ...openLines.map((l) => l.color), ...production.map((l) => l.color), ...props.stockColors])]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'zh-Hant'))
  const colorRows = colors
    .map((c) => ({
      color: c,
      shipped: lines.filter((l) => l.color === c).reduce((s, l) => s + l.yard, 0),
      open: openLines.filter((l) => l.color === c).reduce((s, l) => s + l.remainingYard, 0),
      stock: props.stockByColor(c),
    }))
    .sort((a, b) => b.shipped - a.shipped || b.open - a.open || b.stock - a.stock)

  // 依客戶：期間出貨與營收占比（看不到售價者以出貨量算占比）
  const customerIds = [...new Set(lines.map((l) => l.customerId))]
  const customerRows = customerIds
    .map((id) => {
      const t = summarize(lines.filter((l) => l.customerId === id))
      return { id, yard: t.yard, revenue: t.revenueNtd }
    })
    .sort((a, b) => (canPrice ? b.revenue - a.revenue : b.yard - a.yard))
  const customerShares = integerShares(customerRows.map((r) => (canPrice ? r.revenue : r.yard)))

  return (
    <div className="fixed inset-0 z-40 flex justify-end" role="dialog" aria-modal="true" aria-label={`產品檢視：${props.title}`}>
      <button type="button" className="absolute inset-0 bg-black/30" aria-label="關閉產品檢視" onClick={onClose} />
      <div className="relative flex h-full w-full max-w-3xl flex-col bg-background shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-border bg-card px-4 py-3">
          <div className="min-w-0">
            <div className="text-xs text-muted-foreground">產品檢視</div>
            <h2 className="truncate text-lg font-semibold text-ink">{props.title}</h2>
            {props.subtitle && <div className="text-xs text-muted-foreground">{props.subtitle}</div>}
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {props.canMerge && (
              <label className="flex items-center gap-1.5 text-sm text-ink">
                <input type="checkbox" checked={props.merged} onChange={(e) => props.onToggleMerge(e.target.checked)} />
                合併同品名
              </label>
            )}
            <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-ink" onClick={onClose} aria-label="關閉">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-auto p-4">
          <p className="text-xs text-muted-foreground">
            出貨為所選期間（{props.periodText}）；已訂未出、庫存與生產中為目前狀態。客戶與顏色篩選不套用，下方另有依顏色、依客戶的拆分。
          </p>

          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-3">
            <Cell label="期間出貨量" value={qty(totals.yard)} sub={canPrice ? `營收 ${money(totals.revenueNtd)}` : undefined} title={canPrice ? props.moneyTitle : undefined} />
            {canSeeOrders && (
              <Cell label="已訂未出" value={qty(open.remaining)} sub={`已排 ${qty(open.scheduled)}／未排 ${qty(open.unscheduled)}`} />
            )}
            {canSeeOrders && <Cell label="其中逾期" value={qty(overdue)} danger={overdue > 0} />}
            {canSeeOrders && (
              <Cell
                label="最近交期"
                value={nearest ? dayjs(nearest.dueDate).format('YYYY/MM/DD') : '-'}
                sub={nearest ? dueText(daysUntil(nearest.dueDate)) : undefined}
                danger={nearest != null && daysUntil(nearest.dueDate) < 0}
              />
            )}
            <Cell label="可用庫存" value={qty(stock.availableYard)} sub={`預留中 ${qty(stock.reservedYard)}`} />
            <Cell
              label="生產中"
              value={qty(productionYard)}
              sub={productionBySource.length > 0 ? productionBySource.map(([s, y]) => `${s} ${qty(y)}`).join('／') : undefined}
              title="還沒入庫的成品：表2 成品訂單（已送出未完成）、表4 生效中的成品數量、表5 生效中的數量"
            />
          </div>

          {props.trend}

          {canSeeOrders && (
            <Section title={`未出訂單（依交期，${sortedOpen.length} 列）`}>
              {sortedOpen.length === 0 ? (
                <Empty>沒有未出完的訂單</Empty>
              ) : (
                <div className="max-h-80 overflow-auto">
                  <table className="w-full min-w-[44rem] text-sm">
                    <thead className="sticky top-0 bg-muted text-xs text-muted-foreground">
                      <tr>
                        <Th left>表1 單號</Th>
                        <Th left>客戶</Th>
                        <Th left>顏色</Th>
                        <Th>下單量</Th>
                        <Th>已出</Th>
                        <Th>已排未出</Th>
                        <Th>未排</Th>
                        <Th>交期</Th>
                        <Th>剩餘天數</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedOpen.map((l) => {
                        const d = daysUntil(l.dueDate)
                        return (
                          <tr key={`${l.noticeId}-${l.itemId}`} className="border-b border-border/60 last:border-0">
                            <td className="px-2 py-1.5">
                              <Link to={`/packing-notice/${l.noticeId}`} className="text-brand-dark underline">
                                {l.noticeId}
                              </Link>
                            </td>
                            <td className="px-2 py-1.5">{customerName(l.customerId)}</td>
                            <td className="px-2 py-1.5">{l.color || '-'}</td>
                            <Td>{qty(l.orderedYard)}</Td>
                            <Td>{qty(l.shippedYard)}</Td>
                            <Td>{qty(l.scheduledYard)}</Td>
                            <Td>{qty(l.unscheduledYard)}</Td>
                            <Td>{dayjs(l.dueDate).format('YYYY/MM/DD')}</Td>
                            <td className={`px-2 py-1.5 text-right tabular-nums ${d < 0 ? 'font-medium text-destructive' : ''}`}>{dueText(d)}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>
          )}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <Section title="依顏色">
              {colorRows.length === 0 ? (
                <Empty>沒有資料</Empty>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-muted text-xs text-muted-foreground">
                    <tr>
                      <Th left>顏色</Th>
                      <Th>期間出貨</Th>
                      {canSeeOrders && <Th>未出</Th>}
                      <Th>可用庫存</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {colorRows.map((r) => (
                      <tr key={r.color} className="border-b border-border/60 last:border-0">
                        <td className="px-2 py-1.5">{r.color}</td>
                        <Td>{qty(r.shipped)}</Td>
                        {canSeeOrders && <Td>{qty(r.open)}</Td>}
                        <Td>{qty(r.stock)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
            <Section title={canPrice ? '依客戶（期間營收）' : '依客戶（期間出貨量）'}>
              {customerRows.length === 0 ? (
                <Empty>這段期間沒有出貨</Empty>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-muted text-xs text-muted-foreground">
                    <tr>
                      <Th left>客戶</Th>
                      <Th>出貨量</Th>
                      {canPrice && <Th>營收</Th>}
                      <Th>占比</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {customerRows.map((r, i) => (
                      <tr key={r.id} className="border-b border-border/60 last:border-0">
                        <td className="px-2 py-1.5">{customerName(r.id)}</td>
                        <Td>{qty(r.yard)}</Td>
                        {canPrice && <Td>{money(r.revenue)}</Td>}
                        <Td>{`${customerShares[i]}%`}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </div>
          {totals.yard > 0 && canPrice && totals.pricedYard < totals.yard && (
            <p className="text-xs text-muted-foreground">有 {formatPct(1 - totals.pricedYard / totals.yard)} 出貨沒有售價，未計入營收。</p>
          )}
        </div>
      </div>
    </div>
  )
}

function dueText(days: number): string {
  if (days < 0) return `逾期 ${-days} 天`
  if (days === 0) return '今天'
  return `${days} 天`
}

function Cell(props: { label: string; value: string; sub?: string; title?: string; danger?: boolean }) {
  return (
    <div className="bg-card px-3 py-2.5" title={props.title}>
      <div className="text-xs text-muted-foreground">{props.label}</div>
      <div className={`mt-1 whitespace-nowrap text-lg font-semibold ${props.danger ? 'text-destructive' : 'text-ink'}`}>{props.value}</div>
      {props.sub && <div className={`text-xs ${props.danger ? 'text-destructive' : 'text-muted-foreground'}`}>{props.sub}</div>}
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <h3 className="px-3 pt-2.5 pb-1.5 text-sm font-semibold text-ink">{title}</h3>
      {children}
    </div>
  )
}

function Th({ children, left }: { children: ReactNode; left?: boolean }) {
  return <th className={`whitespace-nowrap px-2 py-1.5 font-medium ${left ? 'text-left' : 'text-right'}`}>{children}</th>
}

function Td({ children }: { children: ReactNode }) {
  return <td className="px-2 py-1.5 text-right tabular-nums">{children}</td>
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3 pb-3 text-sm text-muted-foreground">{children}</p>
}

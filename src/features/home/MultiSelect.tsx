import { useMemo, useState } from 'react'
import { Popover as PopoverPrimitive } from 'radix-ui'
import { ChevronDown, X } from 'lucide-react'

export interface MultiOption {
  value: string
  label: string
  /** 分組標題（如產品類別）；同組的選項排在一起 */
  group?: string
  /** 灰字補充，也納入搜尋（如客戶代碼） */
  hint?: string
}

/**
 * 儀表板的多選篩選（2026/12/14，主文件決策199）。
 * 沒選＝全部；按鈕右側的 ✕ 一鍵回到全部。選項多時可搜尋，依 group 分組。
 */
export function MultiSelect(props: {
  label: string
  allLabel: string
  options: MultiOption[]
  value: string[]
  onChange: (value: string[]) => void
  className?: string
}) {
  const { label, allLabel, options, value, onChange, className } = props
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const selected = useMemo(() => new Set(value), [value])
  const labelOf = (v: string) => options.find((o) => o.value === v)?.label ?? v

  const q = query.trim().toLowerCase()
  const shown = q ? options.filter((o) => `${o.label} ${o.hint ?? ''} ${o.group ?? ''}`.toLowerCase().includes(q)) : options
  // 依 group 分組，保留原本的順序
  const groups = new Map<string, MultiOption[]>()
  for (const o of shown) {
    const g = o.group ?? ''
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(o)
  }

  const toggle = (v: string) => onChange(selected.has(v) ? value.filter((x) => x !== v) : [...value, v])
  const text = value.length === 0 ? allLabel : value.length === 1 ? labelOf(value[0]) : `${label}（${value.length}）`

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
    >
      <div
        className={`flex h-9 items-center rounded-md border border-input bg-card text-sm text-ink shadow-xs ${value.length > 0 ? 'border-brand' : ''} ${className ?? ''}`}
      >
        <PopoverPrimitive.Trigger asChild>
          <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-1 px-2 text-left" aria-label={label}>
            <span className="max-w-40 truncate">{text}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        </PopoverPrimitive.Trigger>
        {value.length > 0 && (
          <button
            type="button"
            className="mr-1 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-ink"
            onClick={() => onChange([])}
            aria-label={`清除${label}`}
            title={`清除${label}，回到${allLabel}`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          className="z-50 w-72 rounded-md border border-border bg-popover p-2 text-sm text-popover-foreground shadow-md"
        >
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`搜尋${label}…`}
            className="mb-2 h-8 w-full rounded-md border border-input bg-card px-2 text-sm"
          />
          <div className="max-h-72 overflow-auto">
            {shown.length === 0 && <p className="px-2 py-3 text-center text-xs text-muted-foreground">查無符合選項</p>}
            {[...groups].map(([g, list]) => (
              <div key={g || '_'}>
                {g && <div className="sticky top-0 bg-popover px-2 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">{g}</div>}
                {list.map((o) => (
                  <label key={o.value} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-muted">
                    <input type="checkbox" checked={selected.has(o.value)} onChange={() => toggle(o.value)} />
                    <span className="min-w-0 flex-1 truncate">{o.label}</span>
                    {o.hint && <span className="shrink-0 text-xs text-muted-foreground">{o.hint}</span>}
                  </label>
                ))}
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between border-t border-border pt-2 text-xs text-muted-foreground">
            <span>已選 {value.length} 項</span>
            <button type="button" className="text-brand-dark hover:underline disabled:opacity-40" disabled={value.length === 0} onClick={() => onChange([])}>
              清除（{allLabel}）
            </button>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}

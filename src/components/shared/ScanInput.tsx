import { useRef, useState } from 'react'
import { ScanBarcode } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface ScanFeedback {
  ok: boolean
  text: string
}

interface ScanInputProps {
  /** 掃到一筆（掃描槍送出 Enter）時呼叫，傳入原始字串 */
  onScan: (raw: string) => void
  placeholder?: string
  autoFocus?: boolean
  /** 上一筆的結果，顯示在輸入框旁，下一筆掃進來前都留著 */
  feedback?: ScanFeedback | null
  className?: string
}

/**
 * 掃描槍輸入框：掃描槍是鍵盤模式，掃完會自動送出 Enter。
 * 每掃一筆就清空並留在框內，可以連續刷；也可以手動輸入條碼後按 Enter。
 */
export function ScanInput({ onScan, placeholder = '掃描入庫條碼', autoFocus, feedback, className }: ScanInputProps) {
  const [value, setValue] = useState('')
  const ref = useRef<HTMLInputElement>(null)

  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1', className)}>
      <div className="relative w-64">
        <ScanBarcode className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={ref}
          className="pl-8"
          value={value}
          placeholder={placeholder}
          autoFocus={autoFocus}
          autoComplete="off"
          aria-label={placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            // 中文輸入法選字時的 Enter 不算送出
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
            e.preventDefault()
            if (!value.trim()) return
            onScan(value)
            setValue('')
            ref.current?.focus()
          }}
        />
      </div>
      {feedback && (
        <span role="status" className={cn('text-sm', feedback.ok ? 'text-success' : 'font-medium text-destructive')}>
          {feedback.text}
        </span>
      )}
    </div>
  )
}

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Eye, Printer, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useCurrentAccount } from '@/lib/current-account-context'
import { printWarning } from '@/lib/permissions'

export interface PrintSheetOption {
  key: string
  /** 列印按鈕文字，如「列印單據」「列印嘜頭」 */
  label: string
  sheet: ReactNode
  /** 並排對照預覽時，顯示在該版面上方的標題，如「中文版」 */
  previewTitle?: string
}

/**
 * 單據列印按鈕組。
 * 列印版面渲染於 #print-root（App 之外的獨立容器），列印時系統畫面整個隱藏、
 * 只輸出單據本身，因此列印格式不受畫面版面影響（見 src/styles/print.css）。
 *
 * 版面預覽以覆蓋整個畫面的方式呈現——#print-root 在 DOM 上位於 App 之後，
 * 若只是就地顯示，內容會落在整個系統畫面下方，使用者得往下捲很久才看得到，形同沒作用。
 * 一張單據可有多種列印輸出（如入庫單與其布卷標籤）：預覽時全部一起顯示供確認格式，
 * 實際列印時只輸出被按下的那一份，避免一次印出全部。
 *
 * compare：同一份單據的不同語言版本（PI、表2 訂購單的中文版／英文版）預覽時左右並排，
 * 方便逐欄對照；畫面不夠寬時整組等比例縮小，讓每一版都能完整看到。只影響預覽，列印不受影響。
 */
export function PrintActions({
  sheets,
  /**
   * 對外單據的名稱，用來比對「指定列印角色」（權限規格第七章第 3 節）。
   * 傳了才會檢查；對內單據不需要傳。
   */
  outboundDoc,
  compare = false,
}: {
  sheets: PrintSheetOption[]
  outboundDoc?: string
  compare?: boolean
}) {
  const { account } = useCurrentAccount()
  /**
   * 列印內容依操作者的欄位可見性呈現（決策29），所以非指定角色印出來會少一欄金額。
   * 提示但不擋——現場可能確實只有其他人在（比照主文件決策22 的「出警示不卡控」慣例）。
   */
  const warning = outboundDoc ? printWarning(account, outboundDoc) : undefined

  const [activeKey, setActiveKey] = useState(sheets[0]?.key)
  const [preview, setPreview] = useState(false)
  // 每次按下列印遞增，作為「已切換到指定版面後再呼叫列印」的觸發訊號
  const [printToken, setPrintToken] = useState(0)

  useEffect(() => {
    if (printToken > 0) window.print()
  }, [printToken])

  const container = typeof document === 'undefined' ? null : document.getElementById('print-root')

  useEffect(() => {
    if (!container) return
    container.classList.toggle('pr-preview', preview)
    return () => container.classList.remove('pr-preview')
  }, [container, preview])

  /*
   * 並排對照的縮放比例：依預覽區寬度計算，讓所有版面並排後仍完整放得下。
   * 必須排在上面切換 pr-preview 的 effect 之後——切換前 #print-root 是 display:none，量不到寬度。
   */
  const compareRef = useRef<HTMLDivElement>(null)
  const [compareScale, setCompareScale] = useState(1)
  useEffect(() => {
    if (!preview || !compare || !container) return
    const fit = () => {
      const el = compareRef.current
      if (!el) return
      // 先還原為原尺寸再量寬度，否則量到的是縮放後的寬
      el.style.zoom = '1'
      const natural = el.scrollWidth
      const available = container.clientWidth
      const next = natural > available ? Math.max(0.4, available / natural) : 1
      el.style.zoom = String(next)
      setCompareScale(next)
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [preview, compare, container, sheets.length])

  // 預覽為全畫面覆蓋層，比照對話框慣例支援 Esc 關閉
  useEffect(() => {
    if (!preview) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreview(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [preview])

  if (sheets.length === 0) return null
  const active = sheets.find((s) => s.key === activeKey) ?? sheets[0]

  const print = (key: string) => {
    // 預覽模式會同時顯示所有版面，列印前先收起，確保只輸出這一份
    setPreview(false)
    setActiveKey(key)
    setPrintToken((t) => t + 1)
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="print:hidden"
        onClick={() => setPreview(true)}
        title="以實際紙張尺寸顯示列印出來的樣子"
      >
        <Eye className="mr-1 h-4 w-4" /> 版面預覽
      </Button>
      {sheets.map((sheet) => (
        <Button
          key={sheet.key}
          size="sm"
          variant="outline"
          className={`print:hidden ${warning ? 'border-warning/50 text-warning' : ''}`}
          title={warning}
          onClick={() => print(sheet.key)}
        >
          {warning ? <AlertTriangle className="mr-1 h-4 w-4" /> : <Printer className="mr-1 h-4 w-4" />}
          {sheet.label}
        </Button>
      ))}

      {container &&
        createPortal(
          preview ? (
            <>
              {/* 預覽工具列：僅畫面上顯示，列印時由 print.css 隱藏 */}
              <div className="pr-preview-bar">
                <div className="pr-preview-bar-text">
                  <strong>列印版面預覽</strong>
                  <span>
                    {compare
                      ? compareScale < 1
                        ? `各版本左右並排供對照；為完整呈現已縮小為 ${Math.round(compareScale * 100)}%，實際列印為原尺寸`
                        : '各版本左右並排供對照（依真實紙張尺寸呈現）'
                      : '以下為實際列印出來的樣子（依真實紙張尺寸呈現），僅供確認格式'}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {sheets.map((sheet) => (
                    <Button key={sheet.key} size="sm" variant="outline" onClick={() => print(sheet.key)}>
                      <Printer className="mr-1 h-4 w-4" /> {sheet.label}
                    </Button>
                  ))}
                  <Button size="sm" variant="outline" onClick={() => setPreview(false)}>
                    <X className="mr-1 h-4 w-4" /> 關閉預覽
                  </Button>
                </div>
              </div>
              {compare ? (
                <div className="pr-preview-compare" ref={compareRef}>
                  {sheets.map((s) => (
                    <div key={s.key} className="pr-preview-compare-col">
                      {s.previewTitle && <div className="pr-preview-compare-title">{s.previewTitle}</div>}
                      {s.sheet}
                    </div>
                  ))}
                </div>
              ) : (
                sheets.map((s) => <Fragment key={s.key}>{s.sheet}</Fragment>)
              )}
            </>
          ) : (
            active.sheet
          ),
          container,
        )}
    </>
  )
}

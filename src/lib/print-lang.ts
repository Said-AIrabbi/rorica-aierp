import type { MARKING_SHAPES, PACKING_METHODS } from '@/types'
import { colorRatioText } from '@/lib/workflow'
import { formatNumber } from '@/lib/units'

/**
 * 對外單據的列印語言（決策192）：PI 與表2 訂購單分中文版、英文版兩種版面，由使用者按鈕選擇列印哪一種。
 * 原本兩種語言並列在同一張紙上，國外客戶與國內廠商各自只看得懂一半的標籤。
 *
 * 只翻譯**版面上的固定文字**（欄名、標題、說明）與**系統選項**（包裝方式、嘜頭形狀、燙金位置）；
 * 使用者自己輸入的內容（客戶名稱、品名、顏色、付款條件、備註等）照原樣列印，不做翻譯。
 */
export type PrintLang = 'zh' | 'en'

/** 兩種語言的按鈕文字，PI 與訂購單共用，畫面上一律以中文標示 */
export const PRINT_LANG_LABELS: Record<PrintLang, string> = { zh: '中文版', en: '英文版' }

/** 列印順序：中文在前 */
export const PRINT_LANGS: PrintLang[] = ['zh', 'en']

/** 包裝方式的英文（系統選項，畫面上維持中文） */
const PACKING_METHOD_EN: Record<(typeof PACKING_METHODS)[number], string> = {
  捲支: 'Rolled on tube',
  板捲: 'Rolled on board',
  定碼ROLL可接疋: 'Fixed-length roll (joining allowed)',
  定碼ROLL不可接疋: 'Fixed-length roll (no joining)',
  原疋捲: 'Full piece roll',
  其他: 'Other',
}

export function packingMethodText(method: string, lang: PrintLang): string {
  if (lang === 'zh') return method
  return PACKING_METHOD_EN[method as (typeof PACKING_METHODS)[number]] ?? method
}

/** 定碼包裝的每捲長度；只有定碼包裝方式才有 */
export function fixedLengthText(meter: number | undefined, lang: PrintLang): string {
  if (!meter) return ''
  return lang === 'zh' ? `定碼 ${formatNumber(meter, 1)}M` : `Fixed length ${formatNumber(meter, 1)}M`
}


const MARKING_SHAPE_EN: Record<(typeof MARKING_SHAPES)[number], string> = {
  正三角形: 'Triangle',
  菱形: 'Diamond',
  A5大小: 'A5 size',
}

export function markingShapeText(shape: string, lang: PrintLang): string {
  if (lang === 'zh') return shape
  return MARKING_SHAPE_EN[shape as (typeof MARKING_SHAPES)[number]] ?? shape
}

/** 燙金位置（EMBOSSING_OPTIONS）；訂購單上存成以「、」串起的字串 */
const EMBOSSING_EN: Record<string, string> = { 布邊: 'Selvedge', 布頭: 'Roll end', 否: 'None' }

export function embossingText(value: string, lang: PrintLang): string {
  if (lang === 'zh') return value
  return value
    .split('、')
    .map((v) => EMBOSSING_EN[v.trim()] ?? v.trim())
    .filter(Boolean)
    .join(', ')
}

/**
 * 彩條。中文版沿用畫面上的寫法（colorRatioText）；未指定時兩版都回空字串，由呼叫端略過不印。
 */
export function colorRatioPrintText(colorRatios: string[] | undefined, lang: PrintLang): string {
  const list = (colorRatios ?? []).map((v) => v.trim()).filter(Boolean)
  // 沒有指定彩條時兩版都不印（原本中文印「空白」、英文不印，兩版內容會不一致）
  if (list.length === 0) return ''
  if (lang === 'zh') return colorRatioText(colorRatios)
  return list.map((v, i) => `Color ${i + 1}: ${v}`).join(' / ')
}

/**
 * 付款條件：下拉選項中只有「N天」是中文，其餘本來就是英文。
 * 中文版印「N天」、英文版印「N DAYS」；不寫「月結」（2026/12/14 用語修正）。
 * 業務選用後可改天數，故以樣式比對（數字 + 天），不限 30／45／60／90；
 * 用語修正前存下的「月結N天」也一併去掉「月結」。其他自行改寫的文字照原樣印出。
 */
export function paymentTermText(term: string, lang: PrintLang): string {
  const m = term.trim().match(/^(?:月結)?\s*(\d+)\s*天$/)
  if (!m) return term
  return lang === 'zh' ? `${m[1]}天` : `${m[1]} DAYS`
}

/** 附註括號：中文用全形，英文用半形加空白 */
export function withNote(value: string, note: string | undefined, lang: PrintLang): string {
  if (!note) return value
  return lang === 'zh' ? `${value}（${note}）` : `${value} (${note})`
}

/** 項次第二行的分隔符號 */
export const SUBROW_SEPARATOR: Record<PrintLang, string> = { zh: '　／　', en: '  /  ' }

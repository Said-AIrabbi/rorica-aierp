import { PrintSheet, PrintSection, PrintTable, type PrintColumn, type PrintMetaItem } from '@/components/print/PrintSheet'
import { PRINT_TITLES_BY_LANG, VENDOR_SIGNATURE_LABELS, VENDOR_SIGNATURE_LABELS_EN } from '@/lib/print'
import { embossingText, fixedLengthText, packingMethodText, type PrintLang } from '@/lib/print-lang'
import { formatDate } from '@/lib/dates'
import { formatNumber } from '@/lib/units'
import { getVendor, productBranchSuffix, vendorDisplayName } from '@/mocks/data'
import type { PurchaseOrder, PurchaseOrderItem } from '@/types'
import { colorRatioText, purchaseOrderNoticeIds } from '@/lib/workflow'

/** 版面上的固定文字（決策192）：中文版、英文版各一套 */
const TEXT = {
  zh: {
    no: '項次',
    roricaItem: '皇加品名',
    vendorItem: '廠商品名',
    color: '顏色',
    qty: '數量 (Y)',
    packing: '包裝方式',
    colorRatio: (text: string) => `彩條：${text}`,
    orderNo: '訂購單號',
    source: '來源包裝通知單',
    date: '日期',
    seller: '賣方',
    dueDate: '交貨日期',
    dyeVendor: '染整廠（名稱＋廠點）',
    embossing: '燙金',
    details: '訂購明細',
    detailsNote: '明細逐列對應包裝通知單；數量一律以碼（Y）計，客戶以米下單者已換算為碼。',
    total: '合計',
    remarks: '備註',
    footNote: '本訂購單請於 2 日內簽名回傳；逾期未回傳者視同確認，不影響後續流程。',
    listSeparator: '、',
  },
  en: {
    no: 'NO.',
    roricaItem: 'RORICA ITEM',
    vendorItem: 'SUPPLIER ITEM',
    color: 'COLOR',
    qty: 'QTY (Y)',
    packing: 'PACKING',
    colorRatio: (text: string) => `Color ratio: ${text}`,
    orderNo: 'PO NO.',
    source: 'PACKING NOTICE REF.',
    date: 'DATE',
    seller: 'SUPPLIER',
    dueDate: 'DELIVERY DATE',
    dyeVendor: 'DYEING MILL (NAME + SITE)',
    embossing: 'EMBOSSING',
    details: 'ORDER DETAILS',
    detailsNote:
      'Each line corresponds to the packing notice. All quantities are in yards (Y); orders placed in meters have been converted to yards.',
    total: 'TOTAL',
    remarks: 'REMARKS',
    footNote:
      'Please sign and return this purchase order within 2 days. If it is not returned by then, it is deemed confirmed and processing will continue.',
    listSeparator: ', ',
  },
} as const

/**
 * 訂購明細欄位。
 *
 * 這張單是給賣方看的，故只印賣方作業需要的資訊：
 * - **客戶品名、加工方法不印**：客戶品名是皇加對客戶的稱呼，加工方法屬表5 二次加工的範疇，與供應商無關
 * - **胚布單另外不印顏色與包裝方式**：胚布是未染的坯布，顏色由後續染整決定；包裝方式屬成品交付規格
 *
 * - **數量一律以碼（Y）印一欄，不印換算的米數；單價與金額都不印**（決策156）：
 *   供應商以碼交貨，客戶以米下單（PI／表1 的建單基準為 M）者同樣只印換算後的碼數，
 *   兩個單位並列反而讓賣方猶豫該照哪一欄交。單價與金額皇加指定不印在交給賣方的紙本上
 */
/*
 * 欄寬以實測內容分配（2026/10/05），合計 190mm；決策155 起可用寬度為 196mm，多出的 6mm 按比例分給各欄。
 * 決策156 拿掉「≈ (M)」「單價」「金額」三欄後，空出的寬度分給品名與包裝方式（成品單）、全歸品名（胚布單）。
 * 成品單與胚布單的欄位數不同（胚布不印顏色、包裝方式與彩條，決策92），
 * 故品名欄的寬度分開給：胚布單少了三欄，那些寬度全歸品名。
 *
 * 彩條移到同一項次的第二行（見 ratioSubRow）——實測單欄內容需 114mm，
 * 留在表內其他欄位會被壓到每格都換行。
 */
const buildColumns = (isGreige: boolean, lang: PrintLang): PrintColumn<PurchaseOrderItem>[] => {
  const t = TEXT[lang]
  return [
    { header: t.no, cell: (_r, i) => i + 1, align: 'center', width: '10mm' },
    // 皇加品名：訂購成品才印；訂購胚布不印（2026-11-30）——胚布廠只認自己的廠商品名，寬度全歸廠商品名
    ...(isGreige
      ? []
      : [
          {
            header: t.roricaItem,
            cell: (r: PurchaseOrderItem) => `${r.roricaProductName}${productBranchSuffix(r.productId)}`,
            width: '40mm',
          },
        ]),
    // 廠商品名（決策158）：放在皇加品名與顏色之間，廠商對照自己的叫法才認得是哪一項；寬度由品名與包裝方式撥出
    {
      header: t.vendorItem,
      cell: (r: PurchaseOrderItem) => r.vendorProductName ?? ' ',
      width: isGreige ? '158mm' : '36mm',
    },
    // 顏色欄由 18mm 加寬（2026/10/20）：實際色名常帶色號與說明；決策158 加入廠商品名後為 36mm
    ...(isGreige ? [] : [{ header: t.color, cell: (r: PurchaseOrderItem) => r.color, width: '36mm' }]),
    { header: t.qty, cell: (r) => formatNumber(r.yard, 1), align: 'right', width: '22mm' },
    ...(isGreige
      ? []
      : [
          {
            header: t.packing,
            cell: (r: PurchaseOrderItem) => (
              <>
                {packingMethodText(r.packingMethod, lang)}
                {r.fixedLengthMeter ? <div>{fixedLengthText(r.fixedLengthMeter, lang)}</div> : null}
              </>
            ),
            width: '46mm',
          },
        ]),
  ]
}

/**
 * 同一項次的第二行：彩條。
 * 彩條與包裝方式同屬包裝要求，胚布單一律不印（決策92），故胚布單不輸出第二行。
 */
const ratioSubRow = (isGreige: boolean, lang: PrintLang) => (item: PurchaseOrderItem) => {
  if (isGreige) return null
  const ratios = (item.colorRatios ?? []).filter((v) => v.trim())
  if (ratios.length === 0) return null
  const text = lang === 'zh' ? colorRatioText(item.colorRatios) : ratios.map((v, i) => `Color ${i + 1}: ${v.trim()}`).join(' / ')
  return TEXT[lang].colorRatio(text)
}

/**
 * 表2 訂購單列印版面：送賣方（供應商／染整廠）簽名回傳的對外單據，
 * 故頁尾固定印出「2 日內簽名回傳」的簽回規則，並保留廠商簽章欄。
 *
 * 分中文版與英文版（決策192，比照 PI）：由列印按鈕選擇，兩版的欄位與內容相同，只有版面上的文字不同。
 * 廠商名稱、品名、顏色、備註等輸入內容照原樣列印。
 */
export function PurchaseOrderPrint({ order, lang }: { order: PurchaseOrder; lang: PrintLang }) {
  const t = TEXT[lang]
  const vendor = getVendor(order.vendorId)
  const dyeVendor = order.dyeVendorId ? getVendor(order.dyeVendorId) : undefined
  // 胚布單：顏色未定、包裝屬成品規格，兩欄都不印
  // 胚布單的欄位與欄寬都不同（不印顏色、包裝方式與彩條，決策92）
  const isGreige = order.type === '胚布'
  const columns = buildColumns(isGreige, lang)
  const qtyIndex = columns.findIndex((c) => c.header === t.qty)
  const titles = PRINT_TITLES_BY_LANG.purchaseOrder[lang]

  const meta: PrintMetaItem[] = [
    { label: t.orderNo, value: order.id },
    // 合併訂購（決策163）列出全部來源表1；明細不另加欄
    { label: t.source, value: purchaseOrderNoticeIds(order).join(t.listSeparator) },
    // 類型、狀態、數量輸入基準不列印：皆為皇加內部的採購分類與流程追蹤資訊
    { label: t.date, value: formatDate(order.createdAt) },
    { label: t.seller, value: vendorDisplayName(vendor) },
    { label: t.dueDate, value: formatDate(order.dueDate) },
    ...(dyeVendor ? [{ label: t.dyeVendor, value: vendorDisplayName(dyeVendor), span: 2 as const }] : []),
    { label: t.embossing, value: embossingText(order.embossing, lang) },
  ]

  return (
    <PrintSheet
      lang={lang}
      formCode={titles.formCode}
      title={titles.title}
      docNo={order.id}
      hideHeadDocNo
      date={order.createdAt}
      meta={meta}
      signatures={lang === 'zh' ? VENDOR_SIGNATURE_LABELS : VENDOR_SIGNATURE_LABELS_EN}
      tallSignatures
      footNote={t.footNote}
    >
      <PrintSection title={t.details} note={t.detailsNote}>
        <PrintTable
          columns={columns}
          rows={order.items}
          subRow={ratioSubRow(isGreige, lang)}
          /* 合計列以欄位位置推算，不寫死 null 的個數——欄位會依單據類型增減，寫死一定會錯位 */
          totalRow={columns.map((_col, i) => {
            if (i === 0) return t.total
            if (i === qtyIndex) return formatNumber(order.items.reduce((s, item) => s + item.yard, 0), 1)
            return null
          })}
        />
      </PrintSection>

      {order.note && (
        <PrintSection title={t.remarks}>
          <div className="pr-note-box" style={{ border: '0.5pt solid #000', minHeight: '12mm', padding: '1.5mm 2mm' }}>{order.note}</div>
        </PrintSection>
      )}
    </PrintSheet>
  )
}

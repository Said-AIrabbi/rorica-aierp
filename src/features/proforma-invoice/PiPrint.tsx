import { Fragment } from 'react'
import { PrintSheet, PrintSection, PrintTable, type PrintColumn } from '@/components/print/PrintSheet'
import { PI_SIGNATURE_LABELS, PI_SIGNATURE_LABELS_EN, PRINT_TITLES_BY_LANG, printValue } from '@/lib/print'
import {
  SUBROW_SEPARATOR,
  colorRatioPrintText,
  fixedLengthText,
  markingShapeText,
  packingMethodText,
  paymentTermText,
  withNote,
  type PrintLang,
} from '@/lib/print-lang'
import { resolvePiBankAccount } from '@/lib/company'
import { formatDate } from '@/lib/dates'
import { formatNumber, yardPriceToMeterPrice } from '@/lib/units'
import { formatAmount } from '@/lib/money'
import { PI_CURRENCY_SYMBOL, isSurchargeItem, piQuantityItems, piTotalAmount } from '@/lib/pi'
import { basisQtyText } from '@/components/shared/BasisQty'
import { companyProfile, getProduct } from '@/mocks/data'
import { MarkingThumbnail, SmallMarkingThumbnail } from '@/features/packing-notice/MarkingPrint'
import type { ProformaInvoice, ProformaInvoiceItem } from '@/types'

/** 版面上的固定文字（決策192）：中文版、英文版各一套，不再中英並列 */
const TEXT = {
  zh: {
    customer: '客戶',
    address: '收貨地址',
    currency: '幣別',
    terms: '貿易條件',
    from: '起運地',
    to: '目的地',
    delivery: '交期',
    days: (n: number) => `${n} 天`,
    validUntil: '報價有效期',
    payment: '付款條件',
    poNo: 'PO 單號',
    customerItem: '客戶品名',
    color: '顏色',
    qty: '數量',
    unitPrice: '單價',
    amount: '金額',
    total: '合計',
    description: '明細',
    bankInfo: '匯款資訊',
    bank: '銀行',
    swift: 'SWIFT',
    accountName: '戶名',
    accountNo: '帳號',
    bankAddress: '銀行地址',
    marks: '嘜頭',
    mark: '嘜頭',
    smallMark: '小嘜頭',
    validNote: (d: string) => `本報價有效期至 ${d}`,
    meterNote: '單價以米計（1 碼 ＝ 0.9144 米），金額依碼數結算，數量乘單價可能有小數尾差。',
  },
  en: {
    customer: 'MESSRS',
    address: 'ADDRESS',
    currency: 'CURRENCY',
    terms: 'TERMS',
    from: 'FROM',
    to: 'TO',
    delivery: 'DELIVERY',
    days: (n: number) => `${n} DAYS`,
    validUntil: 'VALID UNTIL',
    payment: 'PAYMENT',
    poNo: 'PO NO.',
    customerItem: 'CUSTOMER ITEM',
    color: 'COLOR',
    qty: 'QTY',
    unitPrice: 'UNIT PRICE',
    amount: 'AMOUNT',
    total: 'TOTAL',
    description: 'DESCRIPTION',
    bankInfo: 'BANK INFORMATION',
    bank: 'BANK',
    swift: 'SWIFT',
    accountName: 'ACCOUNT NAME',
    accountNo: 'ACCOUNT NO.',
    bankAddress: 'BANK ADDRESS',
    marks: 'SHIPPING MARKS',
    mark: 'SHIPPING MARK',
    smallMark: 'SMALL MARK',
    validNote: (d: string) => `This quotation is valid until ${d}.`,
    meterNote:
      'Unit prices are per meter (1 yard = 0.9144 m). Amounts are settled in yards, so quantity × unit price may differ slightly due to rounding.',
  },
} as const

/**
 * PI 單列印版面（Phase 2 決策22，版面比照現行 BR6 範本）。
 * 這張單是給客戶的報價／預估發票，故金額、付款條件、皇加收款帳戶一律列印（決策35）；
 * 皇加內部的流程資訊（狀態、來源表1）不印。
 *
 * 分中文版與英文版（決策192）：由列印按鈕選擇，兩版的欄位與內容相同，只有版面上的文字不同。
 * 使用者輸入的內容（客戶名稱、品名、顏色、付款條件、備註）照原樣列印。
 */
export function PiPrint({ pi, lang }: { pi: ProformaInvoice; lang: PrintLang }) {
  const t = TEXT[lang]
  const symbol = PI_CURRENCY_SYMBOL[pi.currency]
  /**
   * 收款帳戶（決策138）：送簽後印的是**凍結的副本**，不是現在的主檔內容。
   * 已對外送出的 PI 重印必須與客戶手上那張紙一致——
   * 否則客戶照新帳戶匯款，錢進了哪裡沒人說得清。
   */
  const bank = resolvePiBankAccount(companyProfile, pi)
  const total = piTotalAmount(pi)
  // 數量合計不含 surcharge（決策157）：它是費用，數量只是用來乘出金額
  const quantityItems = piQuantityItems(pi.items)
  const totalQty = quantityItems.reduce((sum, item) => sum + (pi.itemUnit === 'Yard' ? item.yard : item.meter), 0)
  /**
   * 單價的列印單位跟著報價基準走（2026/10/05，決策134 之一）。
   * 原本固定印每碼：以米報價的客戶拿「米數 × 每碼單價」會算出一個不等於金額的數字，
   * 得自己發現要換算成碼才對得上。改為單位一致後，紙上的數量 × 單價 ≈ 金額。
   */
  const pricePerDisplayUnit = (row: ProformaInvoiceItem) =>
    pi.itemUnit === 'Yard' ? row.unitPrice : yardPriceToMeterPrice(row.unitPrice)
  const priceUnitLabel = pi.itemUnit === 'Yard' ? 'Y' : 'M'
  // 括號：中文版用全形，英文版用半形
  const paren = (s: string) => (lang === 'zh' ? `（${s}）` : ` (${s})`)
  // 數量單位：中文版寫碼／米，英文版沿用 Yard／Meter
  const qtyUnit = lang === 'zh' ? (pi.itemUnit === 'Yard' ? '碼' : '米') : pi.itemUnit

  /*
   * 欄寬以實測內容分配（2026/10/05）：逐欄量出種子資料裡最長的內容需要幾毫米，
   * 再把剩餘寬度分給可能變長的文字欄，合計 190mm；決策155 起可用寬度為 196mm（210 − 左右各 7mm），表格寬 100%，多出的 6mm 由瀏覽器按比例分給各欄。
   */
  const columns: PrintColumn<ProformaInvoiceItem>[] = [
    { header: t.poNo, cell: (row) => row.poNo, width: '21mm' },
    /*
     * 皇加品名不印（2026/12/14）：PI 給客戶看，只列客戶品名；省下的 26mm 分給客戶品名與顏色。
     * surcharge 列原本靠皇加品名欄的「surcharge」辨識（決策157），欄位拿掉後若客戶品名沒填，
     * 改在客戶品名欄印 SURCHARGE，免得客戶看不出這一列是什麼費用。
     */
    {
      header: t.customerItem,
      cell: (row) =>
        isSurchargeItem(row) && !row.customerProductName?.trim() ? 'SURCHARGE' : printValue(row.customerProductName),
      width: '48mm',
    },
    { header: t.color, cell: (row) => row.color, width: '33mm' },
    {
      // 只印報價基準那個單位的數量，不附換算值（決策174）
      header: `${t.qty}${paren(qtyUnit)}`,
      cell: (row) =>
        // surcharge 只印乘出金額用的數字，不帶單位、不附碼數——它不是布的長度（決策157）
        isSurchargeItem(row)
          ? formatNumber(pi.itemUnit === 'Yard' ? row.yard : row.meter, 2)
          : basisQtyText(row.yard, row.meter, pi.itemUnit),
      align: 'right',
      width: '30mm',
    },
    {
      // 標題分兩行：接成一行時它比欄內的數字長得多，欄寬只能遷就標題，
      // 省下的寬度讓給內容真的會變長的顏色與客戶品名
      header: (
        <>
          <div>{t.unitPrice}</div>
          <div>{paren(`${symbol}/${priceUnitLabel}`).trim()}</div>
        </>
      ),
      cell: (row) => formatAmount(pricePerDisplayUnit(row), pi.currency),
      align: 'right',
      width: '20mm',
    },
    {
      header: `${t.amount}${paren(symbol)}`,
      cell: (row) => formatAmount(row.unitPrice * row.yard, pi.currency),
      align: 'right',
      width: '26mm',
    },
  ]

  const validUntil = formatDate(pi.quoteValidUntil)
  const titles = PRINT_TITLES_BY_LANG.proformaInvoice[lang]

  return (
    <PrintSheet
      lang={lang}
      contact="company"
      formCode={titles.formCode}
      title={titles.title}
      docNo={pi.id}
      date={pi.createdAt}
      meta={[
        { label: t.customer, value: pi.customerName },
        { label: t.address, value: printValue(pi.shippingAddress), span: 2 },
        { label: t.currency, value: pi.currency },
        { label: t.terms, value: withNote(pi.tradeTerm, pi.tradeTermNote, lang) },
        { label: t.from, value: pi.portOfLoading },
        { label: t.to, value: printValue(pi.destination) },
        { label: t.delivery, value: withNote(t.days(pi.leadTimeDays), pi.leadTimeNote, lang) },
        { label: t.validUntil, value: validUntil, span: 2 },
        { label: t.payment, value: withNote(paymentTermText(pi.paymentTerm, lang), pi.paymentTermNote, lang), span: 2 },
      ]}
      signatures={lang === 'zh' ? PI_SIGNATURE_LABELS : PI_SIGNATURE_LABELS_EN}
      tallSignatures
      footNote={
        pi.itemUnit === 'Yard'
          ? t.validNote(validUntil)
          : // 每米單價為每碼單價 ÷ 0.9144 的換算值，印到小數 2 位；數量乘單價與金額可能有尾差，先講明免得客戶來問
            `${t.validNote(validUntil)}${lang === 'zh' ? '。' : ' '}${t.meterNote}`
      }
    >
      <PrintSection title={t.description}>
        <PrintTable
          columns={columns}
          rows={pi.items}
          // 合計列依欄位位置推算，避免欄位增減時空欄數寫死對不上
          totalRow={[
            t.total,
            null,
            null,
            `${formatNumber(totalQty, pi.itemUnit === 'Yard' ? 0 : 1)} ${qtyUnit}`,
            null,
            `${symbol} ${formatAmount(total, pi.currency)}`,
          ]}
          subRow={(row) => {
            // surcharge 沒有規格、包裝與彩條可印（決策157）
            if (isSurchargeItem(row)) return row.note || null
            const product = row.productId ? getProduct(row.productId) : undefined
            // 規格與彩條字串長，擠在同一列會把表格撐爆，故放到同一項次的第二行
            const parts = [
              product?.material,
              product?.widthSpec,
              product?.weightGY ? `${product.weightGY}G/Y` : '',
              packingMethodText(row.packingMethod, lang),
              fixedLengthText(row.fixedLengthMeter, lang),
              colorRatioPrintText(row.colorRatios, lang),
              row.note,
            ].filter(Boolean)
            return parts.length > 0 ? parts.join(SUBROW_SEPARATOR[lang]) : null
          }}
        />
      </PrintSection>

      {/* 皇加自身的收款帳戶：客戶要匯款給皇加，故一律列印（決策35） */}
      <PrintSection title={t.bankInfo}>
        <table className="pr-table">
          <tbody>
            <tr>
              <th style={{ width: '30mm' }}>{t.bank}</th>
              {/*
                行名跟著版面語言：英文版英文行名優先（國外銀行不受理中文行名），
                中文版中文行名優先；缺的那種語言退回另一種
              */}
              <td>
                {printValue(lang === 'en' ? bank?.bankNameEn || bank?.bankName : bank?.bankName || bank?.bankNameEn)}
                {bank?.bankCode ? paren(bank.bankCode) : ''}
              </td>
              {/* 英文版的 ACCOUNT NO. 較長，欄寬加大免得帳號被擠到換行 */}
              <th style={{ width: lang === 'en' ? '32mm' : '26mm' }}>{t.swift}</th>
              <td style={{ width: '34mm' }}>{printValue(bank?.swift)}</td>
            </tr>
            <tr>
              <th>{t.accountName}</th>
              <td>{printValue(bank?.accountName)}</td>
              <th>{t.accountNo}</th>
              <td style={{ whiteSpace: 'nowrap' }}>{printValue(bank?.accountNo)}</td>
            </tr>
            {/* 受款行地址：國外匯款常被要求填寫；沒填則整列不印，不留空白欄位 */}
            {bank?.bankAddress && (
              <tr>
                <th>{t.bankAddress}</th>
                <td colSpan={3}>{bank.bankAddress}</td>
              </tr>
            )}
          </tbody>
        </table>
      </PrintSection>

      {/*
        嘜頭以圖示呈現（決策145）：客戶在報價單上就看到箱子上實際會印成什麼樣子，
        而不是一串用斜線串起來的欄位值。圖裡的每一行就是日後貼箱的內容（與表8 列印同一個元件），
        照填寫內容原樣列印，不隨版面語言改變；有加印小嘜頭者並列小嘜頭的圖。
      */}
      <PrintSection title={t.marks}>
        <div className="pr-mark-thumbs">
          {pi.markings.map((marking, i) => {
            const label = pi.markings.length > 1 ? `${t.mark} ${i + 1}/${pi.markings.length}` : t.mark
            return (
              <Fragment key={i}>
                <div className="pr-mark-thumb-item">
                  <div className="pr-mark-thumb-caption">
                    {label}　{markingShapeText(marking.shape, lang)}
                  </div>
                  <MarkingThumbnail marking={marking} />
                </div>
                {marking.hasSmallMarking && (
                  <div className="pr-mark-thumb-item">
                    <div className="pr-mark-thumb-caption">
                      {label}　{t.smallMark}
                    </div>
                    <SmallMarkingThumbnail marking={marking} />
                  </div>
                )}
              </Fragment>
            )
          })}
        </div>
      </PrintSection>
    </PrintSheet>
  )
}

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import type { ColumnDef } from '@tanstack/react-table'
import { Info } from 'lucide-react'
import { PageHeader } from '@/components/shared/PageHeader'
import { DataTable } from '@/components/shared/DataTable'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { api } from '@/mocks/api'
import { getProduct, productBranchSuffix } from '@/mocks/data'
import { rollLengthText } from '@/components/shared/BasisQty'
import { ColorSwatch } from '@/components/shared/ColorSwatch'
import { digitalColorFor } from '@/lib/digital-color'
import { rollDisplayStatus } from '@/lib/inventory'
import { ScanInput, type ScanFeedback } from '@/components/shared/ScanInput'
import { findLabelByScan, normalizeScan } from '@/lib/scan'
import type { FabricLabel } from '@/types'

export function FabricLabelListPage() {
  const navigate = useNavigate()
  const { data = [], isLoading } = useQuery({ queryKey: ['fabricLabels'], queryFn: api.fabricLabels })
  const [scanFeedback, setScanFeedback] = useState<ScanFeedback | null>(null)
  /** 掃條碼查詢：掃到就直接開那一卷；查不到留在本頁顯示原因 */
  const handleScan = (raw: string) => {
    const label = findLabelByScan(data, raw)
    if (label) navigate(`/fabric-label/${label.id}`)
    else setScanFeedback({ ok: false, text: `查無入庫條碼 ${normalizeScan(raw)}` })
  }

  const columns = useMemo<ColumnDef<FabricLabel, unknown>[]>(
    () => [
      { accessorKey: 'rollCode', header: '入庫條碼' },
      {
        // 布卷存的是記錄識別碼（產品編號-分支），畫面只顯示產品編號，分支已由品名後綴呈現
        id: 'productCode',
        header: '產品編號',
        accessorFn: (row) => (row.productId ? (getProduct(row.productId)?.productCode ?? row.productId) : '-'),
      },
      { accessorKey: 'receiptId', header: '來源入庫單' },
      {
        id: 'productName',
        header: '皇加品名',
        // 與商品主檔一致：同品名有多個規格分支時附上分支序號（如 N120-02），單一分支不加
        accessorFn: (row) => `${row.productName}${productBranchSuffix(row.productId)}`,
      },
      { id: 'composition', header: '成分', accessorFn: (row) => row.composition ?? '-' },
      {
        accessorKey: 'color',
        header: '顏色',
        // 預覽色取自商品主檔的歷史色號（布卷本身不另存電腦色號）
        cell: ({ row }) => (
          <span className="inline-flex items-center gap-1.5">
            <ColorSwatch
              compact
              digital={digitalColorFor(getProduct(row.original.productId ?? ''), row.original.color)?.digital}
            />
            {row.original.color}
          </span>
        ),
      },
      { id: 'width', header: '幅寬', accessorFn: (row) => `${row.width}"` },
      { id: 'batchCode', header: '批', accessorFn: (row) => row.batchCode ?? '-' },
      // 倉儲版號（2026/12/14）：只在系統內查詢用，不印在實體標籤上；搜尋框也找得到
      { id: 'storagePalletNo', header: '倉儲版號', accessorFn: (row) => row.storagePalletNo ?? '-' },
      // 長度以該捲入庫時實際量測的單位為主值，另一單位標 ≈ 為換算值
      { id: 'length', header: '長度（實測單位為主）', accessorFn: (row) => rollLengthText(row.length, row.unit) },
      // 出貨次數（決策166）：部分出貨不再改狀態，出過幾次看這一欄
      { id: 'shipments', header: '出貨次數', accessorFn: (row) => row.shipments?.length ?? 0 },
      {
        id: 'status',
        header: '狀態',
        // 被某張表1 鎖住的在庫布卷顯示「預留中」（決策170）
        accessorFn: (row) => rollDisplayStatus(row),
        cell: ({ getValue }) => <StatusBadge status={getValue<string>()} />,
      },
    ],
    [],
  )

  return (
    <div>
      <PageHeader
        title="布卷資料（跨商品檢視）"
        formCode="主檔"
        description="倉庫裡實際存在的每一捲布，入庫確認時由表6並行產生。庫存查詢與接疋判斷實際查的就是這份資料。"
      />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-brand/30 bg-brand/10 p-3 text-sm text-ink-body">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-brand-dark" />
        <span>
          本頁為<strong>跨商品</strong>的布卷查詢（如只知道條碼、要找出是哪一捲時使用）。日常操作請由
          <Link to="/masters/products" className="mx-1 font-medium text-brand-dark underline">
            商品主檔
          </Link>
          點入商品，該分支的布卷即列於商品詳細頁——資料層布卷仍是獨立主檔（一列＝實際存在的一捲布，庫存帳性質），
          商品一列則＝一個產品分支（型錄性質），庫存比對只比對同一產品分支的布卷。
          點進任一捲可檢視長度異動紀錄、分割或合併布卷，並列印貼附於布捲的實體標籤（表7 列印格式）。
        </span>
      </div>
      <ScanInput className="mb-3" onScan={handleScan} feedback={scanFeedback} placeholder="掃描入庫條碼，直接開啟該布卷" autoFocus />
      <DataTable
        columns={columns}
        data={data}
        searchPlaceholder="搜尋條碼、入庫單、倉儲版號..."
        onRowClick={(row) => navigate(`/fabric-label/${row.id}`)}
        emptyText={isLoading ? '載入中...' : '目前沒有入庫條碼紀錄'}
      />
    </div>
  )
}

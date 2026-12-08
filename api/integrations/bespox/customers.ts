/**
 * ERP 主檔查詢介面 v0：GET /api/integrations/bespox/customers
 * 選布平台用來查 ERP 的客戶主檔。只讀不寫；資料來源與驗證方式同庫存端點（inventory.ts）。
 *
 * 查詢參數（皆選填；條件之間為「且」，同一參數帶多個為「或」）：
 *   customer_id  ERP 客戶系統編號（CUST-001），可重複，最多 100 個
 *   code         客戶代碼，可重複，最多 100 個，不分大小寫
 *   status       客戶狀態（潛客、A level、B level、C level、已歇業），可重複
 *   q            關鍵字：比對客戶代碼、簡稱、中英文全名，不分大小寫
 *   limit        1～1000；不帶即回傳全部
 *   offset       預設 0
 *
 * 欄位換算與不提供的欄位見 api/_lib/bespox-masters.ts。
 */
import { buildCustomers, type CustomerRow } from '../../_lib/bespox-masters'
import { json, keyword, paging, readSnapshotData, rejectUnknownParams, repeated, serve, workspace } from '../../_lib/bespox-request'

export const config = { runtime: 'edge' }

export default function handler(req: Request): Promise<Response> {
  return serve(req, async (params) => {
    rejectUnknownParams(params, ['customer_id', 'code', 'status', 'q', 'limit', 'offset'])
    const query = {
      customerIds: repeated(params, 'customer_id'),
      codes: repeated(params, 'code'),
      statuses: repeated(params, 'status'),
      keyword: keyword(params),
      ...paging(params),
    }
    const ws = workspace()
    const data = await readSnapshotData(ws)
    // 工作區還沒有快照：回 503，選布平台保留上次取得的值
    if (!Array.isArray(data?.customers)) return json({ error: `工作區 ${ws} 尚無 ERP 快照` }, 503)
    return json(buildCustomers(data.customers as CustomerRow[], new Date(), query))
  })
}

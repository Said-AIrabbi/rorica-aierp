/**
 * ERP 主檔查詢介面 v0：GET /api/integrations/bespox/products
 * 選布平台用來查 ERP 的產品主檔。只讀不寫；資料來源與驗證方式同庫存端點（inventory.ts）。
 * 這裡的 product_id 與庫存端點的 product_id 是同一個鍵（產品編號-產品序號，如 8-13-02）。
 *
 * 查詢參數（皆選填；條件之間為「且」，同一參數帶多個為「或」）：
 *   product_id     產品分支鍵，可重複，最多 100 個
 *   product_code   產品編號（類別-流水號，如 8-13；同編號的各規格分支都會回傳），可重複
 *   category_code  產品類別代碼（1～19），可重複
 *   q              關鍵字：比對皇加品名、產品編號，不分大小寫
 *   limit          1～1000；不帶即回傳全部
 *   offset         預設 0
 *
 * 欄位換算與不提供的欄位（客戶品名、所屬客戶、進價、售價等）見 api/_lib/bespox-masters.ts。
 */
import { buildProducts, type MasterProductRow } from '../../_lib/bespox-masters'
import { json, keyword, paging, readSnapshotData, rejectUnknownParams, repeated, serve, workspace } from '../../_lib/bespox-request'

export const config = { runtime: 'edge' }

export default function handler(req: Request): Promise<Response> {
  return serve(req, async (params) => {
    rejectUnknownParams(params, ['product_id', 'product_code', 'category_code', 'q', 'limit', 'offset'])
    const query = {
      productIds: repeated(params, 'product_id'),
      productCodes: repeated(params, 'product_code'),
      categoryCodes: repeated(params, 'category_code'),
      keyword: keyword(params),
      ...paging(params),
    }
    const ws = workspace()
    const data = await readSnapshotData(ws)
    // 工作區還沒有快照：回 503，選布平台保留上次取得的值
    if (!Array.isArray(data?.products)) return json({ error: `工作區 ${ws} 尚無 ERP 快照` }, 503)
    return json(buildProducts(data.products as MasterProductRow[], new Date(), query))
  })
}

/**
 * 選布平台主檔查詢端點（customers、products）共用的請求處理：驗證、讀快照、參數解析、JSON 回應。
 * 做法與 api/integrations/bespox/inventory.ts 相同——同一把 token、同一個工作區設定、只讀不寫。
 *
 * 環境變數：
 *   ERP_BESPOX_TOKEN      Bearer token；未設定時一律 401，不開放匿名讀主檔
 *   ERP_BESPOX_WORKSPACE  讀哪個工作區的快照，預設 demo
 */

/** 可重複帶的參數（customer_id、product_id…）一次最多幾個 */
export const REPEAT_MAX = 100
/** limit 的上限 */
export const LIMIT_MAX = 1000
/** q 關鍵字的長度上限 */
const KEYWORD_MAX = 100

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/** 參數不合法：由端點轉成 400 */
export class BadRequest extends Error {}

/** 通過回 undefined；否則回應該直接送出的錯誤回應 */
export function rejectUnlessAuthorized(req: Request): Response | undefined {
  if (req.method !== 'GET') return json({ error: `不支援的方法 ${req.method}` }, 405)
  const expected = process.env.ERP_BESPOX_TOKEN
  if (!expected || req.headers.get('authorization') !== `Bearer ${expected}`) {
    return json({ error: 'missing or wrong token' }, 401)
  }
  return undefined
}

export function workspace(): string {
  return (process.env.ERP_BESPOX_WORKSPACE ?? 'demo').toLowerCase()
}

/** 讀 ERP 快照的 data 區塊；工作區還沒有人操作過時回 undefined（種子資料只在瀏覽器裡產生） */
export async function readSnapshotData(ws: string): Promise<Record<string, unknown> | undefined> {
  const env = process.env
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token) throw new Error('尚未連結 Upstash Redis')
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['GET', `rorica:${ws}:data`]),
  })
  if (!res.ok) throw new Error(`Redis 回應 ${res.status}`)
  const body = (await res.json()) as { result?: string | null; error?: string }
  if (body.error) throw new Error(body.error)
  // 快照外層為 { data, permissions }（src/prototype-storage/boot.ts）
  const payload = body.result ? (JSON.parse(body.result) as { data?: Record<string, unknown> } | null) : null
  return payload?.data ?? undefined
}

/** 可重複帶的參數：去空白、去重；空字串或超過上限即 400。沒帶回 undefined */
export function repeated(params: URLSearchParams, name: string): string[] | undefined {
  const values = params.getAll(name).map((v) => v.trim())
  if (values.length === 0) return undefined
  if (values.some((v) => v === '')) throw new BadRequest(`empty ${name}`)
  if (values.length > REPEAT_MAX) throw new BadRequest(`at most ${REPEAT_MAX} ${name}`)
  return [...new Set(values)]
}

export function keyword(params: URLSearchParams): string | undefined {
  const q = params.get('q')?.trim()
  if (!q) return undefined
  if (q.length > KEYWORD_MAX) throw new BadRequest(`q is at most ${KEYWORD_MAX} characters`)
  return q
}

function wholeNumber(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name)
  if (raw == null) return undefined
  if (!/^\d+$/.test(raw.trim())) throw new BadRequest(`${name} must be a non-negative integer`)
  return Number(raw.trim())
}

/** limit 不帶即回傳全部；有帶須為 1～LIMIT_MAX。offset 預設 0 */
export function paging(params: URLSearchParams): { limit?: number; offset: number } {
  const limit = wholeNumber(params, 'limit')
  if (limit != null && (limit < 1 || limit > LIMIT_MAX)) throw new BadRequest(`limit must be between 1 and ${LIMIT_MAX}`)
  return { limit, offset: wholeNumber(params, 'offset') ?? 0 }
}

/** 不認得的參數直接 400：拼錯參數名卻拿到「全部資料」，比拿到錯誤更難發現 */
export function rejectUnknownParams(params: URLSearchParams, allowed: string[]): void {
  const unknown = [...new Set([...params.keys()])].filter((k) => !allowed.includes(k))
  if (unknown.length) throw new BadRequest(`unknown parameter: ${unknown.join(', ')}`)
}

/** 端點共用的外層：驗證 → 執行 → 把參數錯誤轉 400、其餘錯誤轉 503 */
export async function serve(req: Request, run: (params: URLSearchParams) => Promise<Response>): Promise<Response> {
  const rejected = rejectUnlessAuthorized(req)
  if (rejected) return rejected
  try {
    return await run(new URL(req.url).searchParams)
  } catch (error) {
    if (error instanceof BadRequest) return json({ error: error.message }, 400)
    return json({ error: error instanceof Error ? error.message : String(error) }, 503)
  }
}

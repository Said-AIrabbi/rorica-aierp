/// <reference types="vite/client" />

/** build 當下的時間（ISO 字串），由 vite.config.ts 的 define 注入 */
declare const __BUILD_TIME__: string

/**
 * 選布平台自己的網址（PORTAL_ORIGIN 的 origin，build 時由 vite.config.ts 注入；未設定為空字串）。
 * 選布平台掛在本站 /portal 底下時，使用者也可能直接從這個網址打開後台，Agents協作中心要接受它當上層頁面。
 */
declare const __PORTAL_DIRECT_ORIGIN__: string

# MCP 工具提示與 Wanderlog 方案驗證

MCP 的 `readOnlyHint`、`destructiveHint`、`idempotentHint` 和 `openWorldHint` 描述整個工具可執行的行為。工具有預覽模式時，仍須考慮實際提交的路徑。提示不替代 Wanderlog 的認證、權限檢查或方案限制。 [MCP Tools 規格](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

本批從處理流程核對工具提示，並用 MCP `tools/list` 驗證結果。

| 工具 | 行為證據 |
| --- | --- |
| `wanderlog_get_trip_url`、`wanderlog_get_trip_forwarding_email` | 讀取行程資料並在本機組出連結或地址。地址仍需使用有授權的郵件轉寄流程實測匯入。 |
| `wanderlog_search_places`、`wanderlog_search_guides`、`wanderlog_get_guide` | 查詢行程上下文、景點或指南，可能呼叫 Wanderlog 的外部服務。 |
| `wanderlog_list_expenses`、`wanderlog_list_journal` | 從行程快照取得費用或旅誌。行程快照可由 Wanderlog 網路服務取得。 |
| `wanderlog_search_hotels` | 提供 `currency` 時會嘗試設定 Wanderlog 登入工作階段的幣別偏好，因此不宣告唯讀。 |
| `wanderlog_create_trip` | 建立新行程。相同參數重送可再建立行程，應保留非冪等提示。 |
| `wanderlog_batch_add_places` | 預設預覽，`preview: false` 仍可提交新增，維持可寫入的提示。 |

## 方案實證

以下保留歷史驗證與待驗收項目。正式記錄應包括帳號方案、操作、REST／重新訂閱或訪客端讀回證據，以及臨時測試資料清理結果。任何寫入都限當次新建且已核對擁有者與私密性的暫存行程。

| 流程 | 已有證據 | 待驗收或前置條件 |
| --- | --- | --- |
| 訂位郵件轉寄 | v0.8.0 已唯讀驗證行程資料及匯出。地址由讀回的行程 ID 組成。 | 有受控寄件帳號、合成訂位內容及寄信授權後，使用已核對為免費方案的帳號驗證轉寄後只新增預期紀錄。Gmail 自動匯入另行驗證。 |
| 分享權限 | v0.7.0 有四種唯讀連結及訪客端遮蔽記錄。 | 在已確認免費方案的帳號重驗。編輯者實際寫入與個別角色切換仍需第二帳號及相應授權。 |
| 媒體引用及新檔 | v0.7.0 已實測現有照片引用的排序、移除和補回，既有附件排序與移除保留模擬測試。 | 以已確認免費方案及 Pro 方案的帳號分別驗證限制。新檔上傳另須可驗證的介面。 |
| Google Maps 匯出 | 官方將此功能列於 Pro 功能表。MCP 提供 Markdown、CSV、iCalendar。 | 以已確認免費方案的帳號查驗可否執行及額度。Pro 端驗證需要適當帳號或授權。 |

[歷史實測與後續驗收記錄](kanban.md) · [Wanderlog 官方功能](https://wanderlog.com/) · [郵件匯入官方說明](https://help.wanderlog.com/hc/en-us/articles/4625693334811)

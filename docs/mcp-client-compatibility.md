# MCP 客戶端相容性

升級 v0.9.0 客戶端時，請沿用各工具在 `tools/list` 公布的名稱、欄位與必填條件。以下呼叫方式在 v0.9.0 與 v1.0.0 開發分支皆有 MCP 測試。

| 操作 | 工具與欄位 |
| --- | --- |
| 修改航班 | `wanderlog_edit_flight` 用 `flight` 選取現有航班，例如 `NH890 SYD-HND`。`new_flight` 是新的班號。 |
| 修改住宿 | `wanderlog_update_hotel` 用 `hotel` 選取住宿。接受完整名稱、清單位置（如 `#1`）或 `id:<id>`。 |
| 讀取單日 | `wanderlog_get_trip` 用 `day`，接受 `day 2`、`Nov 2` 或 `2025-11-02`。省略會回傳整趟旅行。 |
| 複製日程 | `wanderlog_copy_day` 同時指定 `source_day` 和 `target_day`。來源日原有內容會保留，複製區塊會加入目的日。 |

`wanderlog_get_trip` 會忽略額外欄位。單獨送出 `target_day` 等同省略 `day`，因此會取得整趟旅行。`wanderlog_edit_flight`、`wanderlog_update_hotel` 和 `wanderlog_copy_day` 則在驗證階段拒絕額外欄位。客戶端應依各工具的 schema 組裝參數。

既有航班與住宿編輯呼叫若省略 `preview`，仍會直接執行。有需要預覽時，先傳 `preview: true`，核准後以相同業務參數加上 `preview: false` 和取得的 `preview_token` 再提交。

維護工具時，以 v0.9.0 的 `tools/list` fixture 和實際 `callTool` 測試驗收。如果之後需要統一名稱或定位欄位，新增入口須與舊入口使用相同處理流程，保留舊名稱、舊欄位與現有驗證行為，並在開始遷移前提供可執行的舊、新呼叫範例。額外欄位的處理也屬於既有行為，部署加嚴驗證前須先核對影響範圍和客戶端遷移方式。

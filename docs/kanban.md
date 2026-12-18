# Wanderlog MCP 開發計畫與交接

以 v0.5.0 為基準。優先補齊 Wanderlog 免費版功能，維持現有工具與參數相容。暫緩官方 Pro 路線最佳化、需訂閱的匯出與其他無法驗證的付費功能。Google Maps 匯出待確認免費版權限。無自建 AI 服務計畫。

## ✅ v0.6.0 基本操作（PR #29 已合併至 main，尚未發布）

### ✅ 第一批（真實 API 驗證完成）

- [x] set_travel_mode 設定或清除當日景點交通方式
- [x] list_members 列出可供分帳的旅行成員
- [x] remove_checklist_item 刪除單一項目
- [x] reorder_checklist_items 調整清單順序，保留勾選狀態
- [x] update_car_rental 編輯取還車地點、日期、時間與確認碼

#### 交接給下一個 session

- 第一批已從先前討論恢復並整合。README、CHANGELOG、MCP 註冊和測試已同步。版本維持 0.5.0，尚未發布。
- [x] 已修正第一批審查的兩個誤選問題。清單比對統一空白，交通方式與景點排序遇到全名和序數指向不同景點時會先要求釐清。
- 已通過 format:check、lint（0 錯誤、49 警告）、typecheck、build、68 個檔案共 1,155 項單元測試。
- [x] 在 b9b65ae 核對 MCP Development Test 身分與 REST、WebSocket 連線。mutations.test.ts 和 transit-mutations.test.ts 共 24 項實測通過，涵蓋五項工具，已確認無本次建立的旅行殘留。

### ✅ 第二批（含雙人分帳與還款實測）

- [x] set_section_style 地圖標記顏色與圖示
- [x] add_payment 新增還款
- [x] remove_payment 刪除還款
- [x] set_simplify_debt 切換簡化債務

- [x] MCP Development Test 實測標記顏色與圖示、簡化債務，寫入後以 REST 讀回並確認還原。兩項還款工具均拒絕同一成員互付。
- [x] 沿用既有成員解析與幣別精度計算。單元測試核對 USD、JPY 還款前後餘額、重複新增確認與依時間戳刪除。
- [x] 修復第二批六項審查問題。還款依幣別精度比對、支援 candidate_page 唯讀分頁，且只驗證目標紀錄。地圖標記沿用清單顯示名稱與含未定日期的天次，重複日期需指定天次。
- [x] format:check、lint（0 錯誤、49 警告）、typecheck、build、70 個檔案共 1,184 項單元測試通過。
- [x] mutations.test.ts 與 expenses.test.ts 首輪 28/29 通過，move_place 遇到一次 ShareDB 版本衝突。循序重跑 29/29 通過，含預設清單標記寫入及 REST 讀回，已確認無本次測試旅行殘留。
- [x] 在 14da324 用 MCP Development Test 兩名註冊成員實測 USD、JPY 平分及部分還款。ShareDB 寫入後以 REST 讀回，核對付款雙方、幣別、金額、時間戳和兩人各幣別餘額。重複新增防護、確認後重複新增、拒絕歧義刪除、唯讀預覽與指定時間戳刪除均通過。已清除測試支出及還款，確認完整預算資料與原始快照一致。

## 🚧 v0.7.0 官方免費功能

### ✅ 第一批（從 main 的 4787e49 開始）

- [x] edit_flight 支援修改班號、航空公司、機場與地圖標記、起降日期時間、確認碼、旅客和備註。只變更行程紀錄。
- [x] move_block 支援用 target_day 跨日移動獨立筆記，保留原 ID、格式與附件。可指定來源天次與目的位置。
- [x] edit_checklist_item 修改單一清單項目文字並保留勾選狀態和 ID。重名項目需指定目前位置。
- [x] annotate_place 以指定或既有的開始時間搭配 duration_minutes 計算結束時間，跨午夜需明確指定 overnight。
- [x] format:check、lint（0 錯誤、49 警告）、typecheck、build、70 個檔案共 1,218 項單元測試通過。
- [x] 66 項整合測試通過。四項功能使用新建的私人測試旅行寫入並以 REST 讀回核對，已確認無測試旅行殘留。

### 📍 後續批次

- [ ] 統一處理住宿、交通、租車及航班預訂刪除
- [ ] 複製景點、筆記、每日行程及整趟旅行
- [ ] 確認權限後支援成員邀請、權限調整、移除、照片與附件管理

## ⏸️ v0.8.0 MCP 進階操作

- [ ] 優先支援批次增改、行程與預訂日期平移、寫入預覽
- [ ] 衝突檢查納入交通時間、營業時間與休館日
- [ ] 跨旅行複製、備份差異比較、指定操作復原
- [ ] 匯出 Markdown、CSV、iCalendar

## ⏸️ v0.9.0 選配行程最佳化外掛

- [ ] 利用座標、交通時間與快取建立時間矩陣，限制查詢量，區分估算與實際交通資料
- [ ] 支援固定起終點、交通方式、景點排序、前後時間比較，預覽確認後才寫回
- [ ] 納入固定預約、營業時間、停留時間、步行上限、用餐休息及多日負荷

由演算法計算，AI 解讀需求並說明結果。不依賴 Pro 或額外 LLM API Key。

## ⏸️ v1.0.0 穩定版

- [ ] 檢查免費版覆蓋率、工具命名、參數一致性及文件
- [ ] 持續改善大型行程首次讀取、回傳長度、WebSocket 恢復，評估 upstream PR #93
- [ ] 完整整合測試、安全性及隱私檢查

## 每批交付

開工前核對 main、PR、上游與其他 Fork，與本機 CLI 避免重複開發。確認資料格式，保留未知欄位，既有旅行寫入走 submitOp。補單元測試，執行 format:check、lint、typecheck、build、test。用 MCP Development Test 專用旅行驗證寫入、重新讀取和清理，未實測項目明確標示。同步 README、CHANGELOG、本看板，每批獨立提交。勿提交憑證或真實旅行資料。

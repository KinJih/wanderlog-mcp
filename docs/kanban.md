# Wanderlog MCP 開發計畫與交接

以 v0.5.0 為基準。優先補齊 Wanderlog 免費版功能，維持現有工具與參數相容。暫緩官方 Pro 路線最佳化、需訂閱的匯出與其他無法驗證的付費功能。Google Maps 匯出待確認免費版權限。無自建 AI 服務計畫。

## 📍 v0.6.0 基本操作

### 第一批（程式與單元測試完成，待實機驗證）

- [x] set_travel_mode 設定或清除當日景點交通方式
- [x] list_members 列出可供分帳的旅行成員
- [x] remove_checklist_item 刪除單一項目
- [x] reorder_checklist_items 調整清單順序，保留勾選狀態
- [x] update_car_rental 編輯取還車地點、日期、時間與確認碼

#### 交接給下一個 session

- 第一批已從先前討論恢復並整合。README、CHANGELOG、MCP 註冊和測試已同步。版本維持 0.5.0，尚未發布。
- [x] 已修正第一批審查的兩個誤選問題。清單比對統一空白，交通方式與景點排序遇到全名和序數指向不同景點時會先要求釐清。
- 已通過 format:check、lint（0 錯誤、49 警告）、typecheck、build、68 個檔案共 1,155 項單元測試。
- [ ] 補驗五項工具的實際讀寫。本次環境沒有綁定 Wanderlog 憑證及旅行變數，npm run test:integration 在載入 .env 時停止，未改動任何線上旅行。
- [ ] 先確認連線與專用測試旅行身分。新增的自動化案例在 tests/integration/mutations.test.ts 和 transit-mutations.test.ts，沿用套件既有流程建立及清除拋棄式旅行，並透過 REST 核對寫入。這兩個套件不會直接使用 WANDERLOG_TRIP_KEY 指向的旅行。具備本機環境變數時可執行 npx vitest run tests/integration/mutations.test.ts tests/integration/transit-mutations.test.ts。僅有 HTTP Secret 時須先確認 REST 與 WebSocket 驗證方式。
- 第二批尚未開工，從 set_section_style 開始。若新環境未帶入本次提交，先還原提交再繼續。

### 📍 第二批（新 session）

- [ ] set_section_style 地圖標記顏色與圖示
- [ ] add_payment 新增還款
- [ ] remove_payment 刪除還款
- [ ] set_simplify_debt 切換簡化債務

先確認免費帳號的實際欄位與操作格式。沿用 v0.5.0 成員識別和金額計算，驗證各幣別還款前後餘額及重複紀錄處理。

## ⏸️ v0.7.0 官方免費功能

- [ ] 擴充 edit_flight、move_block，支援完整航班編輯及跨日移動筆記
- [ ] 修改清單文字並保留勾選狀態、設定景點停留時間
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

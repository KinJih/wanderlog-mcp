# Wanderlog MCP 開發計畫與交接

以 v0.9.0 為基準。優先補齊 Wanderlog 免費版功能，維持現有工具與參數相容。暫緩官方 Pro 路線最佳化、需訂閱的匯出與其他無法驗證的付費功能。Google Maps 匯出列於官方 Pro 功能表，免費版是否有有限額度待驗。無自建 AI 服務計畫。

## ✅ v0.6.0 基本操作（PR #29、#30 已合併，已發布 v0.6.0）

### ✅ 第一批（真實 API 驗證完成）

- [x] set_travel_mode 設定或清除當日景點交通方式
- [x] list_members 列出可供分帳的旅行成員
- [x] remove_checklist_item 刪除單一項目
- [x] reorder_checklist_items 調整清單順序，保留勾選狀態
- [x] update_car_rental 編輯取還車地點、日期、時間與確認碼

#### 交接給下一個 session

- 第一批已從先前討論恢復並整合。README、CHANGELOG、MCP 註冊和測試已同步。發布版本為 0.6.0。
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

## ✅ v0.7.0 官方免費功能（三批開發完成，實測限制見下方）

### ✅ 第一批（從 main 的 4787e49 開始）

- [x] edit_flight 支援修改班號、航空公司、機場與地圖標記、起降日期時間、確認碼、旅客和備註。只變更行程紀錄。
- [x] move_block 支援用 target_day 跨日移動獨立筆記，保留原 ID、格式與附件。可指定來源天次與目的位置。
- [x] edit_checklist_item 修改單一清單項目文字並保留勾選狀態和 ID。重名項目需指定目前位置。
- [x] annotate_place 以指定或既有的開始時間搭配 duration_minutes 計算結束時間，跨午夜需明確指定 overnight。
- [x] format:check、lint（0 錯誤、49 警告）、typecheck、build、70 個檔案共 1,218 項單元測試通過。
- [x] 66 項整合測試通過。四項功能使用新建的私人測試旅行寫入並以 REST 讀回核對，已確認無測試旅行殘留。
- [x] 三份獨立審查已完成。補強機場類型與圖釘檢查、匯入航班比對、工具操作提示、天次和序數歧義、同名定位與住宿防誤寫。跨日筆記偵測到同步修改時回報衝突並嘗試保存本機備份。
- [x] 修復後重新執行格式、lint、型別、建置與 1,229 項單元測試，均通過。並行衝突以模擬測試重現。
- [x] 修復後 66 項整合測試重跑全數通過，已清理測試旅行。PR #31 已合併。

### ✅ 第二批（從 main 的 de98271 開始）

- [x] remove_booking 依類型移除單一住宿、交通、租車或航班紀錄。保留預算支出，不會向業者取消訂單。
- [x] copy_block 可將景點或獨立筆記複製到同趟旅行的日期或清單。copy_day 一次插入整天的景點、筆記及清單，使用新 ID，保留原有目的日內容。遇到預訂或不支援的區塊會拒絕整批操作。
- [x] copy_trip 使用 Wanderlog 原生複製介面，確認副本身分和所有者後可指定新名稱。私人測試旅行已驗證筆記、預訂和支出可複製，尚未驗證其他可見性或共享成員的複製行為。
- [x] 納入 ajivatthamaka/wanderlog-mcp 5a43e2e 的 API 參考，沿用本專案的預訂辨識與寫入驗證。首輪整合測試的整趟複製未取得副本識別碼，檢查後無殘留。單獨重測與第二批實測重跑成功，根因未確認。為避免重複建立副本，未加入自動重試。
- [x] format:check、lint（0 錯誤、49 警告）、typecheck、build 與新增測試檔的獨立型別檢查通過。71 個檔案共 1,266 項單元測試、12 個檔案共 69 項整合測試全數通過，確認無本次測試旅行殘留。
- [x] 第二批三份獨立審查已完成。修正並行刪除的編號位移、純數字預訂誤選、表情符號清單誤配、預訂區筆記誤複製、目的日改期驗證及保留費用的 ID 衝突。補強 REST 錯誤回應、複製結果和副本清理。1,274 項單元測試通過。
- [x] 69 項整合測試通過，已清理測試旅行。PR #32 已合併。

### ✅ 第三批（已確認的成員與媒體功能，從 main 的 fca3c27 開始）

- [x] list_collaborators 列出擁有者、編輯者，僅擁有者可查邀請紀錄。invite_collaborator 及 remove_collaborator 限擁有者確認收件人或完整帳號後操作。成員介面參考 ajivatthamaka/wanderlog-mcp 5a43e2e。
- [x] get_view_link 預設隱藏筆記及預訂，可分別指定是否顯示。只產生連結，不撤銷舊連結或變更個別成員角色。get_trip_url 缺少指定權限的連結時拒絕回傳編輯連結。
- [x] list_trip_media、update_trip_media 支援擁有者與編輯者列出、排序、移除既有行程照片與附件引用，並補回景點建議照片。清單變動會使舊參照失效，移除引用不刪除儲存中的檔案。
- [x] 私人臨時旅行實測擁有者及空邀請清單、四種不同唯讀連結、成員不變、照片排序、移除、過期參照拒絕與補回，均以 REST 核對。未寄送真實邀請或移除現有成員。寄信、編輯權移除、非擁有者限制與既有附件操作以模擬驗證。未登入的訪客以四種連結讀回筆記、交通預訂及確認碼，符合各自的可見性設定。
- [x] 第三批經三位 subagent 審查。已修正成員身分及邀請紀錄判定、分享金鑰檢查、媒體定位與寫入後核對，並加強臨時旅行建立及清理前的身分檢查。
- [x] 審查後新增 14 項回歸測試。format:check、lint（0 錯誤、49 警告）、typecheck、build、異動測試檔獨立型別檢查及 73 個檔案共 1,325 項單元測試通過。
- [x] 重跑 13 個檔案共 71 項真實 API 整合測試，全數通過。四種唯讀連結均在全部產生後以訪客身分讀回驗證。確認本輪臨時旅行無殘留，專用私人旅行仍有兩名編輯者，尚無測試附件。
- [x] 發布前檢查通過 npm pack --dry-run。MCP 工具共 72 個，較 v0.6.0 新增 11 個，原有工具均保留，README 已列出全部工具。

### 📍 待確認的 API 與實測

- [ ] 尚未確認個別成員直接切換唯讀／編輯角色的端點，以及新檔上傳介面。取得可驗證格式後再串接。
- [x] 擁有者手動移除第二位成員後，以 API 確認專用私人旅行僅剩擁有者，邀請紀錄為零。
- [x] 已向指定測試帳號送出一次重新邀請，Wanderlog API 回傳成功。多次讀回時邀請紀錄仍為零，僅有擁有者，未重寄。
- [x] 收件人回報未收到邀請。比對 Wanderlog 網頁版 3acd43b8 的 TripmatesInput 和邀請請求，已將 invitees 的每筆信箱字串改為 `{ type: "email", email }`，送出後核對邀請清單，未確認時不自動重寄。
- [x] 使用修正後格式經授權重寄一次。邀請紀錄由 0 增為 1 筆，僅含 id，編輯者由 1 增為 2 人。工具會提示筆數增加，仍無法從回應確認收件人，避免重寄。
- [x] 收件人已確認收到修正格式後的邀請信。再次查詢仍列出 2 名編輯者及 1 筆僅含 ID 的邀請，無法據此判定已接受。
- [x] 使用者確認接受邀請後，擁有者端 REST 與 MCP 均列出擁有者及另一名編輯者，仍有一筆僅含 ID 的邀請紀錄。工具不再依紀錄推斷是否接受。未使用第二帳號實際寫入，API 移除操作仍僅有模擬測試。
- [ ] 附件上傳需要 Wanderlog Pro，本次略過既有附件排序與移除的實測，保留模擬測試，不阻擋 v0.7.0 發布。

### ✅ 上游功能核對

- [x] [上游 #106](https://github.com/shaikhspeare/wanderlog-mcp/pull/106) 已於 v0.4.0 納入。resolveListRef 支援大小寫、標點、& 與 and、英文單複數及唯一的部分詞組比對。move_place 可用 place_refs 一次移動多個景點，任一景點找不到或有歧義就整批不寫入。回歸測試見 tests/unit/lists-and-moves.test.ts。

## ✅ v0.8.0 MCP 進階操作（已正式發布）

### 第一批（日程排序）

- [x] 參考[上游 #112](https://github.com/shaikhspeare/wanderlog-mcp/pull/112) 實作 wanderlog_sort_day，保留 reorder_places 手動調序。只在指定當天有有效開始時間的景點原有位置間按時間由早到晚排序。同時刻維持原順序，筆記、檢查清單、未填或時間無效的景點留在原位。不納入 wanderlog_delete_trip。
  - [x] 透過 submitOp 移動完整區塊並核對結果。測試混合區塊、同時刻、無效時間、已排序時不寫入，以及找不到天次時回報錯誤。
  - [x] format:check、lint（0 錯誤、49 警告）、typecheck、build 及 74 個檔案共 1,337 項單元測試通過。
  - [x] 三位 subagent 審查後，排序在送出前與讀回後均檢查區段 ID 是否有效且唯一。修正跨年行程的月日比對，多天符合時要求指定天次或完整日期。補測 ISO 時間、同時刻順序和並行編輯後重新讀取，確認只提交一次。格式、lint、型別、建置及 1,345 項單元測試通過。
  - [x] 在 MCP Development Test 實測 sort_day，以 REST 核對兩個景點排序後的完整區塊，清理後所有行程區段均與原始快照一致。

### ✅ 第二批（批次編輯景點）

- [x] 從 main 的 320e679 開始。wanderlog_batch_annotate_places 一次處理 1 至 50 個既有景點的備註、追加文字、時間與停留長度。preview 可唯讀預覽，寫入時重新解析並整批驗證，透過 submitOp 提交一次並逐筆核對。
- [x] format:check、lint（0 錯誤、49 警告）、typecheck、build 及 74 個檔案共 1,354 項單元測試通過。
- [x] 修復五項審查問題。追加保留嵌入圖片，按實際 Delta 核對清單，拒絕未知預覽參數，重新檢查起訖時間，依清單物件定位。格式、lint（0 錯誤、49 警告）、型別、建置及 1,359 項單元測試通過。
- [x] 在 ee5c527 透過雲端代理於 MCP Development Test 執行針對性實測。核對 REST 和 WebSocket 快照、唯讀預覽、拒絕兩種未知預覽旗標及重複或不存在的目標。批次寫入後以 REST 核對兩筆結束時間、Markdown 清單和追加備註。已移除臨時景點並核對完整行程區段。

### ✅ 第三批（批次新增景點與日期平移）

- [x] `wanderlog_batch_add_places` 按輸入順序追加景點，支援日期、時間及備註。任一項目有歧義時整批不寫入。
- [x] `wanderlog_shift_trip_dates` 同步平移行程與住宿、航班、交通及租車紀錄，保留實際預訂。
- [x] 兩項工具預設預覽，以 `preview: false` 一次提交。
- [x] 批次新增檢查 ID 唯一性及寫入後的目的地、順序與內容。平移核對所有日期及預訂，保留交通與航班跨時區的當地時間差（最多 26 小時）。
- [x] 補測提交期間的並行編輯、ID 碰撞及 HTTP Secret 代理初始化。
- [x] 同步 main（#35）後，format:check、lint（0 錯誤、49 警告）、typecheck、build 及 76 個檔案共 1,395 項單元測試通過。
- [x] 在 b67eac3 使用獨立私人暫存行程完成 tests/integration/batch-and-shift.test.ts。核對批次新增的順序、備註、跨夜時間、預覽與無效時間拒寫。以既有工具加入住宿、航班、火車、公車、渡輪與租車紀錄，從 2095-12-31 平移 59 天至 2096-02-28，涵蓋閏日與跨月，再平移 -59 天。REST 與重新訂閱的 WebSocket 讀回均符合預期，已刪除暫存行程並確認清單無殘留。
- [x] 手動組裝的模擬預訂曾導致原專用測試行程無法讀取。經授權重建私人 MCP Development Test，保留日期與原景點。新增、修改、移除、REST 讀回及 WebSocket 重新訂閱均通過。已刪除舊行程並確認只剩一份同名行程。固定測試行程的識別碼已變更，請勿使用舊值。
- 後續寫入測試使用獨立私人暫存行程和既有工具建立資料，完成後核對清理結果。固定行程用於唯讀驗證。

### 後續批次

✅ 第四批（基準 c554df7）進階衝突檢查及 48 個工具的寫入預覽。已用獨立私人暫存行程驗證日期標題預覽、核准、REST 與 WebSocket 重新訂閱及清理。

- [x] 擴充其他工具的寫入預覽
- [x] 衝突檢查納入交通時間、營業時間與休館日
✅ 第五批跨旅行複製、備份差異、指定復原，基準 307c4c3（第四批 PR #38 與 main 三版本 CI 已通過）。

- [x] 跨旅行複製、備份差異比較、指定操作復原
  - 私人暫存行程實測兩日映射、兩種備份比較、整批復原與重複復原防護。非日程區段的 date 可省略。操作紀錄只保留本程序已確認的區段和區塊變更，最多一小時。
✅ 第六批行程匯出，基準 639dfb3（第五批 PR #39 與 main 三版本 CI 已通過）。

- [x] 匯出 Markdown、CSV、iCalendar
  - 固定私人行程唯讀驗證三種格式、REST 與重新訂閱 WebSocket，依日期及分頁匯出。

### 第七批（整合與發布準備）

- [x] 第四至六批已合併，PR 與 main 的 Node.js 22、24、26 CI 均通過。見 #38、#39、#40。
- [x] 更新版本、鎖檔、README、CHANGELOG 與 [Release Notes](release-notes-v0.8.0.md)。
- [x] 重跑 MCP schema、跨工具回歸與 HTTP Secrets 相容性驗證。固定私人行程僅唯讀，所有暫存寫入行程於測後確認清理。

## ✅ v0.9.0 選配行程最佳化外掛（已正式發布）

### ✅ 第一批（唯讀提案，從 main 的 47ae3b3 開始）

- [x] 重用座標、交通時間與快取建立有向時間矩陣，限制查詢量，區分已知、估算及缺失。
- [x] 支援固定起終點、交通方式及排序前後的時刻與交通時間比較。
- [x] 納入固定預約、營業時間、停留時間、步行上限、用餐休息及多日負荷。
- [x] 真實 API 核對指定私人行程。唯讀提案以新建暫存行程測試，經 REST 與重新訂閱 WebSocket 比對並確認清理。

由演算法計算，AI 解讀需求並說明結果。不依賴 Pro 或額外 LLM API Key。

### ✅ 第二批（核准後套用，從 main 的 b3d656b 開始）

- [x] 第一批 PR #42 和合併後 main 的 Node.js 22、24、26 CI 均通過。
- [x] 以新建的私人暫存行程驗證版本行為。第一筆以版本 N 提交並由 REST 和重新訂閱確認後，第二個客戶端仍以版本 N 提交，兩筆都成功且完整落地。測後已確認清理。
- [x] 已核准在送出前重新讀取，核對版本及內容指紋。Wanderlog 可能接受在最後比對與送出之間成為舊版本的操作。
- [x] 驗證核准後套用、單次憑證、單批提交、安全備份、操作回復與讀回驗證。以私人暫存行程通過寫入、重播拒絕與復原，並驗證清理。

### ✅ 第三批（整合與發布準備，從 main 的 d966211 開始）

- [x] 第二批 PR #43 和合併後 main 的 Node.js 22、24、26 CI 均通過。
- [x] 更新套件與鎖檔至 0.9.0，驗證 npm 封裝清單與已建置 stdio 的 MCP 版本、schema 和 metadata。
- [x] 以 Cloud HTTP Secrets 重跑 REST、WebSocket、提案、核准套用、重播拒絕、備份、回復及清理。
- [x] 更新 README、CHANGELOG 與 [Release Notes](release-notes-v0.9.0.md)。

## 🚧 v1.0.0 穩定版

### ✅ 第一批盤點與驗證（基準 471cb89）

- [x] GitHub 已發布 [v0.9.0](https://github.com/KinJih/wanderlog-mcp/releases/tag/v0.9.0)。標籤和開工時的 main 均指向 471cb89，該提交的 [main CI](https://github.com/KinJih/wanderlog-mcp/actions/runs/52459258397) 在 Node.js 22、24、26 均通過。
- [x] 透過 MCP `tools/list` 核對 README。預設 81 項工具，開啟最佳化後 83 項，文件都有列出。名稱均使用 `wanderlog_` 與 snake_case，且都有 title。66 項宣告 `additionalProperties: false`，38 項在本批修正後仍無 annotations，全部未宣告 outputSchema。已補上 `list_trips` 與 `get_trip` 的唯讀提示並驗證 MCP 註冊。
- [x] 固定私人測試行程唯讀核對通過。使用 `node node_modules/vitest/vitest.mjs run tests/integration/optimization-apply.test.ts`，在當次建立且驗明身分的私人暫存行程上驗證提案、核准套用、REST 與 WebSocket 讀回、重播拒絕及復原，完成清理並核對無本次殘留。另新增最後一次 REST 核對期間 WebSocket 有更新的回歸測試，結果為送出前 `stale`，已有備份且未提交。已嘗試送出而無法確認時維持 `unverified`，應先讀回。最後比對到送出之間仍有並行寫入窗口。
- [x] 重跑 `node node_modules/vitest/vitest.mjs run tests/integration/optimization-version-guard.test.ts`。兩個客戶端以同一版本送出的 2 筆操作皆確認成功，並由 REST 與重新訂閱核對落地。暫存行程已確認清除。
- [x] [上游 #93](https://github.com/shaikhspeare/wanderlog-mcp/pull/93) 的暖快取、冷讀 5 秒等待上限、REST fallback、背景暖快取及讀取工具接線已納入（e2a9724、23fff3a）。本分支另已處理較短的 WebSocket timeout，並在 REST 與寫入交錯時優先採用完成訂閱的快照。README 的「尚未納入」說明已更新。

#### 免費版工作流程

官方首頁提供功能索引與 Pro 功能表。本表依工具註冊、現有測試與歷史實測盤點覆蓋率，方案權限未逐項以免費帳號重驗。[Wanderlog 官方功能](https://wanderlog.com/)

| 流程 | MCP 覆蓋與缺口 |
| --- | --- |
| 建立與規劃旅行 | 建立、列出、複製、改名、調整日期，搜尋景點、指南及住宿。支援日程、清單、筆記、檢查清單、停留時間、地圖標記與交通時間。 |
| 整理預訂 | 可新增、編輯、移除航班、住宿、地面交通與租車紀錄，也可取轉寄地址。訂單管理在業者端完成。郵件轉寄後的解析與 Gmail 自動匯入未實測，後者無 MCP 工具。 |
| 預算、分帳與還款 | 支援預算、費用、幣別、成員分帳、還款。真正雙人及跨幣別情境有歷史實測，本批未重驗。 |
| 協作、分享與旅誌 | 可列出成員、邀請／移除編輯者、產生唯讀連結，支援旅誌 CRUD、讀公開指南。個別角色切換、撤銷舊連結、發佈公開指南及以第二帳號寫入仍有缺口。 |
| 匯出與 Pro | MCP 可產生 Markdown、CSV、iCalendar。官方 Pro 表列離線存取、原生路線最佳化、無限附件及 Google Maps 匯出，免費帳號是否可執行有限次 Google Maps 匯出待驗。MCP 可管理既有媒體引用，無新檔上傳工具。MCP 選配最佳化由本機演算法處理。 |

#### 大型行程基線

使用合成 134 景點／14 天的 fixture。假時鐘下 REST 80 ms、WebSocket 握手後訂閱確認 120 ms。冷讀 200 ms，暖讀 0 ms 模擬等待，斷線後下一次讀取 200 ms 且取得新快照。延遲訂閱時 5,000 ms 啟動第二次 REST，5,080 ms 回傳，晚到的 WebSocket 快照仍能暖快取。輸出文字的 UTF-8 大小為精簡 6,055 bytes、詳細 19,422 bytes。這些是固定輸入下的控制流程與文字大小基線。真實大型行程的網路延遲分布待量測。

```sh
node node_modules/vitest/vitest.mjs run tests/unit/sharedb-connection.test.ts -t 'measures large' --reporter=verbose --silent=false
```

### ✅ 第二批 MCP 相容性與寫入結果（基準 166bfcc）

- [x] 以 v0.9.0 標籤（471cb89）的 MCP `tools/list` 擷取輸入契約，每項工具一行存於 `tests/fixtures/mcp-tools-v0.9.0.jsonl`。保留完整輸入 schema 與 81 項預設、2 項選配的能見度，省略描述文字。測試覆蓋三種日期參照、refresh、缺少授權、SDK 驗證、找不到行程與日期歧義。
- [x] 透過 MCP `callTool` 核對最佳化的 `stale`、`preflight_failed`、`rejected`、`unverified` 與 `applied`。已在 README 加上狀態與下一步。新建私人暫存行程的真實 API 測試確認 `applied`、REST／重新訂閱一致、重播回傳 `stale`、復原及零殘留。

### ✅ 第三批大型行程真實基線（基準 fdf64bd）

- [x] 以固定私人行程唯讀核對帳號與行程身分。新建私人暫存行程後，用既有建構函式及一次 `submitOp` 加入 14 天、134 個景點區塊與 14 則中日文筆記。景點區塊重複使用同一個已知景點。REST 和重新訂閱的完整行程一致，測後確認零殘留。
- [x] 在單一 Cloud 環境透過 MCP `callTool` 依序測量。冷讀先清除該行程快取，斷線用 WebSocket 非正常關閉（1006）模擬，從關閉後第一次呼叫計時。百分位用 nearest-rank，數值以毫秒四捨五入。請求數為每組樣本在呼叫返回前發起的 REST 行程讀取及 ShareDB 訂閱次數。詳細輸出另取一筆暖讀，文字為 UTF-8 大小。取樣期限為測試開始後 140 秒，取樣中的 REST 及 WebSocket 階段各有 15 秒上限，停止取樣後仍執行清理。

| 情境 | 樣本 | p50 | p95 | REST 行程讀取 | ShareDB 訂閱 | REST fallback |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 冷讀 | 20 | 1,415 ms | 2,277 ms | 20 | 20 | 0 |
| 暖讀 | 20 | 6 ms | 57 ms | 0 | 0 | 0 |
| 斷線後讀取 | 20 | 1,439 ms | 2,157 ms | 20 | 20 | 0 |

- [x] 精簡回應 11,236 bytes，詳細回應 22,610 bytes。本批真實與第一批模擬使用不同地點與筆記內容，兩組大小各自作為基線。
- [x] 維持上游 #93 的現行讀取行為。本次 40 筆冷讀及斷線後讀取皆在訂閱完成後回傳，每筆恰好一筆 REST 與一次訂閱。慢連線及並行呼叫的 fallback 壓力仍需以受控情境量測。

```sh
WANDERLOG_RUN_LARGE_TRIP_BENCHMARK=1 node node_modules/vitest/vitest.mjs run tests/integration/large-trip-reads.test.ts --reporter=verbose --silent=false
```

### ✅ 第四批慢訂閱與並行讀取（基準 4d6dbcd）

- [x] 以 134 景點／14 天的合成 fixture 同時發出 5 次 `get_trip`。WebSocket 訂閱確認延後超過 5 秒，模擬 REST 耗時 80 ms。修補前後各只發起 1 次訂閱，額外 REST fallback 由 5 次降至 1 次，連同前置讀取的 REST 總數由 6 次降至 2 次。兩次模擬的尾端回傳時間均為 5,080 ms（5 筆的 p95 取最大值）。
- [x] 同一行程只共用進行中的 REST fallback。正常結束、失敗、刷新、清空或斷線後可重新發出請求。訂閱在確認前失敗時，下一個訂閱也會解除前次共用。既有測試與新回歸驗證 404／認證錯誤傳遞、寫入仍等待即時快照，以及 REST 回傳期間有已確認寫入時優先採用即時快照。
- [x] 維持 5 秒等待門檻。模擬證據支持降低請求量。真實慢連線的尾延遲、REST 前置成本及整體等待上限仍待量測。

```sh
node node_modules/vitest/vitest.mjs run tests/unit/sharedb-connection.test.ts -t 'measures large' --reporter=verbose --silent=false
```

### 第五批寫入結果（基準 c0b33e4）

- [x] 用實際 ShareDB 傳輸流程與模擬 WebSocket 核對 `add_note` 送出前斷線、上游拒絕、送出後斷線與確認逾時。後兩者沿用原錯誤文字，附加先讀回再重試的提示。四種失敗都不重送。
- [x] 最佳化套用以 MCP 契約測試核對既有 `rejected`、`isError` 與文字。可判定的拒絕另附 `write_outcome`，區分 `not_sent` 與 `rejected`。送出後的讀回失敗維持 `unverified`。

#### 📍 後續工作

- [ ] P1 客戶端相容性。工具動詞混用（`edit_flight`／`update_hotel`），定位有 `day`、`source_day`、`target_day` 及各式參照，schema 對未知欄位的宣告也不一致。以第二批建立的 v0.9.0 契約驗收。改名、刪除舊參數、變更必填欄位或加嚴驗證前，先證明舊呼叫可透過別名或轉接繼續執行，並公布遷移方式。
- [ ] P1 錯誤與回應契約。第五批已涵蓋 ShareDB 確認逾時、送出後斷線及最佳化未送出與拒絕的區分。後續核對 REST 寫入、ShareDB 無序號錯誤，以及已確認提交後本機套用失敗的回應。以 MCP 呼叫確認結果未確認時不建議直接重試，並保留既有 `isError`、文字與狀態判定。
- [ ] P1 冷讀及斷線成本。#93 已完成主要策略，待量化的價值是減少冷讀 REST 與 WebSocket 串行等待、避免超時時每個讀取再取完整 REST，以及限定整體尾延遲。第三批已取得真實暫存行程基線，第四批已合併並行的 REST fallback。後續先量化前置 REST 與訂閱各階段耗時及慢連線尾延遲，再評估串行等待與整體逾時的改善。驗收仍須保留認證與 404、寫入的 live-only 快照，以及競合時優先取新快照的行為。
- [ ] P2 大行程輸出。全行程詳細回應在 134 景點樣本已達 19,422 bytes，目前 `get_trip` 可選單日而無分頁。以更大型、含長筆記及中日文的 fixture 設 UTF-8 預算。若提供範圍或分頁，驗收須覆蓋跨頁完整性，既有完整輸出維持可用。
- [ ] P2 metadata 與方案實證。逐項核對唯讀、破壞性、冪等和外部服務提示，涵蓋預覽與實際提交。免費帳號先以私人暫存行程重驗轉寄、分享權限、媒體限制和 Google Maps 匯出資格。驗收記錄帳號方案、操作與讀回證據，未知項目保留待驗。Pro 功能待有適當帳號及授權時驗證。
- [ ] 發布前完整整合、安全與隱私驗證。驗收含授權失效、私人行程與連結權限、憑證及私人識別資料不外洩，以及當批納入功能的 REST／重新訂閱比對；所有寫入以當次私人暫存行程執行，核對清理與零殘留後記錄結果。

## 每批交付

開工前核對 main、PR、上游與其他 Fork，與本機 CLI 避免重複開發。確認資料格式，保留未知欄位，既有旅行寫入走 submitOp。補單元測試，執行 format:check、lint、typecheck、build、test。用獨立私人暫存行程驗證寫入、重新讀取和清理，未實測項目明確標示。同步 README、CHANGELOG、本看板，每批獨立提交。勿提交憑證或真實旅行資料。

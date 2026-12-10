# Tài Liệu Thuyết Trình Bảo Vệ Capstone: Quy Trình, Công Nghệ & Cơ Chế Hoạt Động của Unit Test, Integration Test và System Test trong CovAI

> **Mục đích:** Tài liệu tổng hợp đầy đủ, đối chiếu trực tiếp từ mã nguồn dự án **CovAI**, phục vụ thuyết trình và trả lời phản biện hội đồng Capstone về 3 tầng kiểm thử tự động: **Unit Test**, **Integration Test**, và **System Test (E2E)**.

---

## Mục Lục
1. [Kiến Trúc Nền Tảng Chung (Shared Backbone)](#1-kiến-trúc-nền-tảng-chung-shared-backbone)
2. [Unit Test — Kiểm Thử Đơn Vị (Coverage-Guided White-Box Testing)](#2-unit-test--kiểm-thử-đơn-vị-coverage-guided-white-box-testing)
3. [Integration Test — Kiểm Thử Tích Hợp (API & Module Boundary Testing)](#3-integration-test--kiểm-thử-tích-hợp-api--module-boundary-testing)
4. [System Test — Kiểm Thử Hệ Thống E2E (Full-Stack Real Browser Testing)](#4-system-test--kiểm-thử-hệ-thống-e2e-full-stack-real-browser-testing)
5. [Bảng So Sánh Tổng Hợp 3 Tầng Kiểm Thử](#5-bảng-so-sánh-tổng-hợp-3-tầng-kiểm-thử)
6. [Bộ Câu Hỏi Phản Biện Hội Đồng (Q&A) & Gợi Ý Trả Lời](#6-bộ-câu-hỏi-phản-biện-hội-đồng-qa--gợi-ý-trả-lời)

---

## 1. Kiến Trúc Nền Tảng Chung (Shared Backbone)

Cả 3 phân hệ kiểm thử của CovAI đều chia sẻ một hạ tầng thực thi bất đồng bộ, tách biệt rõ ràng giữa **Client – API – Queue/Worker – Sandbox/Runner – Database – Realtime** nhằm đảm bảo hệ thống chịu tải tốt và không bao giờ chặn Event Loop của Express khi chạy test nặng hoặc gọi AI.

```mermaid
flowchart TB
    UI["Frontend (React 19, Vite 8, Tailwind v4, React Query, Monaco)"]
    API["Backend API (Node.js ESM, Express 5: Route -> Controller -> Service)"]
    REDIS["Redis + BullMQ Queue (covai-jobs-main) & Distributed Lease"]
    WORKER["BullMQ Worker + Isolated Temp Workspace (.covai-temp / os.tmpdir)"]
    RUNNER["Test Runners (Jest / Vitest / Supertest / Playwright + Chromium)"]
    AI["AI Engine (Google Gemini SDK + jsonrepair + Zod + Quota/Budget)"]
    DB["PostgreSQL (Prisma ORM 7) & Firebase Storage (Coverage/LCOV)"]
    RT["Realtime Channel (Socket.IO + SSE EventSource)"]

    UI -->|"REST API (HTTP)"| API
    API -->|"202 Accepted (jobId)"| UI
    API -->|"Enqueue Job"| REDIS
    REDIS -->|"Dispatch"| WORKER
    WORKER -->|"AST / Instrument / Execute"| RUNNER
    WORKER -->|"Context Engineering & Repair"| AI
    WORKER -->|"Persist Results & Artifacts"| DB
    WORKER -->|"Stream Progress / Logs / Video Frames"| RT
    RT -->|"Live Update"| UI
```

### Công nghệ nền tảng dùng chung
| Lớp hệ thống | Công nghệ & Thư viện | Vai trò thực tế trong CovAI |
| :--- | :--- | :--- |
| **Frontend UI** | React 19, Vite 8, Tailwind CSS v4, `@tanstack/react-query`, `@monaco-editor/react`, `lucide-react` | Giao diện workspace kỹ thuật, quản lý cache/polling, chỉnh sửa code trực tiếp trên trình duyệt. |
| **Backend Core** | Node.js (ESM), Express 5 | Kiến trúc 3 tầng (`routes/` → `controllers/` → `services/`), xác thực JWT + Refresh Token + RBAC. |
| **Hàng đợi tác vụ** | `bullmq` (`Queue`, `Worker`, `FlowProducer`), `ioredis` | Đẩy mọi tác vụ nặng (chạy test, cài dependencies, gọi AI, chạy E2E) vào queue `covai-jobs-main`; hỗ trợ phân cấp job phụ thuộc và khóa phân tán (Redis Lease). |
| **Cơ sở dữ liệu & Lưu trữ** | PostgreSQL, `@prisma/client` (Prisma 7 + `@prisma/adapter-pg`), `firebase-admin` (Firebase Storage) | Lưu cấu trúc job, test run, kịch bản, coverage, CFG, cyclomatic, bằng chứng E2E; lưu trữ tệp JSON/LCOV coverage. |
| **Giao tiếp thời gian thực** | `socket.io` / `socket.io-client`, Server-Sent Events (`EventSource`) | Đẩy tiến độ job theo từng bước, trạng thái dashboard, log thực thi và khung hình video JPEG trực tiếp từ trình duyệt E2E. |
| **AI & Kiểm soát đầu ra** | `@google/generative-ai`, `jsonrepair`, `zod`, `shared/aiModels.js` | Gọi Google Gemini qua cơ chế xoay vòng API key (`geminiPool.service.js`), giới hạn quota/budget, tự sửa lỗi JSON và kiểm định schema nghiêm ngặt. |

---

## 2. Unit Test — Kiểm Thử Đơn Vị (Coverage-Guided White-Box Testing)

**Bản chất:** Hệ thống kiểm thử hộp trắng tự động dựa trên độ phủ mã nguồn (**Coverage-Guided White-Box Testing**), hỗ trợ cả **Jest** và **Vitest**. Thay vì sinh test mù, CovAI kết hợp phân tích cây cú pháp tĩnh (**Babel AST**), đồ thị luồng điều khiển (**CFG**), độ phức tạp **Cyclomatic** và dữ liệu coverage thực tế từ **Istanbul/V8** để ép AI viết đúng test phủ các nhánh còn thiếu, sau đó tự áp dụng an toàn và xác minh lại.

### 2.1. Workflow Hoạt Động (Vòng Lặp Khép Kín 4 Giai Đoạn)

```mermaid
flowchart LR
    S1["1. Baseline Run & Coverage<br/>(Jest / Vitest + Istanbul/V8)"]
    S2["2. Static Analysis<br/>(Babel AST, CFG, Cyclomatic)"]
    S3["3. AI Suggest Testcase<br/>(Context Engineering + Gemini)"]
    S4["4. Safe Apply & Verify<br/>(Durable Journal + Self-Heal + Re-run)"]

    S1 --> S2 --> S3 --> S4
    S4 -->|"Cập nhật Coverage & Delta"| S1
```

#### Giai đoạn 1: Chạy Baseline & Thu Thập Độ Phủ (Baseline Run)
1. **Thao tác UI**: Người dùng chọn chạy hoặc quét Unit Test tại `client/src/components/dashboard/unit/UnitTestWorkspace.jsx` (qua `coverage.service.js`).
2. **Tiếp nhận API**: Gửi `POST /api/coverage/:snapshotId/run` (hoặc `/unit/scan`) → Backend tạo bản ghi `Job` (`RUN_TESTS` / `RUN_VITEST_TESTS` / `VITEST_COVERAGE`) và `ProjectOperation`, đẩy vào BullMQ và trả ngay **`202 Accepted`** kèm `jobId`.
3. **Thực thi cô lập**: Worker tạo thư mục vận hành riêng tại `server/.covai-temp/collaboration-operations/<opId>/` (`projectOperationWorkspace.service.js`), tự nhận diện framework (`testingFrameworkDetector.js`), xử lý dependencies, làm sạch file test (`testSanitizer.service.js`), rồi chạy **Jest** hoặc **Vitest** qua `dockerRunner.service.js`.
4. **Thu thập & Lưu trữ**: Sinh ra `coverage-summary.json`, `coverage-final.json`, `lcov.info` và kết quả test JSON → đồng bộ về snapshot gốc, tải lên Firebase Storage, parse lưu vào PostgreSQL (`CoverageSummary`, `CoverageFile`, `CoverageFunction`, `TestRun`, `TestScenario`) và bắn sự kiện Socket.IO (`job:progress`, `dashboard:metrics-updated`) về UI.

#### Giai đoạn 2: Phân Tích Tĩnh (AST, CFG & Cyclomatic Complexity)
- **Control Flow Graph (CFG)** (`cfgBuilder.service.js`): Duyệt Babel AST của từng hàm để tạo các nút (`start`, `condition`, `statement`, `return`, `throw`) và cạnh có hướng (`{ from, to, label }`), xử lý đầy đủ `if/else`, `switch`, `try/catch/finally`, các vòng lặp kèm stack `break`/`continue`, toán tử 3 ngôi `?:` và biểu thức logic ngắn mạch (`&&`, `||`, `??`). Lưu `graphJson` vào bảng `Cfg` và vẽ trên UI bằng **Dagre + SVG** (`CFGCalculator.jsx`).
- **Độ phức tạp Cyclomatic (McCabe)** (`cyclomaticCalculator.service.js`): Tính theo công thức $CC = 1 + \text{decisionPoints}$ cho từng hàm (không tính hàm lồng nhau) để xếp hạng rủi ro: `≤4 Low`, `≤10 Moderate`, `≤20 High`, `>20 Critical`. Lưu vào bảng `Cyclomatic`.

#### Giai đoạn 3: AI Đề Xuất Testcase (`UNIT_TEST_SUGGEST`)
1. **API & Queue**: Người dùng bấm gợi ý cho 1 file (`POST /api/coverage/:snapshotId/suggest-testcase`) hoặc toàn bộ dự án (`/suggest-testcase-all`) → tạo job `UNIT_TEST_SUGGEST`.
2. **Phân tích khoảng trống (Gap Mapping)**: Lọc các file chứa logic nghiệp vụ (`businessLogicFileDetector.js`), giao cắt `coverage-final.json` với Babel AST để xác định chính xác từng dòng, hàm và nhánh `true/false` chưa được phủ (`businessLogicAstAnalyzer.service.js`).
3. **Context Engineering** (`unitTestContextEngineering.service.js`):
   - Đọc file test hiện có bằng AST để tránh trùng lặp.
   - Xây dựng **Ma trận quyết định 4 nhóm kịch bản (4-Category Decision Table)**:
     - **A — Happy Path**: Luồng chuẩn hợp lệ.
     - **B — Boundary Values**: Giá trị biên (`0`, âm, rỗng, `null`, `undefined`, giới hạn mảng).
     - **C — Branch Toggling**: Đảo điều kiện để đi hết các nhánh `true/false` còn thiếu.
     - **D — Error & Exception Handling**: Kích hoạt `throw`, `catch`, `Promise.reject`.
   - Áp dụng **Call Graph Backtracking**: Với các hàm helper nội bộ không được `export`, lần ngược đồ thị lời gọi trong file để tìm hàm `export` gọi đến nó, giúp AI viết test gọi gián tiếp thay vì bịa `import` sai.
   - Tạo **Hermetic RAM Mock Contracts** (`universalMockEngine.service.js`) cho các thư viện ngoài (Prisma, Mongoose, Sequelize, Axios, Redis, BullMQ, JWT, bcrypt, `process.env`).
4. **Gọi AI & Kiểm duyệt chất lượng**: Gọi Gemini (`unitTestGenerator.service.js`) với prompt 6 phần, sửa JSON bằng `jsonrepair`, kiểm tra cú pháp AST và lọc qua Quality Gate (`unitTestQualityGate.service.js` — chặn `.skip`, chặn test rỗng/placeholder). Nếu AI gặp sự cố hoặc không khả dụng, hệ thống tự chuyển sang bộ sinh test dựa trên AST (`generateFallbackUnitTests`).
5. **Xem trước (Diff Review)**: Kết quả lưu ở `Job.resultJson` và hiển thị dạng so sánh code trên `DiffReviewModal.jsx`.

#### Giai đoạn 4: Áp Dụng An Toàn, Tự Sửa Lỗi & Xác Minh (`UNIT_TEST_APPLY`)
1. **Khóa tài nguyên & Durable Journal**: Khi người dùng bấm Apply (`POST /api/coverage/:snapshotId/apply-suggestion`), hệ thống chiếm khóa bộ nhớ đa tài nguyên (`activeApplyLocks`: snapshot + workspace + file test), sau đó mở giao dịch **Durable Journal** tại `<rootDir>/.covai_journal/` (`durableJournal.service.js`) — sao lưu file gốc kèm `fsync` để tự động rollback nếu tiến trình crash giữa chừng.
2. **Gộp code & Tự sửa cú pháp (Syntax Healing)**: Gộp các block test mới với test cũ (hoist và khử trùng lặp `import`, bỏ `.skip`, giữ nguyên contract test cũ), tự sửa lỗi dấu ngoặc, lỗi TDZ và hoisting mock giữa ESM/CJS (`esmTestRepair.service.js`, `vitestMockHoisting.service.js`).
3. **Chạy xác minh & Tự sửa lỗi logic (Self-Healing)**: Chạy Jest/Vitest mục tiêu (`unitTestBatchRunner.service.js`). Nếu test mới sinh bị fail, hệ thống chạy các vòng tự sửa: input (`generatedTestInputRepair.service.js`), expectation (`generatedTestExpectationRepair.service.js`), kiểu dữ liệu (`generatedTestTypeRepair.service.js`) và mock (`controlledMockRepair.service.js`).
4. **Bảo chứng bất biến & Quản lý phiên bản**:
   - Kiểm tra **SHA-256** toàn bộ mã nguồn gốc (`coverageVerification.service.js`) để chứng minh file source không hề bị sửa đổi.
   - Commit journal, lưu phiên bản file test vào `.covai_test_versions/manifest.json` (tối đa 20 phiên bản/file, cho phép chuyển đổi/rollback qua API `unit-test-versions/switch`).
   - Ngoài ra, Unit Test còn có **Execution Simulation** (`unitTestSimulationEngine.service.js` + `UnitTestSimulationStudioModal.jsx`) mô phỏng trực quan luồng thực thi từng dòng code.

### 2.2. Công Nghệ & Thư Viện Sử Dụng
| Khả năng | Thư viện / Công nghệ cụ thể |
| :--- | :--- |
| **AST Parsing & Codegen** | `@babel/parser`, `@babel/traverse`, `@`babel/generator`, `@babel/core` |
| **Test Runners** | **Jest** (`^29.7.0`), **Vitest** (`^5.1.1`) |
| **Đo Coverage** | `istanbul-lib-coverage`, `istanbul-lib-instrument`, `istanbul-lib-source-maps`, `@vitest/coverage-v8` |
| **Cô lập thực thi** | Docker CLI (`dockerRunner.service.js` trên Linux) / Isolated `child_process.spawn` + `tree-kill` (trên Windows), workspace tạm `.covai-temp/` |
| **AI & Validation** | `@google/generative-ai`, `jsonrepair`, `zod` |
| **Trực quan hóa UI** | **Dagre** (`^0.8.5`) vẽ đồ thị CFG trên SVG, `diff` cho Diff Review, **Monaco Editor**, `xlsx` (xuất báo cáo) |

### 2.3. Bản Đồ Mã Nguồn & Database Chính
- **Client**: `client/src/components/dashboard/unit/UnitTestWorkspace.jsx`, `CFGCalculator.jsx`, `DiffReviewModal.jsx`, `UnitTestSimulationStudioModal.jsx`.
- **Server Services**: `runTestsJob.service.js`, `runVitestJob.service.js`, `cfgBuilder.service.js`, `cyclomaticCalculator.service.js`, `unitTestSuggestion.service.js`, `unitTestContextEngineering.service.js`, `universalMockEngine.service.js`, `applyTestSuggestion.service.js`, `durableJournal.service.js`, `unitTestVersion.service.js`.
- **Prisma Models**: `Job`, `ProjectOperation`, `CoverageSummary`, `CoverageFile`, `CoverageFunction`, `Cfg`, `Cyclomatic`, `TestRun`, `TestScenario`, `AiSuggestion`, `AiTest`, `AiTestResult`.

---

## 3. Integration Test — Kiểm Thử Tích Hợp (API & Module Boundary Testing)

**Bản chất:** Hệ thống kiểm thử tích hợp tầng API và ranh giới giữa các module (`Route → Middleware → Controller → Service → Database`), tự động phát hiện toàn bộ endpoint Express bằng phân tích tĩnh AST, sinh kịch bản phủ 5 nhóm trạng thái HTTP, thực thi bằng **Supertest** trên **Database thật tạm thời (Ephemeral DB)** hoặc **Mock DB nhận biết Schema**, và chẩn đoán lỗi chính xác theo 5 tầng kiến trúc.

### 3.1. Workflow Hoạt Động (3 Pha)

```mermaid
flowchart LR
    P1["Pha 1: Phát hiện Framework<br/>& Quét API bằng Babel AST"]
    P2["Pha 2: Deep Context Harvesting<br/>& AI Sinh 5 Nhóm Kịch Bản"]
    P3["Pha 3: Chạy Supertest<br/>(Ephemeral DB / Schema Mock)"]
    P4["Reverse Coverage, Chẩn Đoán 5 Tầng,<br/>Simulation DAG & Báo Cáo PDF"]

    P1 --> P2 --> P3 --> P4
```

#### Pha 1: Khởi Tạo Workspace, Phát Hiện Framework & Quét API Tự Động
1. **4-Permutation Detection Engine** (`integrationDetection.service.js`): Khi mở `IntegrationWorkspace.jsx`, hệ thống quét `package.json`, file cấu hình Jest/Vitest/Playwright và file test để nhận diện **Supertest** hoặc **Playwright API**, phân loại dự án vào 1 trong 4 trạng thái: *Ready* (có file + đủ deps), *Zero-test* (chưa có cả 2), *Cold-start* (có deps, chưa có test), hoặc *Missing-deps* (có file, thiếu deps — cho phép bấm cài tự động).
2. **AST Route & Boundary Discovery** (`apiEndpointParser.service.js`): Dùng `@babel/parser` + `@babel/traverse` đọc file khởi chạy Express (`app.js`, `server.js`, `index.js`), truy vết đệ quy các lời gọi `app.use()` / `router.use()`, giải mã đường dẫn import sang file route/controller để trích xuất trọn vẹn:
   - HTTP Method & đường dẫn đã chuẩn hóa.
   - Chuỗi middleware đứng trước controller.
   - File controller và dải dòng code `[lineStart, lineEnd]` xử lý endpoint đó.

#### Pha 2: Thu Thập Ngữ Cảnh Sâu & AI Sinh Kịch Bản (`AI_TESTS`)
1. **API & Queue**: Người dùng chọn các endpoint cần kiểm thử và bấm **Generate Tests** → `POST /api/coverage/:snapshotId/integration/generate-tests` trả `202 Accepted` → đẩy vào BullMQ (`JobType: AI_TESTS`, `mode: INTEGRATION_GENERATION`).
2. **Deep Context Harvesting** (`integrationAiTestGenerator.service.js`): Phân tích sâu mã nguồn controller, các nhánh rẽ (`IfStatement`, `ConditionalExpression`), các file service/validator được import (truy sâu tối đa 2 cấp) và ràng buộc trong Prisma Schema.
3. **Chuẩn hóa 5 nhóm kịch bản**: Ánh xạ theo nguồn chân lý duy nhất `shared/integrationCaseCoverage.js`:
   - `HAPPY` (2xx)
   - `VALIDATION` (400 / 422)
   - `AUTH` (401 / 403)
   - `NOT_FOUND` (404 / 409)
   - `EDGE` (500 / ngoại lệ hệ thống)
4. **Gọi Gemini & AST Safety Validator**: Gọi Gemini sinh mã kiểm thử, sửa JSON bằng `jsonrepair`, sau đó kiểm duyệt bằng **AST Safety Validator** (chặn đứng các lệnh nguy hiểm như `eval`, `child_process`, `process.exit`, `fs.rmSync`), khử trùng lặp helper (`testHelperRegistry.service.js`) và lưu vào bảng `AiTest`.
5. **Quản lý kịch bản trực tiếp trên AST** (`scenarioManager.service.js`): Cho phép thêm/sửa/xóa/bật/tắt/tái tạo từng kịch bản bằng cách chỉnh sửa trực tiếp cây AST kèm cơ chế khóa lạc quan (**Optimistic Locking** qua SHA-256 `scenarioArtifactVersion` chống xung đột ghi đè `409/428`).

#### Pha 3: Thực Thi Tích Hợp, Chẩn Đoán 5 Tầng & Báo Cáo (`SUPERTEST_COVERAGE`)
1. **Điều phối BullMQ `FlowProducer`**: Khi bấm **Run Tests** (`POST /api/coverage/:snapshotId/integration/run`), nếu dự án chưa có `node_modules`/`supertest`, hệ thống dùng `FlowProducer` tạo pipeline tự động chạy job con `INSTALL_DEPS` trước, xong mới kích hoạt job cha `SUPERTEST_COVERAGE`.
2. **Thích ứng mã nguồn & Framework** (`supertestCoverageJob.service.js`):
   - Đọc `AiTest`, dùng Babel AST bật/tắt `it` ↔ `it.skip` theo đúng danh sách endpoint/kịch bản người dùng đã duyệt hoặc chọn chạy.
   - Chuyển đổi ESM → CJS (`@babel/plugin-transform-modules-commonjs`) nếu dự án đích dùng CommonJS.
   - **Tự động vá Entry Express (`prepareExpressEntriesForSupertest`)**: Tạm thời dùng AST bọc lệnh `app.listen(...)` bằng điều kiện `!process.env.JEST_WORKER_ID` và export `app` (trả lại nguyên trạng trong khối `finally`) để Supertest gọi trực tiếp in-process mà không bị chiếm cổng TCP.
   - **Playwright API Shim (`adaptPlaywrightApiCodeForJest`)**: Nếu test viết theo cú pháp `@playwright/test` (`{ request }`), hệ thống tự sinh lớp shim chạy bằng Supertest ngay trong tiến trình Jest để không cần mở trình duyệt và vẫn thu được 100% Istanbul coverage.
3. **Chiến lược Database 2 chế độ** (`supertestRunner.service.js`):
   - **Chế độ 1 — Live Ephemeral DB** (`integrationRuntimeDatabase.service.js`): Dựng container DB tạm thời (PostgreSQL / MySQL / MongoDB / Redis) hoặc SQLite (`node:sqlite`), tự chạy `prisma generate`, `prisma db push` / `migrate deploy` hoặc `init.sql`.
   - **Chế độ 2 — Fallback Schema-Aware In-Memory Mock DB** (`databaseMockTemplate.service.js`): Khi không có DB thật, hệ thống đọc schema Prisma/Mongoose/SQL rồi tự sinh script mock trên RAM (cho `@prisma/client`, `mongoose`, `pg`, `mysql2`, `redis`/`ioredis`, Stripe, Gemini) inject qua `--setupFilesAfterEnv` + ESM preload, đồng thời ghi nhận bằng chứng HTTP thực tế vào `runtime-evidence.json`.
4. **Chạy Jest + Supertest & Stream Realtime**:
   - Chạy Jest (`--runInBand --testEnvironment=node --coverage --json --forceExit`).
   - Stream log từng bước về UI qua **SSE (`/api/job/:jobId/stream`)** (`IntegrationLiveProgress.jsx`) và cập nhật trạng thái toàn cục qua **Socket.IO**.
5. **Truy vết ngược, Chẩn đoán lỗi, Simulation & Báo cáo**:
   - **Reverse Coverage** (`apiCoverageTracer.service.js`): Ánh xạ hit-count trong `coverage-final.json` ngược về dải dòng `[lineStart, lineEnd]` của từng controller để đánh nhãn từng route là `COVERED`, `PARTIAL`, `FAILED` hay `UNCOVERED`.
   - **Chẩn đoán lỗi 5 tầng**: Phân loại chính xác điểm gãy của mỗi kịch bản fail: `ROUTER_NOT_FOUND` | `MIDDLEWARE_REJECTED` | `CONTROLLER_CRASH` | `DATABASE_FAILURE` | `ASSERTION_FAILED`, chỉ rõ dòng code cuối cùng chạy tới.
   - **Request Lifecycle Simulation** (`integrationSimulationEngine.service.js` + `IntegrationFlowCanvas.jsx`): Kết hợp AST của route handler với kết quả runtime để vẽ đồ thị DAG luồng xử lý request: `CLIENT → ROUTER → MIDDLEWARE → INPUT → DECISION → CONTROLLER → SERVICE → DATABASE → RESPONSE → ASSERTION` bằng **Dagre + Framer Motion**.
   - **Báo cáo & Xuất PDF**: Tự động lưu đỉnh cao coverage (`capturePeakIntegrationReportIfHigher`), cung cấp khuyến nghị kỹ thuật (`integrationGuidance.service.js`) và xuất báo cáo PDF/JSON qua **PDFKit** (`integrationPdf.service.js`).

### 3.2. Công Nghệ & Thư Viện Sử Dụng
| Khả năng | Thư viện / Công nghệ cụ thể |
| :--- | :--- |
| **AST Route & Scenario Editing** | `@babel/parser`, `@babel/traverse`, `@babel/generator`, `@babel/core`, `@babel/plugin-transform-modules-commonjs` |
| **HTTP Integration Runner** | **Jest** (`29.7`), **Supertest** (`7.2`), **Playwright API Shim** |
| **Database Isolation & Mock** | Docker ephemeral DB (Postgres/MySQL/Mongo/Redis), `node:sqlite`, Prisma CLI, Schema-Aware In-Memory Mock (`--setupFilesAfterEnv`) |
| **Coverage Instrumentation** | Jest/Istanbul (`json-summary`, `json`, `lcov`), `istanbul-lib-coverage` |
| **Queue & Realtime** | BullMQ (`Queue`, `Worker`, `FlowProducer`), Redis, **SSE (`EventSource`)** + **Socket.IO** |
| **Simulation & Export** | **Dagre** + `framer-motion` (Flow Canvas), **PDFKit** (PDF Report), `diff` (So sánh Before/After) |

### 3.3. Bản Đồ Mã Nguồn & Database Chính
- **Client**: `client/src/components/dashboard/IntegrationWorkspace.jsx`, `integration/IntegrationRouteMatrixTable.jsx`, `integration/IntegrationFlowCanvas.jsx`, `client/src/pages/IntegrationReport.jsx`.
- **Server Services**: `integrationDetection.service.js`, `apiEndpointParser.service.js`, `integrationAiTestGenerator.service.js`, `scenarioManager.service.js`, `supertestCoverageJob.service.js`, `supertestRunner.service.js`, `integrationRuntimeDatabase.service.js`, `apiCoverageTracer.service.js`, `integrationSimulationEngine.service.js`, `integrationPdf.service.js`.
- **Shared Contract**: `shared/integrationCaseCoverage.js`.
- **Prisma Models**: `Job`, `JobLog`, `AiTest`, `AiTestResult`, `TestRun` (`SUPERTEST`), `TestScenario` (lưu `targetEndpoint`, `failureLayer`, `responseStatus`, `responseData`), `CoverageSummary`, `CoverageFile`, `CoverageFunction`, `ProjectStructureAnalysis`.

---

## 4. System Test — Kiểm Thử Hệ Thống E2E (Full-Stack Real Browser Testing)

**Bản chất:** Hệ thống kiểm thử đầu-cuối toàn ngăn xếp (**Full-Stack E2E Testing**). CovAI thực sự **dựng và khởi chạy toàn bộ ứng dụng của người dùng (AUT — Application Under Test)** gồm cả Frontend, Backend và Database tạm, gắn công cụ đo **Istanbul Coverage xuyên suốt cả Frontend lẫn Backend**, chạy trình duyệt **Chromium thật qua Playwright**, **phát trực tiếp video thao tác trình duyệt về UI bằng Chrome DevTools Protocol (CDP)**, chống giả lập mock, chạy lặp 2 lần độc lập chống flaky test, và hỗ trợ vòng lặp **AI tự tối ưu / tự sửa lỗi (Self-Healing)** lẫn **Mutation Testing**.

### 4.1. Workflow Hoạt Động (5 Giai Đoạn)

```mermaid
flowchart LR
    G1["1. Admission & Lock<br/>(RBAC + Zod + Redis Lease)"]
    G2["2. Discovery & AI Gen<br/>(Static + Live ariaSnapshot)"]
    G3["3. Instrument & Boot AUT<br/>(Istanbul FE/BE + Ephemeral DB)"]
    G4["4. Playwright E2E + Live CDP<br/>(Real Backend + Video Canvas)"]
    G5["5. Evidence, Verdict,<br/>AI Healing & Mutation"]

    G1 --> G2 --> G3 --> G4 --> G5
```

#### Giai đoạn 1: Tiếp Nhận, Kiểm Tra Quyền & Khóa Phân Tán (Admission & Redis Lease)
1. **Cấu hình & Xác nhận trên UI**: Tại `client/src/components/dashboard/system/SystemTestWorkspace.jsx`, người dùng cấu hình biến môi trường (`.env`), rà soát yêu cầu nghiệp vụ (`SystemRequirementReview`) và bảng kịch bản (`SystemSpecMatrixTable`), rồi kích hoạt chạy đánh giá, sinh test AI hoặc cải thiện suite.
2. **Bảo vệ đồng thời bằng Redis Lease**: API `/api/coverage/:snapshotId/system/*` kiểm tra RBAC, feature flags (`systemFeatureFlags.service.js`), validate input bằng `zod`, sau đó chiếm **Redis Distributed Snapshot Lease** (`acquireSnapshotLease` dùng `SET NX PX` 60 giây và tự gia hạn bằng Lua script mỗi 15 giây) để ngăn 2 job chạy đè trên cùng snapshot.
3. **Đẩy Queue**: Tạo `Job` (`SYSTEM_TEST_ASSESSMENT` / `SYSTEM_TEST_IMPROVEMENT` / `SYSTEM_TEST_MUTATION`) cùng `SystemTestAssessment` và trả về `202 Accepted`. Worker gắn `AbortController` (giới hạn 20 phút + heartbeat mỗi 15 giây).

#### Giai đoạn 2: Khám Phá Ứng Dụng & Tự Động Sinh Test Đã Kiểm Chứng (Discovery & AI Generation)
Nếu dự án chưa có bộ System Test tương thích và bật `autoDiscover + allowGenerate` (`verifiedSystemGeneration.service.js`):
1. **Thu thập tĩnh**: Quét routes, event handlers trên UI và API endpoints (`systemGenerationContext.service.js`).
2. **Crawl động trên trình duyệt thật**: Khởi chạy AUT, mở Chromium headless truy cập các trang và chụp cấu trúc ngữ nghĩa DOM bằng Playwright **`ariaSnapshot()`** (`livePageSnapshot.service.js`).
3. **Sinh test & Xác minh kép**: Gọi Gemini (giới hạn `AiJobBudget` tối đa 6 request) sinh file test Playwright thuần JS; nếu test mới sinh bị lỗi, chạy sửa lỗi có mục tiêu bằng JSON patch (`applySystemTestRepair`) và chỉ chấp nhận khi pass **2 lần chạy độc lập**.

#### Giai đoạn 3: Workspace Tạm, Gắn Đo Coverage Toàn Stack & Khởi Động AUT
1. **Clone Workspace sạch**: Cho mỗi lần chạy lặp (mặc định `repeatRuns: 2`), hệ thống copy snapshot ra thư mục tạm độc lập `os.tmpdir()/covai-assessments/operation-*` và tính hash nhận diện snapshot (`snapshotIdentity`).
2. **Istanbul Instrumentation cả Frontend lẫn Backend** (`systemCoverageInstrumentation.service.js`):
   - Dùng `istanbul-lib-instrument` gắn mã đo độ phủ trực tiếp vào file nguồn **Frontend (Vite JS/JSX/TS/TSX)** và **Backend (Node ESM/CJS)** kèm inline source maps.
   - Tạo script `coverage-preload.cjs` nạp vào Backend qua `NODE_OPTIONS=--require=...` để tự động gắn header **`X-Covai-Measurement-Id`** lên mọi HTTP response và flush `globalThis.__coverage__` mỗi 250ms cũng như khi tiến trình thoát.
3. **Khởi tạo tài nguyên & Vòng đời AUT** (`fullSystemLifecycle.service.js`, `systemRuntimeResources.service.js`, `autLifecycle.service.js`):
   - **Database/Redis**: Dựng **Docker ephemeral container** (Postgres/MySQL/MongoDB/Redis có giới hạn RAM/CPU/PIDs, gắn nhãn `covai.system-test=true` để tự quét dọn container mồ côi khi khởi động server), hoặc dùng `node:sqlite` cho SQLite, hoặc nạp in-memory mock preload qua `NODE_OPTIONS`.
   - **Khởi chạy App**: Tự cài packages, chạy Prisma/SQL migration & seed data, cấp phát cổng TCP trống, khởi chạy đồng thời Backend và Frontend qua `child_process.spawn` kèm `autPortOverride.cjs` và `externalCallRecorder.cjs` (ghi nhận cuộc gọi ra ngoài).
   - **Healthcheck 2 tầng**: Tầng 1 dò mở cổng TCP (`waitForPortOpen`) → Tầng 2 gửi HTTP probe (`waitForHttpHealthy`). Tự động chẩn đoán lỗi tương thích môi trường (ví dụ Node 24 / OpenSSL 3) và luôn dọn sạch cây tiến trình bằng `tree-kill`.

#### Giai đoạn 4: Thực Thi Playwright, Chống Mock & Phát Video Trực Tiếp (Live CDP Streaming)
1. **Viết lại file test bằng Babel AST** (`systemTestEvidence.service.js`):
   - **Chặn gian lận Mock trong chế độ Full-Stack**: Từ chối mọi lệnh chặn/giả lập mạng của Playwright (`page.route`, `fulfill`, `abort`, `routeFromHAR`, `addInitScript`, `intercept`).
   - Thay thế import `@playwright/test` bằng **Custom Fixture** tự sinh (`fixture.mjs` / `fixture.cjs`), bọc các assertion bằng `__covaiAssertion(...)` và bọc thao tác vào `test.step(...)`.
2. **3 cơ chế tự động trong Custom Fixture**:
   - `_covaiLiveStream`: Chèn con trỏ trực quan lên trang và mở phiên **Chrome DevTools Protocol (`newCDPSession` → `Page.startScreencast` / `Page.captureScreenshot`)** ghi khung hình JPEG liên tục ra `live-frame.b64`.
   - `_covaiRealBackend`: Điều hướng `/api/*` tới backend thật, kiểm chứng bắt buộc header `X-Covai-Measurement-Id` để xác thực request đi qua backend thật, đồng thời thu hoạch `globalThis.__coverage__` + `sessionStorage` của Frontend xuyên suốt quá trình chuyển trang.
   - `_covaiInteractionEvidence`: Ghi nhận thời gian phản hồi API và trạng thái DOM controls khi có lỗi.
3. **Streaming thời gian thực về giao diện**:
   - `streamPlaywrightEvents` đọc nối đuôi `events.jsonl` (từ custom `CovaiReporter`, mỗi 100ms) và `live-frame.b64` (mỗi 40ms), đẩy sự kiện bước chạy (`system-run:event`, có lưu DB cho cursor replay) và **binary JPEG buffer (`system-run:frame`)** qua Socket.IO.
   - Phía Client, `LiveFrameCanvas.jsx` giải mã và vẽ mượt khung hình lên HTML5 `<canvas>` bằng `createImageBitmap` + `requestAnimationFrame`.

#### Giai đoạn 5: Thu Thập Bằng Chứng, Đánh Giá, Tự Tối Ưu (Self-Healing) & Mutation Testing
1. **Tổng hợp bằng chứng & Đánh giá (Verdict)**:
   - Parse `results.json`, phân loại lỗi do dịch vụ bên thứ 3 (`externalDependencyClassifier.service.js`), lưu ảnh chụp màn hình PNG và file Playwright `.zip` trace vào `.covai-system-test/evidence/<measurementId>/` kèm checksum **SHA-256**.
   - Gộp coverage Frontend + Backend từ đủ 2 lượt chạy độc lập (`systemCoverageCollector.service.js`) trước khi công nhận trạng thái `MEASURED`, tính điểm chất lượng bộ test và hỗ trợ xuất báo cáo PDF (`pdfkit`).
2. **Vòng lặp AI Cải Thiện & Tự Sửa Lỗi (`SYSTEM_TEST_IMPROVEMENT`)** (`systemTestImprovementJob.service.js`, `systemTestBooster.service.js`):
   - Nhắm vào các dòng/nhánh/hàm chưa cover hoặc yêu cầu nghiệp vụ chưa được kiểm chứng.
   - Mỗi vòng sinh thêm 1–3 kịch bản bằng Gemini, kiểm tra AST bảo toàn ý định test cũ (`preserveTestIntent`), chạy xác minh 2 lần độc lập, kích hoạt tự sửa lỗi (`FIX_BREAKPOINT`) nếu test mới fail, và **chỉ chấp nhận / áp dụng khi chứng minh tăng coverage thực tế và không làm gãy test cũ (zero regression)**.
3. **Kiểm Thử Đột Biến — Mutation Testing (`SYSTEM_TEST_MUTATION`, Opt-in)** (`systemMutationJob.service.js`):
   - Khi bật cờ `SYSTEM_MUTATION_ENABLED=true` và `SYSTEM_MUTATION_TRUSTED_LOCAL=true`: xác minh 3 lượt baseline sạch, sau đó tiêm các đột biến AST vào mã nguồn backend trên workspace tạm để đánh giá độ sắc bén của assertion (`KILLED_ASSERTION`, `SURVIVED`, `NOT_EXERCISED`, `AMBIGUOUS`, `INFRA_ERROR`).

### 4.2. Công Nghệ & Thư Viện Sử Dụng
| Khả năng | Thư viện / Công nghệ cụ thể |
| :--- | :--- |
| **Tự động hóa trình duyệt E2E** | `@playwright/test` (`^1.63.0`, Chromium) |
| **Live Video Streaming** | **Chrome DevTools Protocol (CDP `Page.startScreencast`)**, Socket.IO binary frames, HTML5 `<canvas>` (`createImageBitmap` + `requestAnimationFrame`) |
| **Vận hành AUT & Cô lập** | Node `child_process.spawn`, `net`/`http` (2-tier healthcheck), `tree-kill`, Docker CLI (ephemeral DBs), `node:sqlite`, `dotenv` |
| **AST & Full-Stack Coverage** | `@babel/parser`, `@babel/traverse`, `@babel/generator`, `istanbul-lib-instrument`, `istanbul-lib-coverage`, `istanbul-lib-source-maps` |
| **Khóa phân tán & Hàng đợi** | BullMQ (`Queue`, `Worker`), Redis (`SET NX PX` + Lua lease refresh) |
| **AI & Kiểm định** | `@google/generative-ai`, `jsonrepair`, `zod`, `AiJobBudget` |
| **Bằng chứng & Báo cáo** | PNG Screenshots, Playwright `.zip` Traces (SHA-256), **PDFKit** (`systemTestPdf.service.js`) |

### 4.3. Bản Đồ Mã Nguồn & Database Chính
- **Client**: `client/src/components/dashboard/system/SystemTestWorkspace.jsx`, `SystemTestLiveRun.jsx`, `LiveFrameCanvas.jsx`, `SystemSpecMatrixTable.jsx`, `client/src/services/systemTest.service.js`.
- **Server Services**: `systemAssessmentJob.service.js`, `systemAssessmentWorkspace.service.js`, `fullSystemLifecycle.service.js`, `autLifecycle.service.js`, `systemRuntimeResources.service.js`, `systemCoverageInstrumentation.service.js`, `systemTestRunner.service.js`, `systemTestEvidence.service.js`, `verifiedSystemGeneration.service.js`, `systemTestImprovementJob.service.js`, `systemMutationJob.service.js`, `systemLiveEvent.service.js`.
- **Prisma Models**: `SystemTestAssessment`, `SystemTestFile`, `SystemScenario`, `SystemRequirementRevision`, `SystemAssertionBinding`, `SystemRunEvent`, `SystemRunArtifact`, `SystemTestProposal`, `SystemSuiteState`, `SystemSuiteVersion`, `SystemTestBlob`, `SystemMutationRun`, `TestRun`, `TestScenario`.

---

## 5. Bảng So Sánh Tổng Hợp 3 Tầng Kiểm Thử

| Tiêu chí | Unit Test | Integration Test | System Test (E2E) |
| :--- | :--- | :--- | :--- |
| **Phạm vi kiểm thử** | Từng hàm / module logic đơn lẻ (White-box) | Giao tiếp `Route → Middleware → Controller → Service → DB` | Toàn hệ thống Frontend + Backend + DB qua trình duyệt thật |
| **Test Runner chính** | Jest / Vitest | Jest + Supertest (có Shim cho Playwright API) | Playwright (Chromium thật) |
| **Xử lý Dependencies / DB** | Hermetic RAM Mocks (mock hoàn toàn) | Ephemeral Docker DB / SQLite hoặc Schema-Aware In-Memory Mock DB | Ephemeral Docker DB / SQLite / Mock + Boot toàn bộ AUT thật |
| **Phân tích tĩnh & Động** | Babel AST + CFG (Dagre) + Cyclomatic Complexity + Call Graph Backtracking | Babel AST Route Discovery + Reverse Coverage + Chẩn đoán lỗi 5 tầng | Static + Live `ariaSnapshot()` Crawl + Full-Stack Istanbul Instrumentation + Anti-Mock Verification |
| **Đo độ phủ (Coverage)** | Istanbul / V8 trên từng file/hàm/nhánh | Istanbul ánh xạ ngược về từng API Endpoint | Istanbul gắn trực tiếp vào cả **Frontend + Backend**, gộp qua 2 lượt chạy |
| **Trải nghiệm Realtime UI** | Socket.IO tiến độ + Diff Review + Rollback 20 phiên bản | SSE log stream + Route Matrix + Request Flow Simulation DAG | Socket.IO step events + **CDP Live Video Canvas** + Screenshot & `.zip` Trace |
| **Cơ chế an toàn & chống lỗi** | Durable Journal (`fsync`), SHA-256 bất biến mã nguồn, Auto-repair | AST Safety Validator, Optimistic Locking, AST restore `app.listen` | Redis Distributed Lease, 2-run anti-flaky verification, `tree-kill`, dọn Docker container mồ côi |

---

## 6. Bộ Câu Hỏi Phản Biện Hội Đồng (Q&A) & Gợi Ý Trả Lời

### Câu 1: “Điểm khác biệt cốt lõi của CovAI so với việc lập trình viên copy code dán lên ChatGPT/Claude để nhờ viết test là gì?”
- **Trả lời:** LLM thông thường chỉ sinh test mù (*blind generation*) — không biết dòng/nhánh nào chưa được phủ, hay bịa đường dẫn `import` hoặc mock sai, và không kiểm chứng test có chạy được hay không.
- **CovAI** là một hệ thống **Coverage-Guided & Execution-Verified**: dùng Babel AST + Istanbul chỉ đích danh từng nhánh `true/false` chưa phủ, áp dụng Call Graph Backtracking và Schema-Aware Mocking, **tự thực thi thật** (Jest/Vitest/Supertest/Playwright trên ứng dụng thật), **tự sửa lỗi (self-healing)** khi test fail, và chỉ chấp nhận test khi chứng minh pass và tăng độ phủ thực tế.

### Câu 2: “Làm sao đảm bảo AI không sinh mã độc hại hoặc vô tình sửa hỏng mã nguồn gốc của người dùng?”
- **Trả lời:** Hệ thống có 4 lớp phòng vệ:
  1. Mọi lượt chạy đều cô lập trong **workspace tạm** (`.covai-temp/` hoặc `os.tmpdir()/covai-assessments/`).
  2. Mã AI sinh ra phải đi qua **AST Safety Validator** (chặn `eval`, `child_process`, `fs.rmSync`, `process.exit`) và kiểm tra cú pháp Babel.
  3. Khi Apply Unit Test có **Durable Journal (`fsync`)** để tự rollback nếu gặp lỗi giữa chừng và kiểm tra **SHA-256** chứng minh file mã nguồn gốc bất biến 100%.
  4. Lưu lịch sử phiên bản file test (tối đa 20 version/file) cho phép người dùng rollback chỉ bằng 1 click.

### Câu 3: “Nếu nhiều người dùng cùng chạy System Test hoặc Integration Test một lúc thì server có bị treo hay xung đột cổng/dữ liệu không?”
- **Trả lời:** Không.
  - Express API chỉ tiếp nhận yêu cầu và trả về `202 Accepted`; toàn bộ tác vụ nặng chạy bất đồng bộ trên **BullMQ + Redis**.
  - Ở System Test, hệ thống dùng **Redis Distributed Snapshot Lease** (`SET NX PX` + Lua refresh) để tuần tự hóa thao tác trên cùng snapshot, clone ra thư mục tạm riêng, tự động cấp phát cổng TCP trống động, cô lập DB tạm bằng container Docker (giới hạn CPU/RAM/PIDs), và thu hồi triệt để tiến trình bằng `tree-kill`.

### Câu 4: “Tại sao ở System Test lại phải cấm mock API và chạy lặp 2 lần độc lập?”
- **Trả lời:**
  - Nếu cho phép test E2E dùng `page.route()` để giả lập API, kết quả pass sẽ trở nên giả tạo vì không hề kiểm thử backend và database thật. CovAI dùng Babel AST chặn lệnh mock và kiểm chứng header `X-Covai-Measurement-Id` do backend thật đóng dấu.
  - Chạy lặp **2 lần độc lập** trên 2 workspace sạch giúp loại bỏ **Flaky Test** (test lúc pass lúc fail do race condition/timing), chỉ những kết quả ổn định qua cả 2 lượt mới được công nhận trạng thái `MEASURED`.

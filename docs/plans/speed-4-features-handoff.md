# Bàn giao: Tăng tốc 4 chức năng CovAI (Unit, Integration, System, Chatbot Evaluation)

> Tài liệu bàn giao để một AI khác (Gemini) làm tiếp. Cập nhật: 2026-12-09.
> Toàn bộ thay đổi **chưa commit**, nằm trên nhánh `develop`.

---

## 0. Prompt dán cho Gemini

```text
# VAI TRÒ
Bạn là kỹ sư backend/hiệu năng cấp cao, tiếp quản một nhiệm vụ đang làm dở trong repo CovAI
(D:\HuuThuan - Project\NCKH\CovAI). Bạn làm việc cẩn thận, đo trước khi sửa, sửa tận gốc,
và chỉ tuyên bố "xong" khi có số đo thật chứng minh.

# ĐỌC TRƯỚC KHI LÀM BẤT CỨ ĐIỀU GÌ
1. docs/plans/speed-4-features-handoff.md (file này): toàn bộ bối cảnh, số đo, những gì đã sửa, việc còn lại.
2. AGENTS.md (root) và server/AGENTS.md: quy tắc kiến trúc bắt buộc.
3. `git status` và `git diff --stat`: mọi thay đổi đang có là CÔNG VIỆC CHƯA COMMIT, không được revert/xoá.

# MỤC TIÊU (TIÊU CHÍ NGHIỆM THU)
Người dùng yêu cầu: MỖI chức năng sau chạy trong 30–60 giây, tính từ lúc bấm nút đến khi job kết thúc
(Job.createdAt → Job.finishedAt), cho MỌI dự án được import, không chỉ SupportHub:
  A. Unit: Run coverage (job RUN_TESTS)
  B. Integration: Run toàn bộ scenario (job SUPERTEST_COVERAGE, gồm cả INSTALL_DEPS nếu có)
  C. System: (C1) AI tạo bộ test (job AI_TESTS) và (C2) chạy bộ test (job SYSTEM_TEST_ANALYSIS)
  D. Chatbot Evaluation: một lượt đánh giá (AiEvaluationRun.createdAt → finishedAt)
Kèm theo:
  - Job phải kết thúc SUCCESS. Hiện có lỗi job chạy xong vẫn bị báo FAILED; phải hết lỗi này.
  - Test System do AI tạo phải chạy ĐẠT phần lớn (mục tiêu ≥ 80% test pass trên SupportHub), không đổi lấy tốc độ.
  - Không được "ăn gian" để nhanh: KHÔNG giảm số test, KHÔNG bỏ đo coverage, KHÔNG bỏ bước chấm điểm,
    KHÔNG bỏ kiểm tra chất lượng, KHÔNG nới assertion, KHÔNG skip test, KHÔNG viết cứng riêng cho SupportHub.
  - Mọi tối ưu phải tổng quát: áp dụng đúng cho dự án Node/React/Express/Mongo/Postgres bất kỳ.
Nếu một mục tiêu thật sự không thể đạt (ví dụ giới hạn vật lý: app của người dùng tự mất 40s để khởi động),
hãy đưa ra con số thấp nhất đạt được + giải thích từng giây đi đâu + phương án còn lại, KHÔNG báo đạt khi chưa đạt.

# QUY TRÌNH BẮT BUỘC CHO MỖI CHỨC NĂNG
1. ĐO TRƯỚC: chạy chức năng 1 lần trên SupportHub, lấy timeline chi tiết từ bảng JobLog (createdAt từng dòng)
   và log server. Lập bảng "giai đoạn → số giây" (xếp hàng, chuẩn bị workspace, cài deps, khởi động app,
   chạy test, parse coverage, ghi DB, publish...). Không đoán: chỗ nào thiếu log thì thêm log đo thời gian.
2. CHỌN chỗ tốn nhiều giây nhất, sửa tận gốc. Ưu tiên theo thứ tự: bỏ việc thừa/lặp lại → cache/tái sử dụng
   → chạy song song → gộp truy vấn DB → giảm timeout chờ vô ích.
3. KIỂM TRA: chạy bộ test Jest liên quan (mục 5); chỉ được còn đúng các lỗi có sẵn đã liệt kê ở mục 5.
4. ĐO SAU trên app thật; ghi lại số trước/sau. Lặp lại bước 1–4 đến khi đạt hoặc chứng minh được giới hạn.
5. Kiểm chứng tổng quát: đo thêm trên ít nhất 1 dự án khác đã import trong DB (bảng Project/ProjectSnapshot),
   để chắc chắn không chỉ nhanh với SupportHub.

# HƯỚNG ĐI GỢI Ý (phải đo để xác nhận trước khi làm)
- Chung cho mọi job:
  * Thời gian chờ từ "Job admitted" tới "Job started" đang 6–17s: xem cơ chế admission/worker poll trong
    server/src/services/queue.service.js và projectOperation*.service.js.
  * DB ở xa ~0.3s/query: gom nhiều query thành 1 (createMany, upsert hàng loạt, $transaction gọn), bỏ query lặp,
    đưa việc không cần thiết cho kết quả ra sau commit (đã có deferPreparedCommit/runDetachedFromOperation).
- A. Unit: đo các bước trong runTestsJob.service.js (chuẩn bị workspace, cài deps, chạy Jest/Vitest, parse
  coverage, ghi DB). Cho Jest chạy song song (--maxWorkers) nếu dự án cho phép; tái sử dụng node_modules đã cache.
- B. Integration (supertestCoverageJob.service.js, supertestRunner.service.js):
  * Jest đang chạy `--runInBand` (~60–78s cho 71 test): chuyển sang nhiều worker nếu mock DB trong bộ nhớ an toàn
    theo từng worker.
  * Log "Scenario filter is too long for the command line ... running all tests": sửa để vẫn lọc được
    (ghi filter ra file/cấu hình thay vì dòng lệnh).
  * Bước parse/map coverage sau khi chạy (~20s) và ghi kết quả: gộp ghi DB.
- C1. System – AI tạo test (verifiedSystemGeneration.service.js, hiện ~120–150s):
  * Các chunk đã gọi AI song song; xem kích thước chunk (PLAN_CHUNK_SIZE), độ dài context gửi AI
    (focusTestContext ~60000 ký tự), số lần gọi lại khi validate fail, model dùng (model nhanh hơn nếu chất lượng giữ).
  * Đảm bảo không có bước tuần tự thừa trước/sau khi gọi AI (chuẩn bị workspace, lưu draft).
- C2. System – chạy test (systemTestAnalysisJob.service.js, fullSystemExecutionPreparation.service.js,
  autLifecycle, systemTestEvidence.service.js; hiện ~280–340s):
  * Khởi động app (AUT) ~45s: backend ~28s + frontend dev server ~13s. Khởi động backend và frontend SONG SONG;
    cân nhắc giữ AUT "nóng" và tái sử dụng giữa các lần chạy khi snapshot/cấu hình không đổi (có TTL, dọn dẹp an toàn).
  * Bước "Inspecting repository / Resolved services / Publishing configuration" ~15–30s: cache theo hash snapshot.
  * Playwright: đã chạy 4 worker + timeout ngắn. Test lỗi chờ timeout chiếm phần lớn thời gian, nên tăng tỉ lệ
    test đạt (mục 4 bước 1) cũng là tăng tốc.
- D. Chatbot Evaluation (server/src/services/aiEvaluation/runner.service.js, chatbotRuntime.service.js, judge.service.js):
  * Log có sẵn: "[Evaluation] run ... timing: boot ..., probe ..., cases ..., judging-tail ..., total ...".
  * Boot chatbot ~30s: giữ runtime nóng theo (project, snapshot, cấu hình), tái sử dụng giữa các lần chạy.
  * Chấm điểm: đã xoay vòng 2 key OpenAI, timeout mỗi lượt 20s. Xem key nào hay lỗi/treo (log "[AI Evaluation Pool]"),
    tránh dồn lượt vào key đang cooldown, tăng song song hợp lý (AI_EVALUATION_JUDGE_CONCURRENCY, AI_EVALUATION_CASE_CONCURRENCY).
  * Người dùng phải tự nhập API key của chatbot và bấm Start; bạn KHÔNG được nhập key. Khi cần đo, nhờ người dùng bấm.

# QUY TẮC BẮT BUỘC
- Nói chuyện với người dùng bằng tiếng Việt, câu ngắn, dễ hiểu. Báo tiến độ sau mỗi bước lớn.
- Không commit, không push khi người dùng chưa yêu cầu.
- Không đọc/in/nhập giá trị trong .env hay bất kỳ API key/token nào.
- KHÔNG sửa file trong server/src khi đang có job chạy (nodemon restart sẽ giết job, số đo sai). Sửa xong rồi mới chạy.
- Không chạy 2 job cùng lúc khi đo.
- Không tạo file/thư mục mới ở root repo. Script tạm đặt trong server/scripts/ và xoá khi xong.
- Tuân thủ kiến trúc: ESM, Route→Controller→Service, Prisma luôn dùng select, ghi nhiều bảng trong $transaction,
  việc nặng chạy qua BullMQ, không nuốt lỗi (catch phải log), giữ nguyên comment/JSDoc có sẵn.
- Không sửa test để che lỗi. Chỉ sửa test khi hành vi đổi có chủ đích, và nói rõ lý do.
- Không xoá/revert thay đổi chưa commit của người khác.

# BÁO CÁO CUỐI CÙNG (bắt buộc, tiếng Việt)
1. Bảng cho cả 4 chức năng (5 job A, B, C1, C2, D): thời gian trước, sau, đạt mục tiêu 30–60s hay chưa,
   đo trên dự án nào.
2. Với chức năng chưa đạt: từng giai đoạn tốn bao nhiêu giây, vì sao không giảm được nữa, phương án tiếp.
3. Tỉ lệ test System đạt (pass/total) của lần chạy cuối.
4. Danh sách file đã sửa + 1 câu lý do mỗi file.
5. Kết quả chạy bộ test Jest (số pass/fail, xác nhận chỉ còn lỗi có sẵn).

Bắt đầu bằng mục 4 "Việc còn lại" theo đúng thứ tự, rồi áp dụng QUY TRÌNH cho từng chức năng chưa đạt.
```

---

## 1. Môi trường

- Server: `server/` (Node ESM, Express 5, Prisma 7, BullMQ/Redis), chạy bằng nodemon, cổng 5000. Client Vite cổng 5173.
- DB Postgres ở xa (Railway), mỗi query ~0.3s, nên cần **gộp ghi DB** và tránh query thừa.
- Dự án mẫu để đo: **SupportHub**
  - projectId `cmxfqbl0o0000vs7kza9jd2m5`, snapshotId `cmxfqbzbs0009vs7k3tbtx5sp`
  - Mã nguồn: `server/storage/projects/cmxfqbl0o0000vs7kza9jd2m5/github/1796796640960/repo`
  - URL tab System: `http://localhost:5173/main-editor?projectId=cmxfqbl0o0000vs7kza9jd2m5&snapshotId=cmxfqbzbs0009vs7k3tbtx5sp&tab=coverage&type=system&coverageType=system` (đổi `type`/`coverageType` thành `integration` hoặc `unit`)
- Đặc điểm SupportHub quan trọng cho test System: **không có màn đăng nhập mở được từ giao diện**. `LoginModal` tồn tại nhưng prop `onOpenLogin` trong `Navbar.jsx` không bao giờ được gọi. Muốn vào vai admin/agent thì bấm tab **"Agent Workspace"** / **"Admin"** trên Navbar (gọi `switchRole`, lưu phiên vào `localStorage`).

## 2. Số đo hiện tại (SupportHub)

| Chức năng | Trước | Hiện tại | Ghi chú |
|---|---|---|---|
| Unit (Run) | 97s | chưa đo lại | đã bỏ chờ "peak report" (~37s) |
| Integration (Run 71 test) | 141s | **95s** | Jest `--runInBand` ~60–78s là phần chậm nhất |
| System – AI tạo test | 254s | **~120–150s** | 5 chunk gọi AI song song |
| System – chạy test | 340s | ~280–340s | khởi động app ~45s, Playwright 4 worker |
| Chatbot Evaluation | 126–385s | chưa đo lại | khởi động chatbot ~30s, hỏi ~12s, chấm điểm 60–80s |

Lần chạy System gần nhất trước khi sửa tên nút: 36/37 test lỗi vì AI đoán sai tên nút ("Sign In", "Quick Login").
Lần tạo mới nhất (draft `cmxgcwgf4000vok7kafdbp4h2`, file `tests/e2e/covai-91d209a36879.spec.mjs`, 47 test) đã dùng đúng tên nút.
Chạy thử (job `cmxgcxs1e0012ok7k15p4wnhd`): **13/47 đạt** (trước 1/37), job SUCCESS, tổng 335s. Timeline:
- 16:44:45 → 16:44:54: khởi động backend + frontend (trước đó ~45s chuẩn bị + cài đặt).
- 16:44:58 → 16:46:42: Playwright chạy 47 test (**104s**).
- 16:46:42 → 16:49:01: **139s sau khi Playwright xong mà chưa có kết quả** — đây là chỗ chậm lớn nhất, cần đo xem bước nào (dừng AUT, parse kết quả, lưu scenario, ghi DB…).
- Lỗi phổ biến nhất: chờ nút `FAQ Knowledge Base` (36 lần), `×`, `Start New Conversation`, `Send`, `Connect to Live Agent`, `Add New FAQ` (12 lần mỗi cái). Khả năng cao test chưa chuyển sang đúng view (Admin/Agent) hoặc chưa mở widget chat trước khi bấm. Kiểm tra code SupportHub (`App.jsx`, `Navbar.jsx`, `FloatingWidget`, `AdminDashboard`) để biết bước dẫn tới các nút này, rồi bổ sung luật chung vào prompt.

## 3. Những gì đã sửa (chưa commit)

### Unit / Integration
- `server/src/services/runTestsJob.service.js`: "peak unit report" chạy sau khi job commit, không chặn job (`runDetachedFromOperation` + `deferPreparedCommit`).
- `server/src/services/supertestCoverageJob.service.js`: tương tự cho peak report; lưu `testRun` rồi `createMany` scenario một lần thay vì lồng nhau.
- `server/src/services/coverageFileParser.service.js` + `coverageFilePersistence.service.js`: gộp ghi coverage file bằng `upsertCoverageFileRows(tx, rows, { insertOnly })` thay vì ghi từng dòng.
- `server/src/services/projectOperationWorkspace.service.js`: thêm `runDetachedFromOperation`.

### System – tạo test (`server/src/services/verifiedSystemGeneration.service.js`)
- Các chunk gọi AI chạy song song (`Promise.allSettled`), gộp kết quả theo thứ tự.
- Luật prompt mới 9a–9e: dữ liệu riêng cho mỗi test; đăng nhập qua giao diện trong bước `Setup:`; mỗi locator khớp đúng 1 phần tử; chỉ dùng chữ có thật trong code; tên nút lấy từ JSX thật; mở dialog trước; nếu form đăng nhập không mở được thì dùng nút chuyển vai trò.
- `findInventedUiLiterals` + kiểm tra trong `validateCandidate`: test nào dùng tên/chữ trong `getByRole(name)`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `getByAltText` mà **không có trong source/snapshot** thì bị loại; nếu cả chunk sai thì AI viết lại. Chỉ áp dụng khi có source thật.
- "Generate missing": tự chèn `// covers:` còn thiếu, chỉ bỏ test vi phạm thay vì bỏ cả chunk.
- `server/src/services/systemTestQuality.service.js`: cấm `addCookies` và cấm gọi API login/session/token qua `request` (vì không đăng nhập được trình duyệt).

### System – chạy test
- `server/src/services/systemTestEvidence.service.js`: Playwright `workers` = min(4, CPU-1) (đổi bằng `SYSTEM_TEST_WORKERS`), `fullyParallel`, `retries:0`, `actionTimeout 8s`, `navigationTimeout 15s`, timeout mỗi test ≤ 20s (15s khi fast-fail), `expect` ≤ 5s.
- `server/src/services/fullSystemExecutionPreparation.service.js` + `systemTestAnalysisJob.service.js`: bỏ qua file spec không còn tồn tại thay vì làm hỏng cả lượt chạy; chạy draft đúng file.

### Chatbot Evaluation
- `server/src/services/aiEvaluation/judge.service.js`: mỗi lượt AI chấm (`case_judge`) chờ tối đa 20s (biến `AI_EVALUATION_JUDGE_TIMEOUT_MS`), quá thì chuyển key khác. Trước đây chờ 45–60s.
- Pool OpenAI đã xoay vòng 2 key (`openaiPool.service.js`, `selectHealthyOpenAiSlots`), chấm song song tối đa 8 (`AI_EVALUATION_JUDGE_CONCURRENCY`).

### Test đã chỉnh
- `server/src/tests/coldStartSystemGeneration.service.test.js`: mock chạy song song không phụ thuộc thứ tự; dữ liệu mẫu (fixture) bổ sung đúng chữ mà test dùng (About, Register, Account created…).
- `server/src/tests/systemTestEvidence.service.test.js`: kỳ vọng cấu hình Playwright mới.

## 4. Việc còn lại (làm theo thứ tự)

1. **Xem kết quả chạy System mới nhất** (job `SYSTEM_TEST_ANALYSIS` mới nhất của SupportHub). Nếu vẫn nhiều test lỗi, đọc lỗi trong `resultJson`/`JobLog` của job, tìm kiểu lỗi phổ biến nhất (locator nào, chờ gì) và sửa **luật chung** trong prompt/validator — không viết cứng cho SupportHub.
2. **Lỗi "Only running jobs can be marked as succeeded"** (job chạy xong nhưng báo FAILED). Lúc có lúc không.
   - Dấu hiệu: log `Worker delivery was interrupted; the coverage operation was returned to the queue for retry.` giữa chừng, do `requeueInterruptedProjectOperation` (`server/src/services/projectOperationRecovery.service.js`) đưa job đang RUNNING về QUEUED.
   - Có thể liên quan: `ensureQueuedJobDelivery` trong `queue.service.js` (gọi từ `listProjectJobs` ở `job.controller.js`) thêm delivery trùng cho job `SUPERTEST_COVERAGE` đang nằm trong pipeline (`SUPERTEST_COVERAGE_PIPELINE-<id>-pipeline`), và vòng quét 30s `recoverQueuedProjectOperations(true)` trong `server/index.js`.
   - **Đang có log tạm** `DBGREQUEUE` (console.warn kèm stack) trong `requeueInterruptedProjectOperation`. Khi lỗi xảy ra lại, xem log server (dòng `DBGREQUEUE`) để biết ai gọi, sửa tận gốc, rồi **xoá dòng log tạm**.
3. **Đo lại Unit** (tab Unit → Run) và **Integration**. Nếu Integration vẫn > 60s: xem có thể bỏ `--runInBand` (chạy Jest song song) an toàn với mock DB trong bộ nhớ không.
4. **Chatbot Evaluation**: người dùng phải tự nhập API key của chatbot rồi bấm Start (AI không được nhập key). Đo bằng bảng `AiEvaluationRun` (`startedAt`, `finishedAt`) và log `[Evaluation] run ... timing: boot ..., probe ..., cases ..., judging-tail ...`. Nếu vẫn > 60s: cân nhắc giữ chatbot "nóng" (không khởi động lại mỗi lần, ~30s) trong `chatbotRuntime.service.js`.
5. Dọn script tạm: `server/scripts/_tmp_*.mjs`.
6. Báo cáo người dùng bằng tiếng Việt: số đo trước/sau, việc đã làm, việc chưa đạt 1 phút và lý do.

## 5. Lệnh kiểm tra

Chạy trong `server/` (Git Bash):

```bash
NODE_OPTIONS=--experimental-vm-modules npx jest \
  src/tests/coldStartSystemGeneration.service.test.js \
  src/tests/verifiedSystemGeneration.test.js \
  src/tests/systemTestEvidence.service.test.js \
  src/tests/systemTestQuality.service.test.js \
  src/tests/systemTestAnalysisJob.service.test.js \
  src/tests/fullSystemExecutionPreparation.service.test.js \
  --forceExit
```

Lỗi **có sẵn từ trước** (không phải do thay đổi này):
- `coldStartSystemGeneration`: 3 test "Cold-start scenario metadata" và "propagates provider failure without writing test files".
- `supertestCoverageJob`: 2 test liên quan `skipPrismaGenerate`.

Đo thời gian một job (script tạm có sẵn):

```bash
node scripts/_tmp_wait.mjs <JOB_TYPE> <epoch_giây_bắt_đầu>
# JOB_TYPE: RUN_TESTS | SUPERTEST_COVERAGE | AI_TESTS | SYSTEM_TEST_ANALYSIS
# In ra: <jobId> <status> total <s> run <s>
```

Không chạy 2 job cùng lúc khi đo, vì số đo sẽ bị lệch.

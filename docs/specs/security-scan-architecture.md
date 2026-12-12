# Kiến trúc & Đặc tả Phân hệ Security Scan (CovAI)

## 1. Mục tiêu thiết kế
Phân hệ **Security Scan** được tách thành một module độc lập ở cả Backend và Frontend (**code riêng, test riêng**), tuân thủ ranh giới Monorepo CovAI (`Route -> Controller -> Service`, RBAC qua `projectEndpointPolicy`, BullMQ worker `SECURITY_ANALYSIS`, guarded publication qua `stagePreparedPublication`, và Sleek Industrial UI tokens trong `client/src/index.css`).

## 2. Cấu trúc Module Độc lập

### Backend (`server/src/`)
- **Core package (`server/src/services/securityScan/`)**:
  - `rules.js` — Danh mục rule SAST (`SEC-001`..`SEC-017`, `DEP-001`..`CNT-002`, mapping AI `CWE`/`OWASP`), chuẩn hóa severity, và che giấu secret (`maskSensitiveSnippet`) trước khi lưu DB.
  - `fileLoader.service.js` — Quét đệ quy thư mục snapshot với kiểm tra `realpath` chống symlink thoát root, lọc thư mục build/vendor/lockfile/binary/minified, phân tầng ưu tiên (`backend/api/auth` ➔ app code ➔ `i18n/tests`), giới hạn 400 file / 512 KiB kèm cờ `truncated`, trả đúng `{ path, content }` và xếp hạng file rủi ro cao (`rankFilesForAiReview`) cho Gemini.
  - `localScanner.service.js` — Chạy quét SAST dòng code, `.env`, `package.json`, `Dockerfile` kèm chống false positive (comment lines, `regex.exec()`, placeholder secrets, `.env.example`, chuỗi i18n/UI copy, lệnh CLI chuỗi tĩnh trong `execSync`/`execFileSync`, test fixture noise).
  - `aiReview.service.js` — Tích hợp Gemini (`jsonrepair` + `zod`), báo cáo trạng thái AI thực (`COMPLETED` / `SKIPPED` / `PARSE_EMPTY` / `QUOTA_EXCEEDED` / `FAILED`) thông qua `onResultMeta` thay vì nuốt lỗi im lặng.
  - `scoring.service.js` — Chấm điểm bảo mật `0–100` (`CRITICAL -25`, `HIGH -12`, `MEDIUM -5`, `LOW -2`), xếp hạng `A–F`, làm giàu metadata (`CWE`, `OWASP`, `remediation`, `source`), parse `Job.resultJson`.
  - `export.service.js` — Xuất báo cáo `JSON`, `CSV` (chống CSV/Excel Formula Injection), và `Markdown`.
  - `report.service.js` — Nghiệp vụ `startSecurityScan`, `getSecurityScanReport` (dùng đúng cột thật của `model Job` trong `schema.prisma`, trả trạng thái `hasSnapshot: false` sạch nếu dự án chưa có snapshot), `listSecurityScanHistory`, `exportSecurityScanReport`, `cancelSecurityScanJob`, `getSecurityRuleCatalog`.
  - `index.js` — Barrel export.
- **Router & Controller riêng**:
  - `server/src/routes/securityScan.route.js` — Mount tại `/api/projects/:projectId/security-scan`, bảo vệ bởi `authMiddleware` + `enforceProjectEndpointPolicy("security-scan")`.
  - `server/src/controllers/securityScan.controller.js` — Xử lý `GET /`, `POST /`, `POST /run`, `GET /history`, `GET /rules`, `GET /export`, `POST /jobs/:jobId/cancel`.
- **Bridges tương thích ngược**:
  - `server/src/services/securityScanner.service.js` và `server/src/services/securityScan.service.js` re-export từ `securityScan/`, giữ nguyên hợp đồng mock của `staticAnalysisPublication.test.js` và `queue.service.js`.

### Frontend (`client/src/`)
- `client/src/services/securityScan.service.js` — Tầng HTTP chuẩn `authAwareFetch` cho toàn bộ 6 endpoint Security Scan.
- `client/src/components/dashboard/security/`:
  - `securityScanUtils.js` — Logic lọc, nhóm theo file, trích xuất category, định dạng thời lượng, tải file.
  - `useSecurityScan.js` — Hook quản lý state, Socket.IO (`project:subscribe` / `job:log` / `project:event`), và auto-refresh khi job hoàn thành.
  - `SecurityScorePanel.jsx` — Thẻ điểm bảo mật (`0–100`, Grade `A–F`), KPI severity, và banner trạng thái AI review.
  - `SecurityFindingsPanel.jsx` — Bộ lọc severity/category/source/search, chế độ `List` / `By File`, badge `CWE`/`OWASP`/`AI`, hướng dẫn remediation và nhảy tới file trong Editor.
  - `SecurityHistoryPanel.jsx` — Bảng lịch sử các lần chạy `SECURITY_ANALYSIS`.
  - `SecurityRulesPanel.jsx` — Tab `Rules Catalog` hiển thị toàn bộ rule CWE/OWASP & remediation từ `GET /rules`.
  - `SecurityScanWorkspace.jsx` — Container chính 3 tab (`Findings`, `Scan History`, `Rules Catalog`), xuất báo cáo và banner thông báo, tuân thủ WCAG Light/Dark CSS vars trong `client/src/index.css`.

## 3. Phân quyền RBAC (`projectEndpointPolicy.js`)
| Endpoint | Method | Capability | OWNER | EDITOR | VIEWER |
| --- | --- | --- | --- | --- | --- |
| `/api/projects/:projectId/security-scan` | `GET` | `project.read` | Có | Có | Có |
| `/api/projects/:projectId/security-scan/history` | `GET` | `project.read` | Có | Có | Có |
| `/api/projects/:projectId/security-scan/rules` | `GET` | `project.read` | Có | Có | Có |
| `/api/projects/:projectId/security-scan/export` | `GET` | `project.export` | Có | Có | Có |
| `/api/projects/:projectId/security-scan` | `POST` | `tests.run` | Có | Có | 403 |
| `/api/projects/:projectId/security-scan/run` | `POST` | `tests.run` | Có | Có | 403 |
| `/api/projects/:projectId/security-scan/jobs/:jobId/cancel` | `POST` | `tests.run` | Có | Có | 403 |

## 4. Bộ Test Riêng & Definition of Done (DoD)
- Backend (`server/src/tests/securityScan/`):
  - `rulesAndScanner.test.js` — Rule SAST, redaction, `.env`/Dockerfile/`package.json`, false-positive protection, scoring/grading.
  - `fileLoaderAndAiReview.test.js` — Duyệt file snapshot an toàn, xếp hạng file AI, `jsonrepair + zod`, lan truyền trạng thái lỗi/quota AI.
  - `serviceControllerPolicy.test.js` — Kiểm chứng schema contract `JOB_SECURITY_SELECT` & `VULNERABILITY_SELECT` khớp 100% với `server/prisma/schema.prisma`, RBAC, `NO_SNAPSHOT`, history, cancel, export CSV chống formula injection.
- Client:
  - `client/src/components/dashboard/security/securityScanUtils.test.js` — Filter/group/duration & kiểm tra không tồn tại CSS var lỗi (`--color-bg-primary`, `--color-accent-primary`, v.v.) hay event socket cũ (`join:project`).
  - `client/src/services/securityScan.service.test.js` — Contract test đầy đủ cho 6 hàm API client.

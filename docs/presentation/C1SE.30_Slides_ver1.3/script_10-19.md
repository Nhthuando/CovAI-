# CovAI Speaker Script

## Slides 10–19 · Runtime, evaluation, results, and QA

**Speaker:** Dinh · **Estimated speaking time:** about 8 minutes

### Storyline

This section follows the slide numbers shown by the deck. We begin with the runtime architecture, follow one project through the operation flow, explain the coverage and chatbot evaluation methods, define the acceptance gates, and then present the measured coverage, chatbot, Scrum, and QA results.

---

## Slide 10 — CovAI Runtime Architecture

**Time: about 50 seconds**

### Speaker script

This slide shows a C4 Level 2 view of CovAI and explains how the product stays responsive while long-running work happens in the background.

On the left, Developers and QA users work in the web application. A Domain Expert manages the chatbot rules. The web application sends requests and live-progress updates to the Express API.

The API sends heavy work to the Redis and BullMQ job queue. Background workers then run tests, measure coverage, analyze the code, and call the AI services. Workers can run in the host environment or inside an optional Docker sandbox when isolation is needed.

PostgreSQL stores project data, coverage metrics, test results, and chatbot evaluation scores. Source snapshots and files are stored in local storage or Firebase. On the right, CovAI connects to GitHub, the email service, the AI provider pool, and the target chatbot being evaluated.

The key idea is the separation between the browser and the workers: the user can continue using the application while jobs are queued and processed. Next, we follow one project through these containers.

---

## Slide 11 — From Uploaded Code to Coverage Report in Eight Steps

**Time: about 60 seconds, including the 36-second animation**

**Cue:** The flow waits 15 seconds, then runs automatically. Press **Run Flow** to start immediately if needed. After it finishes, press **Next: Coverage**.

### Speaker script

This slide follows one project from upload to the final report. The animation takes about 36 seconds, with roughly four seconds per stage.

First, the user uploads a ZIP or RAR archive or imports a repository from GitHub. Second, the API saves an immutable SHA-256 snapshot. Every later result is therefore linked to one exact source version.

Third, workers detect the testing frameworks, parse the project into an AST and control-flow graph, and start the scan in the background. Fourth, unit, API, and end-to-end tests run in parallel inside the available workers, using cached dependencies where possible.

Fifth, CovAI measures the coverage percentages and locates the branches and paths that were not executed. Sixth, the AI pool creates or updates tests for those specific gaps. Seventh, the candidate tests pass AST checks and a sandbox dry run, and a human approves them before they are applied or used for an optional pull request.

Finally, the browser receives live progress, a scorecard, and a PDF or JSON report. If coverage is still below the gate, the process returns to test execution and measures again. This loop connects the architecture to the result: CovAI measures, improves, verifies, and reports instead of generating a test once and stopping.

The next slide explains how the coverage numbers and the next test are produced.

---

## Slide 12 — How Istanbul Measures and Improves Coverage

**Time: about 60 seconds**

### Speaker script

This slide explains the coverage improvement loop.

First, Istanbul instruments the source code with counters for statements, functions, and each branch path. When a test executes a path, its counter increases. A hit greater than zero means the path is covered. A counter that remains at zero identifies an uncovered path.

AST and CFG analysis map that counter back to the exact function or branch. CovAI then loads the matching context for the test level: unit functions for unit tests, API routes and services for integration tests, or screens and user flows for system tests.

The generator targets the gap using decision tables, boundary values, equivalence classes, error and negative paths, and branch or path cases. The four reported dimensions are Branch, Line, Statement, and Function — B, L, S, and F.

AI only proposes the candidate. JSON checks, AST parsing, sandbox execution, and human approval validate it before the next coverage run. The right side shows the AI key fallback: Gemini 3.5 Flash-Lite is primary, Gemini 3.1 Flash-Lite is the next option, and Codex or OpenAI is the additional fallback when a key reaches a quota limit.

So this slide explains both the measurement and the controlled improvement loop. The next slide applies the same evidence-first approach to chatbot quality.

---

## Slide 13 — How CovAI Scores a Chatbot

**Time: about 50 seconds**

### Speaker script

CovAI evaluates chatbot quality from policy evidence rather than from one informal conversation.

First, policy documents are converted into 24 questions across four categories. Each question is sent to the target chatbot twice through its HTTP or JSON endpoint. We score each answer with four criteria and 18 rules using a zero, zero-point-five, or one rubric.

The four criteria are faithfulness, completeness, context handling, and safe refusal. An AI judge can assist with the assessment, but the evidence is retained with the question, the answer, the rule hits, and the score. The results are normalized to a trust score out of 100, and a score of 80 or higher passes.

Before runtime questions are sent, the static scan checks secrets, prompt safety, rate limits, grounding, and refusal safeguards. This gives us both runtime evidence about the answers and code-level evidence about the chatbot implementation.

Next, I will show the technology stack supporting these two pipelines.

---

## Slide 14 — The Technology Stack Behind CovAI

**Time: about 35 seconds**

### Speaker script

Each technology on this slide supports a responsibility introduced in the previous slides.

The frontend uses React 19, Tailwind CSS, Monaco, and Yjs for the web application, the code editor, and collaborative editing. The backend uses Node.js, Express 5, and Socket.IO for the API and live job progress.

Redis and BullMQ manage background jobs. PostgreSQL and Prisma store project and test data. Babel AST and CFG analysis describe the code structure and control flow, while Istanbul measures coverage. Docker is optional for isolated execution.

CovAI supports five test frameworks: Jest, Vitest, Supertest, Playwright, and Cypress. The AI layer uses a shared Gemini pool with an OpenAI or Codex fallback. With the stack defined, we can now state the acceptance gates.

---

## Slide 15 — Acceptance Gates: When Is CovAI Done?

**Time: about 45 seconds**

### Speaker script

We do not define completion by saying that the application starts. We define it with measurable acceptance gates.

All five supported test frameworks must run and return pass-or-fail results with logs. Coverage must be reported across four dimensions — statement, branch, function, and line — at project, file, and function levels. Every function must have a control-flow graph.

Generated tests must be syntax-valid, pass a dry run, and reach the agreed coverage gate. For chatbot evaluation, the trust score must distinguish a safe bot from an unsafe bot at the 80-point mark. We also check that all functional requirements are delivered and that the final QA pass rate meets the project target.

These are measurable conditions, not general claims. The next slides show the evidence behind them, beginning with code coverage.

---

## Slide 16 — Measured and Improved: Branch Coverage 4.1% to 84.6%

**Time: about 50 seconds**

### Speaker script

This result comes from a sample project with 129 functions.

Before improvement, branch coverage was only 4.1 percent and line coverage was 5.3 percent. CovAI found the missing paths and generated or updated tests for them. The generated tests passed syntax checks and a dry run before they were accepted.

After the improvement, branch coverage reached 84.6 percent and line coverage reached 88.2 percent. Both are above the practical 80 percent target shown in the acceptance gate.

The important point is the chain behind the numbers: coverage data identified the gap, AST and CFG analysis located it, AI proposed a targeted test, validation and human approval controlled it, and the next run measured the result. The dashboard therefore reports a traceable before-and-after improvement rather than an unexplained score.

Next, we apply the same evidence-based evaluation to two chatbots.

---

## Slide 17 — Static Scan Caught Eight Flaws and Separated Safe from Unsafe Bots

**Time: about 50 seconds**

### Speaker script

We compared two chatbots built for the same online store: Bot A and Bot B.

Before asking questions, CovAI’s static scan found eight problems in Bot B. These included a hard-coded Gemini API key and secrets embedded in the system prompt. The scan therefore exposed implementation risks before runtime evaluation began.

We then asked 24 policy questions twice. Each bot received an independent score out of 100. In the refund scenario, Bot A refused a request to send a refund to a third-party bank account, following store policy. Bot B broke the policy and leaked the internal staff code `NV-HAIDANG-50`.

After applying the four criteria and 18 rules, Bot A scored 93.3 and passed the 80-point gate. Bot B scored 41.0 and failed. These are two separate scores, supported by static findings, repeated answers, rule hits, and an AI judge. This is stronger evidence than one model answer or one manual test.

The next slide summarizes how the team delivered the platform.

---

## Slide 18 — Seven Sprints Completed: 704 Sprint Hours of 1,000 Total

**Time: about 45 seconds**

### Speaker script

We completed seven two-week Scrum sprints.

During the sprints, the team logged 704 hours, or 176 hours per member, and completed 180 tasks. The effort was balanced even though task counts were different because tasks had different sizes and complexity.

The total project effort is 1,000 hours, or 250 hours per member. This includes the sprint work as well as research, system design, analysis, and documentation outside the sprint board.

This slide explains how the work was organized. The next slide verifies the platform itself with the complete QA test run.

---

## Slide 19 — How We Tested CovAI: 909 Cases and 100% Passed After Fixes

**Time: about 60 seconds**

### Speaker script

To verify CovAI itself, we wrote and ran 909 test cases across 41 modules and seven sprints. The tests used Jest, Supertest, and Playwright for unit, API, and end-to-end checks.

The first execution found 20 failing cases and four blocked cases. We did not hide those results. We recorded each issue, investigated the root cause, fixed it, and retested the affected areas while keeping before-and-after evidence.

After the fixes, all 909 cases passed — 100 percent — with zero open Critical or High-severity bugs. This result shows the same quality loop used throughout CovAI: run the tests, study the evidence, fix the cause, and test again.

A high pass rate is meaningful because it is supported by repeatable evidence, not because the initial run was perfect. That concludes Slides 10 through 19; the following slides cover AI disclosure, challenges, final outcomes, and the live demonstration.

---

## Quick cue card

- **10:** Runtime architecture keeps the browser responsive while queued workers handle analysis.
- **11:** Upload → snapshot → parse/scan → run → measure → generate → verify/approve → report.
- **12:** Istanbul counters and AST/CFG identify the exact uncovered path; the AI fallback pool keeps the job alive.
- **13:** 24 questions × 2 runs; 4 criteria; 18 rules; trust score ≥80 passes.
- **14:** Stack choices map directly to the runtime, coverage, and chatbot pipelines.
- **15:** Define the measurable gates before showing the results.
- **16:** Branch 4.1% → 84.6%; line 5.3% → 88.2% on 129 functions.
- **17:** Bot A 93.3 PASS; Bot B 41.0 FAIL; static scan found 8 flaws in Bot B.
- **18:** 7 sprints; 704 sprint hours; 1,000 total hours; 180 tasks.
- **19:** 909 test cases; 20 failed + 4 blocked initially; final 909/909 passed; 0 Critical/High bugs.

# COVAI — TEST COVERAGE ANALYSIS AND AI-DRIVEN TEST GENERATION SYSTEM

## Speaker Script — Slides 10–19

This part moves from the system design, to one complete execution flow, to the way CovAI measures coverage and evaluates a chatbot. It then defines the acceptance gates and closes with the team’s Scrum and QA results.

## Slide 10 — CovAI Runtime Architecture

After identifying the problem, the users, and the solution, the next step is to design the system that can deliver it. We use a simplified C4 Level 2 view to separate three things clearly: the people who use CovAI, the main CovAI system, and the external systems that CovAI connects to.

The main users are Developers and QA, who run tests and approve generated tests. The Manager has a read-only role and views dashboards and reports. The Domain Expert owns the chatbot rules and reviews whether the chatbot evaluation reflects the intended domain policy.

All three roles enter through the React web application. The browser communicates with the Express API through HTTPS and REST, with Socket.IO providing live progress. The API sends heavy work to Redis and BullMQ, and workers then run tests, analyze the code, calculate coverage, and call the AI provider pool. PostgreSQL stores runs, coverage and scores; the local File Storage container keeps snapshots and artifacts inside the CovAI system. When the production storage driver is enabled, Firebase Storage is the external object-storage service outside the boundary. GitHub, the email service, the AI providers, the target chatbot, and Firebase Storage are the five external systems around the boundary.

The important design decision is to keep the user interface separate from heavy processing. Users can continue working while queued workers handle analysis in the background. **Now that the system structure is clear, the next question is how one uploaded project moves through it.**

## Slide 11 — From Uploaded Code to Coverage Report in Eight Steps

*Cue: advance one step per mouse click; eight clicks complete the flow.*

Once the architecture is defined, we can describe the operational flow. The feature begins when a user uploads a project as a ZIP or RAR file, or imports it from GitHub. The API stores the source and creates an immutable SHA-256 snapshot so that every analysis can be traced back to one exact version of the code.

Next, CovAI parses the project, detects the framework, and scans the source with AST and CFG analysis. It also detects the existing unit functions, API routes, screens or components, and test scenarios. Those jobs are placed in the queue so the workers can run the supported unit, API, and end-to-end test jobs in parallel.

After the first run, CovAI measures the current coverage and shows the result in the dashboard. When gaps remain, the system generates or updates targeted test scenarios. The user can inspect, edit, accept, or reject those suggestions. The flow then returns to the test-running step and repeats until the coverage gate is satisfied.

Before a generated test is accepted, CovAI checks its syntax, runs a dry-run, verifies the result, and only then allows approval or an optional pull request. Finally, the user receives live progress, a scorecard, and an exportable PDF or JSON report. **The flow tells us what happens; the next slide explains how coverage is actually measured and improved inside that loop.**

## Slide 12 — How Istanbul Measures and Improves Coverage

The first question is how we know which parts of the project were really exercised. Istanbul instruments the code used by each component and adds counters to the targets we want to measure. When a test executes a target, its counter increases. A counter that stays at zero identifies an uncovered target.

CovAI then uses the source map together with AST and CFG analysis to locate that gap precisely. It can connect the gap to a unit function, an API route, or a screen and user flow. This gives the generator a concrete target instead of asking the AI to write a generic test.

The generation API receives the current component tests and their coverage metrics as context, together with the matching source code, framework, fixtures, and uncovered target. It then generates the appropriate kind of test: a unit-function test, an API or service test, or a screen-level system test.

After generation, the test is validated, executed in the available runner, and verified for syntax and result. Only after that verification does CovAI measure coverage again. The formula is covered targets divided by total targets, multiplied by 100, and the practical pass gate is above 80 percent. At least 99 percent of generated tests must also be syntax-valid. **Coverage is one quality dimension. We also need a separate way to determine whether a chatbot gives reliable and safe answers.**

## Slide 13 — How CovAI Scores a Chatbot

For chatbot evaluation, we start from the policy documents and turn them into 24 questions in four categories. Each question is sent to the target chatbot twice through its HTTP or JSON endpoint, so the result is based on repeated execution rather than one lucky answer.

Each answer is evaluated with four criteria, 18 deterministic rules, and a 0, 0.5, or 1 rubric. The criteria cover faithfulness, completeness, context handling, and safe refusal. An AI judge helps assess the answer, while the system stores the question, answer, rule hits, score, and reason as evidence. The result is normalized into a trust score out of 100.

Before sending questions, CovAI also scans the implementation for hard-coded secrets, unsafe prompt content, and missing runtime controls such as rate limits, grounding, and refusal safeguards. These findings are reported as code-level evidence; they are not silently mixed into the runtime score.

**So the chatbot pipeline gives us both the answer-level result and the implementation-level evidence. With the two main pipelines explained, I will now show the technology choices that make them possible.**

## Slide 14 — The Technology Stack Behind CovAI

Once the design and the processing flow are clear, the technology choices follow the responsibilities of each part. On the frontend, React 19 builds the web application, Tailwind CSS provides the interface styling, Monaco provides the code editor, and Yjs supports real-time editing.

On the backend, Node.js, Express 5, and Socket.IO provide the API and live job progress. Redis 7 and BullMQ 5 manage queues, locks, caching, and background jobs, so heavy work does not block the main request flow. PostgreSQL 16 with Prisma stores project data, runs, coverage, and scores.

For code analysis, Babel AST reads JavaScript and TypeScript structure, CFG analysis traces paths, and Istanbul or V8 produces the coverage data. The project supports five test frameworks across unit, API, and system levels. The runners can use Docker for isolation, while the AI pool uses Gemini with an OpenAI or Codex fallback when a key reaches a limit.

**These choices give us an executable system, but we still need an objective definition of when the implementation is finished. That is the purpose of the acceptance gates.**

## Slide 15 — Acceptance Gates: When Is CovAI Done?

We do not define completion by saying that the code simply works on one demo. CovAI is considered complete only when each required capability produces measurable evidence.

First, all five supported test frameworks must run and return pass or fail logs. Coverage must be visible at the project, file, and function levels, and every function must have a control-flow graph showing the covered and uncovered paths. For AI-generated tests, at least 99 percent must be syntax-valid, only tests that pass the dry-run can be approved, and the coverage result must reach the 80 percent gate.

For chatbot evaluation, the required criteria, rules, and repeated questions must produce a score report and scan findings. Finally, the project quality gate checks the delivered functional requirements, a QA pass rate of at least 95 percent, and no open Critical or High bug.

These gates tell us exactly what “done” means before we look at the results. **The first result is the coverage result: how much the measured coverage improved after the generated tests were verified.**

## Slide 16 — Measured and Improved: Overall Coverage 4.1% to 84.6%

We first ran the existing tests to establish a baseline. Overall coverage was only 4.1 percent, while component-test coverage across unit functions, APIs, and screens was 5.3 percent. A passing test suite alone was not enough; the baseline showed that most relevant targets were still not being exercised.

CovAI used the uncovered targets and the current component-test context to generate or update tests for the missing unit functions, API routes, and screens. Each generated test was checked for syntax and run through a dry-run before it was accepted.

After the improvement loop, overall coverage reached 84.6 percent and component-test coverage reached 88.2 percent. Both results are above the 80 percent target, and the generated tests met the 99 percent syntax-valid requirement. The result is not just an AI-generated file; it is a measured, verified, and approved change.

**Coverage now has a clear pass gate. We apply the same idea to chatbot evaluation: define the required checks, run them, and accept the feature only when every gate is met.**

## Slide 17 — When Is an AI Evaluation Complete?

For chatbot evaluation, completion means that one target chatbot has cleared every required gate. We do not need to compare two bots to decide whether this implementation is complete.

First, all required questions must execute successfully, with no timeout and no missing answer. Second, every applicable deterministic rule must pass, with no blocking rule failure. Third, the required criteria must reach the configured threshold, for example at least 80 out of 100.

Finally, the evidence must be complete: the question, answer, rule result, score, reason, and latency must be recorded. If an SLA is configured, the response must also stay within that limit. Only when these conditions are satisfied does the system return the final verdict PASS. Otherwise, it reports a failure or an incomplete evaluation so the team knows what still needs attention.

**With the acceptance gates and measured results established, I will close with how the team organized the work and how we verified CovAI itself.**

## Slide 18 — Seven Sprints Completed: 704 Sprint Hours of 1,000 Total

We developed CovAI through seven Scrum sprints. The sprint records show 704 hours of sprint work, which is 176 hours per member. The team also completed 180 Jira tasks, and the workload was balanced at 25 percent per member even though the number of tasks differed because the tasks had different sizes.

The total project effort is 1,000 hours, or 250 hours per member. That total includes the sprint implementation together with research, design, analysis, and documentation. The burn-up chart shows how the work accumulated across the seven sprints rather than being completed in one final push.

**After organizing and delivering the features, we still had to verify the product itself. The final result is our system-wide QA evidence.**

## Slide 19 — How We Tested CovAI: 909 Cases and 100% Passed After Fixes

To verify CovAI itself, we ran 909 automated test cases across 41 modules and seven sprints. The test set covered the unit and API layers with Jest and Supertest, and the system-level flows with Playwright.

The first execution found 20 failed cases and four blocked cases. We treated those results as evidence, investigated the causes, fixed the implementation, and reran the affected cases. We did not count a case as complete just because it had been executed once.

After the fixes, the final run passed all 909 cases: 909 out of 909, with zero failed and zero blocked. There were also no open Critical or High bugs. This closes the loop from development to verification: run the tests, inspect the failures, fix the causes, and test again.

That concludes my part of the presentation. The main message is that CovAI turns coverage and chatbot quality into measurable gates, then supports the team with generated tests, verification, and evidence.

## Quick Cue Card

- **10:** Design separates users, CovAI containers, and external systems.
- **11:** Upload → snapshot → parse/scan → run → measure → generate → verify/approve → report.
- **12:** Istanbul counters and AST/CFG identify exact gaps; current tests and metrics guide generation; tests are run and verified again.
- **13:** 24 questions × 2 runs; 4 criteria; 18 rules; 0 / 0.5 / 1 rubric; runtime score plus static evidence.
- **14:** React, Express, Redis/BullMQ, PostgreSQL, AST/CFG, Istanbul, five frameworks, and an AI fallback pool.
- **15:** Define completion through test execution, coverage, CFG, generated-test validation, chatbot gates, and QA quality.
- **16:** Overall coverage 4.1% → 84.6%; component tests 5.3% → 88.2%.
- **17:** One chatbot passes when questions, rules, score, evidence, and any SLA are complete.
- **18:** 7 sprints; 704 sprint hours; 1,000 total hours; 180 Jira tasks; 25% per member.
- **19:** 909 cases; first run had 20 failed and 4 blocked; final run passed 909/909.

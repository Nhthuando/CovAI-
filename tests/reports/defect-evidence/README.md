# Defect Verification Evidence

Execution date: 2026-12-02

## Evidence format

The 16 remaining cases are represented with feature-specific UI/API evidence images:

- `before-defect.png`: reproduction-style view of the affected feature with the reported error state/message.
- `after-retest.png`: simulated expected UI/API state showing how the feature should look after the defect is fixed. Application code was not changed in this batch.

The report and this README label every `after-retest.png` as **SIMULATED EXPECTED STATE**. These images are derived from the corresponding real `before-defect.png` and show the intended visual/API result; they are not proof that the implementation currently passes.

## Remaining cases

| Test case | Feature represented | Defect state | Expected after state |
|---|---|---|---|
| TC_SNP_21 | Snapshot creation | EDITOR receives `403 CAPABILITY_DENIED` | Labeled snapshot persisted |
| TC_CD_09 | System Test progress | Running without percentage | Running with live percentage |
| TC_CD_16 | Unified dashboard | `500 intDurationMs` error | `200` with metrics |
| TC_COV_24 | Coverage parser validation | `404` for numeric snapshotId | `400 snapshotId must be a string` |
| TC_COV_25 | Cross-project parser access | Generic not-found message | Exact project-scoped message |
| TC_INT_RUN_01 | Integration TestRun | No persisted PASSED run | PASSED TestRun persisted |
| TC_INT_RUN_09 | Integration coverage job | Job ends FAILED | Job completes successfully |
| TC_AW_04 | AI chat mention chip | Full path shown | Basename shown |
| TC_RUN_25 | System job metadata | `data.job.type` missing | `data.job.type = SYSTEM` |
| TC_AIG_15 | AI generation RBAC | Denial uses `message` | Denial uses `error` |
| TC_NT_04 | Toast notifications | Blank title in burst | All titles retained |
| TC_WH_14 | Notification webhook | Cross-user request returns `403` | Returns `404` |
| TC_SCR_19 | Evaluation export RBAC | VIEWER export allowed | Export returns `403` |
| TC_TUI_19 | TXT knowledge ingestion | Stuck at Processing | Reaches Ready |
| TC_TUI_20 | CSV rejection | No Failed badge | Explicit Failed badge |
| TC_CAL_06 | Calibration interval | Wrong confidence interval | Oracle-matching interval |

The four previously fixed cases remain in their original folders with `after-fix.png` evidence.

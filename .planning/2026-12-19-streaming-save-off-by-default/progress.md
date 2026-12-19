# Progress Log

Use this file as the chronological record of work performed, files changed, validation results, and errors.

## Session: 2026-12-19

### Phase 1: Semantics & Inventory

- **Status:** in_progress
- **Started:** 2026-12-19
- Actions taken:
  - User selected option 1 from the prior pro/con analysis (streaming off by default, batch on by default), judged without regard to backward compatibility, and asked for a planning-with-files plan.
  - Recovery probe (`resolve-plan-dir.sh --check-ambiguity`) reported `PWF_PLAN_AMBIGUOUS_V1` because two completed plans exist; verified both prior plans are 6/6 complete via `set-active-plan.sh --list`, then created this task-specific plan with `init-session.sh "Streaming save off by default"` → `PLAN_ID=2026-12-19-streaming-save-off-by-default` (now the active pointer). Prior plans untouched.
  - Inventoried current save-default behavior on the merged codebase (base `51d85e5`, PR #4): single global resolver in `src/breezeClient.ts`; session start resolution/rejection/writer choice in `src/speechSessions.ts`; bridge pass-through and page checkbox (`checked` by default) in `src/browserBridge.ts` / `web/streaming.html`; examples-client opt-out flag and `after` validation in `examples/streaming-client.ts`; MCP tool descriptions in `src/server.ts`; batch surfaces that must not change (`generateSpeech`, job submits, `designVoice`, `breeze-speak`). Full inventory with file:line references is in `findings.md`.
  - Identified affected tests: resolver matrix in `test/save-output.test.ts`, default-session assertions in `test/speech-sessions.test.ts`, bridge save-on/save-off scenarios in `test/browser-bridge.test.ts`, and example-client `Saved:` assertions in `test/e2e-speech-sessions.ts` (lines 78/96).
  - Wrote the 6-phase implementation plan in `task_plan.md`. No feature code was changed in this session.
- Files created/modified:
  - `.planning/2026-12-19-streaming-save-off-by-default/task_plan.md` (created, filled)
  - `.planning/2026-12-19-streaming-save-off-by-default/findings.md` (created, filled)
  - `.planning/2026-12-19-streaming-save-off-by-default/progress.md` (created, this log)
  - `.planning/.active_plan` (updated by init-session.sh)

## Test Results

| Test | Input | Expected | Actual | Status |
|------|-------|----------|--------|--------|
| Plan format validation | `check-complete.sh --validate <new plan>/task_plan.md` | Valid native format | `Plan format valid (6 phases)`, exit 0 | passed |
| Plan status report | `check-complete.sh --phase-counts <new plan>/task_plan.md` | `6 0` (six phases, none complete) | `6 0`; advisory: Phase 1 in progress, 5 pending | passed |
| Prior plans preserved | `set-active-plan.sh --list` | Both prior plans still 6/6 complete | Verified at creation: save-output-toggle and websocket plans both 6/6 | passed |

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|
| 2026-12-19 | `resolve-plan-dir.sh --check-ambiguity` printed `PWF_PLAN_AMBIGUOUS_V1` | 1 | Created a fresh task-specific plan via `init-session.sh`, which sets `.active_plan`; the printed `PLAN_ID` pins this task. |
| 2026-12-19 | `findings.md` write landed in the previous plan's findings (old plan overwritten, new plan left with template stub) | 1 | Copied the intended content to the new plan's `findings.md`, restored the old plan's file from git HEAD, verified both files and a clean status apart from `.active_plan` + the new plan dir. |

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | Phase 1 of the streaming-save-off-by-default plan; inventory done, semantics decisions pending |
| Where am I going? | Phases 2–3 (resolver + surfaces), 4 (tests), 5 (docs), 6 (verification/delivery) |
| What's the goal? | Streaming sessions save off by default; batch tools keep saving on; explicit overrides work everywhere |
| What have I learned? | One global resolver feeds both surfaces today; session snapshot/bridge/examples already plumb `saveOutput`, so the change is defaults + wording + client flag inversion, not new plumbing. See findings.md |
| What have I done? | Created and filled this plan; no feature code changed |

---

*Update this file after completing a phase, running validation, or encountering an error.*

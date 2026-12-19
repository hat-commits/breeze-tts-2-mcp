# Progress Log

Use this file as the chronological record of work performed, files changed, validation results, and errors.

## Session: 2026-12-19

### Phase 1: Decisions & Confirmation

- **Status:** in_progress
- **Started:** 2026-12-19
- Actions taken:
  - User asked for a static, read-only review of the repository (bugs, risky code, missing tests, docs gaps, DX) — delivered as a ranked list of 14 items; no files were changed during the review.
  - User directed: fix via a planning-with-files plan, excluding items 2, 5, 9, 12; item 6 resolved by dropping the CLI flags rather than persisting job state.
  - Verified key evidence against current `main` (`170eab7`): chain-poisoning sites (`speech.ts` playback FIFO/lock, `breezeWebSocket.ts` waiters/sendChain, `speechSessions.ts` enqueueCommand, `browserBridge.ts` commandChain), listener-failure cascade (`speechSessions.ts` acceptAudio → `failSession`), `isError` present only on the 6 session tools in `src/server.ts`, CLI `--background`/`--jobs` references (`src/cli.ts`, `README.md:219`, `skill/SKILL.md:32`), `splitIntoChunks` overflow (`src/split.ts:115`), inline cast design with no cache (`src/server.ts:836-866`), silent server-arg fallthrough (`main()`), and the test-suite layout (6 hermetic suites unwired; 6 engine/manual scripts; `saveVoice`/`speakGuide`/auth-failure/session-limit coverage absent). Full inventory in `findings.md`.
  - Created this plan (9 phases) via `init-session.sh "Post-review hardening fixes"` → `PLAN_ID=2026-12-19-post-review-hardening-fixes`. Prior completed plan (`2026-12-19-streaming-save-off-by-default`, merged via PR #5) left untouched. No feature code changed in this session.
- Files created/modified:
  - `.planning/2026-12-19-post-review-hardening-fixes/task_plan.md` (created, filled)
  - `.planning/2026-12-19-post-review-hardening-fixes/findings.md` (created, filled)
  - `.planning/2026-12-19-post-review-hardening-fixes/progress.md` (created, this log)
  - `.planning/.active_plan` (updated by init-session.sh)

## Test Results

| Test | Input | Expected | Actual | Status |
|------|-------|----------|--------|--------|
| Plan format validation | `check-complete.sh --validate <new plan>/task_plan.md` | Valid native format | `Plan format valid (9 phases)`, exit 0 | passed |
| Plan status report | `check-complete.sh --phase-counts <new plan>/task_plan.md` | `9 0` (nine phases, none complete) | `9 0`; advisory: Phase 1 in progress, 8 pending | passed |
| Review was read-only | `git status` during review | No file changes | Reviewed `main` at `170eab7` statically; tree clean at plan creation aside from new plan files | passed |

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | Phase 1 of the post-review-hardening plan; inventory done, seven semantics decisions pending user confirmation |
| Where am I going? | Phases 2–9: chain hardening, isError, CLI cleanup, text cap, cast cache, fail-fast args, test infra/CI, docs/packaging |
| What's the goal? | Fix review items 1, 3, 4, 6 (drop flags), 7, 8, 10, 11, 13, 14; items 2, 5, 9, 12 explicitly excluded |
| What have I learned? | One systemic async pattern (poisonable promise chains + orphaned waiters) accounts for the crash/hang risks; tests exist but are unwired and partly engine-bound; CLI job flags never worked cross-process. See findings.md |
| What have I done? | Delivered the ranked review; created and filled this plan; no feature code changed |

---

*Update this file after completing a phase, running validation, or encountering an error.*

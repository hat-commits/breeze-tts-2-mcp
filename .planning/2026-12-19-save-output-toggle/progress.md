# Progress Log

Use this file as the chronological record of work performed, files changed, validation results, and errors.

## Session: 2026-12-19

### Phase 1: Naming & Scope Decisions

- **Status:** in_progress
- **Started:** 2026-12-19
- Actions taken:
  - Resolved the previous active plan (`2026-12-19-websocket-and-streaming-mcp-plan`, complete 6/6 after ticking its Phase 1 boxes in commit `fdc47e8`) and created this new plan via `init-session.sh "Save output toggle"` → `PLAN_ID=2026-12-19-save-output-toggle`; `.planning/.active_plan` now points here.
  - Inventoried every output-saving path in the codebase: `generateSpeech()` unconditional WAV/transcript/per-piece writes (`src/breezeClient.ts`), `StreamingWavWriter` session files (`src/streamingWav.ts`, `src/speechSessions.ts`), browser-bridge `fileAvailable` reporting, `breeze-speak` CLI, examples streaming client, bootstrap/cast-design voice registration (in-memory, unaffected), and the result/reporting paths that assume `wavPath` exists. Full inventory with file:line references is in `findings.md`.
  - Drafted naming candidates (SAVE_OUTPUT recommended; SAVE_AUDIO, PERSIST_OUTPUT, RETAIN_FILES, WRITE_FILES, KEEP_OUTPUT compared) in `findings.md` for the user's Phase 1 decision.
  - Wrote the 6-phase implementation plan in `task_plan.md` (decisions → core plumbing → MCP/CLI → sessions/browser → tests → docs). No feature code was changed in this session.
- Files created/modified:
  - `.planning/2026-12-19-save-output-toggle/task_plan.md` (created, filled)
  - `.planning/2026-12-19-save-output-toggle/findings.md` (created, filled)
  - `.planning/2026-12-19-save-output-toggle/progress.md` (created, this log)
  - `.planning/.active_plan` (updated by init-session.sh)

## Test Results

| Test | Input | Expected | Actual | Status |
|------|-------|----------|--------|--------|
| Plan format validation | `check-complete.sh --validate <new plan>/task_plan.md` | Valid native format | `Plan format valid (6 phases)`, exit 0 | passed |
| Plan status report | `check-complete.sh --phase-counts <new plan>/task_plan.md` | `6 0` (six phases, none complete) | `6 0`; advisory reports Phase 1 in progress, 5 pending | passed |
| Previous plan preserved | `check-complete.sh --phase-counts` on `2026-12-19-websocket-and-streaming-mcp-plan` | Still `6 6` | `6 6` | passed |

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | Phase 1 (decisions) of the save-output-toggle plan; discovery and plan-writing done, waiting on user decisions |
| Where am I going? | Phase 2 core plumbing, then MCP/CLI, sessions/browser, tests, docs |
| What's the goal? | Global env + per-call + CLI opt-out from saving generated output files (default remains save-on) |
| What have I learned? | Saving is unconditional in `generateSpeech()` and `StreamingWavWriter`; non-streaming playback needs a file today (raw-PCM playback machinery exists to reuse); several result handlers treat missing `wavPath` as failure. See findings.md |
| What have I done? | Created and filled this plan (task_plan/findings/progress); no feature code changed |

---

*Update this file after completing a phase, running validation, or encountering an error.*

# Progress Log

Use this file as the chronological record of work performed, files changed, validation results, and errors.

## Session: 2026-12-19

### Phase 1: Semantics & Inventory

- **Status:** complete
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

### Phase 2: Core Resolver + Session Manager Default

- **Status:** complete
- Actions taken:
  - User confirmed all three recommendations (env master override; examples-client `--save-output` opt-in with `--no-save-output` removed; browser checkbox explicit true/false). Phase 1 closed in task_plan.md/findings.md.
  - `src/breezeClient.ts`: added `SaveSurface` (`"batch" | "streaming"`), `saveOutputEnvOverride()` (recognized truthy/falsy only, else `undefined`), surface-aware `saveOutputDefault(surface = "batch")` / `resolveSaveOutput(explicit, surface = "batch")`; precedence per-call > env > surface. `generateSpeech` resolves as `"batch"`; options comment updated.
  - `src/speech.ts`: both job-submit resolutions pinned to `"batch"`; interface comments updated.
  - `src/server.ts`: `designVoice` resolved value pinned to `"batch"` (feeds save note + generateSpeech).
  - `src/speechSessions.ts`: session start resolves as `"streaming"`; `after`+save-off rejection message now names the streaming default and the `saveOutput: true` / `BREEZE_TTS_SAVE_OUTPUT=1` remedies; options comment updated.
  - Build initially failed (`tsc: not found` — `node_modules` absent from the checkout snapshot); after `npm install`, build exit 0.

### Phase 3: Streaming Surfaces (MCP, Browser, Examples Client)

- **Status:** complete
- Actions taken:
  - `src/server.ts`: `startSpeechSession` description + `saveOutput` param now state the streaming save-off default and remedies; `speak`/`speakScript`/`designVoice` param help switched to "batch default" wording. End/cancel wording verified unchanged.
  - `web/streaming.html`: save checkbox unchecked by default (page already sends the checkbox state explicitly, matching the confirmed semantics); intro sentence updated.
  - `src/browserBridge.ts`: no change — pass-through already reports the resolved `saveOutput`; verified by tests in Phase 4.
  - `examples/streaming-client.ts`: `--no-save-output` replaced by opt-in `--save-output` (definition, help, `startArgs` wiring); `--playback after` early validation now triggers on the default-off path (skipped when `--save-output`, `--ephemeral-after-playback`, or a truthy `BREEZE_TTS_SAVE_OUTPUT` is present); `--no-play` help no longer implies saving; ephemeral server-flag forwarding unchanged.

### Phase 4: Tests

- **Status:** complete
- Actions taken:
  - `test/save-output.test.ts`: resolver matrix extended with surface cases (unset/empty/invalid → batch true / streaming false; falsy env → both false; truthy env → both true; per-call wins on both surfaces). Batch CLI scenarios unchanged.
  - `test/speech-sessions.test.ts`: artifact scenario now explicit `saveOutput: true`; added default-omitted save-off session, default-omitted `after` rejection, and env `=1` forcing-streaming-on scenarios; explicit-off/env-off/ephemeral scenarios kept.
  - `test/browser-bridge.test.ts`: save-on scenario explicit `saveOutput: true`; save-off scenario omits the flag (new default) asserting `started.saveOutput=false` / `fileAvailable=false`; page checkbox-unchecked assertion; deterministic env save/clear/restore.
  - `test/e2e-speech-sessions.ts`: MCP start explicit `saveOutput: true`; example client run with `--save-output` for the Saved assertion, plus a default run asserting "Not saved".
  - Suites run: build exit 0; `SAVE_OUTPUT_OK`, `SPEECH_SESSIONS_OK`, `STREAMING_WAV_OK`, `BROWSER_BRIDGE_OK`, `BREEZE_WEBSOCKET_OK`, `LOCK_TEST_OK`, `MCP_SPEECH_SESSION_E2E_OK`, `E2E_OK` (e2e.ts Breeze-unreachable bootstrap noise is expected without an engine).

### Phase 5: Documentation

- **Status:** complete
- Actions taken:
  - `README.md`: env row rewritten (recognized values override both surfaces; unset → batch on / streaming off); tools-table rows for start/end/cancel sessions; MCP streaming intro (finalize/path/`after` wording); browser section (checkbox-gated WAV, new default paragraph); examples-client paragraph (`--save-output` opt-in); `breeze-speak` note (batch default unchanged callout).
  - `skill/SKILL.md`: generated-files parenthetical now distinguishes batch-on vs streaming-off defaults.
  - Batch tool descriptions in `src/server.ts` verified/adjusted in Phase 3.

### Phase 6: Verification & Delivery

- **Status:** complete
- Actions taken:
  - Call-site audit: batch — `generateSpeech` (breezeClient.ts:215), `designVoice` (server.ts:532), speech-job submits (speech.ts:489/546); streaming — session start only (speechSessions.ts:114). The `"batch"` parameter default keeps any missed site save-on.
  - Final verification: `npm run build` exit 0, `npm run bundle` exit 0, `SAVE_OUTPUT_OK` / `SPEECH_SESSIONS_OK` / `BROWSER_BRIDGE_OK` re-run green, `git diff --check` clean. Live-engine verification deferred (no Breeze engine in this environment).
  - Plan closed out; implementation committed on the working branch (PR on user request).

## Test Results

| Test | Input | Expected | Actual | Status |
|------|-------|----------|--------|--------|
| Plan format validation | `check-complete.sh --validate <new plan>/task_plan.md` | Valid native format | `Plan format valid (6 phases)`, exit 0 | passed |
| Plan status report | `check-complete.sh --phase-counts <new plan>/task_plan.md` | `6 0` (six phases, none complete) | `6 0`; advisory: Phase 1 in progress, 5 pending | passed |
| Prior plans preserved | `set-active-plan.sh --list` | Both prior plans still 6/6 complete | Verified at creation: save-output-toggle and websocket plans both 6/6 | passed |
| Resolver surface matrix + batch CLI | `npx tsx test/save-output.test.ts` (after build) | `SAVE_OUTPUT_OK` | `SAVE_OUTPUT_OK`, exit 0 | passed |
| Speech sessions vs new defaults | `npx tsx test/speech-sessions.test.ts` | `SPEECH_SESSIONS_OK` | `SPEECH_SESSIONS_OK`, exit 0 | passed |
| Browser bridge vs new defaults | `npm run test:browser` | `BROWSER_BRIDGE_OK` | `BROWSER_BRIDGE_OK`, exit 0 | passed |
| streaming-wav / breeze-websocket / playback-lock | `npx tsx test/{streaming-wav,breeze-websocket,playback-lock}*.ts` | OK markers | `STREAMING_WAV_OK` / `BREEZE_WEBSOCKET_OK` / `LOCK_TEST_OK` | passed |
| Mocked MCP session e2e | `npx tsx test/e2e-speech-sessions.ts` | `MCP_SPEECH_SESSION_E2E_OK` | `MCP_SPEECH_SESSION_E2E_OK`, exit 0 | passed |
| Batch e2e | `npm run test:e2e` | `E2E_OK` (Breeze-unreachable bootstrap noise expected) | `E2E_OK`, exit 0 | passed |
| Build + bundle + diff check | `npm run build`, `npm run bundle`, `git diff --check` | exit 0 / clean | all exit 0 / clean (final re-run) | passed |
| Live-engine verification | real Breeze engine/GPU | streamed + saved sessions behave per new defaults | Not run: no engine in sandbox | deferred |

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|
| 2026-12-19 | `resolve-plan-dir.sh --check-ambiguity` printed `PWF_PLAN_AMBIGUOUS_V1` | 1 | Created a fresh task-specific plan via `init-session.sh`, which sets `.active_plan`; the printed `PLAN_ID` pins this task. |
| 2026-12-19 | `findings.md` write landed in the previous plan's findings (old plan overwritten, new plan left with template stub) | 1 | Copied the intended content to the new plan's `findings.md`, restored the old plan's file from git HEAD, verified both files and a clean status apart from `.active_plan` + the new plan dir. |
| 2026-12-19 | `npm run build` failed: `tsc: not found` (`node_modules` absent from checkout snapshot) | 1 | `npm install --no-audit --no-fund`; build then exit 0. |
| 2026-12-19 | README replacement script asserted (count 0) on wrapped-line fragments, twice | 1-2 | No write occurred either time (assert-before-write); inspected exact lines with sed/grep and retried with exact wrapped fragments. |

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | All 6 phases complete; option 1 implemented and verified, ready for user review/PR |
| Where am I going? | User review; PR on request; live-engine verification when an engine is available |
| What's the goal? | Streaming sessions save off by default; batch tools keep saving on; explicit overrides work everywhere |
| What have I learned? | The resolver is the single choke point: a surface parameter (`batch`/`streaming`) at 5 call sites flips only streaming; bridge/page/examples plumbing already existed. See findings.md |
| What have I done? | Implemented option 1 end-to-end (resolver, MCP/browser/examples surfaces, tests, README/skill docs), all suites green, committed on the working branch |

---

*Update this file after completing a phase, running validation, or encountering an error.*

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

### Phases 2–6: Implementation, Tests & Docs

- **Status:** complete
- **Started:** 2026-12-19
- User decisions (2026-12-19): naming triplet `BREEZE_TTS_SAVE_OUTPUT` / `saveOutput` / `--no-save-output`; true no-disk PCM piping for non-streaming playback; sessions `playbackMode:"after"` + save-off rejected at start with a command-line bypass (`--ephemeral-after-playback`: server launch flag, streaming-client flag, per-call `ephemeralAfterPlayback`) that writes an ephemeral temp file, prints each such generation to the console, plays it, then deletes it; full scope.
- Phase 2: `saveOutputDefault()`/`resolveSaveOutput()` in `src/breezeClient.ts` (per-call > env > on; invalid env falls back to on); `generateSpeech()` writes nothing when off (`wavPath` optional, no transcript/pieces/manifest); `queuePcmPlayback()`/`playPcmBuffer()` in `src/speech.ts` pipe PCM via the existing raw-PCM player path with an explicit skipped note for file-only players; flag threaded through `SpeechRequest`/`SpeechJob`/`PiecesSubmission` captured at submit time.
- Phase 3: `saveOutput` on `speak`, `speakScript`, `designVoice` (sample WAV only; voice registration unaffected); result/reporting paths distinguish failure from not-saved (`savedNote()`, CLI line, `describeSpeechJobs` “(not saved)”); `speakScript` save-off drops retake artifacts and says so; `breeze-speak --no-save-output` / `--save-output`.
- Phase 4: `SessionAudioWriter` abstraction + `DiscardWavWriter` sink (same byte limit/sample rules, retains nothing); `startSpeechSession` gains `saveOutput`/`ephemeralAfterPlayback` with start-time rejection for `after`+save-off without bypass; ephemeral generations print one console line each, play from the temp file, then delete it (also on cancel); snapshot gained `saveOutput`/`ephemeralAfterPlayback`; browser bridge passes the flags through and reports `fileAvailable:false` when off; browser page gained a save checkbox; examples client gained `--no-save-output` / `--ephemeral-after-playback` (also forwards the server launch flag); server launch accepts `--ephemeral-after-playback`.
- Phase 5: new `test/save-output.test.ts` (env resolver matrix, stubbed-fetch `generateSpeech` save on/off/pieces, in-memory playback capture, real CLI subprocess scenarios incl. `--save-output` overriding env off); extended `test/speech-sessions.test.ts` (after+save-off rejection, save-off streaming with playback and no files, env-default + per-call override, ephemeral bypass incl. console line and temp deletion), `test/streaming-wav.test.ts` (discard sink), `test/browser-bridge.test.ts` (save-off session: live audio, `fileAvailable:false`). `test/directives.ts` updated for optional `wavPath` (`!` assertions; live-engine test).
- Phase 6: README env-table row + streaming/CLI paragraphs; `skill/SKILL.md` generated-files/retake notes; full-diff audit for remaining `wavPath` assumptions.
- Files created/modified: `src/breezeClient.ts`, `src/streamingWav.ts`, `src/speech.ts`, `src/speechSessions.ts`, `src/browserBridge.ts`, `src/server.ts`, `src/cli.ts`, `examples/streaming-client.ts`, `web/streaming.html`, `README.md`, `skill/SKILL.md`, `test/save-output.test.ts` (new), `test/speech-sessions.test.ts`, `test/streaming-wav.test.ts`, `test/browser-bridge.test.ts`, `test/directives.ts`, plus this plan's files.

## Test Results

| Test | Input | Expected | Actual | Status |
|------|-------|----------|--------|--------|
| Plan format validation | `check-complete.sh --validate <new plan>/task_plan.md` | Valid native format | `Plan format valid (6 phases)`, exit 0 | passed |
| Plan status report | `check-complete.sh --phase-counts <new plan>/task_plan.md` | `6 0` (six phases, none complete) | `6 0`; advisory reports Phase 1 in progress, 5 pending | passed |
| Previous plan preserved | `check-complete.sh --phase-counts` on `2026-12-19-websocket-and-streaming-mcp-plan` | Still `6 6` | `6 6` | passed |

| Build | `npm run build` | tsc clean | Passed (`build-exit:0`) | passed |
| New save-output suite | `npx tsx test/save-output.test.ts` | Env matrix, no-save generation, PCM playback, CLI flags | `SAVE_OUTPUT_OK` | passed |
| Session suite (extended) | `npx tsx test/speech-sessions.test.ts` | Save-off streaming, after rejection, ephemeral bypass + deletion + console line | `SPEECH_SESSIONS_OK` | passed |
| Streaming WAV suite (extended) | `npx tsx test/streaming-wav.test.ts` | Discard sink limits/rules, no file | `STREAMING_WAV_OK` | passed |
| Browser bridge suite (extended) | `npm run test:browser` | Save-off session live audio, `fileAvailable:false` | `BROWSER_BRIDGE_OK` | passed |
| WebSocket protocol suite | `npx tsx test/breeze-websocket.test.ts` | Unchanged behavior | `BREEZE_WEBSOCKET_OK` | passed |
| Playback lock suite | `npx tsx test/playback-lock.test.ts` | Unchanged behavior | `LOCK_TEST_OK` | passed |
| Legacy MCP e2e | `npm run test:e2e` | Assertions pass; expected connection errors (no live Breeze) | `E2E_OK` | passed |
| Mocked session e2e | `npx tsx test/e2e-speech-sessions.ts` | Mocked MCP session flow incl. example client | `MCP_SPEECH_SESSION_E2E_OK` | passed |
| Bundle | `npm run bundle` | esbuild server+CLI bundles build | Passed | passed |
| Diff hygiene | `git diff --check` | No whitespace errors | Clean | passed |
| HTTP e2e without engine | `npx tsx test/e2e-http.ts` | Needs live Breeze for `speak`; hangs on engine retries | Timed out at 600s with no engine (orphan server killed); pre-existing behavior, unrelated to this change | deferred |
| Live Breeze engine/GPU integration | Real engine + speakers | Verify save-off playback on hardware | Not run; requires external engine | deferred |

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|
| 2026-12-19 | Parallel edit_file calls on the same file raced: most edits in each batch were lost and `src/server.ts` gained a duplicated tail fragment | 1 | Repaired the tail, inspected each file's real diff, and re-applied all missing pieces with sequential single-process Python replacements (asserting exactly one match per replacement). All later edits were sequential. |
| 2026-12-19 | `npm run build` failed with `tsc: not found` in the fresh sandbox | 1 | Ran `npm install`; build then passed (after fixing `test/directives.ts` for the now-optional `wavPath`). |
| 2026-12-19 | `test/e2e-http.ts` timed out (600s) without a live Breeze engine and left an orphan server process | 1 | Killed the orphan; recorded as deferred — the test's `speak` call waits on engine retries, pre-existing behavior unrelated to this change. |

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | Complete — all 6 phases done and verified with mocked tests |
| Where am I going? | User review/merge; live-engine verification when a Breeze server is available |
| What's the goal? | Global env + per-call + CLI opt-out from saving generated output files (default remains save-on) — done |
| What have I learned? | See findings.md (saving inventory, naming rationale, playback/ephemeral decisions) |
| What have I done? | Implemented `BREEZE_TTS_SAVE_OUTPUT` + per-call `saveOutput` + CLI flags + session/browser/examples coverage and the ephemeral `after`-playback bypass; added/extended tests; updated README/skill docs |

---

*Update this file after completing a phase, running validation, or encountering an error.*

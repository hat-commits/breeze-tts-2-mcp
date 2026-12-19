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


## Phase 2 session (2026-12-19): async chain hardening + listener isolation — complete

**Code changes:**
- `src/speech.ts`: self-healing playback FIFO (`playbackQueue.catch(log).then(...)`, lock acquired inside try, closed in finally); duration-derived watchdog (WAV size → duration + 15s margin, min 30s, fallback 600s; streaming 30s write-gap, re-armed on write/ready, cleared on end/abort); SIGTERM→SIGKILL after 2s; env test seams `BREEZE_TTS_PLAYBACK_LOCK_TIMEOUT_MS`, `BREEZE_TTS_PLAYBACK_TIMEOUT_MS`.
- `src/breezeWebSocket.ts`: `waitForHandle()` returns `{promise, cancel}` with a pre-attached no-op catch (cancellation never surfaces unhandled; found by test — send-failure cancellation rejected with nobody awaiting); send-failure cancels the waiter in start/updateInstruction/end/cancel; `sendChain` recovers per-send; socket close escalates to `terminate()` after 1s if the close handshake stalls.
- `src/speechSessions.ts`: `enqueueCommand` runs on settle and keeps the shared chain resolved (per-command errors still surface to their caller); `acceptAudio` isolates listeners sequentially — throwing listener unsubscribed + logged, session/healthy listeners unaffected.
- `src/browserBridge.ts`: extracted `runControl`; increments cleared in `finally`; error `sendJson` wrapped in try/catch; chain advances via `then(runControl, runControl)`.

**Tests added/updated:**
- `test/playback-resilience.test.ts` (new): lock-timeout recovery, hung-player watchdog kill + next clip plays, streaming gap watchdog kills player and a fresh sink works after.
- `test/breeze-websocket.test.ts`: stub-socket send-failure scenario — failed start rejects promptly, later start succeeds (chain not poisoned), zero unhandled rejections.
- `test/speech-sessions.test.ts`: throwing audio listener unsubscribed after first failure; session completes; healthy listener receives all chunks.

**Validation (all passed):**
- `PLAYBACK_RESILIENCE_OK`, `BREEZE_WEBSOCKET_OK`, `SPEECH_SESSIONS_OK`, `LOCK_TEST_OK`, `BROWSER_BRIDGE_OK`, `SAVE_OUTPUT_OK`, `STREAMING_WAV_OK`, `MCP_SPEECH_SESSION_E2E_OK`; `npm run build` clean.


## Phase 3 session (2026-12-19): tool error contract (`isError`) — complete

**Code changes:**
- `src/server.ts`: added `isError: true` to all 12 error returns that lacked it — `speak` (job error + catch), `listVoices` catch, `designVoice` (invalid-name + catch), `saveVoice` (invalid-name + catch), `deleteVoice` catch, `speakScript` (no-speakable-text + job error + catch), and the `speakGuide` unavailable fallback (audited error path). Message text unchanged everywhere. Session tools already had it. Total 18 `isError` sites.

**Tests:**
- `test/server-tools.test.ts` (new): spawns the real server over stdio against a controllable fake engine; asserts `isError === true` + message on every error path (incl. speakScript fail-fast unknown-cast catch) and no `isError` on success paths for all 11 tools. `SERVER_TOOLS_OK`; `MCP_SPEECH_SESSION_E2E_OK` re-verified.


## Phase 4 session (2026-12-19): CLI cleanup (drop broken job flags) — complete

**Code changes:**
- `src/cli.ts` rewritten: `--background`/`--jobs` removed (parse cases, help, header comment, `main()` branches, `ParsedArgs`, unused `submitSpeech`/`describeSpeechJobs` imports); they now surface as `unknown argument`. Added `valueAfter()` — every value flag (`--text`, `--instruction`, `--voice`, numerics) requires a following non-flag token; `setNumber` rejects empty/whitespace (`Number("") === 0` no longer passes as cfgScale 0) and non-finite values. Fixed literal `\\n` printed before `directiveNote` → real newline.
- `README.md`: dropped `cli.js --jobs` example; noted CLI is foreground-only and `speechJobs` is the MCP polling path. `skill/SKILL.md`: usage synopsis + progress guidance updated the same way.

**Tests:**
- `test/save-output.test.ts` CLI section extended: `--background`/`--jobs` rejected as unknown; `--cfg-scale` missing/flag-followed/empty/non-numeric rejected; `--voice`/`--instruction` missing values rejected; existing flag paths unchanged. `SAVE_OUTPUT_OK`.


## Phase 5 session (2026-12-19): text pipeline cap + unit tests — complete

**Code changes:**
- `src/split.ts`: `hardSplit()` — sentences longer than `maxChars` are split at word boundaries (last space within cap; a single word longer than the cap is emitted whole, documented); expanded sentences flow through the existing greedy packing with paragraph semantics preserved. No emitted chunk exceeds the cap except a lone over-cap word.
- `src/textClean.ts`: footnote-definition lines are now dropped in a pre-pass before `[^n]` refs are stripped (ordering bug: definitions previously leaked as ": note text" into speech).

**Tests:**
- `test/split-textclean.test.ts` (new): abbreviations/decimals/initialisms, CJK terminators, paren-tag protection, paragraph forcing, bullet/numbered segmentation, hard split (cap + rejoin identity), giant-word exception, and `cleanForSpeech` fences/links/images/entities/emphasis incl. the mid-word `2*3*4 → 234` lock-in and snake_case survival. `SPLIT_TEXTCLEAN_OK`; `SAVE_OUTPUT_OK`, `SERVER_TOOLS_OK`, `SPEECH_SESSIONS_OK` re-verified.


## Phase 6 session (2026-12-19): speakScript cast-voice cache — complete

**Code changes:**
- `src/server.ts`: module-level `castVoiceCache` keyed by `JSON.stringify([name, description])` → engine voice id. `speakScript` reuses an entry only when the id is still in the freshly listed library (stale entries evicted and redesigned); cast report notes `reused cached cast voice "name" (id)`. `deleteVoice` calls `invalidateCastVoice()` to drop entries for the deleted id. Repeat scripts no longer re-pay a design generation + registration per missing cast member.

**Tests:**
- `test/cast-cache.test.ts` (new): stateful fake engine counting design generations (speech POSTs without `voice_id=`) and registrations across four sequential performances — design once, cache reuse, persona-change redesign, delete-then-redesign. `CAST_CACHE_OK`; `SERVER_TOOLS_OK` re-verified.


## Phase 7 session (2026-12-19): fail-fast server args & env normalization — complete

**Code changes:**
- `src/server.ts`: strict `parseServerArgs()` runs before bootstrap — known flags only (`--http [port]`, `--host value`, `--browser`, `--ephemeral-after-playback`, `--help`/`-h`); unknown flag, non-integer/out-of-range port (1-65535), `--http` followed by another flag, `--host` without a value, duplicate `--http`/`--host`, and `--browser` without HTTP mode all print usage to stderr and exit 2. `--host` alone now correctly implies HTTP mode on the default port. `--help` prints usage to stdout, exit 0.
- `src/breezeClient.ts`: `BREEZE_TTS_URL` normalized once at load (trim, strip trailing slashes, empty means default), so request paths never double-slash; `discoverWebSocketUrl` defaults to the same normalized const.

**Tests:**
- `test/server-args.test.ts` (new): nine usage-error subprocess cases asserting exit 2 + usage + fail-fast (no hang), `--help` exit 0, and a trailing-slash/whitespace `BREEZE_TTS_URL` reaching a fake engine only at single-slash `/v1/voices`. `SERVER_ARGS_OK`; `SERVER_TOOLS_OK` and `MCP_SPEECH_SESSION_E2E_OK` re-verified.


## Phase 8 session (2026-12-19): test infrastructure, CI & missing coverage — complete

**Code changes:**
- `src/speechSessions.ts`: idle-timeout env minimum relaxed 10000ms -> 250ms (test seam, per Phase 1 decision).
- `package.json`: `test` aggregator (build + all 13 hermetic suites sequentially), `test:live` for engine-dependent scripts; `test:e2e`/`test:browser` unchanged.
- `.github/workflows/ci.yml`: push/PR matrix Node 20/22, `npm ci`, `npm test` (hermetic only).

**Tests:**
- `test/session-limits.test.ts` (new): MAX_ACTIVE rejection, session text cap, idle-timeout cancel frees the slot (env set before import).
- `test/browser-bridge.test.ts`: wrong-token and pre-auth-command closes assert 1008 + "authentication failed" reason; bad/missing Origin upgrades assert 403. (Fixed an `auth_required` listener race that had made these pass via the 20s timeout path.)
- `test/server-tools.test.ts`: register-body capture (named posts name field, unnamed omits it, transcript posted); speakGuide equals shipped `skill/SKILL.md` verbatim.

**Validation:** full `npm test` green locally in ~26s (all 13 suites); `npm ci --dry-run` confirms lockfile sync for CI.


## Phase 9 session (2026-12-19): documentation & packaging — complete (plan 9/9)

**Code changes:**
- `tsconfig.build.json` (src-only) behind `npm run build`; `typecheck` script (`tsc -p tsconfig.json --noEmit`) still covers tests; `prepack` runs the build so `npm pack`/`publish` from a clean tree always ships working bins. Verified: tarball contains `dist/` with no compiled tests (0 test files), and both bins run from a clean extraction with production deps (`server --help` exit 0, bogus arg exit 2, `cli --background` rejected).
- `README.md`: Tests section rewritten — `npm test` / `test:live` / `typecheck` commands, per-suite coverage table (hermetic vs live), corrected `test:e2e` description.
- Formatter/lint: deferred per Phase 1 confirmation (recorded in findings.md); no config added.

**Validation:** full `npm test` green under the new build config (~25s, all 13 hermetic suites), `npm run bundle` OK, `npm run typecheck` OK.

## Error Log

| Timestamp | Error | Attempt | Resolution |
|-----------|-------|---------|------------|

## 5-Question Reboot Check

| Question | Answer |
|----------|--------|
| Where am I? | Phase 9 complete — plan finished (9/9 phases) |
| Where am I going? | Phases 2–9: chain hardening, isError, CLI cleanup, text cap, cast cache, fail-fast args, test infra/CI, docs/packaging |
| What's the goal? | Fix review items 1, 3, 4, 6 (drop flags), 7, 8, 10, 11, 13, 14; items 2, 5, 9, 12 explicitly excluded |
| What have I learned? | One systemic async pattern (poisonable promise chains + orphaned waiters) accounts for the crash/hang risks; tests exist but are unwired and partly engine-bound; CLI job flags never worked cross-process. See findings.md |
| What have I done? | All 9 phases complete: hardening fixes for review items 1, 3, 4, 6, 7, 8, 10, 11, 13, 14 |

---

*Update this file after completing a phase, running validation, or encountering an error.*

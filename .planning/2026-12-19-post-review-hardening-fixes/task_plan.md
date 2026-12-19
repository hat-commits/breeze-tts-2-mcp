# Task Plan: Post-Review Hardening Fixes

## Goal

Fix the agreed subset of the 2026-12-19 code-review findings (items 1, 3, 4, 6, 7, 8, 10, 11, 13, 14): async-chain resilience, tool error contract, CLI flag removal, text-chunk cap, cast-voice caching, listener isolation, fail-fast args, test infrastructure/CI, and docs/packaging. Explicitly excluded by user direction: item 2 (HTTP auth hardening), item 5 (work-dir retention), item 9 (HTTP transport sharing), item 12 (job ID quality) — do not implement those here.

## Next Step

Confirm the Key Questions (formatter scope, prepack vs prepare, cast-cache keying/lifetime, playback watchdog values, strict server-arg behavior, CI matrix, test-seam allowances), then start Phase 2.

## Current Phase

Phase 1 — Decisions & confirmation

## Phases

### Phase 1: Decisions & Confirmation

- [x] Inventory the review findings with file:line evidence (see findings.md) and record user scope: include 1, 3, 4, 6, 7, 8, 10, 11, 13, 14; exclude 2, 5, 9, 12
- [x] Item 6 decision recorded: drop `--background` and `--jobs` from the `breeze-speak` CLI entirely (no persisted job store); MCP `background`/`speechJobs` unchanged
- [ ] Confirm formatter/lint scope: recommended defer repo-wide format/lint (one-time churn) — item 14 then covers only tsconfig split + prepack; confirm or request full reformat
- [ ] Confirm packaging: recommended `prepack` build (not `prepare`, which also runs for contributors on install)
- [ ] Confirm cast-voice cache: process-lifetime memo keyed by cast name + description, validated against the freshly listed library each call, invalidated by `deleteVoice`
- [ ] Confirm playback watchdog: per-clip timeout derived from clip duration (WAV file size / PCM stream idle gap) + margin, SIGTERM then SIGKILL, lock always released
- [ ] Confirm strict server args: unknown flag or bad `--http`/`--host` value fails fast with usage on stderr before bootstrap; unknown-flag exit code 2
- [ ] Confirm test seams allowed where needed: playback-lock deadline overridable for tests, session-limit/idle tests via subprocess env (consts are read at module load), idle-timeout test may wait out the 10s envInt minimum or the minimum may be relaxed
- **Status:** in_progress

### Phase 2: Async Chain Hardening + Listener Isolation

- [ ] `src/speech.ts`: restructure `queueWavFile` so lock acquisition is inside the try/finally (lock close can't leak) and the FIFO self-heals (`playbackQueue = lifecycle.catch(log)` like `openStreamingPlayback`); audit `queuePcmPlayback`/`openStreamingPlayback` for the same pattern; `waitPlaybackIdle` resolves after logging instead of rejecting the chain into callers
- [ ] `src/speech.ts`: playback watchdog — bound each clip's playback (WAV: duration from file size + margin; streaming sink: max gap between writes), SIGTERM→SIGKILL on expiry, always release lock and continue the FIFO
- [ ] `src/breezeWebSocket.ts`: eliminate orphaned `waitFor` waiters in `start`/`updateInstruction`/`end`/`cancel` (cancel/remove waiter when the preceding send fails; `cancel()` must still transition state on send failure); make `sendChain` recover per-send so one failure doesn't poison later sends
- [ ] `src/speechSessions.ts`: `enqueueCommand` recovers per command (run on settle, surface each command's own error); `acceptAudio` isolates audio listeners — per-listener catch, log, unsubscribe the offender, session/writer/playback unaffected
- [ ] `src/browserBridge.ts`: `commandChain` recovers per message so one failure (including a throw from the error reply itself) can't silently drop later control messages
- [ ] Tests: lock-timeout recovery (needs a deadline seam for tests), WebSocket start-then-die rejects cleanly with no unhandled rejection and no 15s hang, failed-send-then-send surfaces per-call errors, throwing audio listener is dropped while the session completes and keeps recording, hung fake player is killed at the watchdog and the lock frees for the next clip
- **Status:** pending

### Phase 3: Tool Error Contract (`isError`)

- [ ] `src/server.ts`: add `isError: true` to every error return — `speak` (job error + catch), `listVoices`, `designVoice` (incl. invalid-name early return), `saveVoice` (incl. invalid-name early return), `deleteVoice`, `speakScript` (no-speakable-text, job error, catch); audit all `registerTool` handlers for any missed error path; message text unchanged
- [ ] Tests: fake-engine server harness (extend `test/e2e-speech-sessions.ts` pattern or new `test/server-tools.test.ts`) asserting `isError === true` on each tool's error path and absent/false on success paths
- **Status:** pending

### Phase 4: CLI Cleanup

- [ ] `src/cli.ts`: remove `--background` and `--jobs` (parse cases, help text, header comment, `main()` branches, `ParsedArgs`); unknown flags already throw — after removal they surface as `unknown argument`
- [ ] `src/cli.ts`: numeric options reject missing/non-numeric values (`Number("") === 0` must not pass as cfgScale 0); `--voice`/`--instruction` missing values error instead of silently becoming undefined; fix the literal `\\n` printed before `directiveNote`
- [ ] Docs references: `README.md` (`--jobs` example in the shell section) and `skill/SKILL.md:32` (`cli.js --jobs` guidance) updated to point at the MCP `speechJobs` tool/server-process jobs
- [ ] Tests: extend the CLI scenarios in `test/save-output.test.ts` — `--background`/`--jobs` now rejected as unknown, `--cfg-scale` without a value rejected, normal flag paths unchanged
- **Status:** pending

### Phase 5: Text Pipeline Cap

- [ ] `src/split.ts`: hard-split sentences longer than `maxChars` at word boundaries so no emitted chunk exceeds the cap (except a single word longer than the cap, emitted whole and documented); preserve paragraph/bullet/abbreviation semantics
- [ ] New unit suite `test/split-textclean.test.ts`: abbreviations/decimals/initialisms, CJK terminators, bullet/numbered lines, paragraph forcing, long-sentence hard split, single giant word; `cleanForSpeech` fences/links/entities/emphasis cases locked in (incl. the mid-word `*emphasis*` behavior on number-like text)
- **Status:** pending

### Phase 6: speakScript Cast-Voice Cache

- [ ] `src/server.ts`: module-level cast cache (name + description -> engine voice id) reused only when the id is still present in the freshly listed library; `deleteVoice` invalidates entries pointing at the deleted id; cast report notes cache reuse; repeat/background scripts no longer re-pay design generations inline
- [ ] Test: fake HTTP engine counting design generations across two sequential `speakScript` calls with the same missing cast member — second call designs zero new voices (extend the `test/e2e-speech-sessions.ts` fake HTTP server with speech + register endpoints)
- **Status:** pending

### Phase 7: Fail-Fast Server Args & Env Normalization

- [ ] `src/server.ts` `main()`: validate argv before bootstrap — known flags only (`--http [port]`, `--host value`, `--browser`, `--ephemeral-after-playback`); unknown flag, non-integer/out-of-range port (1–65535), `--http` followed by another flag, or `--host` without a value all fail fast with usage on stderr and exit code 2
- [ ] `src/breezeClient.ts`: normalize `BREEZE_TTS_URL` once at load (trim whitespace, strip trailing slashes) so request paths never double-slash; keep `discoverWebSocketUrl` consistent
- [ ] Tests: subprocess checks — unknown flag exits nonzero immediately with usage (does not fall through to stdio), `--http 99999` rejected, `--http --browser` rejected as missing port; trailing-slash `BREEZE_TTS_URL` still reaches the fake engine at single-slash paths
- **Status:** pending

### Phase 8: Test Infrastructure, CI & Missing Coverage

- [ ] `package.json`: add `test` aggregator (build, then the hermetic suites sequentially: save-output, speech-sessions, streaming-wav, breeze-websocket, browser-bridge, playback-lock, mocked e2e-speech-sessions) and `test:live` for engine-dependent scripts (`e2e.ts`, `e2e-http.ts`, `speak-semantics.ts`, `speakscript.ts`, `directives.ts`, `prod-smoke.ts`); keep `test:e2e`/`test:browser` working as aliases or fold them in and update references
- [ ] `.github/workflows/ci.yml`: on push/PR, matrix Node 20/22, `npm ci`, build, `npm test` (hermetic only; no engine/GPU)
- [ ] New coverage: `saveVoice` tool via fake HTTP register capture (named, unnamed, invalid-name `isError`), `speakGuide` returns the shipped `skill/SKILL.md` in repo layout, browser auth failures (wrong token closes 1008; missing/bad Origin upgrade rejected 403), session limits (MAX_ACTIVE rejection, session text cap — subprocess with env since consts load at import; idle timeout cancels an idle session)
- **Status:** pending

### Phase 9: Documentation & Packaging

- [ ] `README.md` Tests section rewritten: table of suites with command, engine required or hermetic, and what each covers; correct the `test:e2e` description; CLI section reflects dropped `--background`/`--jobs`
- [ ] Packaging: `tsconfig.build.json` excluding tests for the shipped build (build script uses it), a `typecheck` script covering tests via the existing tsconfig, `prepack` build (per Phase 1 decision); verify `npm pack` contents contain `dist` without compiled tests and bins resolve from a clean tree
- [ ] Formatter/lint only if Phase 1 decided to include it; otherwise record the deferral in findings.md
- **Status:** pending

## Key Questions

1. **Formatter/lint (recommended: defer):** item 14 mentions no lint/format config. Adding Prettier/ESLint now either fails CI on the unformatted tree or forces a repo-wide reformat commit. Recommended: defer formatting entirely in this plan; ship only the tsconfig split + `prepack`. Confirm, or request the one-time reformat as part of Phase 9.
2. **Packaging hook (recommended: `prepack`):** `prepack` builds on `npm pack`/`publish` only; `prepare` also runs after every contributor `npm install`. Confirm `prepack`.
3. **Cast cache (recommended: process-lifetime, library-validated):** key `${name}\n${description}` → engine voice id, reused only if that id appears in the per-call `listVoiceEntries()` result, cleared for the id on `deleteVoice`. Confirm, or prefer a shorter/no cache.
4. **Playback watchdog values (recommended: duration-derived):** WAV clips: file-size/bytes-per-second estimate + 15s margin, min 30s; streaming sink: 30s max gap between writes; SIGTERM, then SIGKILL after 2s. Confirm or adjust numbers.
5. **Strict server args (recommended: exit 2 + usage, before bootstrap):** unknown flags and malformed `--http`/`--host` are fatal. This changes behavior for any host currently passing stray args (they'd previously be ignored and stdio would start). Confirm.
6. **CI (recommended: GitHub Actions, Node 20+22, hermetic suites only):** live-engine suites stay manual via `test:live`. Confirm matrix sufficiency.
7. **Test seams (recommended: minimal allowances):** playback-lock deadline overridable via env for tests; session limit/idle tests run in subprocesses with env set (module-load consts); idle test either waits out the 10s `envInt` minimum or the minimum is relaxed to 500ms. Confirm allowances or prefer no production-code seams (then lock-timeout/idle tests stay manual).

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| User scope (2026-12-19): fix review items 1, 3, 4, 6, 7, 8, 10, 11, 13, 14 via planning-with-files; exclude 2 (HTTP auth), 5 (retention), 9 (HTTP transport sharing), 12 (job IDs) | Keeps this plan to resilience, contracts, CLI/text correctness, and testability; excluded items can become their own plans later. |
| Item 6 resolution: drop `--background`/`--jobs` from `breeze-speak` entirely | Jobs are in-memory per process, so cross-process polling can never work; a persisted job store is disproportionate. MCP-side background jobs/`speechJobs` are unaffected. |
| Proposed: chain-recovery pattern is per-chain (`catch` before `then` for fire-and-forget FIFO/lock chains) and per-command (settle-then-run for command chains) | Matches the one self-healing site already in the tree (`openStreamingPlayback`) and keeps each call's own error visible to its caller. Pending Phase 1 confirmation of watchdog/seam details. |
| Proposed: `isError` added without changing any message text | Tool contract fix should be invisible to text-matching clients while becoming visible to `isError`-branching clients. |

## Errors Encountered

| Error | Attempt | Resolution |
|-------|---------|------------|

## Notes

- Update phase status as work progresses: `pending` to `in_progress` to `complete`.
- Re-read the goal and next step before major decisions.
- Log errors promptly so failed approaches are not repeated.
- Excluded review items (do not implement here): #2 unauthenticated non-loopback HTTP (`src/server.ts` main), #5 work-dir retention/atomic batch writes, #9 shared `McpServer` across HTTP transports, #12 `newId()` job IDs (`src/speech.ts`).
- Prior plan (complete, merged via PR #5): `.planning/2026-12-19-streaming-save-off-by-default/`.

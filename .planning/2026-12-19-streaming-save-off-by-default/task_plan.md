# Task Plan: Streaming Sessions Save Off by Default

## Goal

Change the save default by surface: streaming sessions (MCP speech sessions, browser bridge, examples streaming client) save **off** by default, while non-streaming tools (`speak`, `speakScript`, `designVoice`, `breeze-speak` CLI) keep saving **on** by default — with explicit per-call and environment overrides working everywhere.

## Next Step

All phases complete. Await user review (PR on request); live-engine verification when an engine is available.

## Current Phase

Complete — all phases done (implementation committed on the working branch)

## Phases

### Phase 1: Semantics & Inventory

- [x] Inventory current save-default code paths post-PR #4: resolver (`src/breezeClient.ts`), session manager (`src/speechSessions.ts`), browser bridge + page (`src/browserBridge.ts`, `web/streaming.html`), examples client (`examples/streaming-client.ts`), MCP tool schemas/descriptions (`src/server.ts`), and affected tests — see findings.md
- [x] Confirm env-var semantics: a *valid explicitly-set* `BREEZE_TTS_SAVE_OUTPUT` (truthy or falsy) overrides both surfaces; unset/empty/invalid falls back to the surface default (batch on, streaming off) — recommended, see Key Question 1
- [x] Confirm examples-client flag inversion: `--save-output` becomes the opt-in; decide whether `--no-save-output` is removed or kept as an explicit false — see Key Question 2
- [x] Confirm browser checkbox semantics: unchecked by default; decide checked→`true` / unchecked→ explicit `false` (UI choice wins) vs unchecked→`undefined` (inherit env/surface) — see Key Question 3
- [x] Confirm `playbackMode: "after"` interplay: default `stream` mode is unaffected; `after` + (default-off) saving still requires `saveOutput: true`, an explicitly-on env, or the ephemeral bypass, with updated rejection wording and client-side early validation
- **Status:** complete

### Phase 2: Core Resolver + Session Manager Default

- [x] Refactor `src/breezeClient.ts`: split env parsing into an explicit-override probe (valid truthy/falsy value, else `undefined`) and make `saveOutputDefault()`/`resolveSaveOutput()` surface-aware (`"batch"` → on, `"streaming"` → off when no explicit env value); precedence becomes per-call > env > surface default; update comments
- [x] Batch callers keep the batch default with no behavior change: `generateSpeech()` internal resolution, speech-job submission in `src/speech.ts` (both paths), `designVoice` resolved value in `src/server.ts`, bootstrap via `generateSpeech`
- [x] `src/speechSessions.ts`: resolve session saving with the streaming surface; update the `after`+save-off rejection message to name the new default (and the `saveOutput: true` / env remedies); snapshot fields unchanged
- **Status:** complete

### Phase 3: Streaming Surfaces (MCP, Browser, Examples Client)

- [x] `src/server.ts`: update `startSpeechSession` tool description and `saveOutput` parameter description to state the streaming default; `endSpeechSession`/`cancelSpeechSession` wording already handles save-off — verify, don't restructure
- [x] `web/streaming.html`: save checkbox unchecked by default with the confirmed send semantics; adjust the intro sentence about the server saving a WAV
- [x] `src/browserBridge.ts`: no logic change expected (pass-through already reports resolved `saveOutput`); verify `started`/`done`/`cancelled` payloads under the new default
- [x] `examples/streaming-client.ts`: invert save flags per Key Question 2 (opt-in `--save-output`, help text), update `startArgs` wiring and the `--playback after` early validation (now triggers on the default-off path too, suggesting `--save-output` or `--ephemeral-after-playback`); server launch `--ephemeral-after-playback` forwarding unchanged
- **Status:** complete

### Phase 4: Tests

- [x] `test/save-output.test.ts`: extend the resolver matrix with surface cases (unset → batch true / streaming false; env `0` → both false; env `1` → both true; invalid env → surface default; explicit per-call wins over both) — CLI/batch scenarios unchanged as regression coverage
- [x] `test/speech-sessions.test.ts`: make the artifact-asserting first scenario explicitly `saveOutput: true`; add/adjust a default-omitted session asserting save-off (no file, streamed playback intact); add env `BREEZE_TTS_SAVE_OUTPUT=1` forcing a streaming session on; keep rejection/ephemeral/env-off scenarios
- [x] `test/browser-bridge.test.ts`: save-on scenario sends `saveOutput: true` explicitly; save-off scenario omits it (new default) and asserts `started.saveOutput === false` / `fileAvailable === false`; assert the served page's checkbox is unchecked by default
- [x] `test/e2e-speech-sessions.ts`: pass `--save-output` to the example client for the existing `Saved: …audio.wav` assertions (lines 78/96), and if cheap, assert the client's new default end line reports not-saved
- [x] Run build plus focused suites (save-output, speech-sessions, streaming-wav, browser-bridge, breeze-websocket, playback-lock, mocked session e2e) and record results in progress.md
- **Status:** complete

### Phase 5: Documentation

- [x] README: rewrite the `BREEZE_TTS_SAVE_OUTPUT` env row (explicit values override both surfaces; unset/invalid → batch on, streaming off); update the streaming-behavior paragraph, browser-bridge section (checkbox default), examples-client section (`--save-output` opt-in; `after` needs saving or ephemeral bypass), and the `breeze-speak` note (batch default unchanged)
- [x] `skill/SKILL.md`: update the generated-files paragraph to distinguish streaming-session defaults from the batch tools the skill primarily uses
- [x] Tool descriptions not in Phase 3 (`speak`/`speakScript`/`designVoice` saveOutput help text) — verify they still read correctly under the env-override semantics; adjust wording only where the env meaning changed
- **Status:** complete

### Phase 6: Verification & Delivery

- [x] Audit every `resolveSaveOutput` call site and classify its surface (batch: `generateSpeech`, speech-job submits, `designVoice`; streaming: session start) — no accidental default flips outside streaming sessions
- [x] Final verification: `npm run build`, focused suites, mocked e2e, `npm run bundle`, `git diff --check`; record outcomes in progress.md (live-engine checks remain deferred)
- [x] Mark all phases complete in this plan, update the 5-question reboot check, and deliver a summary (implementation committed on the working branch; PR on user request)
- **Status:** complete

## Key Questions

1. **Env semantics (recommended):** an explicitly valid `BREEZE_TTS_SAVE_OUTPUT` (1/true/yes/on or 0/false/no/off) is a master override for *both* surfaces; unset/empty/invalid means "use the surface default" (batch on, streaming off). Alternative: env only governs batch, streaming ignores it unless per-call — rejected as surprising (`=1` users expect saving). Confirm.
2. **Examples client flags (recommended):** invert to opt-in — add `--save-output` (sessions save only with it), remove `--no-save-output` (no longer meaningful as an opt-out; per user direction compatibility is not a planning constraint here). Keeping `--no-save-output` as an accepted explicit-false is the lighter-touch alternative. Confirm which.
3. **Browser checkbox (recommended):** unchecked by default, and the checkbox is an explicit per-session choice — checked sends `saveOutput: true`, unchecked sends `saveOutput: false` (UI choice wins over env, since the human at the page is choosing). Alternative: unchecked sends `undefined` to inherit env/surface. Confirm.
4. **`after` interplay:** with streaming defaulting off, `playbackMode: "after"` now hits the existing rejection by default (unless env explicitly on, per-call `saveOutput: true`, or ephemeral bypass). Confirm this is the intended behavior rather than silently downgrading `after`→`stream`.
5. **Scope boundary:** only streaming sessions change default. `breeze-speak` CLI, `speak`, `speakScript`, `designVoice`, and bootstrap keep save-on defaults (env/per-call opt-outs unchanged). Confirm no other surfaces flip.

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Option 1 chosen by user (2026-12-19): streaming off by default, all other modes on by default | Live/incremental sessions are ephemeral-first and produce the largest, most sensitive files; batch tools are artifact-first (return paths, script retakes). Compatibility/breaking-change concerns explicitly excluded from the decision by the user. |
| Confirmed by user (2026-12-19): valid explicit env value overrides both surfaces; unset/invalid falls back per-surface | Keeps one env var with predictable meaning (`=1` really means saving on everywhere; `=0` off everywhere) while making the *unset* case surface-aware. |
| Confirmed by user (2026-12-19): examples client inverts to opt-in `--save-output`, `--no-save-output` removed | The client launches streaming sessions, so it should follow the streaming default; an opt-out flag for a default-off behavior is dead weight. |
| Confirmed by user (2026-12-19): browser checkbox unchecked by default, sends explicit true/false (UI choice wins over env) | The page is an explicit per-session control surface; unchecked aligns with the new streaming default while keeping UI state truthful. |
| Confirmed by user (2026-12-19): `after` + default-off hits the existing rejection (no silent downgrade to `stream`) unless `saveOutput: true`, env explicitly on, or ephemeral bypass | Preserves the previously approved ephemeral-bypass semantics; only the default that triggers it changes. |
| Existing ephemeral `after` bypass machinery is reused unchanged | Rejection + `ephemeralAfterPlayback` (per-call / server launch flag / client flag) already implements the intended `after` semantics; only defaults and wording change. |

## Errors Encountered

| Error | Attempt | Resolution |
|-------|---------|------------|

## Notes

- Update phase status as work progresses: `pending` to `in_progress` to `complete`.
- Re-read the goal and next step before major decisions.
- Log errors promptly so failed approaches are not repeated.
- Prior plans were removed from the tree at the user's request (2026-12-19) and remain in git history (recoverable from `51d85e5` or earlier) if needed.

# Task Plan: Optional Output Saving (global env, per-call, CLI)

## Goal

Make saving generated output files optional — globally via an environment variable, per call via an MCP tool parameter, and in the `breeze-speak` CLI via a flag — while preserving today's default (save everything) and keeping playback working when nothing is written to the work directory.

## Next Step

No planned work remains. Implementation is complete and verified with mocked tests; user review/merge is the only remaining step. Live Breeze GPU/engine verification remains deferred (requires the external engine).

## Current Phase

Complete (Phases 1–6; see progress.md for verification results)

## Phases

### Phase 1: Naming & Scope Decisions

- [x] Inventory every current output-saving path (generateSpeech, streaming sessions, browser bridge, CLI, bootstrap) — see findings.md
- [x] Confirm the name triplet with the user (env var / per-call parameter / CLI flag); candidates and recommendation in findings.md — user approved `BREEZE_TTS_SAVE_OUTPUT` / `saveOutput` / `--no-save-output`
- [x] Confirm scope: `speak`, `speakScript`, `designVoice` sample WAV, streaming sessions + browser bridge, `breeze-speak` CLI, examples streaming client — user confirmed full scope
- [x] Confirm playback-without-a-file semantics: in-memory PCM playback for non-streaming clips, and what `playbackMode: "after"` + save-off means for sessions — user chose true no-disk PCM piping; for sessions, reject `after`+save-off at start unless bypassed, and on bypass use an ephemeral temp file (printing each such generation to the console)
- [x] Confirm explicit exclusions: `saveVoice` registration, voice registration in `designVoice`/bootstrap/cast-design (in-memory buffer to the Breeze server), and input files such as `BREEZE_TTS_BOOTSTRAP_VOICE` are unaffected
- **Status:** complete

### Phase 2: Core Plumbing (env resolver + generateSpeech + PCM playback)

- [x] Add a shared boolean-env resolver next to `resolveWorkDir()` in `src/breezeClient.ts` (accept `1/true/yes/on`, `0/false/no/off`; invalid values fall back to save-on, matching the existing `envInt` fallback style in `src/speechSessions.ts`), exporting the global default and a `resolveSaveOutput(explicit?)` helper implementing per-call > CLI > env > default-true precedence
- [x] Extend `generateSpeech()` options with the resolved flag: when off, skip `mkdir`/`writeFile` for the joined WAV, the transcript `.txt`, and (for script jobs) the per-piece WAVs + `manifest.json`; make `GeneratedClip.wavPath` optional and omit `jobFolder`/`pieceFiles`
- [x] Add an in-memory PCM playback path in `src/speech.ts` (play the joined PCM through the existing raw-PCM player machinery used by `openStreamingPlayback`) so `play: true` works with saving off; define the fallback note when the configured player cannot accept raw PCM
- [x] Thread the flag through `SpeechRequest`/`SpeechJob`/`PiecesSubmission` in `src/speech.ts`, captured at submit time, and pass it to `generateSpeech()` in `runJob()`
- **Status:** complete

### Phase 3: MCP Tools & breeze-speak CLI

- [x] Add the per-call parameter (optional, no schema default — `undefined` must inherit the env default, unlike `play` which defaults true) to `speak`, `speakScript`, and `designVoice` in `src/server.ts`; for `designVoice` it suppresses only the sample WAV file, never voice registration via `name`
- [x] Fix result/reporting paths that currently treat a missing `wavPath` as failure (`src/server.ts` speak/speakScript handlers, `src/cli.ts`): success text becomes “not saved” instead of `Saved: …`; `describeSpeechJobs()` marks unsaved jobs; auto-background/background notes stay accurate
- [x] `speakScript` with saving off: force the internal per-piece saving off, keep in-memory RMS normalization, and state in the result that no retake artifacts (pieces/manifest/transcript) were kept
- [x] Add CLI flags to `src/cli.ts` (`--no-save-output` and an explicit `--save-output` to override a global off for one run), update `--help`/header usage, and make the CLI success line handle the unsaved case
- [x] Update tool descriptions that promise a saved WAV (`speak`, `speakScript`, `speechJobs`) to mention the opt-out
- **Status:** complete

### Phase 4: Streaming Sessions & Browser Bridge

- [x] Abstract the session audio writer behind a small interface (or an optional writer) in `src/speechSessions.ts` + `src/streamingWav.ts`: a discard/null sink that counts bytes, retains nothing, and satisfies append/finalize/discard so `acceptAudio`, `endSpeechSession`, `cancelSpeechSession`, `failSession`, and shutdown need minimal branching
- [x] Add the per-call parameter to `startSpeechSession` (tool schema + `StartSessionOptions` + snapshot field so status/results can report it); snapshot `wavPath` stays absent when off
- [x] Implement the decided `playbackMode: "after"` + save-off semantics (error at start, downgrade to stream, or ephemeral temp file deleted after playback — see Key Question 3)
- [x] `cancelSpeechSession` with saving off discards received audio instead of retaining a partial WAV; end-of-session playback notes distinguish “not saved” from “no audio”
- [x] Browser bridge: accept the flag in the `start` control message (`src/browserBridge.ts`), report `fileAvailable: false` on done/cancel when off; add a web UI control only if decided in Phase 1
- [x] Examples client: `--no-save-output` flag in `examples/streaming-client.ts` mirroring its `--no-play`
- **Status:** complete

### Phase 5: Tests & Verification

- [x] Unit test the env resolver: truthy/falsy spellings, invalid value fallback, and per-call-over-env precedence
- [x] Extend session tests (`test/speech-sessions.test.ts` style, fake player capturing stdin): save-off session produces no files under the work dir, `wavPath` undefined, streamed playback bytes intact; save-on unchanged
- [x] Cover non-streaming save-off with the existing fake-Breeze test fixtures where feasible: no WAV/transcript/piece files created, PCM playback path exercised, result text says not saved
- [x] Cover CLI parsing for the new flags (including `--save-output` overriding a global off) via the existing e2e/mock-server approach or a focused spawn test
- [x] Run `npm run build` and the focused suites (websocket, streaming-wav, speech-sessions, browser-bridge, mocked e2e); record results in progress.md and note live-GPU checks still deferred
- **Status:** complete

### Phase 6: Documentation & Delivery

- [x] README: env-table row for the new variable (meaning, accepted values, default), tool-table notes for `speak`/`speakScript`/`designVoice`/sessions, streaming-behavior paragraph on save-off semantics (incl. `playbackMode: "after"` decision and `speakScript` retake consequence)
- [x] `skill/SKILL.md`: update the generated-files guidance to cover the opt-out
- [x] Review the full diff for accidental behavior change when saving is on (default path must be byte-for-byte the current behavior)
- [x] Final verification pass: build + tests, `git diff --check`, update progress.md test results, deliver summary to user
- **Status:** complete

## Key Questions

1. **Naming:** RESOLVED — `BREEZE_TTS_SAVE_OUTPUT` / `saveOutput` / `--no-save-output` (user approved, 2026-12-19).
2. **Playback without a file (non-streaming):** RESOLVED — true no-disk via in-memory PCM piping to the player (user decision); players that cannot accept raw PCM get an explicit playback-skipped note.
3. **Sessions `playbackMode: "after"` + save-off:** RESOLVED — reject at `startSpeechSession` with an actionable error, BUT a command-line bypass exists: `--ephemeral-after-playback` (server launch flag, and streaming-client CLI flag passed as the per-call `ephemeralAfterPlayback`). On bypass, write an ephemeral temp file, print each such generation to the console, play it after generation, then delete the file.
4. **Scope:** RESOLVED — full scope (user decision): non-streaming tools + CLI + streaming sessions + browser bridge + examples client.
5. **Precedence/override shape:** RESOLVED by the above — per-call parameter (MCP/CLI flag) wins over the env var; env defaults to save-on (today's behavior); `--save-output` exists so a globally-off deployment can still save for one CLI run.

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Default remains save-on everywhere | Zero behavior change for existing deployments; the opt-out is additive. |
| Per-call parameter has no schema default (`undefined` = inherit env) | A `.default(true)` in zod (the pattern used for `play`) would silently override a global off; inheritance must be explicit in the resolver. |
| Voice registration is out of scope | `designVoice`, bootstrap, and cast design register voices from in-memory PCM (`pcmToWav(clip.pcm)`), and `saveVoice` reads a user-supplied file — none of these write to the work dir, so save-off must not break them. |
| `speakScript` save-off also skips pieces/manifest/transcript | Those artifacts exist for retake tooling; keeping them while dropping the joined WAV would still write files, defeating the opt-out. The result text must say retakes are unavailable for that job. |

## Errors Encountered

| Error | Attempt | Resolution |
|-------|---------|------------|

## Notes

- Update phase status as work progresses: `pending` to `in_progress` to `complete`.
- Re-read the goal and next step before major decisions.
- Log errors promptly so failed approaches are not repeated.

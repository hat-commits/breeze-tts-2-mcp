# Task Plan: Optional Output Saving (global env, per-call, CLI)

## Goal

Make saving generated output files optional — globally via an environment variable, per call via an MCP tool parameter, and in the `breeze-speak` CLI via a flag — while preserving today's default (save everything) and keeping playback working when nothing is written to the work directory.

## Next Step

User to confirm the naming triplet (recommended: `BREEZE_TTS_SAVE_OUTPUT` / `saveOutput` / `--no-save-output`, see findings.md) and the two playback semantics decisions in Key Questions 2–3; then mark Phase 1 complete and start Phase 2.

## Current Phase

Phase 1 — Naming & scope decisions (discovery done, decisions pending)

## Phases

### Phase 1: Naming & Scope Decisions

- [x] Inventory every current output-saving path (generateSpeech, streaming sessions, browser bridge, CLI, bootstrap) — see findings.md
- [ ] Confirm the name triplet with the user (env var / per-call parameter / CLI flag); candidates and recommendation in findings.md
- [ ] Confirm scope: `speak`, `speakScript`, `designVoice` sample WAV, streaming sessions + browser bridge, `breeze-speak` CLI, examples streaming client
- [ ] Confirm playback-without-a-file semantics: in-memory PCM playback for non-streaming clips, and what `playbackMode: "after"` + save-off means for sessions
- [ ] Confirm explicit exclusions: `saveVoice` registration, voice registration in `designVoice`/bootstrap/cast-design (in-memory buffer to the Breeze server), and input files such as `BREEZE_TTS_BOOTSTRAP_VOICE` are unaffected
- **Status:** in_progress

### Phase 2: Core Plumbing (env resolver + generateSpeech + PCM playback)

- [ ] Add a shared boolean-env resolver next to `resolveWorkDir()` in `src/breezeClient.ts` (accept `1/true/yes/on`, `0/false/no/off`; invalid values fall back to save-on, matching the existing `envInt` fallback style in `src/speechSessions.ts`), exporting the global default and a `resolveSaveOutput(explicit?)` helper implementing per-call > CLI > env > default-true precedence
- [ ] Extend `generateSpeech()` options with the resolved flag: when off, skip `mkdir`/`writeFile` for the joined WAV, the transcript `.txt`, and (for script jobs) the per-piece WAVs + `manifest.json`; make `GeneratedClip.wavPath` optional and omit `jobFolder`/`pieceFiles`
- [ ] Add an in-memory PCM playback path in `src/speech.ts` (play the joined PCM through the existing raw-PCM player machinery used by `openStreamingPlayback`) so `play: true` works with saving off; define the fallback note when the configured player cannot accept raw PCM
- [ ] Thread the flag through `SpeechRequest`/`SpeechJob`/`PiecesSubmission` in `src/speech.ts`, captured at submit time, and pass it to `generateSpeech()` in `runJob()`
- **Status:** pending

### Phase 3: MCP Tools & breeze-speak CLI

- [ ] Add the per-call parameter (optional, no schema default — `undefined` must inherit the env default, unlike `play` which defaults true) to `speak`, `speakScript`, and `designVoice` in `src/server.ts`; for `designVoice` it suppresses only the sample WAV file, never voice registration via `name`
- [ ] Fix result/reporting paths that currently treat a missing `wavPath` as failure (`src/server.ts` speak/speakScript handlers, `src/cli.ts`): success text becomes “not saved” instead of `Saved: …`; `describeSpeechJobs()` marks unsaved jobs; auto-background/background notes stay accurate
- [ ] `speakScript` with saving off: force the internal per-piece saving off, keep in-memory RMS normalization, and state in the result that no retake artifacts (pieces/manifest/transcript) were kept
- [ ] Add CLI flags to `src/cli.ts` (`--no-save-output` and an explicit `--save-output` to override a global off for one run), update `--help`/header usage, and make the CLI success line handle the unsaved case
- [ ] Update tool descriptions that promise a saved WAV (`speak`, `speakScript`, `speechJobs`) to mention the opt-out
- **Status:** pending

### Phase 4: Streaming Sessions & Browser Bridge

- [ ] Abstract the session audio writer behind a small interface (or an optional writer) in `src/speechSessions.ts` + `src/streamingWav.ts`: a discard/null sink that counts bytes, retains nothing, and satisfies append/finalize/discard so `acceptAudio`, `endSpeechSession`, `cancelSpeechSession`, `failSession`, and shutdown need minimal branching
- [ ] Add the per-call parameter to `startSpeechSession` (tool schema + `StartSessionOptions` + snapshot field so status/results can report it); snapshot `wavPath` stays absent when off
- [ ] Implement the decided `playbackMode: "after"` + save-off semantics (error at start, downgrade to stream, or ephemeral temp file deleted after playback — see Key Question 3)
- [ ] `cancelSpeechSession` with saving off discards received audio instead of retaining a partial WAV; end-of-session playback notes distinguish “not saved” from “no audio”
- [ ] Browser bridge: accept the flag in the `start` control message (`src/browserBridge.ts`), report `fileAvailable: false` on done/cancel when off; add a web UI control only if decided in Phase 1
- [ ] Examples client: `--no-save-output` flag in `examples/streaming-client.ts` mirroring its `--no-play`
- **Status:** pending

### Phase 5: Tests & Verification

- [ ] Unit test the env resolver: truthy/falsy spellings, invalid value fallback, and per-call-over-env precedence
- [ ] Extend session tests (`test/speech-sessions.test.ts` style, fake player capturing stdin): save-off session produces no files under the work dir, `wavPath` undefined, streamed playback bytes intact; save-on unchanged
- [ ] Cover non-streaming save-off with the existing fake-Breeze test fixtures where feasible: no WAV/transcript/piece files created, PCM playback path exercised, result text says not saved
- [ ] Cover CLI parsing for the new flags (including `--save-output` overriding a global off) via the existing e2e/mock-server approach or a focused spawn test
- [ ] Run `npm run build` and the focused suites (websocket, streaming-wav, speech-sessions, browser-bridge, mocked e2e); record results in progress.md and note live-GPU checks still deferred
- **Status:** pending

### Phase 6: Documentation & Delivery

- [ ] README: env-table row for the new variable (meaning, accepted values, default), tool-table notes for `speak`/`speakScript`/`designVoice`/sessions, streaming-behavior paragraph on save-off semantics (incl. `playbackMode: "after"` decision and `speakScript` retake consequence)
- [ ] `skill/SKILL.md`: update the generated-files guidance to cover the opt-out
- [ ] Review the full diff for accidental behavior change when saving is on (default path must be byte-for-byte the current behavior)
- [ ] Final verification pass: build + tests, `git diff --check`, update progress.md test results, deliver summary to user
- **Status:** pending

## Key Questions

1. **Naming:** env var + per-call parameter + CLI flag triplet — approve the recommended `BREEZE_TTS_SAVE_OUTPUT` / `saveOutput` / `--no-save-output`, or pick another candidate from findings.md (user's original `BREEZE_TTS_SAVE_AUDIO` included)?
2. **Playback without a file (non-streaming):** true no-disk via in-memory PCM piping to the player (recommended; players that only accept file paths get a “playback skipped” note), or an ephemeral temp file deleted after playback?
3. **Sessions `playbackMode: "after"` + save-off:** reject the combination at `startSpeechSession` with an actionable error (recommended), silently downgrade to `stream` with a note, or write an ephemeral temp file just for after-playback and delete it?
4. **Scope:** does save-off also apply to streaming sessions/browser bridge and the examples client in this change, or only the non-streaming tools + CLI first?
5. **Precedence/override shape:** per-call parameter (MCP/CLI flag) always wins over the env var, and the env var defaults to today's behavior (save on) — confirm, including that `--save-output` exists so a globally-off deployment can still save for one CLI run.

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

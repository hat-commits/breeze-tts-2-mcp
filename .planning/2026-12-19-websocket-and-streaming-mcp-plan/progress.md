# Progress Log

## Session: 2026-12-18

### Current Status
- **Phase:** 6 - Browser Streaming Bridge (complete)
- **Started:** 2026-12-18

### Actions Taken
- Reviewed the repository's HTTP speech client, existing speech-job/playback design, MCP server tools, and README constraints.
- Read upstream `docs/websocket.md` and recorded the wire protocol, port discovery, cancellation, instruction update, queueing, and security behavior in `findings.md`.
- Reviewed the MCP tool result and progress-notification specifications. Completed `audio` content is base64 payload in a tool result, not a chunk stream; progress is optional and status-only.
- Confirmed the repository depends on MCP TypeScript SDK v1 (`^1.20.0`), so SDK v1 APIs need verification before implementation.
- Installed the Planman `planning-with-files` skill into `.agents/skills/planning-with-files` and initialized this task's plan under `.planning/2026-12-19-websocket-and-streaming-mcp-plan/`.
- Asked for and recorded user decisions: support live audio only on MCP hosts that explicitly support it, with progress plus final WAV as fallback; stream local playback as chunks arrive by default with configurable post-generation playback; sessions are process-lifetime only.
- Completed Phase 1 and Phase 2; selected explicit start/send/update/end/cancel/status tools, process-local state, limits, `/health` WebSocket discovery, and fallback artifact delivery.
- Added `ws` plus its TypeScript types and created `src/breezeWebSocket.ts` with endpoint discovery, ready/start handshake, ordered control sends, text/flush/end/cancel/instruction methods, typed control parsing, binary audio events, and terminal error handling.
- Added a local mock-WebSocket protocol test covering ready, start, binary PCM, instruction updates, end/done, and custom WebSocket port discovery.
- Validation: `npm run build` passed; `npx tsx test/breeze-websocket.test.ts` passed (`BREEZE_WEBSOCKET_OK`).
- Added `src/streamingWav.ts`: per-session WAV `.part` file, incremental bounded PCM writes, odd-byte carry across WebSocket frame boundaries, final header patch + atomic rename, and partial-file discard.
- Added `test/streaming-wav.test.ts` covering chunk alignment, WAV headers and payload, output limit, incomplete sample, and finalized writer rejection.
- Exposed WebSocket incoming pause/resume hooks for session-level disk backpressure; capped individual WebSocket messages at 16 MiB, validated PCM format/sample rate, and supported abort during connection/ready negotiation.
- Validation: `npm run build`, `npx tsx test/breeze-websocket.test.ts`, and `npx tsx test/streaming-wav.test.ts` passed after these changes.
- Initially identified 5 vulnerable transitive packages (15 GHSA advisories) in the baseline production graph, all from the MCP SDK dependency tree. Responding to the user's request, pinned minimum fixed releases with package.json overrides and refreshed package-lock: `cross-spawn@7.1.1`, `body-parser@2.4.0`, `@hono/node-server@2.1.6`, `fast-uri@3.1.9`, and `hono@4.13.16`.
- Security validation: `npm audit --omit=dev` now reports zero vulnerabilities. Full `npm audit` reports one low-severity dev-only advisory: esbuild 0.27.3–0.28.0 Windows dev-server arbitrary file read; no production dependencies are affected.
- Phase 3 is complete: client protocol handling includes handshake/control parsing, strict PCM metadata validation, connection abort and timeout handling, message-size cap, explicit cancel/end, and pause/resume flow-control hooks; the bounded WAV writer streams chunks to a temporary file and atomically finalizes valid output. Mock tests cover start/audio/instruction/end/cancel, bad format, port discovery, chunk alignment, size limits, and discard behavior.
- Completed Phase 4: added `src/speechSessions.ts` process-local manager and six MCP tools (`startSpeechSession`, `sendSpeechText`, `updateSpeechSession`, `endSpeechSession`, `cancelSpeechSession`, `speechSessionStatus`). The manager enforces max active sessions, 100k characters/session, 50k characters/send, 128 MiB output, 10-minute idle timeout, and bounded terminal history.
- Added streaming local playback to the existing FIFO and machine-wide lock via `openStreamingPlayback`; ffplay/mpv/paplay/aplay get raw PCM stdin. Playback defaults to chunk-arrival streaming; `playbackMode: after` queues the finalized WAV. Unknown/no player falls back to saved WAV with a note.
- Added SIGINT/SIGTERM shutdown cleanup, mock MCP-to-Breeze end-to-end coverage, and README API/limits/protocol/capability documentation. Standard MCP clients get session status and a final WAV path; live binary frame delivery to an MCP caller is not promised because standard tool results have no chunked-audio channel.
- Added `examples/streaming-client.ts`, a runnable MCP client with `--text`, piped stdin, interactive commands, instruction updates, status polling, cancellation on Ctrl-C, voice/design options, and playback mode. Added `npm run example:streaming`, packaged the `examples/` directory, and documented setup, workflows, limits, remote file-path caveat, and a general client pseudocode flow in README.
- Extended mocked end-to-end coverage to run the published example client against a fake Breeze HTTP/WebSocket server.
- Regression/focused verification passed: `npm run build`; explicit example TypeScript type-check; WebSocket protocol, WAV writer, manager/playback, and MCP/example end-to-end tests; `git diff --check`; `npm audit --omit=dev` (zero vulnerabilities). Live Breeze GPU/server tests and other engine-dependent legacy e2e tests were not run.

- Follow-up Phase 6: implemented opt-in same-origin browser WebSocket gateway with session-bound control protocol, authenticated non-loopback binding, streamed PCM fan-out and bounded backpressure, plus browser incremental AudioContext playback/input UI at `/browser`. Added `npm run dev:browser`, packaged `web/`, documented setup/security, and mock bridge test.
- Follow-up verification: `npm run build`, `npm run test:browser`, `npm run test:e2e`, `test/breeze-websocket.test.ts`, `test/streaming-wav.test.ts`, and `test/speech-sessions.test.ts` all passed. Legacy e2e reports expected connection errors because Breeze is not running, but assertions pass; live engine playback remains unverified.
- Diagnosed a real-engine handshake rejection from Windows: `/health` correctly reported `ws_port: 1924`, and direct WebSocket connection returned `ready` with `format: "s16le"`. Client originally required `pcm_s16le`, incorrectly rejecting that equivalent PCM label.
- Compatibility follow-up: accept `s16le` and `pcm_s16le`, normalize both to `pcm_s16le`, and add a mock regression test for the short label. `npm run build`, `npx tsx test/breeze-websocket.test.ts`, and `npx tsx test/browser-bridge.test.ts` passed.

### Test Results
| Test | Expected | Actual | Status |
|------|----------|--------|--------|
| TypeScript build | `tsc -p tsconfig.json` succeeds | Passed | passed |
| WebSocket client protocol test | Mock ready/start/audio/instruction/end/cancel and metadata/port checks | `BREEZE_WEBSOCKET_OK` | passed |
| Streaming WAV writer test | Chunked output, RIFF header, size/incomplete-sample behavior | `STREAMING_WAV_OK` | passed |
| Speech session manager/playback test | End-to-end session artifact and streamed local playback bytes via fake aplay | `SPEECH_SESSIONS_OK` | passed |
| MCP streaming session integration | MCP tool discovery/start/send/update/end/status with fake Breeze HTTP/WS | `MCP_SPEECH_SESSION_E2E_OK` | passed |
| Production dependency audit | No vulnerable production packages | `npm audit --omit=dev`: zero vulnerabilities | passed |
| Live Breeze engine/GPU integration | Verify against actual engine version/hardware | Not run; requires external engine | deferred |
| Plan format validation | Native planning file format valid | Passed (6 phases; follow-up compatibility note recorded) | passed |

### Errors
| Error | Resolution |
|-------|------------|

# Findings & Decisions

## Requirements
- Add upstream Breeze WebSocket sessions and streaming output to MCP callers.
- Preserve existing `speak` and `speakScript` contracts.
- Support incremental text/audio; instruction updates and cancellation are supported upstream.
- Bound session count, input, duration, output disk usage, and retained status records.
- Keep audio processing memory-bounded and produce a valid final WAV artifact.
- Cover protocol, failure, cancellation, output, and MCP behavior with tests that do not need GPU/audio hardware; live engine testing may be opt-in.
- User confirmed delivery should support both: live audio when the MCP host explicitly supports it, and progress/status plus final WAV artifact as a broadly compatible fallback.
- User prefers local playback to begin as audio chunks arrive by default, with a configurable mode that waits until generation completes.
- Sessions are process-lifetime only; they do not need recovery across MCP restarts. On exit, terminate sessions and clean incomplete temporary artifacts.

## Research Findings

### Upstream WebSocket contract
- Upstream documentation: `https://github.com/HoppouAI/Breeze-TTS-2.cpp/blob/main/docs/websocket.md`.
- WebSocket listener is a separate port, default HTTP port + 1. `--ws-port` can override it and `--ws-port -1` disables it. HTTP `GET /health` reports `ws_port`; therefore do not derive the socket port blindly when custom configuration is possible.
- Connection is `ws://<host>:<ws_port>`. Text frames carry JSON control messages; binary frames are headerless signed 16-bit little-endian mono PCM. A `ready` control message reports `sample_rate` and `format`. Observed Breeze builds report this PCM format as `s16le` (the client also accepts `pcm_s16le`); the client normalizes either label to its internal `pcm_s16le` representation.
- Client protocol: send `start` with optional `voice_id`, `instruction`, `ref_text`, `cfg_scale`, `seed`, `temperature`, `top_k`, `split_chars`; receive `started`. Omitting `voice_id` supports voice design driven by instruction.
- `text` appends text and drains completed sentences; `flush` forces buffered text to one piece; `end` adds final text, drains it, then emits `done`. `instruction` updates delivery for subsequently queued pieces, not already queued/in-flight pieces. `cancel` interrupts the current piece and drops buffered text, but leaves the session open.
- Server messages include `speaking` (piece text), binary PCM, `queued` (waiting for a generation slot, not rejected), `instruction_set`, `cancelled`, `done`, and `error`. Sessions can interleave generation at piece boundaries; guidance consumes two parallel slots.
- The WebSocket does not authenticate, check origin, or rate-limit. It binds to the engine's configured host (default loopback); deployment must not expose it directly to untrusted networks.
- Upstream docs say HTTP streaming already stops generation when a client disconnects. WebSocket's added value is incremental text, instruction retuning, session persistence across lines, and explicit cancel without disconnecting.

### MCP caller delivery constraints
- MCP tool results support an `audio` content block, but its `data` field is base64-encoded audio in a normal tool result. This represents a completed result; it is not a frame-by-frame streaming channel. Returning each WebSocket chunk as an audio block is therefore not an established interoperable streaming contract and would also inflate JSON payload size.
- MCP progress notifications are optional. A caller supplies a `progressToken` in request metadata; the server can send monotonically increasing progress notifications while that request is active. This is suitable for stage/status updates, not for audio delivery. Clients may choose not to send tokens or show updates.
- Existing server uses the v1 TypeScript SDK package `@modelcontextprotocol/sdk` version range `^1.20.0`; current MCP SDK main branch docs describe v2 and should not be used to infer APIs available in this repository. Confirm v1 SDK request-handler progress APIs during implementation before relying on them.
- Practical first-release interface: long-running session handle/tool operations or session status polling, optional progress notifications, and a final artifact reference (WAV path/resource). If callers need playable audio in MCP results, include a completed `audio` block only under a strict duration/size limit. Live caller playback needs host-specific support or a separate transport, not assumed MCP audio blocks.

### Repository integration points
- `src/breezeClient.ts` currently uses HTTP `/v1/audio/speech`; it fully buffers response data as `Buffer`, then wraps it in WAV. This is not caller-visible incremental output.
- `src/speech.ts` has in-process jobs and playback ordering/locking. README notes background work is lost when its MCP session/process ends and local playback is serialized by a machine-wide lock.
- `src/server.ts` supports stdio and Streamable HTTP transports and currently returns text tool results. No WebSocket session API exists.

## Technical Decisions
| Decision | Rationale |
|----------|-----------|
| Verify WebSocket port via HTTP health metadata where possible | Upstream allows custom WebSocket ports and explicitly reports the effective port in `/health`. |
| Isolate protocol handling in a dedicated client module | Keeps wire format and lifecycle details out of MCP registration and enables mock WebSocket tests. |
| Write incoming audio chunks incrementally to a bounded temporary file | Avoids memory proportional to session duration and supports a completed artifact. |
| Do not describe MCP progress or completed audio blocks as live audio streaming | Progress is status-only; MCP `audio` content is a result payload and not a chunk channel. |
| Use capability-aware delivery: live output only on hosts with verified support; otherwise progress/status plus final artifact | Matches the user's request for both while avoiding a non-portable claim of live MCP streaming. |
| Default local playback to chunk-arrival streaming, with a mode to wait until generation completes | Matches the user's requested latency default and preserves a less complex playback option. |
| Keep sessions process-lifetime only and close/clean incomplete work at exit | Explicitly accepted by the user; avoids persistence/recovery complexity. |
| Preserve the existing tools and add an opt-in session flow | Reduces regression risk for current callers and accommodates long-lived sessions. |
| Expose separate start/send/update/end/cancel/status session tools | Supports full-duplex upstream sessions and lets callers stream text incrementally across MCP operations. |
| Use request-scoped progress only for an active tool call; use status polling for persistent sessions | MCP progress tokens belong to active requests and cannot be treated as durable session subscriptions. |
| Resolve WebSocket URL from `/health` plus an explicit URL override | Correctly handles non-default `--ws-port` and reverse-proxy deployments. |

### Phase 2 API & Architecture
- MCP-facing operations will be explicit session tools: `startSpeechSession`, `sendSpeechText` (append incremental text), `updateSpeechSession` (delivery instruction), `endSpeechSession` (flush/end and return completed artifact), `cancelSpeechSession`, and `speechSessionStatus`.
- Process-local session IDs are opaque random identifiers. States: `connecting`, `ready`, `generating`, `ending`, `done`, `cancelled`, `error`. Calls against unknown/terminal sessions return clear errors. Per-session send ordering must be serialized so concurrent tool calls cannot reorder JSON frames.
- `startSpeechSession` accepts voice/instruction/guidance/seed, playback mode (`stream` default or `after`), and output preference. `sendSpeechText` only acknowledges acceptance; audio arrives asynchronously. `endSpeechSession` waits for the terminal upstream `done`, finalizes a WAV and returns a path plus duration and optionally an MCP audio block under a conservative size/duration cap. `cancelSpeechSession` sends upstream cancel, awaits cancellation/closure, and preserves already-received valid audio only if the artifact can be finalized safely.
- Live audio to an MCP caller is not detectable through standard MCP client capability negotiation. Do not infer support from client name or transport. Use an explicit, separately configured host adapter/sink seam only when an integration can affirm support; standard MCP path reports progress/status and returns a final artifact. This resolves the user's desired both-mode behavior without pretending the baseline tool response is a chunk channel.
- MCP v1 SDK 1.20.0 tool callbacks receive `RequestHandlerExtra` with `signal`, `_meta`, and request-scoped `sendNotification`. This can support abort propagation and optional request progress notifications for long operations, but only while that request remains active; persistent session progress uses status polling. The notification requires a provided progress token and progress values must increase.
- Session output writes received PCM incrementally to a unique date/session directory, with strict max bytes, maximum duration, text size, total concurrent sessions, and idle timeout. Finalize a WAV with a streamed header/file operation, never load the complete long output into memory.
- Local playback default (`stream`) consumes PCM as it arrives. `after` mode only plays the finalized WAV. The playback coordinator must serialize sessions with current FIFO and machine-wide socket lock; if contended, use a bounded temporary file as a playback backlog rather than allowing sessions to overlap. Lock cleanup must happen on every terminal path.
- Sessions end on MCP process shutdown. Shutdown cancels upstream sockets, finalizes or removes partial artifacts per policy, stops player children, and releases locks; no persistence/recovery is planned.
- Underlying engine WebSocket service discovery: query `BREEZE_TTS_URL/health` to obtain `ws_port`; allow explicit `BREEZE_TTS_WS_URL` override for custom reverse proxies or disabled health endpoint. Do not assume HTTP port + 1 when health gives a different port.

### Existing dependency audit findings (baseline lockfile)
`npm audit --omit=dev` reports 5 vulnerable transitive package nodes (15 GHSA advisories total), present in the repository's baseline lockfile dependency tree through `@modelcontextprotocol/sdk@1.32.1`; fixes are available according to npm:
- `cross-spawn@7.0.6` (critical): Windows command/argument injection, GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f.
- `body-parser@2.3.0` (high): denial of service with trailing bytes after compressed request body, GHSA-27r3-jxmh-p828.
- `@hono/node-server@2.1.5` (moderate): path-based access-control bypass and crash on ECONNRESET during async WebSocket upgrade, GHSA-jpvv-r467-5p4w and GHSA-qv5m-9pm6-hqp3.
- `fast-uri@3.1.8` (moderate): URI scheme/path/host normalization issues, GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp.
- `hono@4.13.13` (moderate): mount/router middleware bypass, CSRF check gap, form-validation gap, and CSS injection issues, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-3gg2-335m-rxc6.
- `npm explain` traced the vulnerable nodes to the MCP SDK's Express/Hono/validation/child-process dependency graph. In response to the user's request, package.json overrides and package-lock now pin the minimum fixed releases: `cross-spawn@7.1.1`, `body-parser@2.4.0`, `@hono/node-server@2.1.6`, `fast-uri@3.1.9`, and `hono@4.13.16`. `npm audit --omit=dev` now reports zero production vulnerabilities. Full audit retains a low severity development-only esbuild Windows dev-server advisory.

### Follow-up: browser streamed playback and input
- User wants browser playback/sending to stream before `endSpeechSession`; ordinary MCP tool results remain unsuitable for audio frames.
- Planned extension: an opt-in same-origin browser WebSocket gateway, enabled only in the HTTP server mode, that reuses the existing process-local speech session service. One gateway socket owns one session, sends text/control messages, receives binary PCM messages, and closes/cancels its session on disconnect.
- Browser control protocol: `start`, `text`, `instruction`, `end`, `cancel`; server text frames communicate ready/auth, started, accepted, instruction_set, done/cancelled/error; server binary frames contain headerless s16le PCM at sample_rate in started.
- Troubleshooting found one Breeze-version compatibility mismatch: a Windows engine build sent `{type: "ready", sample_rate: 24000, format: "s16le"}`, while the client originally accepted only `pcm_s16le`. The client and mock regression test now accept and normalize both labels. The WebSocket handshake itself was verified directly from Windows.
- Browser UI schedules PCM chunks through Web Audio as they arrive; already received audio remains playable if the session is cancelled. Final WAV remains saved by existing session writer.
- Use same-origin Origin/Host validation. Bind loopback by default; require a configured browser token for non-loopback HTTP bind, and authenticate before any speech commands. Do not put the token in the URL.
- Existing MCP session tools and browser bridge are separate controls over the shared manager. This preserves the MCP boundary while providing a direct browser WebSocket audio channel.

## Issues Encountered
| Issue | Resolution |
|-------|------------|
| WebSocket documentation says /health reports the effective port, but the repo's current server integration does not use this metadata | Include service discovery as part of Phase 2 design; account for servers without usable health metadata via explicit config/fallback. |
| MCP client support for actual live audio is not standardized by the reviewed tool result shape | Baseline is progress/status plus artifact; request product direction before promising host-level live playback. |

## Resources
- Upstream WebSocket protocol: https://github.com/HoppouAI/Breeze-TTS-2.cpp/blob/main/docs/websocket.md
- Upstream HTTP server API: https://github.com/HoppouAI/Breeze-TTS-2.cpp/blob/main/docs/server.md
- MCP 2025-11-25 tools spec: https://modelcontextprotocol.io/specification/2025-11-25/server/tools
- MCP progress notifications: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress
- Existing integration docs: `README.md`
- HTTP client: `src/breezeClient.ts`
- Jobs/playback: `src/speech.ts`
- MCP tools/transports: `src/server.ts`

# Task Plan: WebSocket Sessions and Streaming Output

## Goal
Expose Breeze server WebSocket session capabilities through the MCP server and deliver generated audio incrementally with bounded resources, cancellation, usable progress, and a final WAV artifact while preserving existing tools.

## Next Step
No planned work remains for the merged browser-bridge feature. Follow-up compatibility fix accepts Breeze's `s16le` ready-frame label as an alias for `pcm_s16le`.

## Current Phase
Complete (Phase 6 plus Breeze format-label compatibility follow-up)

## Phases

### Phase 1: Requirements & Protocol Discovery
- [x] Inspect upstream WebSocket documentation and verify protocol against the supported server version
- [x] Establish chunk format, message ordering, end-of-turn, instruction-update, cancel, busy, and disconnect semantics
- [x] Identify MCP SDK/client mechanisms for progress and binary/audio delivery; record compatibility constraints
- [x] Confirm session and artifact lifetime expectations with the user
- **Status:** complete

### Phase 2: API & Architecture
- [x] Specify MCP operations/session lifecycle and state transitions
- [x] Define caller-visible output as progress/status plus final artifact; reserve an explicit live-audio adapter seam for verified host integrations
- [x] Design bounded process-local session registry, cancellation, file output, and chunk-arrival playback with post-generation option
- [x] Record protocol/client decisions, limits to enforce, and failure semantics
- **Status:** complete

### Phase 3: WebSocket Client & Streaming Artifacts
- [x] Complete isolated protocol client with strict format/size validation, cancellation/abort, timeout, backpressure hooks, and close handling
- [x] Implement bounded incremental WAV artifact writer (session integration remains in Phase 4)
- [x] Finalize valid WAV output and clean up partial artifacts on error/cancel
- [x] Preserve compatibility and behavior of existing speak/speakScript tools (their paths and contracts remain unchanged)
- **Status:** complete

### Phase 4: MCP Session Integration
- [x] Add start/send/update/end/cancel/status MCP tools for process-local WebSocket sessions
- [x] Add bounded session count, text/output limits, idle timeout, terminal history, and actionable errors
- [x] Integrate chunk-arrival playback with the existing in-process FIFO and machine-wide playback lock; allow post-generation playback mode
- [x] Document process-exit behavior, WebSocket URL discovery, and safe resource limits
- **Status:** complete

### Phase 5: Testing, Documentation & Delivery
- [x] Add mock WebSocket protocol and lifecycle tests for session start/cancel, metadata validation, port discovery, and errors
- [x] Test chunk alignment/order, output WAV integrity, size limits, cleanup, and file-backed output
- [x] Add MCP integration test using mock HTTP/WebSocket Breeze services (live GPU/server test remains opt-in and was not run)
- [x] Update README with required server support, API lifecycle, progress/audio delivery, limits, and client compatibility
- [x] Run final build, focused and regression tests; review diff and report any unrun live checks
- **Status:** complete

### Phase 6: Browser Streaming Bridge
- [x] Define a same-origin browser/WebSocket protocol for start, text fragments, instruction updates, end, cancellation, and audio frames
- [x] Add an opt-in browser gateway that reuses MCP speech-session generation and streams binary PCM frames with backpressure
- [x] Add a browser page that incrementally sends text and plays arriving PCM without waiting for end
- [x] Protect the browser gateway with same-origin checks, loopback-by-default guidance, and an auth token requirement for non-loopback binding
- [x] Add mock protocol/browser playback tests and document setup and limitations
- **Status:** complete

## Key Questions
1. Which Breeze server version/protocol is the minimum supported target, and what exact WebSocket messages does it accept and emit?
2. Which MCP hosts must receive actual live audio? If they cannot consume binary streaming, is progress plus a final WAV path an acceptable first release?
3. Should live local playback start as chunks arrive, or should playback begin only after the completed artifact is finalized?
4. Should sessions be strictly process-lifetime, or is persistence/recovery across MCP restarts required?

## Decisions Made
| Decision | Rationale |
|----------|-----------|
| Start by verifying upstream protocol and MCP-client transport capabilities | Avoid building on assumed message formats or promising live audio where the host transport cannot deliver it. |
| Stream received audio to disk and bound session resources | Prevent memory growth proportional to generated audio duration and enable durable final WAV artifacts. |
| Preserve existing synchronous tools; add an opt-in session path | Minimize regression risk for current MCP clients and callers. |

## Errors Encountered
| Error | Resolution |
|-------|------------|

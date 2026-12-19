# breeze-tts-mcp

An MCP server that gives any MCP-speaking agent the full voice toolkit of
[Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp): speak aloud with
**voice direction**, **design new voices from a description**, and manage the
saved voice library.

## Prerequisites

A running `breeze-server` (default `http://127.0.0.1:1923`):

```
build/breeze-server breeze-tts-2-q8_0.gguf --host 127.0.0.1 --port 1923 --webui
```

Neither the server nor this MCP server authenticate. Keep both bound to
`127.0.0.1`.

## Setup

```
npm install
npm run build        # emits dist/src/server.js
```

Or run it straight from source with `npm run dev` (tsx).

## Registering the server

Zed — `keymap`/`settings.json` MCP entry:

```json
{
  "context_servers": {
    "breeze-tts-mcp": {
      "source": "custom",
      "command": "node",
      "args": ["/absolute/path/to/course-repo/breeze-tts-mcp/dist/src/server.js"],
      "env": { "BREEZE_TTS_URL": "http://127.0.0.1:1923" }
    }
  }
}
```

Claude Code:

```
claude mcp add breeze-tts -- node /absolute/path/to/dist/src/server.js
```

Generic (any stdio MCP client): command `node .../dist/src/server.js`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `BREEZE_TTS_URL` | `http://127.0.0.1:1923` | Breeze server base URL |
| `BREEZE_TTS_WS_URL` | discovered from Breeze `/health` | Explicit WebSocket URL override for custom `--ws-port`, reverse proxies, or servers without health discovery |
| `BREEZE_TTS_BROWSER_TOKEN` | unset | Required to enable the browser bridge on a non-loopback host; send it in the browser token prompt, never in the URL |
| `BREEZE_TTS_MAX_SESSIONS` | `4` | Maximum simultaneous streaming sessions (1–16) |
| `BREEZE_TTS_SESSION_MAX_CHARS` | `100000` | Maximum text characters accepted across one session |
| `BREEZE_TTS_SESSION_MAX_BYTES` | `134217728` | Maximum output audio bytes per session (128 MiB) |
| `BREEZE_TTS_SESSION_IDLE_MS` | `600000` | Idle session timeout (10 minutes) |
| `BREEZE_TTS_SESSION_HISTORY` | `40` | Retained terminal session records |
| `BREEZE_TTS_VOICE` | `default` | Fallback saved voice for speak |
| `BREEZE_TTS_WORK_DIR` | `./breeze-tts-work` | Where generated items are written, under a `YYYY-MM-DD` day folder; `speakScript` jobs get a subfolder with per-piece wavs, `manifest.json` and the transcript |
| `BREEZE_TTS_SAVE_OUTPUT` | unset (batch on, streaming off) | Recognized values (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`, case-insensitive) force saving on/off on every surface. Unset, empty, or unrecognized means batch tools (`speak`, `speakScript`, `designVoice`, `breeze-speak`) save on while streaming sessions save off. When saving is off nothing is written (WAVs, transcripts, `speakScript` pieces/manifest); playback comes from memory (non-streaming) or still streams live (sessions). Per-call `saveOutput` (MCP tools) and `--no-save-output`/`--save-output` (`breeze-speak`) override it for one call |
| `BREEZE_TTS_PLAYER` | probe: ffplay, mpv, paplay, aplay | Audio player for playback. `/bin/true` disables sound |
| `BREEZE_TTS_PLAYBACK_LOCK` | tmpdir socket | Path of the machine-wide playback lock
| `BREEZE_TTS_BOOTSTRAP_VOICE` | none | WAV to seed the default voice at boot when the library lacks it (pair with the transcript row below) |
| `BREEZE_TTS_BOOTSTRAP_REF_TEXT` | none | Exact transcript of the bootstrap WAV — required with `BREEZE_TTS_BOOTSTRAP_VOICE` |

### First-run default voice

At startup the server waits for the Breeze engine (it refuses connections while the model loads) and checks whether the default voice (`BREEZE_TTS_VOICE`, "default") exists in the library. If not, it registers the bootstrapped WAV — or, without one, designs a generic warm female public-radio voice from a description and saves it under the default name. Best-effort and never blocks the server from coming up; if the engine never appears, speak still says so and `designVoice`/`saveVoice` can create the voice later.

## Tools

| Tool | Purpose |
| --- | --- |
| `speak` | Speak text aloud with voice direction. Markdown/URLs/emoji/code stripped; sentence-boundary chunking; silence between pieces; vocal-event tags like `(sigh)` supported (need cfgScale 2-3). Blocking calls hold the agent only until generation ends; clips estimated past the blocking audio budget (~45s of speech) auto-switch to background. `background: true` submits without waiting: the clip generates and plays in order after everything queued. Multi-voice scripts: `speakScript`. `saveOutput: false` (or `BREEZE_TTS_SAVE_OUTPUT=0`) writes no files and plays from memory |
| `speakScript` | Perform a multi-voice script as one artifact: dialogue and narration with a cast of voices. Cast resolves against the library first; missing members are designed on the fly and cached for the session. `{voice:name}` marks voices, `{pause:N}` exact silence, vocal/delivery tags inline. One call, one WAV, fail-fast line attribution |
| `speechJobs` | State of recent speech jobs (queued/generating/playing/done/error) with their saved WAV paths |
| `startSpeechSession` | Open a process-local WebSocket session for incrementally supplied text; optional voice design/direction and local playback settings. Saves off by default (`saveOutput: true` keeps the WAV) |
| `sendSpeechText` | Append text to a live session; completed sentences begin generating as they arrive, or `flush` forces buffered text |
| `updateSpeechSession` | Change delivery instruction for pieces queued after the update |
| `endSpeechSession` | Flush/end a session and return the finalized WAV path (when saving is on) and duration |
| `cancelSpeechSession` | Interrupt current generation; retain already received audio as a partial WAV when saving is on and the audio is valid (save-off sessions discard it) |
| `speechSessionStatus` | Poll one or recent session states, progress, and completed paths |
| `designVoice` | Invent a voice from a description alone, optionally save it permanently |
| `saveVoice` | Register an existing WAV + its exact transcript as a voice (named = permanent) |
| `listVoices` | List saved and session-cached voices |
| `deleteVoice` | Drop a voice from server memory (the `.breeze` file is kept by design) |

### Streaming session behavior

Breeze's WebSocket endpoint is discovered from `GET /health` (`ws_port`); set
`BREEZE_TTS_WS_URL` when the engine is behind a proxy or health discovery is
unavailable. The engine must have WebSocket support enabled. The ready frame
may label signed 16-bit little-endian PCM as either `s16le` or `pcm_s16le`; both
are accepted and normalized by the client. Each session is
owned by this MCP process and is closed on shutdown; it is not restored after a
restart. Sessions expire after the idle timeout and are limited by concurrent
session count, input characters, and output bytes. The defaults are four active
sessions, 100,000 characters and 128 MiB per session.

Call `startSpeechSession`, pass incremental fragments through
`sendSpeechText`, optionally adjust delivery with `updateSpeechSession`, then
call `endSpeechSession` to finalize the session. Use `speechSessionStatus` to poll
state and generated bytes; `cancelSpeechSession` stops generation. The MCP
client receives status and the final file path (when saving is on; sessions save off by default), **not each binary audio frame**:
standard MCP tool results do not define a live audio-chunk channel. Local
playback streams chunks as they arrive by default; use `playbackMode: "after"`
to wait for the completed WAV (requires saving on, since sessions default to save-off). Chunk-arrival playback requires a supported local
player (`ffplay`, `mpv`, `paplay`, or `aplay`); otherwise the result explains that streaming playback was unavailable (and,
when saving is on, the WAV is still saved).

### Browser streaming playback and input

MCP tool responses cannot carry live binary audio frames. For a browser UI, run
the optional same-origin WebSocket bridge alongside the HTTP MCP transport:

```sh
npm run build
node dist/src/server.js --http 8123 --browser
```

Open `http://127.0.0.1:8123/browser`. Click Connect and Start, then send text
fragments; received PCM plays in the page before the session ends. Delivery can
be changed mid-session. End finalizes the WAV; Cancel stops generation while
already received audio remains playable. A WAV lands in the MCP server's work directory only when the page's save
checkbox is checked (sessions save off by default).

Sessions keep no WAV by default — saving is off unless `saveOutput: true` is passed to `startSpeechSession`, the browser page's save checkbox is checked, or `BREEZE_TTS_SAVE_OUTPUT` is set to a recognized truthy value: streamed local playback and browser audio still work, `endSpeechSession` reports no path, and a cancelled session discards its audio instead of keeping a partial WAV. `playbackMode: "after"` normally requires the saved file, so save-off + `"after"` is rejected at session start — unless bypassed with per-call `ephemeralAfterPlayback`, the server launch flag `--ephemeral-after-playback`, or the streaming client's `--ephemeral-after-playback`, in which case each such generation is printed to the server console, played from a temporary file, and deleted afterwards.

The bridge is disabled by default and only exists in HTTP mode. It checks the
WebSocket Origin against the HTTP Host and expects same-origin use. Keep the
server bound to loopback for local use. Binding the browser bridge to a
non-loopback address requires `BREEZE_TTS_BROWSER_TOKEN`; set a long random
secret in the server environment and enter it in the page's token field. The
token is sent in the first WebSocket message, never in the URL. The server and
Breeze engine are otherwise unauthenticated; do not expose them to an
untrusted network without a trusted TLS/auth reverse proxy.

### Writing an MCP streaming client

A streaming client uses the normal MCP transport and calls the session tools in
order:

1. Call `startSpeechSession` to get a `sessionId`.
2. Send successive text fragments with `sendSpeechText`. Use `flush: true` when
you need a fragment spoken before a sentence boundary arrives.
3. Optionally call `updateSpeechSession` between fragments; the new instruction
applies to pieces queued afterward.
4. Call `endSpeechSession` to flush the final text and get the result (a WAV path when saving is on — sessions save off by default),
or `cancelSpeechSession` to stop. Poll `speechSessionStatus` for state and
received audio bytes while the session is active.

Tool calls are independent MCP requests: await each `sendSpeechText` call
before sending the next fragment if the caller needs strict text ordering. A
client should cancel any session it owns if input fails or the user interrupts,
and should not assume a session survives an MCP server restart. The server
limits each fragment to 50,000 characters and total session text to 100,000 by
default; other limits are configurable in the environment table above.

The repository includes a complete reference client at
[`examples/streaming-client.ts`](examples/streaming-client.ts). From the project
root, build the server and run:

```sh
npm install
npm run build
npm run example:streaming -- --text "Hello from a streaming MCP client." --playback stream
```

Piped text is sent incrementally:

```sh
printf 'First sentence. Second sentence.\n' | npm run example:streaming
```

For interactive use, run `npm run example:streaming` with no arguments. Enter
text lines, use `:instruction ...` to change delivery, `:status` to inspect the
session, `:end` to finalize, or `:cancel` to interrupt. `Ctrl-C` attempts to
cancel the active session. `--design DESCRIPTION` creates a voice from the
description; use `--voice ID` for a saved voice. `--no-play` skips local playback. Sessions save off by default;
`--save-output` keeps the session WAV on the server. With `--playback after`
(which needs a saved file), pass `--save-output`, or
`--ephemeral-after-playback` for a temporary file (printed to the server
console, deleted after playback) instead. `BREEZE_MCP_SERVER` can point to another built MCP server
entrypoint; the client inherits the server's Breeze environment variables.

Minimal client pseudocode (using any MCP SDK):

```text
connect to the breeze-tts-mcp server
start = callTool("startSpeechSession", { playbackMode: "stream" })
sessionId = parse_session_id(start)
for each generated_text_fragment:
    callTool("sendSpeechText", { sessionId, text: fragment })
result = callTool("endSpeechSession", { sessionId })
read the result (a WAV path only when saving was enabled); poll speechSessionStatus while generating
```

The client can observe session progress and retrieve a finished artifact, but
standard MCP does not currently define a streamed audio-chunk result. The WAV
path is on the filesystem of the machine running the MCP server; a remote MCP
client cannot assume that path is directly accessible. Local speaker playback
is streamed by the server; callers needing live audio in their own UI need a
host-specific adapter or a separate authenticated file/audio transport.

## Speaking from a shell / skills

`breeze-speak` (bin) is the same speech core as the MCP tools, for callers
without an MCP host:

```
npx tsx src/cli.ts --text "Hi." --instruction "Calm and clear."
```

`breeze-speak` keeps the batch default (saving on unless `BREEZE_TTS_SAVE_OUTPUT` is falsy): `--no-save-output` plays without writing any files; `--save-output` forces saving for one run even when `BREEZE_TTS_SAVE_OUTPUT=0` globally. CLI runs are foreground-only; background jobs live in the MCP server process and are polled with its `speechJobs` tool.

The `skill/` folder is an [Agent Skills](https://agentskills.io)-style bundle
(`speak`) that documents when and how to use the voices — symlink it so it
stays a single source of truth with the implementation:

```
ln -sfn /absolute/path/to/course-repo/breeze-tts-mcp/skill ~/.agents/skills/speak
ln -sfn /absolute/path/to/course-repo/breeze-tts-mcp/skill ~/.claude/skills/speak
```

## How playback is coordinated

Generation is serialized inside the server process (Breeze serves one request
at a time), and playback entries chain through a FIFO with their trailing
silence intact, so multi-part replies play back in submission order. On top of
that, one **machine-wide playback lock** (a bound unix socket at
`BREEZE_TTS_PLAYBACK_LOCK`) makes separately registered clients — Zed and
Claude Code, say — take turns instead of talking over each other. A holder
that crashes is detected by a failed socket connect and the lock rebinds
automatically. Limitation: the speaker of a crashed holder's detached clip may
still finish aloud over the next clip.

`speak` returns the saved WAV path so callers can replay or attach the file.

## Tests

CI (GitHub Actions, Node 20 + 22) runs the hermetic suite on every push/PR:

```
npm test            # build + all hermetic suites (no engine, no sound)
npm run test:live   # engine-dependent scripts (needs a running Breeze server)
npm run typecheck   # tsc --noEmit over src + test
```

The hermetic suites fake the engine (HTTP/WebSocket) and use a silent fake
player, so they run anywhere:

| Suite | Covers |
|---|---|
| `test/save-output.test.ts` | save on/off matrix: env, per-call, batch/streaming defaults, CLI flags |
| `test/speech-sessions.test.ts` | streaming session lifecycle, listener isolation |
| `test/streaming-wav.test.ts` | streaming WAV writer |
| `test/breeze-websocket.test.ts` | engine WS protocol; send-failure recovery |
| `test/playback-lock.test.ts` | cross-process playback lock: contention + crash recovery |
| `test/playback-resilience.test.ts` | lock-timeout recovery, hung-player watchdog, streaming gap watchdog |
| `test/split-textclean.test.ts` | sentence splitting caps, speech-text cleanup |
| `test/browser-bridge.test.ts` | browser bridge incl. auth (close 1008) and Origin (403) failures |
| `test/session-limits.test.ts` | `MAX_ACTIVE`, session text cap, idle-timeout cancel |
| `test/server-tools.test.ts` | every MCP tool's success/error contract (`isError`) vs a fake engine |
| `test/cast-cache.test.ts` | designed cast voices reused across scripts |
| `test/server-args.test.ts` | launch-arg validation (exit 2 + usage), `BREEZE_TTS_URL` normalization |
| `test/e2e-speech-sessions.ts` | full MCP-over-stdio session flow against a mock engine |

Live scripts (run manually with the engine up; `npm run test:live` chains
them, or use `npm run test:e2e` for just the first):

| Script | Covers |
|---|---|
| `test/e2e.ts` | spawns the server over stdio, drives it as a real MCP client, cycles the full voice lifecycle against the live Breeze server |
| `test/e2e-http.ts` | Streamable HTTP transport end to end |
| `test/speak-semantics.ts` | blocking-vs-background `speak` semantics |
| `test/speakscript.ts` | `{voice}` carry-mode parsing + `speakScript` integration |
| `test/directives.ts` | directive parser semantics + exact pause playback |
| `test/prod-smoke.ts` | drives the built `dist` binary over stdio like a real MCP host |

## Future work

- **Content-addressed pin store** — extract the comfyui downloads
  pipeline (the multi-GB model store with plan/seal/audit units) into a
  reusable NixOS module flake, so breeze and other consumers share one
  mechanism instead of duplicating transport work per service. Design
  discussion exists; direction agreed (the MCP layer orchestrates, the store
  owns content law).
- **Script retake tooling** — script job folders already keep per-piece wavs
  plus `manifest.json` (voice + pause gap per piece), so a 70%-perfect
  performance is retakeable. The missing piece is tooling: regenerate one
  line in place from its manifest entry and re-join without touching the
  rest.

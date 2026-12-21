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
| `BREEZE_TTS_WS_URL` | discovered from Breeze `/health` | WebSocket URL override. Set it for a custom `--ws-port`, a reverse proxy, or an engine without health discovery |
| `BREEZE_TTS_CONTROL_TIMEOUT_S` | `30` | How long a Breeze control ack (`started`, `instruction_set`, `done`, `cancelled`) may be awaited before the call fails, in seconds of engine silence (range 1–600). Audio frames and other inbound engine messages re-arm the wait, so slow generation that is still producing audio does not time out |
| `BREEZE_TTS_BROWSER_TOKEN` | unset | Required when the browser bridge listens on a non-loopback address. Enter it in the browser prompt; never put it in the URL |
| `BREEZE_TTS_MAX_SESSIONS` | `4` | Maximum concurrent streaming sessions (1–16) |
| `BREEZE_TTS_SESSION_MAX_CHARS` | `100000` | Maximum text length per session, in characters |
| `BREEZE_TTS_SESSION_MAX_BYTES` | `134217728` | Maximum audio output size per session (128 MiB) |
| `BREEZE_TTS_SESSION_IDLE_MS` | `600000` | How long an idle session stays open (10 minutes) |
| `BREEZE_TTS_SESSION_HISTORY` | `40` | Number of finished session records to keep |
| `BREEZE_TTS_VOICE` | `default` | Fallback saved voice for speak |
| `BREEZE_TTS_WORK_DIR` | `./breeze-tts-work` | Where generated items are written, under a `YYYY-MM-DD` day folder; `speakScript` jobs get a subfolder with per-piece wavs, `manifest.json` and the transcript |
| `BREEZE_TTS_SAVE_OUTPUT` | unset (batch on, streaming off) | Recognized values (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`, case-insensitive) turn saving on or off. If unset, empty, or unrecognized, batch tools save by default and streaming sessions do not. With saving off, batch tools do not write output WAVs, transcript files, or script artifacts. Playback uses memory when enabled, and streaming sessions can still send audio to live listeners. Ephemeral after-playback uses a temporary WAV, which the server deletes after playback. Per-call `saveOutput` options and `breeze-speak` flags `--no-save-output`/`--save-output` override the setting for one call |
| `BREEZE_TTS_PLAYER` | probe: ffplay, mpv, paplay, aplay | Audio player for playback. `/bin/true` disables sound |
| `BREEZE_TTS_PLAYBACK_LOCK` | tmpdir socket | Path of the machine-wide playback lock
| `BREEZE_TTS_BOOTSTRAP_VOICE` | none | WAV to seed the default voice at boot when the library lacks it (pair with the transcript row below) |
| `BREEZE_TTS_BOOTSTRAP_REF_TEXT` | none | Exact transcript of the bootstrap WAV — required with `BREEZE_TTS_BOOTSTRAP_VOICE` |

### First-run default voice

At startup the server waits for the Breeze engine (it refuses connections while the model loads) and checks whether the default voice (`BREEZE_TTS_VOICE`, "default") exists in the library. If not, it registers the bootstrapped WAV — or, without one, designs a generic warm female public-radio voice from a description and saves it under the default name. Best-effort and never blocks the server from coming up; if the engine never appears, speak still says so and `designVoice`/`saveVoice` can create the voice later.

## Tools

| Tool | Purpose |
| --- | --- |
| `speak` | Speak text aloud with voice direction. Markdown/URLs/emoji/code stripped; sentence-boundary chunking; silence between pieces; vocal-event tags like `(sigh)` supported (need cfgScale 2-3). Blocking calls hold the agent only until generation ends; clips estimated past the blocking audio budget (~45s of speech) auto-switch to background. `background: true` submits without waiting: the clip generates and plays in order after everything queued. Multi-voice scripts: `speakScript`. Set `saveOutput: false` (or `BREEZE_TTS_SAVE_OUTPUT=0`) to skip saving; when playback is enabled, audio plays from memory |
| `speakScript` | Perform a multi-voice script as one artifact: dialogue and narration with a cast of voices. Cast resolves against the library first; missing members are designed on the fly and cached for the session. `{voice:name}` marks voices, `{pause:N}` exact silence, vocal/delivery tags inline. One call, one WAV, fail-fast line attribution |
| `speechJobs` | State of recent speech jobs (queued/generating/playing/done/error) with their saved WAV paths |
| `startSpeechSession` | Start a WebSocket session in this MCP process. Set `saveOutput: true` to keep a WAV; sessions do not save by default. Local playback streams as audio arrives by default |
| `sendSpeechText` | Add text to a live session. Completed sentences start generating as they arrive; `flush` sends any buffered text immediately |
| `updateSpeechSession` | Change the delivery instruction for pieces queued after the update |
| `endSpeechSession` | Flush remaining text, end the session, and return its duration and WAV path when saving is on |
| `cancelSpeechSession` | Stop generation. If saving is on and the received audio forms a valid WAV, keep it as a partial file; otherwise discard it |
| `speechSessionStatus` | Get a session's status, bytes received, and WAV path when available. Omit `sessionId` to list recent sessions |
| `designVoice` | Invent a voice from a description alone, optionally save it permanently |
| `saveVoice` | Register an existing WAV + its exact transcript as a voice (named = permanent) |
| `listVoices` | List saved and session-cached voices |
| `deleteVoice` | Drop a voice from server memory (the `.breeze` file is kept by design) |

### Streaming session behavior

The client discovers the engine's WebSocket port from `GET /health` (`ws_port`).
Set `BREEZE_TTS_WS_URL` if the engine is behind a proxy or health discovery is
unavailable. The engine must support WebSockets. The ready frame can label
signed 16-bit little-endian PCM as `s16le` or `pcm_s16le`; the client accepts
both and normalizes them.

Sessions belong to this MCP process. The server closes them on shutdown and
does not restore them after a restart. Idle sessions expire. The server limits
concurrent sessions, input characters, and output bytes. Defaults are four
active sessions, 100,000 characters, and 128 MiB per session.

Session text is spoken in the same sentence-boundary pieces `speak` uses (at
most 300 characters each), submitted piece by piece over the WebSocket, so one
Breeze generation pass never has to cover an arbitrarily long text. A session
only reports success when the engine has spoken every accepted character and
at least some audio arrived; text the engine dropped, or a `done` with no
audio, ends the session as an error instead of returning partial audio.

Start with `startSpeechSession`. Send fragments with `sendSpeechText`; use
`updateSpeechSession` to change delivery, then `endSpeechSession` to finish.
Use `speechSessionStatus` to check the state and bytes received. Use
`cancelSpeechSession` to stop generation.

MCP results carry session status and, when saving is on, the final WAV path.
They do not carry live audio frames. By default, local playback streams chunks
as they arrive. Set `playbackMode: "after"` to wait for the complete WAV; this requires
saving unless `ephemeralAfterPlayback` is enabled. Chunk-by-chunk playback needs
a supported local player (`ffplay`, `mpv`, `paplay`, or `aplay`). If no suitable
player is available, the result says streaming playback was unavailable. The
WAV is still saved when saving is on.

### Browser streaming playback and input

Standard MCP tool results cannot carry live audio frames. For browser playback,
run the HTTP MCP server with the optional same-origin WebSocket bridge:

```sh
npm run build
node dist/src/server.js --http 8123 --browser
```

Open `http://127.0.0.1:8123/browser`. Click Connect, then Start session. Send
text fragments to play them as they arrive. You can change the delivery
instruction during the session. Click End session to finish, or Cancel
generation to stop while keeping received audio playable. The page saves a WAV
in the MCP server's work directory only when you select **Save session WAV on
the server**. Sessions do not save by default.

Streaming sessions do not save a WAV by default. To save one, pass `saveOutput: true` to `startSpeechSession`, select the browser page's save checkbox, or set `BREEZE_TTS_SAVE_OUTPUT` to a recognized truthy value. Without saving, local and browser playback still work. `endSpeechSession` normally returns no path, and cancelling discards the audio instead of keeping a partial WAV.

`playbackMode: "after"` requires a saved WAV, so the server rejects it when saving is off. To allow it, pass `ephemeralAfterPlayback`, start the server with `--ephemeral-after-playback`, or run the streaming client with `--ephemeral-after-playback`. When playback is enabled, the server logs the temporary WAV's path, plays it, and deletes it afterward.

The bridge is off by default and only runs in HTTP mode. It accepts WebSocket
connections only when the request Origin matches the HTTP Host. Keep the server
bound to loopback for local use. If you bind it to another address, set
`BREEZE_TTS_BROWSER_TOKEN` to a long random secret and enter it on the page.
The browser sends the token in the first WebSocket message, never in the URL.
The server and Breeze engine have no other authentication. Do not expose them
to an untrusted network without a trusted TLS/auth reverse proxy.

### Writing an MCP streaming client

Use the normal MCP transport and call the session tools in this order:

1. Start with `startSpeechSession` to get a `sessionId`.
2. Send text fragments with `sendSpeechText`. Set `flush: true` to speak a
   fragment before a sentence boundary arrives.
3. To change delivery, call `updateSpeechSession` between fragments. The new
   instruction applies to pieces queued after the update.
4. Finish with `endSpeechSession` to flush the final text and get the result. If
   saving is on, the result includes a WAV path. Use `cancelSpeechSession` to
   stop instead. Poll `speechSessionStatus` for the session state and received
   audio bytes while it is active.

Each tool call is a separate MCP request. If text order matters, wait for each
`sendSpeechText` call to finish before sending the next fragment. Cancel a
session if input fails or the user interrupts. Sessions do not survive an MCP
server restart. By default, each fragment can contain up to 50,000 characters
and a session can contain up to 100,000 characters. The environment table lists
other configurable limits.

See the reference client at
[`examples/streaming-client.ts`](examples/streaming-client.ts). From the project
root, build the server, then run:

```sh
npm install
npm run build
npm run example:streaming -- --text "Hello from a streaming MCP client." --playback stream
```

To send piped text incrementally:

```sh
printf 'First sentence. Second sentence.\n' | npm run example:streaming
```

Run `npm run example:streaming` with no arguments to use the client
interactively. Enter text one line at a time. Use `:instruction ...` to change
delivery, `:status` to check the session, `:end` to finish, or `:cancel` to
stop. Press `Ctrl-C`; the client will try to cancel the active session.

Use `--design DESCRIPTION` to create a voice or `--voice ID` to select a saved
one. Add `--no-play` to disable local playback. Sessions do not save a WAV by
default; use `--save-output` to keep one on the server. `--playback after` needs
a saved WAV. Add `--save-output` or use `--ephemeral-after-playback` to play
from a temporary WAV instead. When playback is enabled, the server logs the temporary file's path and
deletes it afterward. Set `BREEZE_MCP_SERVER` to the path of another built
MCP server entrypoint; the client inherits that server's Breeze environment
variables.

Minimal pseudocode for an MCP SDK client:

```text
connect to the breeze-tts-mcp server
start = callTool("startSpeechSession", { playbackMode: "stream" })
sessionId = parse_session_id(start)
for each generated_text_fragment:
    callTool("sendSpeechText", { sessionId, text: fragment })
result = callTool("endSpeechSession", { sessionId })
read the result (a WAV path only when saving was enabled); poll speechSessionStatus while generating
```

Clients can track session progress and get the finished WAV when saving is on,
but standard MCP tool results do not include streamed audio chunks. The WAV
path points to a file on the MCP server's machine, so a remote client may not
be able to open it. The server streams audio to local speakers. To play live
audio in your own UI, use a host-specific adapter or a separate authenticated
file/audio transport.

## Speaking from a shell / skills

`breeze-speak` (bin) is the same speech core as the MCP tools, for callers
without an MCP host:

```
npx tsx src/cli.ts --text "Hi." --instruction "Calm and clear."
```

By default, `breeze-speak` saves output unless `BREEZE_TTS_SAVE_OUTPUT` is set
to a recognized false value. Use `--no-save-output` to play without writing
files. Use `--save-output` to save one run even when
`BREEZE_TTS_SAVE_OUTPUT=0`. CLI runs are foreground-only; background jobs run
in the MCP server process and can be checked with its `speechJobs` tool.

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
| `test/session-truncation.test.ts` | session vs `speak` completeness: piece sizes, duration, tail decay, dropped-text and no-audio errors, idle-based control timeout, gateway take |
| `test/streaming-wav.test.ts` | streaming WAV writer |
| `test/breeze-websocket.test.ts` | engine WS protocol; send-failure recovery |
| `test/control-timeout.test.ts` | `BREEZE_TTS_CONTROL_TIMEOUT_S` override on control acks |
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

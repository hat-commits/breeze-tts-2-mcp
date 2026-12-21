import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";

// Speech-session truncation regression: a session must never report success
// with partial audio. A session take has to match the one-shot `speak`
// reference for the same text (duration within ~0.5s) and decay into
// near-silence at the end instead of ending at full voice mid-word.
//
// The fake engine models the documented Breeze WebSocket session protocol
// (apps/server/ws_api.cpp of Breeze-TTS-2.cpp): text is buffered and drained
// on sentence boundaries, each piece is announced with a `speaking` echo and
// streamed as PCM frames, `end` forces the buffer out and is answered with
// `done` once everything queued has been spoken. Like the real engine, one
// generation pass covers one piece and is frame-capped (`max_new_tokens`,
// which the WebSocket start message cannot raise), so an over-long single
// piece ends mid-word at full voice while the engine still reports `done`.
// The voice_id the session starts with selects the fake's connection mode
// (BREEZE_TTS_WS_URL is captured at module load, so there is one server).
//
// The control timeout is a module-load const: set it before importing the
// session code (this file runs as its own process, like the other suites).
process.env.BREEZE_TTS_CONTROL_TIMEOUT_S = "1";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-truncation-"));
const savedEnv = {
	wsUrl: process.env.BREEZE_TTS_WS_URL,
	url: process.env.BREEZE_TTS_URL,
	workDir: process.env.BREEZE_TTS_WORK_DIR,
	player: process.env.BREEZE_TTS_PLAYER,
	saveOutput: process.env.BREEZE_TTS_SAVE_OUTPUT,
};
process.env.BREEZE_TTS_WORK_DIR = root;
process.env.BREEZE_TTS_PLAYER = "/bin/true";
delete process.env.BREEZE_TTS_SAVE_OUTPUT;

const SAMPLE_RATE = 24_000;
const FRAME_MS = 80; // 12.5 frames/s, one frame per generated token
const PAUSE_MS = 400; // speak inserts this between pieces and at both ends
// Frame cap per piece, set between the split pieces' frame counts and the
// whole-text counts: a 343-character single piece needs 286 frames (and the
// 478-character one 398) so both are cut at 260, while the sentence-boundary
// pieces the fix sends need at most 238.
const PIECE_FRAME_CAP = 260;

const VOICE_DEFAULT = "v-test";
const VOICE_STUCK_TAIL = "v-stuck-tail";
const VOICE_MUTE = "v-mute";
const VOICE_SLOW = "v-slow";

// --- shared synthesis: deterministic voice-ish PCM with a natural decay ---

function synthesizePiece(text: string, capFrames = Infinity): Buffer {
	const seconds = text.length / 15; // engine estimate: ~15 weighted chars/s
	const frames = Math.min(Math.ceil(seconds * 1000 / FRAME_MS), capFrames);
	const samples = frames * (SAMPLE_RATE * FRAME_MS / 1000);
	const pcm = Buffer.alloc(samples * 2);
	let phase = 0;
	let seed = 987_654;
	const noise = () => {
		seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
		return seed / 0x3fffffff - 1;
	};
	for (let i = 0; i < samples; i++) {
		const t = i / SAMPLE_RATE;
		const f0 = 180 + 12 * Math.sin(2 * Math.PI * 4.5 * t);
		const env = 0.32 + 0.12 * Math.sin(2 * Math.PI * 3 * t + 1);
		const v = Math.sin(2 * Math.PI * f0 * t + phase)
			+ 0.5 * Math.sin(4 * Math.PI * f0 * t + phase / 3)
			+ 0.25 * Math.sin(6 * Math.PI * f0 * t + phase / 7)
			+ 0.15 * noise();
		phase += 0.00001;
		let amp = env * v;
		// every complete piece decays into ~600ms of near-silence; a piece cut
		// at the frame cap stays at full voice to its last sample
		const fromEnd = (samples - i) / SAMPLE_RATE;
		if (fromEnd < 0.6) amp *= Math.exp(-((0.6 - fromEnd) * 1000) / 150);
		pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(amp * 22000))), i * 2);
	}
	return pcm;
}

function rms(pcm: Buffer, fromSample: number, toSample: number): number {
	let sum = 0;
	let count = 0;
	for (let i = Math.max(0, fromSample); i < Math.min(pcm.length / 2, toSample); i++) {
		const sample = pcm.readInt16LE(44 + i * 2);
		sum += sample * sample;
		count++;
	}
	return count === 0 ? 0 : Math.sqrt(sum / count);
}

/** Truncation detector: a complete take decays into near-silence; a truncated one is still at full voice. */
function assertNaturalDecay(pcm: Buffer): void {
	const samples = (pcm.length - 44) / 2;
	const bodyRms = rms(pcm, 0, samples - 24_000);
	const final150 = rms(pcm, samples - 3_600, samples);
	const preceding350 = rms(pcm, samples - 3_600 - 8_400, samples - 3_600);
	assert.ok(
		final150 < 0.4 * preceding350,
		`take is still at full voice in the final 150ms (rms ${Math.round(final150)} vs ${Math.round(preceding350)} before it)`,
	);
	assert.ok(
		final150 < 0.4 * bodyRms,
		`take does not decay into near-silence (final 150ms rms ${Math.round(final150)} vs body rms ${Math.round(bodyRms)})`,
	);
}

function secondsOf(pcm: Buffer): number {
	return (pcm.length - 44) / 2 / SAMPLE_RATE;
}

// --- fake Breeze HTTP endpoint: the speak reference generates each piece completely ---

const speakPieces: string[] = [];
const fakeHttp = http.createServer((req, res) => {
	if (req.url !== "/v1/audio/speech") {
		res.writeHead(404).end();
		return;
	}
	let body = "";
	req.setEncoding("utf8");
	req.on("data", (chunk) => { body += chunk; });
	req.on("end", () => {
		const text = new URLSearchParams(body).get("text") ?? "";
		speakPieces.push(text);
		res.writeHead(200, { "Content-Type": "application/octet-stream" });
		res.end(synthesizePiece(text));
	});
});
fakeHttp.listen(0, "127.0.0.1");
await once(fakeHttp, "listening");
const httpAddress = fakeHttp.address();
if (!httpAddress || typeof httpAddress === "string") throw new Error("fake Breeze HTTP failed to bind");
process.env.BREEZE_TTS_URL = `http://127.0.0.1:${httpAddress.port}`;

// --- fake Breeze WebSocket engine (protocol-faithful) ---

/** Every piece the fake engine starts, across connections. */
const spoken: string[] = [];

const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const wsAddress = wss.address();
if (!wsAddress || typeof wsAddress === "string") throw new Error("fake Breeze socket failed to bind");
process.env.BREEZE_TTS_WS_URL = `ws://127.0.0.1:${wsAddress.port}`;

const BUDGET = 600;
const sentenceEnd = (text: string, i: number) =>
	".!?;".includes(text[i]) && (i + 1 >= text.length || text[i + 1] === " " || text[i + 1] === "\n");

wss.on("connection", (socket) => {
	const session = {
		started: false,
		quit: false,
		ending: false,
		cancel: false,
		queue: [] as string[],
		buffer: "",
		stuckTail: false,
		mute: false,
		frameDelayMs: 0,
	};
	const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message));
	const waiters: Array<() => void> = [];
	const notify = () => {
		for (const waiter of waiters.splice(0)) waiter();
	};
	const waitFor = (predicate: () => boolean) => new Promise<void>((resolve) => {
		const waiter = () => {
			if (predicate()) resolve();
			else waiters.push(waiter);
		};
		waiter();
	});
	socket.on("close", () => { session.quit = true; notify(); });
	socket.on("error", () => { session.quit = true; notify(); });
	send({ type: "ready", sample_rate: SAMPLE_RATE, format: "pcm_s16le" });

	const speaker = async () => {
		for (;;) {
			await waitFor(() => session.quit || session.queue.length > 0 || session.ending);
			if (session.quit) return;
			if (session.queue.length === 0) {
				// `end` arrived with nothing left to speak, so the speaker owns done
				session.ending = false;
				send({ type: "done" });
				continue;
			}
			const piece = session.queue.shift()!;
			if (session.cancel) { session.cancel = false; continue; }
			send({ type: "speaking", text: piece });
			spoken.push(piece);
			if (!session.mute) {
				const pcm = synthesizePiece(piece, PIECE_FRAME_CAP);
				const frameSamples = SAMPLE_RATE * FRAME_MS / 1000;
				const frames = Math.ceil(pcm.length / 2 / frameSamples);
				for (let frame = 0; frame < frames; frame++) {
					if (session.quit) return;
					const from = frame * frameSamples;
					const to = Math.min((frame + 1) * frameSamples, pcm.length / 2);
					socket.send(pcm.subarray(from * 2, to * 2), { binary: true });
					if (session.frameDelayMs > 0) {
						await new Promise((resolve) => setTimeout(resolve, session.frameDelayMs));
					}
				}
			}
			if (session.cancel) { send({ type: "cancelled" }); session.cancel = false; continue; }
			if (session.queue.length === 0 && session.ending) {
				session.ending = false;
				send({ type: "done" });
			}
		}
	};
	void speaker();

	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string; text?: string; voice_id?: string };
		if (message.type === "start") {
			session.started = true;
			session.queue = [];
			session.buffer = "";
			session.cancel = false;
			session.stuckTail = message.voice_id === VOICE_STUCK_TAIL;
			session.mute = message.voice_id === VOICE_MUTE;
			session.frameDelayMs = message.voice_id === VOICE_SLOW ? 8 : 0;
			send({ type: "started", voice_id: message.voice_id ?? "designed" });
			return;
		}
		if (!session.started) { send({ type: "error", message: "send start first" }); return; }
		if (message.type === "instruction") {
			send({ type: "instruction_set" });
		} else if (message.type === "text" || message.type === "flush" || message.type === "end") {
			session.buffer += message.text ?? "";
			const force = message.type !== "text";
			let cut = 0;
			for (let i = 0; i < session.buffer.length; i++) {
				if (sentenceEnd(session.buffer, i)) cut = i + 1;
			}
			if (!cut && !force && session.buffer.length > BUDGET) {
				const space = session.buffer.lastIndexOf(" ");
				if (space !== -1) cut = space + 1;
			}
			if (force) cut = session.buffer.length;
			if (session.stuckTail && force) {
				// pre-2026-09-02 drain: only up to the last full stop leaves the buffer
				cut = 0;
				for (let i = 0; i < session.buffer.length; i++) {
					if (sentenceEnd(session.buffer, i)) cut = i + 1;
				}
			}
			if (cut > 0) {
				// client text arrives pre-split, so the drained buffer is one piece
				const piece = session.buffer.slice(0, cut).replace(/^ +/, "");
				session.buffer = session.buffer.slice(cut);
				if (piece) session.queue.push(piece);
			}
			if (message.type === "end") session.ending = true;
			notify();
		} else if (message.type === "cancel") {
			session.queue = [];
			session.buffer = "";
			session.ending = false;
			notify();
		}
	});
});

/** speak the same text through the one-shot reference path and return its WAV. */
async function speakReference(text: string): Promise<{ pcm: Buffer; speechSeconds: number; pieces: string[] }> {
	const speech = await import("../src/speech.ts");
	speakPieces.length = 0;
	const job = await speech.speakText({ text, play: false, saveOutput: true });
	assert.equal(job.status, "done", `speak reference job failed: ${job.error}`);
	assert.ok(job.wavPath, "speak reference saved no WAV");
	const pcm = await fs.readFile(job.wavPath!);
	assertNaturalDecay(pcm);
	// subtract the fixed silence beats speak inserts around its pieces
	const silenceSeconds = (speakPieces.length + 1) * PAUSE_MS / 1000;
	return { pcm, speechSeconds: secondsOf(pcm) - silenceSeconds, pieces: [...speakPieces] };
}

async function runSession(text: string, flush: boolean, voiceId = VOICE_DEFAULT, finalText?: string) {
	const sessions = await import("../src/speechSessions.ts");
	const started = await sessions.startSpeechSession({ voiceId, play: false, saveOutput: true });
	await sessions.sendSpeechText(started.id, text, flush);
	const finished = await sessions.endSpeechSession(started.id, finalText);
	assert.equal(finished.state, "done");
	assert.ok(finished.wavPath, "session must save its WAV");
	const pcm = await fs.readFile(finished.wavPath!);
	return { finished, pcm, seconds: secondsOf(pcm) };
}

const REPRO_LONG =
	"She begins to hum, a low-frequency vibration that resonates through your shaft and into your pelvis, turning the pleasure into something heavy and aching. She licks an upward spiral, her tongue flicking rapidly against the glans, before swallowing you once more, her throat tightening and relaxing in a rhythmic squeeze that mimics a heartbeat";
const REPRO_SHORT = "Oh... god... June... please... you're so good at this...";
const REPRO_MULTI =
	"The morning light spills across the kitchen table while the kettle clicks and hums, and outside a delivery truck brakes with a squeal, then idles. She stirs her coffee twice, sets the spoon down, and reads the same line of the letter four times before she understands it. When she finally looks up, her eyes are wet, and the words she rehearsed all night come out as a whisper.";

try {
	// 1. The ~350-character reproduction: flushed whole, the engine's frame
	//    cap cuts an over-long single piece mid-word at full voice. The
	//    session must send speak-sized pieces instead and match the reference.
	{
		const mark = spoken.length;
		const reference = await speakReference(REPRO_LONG);
		const session = await runSession(REPRO_LONG, true);
		assert.ok(
			Math.abs(session.seconds - reference.speechSeconds) < 0.5,
			`session take is ${session.seconds.toFixed(2)}s but speak produced ${reference.speechSeconds.toFixed(2)}s of speech`,
		);
		assertNaturalDecay(session.pcm);
		assert.deepEqual(
			spoken.slice(mark), reference.pieces,
			"the session must speak the same sentence-boundary pieces speak sends",
		);
	}

	// 2. Multi-sentence text over 400 characters, both flushed whole and
	//    streamed without flush: same story, same check.
	for (const flush of [true, false]) {
		const reference = await speakReference(REPRO_MULTI);
		const session = await runSession(REPRO_MULTI, flush);
		assert.ok(
			Math.abs(session.seconds - reference.speechSeconds) < 0.5,
			`(${flush ? "flush" : "text"}) session take is ${session.seconds.toFixed(2)}s but speak produced ${reference.speechSeconds.toFixed(2)}s`,
		);
		assertNaturalDecay(session.pcm);
	}

	// 3. A short single-chunk line still goes out and completes as one piece.
	{
		const mark = spoken.length;
		const reference = await speakReference(REPRO_SHORT);
		const session = await runSession(REPRO_SHORT, true);
		assert.ok(Math.abs(session.seconds - reference.speechSeconds) < 0.5, "short line duration must match speak");
		assertNaturalDecay(session.pcm);
		assert.equal(spoken.length - mark, 1, "a short line stays a single piece");
	}

	// 4. Engine loses accepted text (old engines leave the trailing partial
	//    stuck in the buffer at end): the session must fail loudly, never
	//    report success with the partial audio.
	{
		const sessions = await import("../src/speechSessions.ts");
		const started = await sessions.startSpeechSession({ voiceId: VOICE_STUCK_TAIL, play: false, saveOutput: true });
		await sessions.sendSpeechText(started.id, "One two three four. Trailing fragment with no terminator", true);
		await assert.rejects(
			sessions.endSpeechSession(started.id),
			/without speaking \d+ of \d+ accepted characters/,
		);
		const failed = sessions.getSpeechSession(started.id);
		assert.equal(failed.state, "error");
		assert.equal(failed.wavPath, undefined, "an incomplete take must not be reported as saved");
	}

	// 5. Engine reports done without generating any audio for accepted text:
	//    the no-audio session result must be an explicit error.
	{
		const sessions = await import("../src/speechSessions.ts");
		const started = await sessions.startSpeechSession({ voiceId: VOICE_MUTE, play: false, saveOutput: true });
		await sessions.sendSpeechText(started.id, "Any accepted line.", true);
		await assert.rejects(
			sessions.endSpeechSession(started.id),
			/without generating any audio/,
		);
		const failed = sessions.getSpeechSession(started.id);
		assert.equal(failed.state, "error");
		assert.equal(failed.wavPath, undefined, "no WAV may be reported when no audio was generated");
	}

	// 6. Slow generation with audio actively flowing must not trip the
	//    control timeout: the done wait is event-driven, failing only after
	//    engine silence (here 1s via BREEZE_TTS_CONTROL_TIMEOUT_S).
	{
		const reference = await speakReference(REPRO_LONG);
		const session = await runSession(REPRO_LONG, true, VOICE_SLOW);
		assert.ok(
			Math.abs(session.seconds - reference.speechSeconds) < 0.5,
			`slow-engine session take is ${session.seconds.toFixed(2)}s but speak produced ${reference.speechSeconds.toFixed(2)}s`,
		);
		assertNaturalDecay(session.pcm);
	}

	// 7. The /browser-ws gateway surfaces the same fix: its `done` result
	//    carries the complete take and every PCM byte, not a truncated one.
	{
		const mark = spoken.length;
		const reference = await speakReference(REPRO_LONG);
		const { installBrowserBridge } = await import("../src/browserBridge.ts");
		const server = http.createServer((req, res) => { res.writeHead(404).end(); });
		const bridge = installBrowserBridge(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("browser bridge server failed to bind");
		const origin = `http://127.0.0.1:${address.port}`;
		try {
			const socket = new WebSocket(`ws://127.0.0.1:${address.port}/browser-ws`, { headers: { Origin: origin } });
			const results: Array<Record<string, unknown>> = [];
			let audioBytes = 0;
			socket.on("message", (data, isBinary) => {
				if (isBinary) { audioBytes += (data as Buffer).length; return; }
				results.push(JSON.parse(data.toString()) as Record<string, unknown>);
			});
			await once(socket, "open");
			await new Promise((resolve) => setTimeout(resolve, 100));
			socket.send(JSON.stringify({ type: "start", voiceId: VOICE_DEFAULT, saveOutput: true }));
			await new Promise((resolve) => setTimeout(resolve, 200));
			socket.send(JSON.stringify({ type: "text", text: REPRO_LONG, flush: true }));
			socket.send(JSON.stringify({ type: "end" }));
			const deadline = Date.now() + 30_000;
			for (;;) {
				const done = results.find((message) => message.type === "done" || message.type === "error");
				if (done) {
					assert.equal(done.type, "done", `gateway errored: ${JSON.stringify(done)}`);
					const duration = Number(done.duration);
					assert.ok(
						Math.abs(duration - reference.speechSeconds) < 0.5,
						`gateway take is ${duration.toFixed(2)}s but speak produced ${reference.speechSeconds.toFixed(2)}s`,
					);
					const speechBytes = reference.pcm.length - 44 - (reference.pieces.length + 1) * PAUSE_MS / 1000 * SAMPLE_RATE * 2;
					assert.equal(audioBytes, speechBytes, "gateway must forward every PCM byte of the take");
					assert.deepEqual(spoken.slice(mark), reference.pieces, "gateway session must use speak-sized pieces");
					break;
				}
				if (Date.now() > deadline) throw new Error("gateway session never finished");
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			socket.close();
		} finally {
			bridge.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	console.log("SESSION_TRUNCATION_OK");
} finally {
	await (await import("../src/speechSessions.ts")).shutdownSpeechSessions().catch(() => {});
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete (process.env as Record<string, string | undefined>)[key];
		else (process.env as Record<string, string | undefined>)[key] = value;
	}
	await new Promise<void>((resolve) => wss.close(() => resolve()));
	await new Promise<void>((resolve) => fakeHttp.close(() => resolve()));
	await fs.rm(root, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";

// Limits are module-load consts: env must be set before importing
// speechSessions (this file runs as its own process, like the other suites).
const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-session-limits-"));
process.env.BREEZE_TTS_WORK_DIR = root;
process.env.BREEZE_TTS_PLAYER = "/bin/true";
process.env.BREEZE_TTS_PLAYBACK_LOCK = path.join(root, "playback.sock");
process.env.BREEZE_TTS_MAX_SESSIONS = "1";
process.env.BREEZE_TTS_SESSION_MAX_CHARS = "1000";
process.env.BREEZE_TTS_SESSION_IDLE_MS = "300";
delete process.env.BREEZE_TTS_SAVE_OUTPUT;

const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const address = wss.address();
if (!address || typeof address === "string") throw new Error("fake Breeze socket failed to bind");
process.env.BREEZE_TTS_WS_URL = `ws://127.0.0.1:${address.port}`;
wss.on("connection", (socket) => {
	socket.send(JSON.stringify({ type: "ready", sample_rate: 24000, format: "pcm_s16le" }));
	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string; text?: string };
		if (message.type === "start") socket.send(JSON.stringify({ type: "started", voice_id: "test-voice" }));
		if (message.type === "text" || message.type === "flush") {
			socket.send(JSON.stringify({ type: "speaking", text: message.text }));
			socket.send(Buffer.from([1, 0, 2, 0]));
		}
		if (message.type === "end") {
			// the engine protocol speaks end text (speaking echo + audio) before "done"
			if (message.text) {
				socket.send(JSON.stringify({ type: "speaking", text: message.text }));
				socket.send(Buffer.from([1, 0, 2, 0]));
			}
			socket.send(JSON.stringify({ type: "done" }));
		}
		if (message.type === "cancel") socket.send(JSON.stringify({ type: "cancelled" }));
	});
});

const sessions = await import("../src/speechSessions.ts");
try {
	// MAX_ACTIVE: one active session fills the only slot.
	const first = await sessions.startSpeechSession({ voiceId: "test-voice", play: false });
	assert.equal(first.state, "generating");
	await assert.rejects(
		sessions.startSpeechSession({ voiceId: "test-voice", play: false }),
		/At most 1 speech sessions may be active/,
	);

	// Session text cap: a single over-limit send is rejected whole.
	await assert.rejects(
		sessions.sendSpeechText(first.id, "x".repeat(1001)),
		/exceeds the 1000-character limit/,
	);
	// A within-limit send still works afterwards.
	await sessions.sendSpeechText(first.id, "Within the limit.");

	// Idle timeout (300ms env seam): an untouched session is cancelled.
	await new Promise((resolve) => setTimeout(resolve, 900));
	assert.equal(sessions.getSpeechSession(first.id)?.state, "cancelled");

	// The idle-cancelled session frees the active slot.
	const second = await sessions.startSpeechSession({ voiceId: "test-voice", play: false });
	assert.equal(second.state, "generating");
	await sessions.endSpeechSession(second.id);

	console.log("SESSION_LIMITS_OK");
} finally {
	await sessions.shutdownSpeechSessions().catch(() => {});
	await new Promise<void>((resolve) => wss.close(() => resolve()));
	await fs.rm(root, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-sessions-"));
const previousUrl = process.env.BREEZE_TTS_WS_URL;
const previousWorkDir = process.env.BREEZE_TTS_WORK_DIR;
const previousPlayer = process.env.BREEZE_TTS_PLAYER;
const previousLock = process.env.BREEZE_TTS_PLAYBACK_LOCK;
const capturePath = path.join(root, "played.pcm");
const fakePlayer = path.join(root, "aplay");
await fs.writeFile(fakePlayer, '#!/bin/sh\ncat > "$BREEZE_TEST_CAPTURE"\n', { mode: 0o755 });
process.env.BREEZE_TEST_CAPTURE = capturePath;
process.env.BREEZE_TTS_PLAYER = fakePlayer;
process.env.BREEZE_TTS_PLAYBACK_LOCK = path.join(root, "playback.sock");
process.env.BREEZE_TTS_WS_URL = "ws://127.0.0.1:1"; // replaced after allocating the ephemeral port below
process.env.BREEZE_TTS_WORK_DIR = root;
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const address = wss.address();
if (!address || typeof address === "string") throw new Error("fake Breeze socket failed to bind");
process.env.BREEZE_TTS_WS_URL = `ws://127.0.0.1:${address.port}`;

wss.on("connection", (socket) => {
	socket.send(JSON.stringify({ type: "ready", sample_rate: 24000, format: "pcm_s16le" }));
	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string; text?: string; instruction?: string };
		if (message.type === "start") socket.send(JSON.stringify({ type: "started", voice_id: "test-voice" }));
		if (message.type === "text" || message.type === "flush") {
			socket.send(JSON.stringify({ type: "speaking", text: message.text }));
			socket.send(Buffer.from([1, 0, 2, 0]));
		}
		if (message.type === "instruction") socket.send(JSON.stringify({ type: "instruction_set" }));
		if (message.type === "end") socket.send(JSON.stringify({ type: "done" }));
		if (message.type === "cancel") socket.send(JSON.stringify({ type: "cancelled" }));
	});
});

try {
	const sessions = await import("../src/speechSessions.ts");
	const started = await sessions.startSpeechSession({ voiceId: "test-voice", play: true, playbackMode: "stream" });
	assert.equal(started.state, "generating");
	await sessions.sendSpeechText(started.id, "First sentence.");
	await sessions.updateSpeechInstruction(started.id, "Speak softly.");
	const finished = await sessions.endSpeechSession(started.id, "Last sentence.");
	assert.equal(finished.state, "done");
	assert.equal(finished.bytesReceived, 4);
	assert.ok(finished.wavPath);
	const wav = await fs.readFile(finished.wavPath!);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.deepEqual(wav.subarray(44), Buffer.from([1, 0, 2, 0]));
	assert.deepEqual(await fs.readFile(capturePath), Buffer.from([1, 0, 2, 0]));
	assert.equal(sessions.getSpeechSession(started.id).state, "done");

	const cancelled = await sessions.startSpeechSession({ voiceId: "test-voice", play: false });
	const result = await sessions.cancelSpeechSession(cancelled.id);
	assert.equal(result.state, "cancelled");
	assert.equal(result.wavPath, undefined);
	console.log("SPEECH_SESSIONS_OK");
} finally {
	await (await import("../src/speechSessions.ts")).shutdownSpeechSessions();
	await new Promise<void>((resolve) => wss.close(() => resolve()));
	if (previousUrl === undefined) delete process.env.BREEZE_TTS_WS_URL;
	else process.env.BREEZE_TTS_WS_URL = previousUrl;
	if (previousWorkDir === undefined) delete process.env.BREEZE_TTS_WORK_DIR;
	else process.env.BREEZE_TTS_WORK_DIR = previousWorkDir;
	if (previousPlayer === undefined) delete process.env.BREEZE_TTS_PLAYER;
	else process.env.BREEZE_TTS_PLAYER = previousPlayer;
	if (previousLock === undefined) delete process.env.BREEZE_TTS_PLAYBACK_LOCK;
	else process.env.BREEZE_TTS_PLAYBACK_LOCK = previousLock;
	delete process.env.BREEZE_TEST_CAPTURE;
	await fs.rm(root, { recursive: true, force: true });
}

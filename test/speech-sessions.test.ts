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
const previousSaveOutput = process.env.BREEZE_TTS_SAVE_OUTPUT;
const capturePath = path.join(root, "played.pcm");
const fakePlayer = path.join(root, "aplay");
await fs.writeFile(fakePlayer, '#!/bin/sh\ncat > "$BREEZE_TEST_CAPTURE"\n', { mode: 0o755 });
process.env.BREEZE_TEST_CAPTURE = capturePath;
process.env.BREEZE_TTS_PLAYER = fakePlayer;
process.env.BREEZE_TTS_PLAYBACK_LOCK = path.join(root, "playback.sock");
process.env.BREEZE_TTS_WS_URL = "ws://127.0.0.1:1"; // replaced after allocating the ephemeral port below
process.env.BREEZE_TTS_WORK_DIR = root;
delete process.env.BREEZE_TTS_SAVE_OUTPUT;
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

function dayKey(date = new Date()): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

try {
	const sessions = await import("../src/speechSessions.ts");
	const speech = await import("../src/speech.ts");
	const started = await sessions.startSpeechSession({ voiceId: "test-voice", play: true, playbackMode: "stream", saveOutput: true });
	assert.equal(started.state, "generating");
	assert.equal(started.saveOutput, true);
	await sessions.sendSpeechText(started.id, "First sentence.");
	await sessions.updateSpeechInstruction(started.id, "Speak softly.");
	const finished = await sessions.endSpeechSession(started.id, "Last sentence.");
	assert.equal(finished.state, "done");
	assert.equal(finished.bytesReceived, 8);
	assert.ok(finished.wavPath);
	const wav = await fs.readFile(finished.wavPath!);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.deepEqual(wav.subarray(44), Buffer.from([1, 0, 2, 0, 1, 0, 2, 0]));
	assert.deepEqual(await fs.readFile(capturePath), Buffer.from([1, 0, 2, 0, 1, 0, 2, 0]));
	assert.equal(sessions.getSpeechSession(started.id).state, "done");

	const cancelled = await sessions.startSpeechSession({ voiceId: "test-voice", play: false });
	const result = await sessions.cancelSpeechSession(cancelled.id);
	assert.equal(result.state, "cancelled");
	assert.equal(result.wavPath, undefined);

	// Reject playbackMode "after" at startup when saving is off and no bypass is set.
	await assert.rejects(
		sessions.startSpeechSession({
			voiceId: "test-voice",
			play: true,
			playbackMode: "after",
			saveOutput: false,
		}),
		/playbackMode 'after' needs a saved WAV/,
	);

	// Streaming sessions do not save by default, so playbackMode "after"
	// needs saveOutput: true unless the temporary-file bypass is enabled.
	await assert.rejects(
		sessions.startSpeechSession({
			voiceId: "test-voice",
			play: true,
			playbackMode: "after",
		}),
		/playbackMode 'after' needs a saved WAV/,
	);

	// With saving disabled, live playback still works and no file is written.
	// The session snapshot has no WAV path.
	const unsaved = await sessions.startSpeechSession({
		voiceId: "test-voice",
		play: true,
		playbackMode: "stream",
		saveOutput: false,
	});
	assert.equal(unsaved.saveOutput, false);
	assert.equal(unsaved.ephemeralAfterPlayback, false);
	await sessions.sendSpeechText(unsaved.id, "Not saved.");
	const unsavedFinished = await sessions.endSpeechSession(unsaved.id);
	assert.equal(unsavedFinished.state, "done");
	assert.equal(unsavedFinished.bytesReceived, 4);
	assert.equal(unsavedFinished.wavPath, undefined);
	assert.deepEqual(await fs.readFile(capturePath), Buffer.from([1, 0, 2, 0]));
	assert.equal(
		await fs.stat(path.join(root, dayKey(), `stream-${unsaved.id}`)).then(() => true, () => false),
		false,
	);

	// When saveOutput is omitted, streaming sessions do not save by default.
	// No file is written, and the snapshot reports saveOutput=false.
	const defaulted = await sessions.startSpeechSession({ voiceId: "test-voice", play: true, playbackMode: "stream" });
	assert.equal(defaulted.saveOutput, false);
	assert.equal(defaulted.ephemeralAfterPlayback, false);
	await sessions.sendSpeechText(defaulted.id, "Default off.");
	const defaultedFinished = await sessions.endSpeechSession(defaulted.id);
	assert.equal(defaultedFinished.state, "done");
	assert.equal(defaultedFinished.wavPath, undefined);
	assert.equal(
		await fs.stat(path.join(root, dayKey(), `stream-${defaulted.id}`)).then(() => true, () => false),
		false,
	);

	// Listener isolation: a throwing audio listener is unsubscribed after its
	// first failure; the session still completes and the other listener
	// receives every chunk.
	const listened = await sessions.startSpeechSession({
		voiceId: "test-voice",
		play: false,
		playbackMode: "stream",
		saveOutput: true,
	});
	let badCalls = 0;
	const goodChunks: Buffer[] = [];
	sessions.subscribeSpeechAudio(listened.id, async () => {
		badCalls += 1;
		throw new Error("listener boom");
	});
	sessions.subscribeSpeechAudio(listened.id, async (pcm) => {
		goodChunks.push(Buffer.from(pcm));
	});
	await sessions.sendSpeechText(listened.id, "One.");
	await sessions.sendSpeechText(listened.id, "Two.");
	const listenedFinished = await sessions.endSpeechSession(listened.id);
	assert.equal(listenedFinished.state, "done");
	assert.ok(listenedFinished.wavPath, "session with a bad listener must still finalize its WAV");
	assert.equal(badCalls, 1, "throwing listener must be unsubscribed after its first failure");
	assert.equal(goodChunks.length, 2, "healthy listener must receive every chunk");

	// BREEZE_TTS_SAVE_OUTPUT=0 disables saving unless the per-call option overrides it.
	process.env.BREEZE_TTS_SAVE_OUTPUT = "0";
	const envOff = await sessions.startSpeechSession({ voiceId: "test-voice", play: false, playbackMode: "stream" });
	assert.equal(envOff.saveOutput, false);
	await sessions.endSpeechSession(envOff.id);
	const envOffOverride = await sessions.startSpeechSession({
		voiceId: "test-voice",
		play: false,
		playbackMode: "stream",
		saveOutput: true,
	});
	assert.equal(envOffOverride.saveOutput, true);
	await sessions.endSpeechSession(envOffOverride.id);

	// A recognized truthy env value forces streaming saving on by default.
	process.env.BREEZE_TTS_SAVE_OUTPUT = "1";
	const envOn = await sessions.startSpeechSession({ voiceId: "test-voice", play: false, playbackMode: "stream" });
	assert.equal(envOn.saveOutput, true);
	await sessions.endSpeechSession(envOn.id);
	delete process.env.BREEZE_TTS_SAVE_OUTPUT;

	// After-playback can use a temporary WAV when saving is off. The server
	// logs its path and deletes it after playback.
	const consoleLines: string[] = [];
	const originalConsoleError = console.error;
	console.error = (...parts: unknown[]) => {
		consoleLines.push(parts.map(String).join(" "));
	};
	let ephemeralFinished;
	try {
		const ephemeral = await sessions.startSpeechSession({
			voiceId: "test-voice",
			play: true,
			playbackMode: "after",
			saveOutput: false,
			ephemeralAfterPlayback: true,
		});
		assert.equal(ephemeral.saveOutput, false);
		assert.equal(ephemeral.ephemeralAfterPlayback, true);
		await sessions.sendSpeechText(ephemeral.id, "Temporary.");
		ephemeralFinished = await sessions.endSpeechSession(ephemeral.id);
		assert.equal(ephemeralFinished.state, "done");
		assert.equal(ephemeralFinished.ephemeralAfterPlayback, true);
		assert.ok(ephemeralFinished.wavPath, "ephemeral session should report its temp file while playing");
		assert.ok(ephemeralFinished.wavPath!.includes("breeze-tts-ephemeral"));
		await speech.waitPlaybackIdle();
		// Playback cleanup runs after the idle promise resolves. Wait briefly
		// for the file removal to finish.
		for (let attempt = 0; attempt < 50; attempt++) {
			const stillThere = await fs
				.stat(path.dirname(ephemeralFinished.wavPath!))
				.then(() => true, () => false);
			if (!stillThere) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	} finally {
		console.error = originalConsoleError;
	}
	assert.equal(
		await fs.stat(path.dirname(ephemeralFinished!.wavPath!)).then(() => true, () => false),
		false,
		"ephemeral temp directory should be deleted after playback",
	);
	assert.ok(
		consoleLines.some(
			(line) =>
				line.includes("ephemeral after-playback generation") &&
				line.includes(ephemeralFinished!.id),
		),
		`expected a console line for the ephemeral generation, got: ${consoleLines.join(" | ")}`,
	);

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
	if (previousSaveOutput === undefined) delete process.env.BREEZE_TTS_SAVE_OUTPUT;
	else process.env.BREEZE_TTS_SAVE_OUTPUT = previousSaveOutput;
	delete process.env.BREEZE_TEST_CAPTURE;
	await fs.rm(root, { recursive: true, force: true });
}

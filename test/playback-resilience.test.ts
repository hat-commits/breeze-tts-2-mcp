import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-playback-resilience-"));
const lockPath = path.join(root, "lock.sock");
const capturePath = path.join(root, "played.pcm");
const callsPath = path.join(root, "calls.log");
const hangFlag = path.join(root, "hang.flag");
// Basename matters: speech.ts picks ffplay-style args (incl. raw PCM) by name.
const playerPath = path.join(root, "ffplay");
await fs.writeFile(
	playerPath,
	`#!/bin/sh\necho "call $@" >> "${callsPath}"\nif [ -f "${hangFlag}" ]; then exec sleep 30; fi\nexec cat > "${capturePath}"\n`,
	{ mode: 0o755 },
);
const wavPath = path.join(root, "clip.wav");
await fs.writeFile(wavPath, Buffer.alloc(44 + 48_000));

const savedEnv = {
	lock: process.env.BREEZE_TTS_PLAYBACK_LOCK,
	lockTimeout: process.env.BREEZE_TTS_PLAYBACK_LOCK_TIMEOUT_MS,
	timeout: process.env.BREEZE_TTS_PLAYBACK_TIMEOUT_MS,
	player: process.env.BREEZE_TTS_PLAYER,
	workDir: process.env.BREEZE_TTS_WORK_DIR,
};
// Env must be set before importing speech.ts: lock path and timeouts are
// module-load constants.
process.env.BREEZE_TTS_PLAYBACK_LOCK = lockPath;
process.env.BREEZE_TTS_PLAYBACK_LOCK_TIMEOUT_MS = "400";
process.env.BREEZE_TTS_PLAYBACK_TIMEOUT_MS = "600";
process.env.BREEZE_TTS_PLAYER = playerPath;
process.env.BREEZE_TTS_WORK_DIR = root;

const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => { unhandled.push(error); };
process.on("unhandledRejection", onUnhandled);

let holder: net.Server | undefined;
try {
	const speech = await import("../src/speech.ts");
	const clipCalls = async () =>
		(await fs.readFile(callsPath, "utf8").catch(() => "")).split("clip.wav").length - 1;

	// --- Lock timeout must not poison the playback queue ---
	holder = net.createServer();
	await new Promise<void>((resolve, reject) => {
		holder!.once("error", reject);
		holder!.listen(lockPath, resolve);
	});
	const firstStart = Date.now();
	const first = await speech.queueWavFile(wavPath);
	await first.lifecycle; // resolves (logged), never rejects the shared chain
	assert.ok(Date.now() - firstStart < 8_000, "lock-timeout lifecycle must settle promptly");
	assert.equal(await clipCalls(), 0, "player must not run while the lock holder never releases");
	await speech.waitPlaybackIdle();

	await new Promise<void>((resolve) => holder!.close(() => resolve()));
	holder = undefined;

	const second = await speech.queueWavFile(wavPath);
	await second.lifecycle;
	assert.equal(await clipCalls(), 1, "playback must recover once the lock frees (queue not poisoned)");

	// --- Hung player is killed by the watchdog; later clips still play ---
	await fs.writeFile(hangFlag, "");
	const hangStart = Date.now();
	const hung = await speech.queueWavFile(wavPath);
	await hung.lifecycle;
	assert.ok(Date.now() - hangStart < 8_000, "watchdog must kill a hung player promptly");
	await fs.rm(hangFlag, { force: true });
	const afterHang = await speech.queueWavFile(wavPath);
	await afterHang.lifecycle;
	assert.equal(await clipCalls(), 3, "clips after a watchdog kill must still play");

	// --- Streaming sink: a write gap past the limit kills the player ---
	await fs.writeFile(hangFlag, "");
	const sink = await speech.openStreamingPlayback(24_000);
	assert.equal(sink.available, true);
	assert.equal(sink.playerName, "ffplay");
	await sink.write(Buffer.from([1, 0, 2, 0]));
	await new Promise((resolve) => setTimeout(resolve, 1_500)); // let the gap watchdog fire
	await assert.rejects(sink.end(), /timed out/);
	await fs.rm(hangFlag, { force: true });

	const sink2 = await speech.openStreamingPlayback(24_000);
	assert.equal(sink2.available, true);
	await sink2.write(Buffer.from([5, 0, 6, 0]));
	await sink2.end();
	assert.deepEqual(await fs.readFile(capturePath), Buffer.from([5, 0, 6, 0]));

	await speech.waitPlaybackIdle();
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.deepEqual(unhandled, [], "no unhandled rejections may escape playback failures");

	console.log("PLAYBACK_RESILIENCE_OK");
} finally {
	process.off("unhandledRejection", onUnhandled);
	if (holder) await new Promise<void>((resolve) => holder!.close(() => resolve()));
	const restore = (name: string, value: string | undefined) => {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	};
	restore("BREEZE_TTS_PLAYBACK_LOCK", savedEnv.lock);
	restore("BREEZE_TTS_PLAYBACK_LOCK_TIMEOUT_MS", savedEnv.lockTimeout);
	restore("BREEZE_TTS_PLAYBACK_TIMEOUT_MS", savedEnv.timeout);
	restore("BREEZE_TTS_PLAYER", savedEnv.player);
	restore("BREEZE_TTS_WORK_DIR", savedEnv.workDir);
	await fs.rm(root, { recursive: true, force: true });
}

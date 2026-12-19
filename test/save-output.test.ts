import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-save-output-"));
const cliRoot = path.join(root, "cli-work");
const capturePath = path.join(root, "played.pcm");
const fakePlayer = path.join(root, "aplay");
await fs.writeFile(fakePlayer, '#!/bin/sh\ncat > "$BREEZE_TEST_CAPTURE"\n', { mode: 0o755 });

const savedEnv = {
	url: process.env.BREEZE_TTS_URL,
	workDir: process.env.BREEZE_TTS_WORK_DIR,
	player: process.env.BREEZE_TTS_PLAYER,
	lock: process.env.BREEZE_TTS_PLAYBACK_LOCK,
	saveOutput: process.env.BREEZE_TTS_SAVE_OUTPUT,
};
process.env.BREEZE_TEST_CAPTURE = capturePath;
process.env.BREEZE_TTS_PLAYER = fakePlayer;
process.env.BREEZE_TTS_PLAYBACK_LOCK = path.join(root, "playback.sock");
process.env.BREEZE_TTS_WORK_DIR = root;
process.env.BREEZE_TTS_URL = "http://127.0.0.1:1"; // stubbed below; CLI scenarios use a real fake server
delete process.env.BREEZE_TTS_SAVE_OUTPUT;

function dayKey(date = new Date()): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

let fakeBreeze: http.Server | undefined;
try {
	const client = await import("../src/breezeClient.ts");
	const speech = await import("../src/speech.ts");

	// --- Env resolver: spellings, fallback, and precedence ---
	const setEnv = (value: string | undefined) => {
		if (value === undefined) delete process.env.BREEZE_TTS_SAVE_OUTPUT;
		else process.env.BREEZE_TTS_SAVE_OUTPUT = value;
	};
	setEnv(undefined);
	assert.equal(client.saveOutputDefault(), true, "unset env: batch defaults to save-on");
	assert.equal(client.saveOutputDefault("batch"), true);
	assert.equal(client.saveOutputDefault("streaming"), false, "unset env: streaming sessions do not save by default");
	assert.equal(client.resolveSaveOutput(), true);
	assert.equal(client.resolveSaveOutput(undefined, "streaming"), false);
	for (const falsy of ["0", "false", "no", "off", " FALSE ", "Off"]) {
		setEnv(falsy);
		assert.equal(client.saveOutputDefault(), false, `expected ${JSON.stringify(falsy)} to disable saving`);
		assert.equal(client.saveOutputDefault("streaming"), false, "falsy env disables both surfaces");
		assert.equal(client.resolveSaveOutput(), false);
		assert.equal(client.resolveSaveOutput(undefined, "streaming"), false);
		assert.equal(client.resolveSaveOutput(true), true, "explicit per-call true must win over env off");
		assert.equal(client.resolveSaveOutput(true, "streaming"), true, "explicit per-call true must win over env off (streaming)");
	}
	for (const truthy of ["1", "true", "yes", "on"]) {
		setEnv(truthy);
		assert.equal(client.saveOutputDefault(), true, `expected ${JSON.stringify(truthy)} to keep saving on`);
		assert.equal(client.saveOutputDefault("streaming"), true, `expected ${JSON.stringify(truthy)} to force streaming saving on`);
		assert.equal(client.resolveSaveOutput(false), false, "explicit per-call false must win over env on");
		assert.equal(client.resolveSaveOutput(false, "streaming"), false, "explicit per-call false must win over env on (streaming)");
	}
	setEnv("");
	assert.equal(client.saveOutputDefault(), true, "empty env falls back to the batch default");
	assert.equal(client.saveOutputDefault("streaming"), false, "empty env falls back to the streaming default");
	setEnv("banana");
	assert.equal(client.saveOutputDefault(), true, "unrecognized values fall back to the batch default");
	assert.equal(client.saveOutputDefault("streaming"), false, "unrecognized values fall back to the streaming default");
	assert.equal(client.resolveSaveOutput(false), false, "explicit per-call false must win over env");
	setEnv(undefined);

	// --- generateSpeech with a stubbed Breeze HTTP endpoint ---
	globalThis.fetch = (async () =>
		new Response(new Uint8Array([1, 0, 2, 0, 3, 0]))) as typeof fetch;
	const baseOpts = { cfgScale: 2.5, seed: 42, pauseMs: 400, fileStem: "save-output-test" } as const;

	const unsaved = await client.generateSpeech(["Hello."], {
		...baseOpts,
		saveOutput: false,
		transcript: "Hello.",
	});
	assert.equal(unsaved.wavPath, undefined);
	assert.equal(unsaved.jobFolder, undefined);
	assert.equal(
		await fs.stat(path.join(root, dayKey())).then(() => true, () => false),
		false,
		"generation without saving must not create the dated work dir",
	);

	const unsavedPieces = await client.generateSpeech(["Hello."], {
		...baseOpts,
		saveOutput: false,
		savePieces: true,
		pieceLabels: ["narrator"],
		transcript: "Hello.",
	});
	assert.equal(unsavedPieces.wavPath, undefined);
	assert.equal(unsavedPieces.jobFolder, undefined);
	assert.equal(unsavedPieces.pieceFiles, undefined);

	const saved = await client.generateSpeech(["Hello."], {
		...baseOpts,
		transcript: "Hello.",
	});
	assert.ok(saved.wavPath, "default generation must still save");
	const savedWav = await fs.readFile(saved.wavPath!);
	assert.equal(savedWav.toString("ascii", 0, 4), "RIFF");
	assert.equal(
		await fs.readFile(saved.wavPath!.replace(/\.wav$/, ".txt"), "utf8"),
		"Hello.",
		"default generation must still save the transcript",
	);

	const savedPieces = await client.generateSpeech(["Hello."], {
		...baseOpts,
		saveOutput: true,
		savePieces: true,
		pieceLabels: ["narrator"],
		transcript: "Hello.",
	});
	assert.ok(savedPieces.jobFolder);
	assert.equal(savedPieces.pieceFiles?.length, 1);
	assert.equal(
		await fs.stat(path.join(savedPieces.jobFolder!, "manifest.json")).then(() => true, () => false),
		true,
	);

	// --- In-memory PCM playback when saving is disabled ---
	const queued = await speech.queuePcmPlayback(Buffer.from([9, 0, 8, 0]));
	assert.match(queued.message, /No file was saved/);
	await queued.lifecycle;
	assert.deepEqual(await fs.readFile(capturePath), Buffer.from([9, 0, 8, 0]));

	// --- breeze-speak CLI flags against a fake Breeze HTTP server ---
	const cliPath = path.join(repoRoot, "dist/src/cli.js");
	const cliBuilt = await fs.stat(cliPath).then(() => true, () => false);
	if (!cliBuilt) {
		console.log("  skip CLI scenarios: dist/src/cli.js not built (run npm run build first)");
	} else {
		fakeBreeze = http.createServer(async (req, res) => {
			for await (const _chunk of req) { /* drain */ }
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.from([1, 0, 2, 0]));
		});
		fakeBreeze.listen(0, "127.0.0.1");
		await once(fakeBreeze, "listening");
		const fakeAddress = fakeBreeze.address();
		if (!fakeAddress || typeof fakeAddress === "string") throw new Error("fake Breeze HTTP server did not bind");

		const runCli = async (args: string[], envSaveOutput?: string) => {
			const env: Record<string, string> = { ...(process.env as Record<string, string>) };
			delete env.BREEZE_TTS_SAVE_OUTPUT;
			if (envSaveOutput !== undefined) env.BREEZE_TTS_SAVE_OUTPUT = envSaveOutput;
			env.BREEZE_TTS_URL = `http://127.0.0.1:${fakeAddress.port}`;
			env.BREEZE_TTS_WORK_DIR = cliRoot;
			env.BREEZE_TTS_PLAYER = "/bin/true";
			env.BREEZE_TTS_PLAYBACK_LOCK = path.join(cliRoot, "playback.sock");
			const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], { env, cwd: repoRoot });
			return String(stdout);
		};
		const cliDateDir = () => path.join(cliRoot, dayKey());

		const flagOff = await runCli(["--text", "Hello.", "--no-save-output"]);
		assert.match(flagOff, /Output was not saved \(saving is off\)\./);
		assert.equal(
			await fs.stat(cliDateDir()).then(() => true, () => false),
			false,
			"--no-save-output must not create the dated work dir",
		);

		const envOff = await runCli(["--text", "Hello."], "0");
		assert.match(envOff, /Output was not saved \(saving is off\)\./);
		assert.equal(
			await fs.stat(cliDateDir()).then(() => true, () => false),
			false,
			"BREEZE_TTS_SAVE_OUTPUT=0 must not create the dated work dir",
		);

		const override = await runCli(["--text", "Hello.", "--save-output"], "0");
		const savedMatch = /Saved: (\S+\.wav)/.exec(override);
		assert.ok(savedMatch, `--save-output must override a global off, got: ${override}`);
		assert.equal(
			await fs.stat(savedMatch[1]).then(() => true, () => false),
			true,
			"--save-output run must write the WAV",
		);

		// Removed job flags and strict value validation: usage errors must
		// fail loudly instead of silently misparsing.
		const expectCliError = async (args: string[], needle: RegExp) => {
			await assert.rejects(runCli(args), (error: unknown) => {
				const message = String((error as { stderr?: string }).stderr ?? error);
				assert.match(message, needle, `CLI ${args.join(" ")} must fail with ${needle}, got: ${message}`);
				return true;
			});
		};
		await expectCliError(["--background", "--text", "Hello."], /unknown argument: --background/);
		await expectCliError(["--jobs"], /unknown argument: --jobs/);
		await expectCliError(["--text", "Hello.", "--cfg-scale"], /--cfg-scale expects a value/);
		await expectCliError(["--text", "Hello.", "--cfg-scale", "--no-play"], /--cfg-scale expects a value/);
		await expectCliError(["--text", "Hello.", "--cfg-scale", "abc"], /cfgScale expects a number/);
		await expectCliError(["--text", "Hello.", "--cfg-scale", ""], /cfgScale expects a number/);
		await expectCliError(["--text", "Hello.", "--voice"], /--voice expects a value/);
		await expectCliError(["--text", "Hello.", "--instruction"], /--instruction expects a value/);
	}

	console.log("SAVE_OUTPUT_OK");
} finally {
	if (fakeBreeze) await new Promise<void>((resolve) => fakeBreeze!.close(() => resolve()));
	const restore = (name: string, value: string | undefined) => {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	};
	restore("BREEZE_TTS_URL", savedEnv.url);
	restore("BREEZE_TTS_WORK_DIR", savedEnv.workDir);
	restore("BREEZE_TTS_PLAYER", savedEnv.player);
	restore("BREEZE_TTS_PLAYBACK_LOCK", savedEnv.lock);
	restore("BREEZE_TTS_SAVE_OUTPUT", savedEnv.saveOutput);
	delete process.env.BREEZE_TEST_CAPTURE;
	await fs.rm(root, { recursive: true, force: true });
}

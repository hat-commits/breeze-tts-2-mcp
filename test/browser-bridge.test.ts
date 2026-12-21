import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-browser-bridge-"));
const savedEnv = {
	url: process.env.BREEZE_TTS_WS_URL,
	workDir: process.env.BREEZE_TTS_WORK_DIR,
	token: process.env.BREEZE_TTS_BROWSER_TOKEN,
	saveOutput: process.env.BREEZE_TTS_SAVE_OUTPUT,
};
process.env.BREEZE_TTS_WORK_DIR = root;
process.env.BREEZE_TTS_BROWSER_TOKEN = "test-browser-token-12345678901234567890";
delete process.env.BREEZE_TTS_SAVE_OUTPUT;
const breeze = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(breeze, "listening");
const breezeAddress = breeze.address();
if (!breezeAddress || typeof breezeAddress === "string") throw new Error("fake Breeze socket did not bind");
process.env.BREEZE_TTS_WS_URL = `ws://127.0.0.1:${breezeAddress.port}`;
breeze.on("connection", (socket) => {
	socket.send(JSON.stringify({ type: "ready", sample_rate: 24_000, format: "pcm_s16le" }));
	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string; text?: string };
		if (message.type === "start") socket.send(JSON.stringify({ type: "started", voice_id: "browser-test" }));
		if (message.type === "text") {
			socket.send(JSON.stringify({ type: "speaking", text: message.text }));
			socket.send(Buffer.from([10, 0, 20, 0]));
		}
		if (message.type === "end") {
			// the engine protocol speaks end text (speaking echo + audio) before "done"
			if (message.text) {
				socket.send(JSON.stringify({ type: "speaking", text: message.text }));
				socket.send(Buffer.from([10, 0, 20, 0]));
			}
			socket.send(JSON.stringify({ type: "done" }));
		}
		if (message.type === "cancel") socket.send(JSON.stringify({ type: "cancelled" }));
		if (message.type === "instruction") socket.send(JSON.stringify({ type: "instruction_set" }));
	});
});

let bridge: WebSocketServer | undefined;
let server: http.Server | undefined;
try {
	const { installBrowserBridge, serveBrowserPage } = await import("../src/browserBridge.ts");
	server = http.createServer(async (req, res) => {
		const pathname = new URL(req.url ?? "/", `http://${req.headers.host}`).pathname;
		if (await serveBrowserPage(pathname, res)) return;
		res.writeHead(404).end();
	});
	bridge = installBrowserBridge(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("browser HTTP server did not bind");
	const bridgePort = address.port;
	const origin = `http://127.0.0.1:${bridgePort}`;

	const page = await fetch(`${origin}/browser`);
	assert.equal(page.status, 200);
	const pageText = await page.text();
	assert.match(pageText, /Breeze TTS streaming/);
	assert.match(pageText, /Save session WAV on the server/);
	assert.doesNotMatch(pageText, /id="save-output" type="checkbox" checked/, "save checkbox must be unchecked by default");

	async function connectClient() {
		const socket = new WebSocket(`ws://127.0.0.1:${bridgePort}/browser-ws`, { headers: { Origin: origin } });
		const textMessages: Array<Record<string, unknown>> = [];
		const audioMessages: Buffer[] = [];
		const waiters: Array<{ predicate: (value: unknown) => boolean; resolve: (value: unknown) => void; timer: NodeJS.Timeout }> = [];
		socket.on("message", (data, isBinary) => {
			const value = isBinary ? Buffer.from(data as Buffer) : JSON.parse(data.toString()) as Record<string, unknown>;
			if (isBinary) audioMessages.push(value as Buffer);
			else textMessages.push(value as Record<string, unknown>);
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i].predicate(value)) {
					clearTimeout(waiters[i].timer);
					waiters.splice(i, 1)[0].resolve(value);
				}
			}
		});
		await once(socket, "open");
		const waitFor = (predicate: (value: any) => boolean): Promise<any> => {
			const existing = textMessages.find(predicate);
			if (existing) return Promise.resolve(existing);
			const binary = audioMessages.find(predicate as (value: any) => boolean);
			if (binary) return Promise.resolve(binary);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("timed out waiting for browser bridge message")), 5000);
				waiters.push({ predicate, resolve, timer });
			});
		};
		const auth = await waitFor((message) => !Buffer.isBuffer(message) && message.type === "auth_required");
		assert.equal(auth.required, true);
		socket.send(JSON.stringify({ type: "auth", token: process.env.BREEZE_TTS_BROWSER_TOKEN }));
		await waitFor((message) => !Buffer.isBuffer(message) && message.type === "authorized");
		return { socket, textMessages, waitFor };
	}

	// Enable saving and check that the session streams live audio and saves a WAV.
	const first = await connectClient();
	first.socket.send(JSON.stringify({ type: "start", voiceId: "browser-test", saveOutput: true }));
	const started = await first.waitFor((message) => !Buffer.isBuffer(message) && message.type === "started");
	assert.equal(started.sample_rate, 24_000);
	assert.equal(started.saveOutput, true);
	first.socket.send(JSON.stringify({ type: "text", text: "Streaming into the page." }));
	await first.waitFor((message) => !Buffer.isBuffer(message) && message.type === "accepted");
	const audio = await first.waitFor((message) => Buffer.isBuffer(message));
	assert.deepEqual(audio, Buffer.from([10, 0, 20, 0]));
	assert.equal(first.textMessages.some((message) => message.type === "done"), false, "audio must arrive before end");
	first.socket.send(JSON.stringify({ type: "instruction", instruction: "Speak gently." }));
	await first.waitFor((message) => !Buffer.isBuffer(message) && message.type === "instruction_set");
	first.socket.send(JSON.stringify({ type: "end" }));
	const done = await first.waitFor((message) => !Buffer.isBuffer(message) && message.type === "done");
	assert.equal(done.fileAvailable, true);
	assert.equal(done.saveOutput, true);
	first.socket.close();

	// By default, sessions do not save unless saveOutput is set. Live audio
	// still arrives, but the server creates no file and reports fileAvailable=false.
	const second = await connectClient();
	second.socket.send(JSON.stringify({ type: "start", voiceId: "browser-test" }));
	const unsavedStarted = await second.waitFor((message) => !Buffer.isBuffer(message) && message.type === "started");
	assert.equal(unsavedStarted.saveOutput, false);
	second.socket.send(JSON.stringify({ type: "text", text: "Streaming without saving." }));
	await second.waitFor((message) => !Buffer.isBuffer(message) && message.type === "accepted");
	const unsavedAudio = await second.waitFor((message) => Buffer.isBuffer(message));
	assert.deepEqual(unsavedAudio, Buffer.from([10, 0, 20, 0]));
	second.socket.send(JSON.stringify({ type: "end" }));
	const unsavedDone = await second.waitFor((message) => !Buffer.isBuffer(message) && message.type === "done");
	assert.equal(unsavedDone.fileAvailable, false);
	assert.equal(unsavedDone.saveOutput, false);
	second.socket.close();

	// --- Auth failures: wrong token and pre-auth commands close 1008 ---
	const waitClose = (socket: WebSocket): Promise<{ code: number; reason: string }> =>
		new Promise((resolve) => socket.once("close", (code, reason) =>
			resolve({ code, reason: reason.toString() })));
	const wsUrl = `ws://127.0.0.1:${bridgePort}/browser-ws`;

	// Handlers attach synchronously at construction: auth_required can land
	// before an `await once(socket, "open")` continuation runs.
	const wrongToken = new WebSocket(wsUrl, { headers: { Origin: origin } });
	const wrongClosed = waitClose(wrongToken);
	wrongToken.on("message", (data) => {
		const message = JSON.parse(data.toString()) as { type?: string };
		if (message.type === "auth_required") {
			wrongToken.send(JSON.stringify({ type: "auth", token: "wrong-token" }));
		}
	});
	const wrongResult = await wrongClosed;
	assert.equal(wrongResult.code, 1008, "wrong token must close 1008");
	assert.match(wrongResult.reason, /authentication failed/, "wrong token must fail auth, not time out");

	const preAuth = new WebSocket(wsUrl, { headers: { Origin: origin } });
	const preAuthClosed = waitClose(preAuth);
	preAuth.on("message", (data) => {
		const message = JSON.parse(data.toString()) as { type?: string };
		if (message.type === "auth_required") {
			preAuth.send(JSON.stringify({ type: "start", voiceId: "browser-test" }));
		}
	});
	const preAuthResult = await preAuthClosed;
	assert.equal(preAuthResult.code, 1008, "pre-auth command must close 1008");
	assert.match(preAuthResult.reason, /authentication failed/);

	// --- Origin failures: cross-origin or missing Origin never upgrades ---
	const handshakeStatus = async (socket: WebSocket): Promise<number> =>
		new Promise((resolve) => {
			socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? -1));
			socket.once("error", () => resolve(-2));
			socket.once("close", () => resolve(-3));
		});
	const evilOrigin = new WebSocket(wsUrl, { headers: { Origin: "http://evil.example" } });
	assert.equal(await handshakeStatus(evilOrigin), 403, "cross-origin upgrade must be rejected 403");
	evilOrigin.terminate();
	const noOrigin = new WebSocket(wsUrl);
	assert.equal(await handshakeStatus(noOrigin), 403, "origin-less upgrade must be rejected 403");
	noOrigin.terminate();

	console.log("BROWSER_BRIDGE_OK");
} finally {
	bridge?.clients.forEach((client) => client.terminate());
	if (bridge) await new Promise<void>((resolve) => bridge!.close(() => resolve()));
	if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
	await new Promise<void>((resolve) => breeze.close(() => resolve()));
	if (savedEnv.url === undefined) delete process.env.BREEZE_TTS_WS_URL; else process.env.BREEZE_TTS_WS_URL = savedEnv.url;
	if (savedEnv.workDir === undefined) delete process.env.BREEZE_TTS_WORK_DIR; else process.env.BREEZE_TTS_WORK_DIR = savedEnv.workDir;
	if (savedEnv.token === undefined) delete process.env.BREEZE_TTS_BROWSER_TOKEN; else process.env.BREEZE_TTS_BROWSER_TOKEN = savedEnv.token;
	if (savedEnv.saveOutput === undefined) delete process.env.BREEZE_TTS_SAVE_OUTPUT; else process.env.BREEZE_TTS_SAVE_OUTPUT = savedEnv.saveOutput;
	await fs.rm(root, { recursive: true, force: true });
}

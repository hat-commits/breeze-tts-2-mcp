import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { once } from "node:events";
import { WebSocketServer } from "ws";

const execFileAsync = promisify(execFile);
const root = path.resolve(new URL("..", import.meta.url).pathname);
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-mcp-session-e2e-"));
const fakeHttp = http.createServer((req, res) => {
	if (req.url === "/v1/voices") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify([{ id: "default", frames: 1, seconds: 1, encode_ms: 0, saved: true, ref_text: "default voice" }]));
	} else {
		res.writeHead(404).end();
	}
});
fakeHttp.listen(0, "127.0.0.1");
await once(fakeHttp, "listening");
const fakeHttpAddress = fakeHttp.address();
if (!fakeHttpAddress || typeof fakeHttpAddress === "string") throw new Error("fake Breeze HTTP failed to bind");
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const address = wss.address();
if (!address || typeof address === "string") throw new Error("mock Breeze endpoint failed to bind");
wss.on("connection", (socket) => {
	socket.send(JSON.stringify({ type: "ready", sample_rate: 24000, format: "pcm_s16le" }));
	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string; text?: string };
		if (message.type === "start") socket.send(JSON.stringify({ type: "started", voice_id: "e2e-voice" }));
		if (message.type === "text" || message.type === "flush") {
			socket.send(JSON.stringify({ type: "speaking", text: message.text }));
			socket.send(Buffer.from([5, 0, 6, 0]));
		}
		if (message.type === "instruction") socket.send(JSON.stringify({ type: "instruction_set" }));
		if (message.type === "end") {
			// the engine protocol speaks end text (speaking echo + audio) before "done"
			if (message.text) {
				socket.send(JSON.stringify({ type: "speaking", text: message.text }));
				socket.send(Buffer.from([5, 0, 6, 0]));
			}
			socket.send(JSON.stringify({ type: "done" }));
		}
		if (message.type === "cancel") socket.send(JSON.stringify({ type: "cancelled" }));
	});
});

const transport = new StdioClientTransport({
	command: "npx",
	args: ["tsx", "src/server.ts"],
	cwd: root,
	env: {
		...process.env,
		BREEZE_TTS_WS_URL: `ws://127.0.0.1:${address.port}`,
		BREEZE_TTS_URL: `http://127.0.0.1:${fakeHttpAddress.port}`,
		BREEZE_TTS_WORK_DIR: workDir,
		BREEZE_TTS_PLAYER: "/bin/true",
	},
});
const client = new Client({ name: "streaming-session-e2e", version: "1.0.0" });
function text(result: unknown): string {
	return ((result as { content?: Array<{ text?: string }> }).content ?? [])
		.map((item) => item.text ?? "")
		.join("\n");
}

try {
	await client.connect(transport);
	const tools = new Set((await client.listTools()).tools.map((tool) => tool.name));
	for (const name of ["startSpeechSession", "sendSpeechText", "updateSpeechSession", "endSpeechSession", "cancelSpeechSession", "speechSessionStatus"]) {
		assert.ok(tools.has(name), `missing ${name} MCP tool`);
	}
	const start = text(await client.callTool({ name: "startSpeechSession", arguments: { voiceId: "e2e-voice", play: false, saveOutput: true } }));
	const sessionId = /Speech session ([a-f0-9-]{36})/.exec(start)?.[1];
	assert.ok(sessionId, `no session id in: ${start}`);
	await client.callTool({ name: "sendSpeechText", arguments: { sessionId, text: "A sentence arrives." } });
	await client.callTool({ name: "updateSpeechSession", arguments: { sessionId, instruction: "Speak warmly." } });
	const ending = text(await client.callTool({ name: "endSpeechSession", arguments: { sessionId, finalText: "And another." } }));
	const output = /Saved: (.+\.wav)/.exec(ending)?.[1];
	assert.ok(output, `no output path in: ${ending}`);
	assert.equal((await fs.readFile(output!)).toString("ascii", 0, 4), "RIFF");
	const status = text(await client.callTool({ name: "speechSessionStatus", arguments: { sessionId } }));
	assert.match(status, /"state": "done"/);

	const example = await execFileAsync(process.execPath, [
		"--import", "tsx", "examples/streaming-client.ts", "--text", "Example client invocation.", "--no-play", "--save-output",
	], {
		cwd: root,
		env: {
			...process.env,
			BREEZE_TTS_WS_URL: `ws://127.0.0.1:${address.port}`,
			BREEZE_TTS_URL: `http://127.0.0.1:${fakeHttpAddress.port}`,
			BREEZE_TTS_WORK_DIR: workDir,
			BREEZE_TTS_PLAYER: "/bin/true",
		},
	});
	assert.match(example.stdout, /Saved: .+audio\.wav/);

	// Without --save-output, the client does not save by default. Playback
	// still streams, but the server does not keep a WAV.
	const exampleDefault = await execFileAsync(process.execPath, [
		"--import", "tsx", "examples/streaming-client.ts", "--text", "Example client, default saving.", "--no-play",
	], {
		cwd: root,
		env: {
			...process.env,
			BREEZE_TTS_SAVE_OUTPUT: "",
			BREEZE_TTS_WS_URL: `ws://127.0.0.1:${address.port}`,
			BREEZE_TTS_URL: `http://127.0.0.1:${fakeHttpAddress.port}`,
			BREEZE_TTS_WORK_DIR: workDir,
			BREEZE_TTS_PLAYER: "/bin/true",
		},
	});
	assert.match(exampleDefault.stdout, /Output was not saved \(saving is off\)\./);
	assert.doesNotMatch(exampleDefault.stdout, /Saved: .+audio\.wav/);
	console.log("MCP_SPEECH_SESSION_E2E_OK");
} finally {
	await client.close();
	await new Promise<void>((resolve) => wss.close(() => resolve()));
	await new Promise<void>((resolve, reject) => fakeHttp.close((error) => error ? reject(error) : resolve()));
	await fs.rm(workDir, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { once } from "node:events";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-server-tools-"));

// Controllable fake Breeze engine: flip a mode to 500 to drive error paths.
const fake = { speech: 200, voices: 200, register: 200, del: 200 };
const registerBodies: string[] = [];
const pcm = Buffer.alloc(48_000);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(5000, i);
const entry = (id: string) => ({
	id, frames: 10, seconds: 0.5, encode_ms: 1, saved: true, ref_text: "reference",
});
const fakeHttp = http.createServer((req, res) => {
	const url = req.url ?? "";
	if (req.method === "POST" && url === "/v1/audio/speech") {
		if (fake.speech !== 200) { res.writeHead(500).end("synthesis boom"); return; }
		res.writeHead(200, { "Content-Type": "audio/L16" });
		res.end(pcm);
		return;
	}
	if (req.method === "GET" && url === "/v1/voices") {
		if (fake.voices !== 200) { res.writeHead(500).end("voices boom"); return; }
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify([entry("default")]));
		return;
	}
	if (req.method === "POST" && url === "/v1/voices") {
		if (fake.register !== 200) { res.writeHead(500).end("register boom"); return; }
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk as Buffer));
		req.on("end", () => registerBodies.push(Buffer.concat(chunks).toString("latin1")));
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(entry("registered-voice")));
		return;
	}
	if (req.method === "DELETE" && url.startsWith("/v1/voices/")) {
		if (fake.del !== 200) { res.writeHead(500).end("delete boom"); return; }
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ deleted: url.slice("/v1/voices/".length), file_kept: false }));
		return;
	}
	res.writeHead(404).end();
});
fakeHttp.listen(0, "127.0.0.1");
await once(fakeHttp, "listening");
const address = fakeHttp.address();
if (!address || typeof address === "string") throw new Error("fake engine failed to bind");

// Minimal valid WAV fixture for saveVoice success.
const wavPath = path.join(workDir, "ref.wav");
const wav = Buffer.alloc(44 + 4800);
wav.write("RIFF", 0, "latin1");
wav.writeUInt32LE(36 + 4800, 4);
wav.write("WAVE", 8, "latin1");
wav.write("fmt ", 12, "latin1");
wav.writeUInt32LE(16, 16);
wav.writeInt16LE(1, 20);
wav.writeInt16LE(1, 22);
wav.writeUInt32LE(24000, 24);
wav.writeUInt32LE(48000, 28);
wav.writeInt16LE(2, 32);
wav.writeInt16LE(16, 34);
wav.write("data", 36, "latin1");
wav.writeUInt32LE(4800, 40);
await fs.writeFile(wavPath, wav);

const transport = new StdioClientTransport({
	command: "npx",
	args: ["tsx", "src/server.ts"],
	cwd: root,
	env: {
		...process.env,
		BREEZE_TTS_URL: `http://127.0.0.1:${address.port}`,
		BREEZE_TTS_WORK_DIR: workDir,
		BREEZE_TTS_PLAYER: "/bin/true",
	},
});
const client = new Client({ name: "server-tools-test", version: "1.0.0" });

type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };
function text(result: ToolResult): string {
	return (result.content ?? []).map((item) => item.text ?? "").join("\n");
}
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
	return (await client.callTool({ name, arguments: args })) as ToolResult;
}
async function expectError(name: string, args: Record<string, unknown>, needle: string): Promise<void> {
	const result = await call(name, args);
	assert.equal(result.isError, true, `${name} error path must set isError (got: ${text(result)})`);
	assert.ok(text(result).includes(needle), `${name} error text must include ${JSON.stringify(needle)} (got: ${text(result)})`);
}
async function expectOk(name: string, args: Record<string, unknown>, needle: string): Promise<void> {
	const result = await call(name, args);
	assert.notEqual(result.isError, true, `${name} success path must not set isError (got: ${text(result)})`);
	assert.ok(text(result).includes(needle), `${name} success text must include ${JSON.stringify(needle)} (got: ${text(result)})`);
}

try {
	await client.connect(transport);

	// listVoices: success + engine failure
	await expectOk("listVoices", {}, '"default"');
	fake.voices = 500;
	await expectError("listVoices", {}, "Error listing voices:");
	fake.voices = 200;

	// speak: success + generation failure (job error path)
	await expectOk("speak", { text: "Hello there.", play: false }, "Spoke");
	fake.speech = 500;
	await expectError("speak", { text: "Hello there.", play: false }, "Error speaking:");
	fake.speech = 200;

	// designVoice: invalid name, generation failure, success
	await expectError("designVoice", { description: "A warm voice.", name: "bad name!" }, "voice name can only use");
	fake.speech = 500;
	await expectError("designVoice", { description: "A warm voice.", play: false }, "Error designing voice:");
	fake.speech = 200;
	await expectOk("designVoice", { description: "A warm voice.", play: false }, "Designed a");

	// saveVoice: invalid name, missing file, success
	await expectError("saveVoice", { path: wavPath, refText: "hello", name: "bad name!" }, "voice name can only use");
	await expectError("saveVoice", { path: path.join(workDir, "missing.wav"), refText: "hello" }, "Error registering voice:");
	await expectOk("saveVoice", { path: wavPath, refText: "hello" }, "registered");
	// Unnamed registration: ref audio + transcript posted, no name field.
	assert.ok(registerBodies.length >= 1, "register endpoint must be called");
	const unnamedBody = registerBodies[registerBodies.length - 1];
	assert.ok(unnamedBody.includes('name="ref_audio"'), "unnamed register must post ref_audio");
	assert.ok(unnamedBody.includes("hello"), "unnamed register must post the transcript");
	assert.ok(!unnamedBody.includes('name="name"'), "unnamed register must omit the name field");

	// Named registration: the name field is posted and the voice is permanent.
	await expectOk("saveVoice", { path: wavPath, refText: "hello", name: "my-voice" }, "saved permanently");
	const namedBody = registerBodies[registerBodies.length - 1];
	assert.ok(namedBody.includes('name="name"'), "named register must post a name field");
	assert.ok(namedBody.includes("my-voice"), "named register must post the voice name");

	// deleteVoice: success + engine failure
	await expectOk("deleteVoice", { voiceId: "default" }, "dropped");
	fake.del = 500;
	await expectError("deleteVoice", { voiceId: "default" }, "Error deleting voice:");
	fake.del = 200;

	// speakScript: no speakable text, unknown cast voice (fail-fast catch), generation failure, success
	await expectError("speakScript", { script: "```\ncode only\n```", play: false }, "no speakable text");
	await expectError("speakScript", { script: "{voice:ghost}Boo.", play: false }, "Error performing the script:");
	fake.speech = 500;
	await expectError("speakScript", { script: "Hello world.", play: false }, "Error performing the script:");
	fake.speech = 200;
	await expectOk("speakScript", { script: "Hello world.", play: false }, "Performed");

	// Session tools already carried isError — sanity-check the contract end to end.
	await expectError("sendSpeechText", { sessionId: "00000000-0000-0000-0000-000000000000", text: "hi" }, "Error sending speech text:");

	// speakGuide + speechJobs success paths carry no isError.
	const guide = await call("speakGuide", {});
	assert.notEqual(guide.isError, true);
	const skillMd = await fs.readFile(path.join(root, "skill", "SKILL.md"), "utf8");
	assert.equal(text(guide), skillMd, "speakGuide must return the shipped SKILL.md verbatim");
	await expectOk("speechJobs", {}, "done");

	console.log("SERVER_TOOLS_OK");
} finally {
	await client.close().catch(() => {});
	fakeHttp.close();
	await fs.rm(workDir, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { once } from "node:events";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-cast-cache-"));

// Stateful fake engine: registrations join the library (like the real
// session cache), deletions leave it, and speech calls are classified as
// design generations (no voice_id field) vs piece generations.
const counters = { designGenerations: 0, pieceGenerations: 0, registers: 0 };
const sessionVoices: string[] = [];
const pcm = Buffer.alloc(48_000);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(5000, i);
const entry = (id: string) => ({
	id, frames: 10, seconds: 0.5, encode_ms: 1, saved: false, ref_text: "reference",
});

function readBody(req: http.IncomingMessage): Promise<Buffer> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk as Buffer));
		req.on("end", () => resolve(Buffer.concat(chunks)));
	});
}

const fakeHttp = http.createServer((req, res) => {
	const url = req.url ?? "";
	if (req.method === "POST" && url === "/v1/audio/speech") {
		void readBody(req).then((body) => {
			if (body.includes("voice_id=")) counters.pieceGenerations++;
			else counters.designGenerations++;
			res.writeHead(200, { "Content-Type": "audio/L16" });
			res.end(pcm);
		});
		return;
	}
	if (req.method === "GET" && url === "/v1/voices") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify([entry("default"), ...sessionVoices.map(entry)]));
		return;
	}
	if (req.method === "POST" && url === "/v1/voices") {
		void readBody(req).then(() => {
			counters.registers++;
			const id = `v-${counters.registers}`;
			sessionVoices.push(id);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(entry(id)));
		});
		return;
	}
	if (req.method === "DELETE" && url.startsWith("/v1/voices/")) {
		const id = decodeURIComponent(url.slice("/v1/voices/".length));
		const at = sessionVoices.indexOf(id);
		if (at >= 0) sessionVoices.splice(at, 1);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ deleted: id, file_kept: false }));
		return;
	}
	res.writeHead(404).end();
});
fakeHttp.listen(0, "127.0.0.1");
await once(fakeHttp, "listening");
const address = fakeHttp.address();
if (!address || typeof address === "string") throw new Error("fake engine failed to bind");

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
const client = new Client({ name: "cast-cache-test", version: "1.0.0" });
type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };
const textOf = (result: ToolResult): string =>
	(result.content ?? []).map((item) => item.text ?? "").join("\n");
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
	return (await client.callTool({ name, arguments: args })) as ToolResult;
}

const script = "{voice:jessica}Hello, I am Jessica.";
const lawyer = { jessica: "brash defense lawyer, female" };
const librarian = { jessica: "calm librarian, female" };

try {
	await client.connect(transport);

	// First performance designs the missing cast member exactly once.
	const first = await call("speakScript", { script, cast: lawyer, play: false });
	assert.notEqual(first.isError, true, textOf(first));
	assert.equal(counters.designGenerations, 1);
	assert.equal(counters.registers, 1);
	assert.ok(textOf(first).includes('designed "jessica" on the fly'), textOf(first));

	// Second identical performance reuses the cached voice: no new design
	// generation, no new registration.
	const second = await call("speakScript", { script, cast: lawyer, play: false });
	assert.notEqual(second.isError, true, textOf(second));
	assert.equal(counters.designGenerations, 1, "cached cast voice must not be redesigned");
	assert.equal(counters.registers, 1, "cached cast voice must not be re-registered");
	assert.ok(textOf(second).includes('reused cached cast voice "jessica"'), textOf(second));

	// A different persona description is a different cache key: redesign.
	const third = await call("speakScript", { script, cast: librarian, play: false });
	assert.notEqual(third.isError, true, textOf(third));
	assert.equal(counters.designGenerations, 2);
	const cachedId = /session-cached as (\S+)\)/.exec(textOf(third))?.[1];
	assert.ok(cachedId, `third call must report its designed id: ${textOf(third)}`);

	// Deleting the cached voice invalidates it: the next performance with
	// the same persona designs again instead of using a dead id.
	const deleted = await call("deleteVoice", { voiceId: cachedId });
	assert.notEqual(deleted.isError, true, textOf(deleted));
	const fourth = await call("speakScript", { script, cast: librarian, play: false });
	assert.notEqual(fourth.isError, true, textOf(fourth));
	assert.equal(counters.designGenerations, 3, "deleted cast voice must be redesigned");
	assert.ok(textOf(fourth).includes('designed "jessica" on the fly'), textOf(fourth));

	console.log("CAST_CACHE_OK");
} finally {
	await client.close().catch(() => {});
	fakeHttp.close();
	await fs.rm(workDir, { recursive: true, force: true });
}

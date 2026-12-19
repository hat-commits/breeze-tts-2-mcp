import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { once } from "node:events";

const execFileAsync = promisify(execFile);
const root = path.resolve(new URL("..", import.meta.url).pathname);
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-server-args-"));

interface RunResult { code: number; stdout: string; stderr: string }
async function runServer(args: string[], extraEnv: Record<string, string> = {}): Promise<RunResult> {
	try {
		const { stdout, stderr } = await execFileAsync("npx", ["tsx", "src/server.ts", ...args], {
			cwd: root,
			timeout: 20_000,
			env: { ...process.env, BREEZE_TTS_WORK_DIR: workDir, ...extraEnv },
		});
		return { code: 0, stdout: String(stdout), stderr: String(stderr) };
	} catch (error) {
		const e = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; signal?: string };
		assert.ok(!e.killed, `server ${args.join(" ")} must fail fast, not hang (killed by timeout)`);
		return { code: Number(e.code ?? -1), stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
	}
}

// --- Usage errors: exit 2 with usage on stderr, before any bootstrap ---
const usageCases: Array<[string[], RegExp]> = [
	[["--bogus"], /unknown argument: --bogus/],
	[["--httpp", "8123"], /unknown argument: --httpp/],
	[["--http", "99999"], /--http port must be an integer 1-65535, got: 99999/],
	[["--http", "0"], /1-65535/],
	[["--http", "abc"], /1-65535/],
	[["--http", "--browser"], /--http expects a port number/],
	[["--host"], /--host expects a value/],
	[["--host", "--browser"], /--host expects a value/],
	[["--browser"], /--browser requires --http \(or --host\) mode/],
];
for (const [args, needle] of usageCases) {
	const result = await runServer(args);
	assert.equal(result.code, 2, `${args.join(" ")} must exit 2 (got ${result.code}: ${result.stderr.slice(0, 200)})`);
	assert.match(result.stderr, needle, `${args.join(" ")} stderr must match ${needle}`);
	assert.match(result.stderr, /Usage: breeze-tts-mcp/, `${args.join(" ")} must print usage`);
}

// --help exits 0 with usage on stdout.
const help = await runServer(["--help"]);
assert.equal(help.code, 0);
assert.match(help.stdout, /Usage: breeze-tts-mcp/);

// --- BREEZE_TTS_URL trailing slash: requests hit single-slash paths ---
const seenPaths: string[] = [];
const fakeHttp = http.createServer((req, res) => {
	seenPaths.push(req.url ?? "");
	if (req.method === "GET" && req.url === "/v1/voices") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify([{
			id: "default", frames: 10, seconds: 0.5, encode_ms: 1, saved: true, ref_text: "reference",
		}]));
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
		// Trailing slash + surrounding whitespace must both be normalized away.
		BREEZE_TTS_URL: `  http://127.0.0.1:${address.port}/  `,
		BREEZE_TTS_WORK_DIR: workDir,
		BREEZE_TTS_PLAYER: "/bin/true",
	},
});
const client = new Client({ name: "server-args-test", version: "1.0.0" });
try {
	await client.connect(transport);
	const result = await client.callTool({ name: "listVoices", arguments: {} }) as {
		content?: Array<{ text?: string }>; isError?: boolean;
	};
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.ok(seenPaths.length > 0, "fake engine must have received requests");
	assert.ok(
		seenPaths.every((p) => p === "/v1/voices"),
		`all paths must be single-slash /v1/voices, saw: ${JSON.stringify(seenPaths)}`,
	);
	console.log("SERVER_ARGS_OK");
} finally {
	await client.close().catch(() => {});
	fakeHttp.close();
	await fs.rm(workDir, { recursive: true, force: true });
}

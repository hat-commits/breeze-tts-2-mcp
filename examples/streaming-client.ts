#!/usr/bin/env node
/**
 * A small MCP client for streaming speech with Breeze.
 *
 * Examples:
 *   npx tsx examples/streaming-client.ts --text "Hello there." --playback after
 *   printf 'First sentence. Second sentence.\n' | npx tsx examples/streaming-client.ts
 *   npx tsx examples/streaming-client.ts --voice narrator --instruction "Calm and clear"
 *
 * Interactive mode accepts :instruction <text>, :status, :end, and :cancel.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseArgs } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import process from "node:process";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = process.env.BREEZE_MCP_SERVER
	? path.resolve(process.env.BREEZE_MCP_SERVER)
	: path.join(repoRoot, "dist/src/server.js");
const parsed = parseArgs({
	allowPositionals: true,
	options: {
		text: { type: "string", short: "t" },
		voice: { type: "string", short: "v" },
		instruction: { type: "string", short: "i" },
		design: { type: "string" },
		playback: { type: "string", default: "stream" },
		"no-play": { type: "boolean", default: false },
		"save-output": { type: "boolean", default: false },
		"ephemeral-after-playback": { type: "boolean", default: false },
		seed: { type: "string" },
		help: { type: "boolean", short: "h", default: false },
	},
});
const args = parsed.values;

function usage(): void {
	console.log(`Usage: npx tsx examples/streaming-client.ts [options] [text...]

Options:
  -t, --text TEXT             Speak one complete text value
  -v, --voice ID              Saved Breeze voice ID (default: server default)
  -i, --instruction TEXT      Delivery instruction
      --design DESCRIPTION    Design a voice from this description
      --playback MODE         Local playback: stream (default) or after
      --no-play               Do not play audio locally
      --save-output           Save the session WAV on the server.
                              Sessions do not save by default.
      --ephemeral-after-playback
                              Allow --playback after when saving is off.
                              When playback is enabled, the server logs the
                              temporary WAV path and deletes it after playback.
      --seed INTEGER          Reproducible generation seed
      --help                  Show this help

When you omit --text and positional arguments, the client reads piped input or
starts an interactive prompt. Interactive commands: :instruction TEXT, :status,
:end, :cancel.

A Breeze server must be running. Set BREEZE_TTS_WS_URL to override WebSocket
discovery, or set BREEZE_MCP_SERVER to use another built MCP server.`);
}

if (args.help) {
	usage();
	process.exit(0);
}
if (args.playback !== "stream" && args.playback !== "after") {
	throw new Error("--playback must be 'stream' or 'after'");
}
if (args.design && args.voice) throw new Error("--design cannot be combined with --voice");
const envForcesSave = ["1", "true", "yes", "on"].includes(
	(process.env.BREEZE_TTS_SAVE_OUTPUT ?? "").trim().toLowerCase(),
);
if (args.playback === "after" && !args["save-output"] && !envForcesSave && !args["ephemeral-after-playback"]) {
	throw new Error("--playback after requires a saved WAV. Pass --save-output to keep one, --ephemeral-after-playback to use a temporary WAV, or choose --playback stream.");
}

const client = new Client({ name: "breeze-streaming-example", version: "1.0.0" });
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [serverPath, ...(args["ephemeral-after-playback"] ? ["--ephemeral-after-playback"] : [])],
	cwd: repoRoot,
	env: process.env as Record<string, string>,
});
let sessionId: string | undefined;
let closing = false;

function resultText(result: unknown): string {
	const value = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
	const rendered = (value.content ?? []).map((part) => part.type === "text" ? part.text ?? "" : JSON.stringify(part)).join("\n");
	if (value.isError) throw new Error(rendered || "MCP tool call failed");
	return rendered;
}

async function call(name: string, arguments_: Record<string, unknown>): Promise<string> {
	const result = await client.callTool({ name, arguments: arguments_ });
	return resultText(result);
}

async function cancelAndExit(): Promise<void> {
	if (closing) return;
	closing = true;
	try {
		if (sessionId) console.error(await call("cancelSpeechSession", { sessionId }));
	} catch (error) {
		console.error(`Could not cancel active session: ${error}`);
	} finally {
		await client.close().catch(() => {});
		process.exit(130);
	}
}
process.once("SIGINT", () => { void cancelAndExit(); });

async function main(): Promise<void> {
	await client.connect(transport);
	const startArgs: Record<string, unknown> = {
		play: !args["no-play"],
		playbackMode: args.playback,
	};
	if (args["save-output"]) startArgs.saveOutput = true;
	if (args["ephemeral-after-playback"]) startArgs.ephemeralAfterPlayback = true;
	if (args.design) {
		startArgs.designVoice = true;
		startArgs.instruction = args.instruction ?? args.design;
	} else {
		if (args.voice) startArgs.voiceId = args.voice;
		if (args.instruction) startArgs.instruction = args.instruction;
	}
	if (args.seed !== undefined) {
		const seed = Number(args.seed);
		if (!Number.isSafeInteger(seed)) throw new Error("--seed must be an integer");
		startArgs.seed = seed;
	}

	const started = await call("startSpeechSession", startArgs);
	sessionId = /Speech session ([a-f0-9-]{36})/i.exec(started)?.[1];
	if (!sessionId) throw new Error(`Could not read session id from server response: ${started}`);
	console.error(started);

	const send = async (text: string, flush = false) => {
		if (!text.trim()) return;
		console.error(await call("sendSpeechText", { sessionId, text, flush }));
	};

	let cancelled = false;
	if (args.text !== undefined || parsed.positionals.length > 0) {
		await send(args.text ?? parsed.positionals.join(" "), true);
	} else if (process.stdin.isTTY) {
		const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
		try {
			for (;;) {
				const line = await rl.question("speech> ");
				if (line === ":end") break;
				if (line === ":cancel") {
					console.error(await call("cancelSpeechSession", { sessionId }));
					cancelled = true;
					break;
				}
				if (line === ":status") {
					console.error(await call("speechSessionStatus", { sessionId }));
					continue;
				}
				if (line.startsWith(":instruction ")) {
					console.error(await call("updateSpeechSession", { sessionId, instruction: line.slice(13) }));
					continue;
				}
				await send(line);
			}
		} finally {
			rl.close();
		}
	} else {
		process.stdin.setEncoding("utf8");
		for await (const chunk of process.stdin) await send(String(chunk));
	}

	if (!cancelled) console.log(await call("endSpeechSession", { sessionId }));
}

try {
	await main();
} catch (error) {
	console.error(`Streaming client failed: ${error}`);
	if (sessionId) {
		try { console.error(await call("cancelSpeechSession", { sessionId })); } catch { /* server may already be disconnected */ }
	}
	process.exitCode = 1;
} finally {
	await client.close().catch(() => {});
}

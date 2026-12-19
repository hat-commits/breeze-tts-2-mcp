#!/usr/bin/env node
/**
 * breeze-speak CLI — the same speech core the MCP server uses, runnable from a
 * shell. Skills that need a voice can invoke this without an MCP host.
 *
 * Usage:
 *   npx tsx src/cli.ts --text "Hello there." --instruction "Calm and clear."
 *   node dist/src/cli.js --text "..." [--voice default] [--cfg-scale 2]
 *        [--max-chunk-chars 200] [--pause-ms 400] [--no-clean] [--seed 42]
 *        [--no-play] [--no-save-output] [--save-output]
 *
 * The CLI always runs in the foreground. Background jobs belong to the MCP
 * server process; poll them with its `speechJobs` tool.
 */

import { type SpeechRequest, speakText } from "./speech.ts";

function parseArgs(argv: string[]): SpeechRequest {
	const request: SpeechRequest = {};
	let index = 0;

	// The next token must exist and not be another flag — a missing value is
	// a usage error, never a silent undefined/empty.
	const valueAfter = (flag: string): string => {
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`${flag} expects a value`);
		}
		return value;
	};

	const setNumber = (
		key: "cfgScale" | "maxChunkChars" | "pauseMs" | "seed",
		value: string,
	): void => {
		const parsed = Number(value);
		if (value.trim() === "" || !Number.isFinite(parsed)) {
			throw new Error(`${key} expects a number, got: ${value}`);
		}
		request[key] = parsed;
	};

	for (; index < argv.length; index++) {
		const arg = argv[index];
		switch (arg) {
			case "--text":
				request.text = valueAfter("--text");
				index++;
				break;
			case "--instruction":
				request.instruction = valueAfter("--instruction");
				index++;
				break;
			case "--voice":
				request.voiceId = valueAfter("--voice");
				index++;
				break;
			case "--cfg-scale":
				setNumber("cfgScale", valueAfter("--cfg-scale"));
				index++;
				break;
			case "--max-chunk-chars":
				setNumber("maxChunkChars", valueAfter("--max-chunk-chars"));
				index++;
				break;
			case "--pause-ms":
				setNumber("pauseMs", valueAfter("--pause-ms"));
				index++;
				break;
			case "--seed":
				setNumber("seed", valueAfter("--seed"));
				index++;
				break;
			case "--no-clean":
				request.cleanMarkdown = false;
				break;
			case "--no-play":
				request.play = false;
				break;
			case "--no-save-output":
				request.saveOutput = false;
				break;
			case "--save-output":
				request.saveOutput = true;
				break;
			case "--help":
			case "-h":
				console.log(
					"Usage: breeze-speak --text TEXT [--instruction DIR] [--voice ID] [--cfg-scale N]\n" +
						"                   [--max-chunk-chars N] [--pause-ms N] [--seed N]\n" +
						"                   [--no-clean] [--no-play] [--no-save-output] [--save-output]",
				);
				process.exit(0);
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	return request;
}

async function main(): Promise<void> {
	const request = parseArgs(process.argv.slice(2));

	if (!request.text) {
		console.error("Error: --text is required");
		process.exitCode = 1;
		return;
	}

	const job = await speakText(request);
	if (job.status === "error" || (job.saveOutput && !job.wavPath)) {
		console.error(`Error speaking: ${job.error ?? "unknown failure"}`);
		process.exitCode = 1;
		return;
	}
	const piecesNote =
		job.pieces.length > 1 ? ` in ${job.pieces.length} sentence pieces` : "";
	console.log(
		`Spoke ${job.audioSeconds}s of audio${piecesNote}.\n${job.wavPath ? `Saved: ${job.wavPath}` : "Output was not saved (saving is off)."}\n${job.playbackNote ?? "Playback was queued."}${job.directiveNote ? `\n${job.directiveNote}` : ""}`,
	);
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

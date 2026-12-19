/**
 * Shared speech core used by both the MCP server (server.ts) and the skill CLI
 * (cli.ts): an ordered speech job pipeline plus machine-wide playback
 * coordination.
 *
 * Design:
 * - Generation is serialized inside this process (Breeze serves one request at
 *   a time; a second concurrent request is rejected with 409).
 * - Playback entries chain through an in-process FIFO, so a turn's utterances
 *   play back in submission order with their trailing silence intact.
 * - Playback is additionally guarded by a machine-wide lock (a bound unix
 *   domain socket), so two separately registered MCP clients - say Zed and
 *   Claude Code - take turns instead of talking over each other. Holder
 *   crashes recover automatically: a dead socket fails to connect, gets
 *   removed and rebound.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Writable } from "node:stream";

import { type SpeechPiece } from "./breezeClient.ts";
import { generateSpeech, resolveSaveOutput, SAMPLE_RATE } from "./breezeClient.ts";
import {
	parseDirectives,
	summarizeDirectiveReport,
} from "./directives.ts";
import { splitIntoChunks } from "./split.ts";
import { cleanForSpeech } from "./textClean.ts";

function log(...parts: unknown[]): void {
	console.error("[breeze-speech]", ...parts);
}

/// --- playback ---

const execFileAsync = promisify(execFile);
const PLAYER_FALLBACKS = ["ffplay", "mpv", "paplay", "aplay"];
let playerPromise: Promise<string | null> | undefined;
// In-process playback FIFO: full lifecycles (lock → spawn → exit → release)
// chain here, but queuing returns immediately so callers are never blocked.
let playbackQueue: Promise<void> = Promise.resolve();
const LOCK_PATH =
	process.env.BREEZE_TTS_PLAYBACK_LOCK ??
	path.join(
		os.tmpdir(),
		`breeze-tts-${process.getuid?.() ?? 0}-playback-lock.sock`,
	);

function playerArgs(player: string, wavPath: string): string[] {
	const name = path.basename(player);
	if (name.startsWith("ffplay")) {
		return ["-nodisp", "-autoexit", "-loglevel", "quiet", wavPath];
	}
	if (name.startsWith("mpv")) {
		return ["--no-video", "--really-quiet", wavPath];
	}
	return [wavPath];
}

async function findPlayer(): Promise<string | null> {
	playerPromise ??= (async () => {
		const candidates = process.env.BREEZE_TTS_PLAYER
			? [process.env.BREEZE_TTS_PLAYER]
			: PLAYER_FALLBACKS;
		for (const candidate of candidates) {
			try {
				if (candidate.includes(path.sep)) {
					await fs.access(candidate, fs.constants.X_OK);
					return candidate;
				}
				const { stdout } = await execFileAsync("which", [candidate]);
				const found = stdout.trim();
				if (found) return found;
			} catch {
				// no such command, keep probing
			}
		}
		return null;
	})();
	return playerPromise;
}

function isLockSocketAlive(): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect(LOCK_PATH);
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

/**
 * Bind the machine-wide playback lock. The socket only exists while somebody
 * is actually playing, so a crashed holder is detected by a failed connect and
 * cleaned up here. Returns the bound server plus how long acquisition WAITED —
 * a nonzero wait means another process held the lock (their clip just
 * finished or is finishing), which is the correct place to insert a handoff
 * gap so back-to-back clips from different clients don't butt together.
 */
async function acquirePlaybackLock(): Promise<{
	server: net.Server;
	waitedMs: number;
}> {
	const started = Date.now();
	const deadline = started + PLAYBACK_LOCK_TIMEOUT_MS; // bounded by the longest plausible clip
	for (;;) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for the machine-wide playback lock");
		}
		const alive = await isLockSocketAlive();
		if (!alive) {
			try {
				await fs.rm(LOCK_PATH, { force: true });
			} catch {
				// nothing to clean up
			}
			// between the cleanup and this bind a competitor may win; the loop
			// retries on EADDRINUSE
			const held = await new Promise<net.Server | null>((resolve) => {
				const srv = net.createServer();
				srv.once("error", () => resolve(null));
				srv.listen(LOCK_PATH, () => resolve(srv));
			});
			if (held) {
				return { server: held, waitedMs: Date.now() - started };
			}
		}
		await new Promise((r) => setTimeout(r, 150));
	}
}

/**
 * Queue a WAV for playback and return immediately. The chained lifecycle takes
 * the machine-wide lock, plays, then releases, so entries play back serially
 * with their trailing silence intact - across entries and across processes.
 * `lifecycle` resolves when THIS clip has actually finished playing (spawn
 * exited, lock released), so callers can report the truth instead of a queue
 * promise.
 */
export interface QueuedPlayback {
	message: string;
	lifecycle: Promise<void>;
}

// Handoff gap: when acquiring the playback lock required waiting (another
// client's clip was ahead of ours), hold that much dead air before playing so
// consecutive clips from different clients don't butt together.
const HANDOFF_CONTENTION_MS = 250;
const HANDOFF_GAP_MS = 750;

// Playback bounds. The env overrides exist so tests can shrink the lock
// deadline and the watchdog instead of waiting out real clips.
function envIntOverride(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined) return undefined;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
const PLAYBACK_LOCK_TIMEOUT_MS = envIntOverride("BREEZE_TTS_PLAYBACK_LOCK_TIMEOUT_MS") ?? 120_000;
const PLAYBACK_TIMEOUT_OVERRIDE_MS = envIntOverride("BREEZE_TTS_PLAYBACK_TIMEOUT_MS");
const PLAYBACK_MIN_TIMEOUT_MS = 30_000;
const PLAYBACK_TIMEOUT_MARGIN_MS = 15_000;
const PLAYBACK_FALLBACK_TIMEOUT_MS = 600_000;
const PLAYBACK_KILL_GRACE_MS = 2_000;
const STREAM_GAP_TIMEOUT_MS = 30_000;

/** SIGTERM a player, escalating to SIGKILL after a grace period so a hung player can never hold the lock/FIFO forever. */
function killPlayer(child: ReturnType<typeof spawn>): void {
	if (child.exitCode !== null) return;
	child.kill("SIGTERM");
	const timer = setTimeout(() => {
		if (child.exitCode === null) child.kill("SIGKILL");
	}, PLAYBACK_KILL_GRACE_MS);
	timer.unref?.();
}

/** How long a WAV clip may play before the watchdog kills the player: its duration (from file size) + margin, floored. */
async function wavPlaybackTimeoutMs(wavPath: string): Promise<number> {
	if (PLAYBACK_TIMEOUT_OVERRIDE_MS !== undefined) return PLAYBACK_TIMEOUT_OVERRIDE_MS;
	try {
		const { size } = await fs.stat(wavPath);
		const seconds = Math.max(0, size - 44) / (SAMPLE_RATE * 2);
		return Math.max(PLAYBACK_MIN_TIMEOUT_MS, Math.ceil(seconds * 1000) + PLAYBACK_TIMEOUT_MARGIN_MS);
	} catch {
		return PLAYBACK_FALLBACK_TIMEOUT_MS;
	}
}

export async function queueWavFile(wavPath: string): Promise<QueuedPlayback> {
	const player = await findPlayer();
	if (!player) {
		return {
			message: `Playback skipped: no audio player found (tried ${PLAYER_FALLBACKS.join(", ")}). Set BREEZE_TTS_PLAYER to one.`,
			lifecycle: Promise.resolve(),
		};
	}
	// Self-healing chain: recover from any earlier failure, acquire the lock
	// INSIDE the try (a lock timeout must not reject the shared queue), and
	// swallow/log failures so one broken clip never wedges later playback.
	const lifecycle = playbackQueue.catch(() => {}).then(async () => {
		let lock: net.Server | undefined;
		try {
			const acquired = await acquirePlaybackLock();
			lock = acquired.server;
			if (acquired.waitedMs > HANDOFF_CONTENTION_MS) {
				// another client's clip just ended — the handoff gap is dead air
				// spent HOLDING the lock, so the next queued entry stays behind it
				await new Promise((r) => setTimeout(r, HANDOFF_GAP_MS));
			}
			const timeoutMs = await wavPlaybackTimeoutMs(wavPath);
			await new Promise<void>((resolve, reject) => {
				const child = spawn(player, playerArgs(player, wavPath), {
					stdio: "ignore",
				});
				let timedOut = false;
				const timer = setTimeout(() => {
					timedOut = true;
					log(`playback watchdog: killing ${path.basename(player)} after ${timeoutMs}ms`);
					killPlayer(child);
				}, timeoutMs);
				timer.unref?.();
				const settle = (fn: () => void) => {
					clearTimeout(timer);
					fn();
				};
				child.on("error", (error) => settle(() => reject(error)));
				child.on("exit", (code) =>
					settle(() => {
						if (timedOut) reject(new Error(`${path.basename(player)} playback timed out after ${timeoutMs}ms (player killed)`));
						else if (code === 0) resolve();
						else reject(new Error(`${path.basename(player)} exited with code ${code}`));
					}),
				);
			});
		} catch (error) {
			// log and swallow: a broken link must never kill the playback chain
			log("playback failed:", error);
		} finally {
			lock?.close();
		}
	});
	playbackQueue = lifecycle;
	log("queued", wavPath);
	return {
		message: `Queued for playback through the local speakers via ${path.basename(player)}.`,
		lifecycle,
	};
}

/** Fire-and-forget queueing for callers that only want the message. */
export async function playWavFile(wavPath: string): Promise<string> {
	const { message, lifecycle } = await queueWavFile(wavPath);
	void lifecycle.catch(() => {});
	return message;
}

/**
 * Queue already-generated PCM for playback without any file on disk — the
 * save-off counterpart to queueWavFile. Reuses the raw-PCM player support;
 * a player that only accepts file paths gets an explicit skipped note
 * (there is deliberately no file to fall back to when saving is off).
 * Returns immediately; the audio plays in FIFO order via openStreamingPlayback.
 */
export async function queuePcmPlayback(
	pcm: Buffer,
	sampleRate = SAMPLE_RATE,
): Promise<QueuedPlayback> {
	const player = await findPlayer();
	if (!player) {
		return {
			message: `Playback skipped: no audio player found (tried ${PLAYER_FALLBACKS.join(", ")}). Set BREEZE_TTS_PLAYER to one. The clip was not saved.`,
			lifecycle: Promise.resolve(),
		};
	}
	if (!rawPlayerArgs(player, sampleRate)) {
		return {
			message: `Playback skipped: ${path.basename(player)} does not accept raw PCM, and saving is disabled for this clip so there is no file to play.`,
			lifecycle: Promise.resolve(),
		};
	}
	const lifecycle = (async () => {
		const sink = await openStreamingPlayback(sampleRate);
		if (!sink.available) return;
		await sink.write(pcm);
		await sink.end();
	})().catch((error) => log("in-memory playback failed:", error));
	log("queued in-memory PCM playback", `${pcm.length} bytes`);
	return {
		message: `Queued for playback through the local speakers via ${path.basename(player)} (in-memory; not saved).`,
		lifecycle,
	};
}

/** Fire-and-forget in-memory playback for callers that only want the message. */
export async function playPcmBuffer(
	pcm: Buffer,
	sampleRate = SAMPLE_RATE,
): Promise<string> {
	const { message, lifecycle } = await queuePcmPlayback(pcm, sampleRate);
	void lifecycle.catch(() => {});
	return message;
}

export interface StreamingPlaybackSink {
	available: boolean;
	playerName?: string;
	write(pcm: Buffer): Promise<void>;
	end(): Promise<void>;
	abort(): Promise<void>;
}

/**
 * Open a raw-PCM player as an entry in the same in-process FIFO and machine-wide
 * lock used by WAV playback. The lock stays held until end()/abort().
 */
export async function openStreamingPlayback(sampleRate: number): Promise<StreamingPlaybackSink> {
	const player = await findPlayer();
	if (!player) {
		return {
			available: false,
			write: async () => {},
			end: async () => {},
			abort: async () => {},
		};
	}
	const args = rawPlayerArgs(player, sampleRate);
	if (!args) {
		return {
			available: false,
			playerName: path.basename(player),
			write: async () => {},
			end: async () => {},
			abort: async () => {},
		};
	}

	let child: ReturnType<typeof spawn> | undefined;
	const inputRef: { writable?: Writable } = {};
	let settled = false;
	let resolveReady!: () => void;
	let rejectReady!: (error: Error) => void;
	let resolveFinished!: () => void;
	let rejectFinished!: (error: Error) => void;
	const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
	const finished = new Promise<void>((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
	// Attach a handler immediately so a playback failure cannot become an
	// unhandled rejection while generation is still running.
	void finished.catch(() => {});
	let gapTimer: NodeJS.Timeout | undefined;
	let gapTimedOut = false;
	const armGapWatchdog = () => {
		clearTimeout(gapTimer);
		const gapMs = PLAYBACK_TIMEOUT_OVERRIDE_MS ?? STREAM_GAP_TIMEOUT_MS;
		gapTimer = setTimeout(() => {
			gapTimedOut = true;
			log(`streaming playback watchdog: no audio written for ${gapMs}ms; killing player`);
			if (child) killPlayer(child);
		}, gapMs);
		gapTimer.unref?.();
	};
	const lifecycle = playbackQueue.catch(() => {}).then(async () => {
		const { server: lock, waitedMs } = await acquirePlaybackLock();
		try {
			if (waitedMs > HANDOFF_CONTENTION_MS) await new Promise((r) => setTimeout(r, HANDOFF_GAP_MS));
			child = spawn(player, args, { stdio: ["pipe", "ignore", "ignore"] });
			const stream = child.stdin;
			if (!stream) throw new Error("Audio player has no PCM input stream");
			inputRef.writable = stream;
			child.once("error", (error) => {
				if (!settled) { settled = true; rejectReady(error); }
				rejectFinished(error);
			});
			child.once("exit", (code) => {
				if (!settled) {
					settled = true;
					const error = new Error(`${path.basename(player)} exited before PCM playback started (code ${code})`);
					rejectReady(error);
					rejectFinished(error);
				} else if (gapTimedOut) rejectFinished(new Error(`${path.basename(player)} streaming playback timed out (no audio written within the gap limit; player killed)`));
				else if (code === 0) resolveFinished();
				else rejectFinished(new Error(`${path.basename(player)} exited with code ${code}`));
			});
			stream.once("error", (error) => rejectFinished(error));
			settled = true;
			resolveReady();
			armGapWatchdog();
			await finished;
		} catch (error) {
			if (!settled) { settled = true; rejectReady(error instanceof Error ? error : new Error(String(error))); }
			throw error;
		} finally {
			clearTimeout(gapTimer);
			lock.close();
		}
	});
	playbackQueue = lifecycle.catch((error) => log("streaming playback failed:", error));
	await ready;

	const current = child;
	const currentInput = inputRef.writable;
	if (!current || !currentInput) throw new Error("Audio player failed to start");
	return {
		available: true,
		playerName: path.basename(player),
		write: async (pcm) => {
			if (current.exitCode !== null || current.killed) throw new Error("Audio player is no longer accepting PCM");
			if (!currentInput.write(pcm)) await new Promise<void>((resolve, reject) => {
				currentInput.once("drain", resolve);
				currentInput.once("error", reject);
			});
			armGapWatchdog();
		},
		end: async () => {
			clearTimeout(gapTimer);
			if (!currentInput.destroyed) currentInput.end();
			await finished;
		},
		abort: async () => {
			clearTimeout(gapTimer);
			killPlayer(current);
			await finished.catch(() => {});
		},
	};
}

function rawPlayerArgs(player: string, sampleRate: number): string[] | undefined {
	const name = path.basename(player).toLowerCase();
	if (name.startsWith("ffplay")) return ["-nodisp", "-autoexit", "-loglevel", "quiet", "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "-i", "pipe:0"];
	if (name.startsWith("mpv")) return ["--no-video", "--really-quiet", "--demuxer=rawaudio", "--demuxer-rawaudio-format=s16le", `--demuxer-rawaudio-rate=${sampleRate}`, "--demuxer-rawaudio-channels=1", "-"];
	if (name.startsWith("paplay")) return ["--raw", "--format=s16le", `--rate=${sampleRate}`, "--channels=1"];
	if (name.startsWith("aplay")) return ["-t", "raw", "-f", "S16_LE", "-r", String(sampleRate), "-c", "1"];
	return undefined;
}

/** Test/audit hook: resolves when every queued playback has finished. */
export async function waitPlaybackIdle(): Promise<void> {
	await playbackQueue;
}

/// --- speech jobs ---

export type JobStatus = "queued" | "generating" | "playing" | "done" | "error";

export interface SpeechJob {
	id: string;
	fileStem: string;
	text: string;
	cleanedText: string;
	pieces: SpeechPiece[];
	params: {
		instruction?: string;
		voiceId?: string;
		cfgScale: number;
		seed?: number;
		pauseMs: number;
	};
	play: boolean;
	/** Resolved at submit time (per-call > BREEZE_TTS_SAVE_OUTPUT > on). */
	saveOutput: boolean;
	background: boolean;
	createdAt: number;
	status: JobStatus;
	error?: string;
	wavPath?: string;
	audioSeconds?: number;
	playbackNote?: string;
	playbackLifecycle?: Promise<void>;
	directiveNote?: string;
	trailingPauseMs?: number;
	pieceLabels?: string[];
	transcript?: string;
	savePieces?: boolean;
	normalizePieces?: boolean;
	resolve?: (job: SpeechJob) => void;
}

export interface SpeechRequest {
	text?: string;
	instruction?: string;
	voiceId?: string;
	cfgScale?: number;
	maxChunkChars?: number;
	pauseMs?: number;
	cleanMarkdown?: boolean;
	seed?: number;
	play?: boolean;
	background?: boolean;
	/** Save output files for this call. Undefined uses the batch default (save on unless BREEZE_TTS_SAVE_OUTPUT is set falsy). */
	saveOutput?: boolean;
}

const JOB_HISTORY_LIMIT = 30;
const speechJobs = new Map<string, SpeechJob>();
let jobSequence = 0;
let pumping = false;

export function newId(): string {
	jobSequence += 1;
	return (
		Math.random().toString(36).slice(2, 6) + (jobSequence % 10000).toString(36)
	);
}

function submitSpeechJob(request: SpeechRequest): SpeechJob {
	const cfgScale = request.cfgScale ?? 2.5;
	const maxChunkChars = request.maxChunkChars ?? 300;
	const pauseMs = request.pauseMs ?? 400;

	const raw = request.text ?? "";
	const cleanedText =
		request.cleanMarkdown === false ? raw : cleanForSpeech(raw);
	// directives parse on the RAW text (before cleaning), then each segment is
	// cleaned and sentence-split; a segment's pause sits on its FIRST chunk
	// speak is single-voice: {voice:...} directives surface with a redirect
	// to speakScript instead of being silently dropped
	const parsed = parseDirectives(raw, { voiceMode: "ignore" });
	const directiveNote = summarizeDirectiveReport(parsed.report, { singleVoice: true });
	const pieces: SpeechPiece[] = [];
	for (const segment of parsed.segments) {
		const segmentText =
			request.cleanMarkdown === false ? segment.text : cleanForSpeech(segment.text);
		let first = true;
		for (const chunk of splitIntoChunks(segmentText, maxChunkChars)) {
			pieces.push({
				text: chunk,
				...(first && segment.pauseBeforeMs !== undefined
					? { pauseBeforeMs: segment.pauseBeforeMs }
					: {}),
			});
			first = false;
		}
	}

	const job: SpeechJob = {
		id: newId(),
		fileStem: "speak",
		text: request.text ?? "",
		cleanedText,
		transcript: cleanedText,
		pieces,
		...(directiveNote ? { directiveNote } : {}),
		...(parsed.trailingPauseMs !== undefined
			? { trailingPauseMs: parsed.trailingPauseMs }
			: {}),
		params: {
			instruction: request.instruction,
			voiceId: request.voiceId,
			cfgScale,
			seed: request.seed,
			pauseMs,
		},
		play: request.play ?? true,
		saveOutput: resolveSaveOutput(request.saveOutput, "batch"),
		background: request.background ?? false,
		createdAt: Date.now(),
		status: "queued",
	};

	// bounded history: drop oldest finished entries
	if (speechJobs.size >= JOB_HISTORY_LIMIT) {
		for (const [id, existing] of speechJobs) {
			if (existing.status === "done" || existing.status === "error") {
				speechJobs.delete(id);
			}
		}
	}
	speechJobs.set(job.id, job);
	return job;
}

/** Compiled pieces + params, ready for the job pipeline (no re-parsing). */
	export interface PiecesSubmission {
	pieces: SpeechPiece[];
	directiveNote?: string;
	trailingPauseMs?: number;
	fileStem?: string;
	params: {
		instruction?: string;
		voiceId?: string;
		cfgScale: number;
		seed?: number;
		pauseMs: number;
	};
	play?: boolean;
	/** Save output files for this call. Undefined uses the batch default (save on unless BREEZE_TTS_SAVE_OUTPUT is set falsy). */
	saveOutput?: boolean;
	/** per-piece voice labels for filenames and the manifest */
	pieceLabels?: string[];
	/** the input transcript, saved alongside the output */
	transcript?: string;
	/** per-piece wav files + manifest in a dated job folder */
	savePieces?: boolean;
	/** light gain-only RMS matching across pieces */
	normalizePieces?: boolean;
}

function submitPiecesJob(submission: PiecesSubmission): SpeechJob {
	const job: SpeechJob = {
		id: newId(),
		fileStem: submission.fileStem ?? "script",
		text: submission.pieces.map((p) => p.text).join(" "),
		cleanedText: submission.pieces.map((p) => p.text).join(" "),
		pieces: submission.pieces,
		...(submission.directiveNote ? { directiveNote: submission.directiveNote } : {}),
		...(submission.trailingPauseMs !== undefined
			? { trailingPauseMs: submission.trailingPauseMs }
			: {}),
		params: submission.params,
		play: submission.play ?? true,
		saveOutput: resolveSaveOutput(submission.saveOutput, "batch"),
		...(submission.pieceLabels ? { pieceLabels: submission.pieceLabels } : {}),
		...(submission.transcript !== undefined ? { transcript: submission.transcript } : {}),
		...(submission.savePieces !== undefined ? { savePieces: submission.savePieces } : {}),
		...(submission.normalizePieces !== undefined ? { normalizePieces: submission.normalizePieces } : {}),
		background: false,
		createdAt: Date.now(),
		status: "queued",
	};
	if (speechJobs.size >= JOB_HISTORY_LIMIT) {
		for (const [id, existing] of speechJobs) {
			if (existing.status === "done" || existing.status === "error") {
				speechJobs.delete(id);
			}
		}
	}
	speechJobs.set(job.id, job);
	return job;
}

/** Submit compiled script pieces; the promise resolves at queue end (playing). */
export function speakScriptPieces(
	submission: PiecesSubmission,
): Promise<SpeechJob> {
	const job = submitPiecesJob(submission);
	const promise = new Promise<SpeechJob>((resolve) => {
		job.resolve = resolve;
	});
	void pumpSpeechQueue().catch((error) => log("pump died:", error));
	return promise;
}

/** Fire-and-forget compiled submission (background scripts). */
export function submitScriptPieces(submission: PiecesSubmission): SpeechJob {
	const job = submitPiecesJob(submission);
	void pumpSpeechQueue();
	return job;
}

async function runJob(job: SpeechJob): Promise<void> {
	if (job.pieces.length === 0) {
		job.status = "error";
		job.error =
			"no speakable text was provided (it may have been only markdown or code, which are stripped before generation)";
		job.resolve?.(job);
		return;
	}
	job.status = "generating";
	try {
		const clip = await generateSpeech(job.pieces, {
			instruction: job.params.instruction,
			voiceId: job.params.voiceId,
			cfgScale: job.params.cfgScale,
			seed: job.params.seed,
			pauseMs: job.params.pauseMs,
			trailingPauseMs: job.trailingPauseMs,
			fileStem: job.fileStem,
			saveOutput: job.saveOutput,
			savePieces: job.savePieces,
			normalizePieces: job.normalizePieces,
			pieceLabels: job.pieceLabels,
			transcript: job.transcript,
		});
		job.wavPath = clip.wavPath;
		job.audioSeconds = clip.audioSeconds;
		// the call returns when generation ends; playback is chained on the FIFO
		// and the job stays "playing" until this clip has actually finished —
		// speechJobs can then report the truth instead of a queue promise
		let queued: QueuedPlayback;
		if (job.play) {
			// saved clips play from their file; unsaved clips pipe PCM from memory
			queued = clip.wavPath
				? await queueWavFile(clip.wavPath)
				: await queuePcmPlayback(clip.pcm);
		} else {
			queued = {
				message: "Playback was skipped for this call.",
				lifecycle: Promise.resolve(),
			};
		}
		job.playbackNote = queued.message;
		job.playbackLifecycle = queued.lifecycle;
		job.status = "playing";
		// truth for speechJobs: the job stays "playing" until the clip has
		// actually finished — but the resolve fires NOW, at generation/queue
		// end. A blocking call must not hold the agent for the playback itself
		// (MCP clients have request timeouts); the audio continues on the FIFO
		// after the call returns.
		void job.playbackLifecycle.then(
			() => {
				job.status = "done";
			},
			() => {
				job.status = "done";
			},
		);
		job.resolve?.(job);
	} catch (error) {
		job.status = "error";
		job.error = String(error);
		log("job", job.id, "failed:", error);
		job.resolve?.(job);
	}
}

async function pumpSpeechQueue(): Promise<void> {
	if (pumping) return;
	pumping = true;
	try {
		for (;;) {
			const next = [...speechJobs.values()].find((j) => j.status === "queued");
			if (!next) return;
			await runJob(next);
		}
	} finally {
		pumping = false;
	}
}

/** Submit a job and get a promise resolving at the terminal state */
export function speakText(request: SpeechRequest): Promise<SpeechJob> {
	const job = submitSpeechJob(request);
	const promise = new Promise<SpeechJob>((resolve) => {
		job.resolve = resolve;
	});
	void pumpSpeechQueue().catch((error) => log("pump died:", error));
	return promise;
}

/** Submit and return immediately (background mode) */
export function submitSpeech(request: SpeechRequest): SpeechJob {
	const job = submitSpeechJob(request);
	void pumpSpeechQueue();
	return job;
}

export function describeSpeechJobs(): string {
	const jobs = [...speechJobs.values()].slice(-8).reverse();
	if (jobs.length === 0) return "No speech jobs in this session.";
	return jobs
		.map((j) => {
			const age = Math.round((Date.now() - j.createdAt) / 1000);
			const status = j.status === "error" ? `error: ${j.error}` : j.status;
			const clip =
				j.wavPath && j.audioSeconds
					? ` → ${j.audioSeconds}s: ${j.wavPath}`
					: j.saveOutput === false
						? " (not saved)"
						: "";
			return `- [${j.id}] ${status} (${age}s ago, ${j.pieces.length} pieces, voice "${j.params.voiceId ?? "default"}"${j.background ? ", background" : ""})${clip}`;
		})
		.join("\n");
}

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DiscardWavWriter, StreamingWavWriter, type SessionAudioWriter } from "./streamingWav.ts";
import { resolveSaveOutput } from "./breezeClient.ts";
import { BreezeWebSocketSession, type BreezeSessionOptions, type SessionState } from "./breezeWebSocket.ts";
import { openStreamingPlayback, playWavFile, queueWavFile, type StreamingPlaybackSink } from "./speech.ts";
import { splitIntoChunks } from "./split.ts";

const MAX_ACTIVE = envInt("BREEZE_TTS_MAX_SESSIONS", 4, 1, 16);
const MAX_RETAINED = envInt("BREEZE_TTS_SESSION_HISTORY", 40, 5, 200);
const MAX_TEXT_CHARS = envInt("BREEZE_TTS_SESSION_MAX_CHARS", 100_000, 1_000, 1_000_000);
const MAX_AUDIO_BYTES = envInt("BREEZE_TTS_SESSION_MAX_BYTES", 128 * 1024 * 1024, 1024, 0xffff_ff00);
const IDLE_MS = envInt("BREEZE_TTS_SESSION_IDLE_MS", 10 * 60_000, 250, 24 * 60 * 60_000);
/**
 * Session text is spoken piece by piece, and one Breeze generation pass covers
 * one piece: past roughly this many characters a single pass runs out of new
 * frames mid-word (the engine's `max_new_tokens` frame cap cannot be raised
 * over the WebSocket) and the audio cuts off at full voice level. The one-shot
 * `speak` path chunks at 300 characters for exactly this reason, so the
 * session path reuses the same sentence-boundary cap.
 */
const MAX_PIECE_CHARS = 300;

/**
 * Characters that count toward "was this text actually spoken". The engine
 * echoes the exact text of every piece it starts via `speaking` messages;
 * whitespace is trimmed at piece boundaries and is not speech, so both sides
 * of the ledger count non-whitespace characters only.
 */
function spokenChars(text: string): number {
	let count = 0;
	for (const ch of text) {
		const code = ch.charCodeAt(0);
		if (code > 0x20 && !(code >= 0x7f && code <= 0x9f)) count++;
	}
	return count;
}

type PlaybackMode = "stream" | "after";

/**
 * Allow sessions to use after-playback when saving is off. Enable it for all
 * sessions with `--ephemeral-after-playback`, or set `ephemeralAfterPlayback`
 * for one session.
 */
let ephemeralAfterPlaybackAllowed = false;
export function setEphemeralAfterPlaybackAllowed(allowed: boolean): void {
	ephemeralAfterPlaybackAllowed = allowed;
}

function ephemeralRoot(): string {
	return path.join(os.tmpdir(), "breeze-tts-ephemeral");
}

function logEphemeralGeneration(sessionId: string, wavPath: string, bytes: number, outcome: string): void {
	console.error(
		`[breeze-tts] ephemeral after-playback generation: session ${sessionId}, ` +
		`${bytes} PCM bytes, temporary file ${wavPath} ${outcome}`,
	);
}
export type ManagedSessionState = "connecting" | "ready" | "generating" | "ending" | "done" | "cancelled" | "error";

interface ManagedSession {
	id: string;
	createdAt: number;
	updatedAt: number;
	state: ManagedSessionState;
	voiceId?: string;
	play: boolean;
	playbackMode: PlaybackMode;
	saveOutput: boolean;
	/** True when after-playback uses a temporary WAV instead of a saved file. */
	ephemeral: boolean;
	breeze: BreezeWebSocketSession;
	writer: SessionAudioWriter;
	sampleRate: number;
	format?: string;
	textChars: number;
	/** Non-whitespace characters of accepted text (incl. the final text). */
	acceptedSpeechChars: number;
	/** Non-whitespace characters echoed back by the engine's `speaking` events. */
	spokenSpeechChars: number;
	bytesReceived: number;
	speaking?: string;
	queued: boolean;
	playback?: StreamingPlaybackSink;
	audioListeners: Set<(pcm: Buffer) => Promise<void>>;
	playbackNote?: string;
	ioChain: Promise<void>;
	commandChain: Promise<void>;
	idleTimer?: NodeJS.Timeout;
	wavPath?: string;
	audioSeconds?: number;
	error?: string;
	finalizePromise?: Promise<SessionSnapshot>;
}

export interface SessionSnapshot {
	id: string;
	state: ManagedSessionState;
	createdAt: string;
	updatedAt: string;
	voiceId?: string;
	play: boolean;
	playbackMode: PlaybackMode;
	saveOutput: boolean;
	ephemeralAfterPlayback: boolean;
	sampleRate: number;
	format?: string;
	textChars: number;
	bytesReceived: number;
	audioSeconds?: number;
	speaking?: string;
	queued: boolean;
	wavPath?: string;
	playbackNote?: string;
	error?: string;
}

export interface StartSessionOptions extends BreezeSessionOptions {
	play?: boolean;
	playbackMode?: PlaybackMode;
	/**
	 * Save the session WAV. An explicit value overrides the default. If unset,
	 * streaming sessions save only when BREEZE_TTS_SAVE_OUTPUT has a recognized
	 * truthy value.
	 */
	saveOutput?: boolean;
	/**
	 * Allow `playbackMode: "after"` when `saveOutput` is false. With local
	 * playback enabled, the server writes a temporary WAV, logs its path, plays
	 * it, then deletes it. Without this option or the server's
	 * `--ephemeral-after-playback` flag, a session with saving disabled that
	 * uses `"after"` is rejected.
	 */
	ephemeralAfterPlayback?: boolean;
}

const sessions = new Map<string, ManagedSession>();
let pendingStarts = 0;

export async function startSpeechSession(options: StartSessionOptions = {}): Promise<SessionSnapshot> {
	pruneHistory();
	const active = [...sessions.values()].filter((session) => isActive(session.state)).length;
	if (active + pendingStarts >= MAX_ACTIVE) throw new Error(`At most ${MAX_ACTIVE} speech sessions may be active at once`);
	const saveOutput = resolveSaveOutput(options.saveOutput, "streaming");
	const playbackMode = options.playbackMode ?? "stream";
	const ephemeralBypass = options.ephemeralAfterPlayback === true || ephemeralAfterPlaybackAllowed;
	const ephemeral = !saveOutput && playbackMode === "after" && ephemeralBypass;
	if (!saveOutput && playbackMode === "after" && !ephemeral) {
		throw new Error(
			"playbackMode 'after' needs a saved WAV, but saving is off for this session. " +
			"Streaming sessions do not save by default. Set playbackMode to 'stream', set " +
			"saveOutput to true (or BREEZE_TTS_SAVE_OUTPUT=1), or enable ephemeralAfterPlayback. " +
			"Set ephemeralAfterPlayback: true for this session, or use --ephemeral-after-playback " +
			"with the streaming client or server command to allow temporary WAVs for all sessions. " +
			"When playback is enabled, the server deletes the temporary WAV after playback.",
		);
	}
	pendingStarts += 1;
	const id = randomUUID();
	let writer: SessionAudioWriter | undefined;
	let breeze: BreezeWebSocketSession | undefined;
	try {
		writer = saveOutput
			? await StreamingWavWriter.create({ id, maxBytes: MAX_AUDIO_BYTES })
			: ephemeral
				? await StreamingWavWriter.create({ workDir: ephemeralRoot(), id, maxBytes: MAX_AUDIO_BYTES })
				: new DiscardWavWriter(MAX_AUDIO_BYTES);
		breeze = await BreezeWebSocketSession.connect();
		const now = Date.now();
		const record: ManagedSession = {
			id, createdAt: now, updatedAt: now, state: "ready", voiceId: options.voiceId,
			play: options.play ?? true, playbackMode, saveOutput, ephemeral,
			breeze, writer, sampleRate: breeze.sampleRate ?? 24_000, format: breeze.format,
			textChars: 0, acceptedSpeechChars: 0, spokenSpeechChars: 0, bytesReceived: 0, queued: false, audioListeners: new Set(),
			ioChain: Promise.resolve(), commandChain: Promise.resolve(),
		};
		sessions.set(id, record);
		breeze.on("audio", (chunk: Buffer) => acceptAudio(record, chunk));
		breeze.on("speaking", (message: { text?: unknown }) => {
			record.speaking = typeof message.text === "string" ? message.text : undefined;
			if (typeof message.text === "string") record.spokenSpeechChars += spokenChars(message.text);
			record.queued = false;
			touch(record);
		});
		breeze.on("queued", () => { record.queued = true; touch(record); });
		breeze.on("sessionError", (error: Error) => { void failSession(record, error); });
		await breeze.start({
			voiceId: options.voiceId,
			instruction: options.instruction,
			refText: options.refText,
			cfgScale: options.cfgScale,
			seed: options.seed,
			temperature: options.temperature,
			topK: options.topK,
			splitChars: options.splitChars,
		});
		record.state = "generating";
		touch(record);
		return snapshot(record);
	} catch (error) {
		if (breeze) await breeze.close();
		if (writer) await writer.discard();
		sessions.delete(id);
		throw error;
	} finally {
		pendingStarts -= 1;
	}
}

export async function sendSpeechText(id: string, text: string, flush = false): Promise<SessionSnapshot> {
	const record = requireSession(id);
	if (record.state !== "generating") throw new Error(`Session ${id} is not accepting text (${record.state})`);
	if (text.length === 0) throw new Error("Text must not be empty");
	if (text.length > 50_000) throw new Error("A single text submission is limited to 50,000 characters");
	if (record.textChars + text.length > MAX_TEXT_CHARS) throw new Error(`Session text exceeds the ${MAX_TEXT_CHARS}-character limit`);
	record.textChars += text.length;
	record.acceptedSpeechChars += spokenChars(text);
	touch(record);
	// Speak submission-sized text as speak does: one Breeze pass per
	// sentence-boundary piece of at most MAX_PIECE_CHARS characters. Every
	// piece but the last is complete sentence text, so it goes as a `flush`
	// piece ("use flush when the client has already split the text itself");
	// the last piece keeps the caller's flush flag so a non-flushed fragment
	// still glues onto the next submission in the engine's buffer.
	const pieces = splitIntoChunks(text, MAX_PIECE_CHARS);
	await enqueueCommand(record, async () => {
		for (let index = 0; index < pieces.length; index++) {
			const last = index + 1 === pieces.length;
			await record.breeze.sendText(pieces[index], last ? flush : true);
		}
	});
	return snapshot(record);
}

export async function updateSpeechInstruction(id: string, instruction: string): Promise<SessionSnapshot> {
	const record = requireSession(id);
	if (record.state !== "generating") throw new Error(`Session ${id} cannot change instruction (${record.state})`);
	await enqueueCommand(record, () => record.breeze.updateInstruction(instruction));
	touch(record);
	return snapshot(record);
}

export async function endSpeechSession(id: string, finalText?: string): Promise<SessionSnapshot> {
	const record = requireSession(id);
	if (record.finalizePromise) return record.finalizePromise;
	if (record.state !== "generating") throw new Error(`Session ${id} cannot end (${record.state})`);
	if (finalText && record.textChars + finalText.length > MAX_TEXT_CHARS) throw new Error(`Session text exceeds the ${MAX_TEXT_CHARS}-character limit`);
	if (finalText) {
		record.textChars += finalText.length;
		record.acceptedSpeechChars += spokenChars(finalText);
	}
	record.state = "ending";
	touch(record);
	record.finalizePromise = (async () => {
		await enqueueCommand(record, async () => {
			await record.breeze.end(finalText);
		});
		await record.ioChain;
		// The engine's "done" only means its own queue ran empty. Trusting it
		// alone lets a lost or truncated piece end the session as success with
		// partial audio; the `speaking` echoes say what was actually spoken.
		const unsaidChars = record.acceptedSpeechChars - record.spokenSpeechChars;
		if (unsaidChars > 0) {
			throw new Error(
				`Breeze finished the session without speaking ${unsaidChars} of ${record.acceptedSpeechChars} ` +
				`accepted characters, so the audio would be incomplete; retry with speak instead of reusing this take`,
			);
		}
		if (record.acceptedSpeechChars > 0 && record.bytesReceived === 0) {
			throw new Error("Breeze finished the session without generating any audio for the accepted text");
		}
		const result = await record.writer.finalize(record.sampleRate);
		record.wavPath = result.wavPath;
		record.audioSeconds = result.audioSeconds;
		if (record.ephemeral && result.wavPath) {
			logEphemeralGeneration(
				record.id,
				result.wavPath,
				result.bytes,
				"(temporary file written only for after-playback; deleted when playback finishes)",
			);
		}
		if (record.play && record.playbackMode === "stream" && record.playback) {
			await record.playback.end();
			record.playbackNote = record.playback.available
				? `Streamed locally through ${record.playback.playerName}.`
				: `Live player unavailable${record.playback.playerName ? ` (${record.playback.playerName} does not accept raw PCM)` : ""}; ${result.wavPath ? "saved WAV is ready." : "the audio was not saved."}`;
		} else if (record.play && record.playbackMode === "after") {
			if (!result.wavPath) {
				// Keep this check in case the start-time validation is bypassed.
				record.playbackNote = "Playback skipped: no saved or ephemeral file is available.";
			} else if (record.ephemeral) {
				const ephemeralPath = result.wavPath;
				const queued = await queueWavFile(ephemeralPath);
				record.playbackNote = `${queued.message} (temporary WAV removed after playback)`;
				void queued.lifecycle
					.then(async () => {
						await fs.rm(path.dirname(ephemeralPath), { recursive: true, force: true });
						record.wavPath = undefined;
					})
					.catch((error) => console.error(`[breeze-tts] ephemeral cleanup failed for ${ephemeralPath}: ${error}`));
			} else {
				record.playbackNote = await playWavFile(result.wavPath);
			}
		} else {
			record.playbackNote = "Local playback disabled.";
		}
		record.state = "done";
		touch(record);
		return snapshot(record);
	})().catch(async (error: unknown) => {
		await failSession(record, error instanceof Error ? error : new Error(String(error)));
		throw error;
	});
	return record.finalizePromise;
}

export async function cancelSpeechSession(id: string): Promise<SessionSnapshot> {
	const record = requireSession(id);
	if (record.state === "done" || record.state === "cancelled" || record.state === "error") return snapshot(record);
	if (record.finalizePromise) throw new Error(`Session ${id} is currently ending`);
	record.state = "ending";
	clearTimeout(record.idleTimer);
	await record.breeze.cancel();
	await record.ioChain;
	if (record.writer.bytesWritten > 0) {
		const output = await record.writer.finalize(record.sampleRate);
		record.audioSeconds = output.audioSeconds;
		if (record.ephemeral && output.wavPath) {
			// Skip after-playback when cancelled; remove the temporary WAV now.
			logEphemeralGeneration(record.id, output.wavPath, output.bytes, "(session cancelled; temporary file deleted)");
			await fs.rm(path.dirname(output.wavPath), { recursive: true, force: true });
		} else {
			record.wavPath = output.wavPath;
		}
	} else {
		await record.writer.discard();
	}
	if (record.playback) await record.playback.end();
	record.state = "cancelled";
	record.playbackNote = record.saveOutput
		? "Session cancelled; already received audio was retained."
		: "Session cancelled; received audio was discarded (not saved).";
	touch(record);
	return snapshot(record);
}

export function subscribeSpeechAudio(id: string, listener: (pcm: Buffer) => Promise<void>): () => void {
	const record = requireSession(id);
	record.audioListeners.add(listener);
	return () => record.audioListeners.delete(listener);
}

export function getSpeechSession(id: string): SessionSnapshot {
	return snapshot(requireSession(id));
}

export function listSpeechSessions(): SessionSnapshot[] {
	return [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 12).map(snapshot);
}

export async function shutdownSpeechSessions(): Promise<void> {
	const active = [...sessions.values()].filter((record) => isActive(record.state));
	await Promise.all(active.map(async (record) => {
		clearTimeout(record.idleTimer);
		await record.breeze.cancel().catch(() => record.breeze.close());
		await record.ioChain.catch(() => {});
		await record.playback?.abort().catch(() => {});
		await record.writer.discard().catch(() => {});
		record.state = "cancelled";
		record.playbackNote = "MCP server shut down; incomplete audio discarded.";
	}));
}

function acceptAudio(record: ManagedSession, chunk: Buffer): void {
	if (record.state === "cancelled" || record.state === "error" || record.state === "done") return;
	record.bytesReceived += chunk.length;
	touch(record);
	record.breeze.pauseIncoming();
	record.ioChain = record.ioChain.then(async () => {
		await record.writer.append(chunk);
		// Isolate listeners: one slow/failing consumer (e.g. a browser socket)
		// is unsubscribed and logged, never allowed to fail the session or
		// starve the writer/other listeners.
		for (const listener of [...record.audioListeners]) {
			try {
				await listener(chunk);
			} catch (error) {
				record.audioListeners.delete(listener);
				console.error(`[breeze-tts] audio listener failed; unsubscribed (session ${record.id}): ${error}`);
			}
		}
		if (record.play && record.playbackMode === "stream") {
			record.playback ??= await openStreamingPlayback(record.sampleRate);
			if (record.playback.available) await record.playback.write(chunk);
		}
	}).then(() => {
		record.breeze.resumeIncoming();
	}).catch((error: unknown) => {
		void failSession(record, error instanceof Error ? error : new Error(String(error)));
	});
}

async function failSession(record: ManagedSession, error: Error): Promise<void> {
	if (record.state === "error" || record.state === "done" || record.state === "cancelled") return;
	record.state = "error";
	record.error = error.message.slice(0, 500);
	clearTimeout(record.idleTimer);
	record.breeze.resumeIncoming();
	await record.breeze.cancel().catch(() => record.breeze.close());
	await record.playback?.abort().catch(() => {});
	await record.writer.discard().catch(() => {});
	touch(record);
}

function enqueueCommand(record: ManagedSession, command: () => Promise<void>): Promise<void> {
	// Run on settle and keep the shared chain resolved: one failed command
	// surfaces to its own caller without bricking later commands.
	const result = record.commandChain.then(command, command);
	record.commandChain = result.catch(() => {});
	return result;
}

function requireSession(id: string): ManagedSession {
	const record = sessions.get(id);
	if (!record) throw new Error(`Unknown speech session ${id}`);
	return record;
}

function snapshot(record: ManagedSession): SessionSnapshot {
	return {
		id: record.id, state: record.state,
		createdAt: new Date(record.createdAt).toISOString(), updatedAt: new Date(record.updatedAt).toISOString(),
		...(record.voiceId ? { voiceId: record.voiceId } : {}),
		play: record.play, playbackMode: record.playbackMode,
		saveOutput: record.saveOutput, ephemeralAfterPlayback: record.ephemeral,
		sampleRate: record.sampleRate,
		...(record.format ? { format: record.format } : {}),
		textChars: record.textChars, bytesReceived: record.bytesReceived,
		...(record.audioSeconds !== undefined ? { audioSeconds: record.audioSeconds } : {}),
		...(record.speaking ? { speaking: record.speaking.slice(0, 300) } : {}),
		queued: record.queued,
		...(record.wavPath ? { wavPath: record.wavPath } : {}),
		...(record.playbackNote ? { playbackNote: record.playbackNote } : {}),
		...(record.error ? { error: record.error } : {}),
	};
}

function touch(record: ManagedSession): void {
	record.updatedAt = Date.now();
	if (!isActive(record.state)) {
		clearTimeout(record.idleTimer);
		pruneHistory();
		return;
	}
	clearTimeout(record.idleTimer);
	record.idleTimer = setTimeout(() => {
		void cancelSpeechSession(record.id).catch((error) => failSession(record, error instanceof Error ? error : new Error(String(error))));
	}, IDLE_MS);
	record.idleTimer.unref();
}

function pruneHistory(): void {
	const terminal = [...sessions.values()].filter((record) => !isActive(record.state)).sort((a, b) => a.updatedAt - b.updatedAt);
	while (sessions.size >= MAX_RETAINED && terminal.length) {
		const oldest = terminal.shift();
		if (oldest) sessions.delete(oldest.id);
	}
}

function isActive(state: SessionState | ManagedSessionState): boolean {
	return state === "connecting" || state === "ready" || state === "generating" || state === "ending";
}

function envInt(name: string, fallback: number, min: number, max: number): number {
	const parsed = Number(process.env[name]);
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

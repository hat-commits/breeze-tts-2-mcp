import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import path from "node:path";
import type http from "node:http";
import { BREEZE_TTS_VOICE } from "./breezeClient.ts";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
	cancelSpeechSession,
	endSpeechSession,
	sendSpeechText,
	startSpeechSession,
	subscribeSpeechAudio,
	updateSpeechInstruction,
} from "./speechSessions.ts";

const MAX_CONTROL_CHARS = 50_000;
const AUDIO_BACKLOG_LIMIT = 4 * 1024 * 1024;
const AUDIO_BACKLOG_TIMEOUT_MS = 10_000;
const AUTH_TIMEOUT_MS = 20_000;
const BROWSER_TOKEN = process.env.BREEZE_TTS_BROWSER_TOKEN;

export function assertBrowserBindIsSafe(host: string): void {
	if (BROWSER_TOKEN && Buffer.byteLength(BROWSER_TOKEN, "utf8") < 32) {
		throw new Error("BREEZE_TTS_BROWSER_TOKEN must be at least 32 bytes");
	}
	if (!isLoopback(host) && !BROWSER_TOKEN) {
		throw new Error("--browser on a non-loopback host requires BREEZE_TTS_BROWSER_TOKEN");
	}
}

export async function serveBrowserPage(pathname: string, response: http.ServerResponse): Promise<boolean> {
	if (pathname !== "/browser" && pathname !== "/browser/") return false;
	const candidates = [
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../web/streaming.html"),
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/streaming.html"),
	];
	for (const filename of candidates) {
		try {
			const html = await fs.readFile(filename);
			response.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'",
				"X-Content-Type-Options": "nosniff",
				"X-Frame-Options": "DENY",
			});
			response.end(html);
			return true;
		} catch {
			// Try the other source/distribution layout.
		}
	}
	response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
	response.end("Browser client file is not installed.");
	return true;
}

export function installBrowserBridge(server: http.Server): WebSocketServer {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
	server.on("upgrade", (request, socket, head) => {
		let pathname = "";
		try {
			pathname = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`).pathname;
		} catch {
			socket.destroy();
			return;
		}
		if (pathname !== "/browser-ws" || !isSameOriginBrowserRequest(request)) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
	});
	wss.on("connection", (ws) => manageBrowserConnection(ws));
	return wss;
}

function manageBrowserConnection(ws: WebSocket): void {
	let authorized = !BROWSER_TOKEN;
	let sessionId: string | undefined;
	let unsubscribeAudio: (() => void) | undefined;
	let terminal = false;
	let queuedCommands = 0;
	let commandChain: Promise<void> = Promise.resolve();
	const authTimer = BROWSER_TOKEN
		? setTimeout(() => ws.close(1008, "authentication timed out"), AUTH_TIMEOUT_MS)
		: undefined;
	const sendJson = (message: Record<string, unknown>) => {
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message), { compress: false });
	};
	let disconnected = false;
	const disconnect = () => {
		if (disconnected) return;
		disconnected = true;
		if (authTimer) clearTimeout(authTimer);
		unsubscribeAudio?.();
		if (sessionId && !terminal) void cancelSpeechSession(sessionId).catch(() => {});
	};

	ws.on("close", disconnect);
	ws.on("error", disconnect);
	sendJson({ type: "auth_required", required: Boolean(BROWSER_TOKEN) });
	if (authorized) sendJson({ type: "authorized" });

	ws.on("message", (raw: RawData, binary: boolean) => {
		if (binary) {
			sendJson({ type: "error", message: "Only JSON control frames may be sent by the browser." });
			return;
		}
		let message: Record<string, unknown>;
		try {
			const decoded: unknown = JSON.parse(raw.toString());
			if (!decoded || typeof decoded !== "object" || Array.isArray(decoded) || typeof (decoded as { type?: unknown }).type !== "string") {
				throw new Error("Expected a JSON object with a type field");
			}
			message = decoded as Record<string, unknown>;
		} catch (error) {
			sendJson({ type: "error", message: `Invalid control message: ${String(error)}` });
			return;
		}
		if (!authorized) {
			if (message.type !== "auth" || typeof message.token !== "string" || !safeEqual(message.token, BROWSER_TOKEN ?? "")) {
				ws.close(1008, "authentication failed");
				return;
			}
			authorized = true;
			if (authTimer) clearTimeout(authTimer);
			sendJson({ type: "authorized" });
			return;
		}
		if (queuedCommands >= 24) {
			ws.close(1013, "too many queued control messages");
			return;
		}
		queuedCommands += 1;
		const runControl = async () => {
			try {
				await handleControl(message, ws, () => sessionId, (value) => { sessionId = value; }, (unsub) => { unsubscribeAudio = unsub; });
				if (message.type === "end" || message.type === "cancel") terminal = true;
			} catch (error) {
				try {
					sendJson({ type: "error", message: String(error).slice(0, 500) });
				} catch {
					// socket already gone; nothing left to report to
				}
			} finally {
				queuedCommands -= 1;
			}
		};
		// Run on settle: one failed message (or a throw while reporting it)
		// must not silently drop every later control message.
		commandChain = commandChain.then(runControl, runControl);
	});

}

async function handleControl(
	message: Record<string, unknown>,
	ws: WebSocket,
	getSessionId: () => string | undefined,
	setSessionId: (id: string) => void,
	setUnsubscribe: (unsubscribe: () => void) => void,
): Promise<void> {
	const sendJson = (value: Record<string, unknown>) => {
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
	};
	if (message.type === "start") {
		if (getSessionId()) throw new Error("This browser socket already owns a speech session");
		const instruction = optionalString(message.instruction, 2000, "instruction");
		const voiceId = optionalString(message.voiceId, 64, "voiceId");
		const designVoice = message.designVoice === true;
		if (designVoice && !instruction) throw new Error("Voice design requires an instruction describing the voice");
		if (designVoice && voiceId) throw new Error("Omit voiceId when designing a voice");
		const playbackMode = optionalString(message.playbackMode, 16, "playbackMode");
		if (playbackMode !== undefined && playbackMode !== "stream" && playbackMode !== "after") {
			throw new Error("playbackMode must be 'stream' or 'after'");
		}
		const session = await startSpeechSession({
			voiceId: designVoice ? undefined : (voiceId ?? BREEZE_TTS_VOICE),
			instruction,
			refText: optionalString(message.refText, 10_000, "refText"),
			cfgScale: optionalNumber(message.cfgScale, 1, 5, "cfgScale"),
			seed: optionalInteger(message.seed, "seed"),
			temperature: optionalNumber(message.temperature, 0, 2, "temperature"),
			topK: optionalInteger(message.topK, "topK"),
			splitChars: optionalInteger(message.splitChars, "splitChars"),
			play: false,
			playbackMode: playbackMode ?? "stream",
			saveOutput: optionalBoolean(message.saveOutput, "saveOutput"),
			ephemeralAfterPlayback: optionalBoolean(message.ephemeralAfterPlayback, "ephemeralAfterPlayback"),
		});
		setSessionId(session.id);
		const unsubscribe = subscribeSpeechAudio(session.id, async (pcm) => {
			try {
				await sendBinaryWithBackpressure(ws, pcm);
			} catch (error) {
				sendJson({ type: "error", message: `Browser audio stream failed: ${String(error)}`.slice(0, 500) });
				throw error;
			}
		});
		setUnsubscribe(unsubscribe);
		sendJson({ type: "started", sessionId: session.id, sample_rate: session.sampleRate, format: session.format ?? "pcm_s16le", saveOutput: session.saveOutput, ephemeralAfterPlayback: session.ephemeralAfterPlayback });
		return;
	}

	const sessionId = getSessionId();
	if (!sessionId) throw new Error("Send a start message before session controls");
	if (message.type === "text") {
		const text = requiredString(message.text, MAX_CONTROL_CHARS, "text");
		const session = await sendSpeechText(sessionId, text, message.flush === true);
		sendJson({ type: "accepted", textChars: session.textChars, audioBytes: session.bytesReceived });
		return;
	}
	if (message.type === "instruction") {
		const instruction = requiredString(message.instruction, 2000, "instruction");
		await updateSpeechInstruction(sessionId, instruction);
		sendJson({ type: "instruction_set" });
		return;
	}
	if (message.type === "end") {
		const finalText = message.text === undefined ? undefined : requiredString(message.text, MAX_CONTROL_CHARS, "text");
		const result = await endSpeechSession(sessionId, finalText);
		sendJson({ type: "done", duration: result.audioSeconds ?? 0, receivedBytes: result.bytesReceived, fileAvailable: Boolean(result.wavPath) && result.saveOutput, saveOutput: result.saveOutput });
		return;
	}
	if (message.type === "cancel") {
		const result = await cancelSpeechSession(sessionId);
		sendJson({ type: "cancelled", duration: result.audioSeconds ?? 0, receivedBytes: result.bytesReceived, fileAvailable: Boolean(result.wavPath) && result.saveOutput, saveOutput: result.saveOutput });
		return;
	}
	throw new Error(`Unknown browser control message type '${String(message.type)}'`);
}

async function sendBinaryWithBackpressure(ws: WebSocket, pcm: Buffer): Promise<void> {
	if (ws.readyState !== WebSocket.OPEN) throw new Error("Browser connection closed during audio streaming");
	await new Promise<void>((resolve, reject) => {
		ws.send(pcm, { binary: true, compress: false }, (error) => error ? reject(error) : resolve());
	});
	if (ws.bufferedAmount <= AUDIO_BACKLOG_LIMIT) return;
	const deadline = Date.now() + AUDIO_BACKLOG_TIMEOUT_MS;
	while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > AUDIO_BACKLOG_LIMIT) {
		if (Date.now() >= deadline) throw new Error("Browser audio receiver is too slow; audio backpressure limit exceeded");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (ws.readyState !== WebSocket.OPEN) throw new Error("Browser connection closed during audio streaming");
}

function isSameOriginBrowserRequest(request: http.IncomingMessage): boolean {
	const host = request.headers.host;
	const origin = request.headers.origin;
	if (!host || !origin) return false;
	try {
		const parsed = new URL(origin);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.toLowerCase() === host.toLowerCase();
	} catch {
		return false;
	}
}

function isLoopback(host: string): boolean {
	const normalized = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	return normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1" ||
		(isIP(normalized) === 4 && normalized.startsWith("127."));
}

function safeEqual(received: string, configured: string): boolean {
	const a = createHash("sha256").update(received).digest();
	const b = createHash("sha256").update(configured).digest();
	return timingSafeEqual(a, b);
}

function requiredString(value: unknown, max: number, name: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Error(`${name} must be a string between 1 and ${max} characters`);
	return value;
}

function optionalString(value: unknown, max: number, name: string): string | undefined {
	if (value === undefined) return undefined;
	return requiredString(value, max, name);
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
	return value;
}

function optionalNumber(value: unknown, min: number, max: number, name: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}`);
	return value;
}

function optionalInteger(value: unknown, name: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
	return value;
}

import { EventEmitter } from "node:events";
import WebSocket, { type RawData } from "ws";
import { BREEZE_TTS_URL } from "./breezeClient.ts";

export const BREEZE_TTS_WS_URL = process.env.BREEZE_TTS_WS_URL;
const CONNECT_TIMEOUT_MS = 10_000;
// Idle limit for control acks (started / instruction_set / done / cancelled),
// in whole seconds. The wait fails only after this much engine SILENCE —
// audio frames, "speaking"/"queued" notices and other inbound messages re-arm
// it — so a slow engine that is still generating never trips it while a dead
// one still fails. Raise it for slow engines, shrink it in tests (read at
// module load).
const CONTROL_TIMEOUT_S = envInt("BREEZE_TTS_CONTROL_TIMEOUT_S", 30, 1, 600);

function envInt(name: string, fallback: number, min: number, max: number): number {
	const parsed = Number(process.env[name]);
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export type SessionState =
	| "connecting"
	| "ready"
	| "generating"
	| "ending"
	| "done"
	| "cancelled"
	| "error";

export interface BreezeSessionOptions {
	voiceId?: string;
	instruction?: string;
	refText?: string;
	cfgScale?: number;
	seed?: number;
	temperature?: number;
	topK?: number;
	splitChars?: number;
}

export interface BreezeControlMessage {
	type: string;
	[key: string]: unknown;
}

/** Low-level client for Breeze-TTS-2.cpp's one-session-per-WebSocket protocol. */
export class BreezeWebSocketSession extends EventEmitter {
	private socket?: WebSocket;
	private stateValue: SessionState = "connecting";
	private sampleRateValue?: number;
	private formatValue?: string;
	private sendChain: Promise<void> = Promise.resolve();
	private controlWaiters = new Map<string, Array<(message: BreezeControlMessage) => void>>();
	/** Re-arms every armed waiter timer; inbound activity proves the engine is alive. */
	private waiterArms = new Set<() => void>();
	private closed = false;

	private constructor(
		private readonly url: string,
		private readonly socketFactory: (url: string) => WebSocket,
	) {
		super();
	}

	static async connect(options: {
		url?: string;
		signal?: AbortSignal;
		socketFactory?: (url: string) => WebSocket;
	} = {}): Promise<BreezeWebSocketSession> {
		const url = options.url ?? (await discoverWebSocketUrl());
		const session = new BreezeWebSocketSession(
			url,
			options.socketFactory ?? ((target) => new WebSocket(target, { maxPayload: 16 * 1024 * 1024 })),
		);
		await session.open(options.signal);
		return session;
	}

	get state(): SessionState {
		return this.stateValue;
	}

	get sampleRate(): number | undefined {
		return this.sampleRateValue;
	}

	get format(): string | undefined {
		return this.formatValue;
	}

	private async open(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) throw signal.reason ?? new Error("Breeze WebSocket connection aborted");
		const socket = this.socketFactory(this.url);
		this.socket = socket;
		const ready = new Promise<void>((resolve, reject) => {
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.removeListener("ready", onReady);
			};
			const onReady = () => {
				cleanup();
				resolve();
			};
			const onAbort = () => {
				cleanup();
				socket.close();
				reject(signal?.reason ?? new Error("Breeze WebSocket connection aborted"));
			};
			const timer = setTimeout(() => {
				cleanup();
				socket.terminate();
				reject(new Error("Breeze WebSocket connection timed out"));
			}, CONNECT_TIMEOUT_MS);
			this.once("ready", onReady);
			signal?.addEventListener("abort", onAbort, { once: true });
			socket.once("error", (error) => {
				cleanup();
				reject(error);
			});
			socket.once("close", (code, reason) => {
				cleanup();
				reject(new Error(`Breeze WebSocket closed before ready (${code}: ${reason.toString()})`));
			});
		});
		socket.on("message", (data, isBinary) => this.handleMessage(data, isBinary));
		socket.on("error", (error) => this.fail(error));
		socket.on("close", (code, reason) => {
			if (!this.closed && this.stateValue !== "done" && this.stateValue !== "cancelled") {
				this.fail(new Error(`Breeze WebSocket closed (${code}: ${reason.toString()})`));
			}
		});
		await ready;
	}

	async start(options: BreezeSessionOptions = {}): Promise<BreezeControlMessage> {
		if (this.stateValue !== "ready") throw new Error(`Cannot start session in state ${this.stateValue}`);
		const started = this.waitForHandle("started");
		try {
			await this.sendControl({
				type: "start",
				...(options.voiceId ? { voice_id: options.voiceId } : {}),
				...(options.instruction ? { instruction: options.instruction } : {}),
				...(options.refText ? { ref_text: options.refText } : {}),
				...(options.cfgScale !== undefined ? { cfg_scale: options.cfgScale } : {}),
				...(options.seed !== undefined ? { seed: options.seed } : {}),
				...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
				...(options.topK !== undefined ? { top_k: options.topK } : {}),
				...(options.splitChars !== undefined ? { split_chars: options.splitChars } : {}),
			});
		} catch (error) {
			started.cancel(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
		const message = await started.promise;
		this.stateValue = "generating";
		return message;
	}

	async sendText(text: string, flush = false): Promise<void> {
		this.assertActive();
		if (!text) return;
		await this.sendControl({ type: flush ? "flush" : "text", text });
	}

	async updateInstruction(instruction: string): Promise<void> {
		this.assertActive();
		const set = this.waitForHandle("instruction_set");
		try {
			await this.sendControl({ type: "instruction", instruction });
		} catch (error) {
			set.cancel(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
		await set.promise;
	}

	async end(text?: string): Promise<void> {
		this.assertActive();
		this.stateValue = "ending";
		const done = this.waitForHandle("done");
		try {
			await this.sendControl({ type: "end", ...(text ? { text } : {}) });
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			done.cancel(failure);
			this.fail(failure);
			throw failure;
		}
		await done.promise;
		this.stateValue = "done";
		this.closeSocket();
	}

	async cancel(): Promise<void> {
		if (this.stateValue === "done" || this.stateValue === "cancelled") return;
		if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
			this.stateValue = "cancelled";
			this.closeSocket();
			return;
		}
		const cancelled = this.waitForHandle("cancelled");
		try {
			await this.sendControl({ type: "cancel" });
		} catch (error) {
			// Best-effort cancel: the socket is unusable, so local cleanup is
			// the achievable outcome (no orphaned waiter, no stuck state).
			cancelled.cancel(error instanceof Error ? error : new Error(String(error)));
			this.stateValue = "cancelled";
			this.closeSocket();
			return;
		}
		try {
			await cancelled.promise;
		} finally {
			this.stateValue = "cancelled";
			this.closeSocket();
		}
	}

	async close(): Promise<void> {
		this.closeSocket();
	}

	pauseIncoming(): void {
		this.socket?.pause();
	}

	resumeIncoming(): void {
		this.socket?.resume();
	}

	private assertActive(): void {
		if (this.stateValue !== "generating") {
			throw new Error(`Session is not accepting input in state ${this.stateValue}`);
		}
	}

	private async sendControl(message: Record<string, unknown>): Promise<void> {
		const socket = this.socket;
		if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error("Breeze WebSocket is not open");
		const send = async () => {
			await new Promise<void>((resolve, reject) => {
				socket.send(JSON.stringify(message), (error) => error ? reject(error) : resolve());
			});
		};
		// Run on settle and keep the shared chain itself resolved: a failed
		// send surfaces to its own caller without poisoning later sends.
		const result = this.sendChain.then(send, send);
		this.sendChain = result.catch(() => {});
		return result;
	}

	private waitForHandle(type: string): {
		promise: Promise<BreezeControlMessage>;
		cancel: (error: Error) => void;
	} {
		let resolveWaiter!: (message: BreezeControlMessage) => void;
		let rejectWaiter!: (error: Error) => void;
		const promise = new Promise<BreezeControlMessage>((resolve, reject) => {
			resolveWaiter = resolve;
			rejectWaiter = reject;
		});
		let timer: NodeJS.Timeout;
		const settle = () => {
			clearTimeout(timer);
			this.waiterArms.delete(arm);
		};
		// Idle deadline, not a wall clock: any inbound engine message re-arms
		// the timer, so a "done" that legitimately takes minutes while audio
		// is still flowing waits; only engine silence fails the call.
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				this.removeWaiter(type, waiter);
				settle();
				rejectWaiter(new Error(`Timed out waiting for Breeze '${type}' message after ${CONTROL_TIMEOUT_S}s without engine activity`));
			}, CONTROL_TIMEOUT_S * 1000);
		};
		const waiter = (message: BreezeControlMessage) => {
			settle();
			if (message.type === "error") rejectWaiter(new Error(String(message.message ?? "Breeze WebSocket error")));
			else resolveWaiter(message);
		};
		const existing = this.controlWaiters.get(type) ?? [];
		existing.push(waiter);
		this.controlWaiters.set(type, existing);
		this.waiterArms.add(arm);
		arm();
		// Cancellation/timeout rejects this promise, but the awaiter may have
		// already bailed (e.g. the paired send failed first). Pre-attach a
		// no-op handler so cancellation never surfaces as an unhandled
		// rejection; real awaits of `promise` still observe the rejection.
		promise.catch(() => {});
		return {
			promise,
			// Reject and deregister immediately — used when the paired send
			// fails so no waiter is left to reject unhandled at timeout.
			cancel: (error: Error) => {
				this.removeWaiter(type, waiter);
				settle();
				rejectWaiter(error);
			},
		};
	}

	private removeWaiter(type: string, waiter: (message: BreezeControlMessage) => void): void {
		const existing = this.controlWaiters.get(type)?.filter((item) => item !== waiter) ?? [];
		if (existing.length) this.controlWaiters.set(type, existing);
		else this.controlWaiters.delete(type);
	}

	private handleMessage(data: RawData, isBinary: boolean): void {
		// Every inbound frame is proof the engine is alive and working: re-arm
		// the idle deadline of any armed control wait (done/started/…).
		if (this.waiterArms.size > 0) {
			for (const arm of this.waiterArms) arm();
		}
		if (isBinary) {
			this.emit("audio", toBuffer(data));
			return;
		}
		let message: BreezeControlMessage;
		try {
			const parsed: unknown = JSON.parse(toBuffer(data).toString("utf8"));
			if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
				throw new Error("Control frame must be a JSON object with a string type");
			}
			message = parsed as BreezeControlMessage;
		} catch (error) {
			this.fail(new Error(`Invalid Breeze WebSocket control frame: ${String(error)}`));
			return;
		}
		if (message.type === "ready") {
			const sampleRate = message.sample_rate;
			const format = message.format;
			if (!Number.isInteger(sampleRate) || (sampleRate as number) < 8_000 || (sampleRate as number) > 192_000 || (format !== "pcm_s16le" && format !== "s16le")) {
				this.fail(new Error("Breeze WebSocket ready message has invalid sample_rate or format"));
				return;
			}
			this.sampleRateValue = sampleRate as number;
			// Breeze builds may label the same signed 16-bit little-endian PCM
			// stream as either `s16le` or `pcm_s16le`.
			this.formatValue = "pcm_s16le";
			this.stateValue = "ready";
			this.emit("ready", message);
		} else if (message.type === "error") {
			this.fail(new Error(typeof message.message === "string" ? message.message : "Breeze WebSocket error"));
		} else {
			const waiter = this.controlWaiters.get(message.type)?.shift();
			if (waiter) waiter(message);
			this.emit("control", message);
			this.emit(message.type, message);
		}
	}

	private fail(error: Error): void {
		if (this.stateValue === "error" || this.stateValue === "done" || this.stateValue === "cancelled") return;
		this.stateValue = "error";
		for (const waiters of this.controlWaiters.values()) {
			for (const waiter of waiters) waiter({ type: "error", message: error.message });
		}
		this.controlWaiters.clear();
		this.emit("sessionError", error);
		this.closeSocket();
	}

	private closeSocket(): void {
		if (this.closed) return;
		this.closed = true;
		const socket = this.socket;
		if (!socket || socket.readyState === WebSocket.CLOSED) return;
		socket.close();
		// A peer that never answers the close handshake must not linger.
		const killer = setTimeout(() => {
			try {
				socket.terminate();
			} catch {
				// already gone
			}
		}, 1_000);
		killer.unref?.();
		socket.once("close", () => clearTimeout(killer));
	}
}

function toBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (Array.isArray(data)) return Buffer.concat(data);
	if (data instanceof ArrayBuffer) return Buffer.from(data);
	return Buffer.from(data as Buffer);
}

export async function discoverWebSocketUrl(
	httpUrl = BREEZE_TTS_URL,
	fetcher: typeof fetch = fetch,
): Promise<string> {
	if (BREEZE_TTS_WS_URL) return BREEZE_TTS_WS_URL;
	const healthUrl = new URL("/health", httpUrl);
	const response = await fetcher(healthUrl, { signal: AbortSignal.timeout(3000) });
	if (!response.ok) throw new Error(`Breeze health endpoint returned HTTP ${response.status}`);
	const body: unknown = await response.json();
	if (!body || typeof body !== "object") throw new Error("Breeze health response was not a JSON object");
	const wsPort = (body as { ws_port?: unknown }).ws_port;
	if (!Number.isInteger(wsPort) || (wsPort as number) < 1 || (wsPort as number) > 65535) {
		throw new Error("Breeze health response does not contain a valid ws_port; set BREEZE_TTS_WS_URL explicitly");
	}
	const base = new URL(httpUrl);
	base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
	base.port = String(wsPort);
	base.pathname = "/";
	base.search = "";
	base.hash = "";
	return base.toString();
}

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { BreezeWebSocketSession, discoverWebSocketUrl } from "../src/breezeWebSocket.ts";

const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const address = wss.address();
if (!address || typeof address === "string") throw new Error("test WebSocket server did not bind TCP");
const url = `ws://127.0.0.1:${address.port}`;
const received: Array<Record<string, unknown>> = [];
wss.on("connection", (socket, request) => {
	socket.send(JSON.stringify({
		type: "ready",
		sample_rate: 24000,
		format: request.url === "/bad-format" ? "pcm_f32le" : request.url === "/short-format" ? "s16le" : "pcm_s16le",
	}));
	socket.on("message", (payload, isBinary) => {
		assert.equal(isBinary, false, "client control frames must be text");
		const message = JSON.parse(payload.toString()) as Record<string, unknown>;
		received.push(message);
		switch (message.type) {
			case "start":
				socket.send(JSON.stringify({ type: "started", voice_id: message.voice_id ?? "designed" }));
				break;
			case "text":
				socket.send(JSON.stringify({ type: "speaking", text: message.text }));
				socket.send(Buffer.from([1, 0, 2, 0]));
				break;
			case "instruction":
				socket.send(JSON.stringify({ type: "instruction_set" }));
				break;
			case "end":
				socket.send(JSON.stringify({ type: "done" }));
				break;
			case "cancel":
				socket.send(JSON.stringify({ type: "cancelled" }));
				break;
		}
	});
});

try {
	const session = await BreezeWebSocketSession.connect({ url });
	assert.equal(session.state, "ready");
	assert.equal(session.sampleRate, 24000);
	assert.equal(session.format, "pcm_s16le");

	const started = await session.start({ voiceId: "narrator", cfgScale: 2.5 });
	assert.equal(started.type, "started");
	assert.equal(session.state, "generating");

	const audioPromise = once(session, "audio");
	await session.sendText("Hello there.");
	const [audio] = await audioPromise as [Buffer];
	assert.deepEqual(audio, Buffer.from([1, 0, 2, 0]));

	await session.updateInstruction("Speak softly.");
	await session.end("Goodbye.");
	assert.equal(session.state, "done");
	assert.deepEqual(received.map((message) => message.type), ["start", "text", "instruction", "end"]);

	const aliasFormat = await BreezeWebSocketSession.connect({ url: `${url}/short-format` });
	assert.equal(aliasFormat.state, "ready");
	assert.equal(aliasFormat.format, "pcm_s16le", "s16le must normalize to the supported PCM format");
	await aliasFormat.close();

	const discovered = await discoverWebSocketUrl("http://localhost:1923", async () => new Response(
		JSON.stringify({ status: "ok", ws_port: 2999 }),
		{ status: 200, headers: { "content-type": "application/json" } },
	));
	assert.equal(discovered, "ws://localhost:2999/");

	const cancelled = await BreezeWebSocketSession.connect({ url });
	await cancelled.start({ voiceId: "narrator" });
	await cancelled.cancel();
	assert.equal(cancelled.state, "cancelled");
	assert.deepEqual(received.slice(-2).map((message) => message.type), ["start", "cancel"]);

	await assert.rejects(
		BreezeWebSocketSession.connect({ url: `${url}/bad-format` }),
		/closed before ready/,
	);

	// Send-failure recovery: a failed start rejects promptly (its waiter is
	// cancelled, not orphaned to reject unhandled at the control timeout),
	// and the send chain is not poisoned — a later start still goes through.
	const unhandled: unknown[] = [];
	const onUnhandled = (error: unknown) => { unhandled.push(error); };
	process.on("unhandledRejection", onUnhandled);
	try {
		class StubSocket extends EventEmitter {
			readyState = 1; // WebSocket.OPEN
			sent: string[] = [];
			failSends = false;
			send(data: unknown, cb?: (error?: Error) => void): void {
				this.sent.push(String(data));
				if (this.failSends) {
					queueMicrotask(() => cb?.(new Error("stub send failed")));
					return;
				}
				queueMicrotask(() => {
					cb?.();
					const parsed = JSON.parse(String(data)) as { type?: string };
					if (parsed.type === "start") {
						this.emit("message", Buffer.from(JSON.stringify({ type: "started", voice_id: "stub-voice" })), false);
					}
				});
			}
			close(): void {
				this.readyState = 3;
				this.emit("close", 1000, Buffer.alloc(0));
			}
			terminate(): void {
				this.readyState = 3;
				this.emit("close", 1006, Buffer.alloc(0));
			}
			pause(): void {}
			resume(): void {}
		}
		const stub = new StubSocket();
		const connecting = BreezeWebSocketSession.connect({
			url: "ws://stub",
			socketFactory: () => stub as unknown as WebSocket,
		});
		await new Promise((resolve) => setImmediate(resolve));
		stub.emit("message", Buffer.from(JSON.stringify({ type: "ready", sample_rate: 24000, format: "pcm_s16le" })), false);
		const stubSession = await connecting;
		stub.failSends = true;
		await assert.rejects(stubSession.start({ voiceId: "x" }), /stub send failed/);
		assert.equal(stub.sent.length, 1);
		stub.failSends = false;
		await stubSession.start({ voiceId: "x" });
		assert.equal(stubSession.state, "generating");
		assert.equal(stub.sent.length, 2, "second send must actually be attempted (chain not poisoned)");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(unhandled, [], "no orphaned waiter may reject unhandled");
		await stubSession.close();
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}

	console.log("BREEZE_WEBSOCKET_OK");
} finally {
	wss.close();
}

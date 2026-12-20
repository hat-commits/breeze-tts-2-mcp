import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";

// The control timeout is a module-load const: env must be set before importing
// breezeWebSocket (this file runs as its own process, like the other suites).
// Seconds granularity, so the floor of 1s is the fastest way to exercise it.
process.env.BREEZE_TTS_CONTROL_TIMEOUT_S = "1";

const { BreezeWebSocketSession } = await import("../src/breezeWebSocket.ts");

const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await once(wss, "listening");
const address = wss.address();
if (!address || typeof address === "string") throw new Error("fake Breeze socket failed to bind");
const url = `ws://127.0.0.1:${address.port}`;
wss.on("connection", (socket) => {
	socket.send(JSON.stringify({ type: "ready", sample_rate: 24000, format: "pcm_s16le" }));
	socket.on("message", (raw) => {
		const message = JSON.parse(raw.toString()) as { type: string };
		if (message.type === "start") socket.send(JSON.stringify({ type: "started", voice_id: "test-voice" }));
		// "end" is deliberately never answered so the control timeout fires.
	});
});

try {
	const session = await BreezeWebSocketSession.connect({ url });
	try {
		await session.start({ voiceId: "test-voice" });
		const began = Date.now();
		await assert.rejects(
			() => session.end(),
			/Timed out waiting for Breeze 'done' message after 1s/,
		);
		const elapsed = Date.now() - began;
		assert.ok(elapsed >= 950, `timeout fired too early (${elapsed}ms)`);
		// Well under the 30s default: proves BREEZE_TTS_CONTROL_TIMEOUT_S was honored.
		assert.ok(elapsed < 10_000, `timeout ignored the env override (${elapsed}ms)`);
	} finally {
		// end() timed out with the socket still open; close it so the process can exit.
		await session.close();
	}
} finally {
	wss.close();
}

console.log("control-timeout: ok");

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StreamingWavWriter } from "../src/streamingWav.ts";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "breeze-stream-wav-"));
const fixedNow = new Date(2026, 11, 18, 12, 0, 0);
try {
	const writer = await StreamingWavWriter.create({ workDir: root, id: "valid", maxBytes: 32, now: fixedNow });
	await writer.append(Buffer.from([1])); // Chunk boundaries need not align to sample boundaries.
	await writer.append(Buffer.from([0, 2, 0]));
	const result = await writer.finalize();
	assert.equal(result.bytes, 4);
	assert.equal(result.audioSeconds, 4 / 2 / 24_000);
	const wav = await fs.readFile(result.wavPath);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), wav.length - 8);
	assert.equal(wav.toString("ascii", 8, 12), "WAVE");
	assert.equal(wav.readUInt32LE(40), 4);
	assert.deepEqual(wav.subarray(44), Buffer.from([1, 0, 2, 0]));
	await assert.rejects(writer.append(Buffer.from([0, 0])), /already finalized/);

	const tooLarge = await StreamingWavWriter.create({ workDir: root, id: "limit", maxBytes: 2, now: fixedNow });
	await assert.rejects(tooLarge.append(Buffer.from([1, 0, 2, 0])), /session limit/);
	await tooLarge.discard();
	assert.equal(await fs.stat(path.join(root, "2026-12-18", "stream-limit", "audio.wav.part")).then(() => true, () => false), false);

	const odd = await StreamingWavWriter.create({ workDir: root, id: "odd", now: fixedNow });
	await odd.append(Buffer.from([7]));
	await assert.rejects(odd.finalize(), /incomplete 16-bit sample/);
	await odd.discard();
	console.log("STREAMING_WAV_OK");
} finally {
	await fs.rm(root, { recursive: true, force: true });
}

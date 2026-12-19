import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const WAV_HEADER_BYTES = 44;
const MAX_WAV_DATA_BYTES = 0xffff_ffff - 36;

export interface StreamingWavOptions {
	workDir?: string;
	maxBytes?: number;
	now?: Date;
	id?: string;
}

export interface FinalizedAudio {
	/** Absent when the writer intentionally retained nothing (saveOutput off). */
	wavPath?: string;
	bytes: number;
	audioSeconds: number;
}

/** The slice of writer behavior speech sessions rely on, file-backed or not. */
export interface SessionAudioWriter {
	readonly bytesWritten: number;
	append(chunk: Buffer): Promise<void>;
	finalize(sampleRate?: number, channels?: number): Promise<FinalizedAudio>;
	discard(): Promise<void>;
}

/**
 * Sink writer for sessions with saving disabled: enforces the same byte limit
 * and incomplete-sample rules as the file writer, but retains nothing — audio
 * still flows to live playback/browser listeners through the session manager.
 */
export class DiscardWavWriter implements SessionAudioWriter {
	private readonly limit: number;
	private byteLength = 0;
	private finalized = false;
	private failed?: Error;
	private trailingByte?: Buffer;

	constructor(maxBytes = 128 * 1024 * 1024) {
		this.limit = Math.min(maxBytes, MAX_WAV_DATA_BYTES);
	}

	get bytesWritten(): number {
		return this.byteLength;
	}

	append(chunk: Buffer): Promise<void> {
		if (this.finalized) return Promise.reject(new Error("WAV writer is already finalized"));
		if (this.failed) return Promise.reject(this.failed);
		let data = chunk;
		if (this.trailingByte) {
			data = Buffer.concat([this.trailingByte, chunk]);
			this.trailingByte = undefined;
		}
		if (data.length % 2) {
			this.trailingByte = data.subarray(data.length - 1);
			data = data.subarray(0, data.length - 1);
		}
		if (this.byteLength + data.length > this.limit) {
			const error = new Error(`Audio output exceeded the ${this.limit}-byte session limit`);
			this.failed = error;
			return Promise.reject(error);
		}
		this.byteLength += data.length;
		return Promise.resolve();
	}

	async finalize(sampleRate = 24_000, channels = 1): Promise<FinalizedAudio> {
		if (this.finalized) throw new Error("WAV writer is already finalized");
		if (this.failed) throw this.failed;
		if (this.trailingByte) throw new Error("PCM stream ended on an incomplete 16-bit sample");
		if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffff_ffff) throw new Error("Invalid WAV sample rate");
		if (channels !== 1) throw new Error("Only mono PCM is supported by this streaming writer");
		this.finalized = true;
		return { bytes: this.byteLength, audioSeconds: this.byteLength / 2 / sampleRate };
	}

	async discard(): Promise<void> {
		this.finalized = true;
	}
}

/** Incremental, bounded PCM writer that atomically finalizes a standard WAV file. */
export class StreamingWavWriter {
	readonly directory: string;
	readonly wavPath: string;
	private readonly temporaryPath: string;
	private readonly limit: number;
	private handle?: fs.FileHandle;
	private writeChain: Promise<void> = Promise.resolve();
	private byteLength = 0;
	private finalized = false;
	private failed?: Error;
	private trailingByte?: Buffer;

	private constructor(directory: string, wavPath: string, temporaryPath: string, maxBytes: number) {
		this.directory = directory;
		this.wavPath = wavPath;
		this.temporaryPath = temporaryPath;
		this.limit = Math.min(maxBytes, MAX_WAV_DATA_BYTES);
	}

	static async create(options: StreamingWavOptions = {}): Promise<StreamingWavWriter> {
		const now = options.now ?? new Date();
		const dateDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		const root = path.resolve(options.workDir ?? process.env.BREEZE_TTS_WORK_DIR ?? "./breeze-tts-work");
		const directory = path.join(root, dateDir, `stream-${options.id ?? randomUUID()}`);
		await fs.mkdir(directory, { recursive: true });
		const temporaryPath = path.join(directory, "audio.wav.part");
		const wavPath = path.join(directory, "audio.wav");
		const writer = new StreamingWavWriter(directory, wavPath, temporaryPath, options.maxBytes ?? 128 * 1024 * 1024);
		writer.handle = await fs.open(temporaryPath, "wx");
		await writer.handle.write(Buffer.alloc(WAV_HEADER_BYTES), 0, WAV_HEADER_BYTES, 0);
		return writer;
	}

	get bytesWritten(): number {
		return this.byteLength;
	}

	get audioSeconds(): number {
		return this.byteLength / 2 / 24_000;
	}

	/** Queue a chunk write; promises preserve write errors and provide backpressure to the caller. */
	append(chunk: Buffer): Promise<void> {
		if (this.finalized) return Promise.reject(new Error("WAV writer is already finalized"));
		if (this.failed) return Promise.reject(this.failed);
		let data = chunk;
		if (this.trailingByte) {
			data = Buffer.concat([this.trailingByte, chunk]);
			this.trailingByte = undefined;
		}
		if (data.length % 2) {
			this.trailingByte = data.subarray(data.length - 1);
			data = data.subarray(0, data.length - 1);
		}
		if (this.byteLength + data.length > this.limit) {
			const error = new Error(`Audio output exceeded the ${this.limit}-byte session limit`);
			this.failed = error;
			return Promise.reject(error);
		}
		if (data.length === 0) return Promise.resolve();
		const position = WAV_HEADER_BYTES + this.byteLength;
		this.byteLength += data.length;
		this.writeChain = this.writeChain.then(async () => {
			if (!this.handle) throw new Error("WAV output handle is closed");
			let offset = 0;
			while (offset < data.length) {
				const { bytesWritten } = await this.handle.write(data, offset, data.length - offset, position + offset);
				if (bytesWritten <= 0) throw new Error("Failed to write audio chunk");
				offset += bytesWritten;
			}
		});
		this.writeChain = this.writeChain.catch((error: unknown) => {
			this.failed = error instanceof Error ? error : new Error(String(error));
			throw this.failed;
		});
		return this.writeChain;
	}

	async finalize(sampleRate = 24_000, channels = 1): Promise<{ wavPath: string; bytes: number; audioSeconds: number }> {
		if (this.finalized) throw new Error("WAV writer is already finalized");
		if (this.failed) throw this.failed;
		await this.writeChain;
		if (this.trailingByte) throw new Error("PCM stream ended on an incomplete 16-bit sample");
		if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffff_ffff) throw new Error("Invalid WAV sample rate");
		if (channels !== 1) throw new Error("Only mono PCM is supported by this streaming writer");
		const header = makeWavHeader(this.byteLength, sampleRate, channels);
		if (!this.handle) throw new Error("WAV output handle is closed");
		await this.handle.write(header, 0, header.length, 0);
		await this.handle.sync();
		await this.handle.close();
		this.handle = undefined;
		await fs.rename(this.temporaryPath, this.wavPath);
		this.finalized = true;
		return { wavPath: this.wavPath, bytes: this.byteLength, audioSeconds: this.byteLength / 2 / sampleRate };
	}

	async discard(): Promise<void> {
		if (this.finalized) return;
		if (this.handle) {
			await this.handle.close().catch(() => {});
			this.handle = undefined;
		}
		await fs.rm(this.directory, { recursive: true, force: true });
		this.finalized = true;
	}
}

function makeWavHeader(dataBytes: number, sampleRate: number, channels: number): Buffer {
	if (dataBytes > MAX_WAV_DATA_BYTES) throw new Error("Audio output is too large for a RIFF WAV file");
	const header = Buffer.alloc(WAV_HEADER_BYTES);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * channels * 2, 28);
	header.writeUInt16LE(channels * 2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(dataBytes, 40);
	return header;
}

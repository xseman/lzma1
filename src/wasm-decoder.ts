/**
 * One-shot decompression with the WebAssembly decoder in `wasm/decoder.ts`,
 * a port of the TypeScript decoder that accepts the same streams.
 */

import {
	decodeHeader,
	HEADER_SIZE,
	type LzmaHeader,
	UNKNOWN_SIZE,
} from "./header.js";
import { probsSize } from "./lzma-coder.js";
import { WASM_DECODER } from "./wasm-decoder-binary.js";

interface DecoderExports {
	memory: WebAssembly.Memory;
	/** Address of the probabilities. The input and the output follow them. */
	PROBS: WebAssembly.Global;
	start(...args: number[]): number;
	/** Returns 0 at the end of the stream, 1 if the output is full, or -1 if it failed. */
	decode(outputEnd: number): number;
	getOutputSize(): number;
	/** Together, these move a stream to a copy of the memory in another instance. */
	save(): void;
	restore(): void;
}

const PAGE_SIZE = 1 << 16;
const DICT_SIZE_MIN = 1 << 12;
const OUTPUT_FULL = 1;

/** Unused space that `decode` needs after the output. */
const OUTPUT_MARGIN = 512;

/** Below this, a call costs more than it saves. */
const MIN_INPUT_SIZE = 1 << 10;

/** Larger data takes too much memory, because the output is copied at the end. */
const MAX_SIZE = 1 << 28;

/** Output that is allocated without having decoded anything yet. */
const MAX_FIRST_OUTPUT = 1 << 24;

/** A decoder with more memory is kept only until it is garbage collected. */
const KEEP_MAX_BYTES = 1 << 22;

let wasmModule: WebAssembly.Module | undefined;
let unavailable = false;
let reusable: DecoderExports | undefined;
// Without reuse, Node.js piles up dropped memories in a loop.
let reusableLarge: WeakRef<DecoderExports> | undefined;

/**
 * Decompresses `.lzma` data, or raw LZMA1 data when `header` is given.
 * Returns `undefined` if the TypeScript decoder has to do it: the data is
 * very small or large, WebAssembly is blocked or out of memory, or decoding
 * failed and that decoder has to throw the error. Only an invalid header throws
 * here, as it does there.
 */
export function decompressWithWasm(data: Uint8Array, tolerateEarlyEndMarker: boolean, header: LzmaHeader | undefined, maxOutputLength: number): Uint8Array | undefined {
	if (unavailable || data.length < MIN_INPUT_SIZE || data.length > MAX_SIZE) {
		return undefined;
	}

	const start = header === undefined ? HEADER_SIZE : 0;
	header ??= decodeHeader(data);
	if (header.uncompressedSize > Math.min(maxOutputLength, MAX_SIZE)) {
		return undefined;
	}

	try {
		wasmModule ??= new WebAssembly.Module(Uint8Array.from(atob(WASM_DECODER), (char) => char.charCodeAt(0)));
	} catch {
		// No WebAssembly, or a content security policy forbids it.
		unavailable = true;
		return undefined;
	}

	try {
		return decode(wasmModule, data.subarray(start), header, tolerateEarlyEndMarker, maxOutputLength);
	} catch {
		// Out of memory. The TypeScript decoder needs less, and the next call
		// may succeed.
		return undefined;
	}
}

function decode(module: WebAssembly.Module, data: Uint8Array, header: LzmaHeader, tolerateEarlyEndMarker: boolean, maxOutputLength: number): Uint8Array | undefined {
	const { lc, lp, pb, dictSize, uncompressedSize } = header;
	const isKnownSize = uncompressedSize !== UNKNOWN_SIZE;

	// Don't trust the declared size for the initial allocation.
	const guess = isKnownSize ? uncompressedSize : Math.min(data.length * 4, maxOutputLength);
	let capacity = Math.min(guess, MAX_FIRST_OUTPUT) + OUTPUT_MARGIN;
	const maxCapacity = Math.min(isKnownSize ? uncompressedSize : maxOutputLength, MAX_SIZE) + OUTPUT_MARGIN;

	// Small inputs don't use the large decoder: each use delays its collection.
	const tablesSize = 2 * probsSize(lc, lp) + PAGE_SIZE;
	let isLarge = tablesSize + data.length + capacity > KEEP_MAX_BYTES;
	let exports = take(module, isLarge);

	const input: number = exports.PROBS.value + 2 * probsSize(lc, lp);
	const output = input + data.length;
	reserve(exports, output + capacity);

	// Keep it even if decoding fails: `start` sets everything it uses.
	keep(exports, isLarge);

	new Uint8Array(exports.memory.buffer).set(data, input);
	let status = exports.start(input, output, output, isKnownSize ? uncompressedSize : 0, +isKnownSize, +tolerateEarlyEndMarker, Math.max(dictSize, DICT_SIZE_MIN), lc, lp, pb);
	if (status === 0) {
		status = exports.decode(output + capacity);
	}

	while (status === OUTPUT_FULL && capacity < maxCapacity) {
		capacity = Math.min(capacity * 2, maxCapacity);
		if (isLarge || output + capacity <= KEEP_MAX_BYTES) {
			reserve(exports, output + capacity);
		} else {
			// Too large for the decoder that is always kept
			const small = exports;
			isLarge = true;
			exports = take(module, isLarge);
			reserve(exports, output + capacity);
			keep(exports, isLarge);

			small.save();
			new Uint8Array(exports.memory.buffer).set(new Uint8Array(small.memory.buffer, 0, output + small.getOutputSize()));
			exports.restore();
		}

		status = exports.decode(output + capacity);
	}

	const size = exports.getOutputSize();
	if (status !== 0 || size > maxOutputLength) {
		return undefined;
	}

	return new Uint8Array(exports.memory.buffer, output, size).slice();
}

function take(module: WebAssembly.Module, isLarge: boolean): DecoderExports {
	return (isLarge ? reusableLarge?.deref() : reusable) ?? new WebAssembly.Instance(module).exports as unknown as DecoderExports;
}

function keep(exports: DecoderExports, isLarge: boolean): void {
	if (isLarge) {
		reusableLarge = new WeakRef(exports);
	} else {
		reusable = exports;
	}
}

function reserve({ memory }: DecoderExports, end: number): void {
	const missing = end - memory.buffer.byteLength;
	if (missing > 0) {
		memory.grow(Math.ceil(missing / PAGE_SIZE));
	}
}

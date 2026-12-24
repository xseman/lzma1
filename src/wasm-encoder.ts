/**
 * One-shot compression with the WebAssembly encoder in `wasm/encoder.ts`,
 * a port of the TypeScript encoder with the same output.
 */

import { getHash4Size } from "./hash234.js";
import {
	encodeHeader,
	HEADER_SIZE,
} from "./header.js";
import {
	fitDictSize,
	type ResolvedOptions,
} from "./options.js";
import { WASM_ENCODER } from "./wasm-encoder-binary.js";

interface EncoderExports {
	memory: WebAssembly.Memory;
	/** Address of the first byte after the fixed-size tables. */
	FIXED_END: WebAssembly.Global;
	encode(...args: number[]): number;
	getLzPos(): number;
}

interface Encoder {
	exports: EncoderExports;
	/** Identifies the memory layout. */
	key: string;
	hash2: number;
	hash3: number;
	hash4: number;
	/** The tree of BT4 or the chain of HC4. */
	tree: number;
	input: number;
	output: number;
}

const PAGE_SIZE = 1 << 16;
const MAX_POS = 0x7FFFFFFF;

/** Larger inputs would need more than wasm's 4 GiB of memory. */
const MAX_INPUT_SIZE = 1 << 28;

/** An encoder with more memory is kept only until it is garbage collected. */
const KEEP_MAX_BYTES = 1 << 24;

let wasmModule: WebAssembly.Module | undefined;
let unavailable = false;
let reusable: Encoder | undefined;
// Without reuse, Node.js piled up gigabytes of dropped memories in a loop.
let reusableLarge: WeakRef<Encoder> | undefined;

/**
 * Compresses `data`, or returns `undefined` if the options need the
 * TypeScript encoder, or WebAssembly is blocked or out of memory.
 */
export function compressWithWasm(data: Uint8Array, options: ResolvedOptions): Uint8Array | undefined {
	if (unavailable || options.endMarker || data.length > MAX_INPUT_SIZE) {
		return undefined;
	}

	try {
		wasmModule ??= new WebAssembly.Module(Uint8Array.from(atob(WASM_ENCODER), (char) => char.charCodeAt(0)));
	} catch {
		// No WebAssembly, or a content security policy forbids it.
		unavailable = true;
		return undefined;
	}

	try {
		return encode(wasmModule, data, options);
	} catch {
		// Out of memory, or the output didn't fit. The TypeScript encoder can
		// still compress the input, and the next call may succeed.
		return undefined;
	}
}

function encode(module: WebAssembly.Module, data: Uint8Array, options: ResolvedOptions): Uint8Array {
	const { lc, lp, pb, niceLen, depth } = options;
	const isHc4 = options.matchFinder === "hc4";
	const dictSize = fitDictSize(options.dictSize, data.length);
	const hash4Size = getHash4Size(dictSize);
	const sizeClass = 2 ** Math.ceil(Math.log2(Math.max(data.length, 64)));
	const key = `${options.matchFinder},${dictSize},${sizeClass}`;

	let encoder = reusable ?? reusableLarge?.deref();
	reusable = undefined;
	reusableLarge = undefined;
	const fresh = encoder?.key !== key || encoder.exports.getLzPos() > MAX_POS - 2 * (dictSize + 1) - data.length;
	if (encoder === undefined || fresh) {
		encoder = layOut(encoder?.exports ?? instantiate(module), key, hash4Size, (isHc4 ? 4 : 8) * (dictSize + 1), sizeClass);
	}

	const { exports, hash2, hash3, hash4, tree, input, output } = encoder;
	const { buffer } = exports.memory;
	new Uint8Array(buffer, input, data.length).set(data);

	const depthLimit = depth > 0 ? depth : isHc4 ? 4 + (niceLen >>> 2) : 16 + (niceLen >>> 1);
	const size = exports.encode(hash2, hash3, hash4, tree, input, output, data.length, dictSize, hash4Size - 1, niceLen, depthLimit, lc, lp, pb, options.mode === "fast" ? 1 : 0, isHc4 ? 1 : 0, fresh ? 1 : 0);

	const result = new Uint8Array(HEADER_SIZE + size);
	result.set(encodeHeader({ lc, lp, pb, dictSize, uncompressedSize: data.length }));
	result.set(new Uint8Array(buffer, output, size), HEADER_SIZE);

	if (buffer.byteLength <= KEEP_MAX_BYTES) {
		reusable = encoder;
	} else {
		reusableLarge = new WeakRef(encoder);
	}

	return result;
}

function instantiate(module: WebAssembly.Module): EncoderExports {
	return new WebAssembly.Instance(module).exports as unknown as EncoderExports;
}

/** Places the tables, the input and the output in memory, and clears the tables. */
function layOut(exports: EncoderExports, key: string, hash4Size: number, treeSize: number, sizeClass: number): Encoder {
	let end: number = exports.FIXED_END.value;
	const allocate = (size: number): number => {
		const start = end;
		end = Math.ceil((end + size) / 64) * 64;
		return start;
	};

	const hash2 = allocate(4 << 10);
	const hash3 = allocate(4 << 16);
	const hash4 = allocate(4 * hash4Size);
	const tree = allocate(treeSize);
	const input = allocate(sizeClass);
	const output = allocate(sizeClass * 1.25 + PAGE_SIZE);

	const { memory } = exports;
	const missing = end - memory.buffer.byteLength;
	if (missing > 0) {
		memory.grow(Math.ceil(missing / PAGE_SIZE));
	}

	new Uint8Array(memory.buffer, hash2, input - hash2).fill(0);

	return { exports, key, hash2, hash3, hash4, tree, input, output };
}

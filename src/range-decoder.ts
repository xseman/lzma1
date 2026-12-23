/**
 * Range decoder reading from an in-memory byte array.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/rangecoder/RangeDecoder.java`
 * and `RangeDecoderFromStream.java`, by Lasse Collin and Igor Pavlov.
 *
 * Integer adaptations: `range` and `code` are int32 values, as in the Java
 * code: `| 0` wraps a difference, and `Math.imul` a product.
 * `Integer.compareUnsigned` becomes `<` between two `>>> 0` values, which
 * engines compile to one unsigned comparison, and `(range & TOP_MASK) == 0`
 * becomes `range >>> 24 === 0`.
 *
 * `LzmaDecoder` decodes its bits in place, on local copies of the fields,
 * and uses only `normalize` here. The other methods are the Java code's
 * reference for it.
 *
 * Contract adaptations: instead of an input stream, the input arrives in
 * chunks (`setInput`) and running out of it throws, so a truncated stream
 * is detected like the Java code's read past the end of the stream. An
 * LZMA2 chunk is a buffer with spare bytes after its data, and a read into
 * them makes the chunk fail, at the latest at its end check in
 * `lzma2-decoder.ts`.
 */

import {
	BIT_MODEL_TOTAL,
	BIT_MODEL_TOTAL_BITS,
	MOVE_BITS,
	type Probs,
} from "./range-coder.js";

/** Number of bytes the range decoder reads on initialization. */
export const RANGE_DECODER_INIT_SIZE = 5;

/**
 * Upper bound of input bytes a single symbol can consume. The range decoder
 * reads at most one byte per bit, and the longest symbol (a match with the
 * largest distance) is 48 bits.
 *
 * XZ for Java has no such constant, because it reads from a stream. It lives
 * here rather than in `alone-decoder.ts`, so that a bundle that decodes only
 * LZMA2 doesn't pull in the `.lzma` decoder.
 */
export const INPUT_MARGIN = 64;

/**
 * The input before any has arrived. It is shared, because allocating empty
 * arrays is a measurable part of decompressing a small input.
 */
export const EMPTY_INPUT = new Uint8Array(0);

export class RangeDecoder {
	/** An unsigned 32-bit value held as int32, like `code`. */
	range = 0;
	code = 0;
	input: Uint8Array = EMPTY_INPUT;
	/** Position of the next unread input byte. */
	pos = 0;

	/** Reads the initial bytes from `input` starting at `pos`. */
	init(input: Uint8Array, pos: number): void {
		this.setInput(input, pos);

		if (this.readByte() !== 0x00) {
			throw new Error("Corrupted input: invalid range coder header");
		}

		this.range = 0xFFFFFFFF | 0;
		this.code = 0;
		for (let i = 1; i < RANGE_DECODER_INIT_SIZE; ++i) {
			this.code = (this.code << 8) | this.readByte();
		}

		if (this.code === this.range) {
			throw new Error("Corrupted input: invalid range coder header");
		}
	}

	/** Continues decoding from a different buffer (used when streaming). */
	setInput(input: Uint8Array, pos: number): void {
		this.input = input;
		this.pos = pos;
	}

	/** True when the encoder's flush bytes have been consumed exactly. */
	isFinished(): boolean {
		return this.code === 0;
	}

	private readByte(): number {
		if (this.pos >= this.input.length) {
			throw new Error("Truncated input");
		}
		return this.input[this.pos++];
	}

	normalize(): void {
		if (this.range >>> 24 === 0) {
			this.code = (this.code << 8) | this.readByte();
			this.range <<= 8;
		}
	}

	decodeBit(probs: Probs, index: number): number {
		this.normalize();

		const prob = probs[index];
		const bound = Math.imul(this.range >>> BIT_MODEL_TOTAL_BITS, prob);
		let bit: number;

		if (this.code >>> 0 < bound >>> 0) {
			this.range = bound;
			probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
			bit = 0;
		} else {
			this.range = (this.range - bound) | 0;
			this.code = (this.code - bound) | 0;
			probs[index] = prob - (prob >>> MOVE_BITS);
			bit = 1;
		}

		return bit;
	}

	decodeBitTree(probs: Probs, offset: number, bits: number): number {
		let symbol = 1;

		do {
			symbol = (symbol << 1) | this.decodeBit(probs, offset + symbol);
		} while (symbol < 1 << bits);

		return symbol - (1 << bits);
	}

	decodeReverseBitTree(probs: Probs, offset: number, bits: number): number {
		let symbol = 1;
		let i = 0;
		let result = 0;

		do {
			const bit = this.decodeBit(probs, offset + symbol);
			symbol = (symbol << 1) | bit;
			result |= bit << i++;
		} while (symbol < 1 << bits);

		return result;
	}

	decodeDirectBits(count: number): number {
		let result = 0;

		do {
			this.normalize();

			this.range >>>= 1;
			// 1 when code < range as 32-bit values (the subtraction wraps
			// to the same bit pattern as Java's int arithmetic).
			const t = (this.code - this.range) >>> 31;
			this.code = (this.code - (this.range & (t - 1))) | 0;
			result = (result << 1) | (1 - t);
		} while (--count !== 0);

		return result;
	}
}

/**
 * Range decoder reading from an in-memory byte array.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/rangecoder/RangeDecoder.java`
 * and `RangeDecoderFromStream.java`, by Lasse Collin and Igor Pavlov.
 *
 * Integer adaptations: `range` and `code` are int32 values, as in the Java
 * code, and `(range & TOP_MASK) == 0` becomes `range >>> 24 === 0`.
 *
 * `LzmaDecoder` decodes its bits in place, on local copies of the fields,
 * and uses only `normalize` here. The Java code's `decodeBit`,
 * `decodeBitTree`, `decodeReverseBitTree` and `decodeDirectBits` are in
 * `range-coder_test.ts`, which tests the encoder with them.
 *
 * Contract adaptations: instead of an input stream, the input arrives in
 * chunks (`setInput`) and running out of it throws, so a truncated stream
 * is detected like the Java code's read past the end of the stream. An
 * LZMA2 chunk is a buffer with spare bytes after its data, and a read into
 * them makes the chunk fail, at the latest at its end check in
 * `lzma2-decoder.ts`.
 */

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
}

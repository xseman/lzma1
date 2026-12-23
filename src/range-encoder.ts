/**
 * Range encoder writing to its own growable buffer.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/rangecoder/RangeEncoder.java`
 * and `RangeEncoderToBuffer.java`, by Lasse Collin and Igor Pavlov.
 *
 * Integer adaptations (see the hazard checklist in `docs/verification.md`):
 * - `low` and `range` are unsigned 32-bit values stored as int32, so that
 *   all arithmetic is int32: products use `Math.imul`, and comparisons
 *   apply `>>> 0` first.
 * - Java's `low` has a 33rd bit, the carry, which waits in `cache` and
 *   `cacheSize`. Here every byte is written at once, and an addition that
 *   overflows 32 bits adds its carry to the written bytes.
 *
 * The loops that code several bits select by a mask (-1 for a 1 bit) rather
 * than branch, because the bits are hard to predict.
 */

import {
	BIT_MODEL_TOTAL,
	BIT_MODEL_TOTAL_BITS,
	MOVE_BITS,
	type Probs,
	TOP_VALUE,
} from "./range-coder.js";

const MOVE_REDUCING_BITS = 4;
const BIT_PRICE_SHIFT_BITS = 4;

// Bit prices in 1/16 bits: the price of a 0 bit, then the same prices
// reversed, which are the prices of a 1 bit, at
// (bit << 7) | (prob >>> MOVE_REDUCING_BITS). One lookup without the Java
// code's bit flip was measured faster.
export const BIT_PRICES = createBitPriceTable();

function createBitPriceTable(): Uint32Array {
	const prices = createPriceTable();
	const half = prices.length;
	const table = new Uint32Array(2 * half);

	for (let i = 0; i < half; ++i) {
		table[i] = prices[i];
		table[half + i] = prices[half - 1 - i];
	}

	return table;
}

export function createPriceTable(): Uint32Array {
	const table = new Uint32Array(BIT_MODEL_TOTAL >>> MOVE_REDUCING_BITS);

	for (let i = (1 << MOVE_REDUCING_BITS) / 2; i < BIT_MODEL_TOTAL; i += 1 << MOVE_REDUCING_BITS) {
		let w = i;
		let bitCount = 0;

		for (let j = 0; j < BIT_PRICE_SHIFT_BITS; ++j) {
			w *= w;
			bitCount <<= 1;

			while ((w & 0xFFFF0000) !== 0) {
				w >>>= 1;
				++bitCount;
			}
		}

		table[i >> MOVE_REDUCING_BITS] = (BIT_MODEL_TOTAL_BITS << BIT_PRICE_SHIFT_BITS) - 15 - bitCount;
	}

	return table;
}

export function getBitPrice(prob: number, bit: number): number {
	// NOTE: Unlike in encodeBit(), here bit must be 0 or 1.
	return BIT_PRICES[(bit << 7) | (prob >>> MOVE_REDUCING_BITS)];
}

export function getBitTreePrice(probs: Probs, offset: number, bits: number, symbol: number): number {
	let price = 0;
	symbol |= 1 << bits;

	do {
		const bit = symbol & 1;
		symbol >>>= 1;
		price += getBitPrice(probs[offset + symbol], bit);
	} while (symbol !== 1);

	return price;
}

/** Prices of the nodes of the bit tree that `getBitTreePrices` works on. */
const nodePrices = new Int32Array(1 << 8);

/**
 * Stores `basePrice + getBitTreePrice(probs, offset, bits, symbol)` for the
 * symbols 0 to `count - 1` at `prices[start + symbol]`. The symbols share the
 * nodes near the root, so each node's price is computed once. `bits` is at
 * most 8.
 */
export function getBitTreePrices(probs: Probs, offset: number, bits: number, basePrice: number, prices: Int32Array, start: number, count: number): void {
	if (count <= 0) {
		return;
	}

	const lastLeaf = (1 << bits) + count - 1;
	nodePrices[1] = basePrice;

	for (let depth = 1; depth < bits; ++depth) {
		const last = lastLeaf >>> (bits - depth);

		for (let node = 1 << depth; node <= last; ++node) {
			const parent = node >>> 1;
			nodePrices[node] = nodePrices[parent] + BIT_PRICES[((node & 1) << 7) | (probs[offset + parent] >>> MOVE_REDUCING_BITS)];
		}
	}

	for (let symbol = 0; symbol < count; ++symbol) {
		const parent = ((1 << bits) + symbol) >>> 1;
		prices[start + symbol] = nodePrices[parent] + BIT_PRICES[((symbol & 1) << 7) | (probs[offset + parent] >>> MOVE_REDUCING_BITS)];
	}
}

export function getReverseBitTreePrice(probs: Probs, offset: number, bits: number, symbol: number): number {
	let price = 0;
	let index = 1;
	symbol |= 1 << bits;

	do {
		const bit = symbol & 1;
		symbol >>>= 1;
		price += getBitPrice(probs[offset + index], bit);
		index = (index << 1) | bit;
	} while (symbol !== 1);

	return price;
}

export function getDirectBitsPrice(count: number): number {
	return count << BIT_PRICE_SHIFT_BITS;
}

/** More bits than any method of `RangeEncoder` codes; each writes at most one byte. */
const BITS_MAX = 32;

/** Added to a probability before the shift that updates it for a 0 bit. */
const BIT_0_OFFSET = (1 << MOVE_BITS) - 1 - BIT_MODEL_TOTAL;

export class RangeEncoder {
	/** The low 32 bits of the interval's lower end, as an int32. */
	private low = 0;
	/** The interval's size, an unsigned 32-bit value stored as an int32. */
	private range = -1;

	// Instead of the fixed output array of RangeEncoderToBuffer, the
	// buffer grows on demand and the written bytes are handed out with
	// take()/finish(), because the compressed size isn't known in advance
	// here (contract adaptation).
	private buf: Uint8Array;
	/** Bytes in `buf`. The last `getPendingSize()` of them may still change. */
	private size = 1;
	/** `size` at the latest carry, and the index of the byte it ended in. */
	private carrySize = 0;
	private carryEnd = 0;

	constructor(initialCapacity: number) {
		this.buf = new Uint8Array(Math.max(64, initialCapacity));
	}

	reset(): void {
		this.size -= this.getPendingSize();
		this.ensureCapacity(1);
		this.buf[this.size++] = 0;
		this.low = 0;
		this.range = -1;
		this.carrySize = 0;
	}

	/** Appends bytes that are not range coded, e.g. a header. */
	writeBytes(bytes: Uint8Array): void {
		// They go before the pending bytes, which belong to the range coder.
		this.ensureCapacity(bytes.length);
		const start = this.size - this.getPendingSize();
		this.buf.copyWithin(start + bytes.length, start, this.size);
		this.buf.set(bytes, start);
		this.size += bytes.length;
		this.carrySize += bytes.length;
		this.carryEnd += bytes.length;
	}

	/** Returns a copy of the finished output bytes and removes them from the buffer. */
	take(): Uint8Array {
		const count = this.size - this.getPendingSize();
		const bytes = this.buf.slice(0, count);
		this.buf.copyWithin(0, count, this.size);
		this.size -= count;
		this.carrySize -= count;
		this.carryEnd -= count;
		return bytes;
	}

	/** Flushes all pending bytes and returns the rest of the output. */
	finish(): Uint8Array {
		this.ensureCapacity(4);

		for (let i = 0; i < 4; ++i) {
			this.buf[this.size++] = this.low >>> 24;
			this.low <<= 8;
		}

		return this.size === this.buf.length ? this.buf : this.buf.slice(0, this.size);
	}

	/**
	 * Number of bytes at the end of the buffer that a carry can still change:
	 * the Java code's `cacheSize`. They are a byte and the 0xFF bytes after it.
	 */
	private getPendingSize(): number {
		if (this.size === this.carrySize) {
			return this.size - this.carryEnd;
		}

		let start = this.size - 1;
		while (start > this.carrySize && this.buf[start] === 0xFF) {
			--start;
		}

		return this.size - start;
	}

	/** Adds the carry out of `low` to the `size` bytes already written. */
	private carry(size: number): void {
		const buf = this.buf;
		let i = size - 1;

		while (buf[i] === 0xFF) {
			buf[i--] = 0;
		}

		++buf[i];
		this.carrySize = size;
		this.carryEnd = i;
	}

	encodeBit(probs: Probs, index: number, bit: number): void {
		const prob = probs[index];
		let range = this.range;
		const bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);

		// NOTE: Any non-zero value for bit is taken as 1.
		if (bit === 0) {
			range = bound;
			probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
		} else {
			const low = (this.low + bound) | 0;
			this.low = low;
			if (low >>> 0 < bound >>> 0) this.carry(this.size);
			range = (range - bound) | 0;
			probs[index] = prob - (prob >>> MOVE_BITS);
		}

		if (range >>> 0 < TOP_VALUE) {
			if (this.size === this.buf.length) this.ensureCapacity(1);
			this.buf[this.size++] = this.low >>> 24;
			this.low <<= 8;
			range <<= 8;
		}

		this.range = range;
	}

	encodeBitTree(probs: Probs, offset: number, bits: number, symbol: number): void {
		if (this.size + BITS_MAX > this.buf.length) this.ensureCapacity(BITS_MAX);
		const buf = this.buf;
		let size = this.size;
		let range = this.range;
		let low = this.low;
		let index = 1;

		do {
			const mask = -((symbol >>> --bits) & 1);
			const probIndex = offset + index;
			index = (index << 1) - mask;
			const prob = probs[probIndex];
			const bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			const add = bound & mask;
			probs[probIndex] = prob - ((prob + (~mask & BIT_0_OFFSET)) >> MOVE_BITS);
			range = (bound + ((range - bound - bound) & mask)) | 0;
			low = (low + add) | 0;
			if (low >>> 0 < add >>> 0) this.carry(size);

			// 8 if range < TOP_VALUE, else 0: range never falls below 2^16.
			const shift = Math.clz32(range) & 8;
			buf[size] = low >>> 24;
			size += shift >>> 3;
			low <<= shift;
			range <<= shift;
		} while (bits !== 0);

		this.size = size;
		this.range = range;
		this.low = low;
	}

	encodeReverseBitTree(probs: Probs, offset: number, bits: number, symbol: number): void {
		if (this.size + BITS_MAX > this.buf.length) this.ensureCapacity(BITS_MAX);
		const buf = this.buf;
		let size = this.size;
		let range = this.range;
		let low = this.low;
		let index = 1;

		do {
			const mask = -(symbol & 1);
			symbol >>>= 1;
			const probIndex = offset + index;
			index = (index << 1) - mask;
			const prob = probs[probIndex];
			const bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			const add = bound & mask;
			probs[probIndex] = prob - ((prob + (~mask & BIT_0_OFFSET)) >> MOVE_BITS);
			range = (bound + ((range - bound - bound) & mask)) | 0;
			low = (low + add) | 0;
			if (low >>> 0 < add >>> 0) this.carry(size);

			const shift = Math.clz32(range) & 8;
			buf[size] = low >>> 24;
			size += shift >>> 3;
			low <<= shift;
			range <<= shift;
		} while (--bits !== 0);

		this.size = size;
		this.range = range;
		this.low = low;
	}

	encodeDirectBits(value: number, count: number): void {
		if (this.size + BITS_MAX > this.buf.length) this.ensureCapacity(BITS_MAX);
		const buf = this.buf;
		let size = this.size;
		let range = this.range;
		let low = this.low;

		do {
			range >>>= 1;
			const add = range & -((value >>> --count) & 1);
			low = (low + add) | 0;
			if (low >>> 0 < add >>> 0) this.carry(size);

			const shift = Math.clz32(range) & 8;
			buf[size] = low >>> 24;
			size += shift >>> 3;
			low <<= shift;
			range <<= shift;
		} while (count !== 0);

		this.size = size;
		this.range = range;
		this.low = low;
	}

	encodeLiteralNormal(probs: Probs, offset: number, curByte: number): void {
		if (this.size + BITS_MAX > this.buf.length) this.ensureCapacity(BITS_MAX);
		const buf = this.buf;
		let size = this.size;
		let range = this.range;
		let low = this.low;
		let symbol = curByte | 0x100;

		do {
			const mask = -((symbol >>> 7) & 1);
			const probIndex = offset + (symbol >>> 8);
			symbol <<= 1;
			const prob = probs[probIndex];
			const bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			const add = bound & mask;
			probs[probIndex] = prob - ((prob + (~mask & BIT_0_OFFSET)) >> MOVE_BITS);
			range = (bound + ((range - bound - bound) & mask)) | 0;
			low = (low + add) | 0;
			if (low >>> 0 < add >>> 0) this.carry(size);

			const shift = Math.clz32(range) & 8;
			buf[size] = low >>> 24;
			size += shift >>> 3;
			low <<= shift;
			range <<= shift;
		} while (symbol < 0x10000);

		this.size = size;
		this.range = range;
		this.low = low;
	}

	encodeLiteralMatched(probs: Probs, literalOffset: number, curByte: number, matchByte: number): void {
		if (this.size + BITS_MAX > this.buf.length) this.ensureCapacity(BITS_MAX);
		const buf = this.buf;
		let size = this.size;
		let range = this.range;
		let low = this.low;
		let symbol = curByte | 0x100;
		let offset = 0x100;

		do {
			matchByte <<= 1;
			const mask = -((symbol >>> 7) & 1);
			const probIndex = literalOffset + offset + (matchByte & offset) + (symbol >>> 8);
			symbol <<= 1;
			offset &= ~(matchByte ^ symbol);
			const prob = probs[probIndex];
			const bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			const add = bound & mask;
			probs[probIndex] = prob - ((prob + (~mask & BIT_0_OFFSET)) >> MOVE_BITS);
			range = (bound + ((range - bound - bound) & mask)) | 0;
			low = (low + add) | 0;
			if (low >>> 0 < add >>> 0) this.carry(size);

			const shift = Math.clz32(range) & 8;
			buf[size] = low >>> 24;
			size += shift >>> 3;
			low <<= shift;
			range <<= shift;
		} while (symbol < 0x10000);

		this.size = size;
		this.range = range;
		this.low = low;
	}

	private ensureCapacity(extra: number): void {
		if (this.size + extra > this.buf.length) {
			const grown = new Uint8Array(Math.max(this.size + extra, this.buf.length * 2));
			grown.set(this.buf.subarray(0, this.size));
			this.buf = grown;
		}
	}
}

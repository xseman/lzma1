import {
	describe,
	expect,
	test,
} from "bun:test";

import {
	BIT_MODEL_TOTAL,
	BIT_MODEL_TOTAL_BITS,
	initProbs,
	MOVE_BITS,
	PROB_INIT,
	type Probs,
} from "./range-coder.js";
import { RangeDecoder } from "./range-decoder.js";
import {
	createPriceTable,
	getBitPrice,
	getBitTreePrices,
	getDirectBitsPrice,
	getReverseBitTreePrice,
	RangeEncoder,
} from "./range-encoder.js";

function createRandom(seed: number): () => number {
	return () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
}

function probs(size: number): Uint16Array {
	const p = new Uint16Array(size);
	initProbs(p);
	return p;
}

function encode(fn: (rc: RangeEncoder) => void): Uint8Array {
	const rc = new RangeEncoder(16);
	fn(rc);
	return rc.finish();
}

/** The bit decoding of XZ for Java's `RangeDecoder`, which `LzmaDecoder` does in place. */
class BitDecoder extends RangeDecoder {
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

function decoder(bytes: Uint8Array): BitDecoder {
	const rc = new BitDecoder();
	rc.init(bytes, 0);
	return rc;
}

describe("range coder", () => {
	test("round-trips skewed and uniform bits", () => {
		const random = createRandom(42);
		const bits = Array.from({ length: 20_000 }, (_, i) => (random() < (i < 10_000 ? 0.05 : 0.5) ? 1 : 0));

		const bytes = encode((rc) => {
			const p = probs(2);
			for (const [i, bit] of bits.entries()) rc.encodeBit(p, i < 10_000 ? 0 : 1, bit);
		});

		const rc = decoder(bytes);
		const p = probs(2);
		expect(bits.map((_, i) => rc.decodeBit(p, i < 10_000 ? 0 : 1))).toEqual(bits);
		rc.normalize();
		expect(rc.pos).toBe(bytes.length);
		expect(rc.isFinished()).toBe(true);
	});

	test("skewed bits compress well", () => {
		const bytes = encode((rc) => {
			const p = probs(1);
			for (let i = 0; i < 80_000; i++) rc.encodeBit(p, 0, i % 100 === 0 ? 1 : 0);
		});

		// 80,000 bits = 10,000 bytes uncompressed.
		expect(bytes.length).toBeLessThan(1500);
	});

	test("round-trips bit trees, reverse bit trees and direct bits", () => {
		const random = createRandom(7);
		const symbols = Array.from({ length: 2000 }, () => Math.floor(random() * 256));
		const directs = Array.from({ length: 2000 }, () => Math.floor(random() * 2 ** 26));

		// Each bit tree is its own probability array, sized to its
		// leaf count.
		const bytes = encode((rc) => {
			const tree = probs(64);
			const reverse = probs(16);
			for (let i = 0; i < symbols.length; i++) {
				rc.encodeBitTree(tree, 0, 6, symbols[i] & 63);
				rc.encodeReverseBitTree(reverse, 0, 4, symbols[i] & 15);
				rc.encodeDirectBits(directs[i], 26);
			}
		});

		const rc = decoder(bytes);
		const tree = probs(64);
		const reverse = probs(16);
		for (let i = 0; i < symbols.length; i++) {
			expect(rc.decodeBitTree(tree, 0, 6)).toBe(symbols[i] & 63);
			expect(rc.decodeReverseBitTree(reverse, 0, 4)).toBe(symbols[i] & 15);
			expect(rc.decodeDirectBits(26)).toBe(directs[i]);
		}
		expect(rc.isFinished()).toBe(true);
	});

	test("bit trees throw when input runs out", () => {
		const rc = decoder(new Uint8Array([0, 0, 0, 0, 0]));
		const p = probs(0x100);

		expect(() => {
			for (let i = 0; i < 100; i++) rc.decodeBitTree(p, 0, 8);
		}).toThrow("Truncated input");
	});

	test("carry propagates through a run of 0xFF bytes", () => {
		// Direct bits of all ones push `low` towards the carry boundary.
		const bytes = encode((rc) => {
			for (let i = 0; i < 100; i++) rc.encodeDirectBits(0x3FFFFFF, 26);
			rc.encodeDirectBits(0, 26);
		});

		const rc = decoder(bytes);
		for (let i = 0; i < 100; i++) expect(rc.decodeDirectBits(26)).toBe(0x3FFFFFF);
		expect(rc.decodeDirectBits(26)).toBe(0);
	});

	test("decoder rejects a non-zero first byte", () => {
		expect(() => decoder(new Uint8Array([1, 0, 0, 0, 0]))).toThrow("Corrupted input");
	});

	test("decoder throws when input runs out", () => {
		const rc = decoder(new Uint8Array([0, 0, 0, 0, 0]));
		const p = probs(1);

		expect(() => {
			for (let i = 0; i < 100; i++) rc.decodeBit(p, 0);
		}).toThrow("Truncated input");
	});
});

describe("prices", () => {
	test("a bit at 50% probability costs about one bit (16 units)", () => {
		expect(getBitPrice(PROB_INIT, 0)).toBe(16);
		expect(getBitPrice(PROB_INIT, 1)).toBe(17);
		expect(getDirectBitsPrice(3)).toBe(48);
	});

	test("bit prices equal the Java code's table lookup for every probability", () => {
		const prices = createPriceTable();
		const inputs = Array.from({ length: 2 * BIT_MODEL_TOTAL }, (_, i) => ({ prob: i >>> 1, bit: i & 1 }));
		const expected = inputs.map(({ prob, bit }) => prices[(prob ^ (-bit & (BIT_MODEL_TOTAL - 1))) >>> 4]);

		const actual = inputs.map(({ prob, bit }) => getBitPrice(prob, bit));

		expect(actual).toEqual(expected);
	});

	test("likely bits are cheaper than unlikely bits", () => {
		const likelyZero = 2000;
		expect(getBitPrice(likelyZero, 0)).toBeLessThan(getBitPrice(likelyZero, 1));
		expect(getBitPrice(likelyZero, 0)).toBeLessThan(getBitPrice(1500, 0));
	});

	test.each([0, 1, 5, 8])("bit tree prices sum the prices of their bits: %i symbols", (count) => {
		// A 3-bit tree has 8 leaves.
		const p = Uint16Array.from([0, 100, 400, 700, 1000, 1300, 1600, 1900]);
		const prices = new Int32Array(10).fill(-1);
		const expected = prices.slice();

		for (let symbol = 0; symbol < count; ++symbol) {
			const [high, middle, low] = [symbol >>> 2, (symbol >>> 1) & 1, symbol & 1];
			expected[1 + symbol] = 50 + getBitPrice(p[1], high) + getBitPrice(p[2 | high], middle) + getBitPrice(p[4 | symbol >>> 1], low);
		}

		getBitTreePrices(p, 0, 3, 50, prices, 1, count);

		expect(prices).toEqual(expected);
	});

	test("reverse bit tree prices sum the prices of their bits", () => {
		const p = probs(8);
		const bitPrices = [1, 0, 1].map((bit) => getBitPrice(PROB_INIT, bit));
		const sum = bitPrices.reduce((a, b) => a + b);

		expect(getReverseBitTreePrice(p, 0, 3, 0b101)).toBe(sum);
	});
});

/** `RangeEncoder` for direct bits as in XZ for Java: carries wait in `cache` and `cacheSize`. */
class JavaRangeEncoder {
	private low = 0n;
	private range = 0xFFFFFFFFn;
	private cache = 0n;
	private cacheSize = 1;
	private out: number[] = [];

	encodeDirectBits(value: number, count: number): void {
		while (count > 0) {
			this.range >>= 1n;
			if (((value >>> --count) & 1) === 1) this.low += this.range;

			if (this.range < 1n << 24n) {
				this.range <<= 8n;
				this.shiftLow();
			}
		}
	}

	take(): number[] {
		return this.out.splice(0);
	}

	private shiftLow(): void {
		const carry = this.low >> 32n;

		if (carry !== 0n || this.low < 0xFF000000n) {
			this.out.push(Number((this.cache + carry) & 0xFFn));
			while (--this.cacheSize !== 0) this.out.push(Number((0xFFn + carry) & 0xFFn));
			this.cache = (this.low >> 24n) & 0xFFn;
		}

		++this.cacheSize;
		this.low = (this.low & 0xFFFFFFn) << 8n;
	}
}

describe("take()", () => {
	test("holds back the same bytes for a carry as XZ for Java", () => {
		const random = createRandom(7);

		for (let i = 0; i < 2_000; i++) {
			const rc = new RangeEncoder(16);
			const java = new JavaRangeEncoder();

			for (let j = 0; j < 30; j++) {
				const count = [1, 7, 8, 16][Math.floor(random() * 4)];
				const value = [0, 1, 2 ** count - 1, 2 ** count - 2][Math.floor(random() * 4)];
				rc.encodeDirectBits(value, count);
				java.encodeDirectBits(value, count);

				expect(Array.from(rc.take())).toEqual(java.take());
			}
		}
	});
});

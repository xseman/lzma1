/**
 * LZMA decoder: turns range-coded symbols back into literals and matches.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/lzma/LZMADecoder.java`,
 * by Lasse Collin and Igor Pavlov.
 *
 * Contract adaptations, pinned by the recorded malformed-stream
 * expectations in `fixtures/malformed.json` and
 * `fixtures/raw-malformed.json`:
 * - `decode(outLimit, inLimit)` drives the loop by the number of bytes
 *   produced (`outPos`) and the input position, instead of the Java code's
 *   `LZDecoder` window limit, because the input arrives in chunks and the
 *   output goes to a sink. `outPos` also provides the position bits
 *   (`posState` and the literal subcoder index). The Java code reads them
 *   from `LZDecoder.getPos()`, its position in a circular dictionary
 *   buffer that `LZMAInputStream.getDictSize` and
 *   `LZMA2InputStream.getDictSize` round up to a multiple of 16 for exactly
 *   this purpose, so that position equals `outPos` modulo 16. LZMA2 sets
 *   `outPos` to the bytes since the last dictionary reset, where
 *   `LZDecoder.reset` puts the Java position back to 0. The position masks
 *   keep at most the low 4 bits (`pb`, `lp` <= 4), so the two agree for
 *   every dictionary size.
 * - The end marker returns `true` instead of surfacing as the error the
 *   Java code's `lz.repeat` raises for it; a match that would cross the
 *   output limit, the declared size or the end of an LZMA2 chunk, is an
 *   error.
 * - `decode` can also stop at the first symbol boundary at or after
 *   `pauseAt`, so that the async functions can call back while decoding.
 *   The Java code stops exactly at its window limit, in the middle of a
 *   match if need be (`LZDecoder.pendingLen`); nothing here needs that.
 *
 * Performance adaptations, argued in `docs/verification.md`: a run of
 * literals and a whole match are one method each, which hold the range
 * decoder's fields in local variables and decode every bit in place, as
 * `RangeDecoder.decodeBit` does. Engines optimize two methods of this size
 * quickly; one loop over whole symbols ran up to 1.2 times faster once
 * optimized, but made the first call on Node slower than separate methods
 * had been.
 *
 * A bit is decoded with a branch where its value is often predictable, and
 * without one in the literal and distance trees, whose bits are close to
 * random, so that a branch on them is often mispredicted. `decodeLiterals`
 * selects with `mask`, which is -1 for a 1 bit and 0 for a 0 bit, and
 * `decodeMatch` with `zero`, which is -1 for a 0 bit and 0 for a 1 bit. Each
 * method was measured to be fastest with its own form.
 *
 * Both methods write out `isLiteralState` and the `stateAfter*` functions of
 * `lzma-coder.ts`: calling them made decoding up to 6% slower on Node, and
 * tables made from them did not recover all of it.
 */

import type { LzDecoder } from "./lz-decoder.js";
import {
	ALIGN_BITS,
	DIST_ALIGN,
	DIST_MODEL_END,
	DIST_MODEL_START,
	DIST_SLOT_BITS,
	DIST_SLOT_OFFSET,
	DIST_SLOTS,
	distSpecialOffset,
	getDistState,
	HIGH_SYMBOLS,
	IS_MATCH,
	IS_REP,
	IS_REP0_LONG,
	LEN_CHOICE,
	LEN_HIGH,
	LEN_LOW,
	LEN_MID,
	LIT_LONGREP,
	LIT_MATCH,
	LIT_SHORTREP,
	LIT_STATES,
	LITERAL,
	LOW_SYMBOLS,
	LzmaCoder,
	MATCH_LEN,
	MATCH_LEN_MIN,
	NONLIT_MATCH,
	NONLIT_REP,
	REP_LEN,
	REPS,
	SHORTREP_LIT_LIT,
	STATES,
} from "./lzma-coder.js";
import {
	BIT_MODEL_TOTAL,
	BIT_MODEL_TOTAL_BITS,
	MOVE_BITS,
} from "./range-coder.js";
import type { RangeDecoder } from "./range-decoder.js";

/*
 * The two updates of a probability as one expression, shifted right by
 * `MOVE_BITS`: `PROB_ONE_STEP - prob` gives the change for a 1 bit, and the
 * same plus `PROB_ZERO_STEP`, which is `BIT_MODEL_TOTAL - prob`, that for a
 * 0 bit.
 */
const PROB_ONE_STEP = (1 << MOVE_BITS) - 1;
const PROB_ZERO_STEP = BIT_MODEL_TOTAL - PROB_ONE_STEP;

/** Distance value that marks the end of the stream (0xFFFFFFFF as int32). */
const END_MARKER_DIST = -1;

export class LzmaDecoder extends LzmaCoder {
	private readonly lz: LzDecoder;
	private readonly rc: RangeDecoder;
	private readonly lc: number;
	private readonly literalPosMask: number;
	private state = 0;

	/** Bytes decoded so far; for LZMA2, since the last dictionary reset. */
	outPos = 0;

	/**
	 * @param probs Probability array of an earlier decoder to reuse, of
	 *        `probsSize(lc, lp)` entries; a new one is allocated without it.
	 */
	constructor(lz: LzDecoder, rc: RangeDecoder, lc: number, lp: number, pb: number, probs?: Uint16Array) {
		super(lc, lp, pb, probs);
		this.lz = lz;
		this.rc = rc;
		this.lc = lc;
		this.literalPosMask = (1 << lp) - 1;
		this.reset();
	}

	override reset(): void {
		this.state = 0;
		super.reset();
	}

	/**
	 * Returns true if LZMA end marker was detected. It is encoded as
	 * the maximum match distance which with int32 values becomes -1.
	 */
	private endMarkerDetected(): boolean {
		return this.reps[0] === END_MARKER_DIST;
	}

	/**
	 * Decodes symbols until `outPos` reaches `outLimit` or `pauseAt`, or the
	 * input position passes `inLimit`.
	 *
	 * @param pauseAt Output position at or after which to stop, at a symbol
	 *        boundary. Unlike `outLimit`, a match may cross it.
	 * @returns `true` if the end marker was decoded
	 */
	decode(outLimit: number, inLimit: number, pauseAt = outLimit): boolean {
		const rc = this.rc;
		const lz = this.lz;
		const stopAt = Math.min(pauseAt, outLimit);
		let endMarker = false;

		while (this.outPos < stopAt && rc.pos <= inLimit) {
			if (!this.decodeLiterals(stopAt, inLimit)) {
				continue;
			}

			const len = this.decodeMatch(this.outPos & this.posMask);

			if (this.endMarkerDetected()) {
				endMarker = true;
				break;
			}

			if (len > outLimit - this.outPos) {
				throw new Error("Corrupted input: data exceeds the declared size");
			}

			lz.repeat(this.reps[0], len);
			this.outPos += len;
		}

		rc.normalize();

		return endMarker;
	}

	/**
	 * Decodes literals up to the next match, and the bit that announces it.
	 * It returns early at the end of the dictionary buffer, whose positions
	 * then change.
	 *
	 * @returns `true` if a match follows
	 */
	private decodeLiterals(stopAt: number, inLimit: number): boolean {
		const { lz, rc, probs, posMask, lc, literalPosMask } = this;
		const rep0 = this.reps[0];
		let state = this.state;
		const input = rc.input;
		let range = rc.range;
		let code = rc.code;
		let pos = rc.pos;
		let index: number;
		let prob: number;
		let bound: number;
		let bit: number;
		let mask: number;

		const buf = lz.buf;
		let lzPos = lz.pos;
		let prevByte = lz.getByte(0);

		// `outPos` minus `lzPos`, which stays the same in one buffer; the
		// position masks need only its low 4 bits.
		const outBase = this.outPos - lzPos;
		const posOffset = outBase & 0xF;
		const stopPos = Math.min(buf.length, stopAt - outBase);
		let isMatch = false;

		while (lzPos < stopPos && pos <= inLimit) {
			const outPos = lzPos + posOffset;
			index = IS_MATCH + (state << 4) + (outPos & posMask);
			prob = probs[index];
			if (range >>> 24 === 0) {
				if (pos >= input.length) {
					throw new Error("Truncated input");
				}
				code = (code << 8) | input[pos++];
				range <<= 8;
			}

			bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			if (code >>> 0 >= bound >>> 0) {
				range = (range - bound) | 0;
				code = (code - bound) | 0;
				probs[index] = prob - (prob >>> MOVE_BITS);
				isMatch = true;
				break;
			}

			range = bound;
			probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);

			const literal = LITERAL + 0x300 * ((prevByte >> (8 - lc)) + ((outPos & literalPosMask) << lc));
			let symbol = 1;

			if (state >= LIT_STATES) {
				let matchByte = buf[lzPos - rep0 - 1 + (rep0 < lzPos ? 0 : buf.length)];
				let matchBit: number;

				do {
					matchByte <<= 1;
					matchBit = matchByte & 0x100;
					index = literal + 0x100 + matchBit + symbol;
					prob = probs[index];
					if (range >>> 24 === 0) {
						if (pos >= input.length) {
							throw new Error("Truncated input");
						}
						code = (code << 8) | input[pos++];
						range <<= 8;
					}

					bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
					if (code >>> 0 < bound >>> 0) {
						range = bound;
						probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
						symbol <<= 1;
						if (matchBit !== 0) break;
					} else {
						range = (range - bound) | 0;
						code = (code - bound) | 0;
						probs[index] = prob - (prob >>> MOVE_BITS);
						symbol = (symbol << 1) | 1;
						if (matchBit === 0) break;
					}
				} while (symbol < 0x100);
			}

			while (symbol < 0x100) {
				index = literal + symbol;
				prob = probs[index];
				if (range >>> 24 === 0) {
					if (pos >= input.length) {
						throw new Error("Truncated input");
					}
					code = (code << 8) | input[pos++];
					range <<= 8;
				}

				bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
				bit = +(code >>> 0 >= bound >>> 0);
				mask = -bit;
				range = (bound + (((range - (bound << 1)) | 0) & mask)) | 0;
				code = (code - (bound & mask)) | 0;
				probs[index] = prob + (((BIT_MODEL_TOTAL - prob) - (mask & PROB_ZERO_STEP)) >> MOVE_BITS);
				symbol = (symbol << 1) | bit;
			}

			prevByte = symbol & 0xFF;
			buf[lzPos++] = prevByte;
			if (state <= SHORTREP_LIT_LIT) {
				state = 0;
			} else if (state <= LIT_SHORTREP) {
				state -= 3;
			} else {
				state -= 6;
			}
		}

		this.state = state;
		rc.range = range;
		rc.code = code;
		rc.pos = pos;
		lz.pos = lzPos;
		this.outPos = outBase + lzPos;

		if (lzPos === buf.length) {
			lz.onBufferEnd();
		}

		return isMatch;
	}

	/**
	 * Decodes a match after the bit that announces it: the Java code's
	 * `decodeMatch`, `decodeRepMatch` and `LengthDecoder.decode`.
	 *
	 * @returns the match length; the distance is in `reps[0]`
	 */
	private decodeMatch(posState: number): number {
		const { rc, probs, reps } = this;
		const state = this.state;
		const input = rc.input;
		let range = rc.range;
		let code = rc.code;
		let pos = rc.pos;
		let index: number;
		let prob: number;
		let bound: number;
		let zero: number;

		// 0 for a match with a new distance, 1 to 4 for `reps[repCount - 1]`.
		// The bits that select it are in tables of `STATES` entries, one
		// after another: isRep, isRep0, isRep1 and isRep2.
		let repCount = 0;
		do {
			index = IS_REP + repCount * STATES + state;
			prob = probs[index];
			if (range >>> 24 === 0) {
				if (pos >= input.length) {
					throw new Error("Truncated input");
				}
				code = (code << 8) | input[pos++];
				range <<= 8;
			}

			bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			if (code >>> 0 < bound >>> 0) {
				range = bound;
				probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
				break;
			}

			range = (range - bound) | 0;
			code = (code - bound) | 0;
			probs[index] = prob - (prob >>> MOVE_BITS);
			++repCount;
		} while (repCount < REPS);

		let lenCoder = REP_LEN;
		if (repCount === 0) {
			lenCoder = MATCH_LEN;
			reps[3] = reps[2];
			reps[2] = reps[1];
			reps[1] = reps[0];
			this.state = state < LIT_STATES ? LIT_MATCH : NONLIT_MATCH;
		} else if (repCount === 1) {
			index = IS_REP0_LONG + (state << 4) + posState;
			prob = probs[index];
			if (range >>> 24 === 0) {
				if (pos >= input.length) {
					throw new Error("Truncated input");
				}
				code = (code << 8) | input[pos++];
				range <<= 8;
			}

			bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			if (code >>> 0 < bound >>> 0) {
				range = bound;
				probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);

				rc.range = range;
				rc.code = code;
				rc.pos = pos;
				this.state = state < LIT_STATES ? LIT_SHORTREP : NONLIT_REP;

				return 1;
			}

			range = (range - bound) | 0;
			code = (code - bound) | 0;
			probs[index] = prob - (prob >>> MOVE_BITS);
			this.state = state < LIT_STATES ? LIT_LONGREP : NONLIT_REP;
		} else {
			const rep = reps[repCount - 1];
			for (let i = repCount - 1; i > 0; --i) {
				reps[i] = reps[i - 1];
			}
			reps[0] = rep;
			this.state = state < LIT_STATES ? LIT_LONGREP : NONLIT_REP;
		}

		// The tree of the length: 0 for low, 1 for mid, 2 for high
		let lenTree = 0;
		do {
			index = lenCoder + LEN_CHOICE + lenTree;
			prob = probs[index];
			if (range >>> 24 === 0) {
				if (pos >= input.length) {
					throw new Error("Truncated input");
				}
				code = (code << 8) | input[pos++];
				range <<= 8;
			}

			bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			if (code >>> 0 < bound >>> 0) {
				range = bound;
				probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
				break;
			}

			range = (range - bound) | 0;
			code = (code - bound) | 0;
			probs[index] = prob - (prob >>> MOVE_BITS);
			++lenTree;
		} while (lenTree < 2);

		let tree = lenCoder + LEN_HIGH;
		let treeSize = HIGH_SYMBOLS;
		if (lenTree < 2) {
			tree = lenCoder + (lenTree === 0 ? LEN_LOW : LEN_MID) + posState * LOW_SYMBOLS;
			treeSize = LOW_SYMBOLS;
		}

		let symbol = 1;
		do {
			index = tree + symbol;
			prob = probs[index];
			if (range >>> 24 === 0) {
				if (pos >= input.length) {
					throw new Error("Truncated input");
				}
				code = (code << 8) | input[pos++];
				range <<= 8;
			}

			bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
			if (code >>> 0 < bound >>> 0) {
				range = bound;
				probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS);
				symbol <<= 1;
			} else {
				range = (range - bound) | 0;
				code = (code - bound) | 0;
				probs[index] = prob - (prob >>> MOVE_BITS);
				symbol = (symbol << 1) | 1;
			}
		} while (symbol < treeSize);

		const len = MATCH_LEN_MIN + lenTree * LOW_SYMBOLS + symbol - treeSize;

		if (repCount === 0) {
			tree = DIST_SLOT_OFFSET + (getDistState(len) << DIST_SLOT_BITS);
			symbol = 1;
			do {
				index = tree + symbol;
				prob = probs[index];
				if (range >>> 24 === 0) {
					if (pos >= input.length) {
						throw new Error("Truncated input");
					}
					code = (code << 8) | input[pos++];
					range <<= 8;
				}

				bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
				zero = +(code >>> 0 >= bound >>> 0) - 1;
				range = (range - bound) | 0;
				range = (range + ((bound - range) & zero)) | 0;
				code = (code - (bound & ~zero)) | 0;
				probs[index] = prob + (((zero & PROB_ZERO_STEP) + PROB_ONE_STEP - prob) >> MOVE_BITS);
				symbol = (symbol << 1) + 1 + zero;
			} while (symbol < DIST_SLOTS);

			const distSlot = symbol - DIST_SLOTS;
			let dist = distSlot;

			if (distSlot >= DIST_MODEL_START) {
				let limit = (distSlot >> 1) - 1;
				dist = (2 | (distSlot & 1)) << limit;

				if (distSlot < DIST_MODEL_END) {
					tree = distSpecialOffset(distSlot, dist);
				} else {
					let direct = 0;
					limit -= ALIGN_BITS;
					do {
						if (range >>> 24 === 0) {
							if (pos >= input.length) {
								throw new Error("Truncated input");
							}
							code = (code << 8) | input[pos++];
							range <<= 8;
						}

						range >>>= 1;
						const t = (code - range) >>> 31;
						code = (code - (range & (t - 1))) | 0;
						direct = (direct << 1) | (1 - t);
					} while (--limit !== 0);

					dist |= direct << ALIGN_BITS;
					tree = DIST_ALIGN;
					limit = ALIGN_BITS;
				}

				symbol = 1;
				let i = 0;
				do {
					index = tree + symbol;
					prob = probs[index];
					if (range >>> 24 === 0) {
						if (pos >= input.length) {
							throw new Error("Truncated input");
						}
						code = (code << 8) | input[pos++];
						range <<= 8;
					}

					bound = Math.imul(range >>> BIT_MODEL_TOTAL_BITS, prob);
					zero = +(code >>> 0 >= bound >>> 0) - 1;
					range = (range - bound) | 0;
					range = (range + ((bound - range) & zero)) | 0;
					code = (code - (bound & ~zero)) | 0;
					probs[index] = prob + (((zero & PROB_ZERO_STEP) + PROB_ONE_STEP - prob) >> MOVE_BITS);
					symbol = (symbol << 1) + 1 + zero;
					dist |= (1 + zero) << i;
				} while (++i < limit);
			}

			reps[0] = dist;
		}

		rc.range = range;
		rc.code = code;
		rc.pos = pos;

		return len;
	}
}

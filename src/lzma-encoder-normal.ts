/**
 * Normal LZMA encoder: "optimal parsing".
 *
 * Instead of deciding one symbol at a time, it looks ahead up to `OPTS`
 * bytes and computes the cheapest way to reach every position (like a
 * shortest-path search where the edge weights are symbol prices). The
 * cheapest path is then walked backwards and returned symbol by symbol.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/lzma/LZMAEncoderNormal.java`
 * and `Optimum.java`, by Lasse Collin and Igor Pavlov.
 */

import {
	getLongMatchLen,
	getMatchLen,
	type LzEncoder,
	type Matches,
} from "./lz-encoder.js";
import {
	ALIGN_MASK,
	DIST_SLOTS,
	FULL_DISTANCES,
	MATCH_LEN_MAX,
	MATCH_LEN_MIN,
	REPS,
	stateAfterLiteral,
	stateAfterLongRep,
	stateAfterMatch,
	stateAfterShortRep,
} from "./lzma-coder.js";
import {
	LzmaEncoder,
	type LzmaEncoderConfig,
} from "./lzma-encoder.js";
import type { RangeEncoder } from "./range-encoder.js";

/** Maximum number of positions optimized at once. */
export const OPTS = 4096;
export const NORMAL_EXTRA_SIZE_BEFORE = OPTS;
export const NORMAL_EXTRA_SIZE_AFTER = OPTS;

const INFINITY_PRICE = 1 << 30;

const PREV1_IS_LITERAL = 1 << 16;
const HAS_PREV2 = 1 << 17;
const OPT_PREV_MASK = 0xFFFF;

/**
 * The cheapest known way to arrive at each position. The fields of the
 * Java code's `Optimum` are stored as one typed array each, indexed by
 * position, instead of one object per position; position `i`'s reps are
 * at `reps[i * REPS]`. The arrays start at 0, the initial value of every
 * field (0 is also the value of a new `State`).
 */
class Optimums {
	/** The state after arriving here. */
	readonly state: Uint8Array;
	readonly reps: Int32Array;

	/** Cumulative price of arriving to this byte. */
	readonly price: Int32Array;

	/**
	 * The Java code's `optPrev` in the low 16 bits, and its booleans
	 * `prev1IsLiteral` and `hasPrev2` as the flags above.
	 */
	readonly optPrev: Int32Array;
	readonly backPrev: Int32Array;

	readonly optPrev2: Int32Array;
	readonly backPrev2: Int32Array;

	constructor(size: number) {
		this.state = new Uint8Array(size);
		this.reps = new Int32Array(size * REPS);
		this.price = new Int32Array(size);
		this.optPrev = new Int32Array(size);
		this.backPrev = new Int32Array(size);
		this.optPrev2 = new Int32Array(size);
		this.backPrev2 = new Int32Array(size);
	}

	/** Resets the price. */
	reset(i: number): void {
		this.price[i] = INFINITY_PRICE;
	}

	/** Sets to indicate one LZMA symbol (literal, rep, or match). */
	set1(i: number, newPrice: number, optCur: number, back: number): void {
		this.price[i] = newPrice;
		this.optPrev[i] = optCur;
		this.backPrev[i] = back;
	}

	/** Sets to indicate two LZMA symbols of which the first one is a literal. */
	set2(i: number, newPrice: number, optCur: number, back: number): void {
		this.price[i] = newPrice;
		this.optPrev[i] = (optCur + 1) | PREV1_IS_LITERAL;
		this.backPrev[i] = back;
	}

	/**
	 * Sets to indicate three LZMA symbols of which the second one
	 * is a literal.
	 */
	set3(i: number, newPrice: number, optCur: number, back2: number, len2: number, back: number): void {
		this.price[i] = newPrice;
		this.optPrev[i] = (optCur + len2 + 1) | PREV1_IS_LITERAL | HAS_PREV2;
		this.backPrev[i] = back;
		this.optPrev2[i] = optCur;
		this.backPrev2[i] = back2;
	}
}

export interface LzmaEncoderNormalConfig extends LzmaEncoderConfig {
	/**
	 * Number of positions to allocate, at most `OPTS`. When the input size
	 * is known, `inputSize + 2` is enough (contract adaptation; the
	 * Java code always allocates `OPTS`).
	 */
	optsSize: number;
}

export class LzmaEncoderNormal extends LzmaEncoder {
	private readonly opts: Optimums;
	private optCur = 0;
	private optEnd = 0;

	private matches!: Matches;

	// These are fields solely to avoid allocating the objects again and
	// again on each function call.
	private readonly repLens = new Int32Array(REPS);

	constructor(rc: RangeEncoder, lz: LzEncoder, config: LzmaEncoderNormalConfig) {
		super(rc, lz, config);

		const optsSize = Math.min(config.optsSize, OPTS);
		this.opts = new Optimums(optsSize);
	}

	override reset(): void {
		this.optCur = 0;
		this.optEnd = 0;
		super.reset();
	}

	/**
	 * Converts the opts array from backward indexes to forward indexes.
	 * Then it will be simple to get the next symbol from the array
	 * in later calls to `getNextSymbol()`.
	 */
	private convertOpts(): number {
		const opts = this.opts;
		const optPrevs = opts.optPrev;
		const backPrevs = opts.backPrev;
		const optPrev2 = opts.optPrev2;
		const backPrev2 = opts.backPrev2;

		let optCur = this.optCur;
		this.optEnd = optCur;

		let link = optPrevs[optCur];

		do {
			const cur = optCur;
			let optPrev = link & OPT_PREV_MASK;

			if ((link & PREV1_IS_LITERAL) !== 0) {
				optPrevs[optPrev] = optCur;
				backPrevs[optPrev] = -1;
				optCur = optPrev--;

				if ((link & HAS_PREV2) !== 0) {
					optPrevs[optPrev] = optPrev + 1;
					backPrevs[optPrev] = backPrev2[cur];
					optCur = optPrev;
					optPrev = optPrev2[cur];
				}
			}

			link = optPrevs[optPrev];
			optPrevs[optPrev] = optCur;
			optCur = optPrev;
		} while (optCur > 0);

		optCur = optPrevs[0];
		this.optCur = optCur;
		this.back = backPrevs[optCur];
		return optCur;
	}

	protected getNextSymbol(): number {
		const opts = this.opts;

		// If there are pending symbols from an earlier call to this
		// function, return those symbols first.
		if (this.optCur < this.optEnd) {
			const nextCur = opts.optPrev[this.optCur];
			const len = nextCur - this.optCur;
			this.optCur = nextCur;
			this.back = opts.backPrev[nextCur];
			return len;
		}

		this.optCur = 0;
		this.optEnd = 0;
		this.back = -1;

		if (this.readAhead === -1) {
			this.matches = this.getMatches();
		}

		const lz = this.lz;

		// Get the number of bytes available in the dictionary, but
		// not more than the maximum match length. If there aren't
		// enough bytes remaining to encode a match at all, return
		// immediately to encode this byte as a literal.
		let avail = Math.min(lz.getAvail(), MATCH_LEN_MAX);
		if (avail < MATCH_LEN_MIN) {
			return 1;
		}

		const buf = lz.buf;
		let pos = lz.getPos();
		const curByte = buf[pos];
		const nextByte = buf[pos + 1];
		const thisReps = this.reps;
		const repLens = this.repLens;

		// Get the lengths of repeated matches.
		let repBest = 0;
		for (let rep = 0; rep < REPS; ++rep) {
			const delta = thisReps[rep] + 1;
			if (buf[pos - delta] !== curByte || buf[pos + 1 - delta] !== nextByte) {
				repLens[rep] = 0;
				continue;
			}

			const len = getLongMatchLen(buf, lz.view, pos, delta, 2, avail);
			repLens[rep] = len;

			if (len > repLens[repBest]) {
				repBest = rep;
			}
		}

		// Return if the best repeated match is at least niceLen bytes long.
		if (repLens[repBest] >= this.niceLen) {
			this.back = repBest;
			this.skip(repLens[repBest] - 1);
			return repLens[repBest];
		}

		// Initialize mainLen and mainDist to the longest match found
		// by the match finder.
		let mainLen = 0;
		let mainDist = 0;
		const matches = this.matches;
		if (matches.count > 0) {
			mainLen = matches.len[matches.count - 1];
			mainDist = matches.dist[matches.count - 1];

			// Return if it is at least niceLen bytes long.
			if (mainLen >= this.niceLen) {
				this.back = mainDist + REPS;
				this.skip(mainLen - 1);
				return mainLen;
			}
		}

		const matchByte = buf[pos - thisReps[0] - 1];

		// If the match finder found no matches and this byte cannot be
		// encoded as a repeated match (short or long), we must be return
		// to have the byte encoded as a literal.
		if (mainLen < MATCH_LEN_MIN && curByte !== matchByte && repLens[repBest] < MATCH_LEN_MIN) {
			return 1;
		}

		let posState = pos & this.posMask;
		const curState = this.state.get();
		const optPrice = opts.price;

		// Calculate the price of encoding the current byte as a literal.
		{
			const prevByte = buf[pos - 1];
			const literalPrice = this.literalEncoder.getPrice(curByte, matchByte, prevByte, pos, curState);
			opts.set1(1, literalPrice, 0, -1);
		}

		let anyMatchPrice = this.getAnyMatchPrice(curState, posState);
		let anyRepPrice = this.getAnyRepPrice(anyMatchPrice, curState);

		// If it is possible to encode this byte as a short rep, see if
		// it is cheaper than encoding it as a literal.
		if (matchByte === curByte) {
			const shortRepPrice = this.getShortRepPrice(anyRepPrice, curState, posState);
			if (shortRepPrice < optPrice[1]) {
				opts.set1(1, shortRepPrice, 0, 0);
			}
		}

		// Return if there is neither normal nor long repeated match. Use
		// a short match instead of a literal if is is possible and cheaper.
		const initOptEnd = Math.max(mainLen, repLens[repBest]);
		this.optEnd = initOptEnd;
		if (initOptEnd < MATCH_LEN_MIN) {
			this.back = opts.backPrev[1];
			return 1;
		}

		// Update the lookup tables for distances and lengths before using
		// those price calculation functions. (The price function above
		// don't need these tables.)
		this.updatePrices();

		// Initialize the state and reps of this position in opts[].
		// updateOptStateAndReps() will need these to get the new
		// state and reps for the next byte.
		opts.state[0] = curState;
		const optReps = opts.reps;
		optReps[0] = thisReps[0];
		optReps[1] = thisReps[1];
		optReps[2] = thisReps[2];
		optReps[3] = thisReps[3];

		// Initialize the prices for latter opts that will be used below.
		for (let i = initOptEnd; i >= MATCH_LEN_MIN; --i) {
			optPrice[i] = INFINITY_PRICE;
		}

		const repLenPrices = this.repLenEncoder.getPriceRow(posState);

		// Calculate the prices of repeated matches of all lengths.
		for (let rep = 0; rep < REPS; ++rep) {
			let repLen = repLens[rep];
			if (repLen < MATCH_LEN_MIN) {
				continue;
			}

			const longRepPrice = this.getLongRepPrice(anyRepPrice, rep, curState, posState);
			do {
				const price = longRepPrice + repLenPrices[repLen - MATCH_LEN_MIN];
				if (price < optPrice[repLen]) {
					opts.set1(repLen, price, 0, rep);
				}
			} while (--repLen >= MATCH_LEN_MIN);
		}

		// Calculate the prices of normal matches that are longer than rep0.
		{
			let len = Math.max(repLens[0] + 1, MATCH_LEN_MIN);
			if (len <= mainLen) {
				const normalMatchPrice = this.getNormalMatchPrice(anyMatchPrice, curState);
				const matchLens = matches.len;
				const matchDists = matches.dist;
				const matchLenPrices = this.matchLenEncoder.getPriceRow(posState);

				// Set i to the index of the shortest match that is
				// at least len bytes long.
				let i = 0;
				while (len > matchLens[i]) {
					++i;
				}

				while (true) {
					const dist = matchDists[i];
					const matchLen = matchLens[i];
					const price = normalMatchPrice
						+ matchLenPrices[len - MATCH_LEN_MIN]
						+ this.getDistPrice(len < 6 ? len - MATCH_LEN_MIN : 3, dist);
					if (price < optPrice[len]) {
						opts.set1(len, price, 0, dist + REPS);
					}

					if (len === matchLen) {
						if (++i === matches.count) {
							break;
						}
					}

					++len;
				}
			}
		}

		avail = Math.min(lz.getAvail(), OPTS - 1);

		// Get matches for later bytes and optimize the use of LZMA symbols
		// by calculating the prices and picking the cheapest symbol
		// combinations.
		while (++this.optCur < this.optEnd) {
			const curMatches = this.getMatches();
			this.matches = curMatches;
			if (curMatches.count > 0 && curMatches.len[curMatches.count - 1] >= this.niceLen) {
				break;
			}

			--avail;
			++pos;
			posState = pos & this.posMask;

			const optState = this.updateOptStateAndReps();
			anyMatchPrice = optPrice[this.optCur]
				+ this.getAnyMatchPrice(optState, posState);
			anyRepPrice = this.getAnyRepPrice(anyMatchPrice, optState);

			this.calc1BytePrices(pos, posState, avail, anyRepPrice, optState);

			if (avail >= MATCH_LEN_MIN) {
				const startLen = this.calcLongRepPrices(pos, posState, avail, anyRepPrice, optState);
				if (curMatches.count > 0) {
					this.calcNormalMatchPrices(pos, posState, avail, anyMatchPrice, startLen, optState);
				}
			}
		}

		return this.convertOpts();
	}

	/** Updates the state and reps for the current byte in the opts array. */
	private updateOptStateAndReps(): number {
		const opts = this.opts;
		const optCur = this.optCur;
		const states = opts.state;
		const reps = opts.reps;

		const link = opts.optPrev[optCur];
		const isPrev1Lit = (link & PREV1_IS_LITERAL) !== 0;
		const hasPrev2 = (link & HAS_PREV2) !== 0;
		let optPrev = link & OPT_PREV_MASK;
		let state: number;

		if (isPrev1Lit) {
			--optPrev;

			if (hasPrev2) {
				state = states[opts.optPrev2[optCur]];
				state = opts.backPrev2[optCur] < REPS ? stateAfterLongRep(state) : stateAfterMatch(state);
			} else {
				state = states[optPrev];
			}

			state = stateAfterLiteral(state);
		} else {
			state = states[optPrev];
		}

		const curOff = optCur * REPS;

		if (optPrev === optCur - 1) {
			// Must be either a short rep or a literal.
			state = opts.backPrev[optCur] === 0 ? stateAfterShortRep(state) : stateAfterLiteral(state);
			states[optCur] = state;

			// Element assignments: with four reps, they were measured faster
			// than copyWithin.
			const prevOff = optPrev * REPS;
			reps[curOff] = reps[prevOff];
			reps[curOff + 1] = reps[prevOff + 1];
			reps[curOff + 2] = reps[prevOff + 2];
			reps[curOff + 3] = reps[prevOff + 3];
		} else {
			let back: number;
			if (hasPrev2) {
				optPrev = opts.optPrev2[optCur];
				back = opts.backPrev2[optCur];
				state = stateAfterLongRep(state);
			} else {
				back = opts.backPrev[optCur];
				state = back < REPS ? stateAfterLongRep(state) : stateAfterMatch(state);
			}

			states[optCur] = state;
			const prevOff = optPrev * REPS;

			if (back < REPS) {
				if (back === 0) {
					reps[curOff] = reps[prevOff];
					reps[curOff + 1] = reps[prevOff + 1];
					reps[curOff + 2] = reps[prevOff + 2];
					reps[curOff + 3] = reps[prevOff + 3];
				} else if (back === 1) {
					reps[curOff] = reps[prevOff + 1];
					reps[curOff + 1] = reps[prevOff];
					reps[curOff + 2] = reps[prevOff + 2];
					reps[curOff + 3] = reps[prevOff + 3];
				} else if (back === 2) {
					reps[curOff] = reps[prevOff + 2];
					reps[curOff + 1] = reps[prevOff];
					reps[curOff + 2] = reps[prevOff + 1];
					reps[curOff + 3] = reps[prevOff + 3];
				} else {
					reps[curOff] = reps[prevOff + 3];
					reps[curOff + 1] = reps[prevOff];
					reps[curOff + 2] = reps[prevOff + 1];
					reps[curOff + 3] = reps[prevOff + 2];
				}
			} else {
				reps[curOff] = back - REPS;
				reps[curOff + 1] = reps[prevOff];
				reps[curOff + 2] = reps[prevOff + 1];
				reps[curOff + 3] = reps[prevOff + 2];
			}
		}

		return state;
	}

	/** Calculates prices of a literal, a short rep, and literal + rep0. */
	private calc1BytePrices(pos: number, posState: number, avail: number, anyRepPrice: number, optState: number): void {
		// This will be set to true if using a literal or a short rep.
		let nextIsByte = false;

		const opts = this.opts;
		const optPrice = opts.price;
		const optCur = this.optCur;
		const nextIdx = optCur + 1;
		const lz = this.lz;
		const buf = lz.buf;
		const readPos = lz.getPos();
		const rep0 = opts.reps[optCur * REPS];

		const curByte = buf[readPos];
		const matchByte = buf[readPos - rep0 - 1];

		// Try a literal. Its first bit alone often costs too much already.
		const curPrice = optPrice[optCur];
		let literalPrice = 0;
		if (curPrice + this.getAnyLiteralPrice(optState, posState) < optPrice[nextIdx]) {
			literalPrice = curPrice
				+ this.literalEncoder.getPrice(curByte, matchByte, buf[readPos - 1], pos, optState);
			if (literalPrice < optPrice[nextIdx]) {
				opts.set1(nextIdx, literalPrice, optCur, -1);
				nextIsByte = true;
			}
		}

		// Try a short rep.
		if (
			matchByte === curByte
			&& ((opts.optPrev[nextIdx] & OPT_PREV_MASK) === optCur
				|| opts.backPrev[nextIdx] !== 0)
		) {
			const shortRepPrice = this.getShortRepPrice(anyRepPrice, optState, posState);
			if (shortRepPrice <= optPrice[nextIdx]) {
				opts.set1(nextIdx, shortRepPrice, optCur, 0);
				nextIsByte = true;
			}
		}

		// If neither a literal nor a short rep was the cheapest choice,
		// try literal + long rep0.
		if (!nextIsByte && matchByte !== curByte && avail > MATCH_LEN_MIN) {
			const off2 = readPos + 1;
			const delta = rep0 + 1;

			if (buf[off2] === buf[off2 - delta] && buf[off2 + 1] === buf[off2 + 1 - delta]) {
				const lenLimit = Math.min(this.niceLen, avail - 1);
				const len = getMatchLen(buf, off2, delta, 2, lenLimit);

				if (literalPrice === 0) {
					literalPrice = curPrice
						+ this.literalEncoder.getPrice(curByte, matchByte, buf[readPos - 1], pos, optState);
				}

				const nextState = stateAfterLiteral(optState);
				const nextPosState = (pos + 1) & this.posMask;
				const price = literalPrice
					+ this.getLongRepAndLenPrice(0, len, nextState, nextPosState);

				const i = optCur + 1 + len;
				let optEnd = this.optEnd;
				while (optEnd < i) {
					optPrice[++optEnd] = INFINITY_PRICE;
				}
				this.optEnd = optEnd;

				if (price < optPrice[i]) {
					opts.set2(i, price, optCur, 0);
				}
			}
		}
	}

	/**
	 * Calculates prices of long rep and long rep + literal + rep0.
	 */
	private calcLongRepPrices(pos: number, posState: number, avail: number, anyRepPrice: number, optState: number): number {
		// Read once per call: this runs for every position of the optimum
		// search, and re-reading these on every use was measurably slower.
		const opts = this.opts;
		const optPrice = opts.price;
		const optPrev = opts.optPrev;
		const backPrev = opts.backPrev;
		const optReps = opts.reps;
		const optCur = this.optCur;
		const lz = this.lz;
		const buf = lz.buf;
		const readPos = lz.getPos();
		const b0 = buf[readPos];
		const b1 = buf[readPos + 1];
		const repsOffset = optCur * REPS;
		const lenPrices = this.repLenEncoder.getPriceRow(posState);

		let startLen = MATCH_LEN_MIN;
		const lenLimit = Math.min(avail, this.niceLen);

		for (let rep = 0; rep < REPS; ++rep) {
			const dist = optReps[repsOffset + rep];
			const delta = dist + 1;
			if (buf[readPos - delta] !== b0 || buf[readPos + 1 - delta] !== b1) {
				continue;
			}

			const len = getLongMatchLen(buf, lz.view, readPos, delta, 2, lenLimit);

			let optEnd = this.optEnd;
			const targetOptEnd = optCur + len;
			while (optEnd < targetOptEnd) {
				optPrice[++optEnd] = INFINITY_PRICE;
			}
			this.optEnd = optEnd;

			const longRepPrice = this.getLongRepPrice(anyRepPrice, rep, optState, posState);

			for (let i = len; i >= MATCH_LEN_MIN; --i) {
				const price = longRepPrice + lenPrices[i - MATCH_LEN_MIN];
				const idx = optCur + i;
				if (price < optPrice[idx]) {
					optPrice[idx] = price;
					optPrev[idx] = optCur;
					backPrev[idx] = rep;
				}
			}

			if (rep === 0) {
				startLen = len + 1;
			}

			let len2Limit = avail - len - 1;
			if (len2Limit < MATCH_LEN_MIN) {
				continue;
			}

			if (len2Limit > this.niceLen) {
				len2Limit = this.niceLen;
			}

			const off2 = readPos + len + 1;
			if (buf[off2] === buf[off2 - delta] && buf[off2 + 1] === buf[off2 + 1 - delta]) {
				this.priceRepLitRep0(pos, optCur, optState, rep, len, delta, len2Limit, longRepPrice + lenPrices[len - MATCH_LEN_MIN]);
			}
		}

		return startLen;
	}

	/** Cold path for long rep + literal + rep0 (only entered when 2+ bytes match after the literal). */
	private priceRepLitRep0(
		pos: number,
		optCur: number,
		optState: number,
		rep: number,
		len: number,
		delta: number,
		len2Limit: number,
		repPrice: number,
	): void {
		const buf = this.lz.buf;
		const readPos = this.lz.getPos();
		const len2 = getMatchLen(buf, readPos + len + 1, delta, 2, len2Limit);

		const nextState1 = stateAfterLongRep(optState);
		const price = repPrice
			+ this.literalEncoder.getPrice(buf[readPos + len], buf[readPos], buf[readPos + len - 1], pos + len, nextState1)
			+ this.getLongRepAndLenPrice(0, len2, stateAfterLiteral(nextState1), (pos + len + 1) & this.posMask);

		const i = optCur + len + 1 + len2;
		const opts = this.opts;
		const optPrice = opts.price;
		let optEnd = this.optEnd;
		while (optEnd < i) {
			optPrice[++optEnd] = INFINITY_PRICE;
		}
		this.optEnd = optEnd;

		if (price < optPrice[i]) {
			opts.set3(i, price, optCur, rep, len, 0);
		}
	}

	/** Cold path for normal match + literal + rep0 (only entered when 2+ bytes match after the literal). */
	private priceMatchLitRep0(
		pos: number,
		optCur: number,
		optState: number,
		back: number,
		matchLen: number,
		delta: number,
		len2Limit: number,
		matchAndLenPrice: number,
	): void {
		const buf = this.lz.buf;
		const readPos = this.lz.getPos();
		const len2 = getMatchLen(buf, readPos + matchLen + 1, delta, 2, len2Limit);

		const nextState1 = stateAfterMatch(optState);
		const price = matchAndLenPrice
			+ this.literalEncoder.getPrice(buf[readPos + matchLen], buf[readPos], buf[readPos + matchLen - 1], pos + matchLen, nextState1)
			+ this.getLongRepAndLenPrice(0, len2, stateAfterLiteral(nextState1), (pos + matchLen + 1) & this.posMask);

		const i = optCur + matchLen + 1 + len2;
		const opts = this.opts;
		const optPrice = opts.price;
		let optEnd = this.optEnd;
		while (optEnd < i) {
			optPrice[++optEnd] = INFINITY_PRICE;
		}
		this.optEnd = optEnd;

		if (price < optPrice[i]) {
			opts.set3(i, price, optCur, back, matchLen, 0);
		}
	}

	/**
	 * Calculates prices of a normal match and normal match + literal + rep0.
	 */
	private calcNormalMatchPrices(pos: number, posState: number, avail: number, anyMatchPrice: number, startLen: number, optState: number): void {
		const matches = this.matches;
		const matchLens = matches.len;
		const matchDists = matches.dist;
		const opts = this.opts;
		const optPrice = opts.price;
		const optPrev = opts.optPrev;
		const backPrev = opts.backPrev;
		const optCur = this.optCur;
		const lz = this.lz;
		const buf = lz.buf;
		const readPos = lz.getPos();
		const lenPrices = this.matchLenEncoder.getPriceRow(posState);
		const fullDistPrices = this.fullDistPrices;
		const distSlotPrices = this.distSlotPrices;
		const alignPrices = this.alignPrices;

		// If the longest match is so long that it would not fit into
		// the opts array, shorten the matches.
		if (matchLens[matches.count - 1] > avail) {
			matches.count = 0;
			while (matchLens[matches.count] < avail) {
				++matches.count;
			}

			matchLens[matches.count++] = avail;
		}

		const count = matches.count;
		const maxLen = matchLens[count - 1];
		if (maxLen < startLen) {
			return;
		}

		let optEnd = this.optEnd;
		const targetOptEnd = optCur + maxLen;
		while (optEnd < targetOptEnd) {
			optPrice[++optEnd] = INFINITY_PRICE;
		}
		this.optEnd = optEnd;

		const normalMatchPrice = this.getNormalMatchPrice(anyMatchPrice, optState);

		let match = 0;
		while (startLen > matchLens[match]) {
			++match;
		}

		let len = startLen;

		// Lengths 2-4 have per-length distance states (0, 1, 2).
		while (len < 5) {
			const matchLen = matchLens[match];
			const dist = matchDists[match];
			const back = dist + REPS;
			const shortEnd = matchLen < 5 ? matchLen : 4;
			let lastPrice = 0;

			if (dist < FULL_DISTANCES) {
				do {
					lastPrice = normalMatchPrice + lenPrices[len - MATCH_LEN_MIN] + fullDistPrices[((len - MATCH_LEN_MIN) << 7) + dist];
					const idx = optCur + len;
					if (lastPrice < optPrice[idx]) {
						optPrice[idx] = lastPrice;
						optPrev[idx] = optCur;
						backPrev[idx] = back;
					}
				} while (++len <= shortEnd);
			} else {
				const slotBit = 31 - Math.clz32(dist);
				const distSlot = (slotBit << 1) + ((dist >>> (slotBit - 1)) & 1);
				const baseAlignPrice = normalMatchPrice + alignPrices[dist & ALIGN_MASK];
				do {
					lastPrice = baseAlignPrice + lenPrices[len - MATCH_LEN_MIN] + distSlotPrices[((len - MATCH_LEN_MIN) << 6) + distSlot];
					const idx = optCur + len;
					if (lastPrice < optPrice[idx]) {
						optPrice[idx] = lastPrice;
						optPrev[idx] = optCur;
						backPrev[idx] = back;
					}
				} while (++len <= shortEnd);
			}

			if (matchLen < 5) {
				let len2Limit = avail - matchLen - 1;
				if (len2Limit >= MATCH_LEN_MIN) {
					if (len2Limit > this.niceLen) len2Limit = this.niceLen;
					const off2 = readPos + matchLen + 1;
					const delta = dist + 1;
					if (buf[off2] === buf[off2 - delta] && buf[off2 + 1] === buf[off2 + 1 - delta]) {
						this.priceMatchLitRep0(pos, optCur, optState, back, matchLen, delta, len2Limit, lastPrice);
					}
				}

				if (++match === count) {
					return;
				}
			}
		}

		// Lengths 5+ all share distance state 3, so distPrice is constant per match.
		while (true) {
			const matchLen = matchLens[match];
			const dist = matchDists[match];
			const back = dist + REPS;

			let distPrice: number;
			if (dist < FULL_DISTANCES) {
				distPrice = fullDistPrices[3 * FULL_DISTANCES + dist];
			} else {
				const slotBit = 31 - Math.clz32(dist);
				const distSlot = (slotBit << 1) + ((dist >>> (slotBit - 1)) & 1);
				distPrice = distSlotPrices[3 * DIST_SLOTS + distSlot] + alignPrices[dist & ALIGN_MASK];
			}

			const basePrice = normalMatchPrice + distPrice;

			do {
				const price = basePrice + lenPrices[len - MATCH_LEN_MIN];
				const idx = optCur + len;
				if (price < optPrice[idx]) {
					optPrice[idx] = price;
					optPrev[idx] = optCur;
					backPrev[idx] = back;
				}
			} while (++len <= matchLen);

			let len2Limit = avail - matchLen - 1;
			if (len2Limit >= MATCH_LEN_MIN) {
				if (len2Limit > this.niceLen) len2Limit = this.niceLen;
				const off2 = readPos + matchLen + 1;
				const delta = dist + 1;
				if (buf[off2] === buf[off2 - delta] && buf[off2 + 1] === buf[off2 + 1 - delta]) {
					this.priceMatchLitRep0(pos, optCur, optState, back, matchLen, delta, len2Limit, basePrice + lenPrices[matchLen - MATCH_LEN_MIN]);
				}
			}

			if (++match === count) {
				break;
			}
		}
	}
}

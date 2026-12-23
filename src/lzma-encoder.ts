/**
 * LZMA encoder base: codes the symbols chosen by a subclass and keeps the
 * price tables the subclasses use to choose between symbols.
 *
 * Subclasses implement `getNextSymbol()`:
 * - `LzmaEncoderFast` uses simple heuristics (levels 1-3).
 * - `LzmaEncoderNormal` searches for the cheapest symbol sequence (levels 4-9).
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/lzma/LZMAEncoder.java`,
 * by Lasse Collin and Igor Pavlov. The LZMA2 entry points and chunk limits
 * are not ported; this library produces only LZMA1 (".lzma") streams. The
 * inner coder classes take their outer encoder (or the range encoder) as
 * an explicit parameter where Java captures it implicitly.
 */

import type {
	LzEncoder,
	Matches,
} from "./lz-encoder.js";
import {
	ALIGN_BITS,
	ALIGN_MASK,
	ALIGN_SIZE,
	DIST_ALIGN,
	DIST_MODEL_END,
	DIST_MODEL_START,
	DIST_SLOT_BITS,
	DIST_SLOT_OFFSET,
	DIST_SLOTS,
	DIST_STATES,
	distSpecialOffset,
	FULL_DISTANCES,
	getDistState,
	IS_MATCH,
	IS_REP,
	IS_REP0,
	IS_REP0_LONG,
	IS_REP1,
	IS_REP2,
	isLiteralState,
	LEN_CHOICE,
	LEN_CHOICE2,
	LEN_HIGH,
	LEN_LOW,
	LEN_MID,
	LengthCoder,
	LITERAL,
	LiteralCoder,
	LOW_SYMBOLS,
	LzmaCoder,
	MATCH_LEN,
	MATCH_LEN_MAX,
	MATCH_LEN_MIN,
	MID_SYMBOLS,
	REP_LEN,
	REPS,
	State,
} from "./lzma-coder.js";
import {
	initProbs,
	type Probs,
} from "./range-coder.js";
import {
	BIT_PRICES,
	getBitPrice,
	getBitTreePrices,
	getDirectBitsPrice,
	getReverseBitTreePrice,
	type RangeEncoder,
} from "./range-encoder.js";

const DIST_PRICE_UPDATE_INTERVAL = FULL_DISTANCES;
const ALIGN_PRICE_UPDATE_INTERVAL = ALIGN_SIZE;

/**
 * Gets an integer [0, 63] matching the highest two bits of an integer.
 * This is like bit scan reverse (BSR) on x86 except that this also
 * cares about the second highest bit.
 */
export function getDistSlot(dist: number): number {
	if (dist <= DIST_MODEL_START && dist >= 0) {
		return dist;
	}

	// 31 - Integer.numberOfLeadingZeros(dist)
	const i = 31 - Math.clz32(dist);
	return (i << 1) + ((dist >>> (i - 1)) & 1);
}

export interface LzmaEncoderConfig {
	lc: number;
	lp: number;
	pb: number;
	dictSize: number;
	niceLen: number;
}

export abstract class LzmaEncoder extends LzmaCoder {
	readonly state = new State();
	private rc: RangeEncoder;
	readonly lz: LzEncoder;
	readonly literalEncoder: LiteralEncoder;
	readonly matchLenEncoder: LengthEncoder;
	readonly repLenEncoder: LengthEncoder;
	readonly niceLen: number;

	private distPriceCount = 0;
	private alignPriceCount = 0;
	/** Whether a distance was encoded since the last reset. */
	private distModelsUsed = false;
	/** Whether align bits were encoded since the last reset. */
	private alignModelUsed = false;

	private readonly distSlotPricesSize: number;
	protected readonly distSlotPrices = new Int32Array(DIST_STATES * DIST_SLOTS);
	protected readonly fullDistPrices = new Int32Array(DIST_STATES * FULL_DISTANCES);
	protected readonly alignPrices = new Int32Array(ALIGN_SIZE);

	/**
	 * Symbol chosen by `getNextSymbol()`:
	 * -1 = literal, 0-3 = rep match, 4+ = match with distance `back - REPS`.
	 */
	protected back = 0;
	/** Bytes the match finder is ahead of the encoder. Package-private in Java. */
	readAhead = -1;

	constructor(rc: RangeEncoder, lz: LzEncoder, config: LzmaEncoderConfig) {
		super(config.lc, config.lp, config.pb);
		this.rc = rc;
		this.lz = lz;
		this.niceLen = config.niceLen;

		this.literalEncoder = new LiteralEncoder(this, config.lc, config.lp);
		this.matchLenEncoder = new LengthEncoder(this.probs, MATCH_LEN, config.pb, config.niceLen);
		this.repLenEncoder = new LengthEncoder(this.probs, REP_LEN, config.pb, config.niceLen);

		this.distSlotPricesSize = getDistSlot(config.dictSize - 1) + 1;

		this.reset();
	}

	/**
	 * Prepares for a new, independent input written to `rc` (contract
	 * adaptation: lets a pooled encoder be reused by a later call).
	 */
	restart(rc: RangeEncoder): void {
		this.rc = rc;
		this.lz.reset();
		this.reset();
	}

	/**
	 * Gets the next LZMA symbol.
	 *
	 * There are three types of symbols: literal (a single byte),
	 * repeated match, and normal match. The symbol is indicated
	 * by the return value and by the variable `back`.
	 *
	 * Literal: `back == -1` and return value is `1`.
	 * The literal itself needs to be read from `lz` separately.
	 *
	 * Repeated match: `back` is in the range [0, 3] and
	 * the return value is the length of the repeated match.
	 *
	 * Normal match: `back - REPS` (`back - 4`)
	 * is the distance of the match and the return value is the length
	 * of the match.
	 */
	protected abstract getNextSymbol(): number;

	override reset(): void {
		super.reset();
		this.state.reset();
		this.matchLenEncoder.reset();
		this.repLenEncoder.reset();
		this.distPriceCount = 0;
		this.alignPriceCount = 0;
		this.distModelsUsed = false;
		this.alignModelUsed = false;

		this.readAhead = -1;
	}

	/** Compress for LZMA1. */
	encode(): void {
		if (!this.lz.isStarted() && !this.encodeInit()) {
			return;
		}

		while (this.encodeSymbol()) {}
	}

	encodeEndMarker(): void {
		// End of stream marker is encoded as a match with the maximum
		// possible distance. The length is ignored by the decoder,
		// but the minimum length has been used by the LZMA SDK.
		//
		// Distance is a 32-bit unsigned integer in LZMA.
		// As an int32, UINT32_MAX becomes -1.
		const posState = (this.lz.getPos() - this.readAhead) & this.posMask;
		this.rc.encodeBit(this.probs, IS_MATCH + (this.state.get() << 4) + posState, 1);
		this.rc.encodeBit(this.probs, IS_REP + this.state.get(), 0);
		this.encodeMatch(-1, MATCH_LEN_MIN, posState);
	}

	private encodeInit(): boolean {
		if (!this.lz.hasEnoughData(0)) {
			return false;
		}

		// The first symbol must be a literal.
		this.skip(1);
		this.rc.encodeBit(this.probs, IS_MATCH + (this.state.get() << 4), 0);
		this.literalEncoder.encodeInit(this.rc);

		--this.readAhead;

		return true;
	}

	private encodeSymbol(): boolean {
		if (!this.lz.hasEnoughData(this.readAhead + 1)) {
			return false;
		}

		const len = this.getNextSymbol();

		const posState = (this.lz.getPos() - this.readAhead) & this.posMask;

		if (this.back === -1) {
			// Literal i.e. eight-bit byte
			this.rc.encodeBit(this.probs, IS_MATCH + (this.state.get() << 4) + posState, 0);
			this.literalEncoder.encode(this.rc);
		} else {
			// Some type of match
			this.rc.encodeBit(this.probs, IS_MATCH + (this.state.get() << 4) + posState, 1);
			if (this.back < REPS) {
				// Repeated match i.e. the same distance
				// has been used earlier.
				this.rc.encodeBit(this.probs, IS_REP + this.state.get(), 1);
				this.encodeRepMatch(this.back, len, posState);
			} else {
				// Normal match
				this.rc.encodeBit(this.probs, IS_REP + this.state.get(), 0);
				this.encodeMatch(this.back - REPS, len, posState);
			}
		}

		this.readAhead -= len;

		return true;
	}

	private encodeMatch(dist: number, len: number, posState: number): void {
		this.state.updateMatch();
		this.matchLenEncoder.encode(this.rc, len, posState);

		const distSlot = getDistSlot(dist);
		this.rc.encodeBitTree(this.probs, DIST_SLOT_OFFSET + (getDistState(len) << DIST_SLOT_BITS), DIST_SLOT_BITS, distSlot);
		this.distModelsUsed = true;

		if (distSlot >= DIST_MODEL_START) {
			const footerBits = (distSlot >>> 1) - 1;
			const base = (2 | (distSlot & 1)) << footerBits;
			const distReduced = dist - base;

			if (distSlot < DIST_MODEL_END) {
				this.rc.encodeReverseBitTree(this.probs, distSpecialOffset(distSlot, base), footerBits, distReduced);
			} else {
				this.rc.encodeDirectBits(distReduced >>> ALIGN_BITS, footerBits - ALIGN_BITS);
				this.rc.encodeReverseBitTree(this.probs, DIST_ALIGN, ALIGN_BITS, distReduced & ALIGN_MASK);
				this.alignModelUsed = true;
				--this.alignPriceCount;
			}
		}

		this.reps[3] = this.reps[2];
		this.reps[2] = this.reps[1];
		this.reps[1] = this.reps[0];
		this.reps[0] = dist;

		--this.distPriceCount;
	}

	private encodeRepMatch(rep: number, len: number, posState: number): void {
		if (rep === 0) {
			this.rc.encodeBit(this.probs, IS_REP0 + this.state.get(), 0);
			this.rc.encodeBit(this.probs, IS_REP0_LONG + (this.state.get() << 4) + posState, len === 1 ? 0 : 1);
		} else {
			const dist = this.reps[rep];
			this.rc.encodeBit(this.probs, IS_REP0 + this.state.get(), 1);

			if (rep === 1) {
				this.rc.encodeBit(this.probs, IS_REP1 + this.state.get(), 0);
			} else {
				this.rc.encodeBit(this.probs, IS_REP1 + this.state.get(), 1);
				this.rc.encodeBit(this.probs, IS_REP2 + this.state.get(), rep - 2);

				if (rep === 3) {
					this.reps[3] = this.reps[2];
				}

				this.reps[2] = this.reps[1];
			}

			this.reps[1] = this.reps[0];
			this.reps[0] = dist;
		}

		if (len === 1) {
			this.state.updateShortRep();
		} else {
			this.repLenEncoder.encode(this.rc, len, posState);
			this.state.updateLongRep();
		}
	}

	protected getMatches(): Matches {
		++this.readAhead;
		return this.lz.getMatches();
	}

	protected skip(len: number): void {
		this.readAhead += len;
		this.lz.skip(len);
	}

	/** The price of the bit that says a literal follows. */
	getAnyLiteralPrice(state: number, posState: number): number {
		return BIT_PRICES[this.probs[IS_MATCH + (state << 4) + posState] >>> 4];
	}

	getAnyMatchPrice(state: number, posState: number): number {
		return BIT_PRICES[128 | (this.probs[IS_MATCH + (state << 4) + posState] >>> 4)];
	}

	getNormalMatchPrice(anyMatchPrice: number, state: number): number {
		return anyMatchPrice
			+ BIT_PRICES[this.probs[IS_REP + state] >>> 4];
	}

	getAnyRepPrice(anyMatchPrice: number, state: number): number {
		return anyMatchPrice
			+ BIT_PRICES[128 | (this.probs[IS_REP + state] >>> 4)];
	}

	getShortRepPrice(anyRepPrice: number, state: number, posState: number): number {
		const probs = this.probs;
		return anyRepPrice
			+ BIT_PRICES[probs[IS_REP0 + state] >>> 4]
			+ BIT_PRICES[probs[IS_REP0_LONG + (state << 4) + posState] >>> 4];
	}

	getLongRepPrice(anyRepPrice: number, rep: number, state: number, posState: number): number {
		const probs = this.probs;
		let price = anyRepPrice;

		if (rep === 0) {
			price += BIT_PRICES[probs[IS_REP0 + state] >>> 4]
				+ BIT_PRICES[128 | (probs[IS_REP0_LONG + (state << 4) + posState] >>> 4)];
		} else {
			price += BIT_PRICES[128 | (probs[IS_REP0 + state] >>> 4)];

			if (rep === 1) {
				price += BIT_PRICES[probs[IS_REP1 + state] >>> 4];
			} else {
				price += BIT_PRICES[128 | (probs[IS_REP1 + state] >>> 4)]
					+ BIT_PRICES[((rep - 2) << 7) | (probs[IS_REP2 + state] >>> 4)];
			}
		}

		return price;
	}

	getLongRepAndLenPrice(rep: number, len: number, state: number, posState: number): number {
		const anyMatchPrice = this.getAnyMatchPrice(state, posState);
		const anyRepPrice = this.getAnyRepPrice(anyMatchPrice, state);
		const longRepPrice = this.getLongRepPrice(anyRepPrice, rep, state, posState);
		return longRepPrice + this.repLenEncoder.getPrice(len, posState);
	}

	getDistPrice(distState: number, dist: number): number {
		if (dist < FULL_DISTANCES) {
			return this.fullDistPrices[(distState << 7) + dist];
		}

		// Note that distSlotPrices includes also
		// the price of direct bits.
		const i = 31 - Math.clz32(dist);
		const distSlot = (i << 1) + ((dist >>> (i - 1)) & 1);

		return this.distSlotPrices[(distState << 6) + distSlot]
			+ this.alignPrices[dist & ALIGN_MASK];
	}

	getMatchAndLenPrice(normalMatchPrice: number, dist: number, len: number, posState: number): number {
		return normalMatchPrice
			+ this.matchLenEncoder.getPrice(len, posState)
			+ this.getDistPrice(getDistState(len), dist);
	}

	private updateDistPrices(): void {
		this.distPriceCount = DIST_PRICE_UPDATE_INTERVAL;

		if (this.distModelsUsed) {
			computeDistPrices(this.probs, this.distSlotPricesSize, this.distSlotPrices, this.fullDistPrices);
		} else {
			// The models still have their initial probabilities.
			const initial = getInitialPrices();
			this.distSlotPrices.set(initial.distSlotPrices);
			this.fullDistPrices.set(initial.fullDistPrices);
		}
	}

	private updateAlignPrices(): void {
		this.alignPriceCount = ALIGN_PRICE_UPDATE_INTERVAL;

		if (this.alignModelUsed) {
			computeAlignPrices(this.probs, this.alignPrices);
		} else {
			this.alignPrices.set(getInitialPrices().alignPrices);
		}
	}

	/**
	 * Updates the lookup tables used for calculating match distance
	 * and length prices. The updating is skipped for performance reasons
	 * if the tables haven't changed much since the previous update.
	 */
	updatePrices(): void {
		if (this.distPriceCount <= 0) {
			this.updateDistPrices();
		}

		if (this.alignPriceCount <= 0) {
			this.updateAlignPrices();
		}

		this.matchLenEncoder.updatePrices();
		this.repLenEncoder.updatePrices();
	}
}

function computeDistPrices(probs: Probs, distSlotPricesSize: number, distSlotPrices: Int32Array, fullDistPrices: Int32Array): void {
	for (let distState = 0; distState < DIST_STATES; ++distState) {
		const slotRow = distState << 6;
		const fullRow = distState << 7;

		getBitTreePrices(probs, DIST_SLOT_OFFSET + (distState << DIST_SLOT_BITS), DIST_SLOT_BITS, 0, distSlotPrices, slotRow, distSlotPricesSize);

		for (let distSlot = DIST_MODEL_END; distSlot < distSlotPricesSize; ++distSlot) {
			const count = (distSlot >>> 1) - 1 - ALIGN_BITS;
			distSlotPrices[slotRow + distSlot] += getDirectBitsPrice(count);
		}

		for (let dist = 0; dist < DIST_MODEL_START; ++dist) {
			fullDistPrices[fullRow + dist] = distSlotPrices[slotRow + dist];
		}
	}

	let dist = DIST_MODEL_START;
	for (let distSlot = DIST_MODEL_START; distSlot < DIST_MODEL_END; ++distSlot) {
		const footerBits = (distSlot >>> 1) - 1;
		const base = (2 | (distSlot & 1)) << footerBits;

		const limit = 1 << footerBits;
		for (let i = 0; i < limit; ++i) {
			const distReduced = dist - base;
			const price = getReverseBitTreePrice(probs, distSpecialOffset(distSlot, base), footerBits, distReduced);

			for (let distState = 0; distState < DIST_STATES; ++distState) {
				fullDistPrices[(distState << 7) + dist] = distSlotPrices[(distState << 6) + distSlot] + price;
			}

			++dist;
		}
	}
}

function computeAlignPrices(probs: Probs, alignPrices: Int32Array): void {
	for (let i = 0; i < ALIGN_SIZE; ++i) {
		alignPrices[i] = getReverseBitTreePrice(probs, DIST_ALIGN, ALIGN_BITS, i);
	}
}

function newPriceArray(count: number, size: number): Int32Array[] {
	return Array.from({ length: count }, () => new Int32Array(size));
}

export class LiteralEncoder extends LiteralCoder {
	private readonly encoder: LzmaEncoder;
	private readonly probs: Probs;
	private readonly posMask: number;
	private readonly litLc: number;
	private readonly lcShift: number;
	private readonly litPosMask: number;

	constructor(encoder: LzmaEncoder, lc: number, lp: number) {
		super(lc, lp);
		this.encoder = encoder;
		this.probs = encoder.probs;
		this.posMask = encoder.posMask;
		this.litLc = lc;
		this.lcShift = 8 - lc;
		this.litPosMask = (1 << lp) - 1;
	}

	encodeInit(rc: RangeEncoder): void {
		// When encoding the first byte of the stream, there is
		// no previous byte in the dictionary so the encode function
		// wouldn't work.
		const encoder = this.encoder;
		rc.encodeLiteralNormal(this.probs, LITERAL, encoder.lz.getByte(encoder.readAhead));
		encoder.state.updateLiteral();
	}

	encode(rc: RangeEncoder): void {
		const encoder = this.encoder;
		const lz = encoder.lz;
		const readAhead = encoder.readAhead;
		const prevByte = lz.getByte(1 + readAhead);
		const pos = lz.getPos() - readAhead;
		const literalOffset = LITERAL + 0x300 * ((prevByte >> this.lcShift) + ((pos & this.litPosMask) << this.litLc));
		const curByte = lz.getByte(readAhead);

		if (encoder.state.isLiteral()) {
			rc.encodeLiteralNormal(this.probs, literalOffset, curByte);
		} else {
			const matchByte = lz.getByte(encoder.reps[0] + 1 + readAhead);
			rc.encodeLiteralMatched(this.probs, literalOffset, curByte, matchByte);
		}

		encoder.state.updateLiteral();
	}

	getPrice(curByte: number, matchByte: number, prevByte: number, pos: number, state: number): number {
		const probs = this.probs;
		let price = BIT_PRICES[probs[IS_MATCH + (state << 4) + (pos & this.posMask)] >>> 4];
		const litOff = LITERAL + 0x300 * ((prevByte >> this.lcShift) + ((pos & this.litPosMask) << this.litLc));
		let s = curByte | 0x100;

		if (isLiteralState(state)) {
			return price
				+ BIT_PRICES[(s & 0x80) | (probs[litOff + 1] >>> 4)]
				+ BIT_PRICES[((s << 1) & 0x80) | (probs[litOff + (s >>> 7)] >>> 4)]
				+ BIT_PRICES[((s << 2) & 0x80) | (probs[litOff + (s >>> 6)] >>> 4)]
				+ BIT_PRICES[((s << 3) & 0x80) | (probs[litOff + (s >>> 5)] >>> 4)]
				+ BIT_PRICES[((s << 4) & 0x80) | (probs[litOff + (s >>> 4)] >>> 4)]
				+ BIT_PRICES[((s << 5) & 0x80) | (probs[litOff + (s >>> 3)] >>> 4)]
				+ BIT_PRICES[((s << 6) & 0x80) | (probs[litOff + (s >>> 2)] >>> 4)]
				+ BIT_PRICES[((s << 7) & 0x80) | (probs[litOff + (s >>> 1)] >>> 4)];
		}

		let offset = 0x100;
		let m = matchByte << 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + 0x100 + (m & 0x100) + 1] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];
		s <<= 1;
		offset &= ~(m ^ s);

		m <<= 1;
		price += BIT_PRICES[(s & 0x80) | (probs[litOff + offset + (m & offset) + (s >>> 8)] >>> 4)];

		return price;
	}
}

export class LengthEncoder extends LengthCoder {
	/**
	 * The prices are updated after at least
	 * `PRICE_UPDATE_INTERVAL` many lengths
	 * have been encoded with the same posState.
	 */
	private static readonly PRICE_UPDATE_INTERVAL = 32;

	private readonly counters: Int32Array;
	private readonly prices: Int32Array[];
	/** Whether a length was encoded since the last reset. */
	private used = false;

	constructor(probs: Probs, coder: number, pb: number, niceLen: number) {
		super(probs, coder);
		const posStates = 1 << pb;
		this.counters = new Int32Array(posStates);

		// Always allocate at least LOW_SYMBOLS + MID_SYMBOLS because
		// it makes updatePrices slightly simpler. The prices aren't
		// usually needed anyway if niceLen < 18.
		const lenSymbols = Math.max(niceLen - MATCH_LEN_MIN + 1, LOW_SYMBOLS + MID_SYMBOLS);
		this.prices = newPriceArray(posStates, lenSymbols);
	}

	reset(): void {
		// Reset counters to zero to force price update before
		// the prices are needed.
		this.counters.fill(0);
		this.used = false;
	}

	encode(rc: RangeEncoder, len: number, posState: number): void {
		len -= MATCH_LEN_MIN;

		if (len < LOW_SYMBOLS) {
			rc.encodeBit(this.probs, this.coder + LEN_CHOICE, 0);
			rc.encodeBitTree(this.probs, this.coder + LEN_LOW + posState * LOW_SYMBOLS, 3, len);
		} else {
			rc.encodeBit(this.probs, this.coder + LEN_CHOICE, 1);
			len -= LOW_SYMBOLS;

			if (len < MID_SYMBOLS) {
				rc.encodeBit(this.probs, this.coder + LEN_CHOICE2, 0);
				rc.encodeBitTree(this.probs, this.coder + LEN_MID + posState * MID_SYMBOLS, 3, len);
			} else {
				rc.encodeBit(this.probs, this.coder + LEN_CHOICE2, 1);
				rc.encodeBitTree(this.probs, this.coder + LEN_HIGH, 8, len - MID_SYMBOLS);
			}
		}

		--this.counters[posState];
		this.used = true;
	}

	getPrice(len: number, posState: number): number {
		return this.prices[posState][len - MATCH_LEN_MIN];
	}

	getPriceRow(posState: number): Int32Array {
		return this.prices[posState];
	}

	updatePrices(): void {
		for (let posState = 0; posState < this.counters.length; ++posState) {
			if (this.counters[posState] <= 0) {
				this.counters[posState] = LengthEncoder.PRICE_UPDATE_INTERVAL;
				this.updatePosStatePrices(posState);
			}
		}
	}

	private updatePosStatePrices(posState: number): void {
		if (this.used) {
			computeLengthPrices(this.probs, this.coder, posState, this.prices[posState]);
		} else {
			// The model still has its initial probabilities.
			const prices = this.prices[posState];
			prices.set(getInitialPrices().lengthPrices.subarray(0, prices.length));
		}
	}
}

function computeLengthPrices(probs: Probs, coder: number, posState: number, prices: Int32Array): void {
	const choice0Price = getBitPrice(probs[coder + LEN_CHOICE], 0);
	getBitTreePrices(probs, coder + LEN_LOW + posState * LOW_SYMBOLS, 3, choice0Price, prices, 0, LOW_SYMBOLS);

	const choice1Price = getBitPrice(probs[coder + LEN_CHOICE], 1);
	const midPrice = choice1Price + getBitPrice(probs[coder + LEN_CHOICE2], 0);
	getBitTreePrices(probs, coder + LEN_MID + posState * MID_SYMBOLS, 3, midPrice, prices, LOW_SYMBOLS, MID_SYMBOLS);

	const highStart = LOW_SYMBOLS + MID_SYMBOLS;
	const highPrice = choice1Price + getBitPrice(probs[coder + LEN_CHOICE2], 1);
	getBitTreePrices(probs, coder + LEN_HIGH, 8, highPrice, prices, highStart, prices.length - highStart);
}

interface InitialPrices {
	distSlotPrices: Int32Array;
	fullDistPrices: Int32Array;
	alignPrices: Int32Array;
	/** Prices of all lengths, the same for every length coder and position state. */
	lengthPrices: Int32Array;
}

let initialPrices: InitialPrices | undefined;

/**
 * Price tables for models that still have their initial probabilities.
 * They are the same for every encoder, so they are computed once, by the
 * same functions the encoders use, on an array of initial probabilities.
 */
function getInitialPrices(): InitialPrices {
	if (initialPrices === undefined) {
		const probs = new Uint16Array(LITERAL);
		initProbs(probs);

		const distSlotPrices = new Int32Array(DIST_STATES * DIST_SLOTS);
		const fullDistPrices = new Int32Array(DIST_STATES * FULL_DISTANCES);
		computeDistPrices(probs, DIST_SLOTS, distSlotPrices, fullDistPrices);

		const alignPrices = new Int32Array(ALIGN_SIZE);
		computeAlignPrices(probs, alignPrices);

		const lengthPrices = new Int32Array(MATCH_LEN_MAX - MATCH_LEN_MIN + 1);
		computeLengthPrices(probs, MATCH_LEN, 0, lengthPrices);

		initialPrices = { distSlotPrices, fullDistPrices, alignPrices, lengthPrices };
	}

	return initialPrices;
}

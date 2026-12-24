/**
 * The LZMA decoder in AssemblyScript, for input that is in memory from the
 * start. `bun run wasm` compiles it into `src/wasm-decoder-binary.ts`.
 *
 * A port of `src/lzma-decoder.ts` and `src/range-decoder.ts`, which are ported
 * from XZ for Java (0BSD), by Lasse Collin and Igor Pavlov, with the end
 * checks of `src/alone-decoder.ts`.
 *
 * Differences from those files:
 * - The output is one block that also serves as the dictionary, so it never
 *   wraps. `decode` stops when the block is full, and continues after the
 *   caller has made it larger.
 * - The loops over bits that are hard to predict have no branches. They read the
 *   next input byte before they know whether they need it.
 * - Any error returns `FAILED`. The caller decodes the input again with the
 *   TypeScript decoder, which throws the right one.
 */

const STATE: usize = 64; // see save()
export const PROBS: usize = 1024; // uint16, laid out as in lzma-coder.ts
const IS_REP = 192;
const IS_REP0 = 204;
const IS_REP1 = 216;
const IS_REP2 = 228;
const IS_REP0_LONG = 240;
const DIST_SLOT_OFFSET = 432;
const DIST_SPECIAL = 688;
const DIST_ALIGN = 802;
const MATCH_LEN = 818;
const REP_LEN = 1332;
const LITERAL = 1846;

const FAILED = -1;
const DONE = 0;
const OUTPUT_FULL = 1;

/** Bytes that a match can write past its start: 273, rounded up to 8. */
const MATCH_MARGIN: usize = 280;

/**
 * Literals decoded by one call. Engines switch to their optimized code only
 * when a function is called again.
 */
const LITERAL_RUN: usize = 1024;

let range: u32, code: u32, inPos: usize, inEnd: usize;
let outStart: usize, outPos: usize, outLimit: u32, dictSize: u32;
let lc: i32, literalPosMask: i32, posMask: i32, state: i32;
let rep0: u32, rep1: u32, rep2: u32, rep3: u32;
let isKnownSize: bool, allowsEarlyEnd: bool;

function normalize(): void {
	if (range < 0x1000000) {
		range <<= 8;
		code = (code << 8) | <u32> load<u8>(inPos++);
	}
}

function decodeBit(index: i32): bool {
	const p = PROBS + ((<usize> index) << 1), prob: u32 = load<u16>(p);
	normalize();
	const bound = (range >>> 11) * prob;
	if (code < bound) {
		range = bound;
		store<u16>(p, prob + ((2048 - prob) >>> 5));
		return false;
	}
	range -= bound;
	code -= bound;
	store<u16>(p, prob - (prob >>> 5));
	return true;
}

/** Decodes a symbol below `size`, a power of 2. */
function decodeBitTree(offset: i32, size: u32): u32 {
	let r = range, c = code, i = inPos, symbol: u32 = 1;
	do {
		const shift = <u32> clz(r) & 8;
		r <<= shift;
		c = (c << shift) | (<u32> load<u8>(i) & (0 - (shift >>> 3)));
		i += <usize> (shift >>> 3);
		const p = PROBS + ((<usize> (offset + symbol)) << 1), prob: u32 = load<u16>(p), bound = (r >>> 11) * prob;
		const mask: u32 = 0 - <u32> (c >= bound);
		r = bound + ((r - bound - bound) & mask);
		c -= bound & mask;
		store<u16>(p, prob + <u32> (<i32> (2048 - prob - (mask & 2017)) >> 5));
		symbol = (symbol << 1) - mask;
	} while (symbol < size);
	range = r;
	code = c;
	inPos = i;
	return symbol - size;
}

function decodeReverseBitTree(offset: i32, bits: i32): u32 {
	let symbol = 1;
	let result: u32 = 0;
	for (let i = 0; i < bits; ++i) {
		const bit = <i32> decodeBit(offset + symbol);
		symbol = (symbol << 1) | bit;
		result |= bit << i;
	}
	return result;
}

function decodeLength(coder: i32, posState: i32): u32 {
	if (!decodeBit(coder)) return 2 + decodeBitTree(coder + 2 + (posState << 3), 8);
	if (!decodeBit(coder + 1)) return 10 + decodeBitTree(coder + 130 + (posState << 3), 8);
	return 18 + decodeBitTree(coder + 258, 256);
}

/**
 * Decodes literals up to `end`, up to the next match, or `LITERAL_RUN` of
 * them. Returns true if a match follows.
 */
function decodeLiterals(end: usize): bool {
	const first = outStart, delta = <usize> rep0 + 1, stop = min(end, outPos + LITERAL_RUN), last = inEnd;
	const pm = posMask, lm = literalPosMask, c0 = lc;
	let o = outPos, s = state, r = range, c = code, i = inPos, isMatch = false;
	let prev: u32 = o == first ? 0 : load<u8>(o - 1);
	while (o < stop && i <= last) {
		const pos = <i32> (o - first);
		if (r < 0x1000000) {
			r <<= 8;
			c = (c << 8) | <u32> load<u8>(i++);
		}
		const m = PROBS + ((<usize> ((s << 4) + (pos & pm))) << 1), matchProb: u32 = load<u16>(m), matchBound = (r >>> 11) * matchProb;
		if (c >= matchBound) {
			r -= matchBound;
			c -= matchBound;
			store<u16>(m, matchProb - (matchProb >>> 5));
			isMatch = true;
			break;
		}
		r = matchBound;
		store<u16>(m, matchProb + ((2048 - matchProb) >>> 5));

		const probs = PROBS + ((<usize> (LITERAL + 0x300 * (((pos & lm) << c0) + <i32> (prev >>> (8 - c0))))) << 1);
		let symbol: u32 = 1;
		if (s >= 7) {
			let matchByte: u32 = load<u8>(o - delta);
			do {
				matchByte <<= 1;
				const matchBit = matchByte & 0x100;
				if (r < 0x1000000) {
					r <<= 8;
					c = (c << 8) | <u32> load<u8>(i++);
				}
				const p = probs + ((<usize> (0x100 + matchBit + symbol)) << 1), prob: u32 = load<u16>(p), bound = (r >>> 11) * prob;
				if (c < bound) {
					r = bound;
					store<u16>(p, prob + ((2048 - prob) >>> 5));
					symbol <<= 1;
					if (matchBit != 0) break;
				}
				else {
					r -= bound;
					c -= bound;
					store<u16>(p, prob - (prob >>> 5));
					symbol = (symbol << 1) | 1;
					if (matchBit == 0) break;
				}
			} while (symbol < 0x100);
		}
		while (symbol < 0x100) {
			const shift = <u32> clz(r) & 8;
			r <<= shift;
			c = (c << shift) | (<u32> load<u8>(i) & (0 - (shift >>> 3)));
			i += <usize> (shift >>> 3);
			const p = probs + ((<usize> symbol) << 1), prob: u32 = load<u16>(p), bound = (r >>> 11) * prob;
			const one = c >= bound;
			r = select<u32>(r - bound, bound, one);
			c = select<u32>(c - bound, c, one);
			store<u16>(p, prob + <u32> (<i32> (select<u32>(31, 2048, one) - prob) >> 5));
			symbol = (symbol << 1) + <u32> one;
		}
		prev = symbol & 0xFF;
		store<u8>(o++, prev);
		s = s <= 3 ? 0 : s <= 9 ? s - 3 : s - 6;
	}
	outPos = o;
	state = s;
	range = r;
	code = c;
	inPos = i;
	return isMatch;
}

/** Decodes a match after the bit that announces it. Returns its length; its distance is in `rep0`. */
function decodeMatch(): u32 {
	const posState = <i32> (outPos - outStart) & posMask, s = state, isLiteralState = s < 7;
	if (decodeBit(IS_REP + s)) {
		if (!decodeBit(IS_REP0 + s)) {
			if (!decodeBit(IS_REP0_LONG + (s << 4) + posState)) {
				state = isLiteralState ? 9 : 11;
				return 1;
			}
		}
		else {
			let dist = rep1;
			if (decodeBit(IS_REP1 + s)) {
				dist = rep2;
				if (decodeBit(IS_REP2 + s)) {
					dist = rep3;
					rep3 = rep2;
				}
				rep2 = rep1;
			}
			rep1 = rep0;
			rep0 = dist;
		}
		state = isLiteralState ? 8 : 11;
		return decodeLength(REP_LEN, posState);
	}
	rep3 = rep2;
	rep2 = rep1;
	rep1 = rep0;
	state = isLiteralState ? 7 : 10;
	const len = decodeLength(MATCH_LEN, posState), slot = decodeBitTree(DIST_SLOT_OFFSET + (<i32> min<u32>(len - 2, 3) << 6), 64);
	if (slot < 4) {
		rep0 = slot;
		return len;
	}
	let bits = <i32> (slot >>> 1) - 1;
	let dist: u32 = (2 | (slot & 1)) << bits;
	if (slot < 14) dist += decodeReverseBitTree(DIST_SPECIAL + <i32> (dist - slot) - 1, bits);
	else {
		let direct: u32 = 0;
		bits -= 4;
		do {
			normalize();
			range >>>= 1;
			// Not `code >= range`: corrupted data can bring `code` far above `range`.
			const mask: u32 = ((code - range) >>> 31) - 1;
			code -= range & mask;
			direct = (direct << 1) - mask;
		} while (--bits != 0);
		dist += (direct << 4) + decodeReverseBitTree(DIST_ALIGN, 4);
	}
	rep0 = dist;
	return len;
}

/**
 * Copies a match 8 bytes at a time, up to 10 bytes too many. At a distance below
 * 8, only that many bytes of a copy are right, but then the distance doubles.
 */
function repeat(len: u32): void {
	const end = outPos + <usize> len;
	let o = outPos, delta = <usize> rep0 + 1;
	while (delta < 8) {
		store<u64>(o, load<u64>(o - delta));
		o += delta;
		delta += delta;
	}
	while (o < end) {
		store<u64>(o, load<u64>(o - delta));
		o += 8;
	}
	outPos = end;
}

/** The range coder has to be finished here, as in `AloneDecoder`. */
function finish(): i32 {
	normalize();
	return code == 0 && inPos <= inEnd ? DONE : FAILED;
}

/** Starts a stream. `size` is ignored unless `known`; `dict` is a uint32. */
export function start(input: usize, inputEnd: usize, output: usize, size: u32, known: i32, earlyEnd: i32, dict: u32, literalContextBits: i32, literalPosBits: i32, posBits: i32): i32 {
	const count = LITERAL + (0x300 << (literalContextBits + literalPosBits));
	for (let p: usize = PROBS, end = p + ((<usize> count) << 1); p < end; p += 4) store<u32>(p, 0x04000400);
	inPos = input + 5;
	inEnd = inputEnd;
	if (inPos > inEnd || load<u8>(input) != 0) return FAILED;
	range = 0xFFFFFFFF;
	code = bswap(load<u32>(input, 1));
	if (code == range) return FAILED;
	outStart = output;
	outPos = output;
	isKnownSize = known != 0;
	outLimit = known != 0 ? size : 0xFFFFFFFF;
	allowsEarlyEnd = earlyEnd != 0;
	dictSize = dict;
	lc = literalContextBits;
	literalPosMask = (1 << literalPosBits) - 1;
	posMask = (1 << posBits) - 1;
	state = 0;
	rep0 = 0;
	rep1 = 0;
	rep2 = 0;
	rep3 = 0;
	return DONE;
}

/**
 * Decodes until the stream ends, or the output might not fit below `outputEnd`.
 * That is `MATCH_MARGIN` bytes early, so more space than that is needed.
 */
export function decode(outputEnd: usize): i32 {
	const full = outputEnd - MATCH_MARGIN;
	const end = isKnownSize ? min(full, outStart + <usize> outLimit) : full;
	while (true) {
		if (inPos > inEnd) return FAILED;
		if (outPos >= end) {
			if (!isKnownSize || <u32> (outPos - outStart) != outLimit) return OUTPUT_FULL;
			normalize();
			if (code == 0) return inPos <= inEnd ? DONE : FAILED;
			// Only an end marker can follow.
			if (!decodeBit((state << 4) + (<i32> (outPos - outStart) & posMask))) return FAILED;
			decodeMatch();
			return rep0 == 0xFFFFFFFF ? finish() : FAILED;
		}
		if (!decodeLiterals(end)) continue;
		const len = decodeMatch(), size = <u32> (outPos - outStart);
		if (rep0 >= min(size, dictSize)) {
			return rep0 == 0xFFFFFFFF && (!isKnownSize || allowsEarlyEnd) ? finish() : FAILED;
		}
		if (len > outLimit - size) return FAILED;
		repeat(len);
	}
}

export function getOutputSize(): i32 {
	return <i32> (outPos - outStart);
}

/** Writes the state to memory, so that a copy of the memory in another instance can continue. */
export function save(): void {
	store<u32>(STATE, range);
	store<u32>(STATE, code, 4);
	store<u32>(STATE, inPos, 8);
	store<u32>(STATE, inEnd, 12);
	store<u32>(STATE, outStart, 16);
	store<u32>(STATE, outPos, 20);
	store<u32>(STATE, outLimit, 24);
	store<u32>(STATE, dictSize, 28);
	store<u32>(STATE, lc, 32);
	store<u32>(STATE, literalPosMask, 36);
	store<u32>(STATE, posMask, 40);
	store<u32>(STATE, state, 44);
	store<u32>(STATE, rep0, 48);
	store<u32>(STATE, rep1, 52);
	store<u32>(STATE, rep2, 56);
	store<u32>(STATE, rep3, 60);
	store<u32>(STATE, isKnownSize, 64);
	store<u32>(STATE, allowsEarlyEnd, 68);
}

export function restore(): void {
	range = load<u32>(STATE);
	code = load<u32>(STATE, 4);
	inPos = load<u32>(STATE, 8);
	inEnd = load<u32>(STATE, 12);
	outStart = load<u32>(STATE, 16);
	outPos = load<u32>(STATE, 20);
	outLimit = load<u32>(STATE, 24);
	dictSize = load<u32>(STATE, 28);
	lc = load<i32>(STATE, 32);
	literalPosMask = load<i32>(STATE, 36);
	posMask = load<i32>(STATE, 40);
	state = load<i32>(STATE, 44);
	rep0 = load<u32>(STATE, 48);
	rep1 = load<u32>(STATE, 52);
	rep2 = load<u32>(STATE, 56);
	rep3 = load<u32>(STATE, 60);
	isKnownSize = load<u32>(STATE, 64) != 0;
	allowsEarlyEnd = load<u32>(STATE, 68) != 0;
}

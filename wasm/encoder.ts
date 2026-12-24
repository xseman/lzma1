/**
 * The LZMA encoder in AssemblyScript, for input that is in memory from the
 * start. `bun run wasm` compiles it
 * into `src/wasm-encoder-binary.ts`.
 *
 * A port of `src/bt4.ts`, `src/hc4.ts`, `src/hash234.ts`, `src/lzma-encoder.ts`,
 * `src/lzma-encoder-fast.ts`, `src/lzma-encoder-normal.ts` and
 * `src/range-encoder.ts`, with their function names where one matches. They are ported from XZ for Java (0BSD),
 * by Lasse Collin and Igor Pavlov.
 *
 * Differences from those files:
 * - The input is one block, so the window never moves and nothing is pending.
 * - Positions aren't normalized. The caller clears the tables instead.
 * - Tables are at fixed addresses, listed below. The dictionary-sized ones,
 *   the input and the output follow `FIXED_END`, where the caller puts them.
 */

const PROBS: usize = 4096; // uint16, laid out as in lzma-coder.ts
const BIT_PRICES: usize = 33024;
const NODE_PRICES: usize = 34048;
const MATCH_LEN_PRICES: usize = 35072;
const REP_LEN_PRICES: usize = 52480;
const LEN_COUNTERS: usize = 69888; // match counters, then rep counters
const DIST_SLOT_PRICES: usize = 70016;
const FULL_DIST_PRICES: usize = 71040;
const ALIGN_PRICES: usize = 73088;
const MATCH_LENS: usize = 73152;
const MATCH_DISTS: usize = 74256;
const OPTS: usize = 75392; // see optAt()
const OPT_SIZE: usize = 40;
const CRC32_TABLE: usize = 239232;
export const FIXED_END: i32 = 240640;
const INFINITY_PRICE = 1 << 30;
const PREV1_IS_LITERAL = 1 << 16;
const HAS_PREV2 = 1 << 17;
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

let hash2Table: usize, hash3Table: usize, hash4Table: usize, tree: usize, buf: usize, out: usize, outStart: usize;
let niceLen: i32, depthLimit: i32, cyclicSize: i32, hash4Mask: i32, lc: i32, literalPosMask: i32, posMask: i32, inputSize: i32, distSlotPricesSize: i32, lenSymbols: i32;
let readPos: i32, lzPos: i32, cyclicPos: i32, readAhead: i32, back: i32, state: i32, rep0: i32, rep1: i32, rep2: i32, rep3: i32;
let optCur: i32, optEnd: i32, matchCount: i32, distPriceCount: i32, alignPriceCount: i32, delta2Found: i32, delta3Found: i32;
let low: u32, range: u32;
let isFast: bool, isHc4: bool;

// ---- range coder

/** Adds a carry to the bytes written before `end`. */
function carry(end: usize): void {
	let p = end - 1;
	while (load<u8>(p) == 0xFF) {
		store<u8>(p, 0);
		--p;
	}
	store<u8>(p, load<u8>(p) + 1);
}

function normalize(): void {
	if (range < 0x1000000) {
		store<u8>(out++, low >>> 24);
		low <<= 8;
		range <<= 8;
	}
}

function encodeBit(idx: i32, b: i32): void {
	const p = PROBS + ((<usize> idx) << 1), prob: u32 = load<u16>(p), bound = (range >>> 11) * prob;
	if (b == 0) {
		range = bound;
		store<u16>(p, prob + ((2048 - prob) >>> 5));
	}
	else {
		low += bound;
		if (low < bound) carry(out);
		range -= bound;
		store<u16>(p, prob - (prob >>> 5));
	}
	normalize();
}

function encodeBitTree(off: u32, bits: i32, sym: u32): void {
	let i: u32 = 1, r = range, l = low, o = out;
	do {
		const mask: u32 = 0 - ((sym >>> --bits) & 1);
		const p = PROBS + ((<usize> (off + i)) << 1);
		i = (i << 1) - mask;
		const prob: u32 = load<u16>(p), bound = (r >>> 11) * prob, add = bound & mask;
		store<u16>(p, prob - (<u32> (<i32> (prob + (~mask & <u32> -2017)) >> 5)));
		r = bound + ((r - bound - bound) & mask);
		l += add;
		if (l < add) carry(o);
		const shift = <u32> clz(r) & 8;
		store<u8>(o, l >>> 24);
		o += <usize> (shift >>> 3);
		l <<= shift;
		r <<= shift;
	} while (bits != 0);
	range = r;
	low = l;
	out = o;
}

function encodeReverseBitTree(off: u32, bits: i32, sym: u32): void {
	let i: u32 = 1, r = range, l = low, o = out;
	do {
		const mask: u32 = 0 - (sym & 1);
		sym >>>= 1;
		const p = PROBS + ((<usize> (off + i)) << 1);
		i = (i << 1) - mask;
		const prob: u32 = load<u16>(p), bound = (r >>> 11) * prob, add = bound & mask;
		store<u16>(p, prob - (<u32> (<i32> (prob + (~mask & <u32> -2017)) >> 5)));
		r = bound + ((r - bound - bound) & mask);
		l += add;
		if (l < add) carry(o);
		const shift = <u32> clz(r) & 8;
		store<u8>(o, l >>> 24);
		o += <usize> (shift >>> 3);
		l <<= shift;
		r <<= shift;
	} while (--bits != 0);
	range = r;
	low = l;
	out = o;
}

function encodeDirectBits(v: i32, c: i32): void {
	do {
		range >>>= 1;
		if ((v >>> --c) & 1) {
			low += range;
			if (low < range) carry(out);
		}
		normalize();
	} while (c != 0);
}

// ---- prices

function probIndex(idx: i32): i32 {
	return load<u16>(PROBS + ((<usize> idx) << 1)) >>> 4;
}

function getBit0Price(idx: i32): i32 {
	return load<i32>(BIT_PRICES + ((<usize> probIndex(idx)) << 2));
}

function getBit1Price(idx: i32): i32 {
	return load<i32>(BIT_PRICES + 512 + ((<usize> probIndex(idx)) << 2));
}

function getBitPrice(idx: i32, b7: i32): i32 {
	return load<i32>(BIT_PRICES + ((<usize> (b7 | probIndex(idx))) << 2));
}

function initTables(): void {
	for (let i = 8; i < 2048; i += 16) {
		let w: u32 = i, bc = 0;
		for (let j = 0; j < 4; ++j) {
			w *= w;
			bc <<= 1;
			while ((w & 0xFFFF0000) != 0) {
				w >>>= 1;
				++bc;
			}
		}
		const v = (11 << 4) - 15 - bc;
		const k: usize = i >> 4;
		store<i32>(BIT_PRICES + (k << 2), v);
		store<i32>(BIT_PRICES + ((255 - k) << 2), v);
	}
	for (let i: u32 = 0; i < 256; ++i) {
		let c = i;
		for (let j = 0; j < 8; ++j) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
		store<u32>(CRC32_TABLE + ((<usize> i) << 2), c);
	}
}

function getBitTreePrices(off: i32, bits: i32, base: i32, dst: usize, count: i32): void {
	if (count <= 0) return;
	const last = (1 << bits) + count - 1;
	store<i32>(NODE_PRICES + 4, base);
	for (let d = 1; d < bits; ++d) {
		const e = last >>> (bits - d);
		for (let k = 1 << d; k <= e; ++k) {
			const q = k >>> 1;
			store<i32>(NODE_PRICES + ((<usize> k) << 2), load<i32>(NODE_PRICES + ((<usize> q) << 2)) + getBitPrice(off + q, (k & 1) << 7));
		}
	}
	for (let s = 0; s < count; ++s) {
		const q = ((1 << bits) + s) >>> 1;
		store<i32>(dst + ((<usize> s) << 2), load<i32>(NODE_PRICES + ((<usize> q) << 2)) + getBitPrice(off + q, (s & 1) << 7));
	}
}

function getReverseBitTreePrice(off: i32, bits: i32, sym: i32): i32 {
	let p = 0, i = 1;
	sym |= 1 << bits;
	do {
		const b = sym & 1;
		sym >>>= 1;
		p += getBitPrice(off + i, b << 7);
		i = (i << 1) | b;
	} while (sym != 1);
	return p;
}

function updateDistPrices(): void {
	for (let s = 0; s < 4; ++s) {
		const row = DIST_SLOT_PRICES + ((<usize> s) << 8), full = FULL_DIST_PRICES + ((<usize> s) << 9);
		getBitTreePrices(DIST_SLOT_OFFSET + (s << 6), 6, 0, row, distSlotPricesSize);
		for (let k = 14; k < distSlotPricesSize; ++k) {
			const a = row + ((<usize> k) << 2);
			store<i32>(a, load<i32>(a) + (((k >>> 1) - 5) << 4));
		}
		for (let d = 0; d < 4; ++d) store<i32>(full + ((<usize> d) << 2), load<i32>(row + ((<usize> d) << 2)));
	}
	let dist = 4;
	for (let k = 4; k < 14; ++k) {
		const fb = (k >>> 1) - 1, base = (2 | (k & 1)) << fb;
		for (let i = 0; i < 1 << fb; ++i) {
			const p = getReverseBitTreePrice(DIST_SPECIAL + base - k - 1, fb, dist - base);
			for (let s = 0; s < 4; ++s) store<i32>(FULL_DIST_PRICES + ((<usize> ((s << 7) + dist)) << 2), load<i32>(DIST_SLOT_PRICES + ((<usize> ((s << 6) + k)) << 2)) + p);
			++dist;
		}
	}
}

function updateLenPrices(coder: i32, posState: i32, dst: usize): void {
	const c1 = getBit1Price(coder);
	getBitTreePrices(coder + 2 + (posState << 3), 3, getBit0Price(coder), dst, 8);
	getBitTreePrices(coder + 130 + (posState << 3), 3, c1 + getBit0Price(coder + 1), dst + 32, 8);
	getBitTreePrices(coder + 258, 8, c1 + getBit1Price(coder + 1), dst + 64, lenSymbols - 16);
}

function updatePrices(): void {
	if (distPriceCount <= 0) {
		distPriceCount = 128;
		updateDistPrices();
	}
	if (alignPriceCount <= 0) {
		alignPriceCount = 16;
		for (let i = 0; i < 16; ++i) store<i32>(ALIGN_PRICES + ((<usize> i) << 2), getReverseBitTreePrice(DIST_ALIGN, 4, i));
	}
	for (let s = 0; s <= posMask; ++s) {
		const a = LEN_COUNTERS + ((<usize> s) << 2);
		if (load<i32>(a) <= 0) {
			store<i32>(a, 32);
			updateLenPrices(MATCH_LEN, s, MATCH_LEN_PRICES + (<usize> s) * 1088);
		}
		if (load<i32>(a, 64) <= 0) {
			store<i32>(a, 32, 64);
			updateLenPrices(REP_LEN, s, REP_LEN_PRICES + (<usize> s) * 1088);
		}
	}
}

function getLiteralOffset(prev: i32, pos: i32): i32 {
	return LITERAL + 0x300 * ((prev >> (8 - lc)) + ((pos & literalPosMask) << lc));
}

function getLiteralPrice(cur: i32, matchByte: i32, prev: i32, pos: i32, optState: i32): i32 {
	let price = getBit0Price((optState << 4) + (pos & posMask));
	const optAt = getLiteralOffset(prev, pos);
	let s = cur | 0x100;
	if (optState < 7) {
		return price + getBitPrice(optAt + 1, s & 0x80) + getBitPrice(optAt + (s >>> 7), (s << 1) & 0x80) + getBitPrice(optAt + (s >>> 6), (s << 2) & 0x80) + getBitPrice(optAt + (s >>> 5), (s << 3) & 0x80)
			+ getBitPrice(optAt + (s >>> 4), (s << 4) & 0x80) + getBitPrice(optAt + (s >>> 3), (s << 5) & 0x80) + getBitPrice(optAt + (s >>> 2), (s << 6) & 0x80) + getBitPrice(optAt + (s >>> 1), (s << 7) & 0x80);
	}
	let off = 0x100;
	do {
		matchByte <<= 1;
		price += getBitPrice(optAt + off + (matchByte & off) + (s >>> 8), s & 0x80);
		s <<= 1;
		off &= ~(matchByte ^ s);
	} while (s < 0x10000);
	return price;
}

function getLongRepPrice(any: i32, r: i32, optState: i32, posState: i32): i32 {
	if (r == 0) return any + getBit0Price(IS_REP0 + optState) + getBit1Price(IS_REP0_LONG + (optState << 4) + posState);
	any += getBit1Price(IS_REP0 + optState);
	if (r == 1) return any + getBit0Price(IS_REP1 + optState);
	return any + getBit1Price(IS_REP1 + optState) + getBitPrice(IS_REP2 + optState, (r - 2) << 7);
}

function getLongRep0AndLenPrice(len: i32, optState: i32, posState: i32): i32 {
	return getBit1Price((optState << 4) + posState) + getBit1Price(IS_REP + optState) + getLongRepPrice(0, 0, optState, posState) + load<i32>(REP_LEN_PRICES + (<usize> posState) * 1088 + ((<usize> (len - 2)) << 2));
}

function getDistPrice(ds: i32, d: i32): i32 {
	if (<u32> d < 128) return load<i32>(FULL_DIST_PRICES + ((<usize> ((ds << 7) + d)) << 2));
	const i = 31 - clz(d), sl = (i << 1) + ((d >>> (i - 1)) & 1);
	return load<i32>(DIST_SLOT_PRICES + ((<usize> ((ds << 6) + sl)) << 2)) + load<i32>(ALIGN_PRICES + ((<usize> (d & 15)) << 2));
}

function stateAfterLiteral(s: i32): i32 {
	return s <= 3 ? 0 : s <= 9 ? s - 3 : s - 6;
}

function stateAfterMatch(s: i32): i32 {
	return s < 7 ? 7 : 10;
}

function stateAfterLongRep(s: i32): i32 {
	return s < 7 ? 8 : 11;
}

function stateAfterShortRep(s: i32): i32 {
	return s < 7 ? 9 : 11;
}

// ---- match finder

/** Returns the address where a match ends, comparing eight bytes at a time. */
function extendMatch(i: usize, delta: usize, end: usize): usize {
	while (i + 8 <= end) {
		const x = load<u64>(i) ^ load<u64>(i - delta);
		if (x != 0) return i + <usize> (ctz(x) >> 3);
		i += 8;
	}
	while (i < end && load<u8>(i) == load<u8>(i - delta)) ++i;
	return i;
}

function updateHashes(p: usize, lzPosNow: i32, both: bool): i32 {
	let t: i32 = load<i32>(CRC32_TABLE + ((<usize> load<u8>(p)) << 2)) ^ <i32> load<u8>(p, 1);
	const q2 = hash2Table + ((<usize> (t & 1023)) << 2);
	t ^= <i32> load<u8>(p, 2) << 8;
	const q3 = hash3Table + ((<usize> (t & 65535)) << 2);
	t ^= load<i32>(CRC32_TABLE + ((<usize> load<u8>(p, 3)) << 2)) << 5;
	const q4 = hash4Table + ((<usize> (t & hash4Mask)) << 2);
	if (both) {
		delta2Found = lzPosNow - load<i32>(q2);
		delta3Found = lzPosNow - load<i32>(q3);
	}
	const m = load<i32>(q4);
	store<i32>(q2, lzPosNow);
	store<i32>(q3, lzPosNow);
	store<i32>(q4, lzPosNow);
	return m;
}

/**
 * Inserts a position into the tree. With `collect` it also stores matches
 * longer than `best` and returns their number (`BT4.getMatches`); without, it
 * is `BT4.updateTree`.
 */
function walkTree(p: usize, limit: i32, niceLimit: i32, best: i32, count: i32, match: i32, lzPosNow: i32, cyclicPosNow: i32, collect: bool): i32 {
	const end = p + <usize> limit, cy = cyclicSize, tr = tree;
	let depth = depthLimit, ptr1: usize = tr + ((<usize> cyclicPosNow) << 3), ptr0: usize = ptr1 + 4, len0 = 0, len1 = 0;
	while (true) {
		const delta = lzPosNow - match;
		if (depth-- == 0 || delta >= cy) {
			store<i32>(ptr0, 0);
			store<i32>(ptr1, 0);
			return count;
		}
		const pair: usize = tr + ((<usize> (cyclicPosNow - delta + (delta > cyclicPosNow ? cy : 0))) << 3);
		let len = len0 < len1 ? len0 : len1, i: usize = p + <usize> len;
		if (load<u8>(i - <usize> delta) == load<u8>(i)) {
			i = extendMatch(i + 1, <usize> delta, end);
			len = <i32> (i - p);
			if (collect) {
				if (len > best) {
					best = len;
					store<i32>(MATCH_LENS + ((<usize> count) << 2), len);
					store<i32>(MATCH_DISTS + ((<usize> count) << 2), delta - 1);
					++count;
					if (len >= niceLimit) {
						store<i32>(ptr1, load<i32>(pair));
						store<i32>(ptr0, load<i32>(pair, 4));
						return count;
					}
				}
			} else if (len == niceLimit) {
				store<i32>(ptr1, load<i32>(pair));
				store<i32>(ptr0, load<i32>(pair, 4));
				return 0;
			}
		}
		if (load<u8>(i - <usize> delta) < load<u8>(i)) {
			store<i32>(ptr1, match);
			ptr1 = pair + 4;
			match = load<i32>(ptr1);
			len1 = len;
		}
		else {
			store<i32>(ptr0, match);
			ptr0 = pair;
			match = load<i32>(ptr0);
			len0 = len;
		}
	}
}

/**
 * The chain search of `HC4.getMatches`; the chain is in `tree`. Stores the
 * matches longer than `best` and returns the number of matches.
 */
function searchChain(p: usize, limit: i32, niceLimit: i32, best: i32, count: i32, match: i32, lzPosNow: i32, cyclicPosNow: i32): i32 {
	const end = p + <usize> limit, cy = cyclicSize, chain = tree, b0 = load<u8>(p);
	let depth = depthLimit, bBest = load<u8>(p + <usize> best);
	while (true) {
		const delta = lzPosNow - match;
		if (depth-- == 0 || delta >= cy) return count;
		match = load<i32>(chain + ((<usize> (cyclicPosNow - delta + (delta > cyclicPosNow ? cy : 0))) << 2));
		const q = p - <usize> delta;
		if (load<u8>(q + <usize> best) == bBest && load<u8>(q) == b0) {
			const len = <i32> (extendMatch(p + 1, <usize> delta, end) - p);
			if (len > best) {
				best = len;
				store<i32>(MATCH_LENS + ((<usize> count) << 2), len);
				store<i32>(MATCH_DISTS + ((<usize> count) << 2), delta - 1);
				++count;
				if (len >= niceLimit) return count;
				bBest = load<u8>(p + <usize> best);
			}
		}
	}
}

function getMatches(): void {
	++readAhead;
	++readPos;
	const avail = inputSize - readPos;
	matchCount = 0;
	if (avail < 4) return;
	++lzPos;
	if (++cyclicPos == cyclicSize) cyclicPos = 0;
	const p = buf + <usize> readPos, limit = min(273, avail), niceLimit = min(niceLen, avail), match = updateHashes(p, lzPos, true);
	if (isHc4) store<i32>(tree + ((<usize> cyclicPos) << 2), match);
	let delta2 = delta2Found;
	const delta3 = delta3Found;
	let best = 0, count = 0;
	const b0 = load<u8>(p);
	if (delta2 < cyclicSize && load<u8>(p - <usize> delta2) == b0) {
		best = 2;
		store<i32>(MATCH_LENS, 2);
		store<i32>(MATCH_DISTS, delta2 - 1);
		count = 1;
	}
	if (delta2 != delta3 && delta3 < cyclicSize && load<u8>(p - <usize> delta3) == b0) {
		best = 3;
		store<i32>(MATCH_DISTS + ((<usize> count) << 2), delta3 - 1);
		++count;
		delta2 = delta3;
	}
	if (count > 0) {
		best = <i32> (extendMatch(p + <usize> best, <usize> delta2, p + <usize> limit) - p);
		store<i32>(MATCH_LENS + ((<usize> (count - 1)) << 2), best);
		if (best >= niceLimit) {
			if (!isHc4) insertPosition(p, niceLimit, match);
			matchCount = count;
			return;
		}
	}
	matchCount = isHc4
		? searchChain(p, limit, niceLimit, max(best, 3), count, match, lzPos, cyclicPos)
		: walkTree(p, limit, niceLimit, max(best, 3), count, match, lzPos, cyclicPos, true);
}

function insertPosition(p: usize, niceLimit: i32, match: i32): void {
	walkTree(p, niceLimit, niceLimit, 0, 0, match, lzPos, cyclicPos, false);
}

function skip(len: i32): void {
	readAhead += len;
	while (len-- > 0) {
		++readPos;
		const avail = inputSize - readPos;
		if (avail < 4) continue;
		++lzPos;
		if (++cyclicPos == cyclicSize) cyclicPos = 0;
		const p = buf + <usize> readPos;
		const match = updateHashes(p, lzPos, false);
		if (isHc4) store<i32>(tree + ((<usize> cyclicPos) << 2), match);
		else insertPosition(p, min(niceLen, avail), match);
	}
}

// ---- optimum search

/**
 * Address of a position's optimum: int32 fields price (0), optPrev (4),
 * backPrev (8), optPrev2 (12), backPrev2 (16), state (20) and reps (24-39).
 */
function optAt(i: i32): usize {
	return OPTS + (<usize> i) * OPT_SIZE;
}

function setOpt(q: usize, price: i32, prev: i32, bk: i32): void {
	store<i32>(q, price);
	store<i32>(q, prev, 4);
	store<i32>(q, bk, 8);
}

function extendOpts(i: i32): void {
	while (optEnd < i) store<i32>(optAt(++optEnd), INFINITY_PRICE);
}

function convertOpts(): i32 {
	let cur = optCur;
	optEnd = cur;
	let link = load<i32>(optAt(cur), 4);
	do {
		const c = optAt(cur);
		let prev = link & 0xFFFF;
		if (link & PREV1_IS_LITERAL) {
			store<i32>(optAt(prev), cur, 4);
			store<i32>(optAt(prev), -1, 8);
			cur = prev--;
			if (link & HAS_PREV2) {
				store<i32>(optAt(prev), prev + 1, 4);
				store<i32>(optAt(prev), load<i32>(c, 16), 8);
				cur = prev;
				prev = load<i32>(c, 12);
			}
		}
		link = load<i32>(optAt(prev), 4);
		store<i32>(optAt(prev), cur, 4);
		cur = prev;
	} while (cur > 0);
	cur = load<i32>(OPTS, 4);
	optCur = cur;
	back = load<i32>(optAt(cur), 8);
	return cur;
}

function priceLiteralRep0(p: usize, pos: i32, st1: i32, bk: i32, len: i32, delta: usize, limit: i32, base: i32): void {
	const off = p + <usize> len + 1, len2 = <i32> (extendMatch(off + 2, delta, off + <usize> limit) - off);
	const price = base + getLiteralPrice(load<u8>(p + <usize> len), load<u8>(p), load<u8>(p + <usize> len - 1), pos + len, st1) + getLongRep0AndLenPrice(len2, stateAfterLiteral(st1), (pos + len + 1) & posMask);
	const i = optCur + len + 1 + len2;
	extendOpts(i);
	const q = optAt(i);
	if (price < load<i32>(q)) {
		setOpt(q, price, (optCur + len + 1) | PREV1_IS_LITERAL | HAS_PREV2, 0);
		store<i32>(q, optCur, 12);
		store<i32>(q, bk, 16);
	}
}

function updateOptStateAndReps(c: usize): i32 {
	const link = load<i32>(c, 4);
	let prev = link & 0xFFFF, optState: i32;
	const p2 = (link & HAS_PREV2) != 0;
	if (link & PREV1_IS_LITERAL) {
		--prev;
		if (p2) {
			optState = load<i32>(optAt(load<i32>(c, 12)), 20);
			optState = load<i32>(c, 16) < 4 ? stateAfterLongRep(optState) : stateAfterMatch(optState);
		} else optState = load<i32>(optAt(prev), 20);
		optState = stateAfterLiteral(optState);
	} else optState = load<i32>(optAt(prev), 20);
	if (prev == optCur - 1) {
		optState = load<i32>(c, 8) == 0 ? stateAfterShortRep(optState) : stateAfterLiteral(optState);
		store<i32>(c, optState, 20);
		const q = optAt(prev);
		store<u64>(c, load<u64>(q, 24), 24);
		store<u64>(c, load<u64>(q, 32), 32);
	} else {
		let bk: i32;
		if (p2) {
			prev = load<i32>(c, 12);
			bk = load<i32>(c, 16);
			optState = stateAfterLongRep(optState);
		} else {
			bk = load<i32>(c, 8);
			optState = bk < 4 ? stateAfterLongRep(optState) : stateAfterMatch(optState);
		}
		store<i32>(c, optState, 20);
		const q = optAt(prev), r0 = load<i32>(q, 24), r1 = load<i32>(q, 28), r2 = load<i32>(q, 32), r3 = load<i32>(q, 36);
		if (bk == 0) {
			store<i32>(c, r0, 24);
			store<i32>(c, r1, 28);
			store<i32>(c, r2, 32);
			store<i32>(c, r3, 36);
		}
		else if (bk == 1) {
			store<i32>(c, r1, 24);
			store<i32>(c, r0, 28);
			store<i32>(c, r2, 32);
			store<i32>(c, r3, 36);
		}
		else {
			store<i32>(c, bk == 2 ? r2 : bk == 3 ? r3 : bk - 4, 24);
			store<i32>(c, r0, 28);
			store<i32>(c, r1, 32);
			store<i32>(c, bk == 2 ? r3 : r2, 36);
		}
	}
	return optState;
}

function calc1BytePrices(c: usize, p: usize, pos: i32, posState: i32, avail: i32, anyRep: i32, optState: i32): void {
	let nextIsByte = false;
	const cur = load<i32>(c), r0 = load<i32>(c, 24), delta: usize = <usize> (r0 + 1), curByte: i32 = load<u8>(p), matchByte: i32 = load<u8>(p - delta), q = c + OPT_SIZE;
	let lit = 0;
	if (cur + getBit0Price((optState << 4) + posState) < load<i32>(q)) {
		lit = cur + getLiteralPrice(curByte, matchByte, load<u8>(p - 1), pos, optState);
		if (lit < load<i32>(q)) {
			setOpt(q, lit, optCur, -1);
			nextIsByte = true;
		}
	}
	if (matchByte == curByte && ((load<i32>(q, 4) & 0xFFFF) == optCur || load<i32>(q, 8) != 0)) {
		const s = anyRep + getBit0Price(IS_REP0 + optState) + getBit0Price(IS_REP0_LONG + (optState << 4) + posState);
		if (s <= load<i32>(q)) {
			setOpt(q, s, optCur, 0);
			nextIsByte = true;
		}
	}
	if (!nextIsByte && matchByte != curByte && avail > 2 && load<u16>(p + 1) == load<u16>(p + 1 - delta)) {
		const len = <i32> (extendMatch(p + 3, delta, p + 1 + <usize> min(niceLen, avail - 1)) - p - 1);
		if (lit == 0) lit = cur + getLiteralPrice(curByte, matchByte, load<u8>(p - 1), pos, optState);
		const price = lit + getLongRep0AndLenPrice(len, stateAfterLiteral(optState), (pos + 1) & posMask), i = optCur + 1 + len;
		extendOpts(i);
		const t = optAt(i);
		if (price < load<i32>(t)) setOpt(t, price, (optCur + 1) | PREV1_IS_LITERAL, 0);
	}
}

function calcLongRepPrices(c: usize, p: usize, pos: i32, posState: i32, avail: i32, anyRep: i32, optState: i32): i32 {
	let start = 2;
	const limit = min(avail, niceLen), w = load<u16>(p), row = REP_LEN_PRICES + (<usize> posState) * 1088, cur = optCur;
	for (let r = 0; r < 4; ++r) {
		const delta: usize = <usize> (load<i32>(c + 24 + ((<usize> r) << 2)) + 1);
		if (load<u16>(p - delta) != w) continue;
		const len = <i32> (extendMatch(p + 2, delta, p + <usize> limit) - p);
		extendOpts(cur + len);
		const base = getLongRepPrice(anyRep, r, optState, posState);
		for (let i = len, q = c + (<usize> len) * OPT_SIZE, l = row + ((<usize> (len - 2)) << 2); i >= 2; --i, q -= OPT_SIZE, l -= 4) {
			const price = base + load<i32>(l);
			if (price < load<i32>(q)) setOpt(q, price, cur, r);
		}
		if (r == 0) start = len + 1;
		const l2 = min(avail - len - 1, niceLen);
		if (l2 < 2) continue;
		const off = p + <usize> len + 1;
		if (load<u16>(off) == load<u16>(off - delta)) priceLiteralRep0(p, pos, stateAfterLongRep(optState), r, len, delta, l2, base + load<i32>(row + ((<usize> (len - 2)) << 2)));
	}
	return start;
}

function calcNormalMatchPrices(c: usize, p: usize, pos: i32, posState: i32, avail: i32, anyMatch: i32, start: i32, optState: i32): void {
	if (load<i32>(MATCH_LENS + ((<usize> (matchCount - 1)) << 2)) > avail) {
		matchCount = 0;
		while (load<i32>(MATCH_LENS + ((<usize> matchCount) << 2)) < avail) ++matchCount;
		store<i32>(MATCH_LENS + ((<usize> matchCount) << 2), avail);
		++matchCount;
	}
	const count = matchCount, mx = load<i32>(MATCH_LENS + ((<usize> (count - 1)) << 2));
	if (mx < start) return;
	const cur = optCur;
	extendOpts(cur + mx);
	const nm = anyMatch + getBit0Price(IS_REP + optState);
	let m = 0;
	while (start > load<i32>(MATCH_LENS + ((<usize> m) << 2))) ++m;
	let q = c + (<usize> start) * OPT_SIZE, l = MATCH_LEN_PRICES + (<usize> posState) * 1088 + ((<usize> (start - 2)) << 2), len = start;
	while (true) {
		const ml = load<i32>(MATCH_LENS + ((<usize> m) << 2)), dist = load<i32>(MATCH_DISTS + ((<usize> m) << 2));
		let price = 0;
		while (len < 5 && len <= ml) {
			price = nm + load<i32>(l) + getDistPrice(len - 2, dist);
			if (price < load<i32>(q)) setOpt(q, price, cur, dist + 4);
			++len;
			q += OPT_SIZE;
			l += 4;
		}
		if (len <= ml) {
			const b = nm + getDistPrice(3, dist);
			do {
				price = b + load<i32>(l);
				if (price < load<i32>(q)) setOpt(q, price, cur, dist + 4);
				q += OPT_SIZE;
				l += 4;
			} while (++len <= ml);
		}
		const l2 = min(avail - ml - 1, niceLen);
		if (l2 >= 2) {
			const off = p + <usize> ml + 1, delta: usize = <usize> (dist + 1);
			if (load<u16>(off) == load<u16>(off - delta)) priceLiteralRep0(p, pos, stateAfterMatch(optState), dist + 4, ml, delta, l2, price);
		}
		if (++m == count) return;
	}
}

function getRep(r: i32): i32 {
	return r == 0 ? rep0 : r == 1 ? rep1 : r == 2 ? rep2 : rep3;
}

function getNextSymbol(): i32 {
	if (optCur < optEnd) {
		const c = load<i32>(optAt(optCur), 4), len = c - optCur;
		optCur = c;
		back = load<i32>(optAt(c), 8);
		return len;
	}
	optCur = 0;
	optEnd = 0;
	back = -1;
	if (readAhead == -1) getMatches();
	let avail = min(inputSize - readPos, 273);
	if (avail < 2) return 1;
	let p = buf + <usize> readPos, pos = readPos;
	const curByte: i32 = load<u8>(p), w = load<u16>(p);
	let l0 = 0, l1 = 0, l2 = 0, l3 = 0, bestRep = 0, bestLen = 0;
	for (let r = 0; r < 4; ++r) {
		const delta: usize = <usize> (getRep(r) + 1);
		if (load<u16>(p - delta) != w) continue;
		const len = <i32> (extendMatch(p + 2, delta, p + <usize> avail) - p);
		if (r == 0) l0 = len; else if (r == 1) l1 = len; else if (r == 2) l2 = len; else l3 = len;
		if (len > bestLen) {
			bestLen = len;
			bestRep = r;
		}
	}
	if (bestLen >= niceLen) {
		back = bestRep;
		skip(bestLen - 1);
		return bestLen;
	}
	let mainLen = 0;
	if (matchCount > 0) {
		mainLen = load<i32>(MATCH_LENS + ((<usize> (matchCount - 1)) << 2));
		if (mainLen >= niceLen) {
			back = load<i32>(MATCH_DISTS + ((<usize> (matchCount - 1)) << 2)) + 4;
			skip(mainLen - 1);
			return mainLen;
		}
	}
	const matchByte: i32 = load<u8>(p - <usize> (rep0 + 1));
	if (mainLen < 2 && curByte != matchByte && bestLen < 2) return 1;
	let posState = pos & posMask;
	const st0 = state;
	setOpt(OPTS + OPT_SIZE, getLiteralPrice(curByte, matchByte, load<u8>(p - 1), pos, st0), 0, -1);
	let anyMatch = getBit1Price((st0 << 4) + posState), anyRep = anyMatch + getBit1Price(IS_REP + st0);
	if (matchByte == curByte) {
		const s = anyRep + getBit0Price(IS_REP0 + st0) + getBit0Price(IS_REP0_LONG + (st0 << 4) + posState);
		if (s < load<i32>(OPTS + OPT_SIZE)) setOpt(OPTS + OPT_SIZE, s, 0, 0);
	}
	optEnd = max(mainLen, bestLen);
	if (optEnd < 2) {
		back = load<i32>(OPTS + OPT_SIZE, 8);
		return 1;
	}
	updatePrices();
	store<i32>(OPTS, st0, 20);
	store<i32>(OPTS, rep0, 24);
	store<i32>(OPTS, rep1, 28);
	store<i32>(OPTS, rep2, 32);
	store<i32>(OPTS, rep3, 36);
	for (let i = optEnd; i >= 2; --i) store<i32>(optAt(i), INFINITY_PRICE);
	for (let r = 0; r < 4; ++r) {
		let len = r == 0 ? l0 : r == 1 ? l1 : r == 2 ? l2 : l3;
		if (len < 2) continue;
		const b = getLongRepPrice(anyRep, r, st0, posState);
		do {
			const price = b + load<i32>(REP_LEN_PRICES + (<usize> posState) * 1088 + ((<usize> (len - 2)) << 2)), q = optAt(len);
			if (price < load<i32>(q)) setOpt(q, price, 0, r);
		} while (--len >= 2);
	}
	let len = max(l0 + 1, 2);
	if (len <= mainLen) {
		const nm = anyMatch + getBit0Price(IS_REP + st0);
		let i = 0;
		while (len > load<i32>(MATCH_LENS + ((<usize> i) << 2))) ++i;
		while (true) {
			const d = load<i32>(MATCH_DISTS + ((<usize> i) << 2)), price = nm + load<i32>(MATCH_LEN_PRICES + (<usize> posState) * 1088 + ((<usize> (len - 2)) << 2)) + getDistPrice(len < 6 ? len - 2 : 3, d), q = optAt(len);
			if (price < load<i32>(q)) setOpt(q, price, 0, d + 4);
			if (len == load<i32>(MATCH_LENS + ((<usize> i) << 2))) { if (++i == matchCount) break; }
			++len;
		}
	}
	avail = min(inputSize - readPos, 4095);
	while (++optCur < optEnd) {
		getMatches();
		if (matchCount > 0 && load<i32>(MATCH_LENS + ((<usize> (matchCount - 1)) << 2)) >= niceLen) break;
		--avail;
		++pos;
		++p;
		posState = pos & posMask;
		const c = optAt(optCur), optState = updateOptStateAndReps(c);
		anyMatch = load<i32>(c) + getBit1Price((optState << 4) + posState);
		anyRep = anyMatch + getBit1Price(IS_REP + optState);
		calc1BytePrices(c, p, pos, posState, avail, anyRep, optState);
		if (avail >= 2) {
			const s = calcLongRepPrices(c, p, pos, posState, avail, anyRep, optState);
			if (matchCount > 0) calcNormalMatchPrices(c, p, pos, posState, avail, anyMatch, s, optState);
		}
	}
	return convertOpts();
}

// ---- fast mode

/** True if `smallDist` is so much shorter that it's worth a byte of length. */
function changePair(smallDist: i32, bigDist: i32): bool {
	return smallDist < bigDist >>> 7;
}

/** `LzmaEncoderFast.getNextSymbol` */
function getNextSymbolFast(): i32 {
	if (readAhead == -1) getMatches();
	back = -1;
	const avail = min(inputSize - readPos, 273);
	if (avail < 2) return 1;

	const p = buf + <usize> readPos, w = load<u16>(p);
	let bestRepLen = 0, bestRep = 0;
	for (let r = 0; r < 4; ++r) {
		const delta: usize = <usize> (getRep(r) + 1);
		if (load<u16>(p - delta) != w) continue;
		const len = <i32> (extendMatch(p + 2, delta, p + <usize> avail) - p);
		if (len >= niceLen) {
			back = r;
			skip(len - 1);
			return len;
		}
		if (len > bestRepLen) {
			bestRep = r;
			bestRepLen = len;
		}
	}

	let mainLen = 0, mainDist = 0;
	if (matchCount > 0) {
		let last: usize = (<usize> (matchCount - 1)) << 2;
		mainLen = load<i32>(MATCH_LENS + last);
		mainDist = load<i32>(MATCH_DISTS + last);
		if (mainLen >= niceLen) {
			back = mainDist + 4;
			skip(mainLen - 1);
			return mainLen;
		}
		// Prefer a one byte shorter match if its distance is much smaller.
		while (last > 0 && mainLen == load<i32>(MATCH_LENS + last - 4) + 1) {
			if (!changePair(load<i32>(MATCH_DISTS + last - 4), mainDist)) break;
			last -= 4;
			mainLen = load<i32>(MATCH_LENS + last);
			mainDist = load<i32>(MATCH_DISTS + last);
		}
		if (mainLen == 2 && mainDist >= 0x80) mainLen = 1;
	}

	if (bestRepLen >= 2 && (bestRepLen + 1 >= mainLen || (bestRepLen + 2 >= mainLen && mainDist >= 1 << 9) || (bestRepLen + 3 >= mainLen && mainDist >= 1 << 15))) {
		back = bestRep;
		skip(bestRepLen - 1);
		return bestRepLen;
	}
	if (mainLen < 2 || avail <= 2) return 1;

	// Encode a literal if the next position has a better match.
	getMatches();
	if (matchCount > 0) {
		const last: usize = (<usize> (matchCount - 1)) << 2, newLen = load<i32>(MATCH_LENS + last), newDist = load<i32>(MATCH_DISTS + last);
		if (
			(newLen >= mainLen && newDist < mainDist)
			|| (newLen == mainLen + 1 && !changePair(mainDist, newDist))
			|| newLen > mainLen + 1
			|| (newLen + 1 >= mainLen && mainLen >= 3 && changePair(newDist, mainDist))
		) return 1;
	}

	const limit = max(mainLen - 1, 2), next = p + 1;
	for (let r = 0; r < 4; ++r) {
		const delta: usize = <usize> (getRep(r) + 1);
		if (load<u16>(next) == load<u16>(next - delta) && extendMatch(next + 2, delta, next + <usize> limit) == next + <usize> limit) return 1;
	}

	back = mainDist + 4;
	skip(mainLen - 2);
	return mainLen;
}

// ---- symbols

function encodeLength(coder: i32, len: i32, posState: i32, cnt: usize): void {
	len -= 2;
	if (len < 8) {
		encodeBit(coder, 0);
		encodeBitTree(coder + 2 + (posState << 3), 3, len);
	}
	else {
		encodeBit(coder, 1);
		len -= 8;
		if (len < 8) {
			encodeBit(coder + 1, 0);
			encodeBitTree(coder + 130 + (posState << 3), 3, len);
		} else {
			encodeBit(coder + 1, 1);
			encodeBitTree(coder + 258, 8, len - 8);
		}
	}
	const a = cnt + ((<usize> posState) << 2);
	store<i32>(a, load<i32>(a) - 1);
}

function encodeLiteral(at: i32): void {
	const p0 = buf + <usize> at;
	let symbol: u32 = load<u8>(p0) | 0x100, r = range, l = low, o = out;
	const lo: u32 = at == 0 ? LITERAL : getLiteralOffset(load<u8>(p0 - 1), at);
	if (state < 7) {
		do {
			const mask: u32 = 0 - ((symbol >>> 7) & 1), p = PROBS + ((<usize> (lo + (symbol >>> 8))) << 1);
			symbol <<= 1;
			const prob: u32 = load<u16>(p), bound = (r >>> 11) * prob, add = bound & mask;
			store<u16>(p, prob - (<u32> (<i32> (prob + (~mask & <u32> -2017)) >> 5)));
			r = bound + ((r - bound - bound) & mask);
			l += add;
			if (l < add) carry(o);
			const shift = <u32> clz(r) & 8;
			store<u8>(o, l >>> 24);
			o += <usize> (shift >>> 3);
			l <<= shift;
			r <<= shift;
		} while (symbol < 0x10000);
	} else {
		let matchByte: u32 = load<u8>(p0 - <usize> (rep0 + 1)), offset: u32 = 0x100;
		do {
			matchByte <<= 1;
			const mask: u32 = 0 - ((symbol >>> 7) & 1), p = PROBS + ((<usize> (lo + offset + (matchByte & offset) + (symbol >>> 8))) << 1);
			symbol <<= 1;
			offset &= ~(matchByte ^ symbol);
			const prob: u32 = load<u16>(p), bound = (r >>> 11) * prob, add = bound & mask;
			store<u16>(p, prob - (<u32> (<i32> (prob + (~mask & <u32> -2017)) >> 5)));
			r = bound + ((r - bound - bound) & mask);
			l += add;
			if (l < add) carry(o);
			const shift = <u32> clz(r) & 8;
			store<u8>(o, l >>> 24);
			o += <usize> (shift >>> 3);
			l <<= shift;
			r <<= shift;
		} while (symbol < 0x10000);
	}
	range = r;
	low = l;
	out = o;
	state = stateAfterLiteral(state);
}

function encodeMatch(dist: i32, len: i32, posState: i32): void {
	state = stateAfterMatch(state);
	encodeLength(MATCH_LEN, len, posState, LEN_COUNTERS);
	let sl = dist;
	if (<u32> dist > 4) {
		const i = 31 - clz(dist);
		sl = (i << 1) + ((dist >>> (i - 1)) & 1);
	}
	encodeBitTree(DIST_SLOT_OFFSET + (min(len - 2, 3) << 6), 6, sl);
	if (sl >= 4) {
		const fb = (sl >>> 1) - 1, base = (2 | (sl & 1)) << fb, red = dist - base;
		if (sl < 14) encodeReverseBitTree(DIST_SPECIAL + base - sl - 1, fb, red); else {
			encodeDirectBits(red >>> 4, fb - 4);
			encodeReverseBitTree(DIST_ALIGN, 4, red & 15);
			--alignPriceCount;
		}
	}
	rep3 = rep2;
	rep2 = rep1;
	rep1 = rep0;
	rep0 = dist;
	--distPriceCount;
}

function encodeRepMatch(r: i32, len: i32, posState: i32): void {
	if (r == 0) {
		encodeBit(IS_REP0 + state, 0);
		encodeBit(IS_REP0_LONG + (state << 4) + posState, len == 1 ? 0 : 1);
	}
	else {
		const d = getRep(r);
		encodeBit(IS_REP0 + state, 1);
		if (r == 1) encodeBit(IS_REP1 + state, 0); else {
			encodeBit(IS_REP1 + state, 1);
			encodeBit(IS_REP2 + state, r - 2);
			if (r == 3) rep3 = rep2;
			rep2 = rep1;
		}
		rep1 = rep0;
		rep0 = d;
	}
	if (len == 1) state = stateAfterShortRep(state); else {
		encodeLength(REP_LEN, len, posState, LEN_COUNTERS + 64);
		state = stateAfterLongRep(state);
	}
}

/**
 * Compresses `size` bytes at `bf` into raw LZMA1 data at `ot`, which must be
 * the last block in memory, so that writing too much traps.
 *
 * @param fresh 1 if the tables are zeroed, 0 to continue after the previous
 *        input, with the same dictionary size and addresses (`BT4.reset`)
 * @returns the number of bytes written
 */
export function encode(a2: usize, a3: usize, a4: usize, tr: usize, bf: usize, ot: usize, size: i32, dict: i32, mask4: i32, ni: i32, dl: i32, c: i32, lp: i32, pb: i32, fast: i32, hc4: i32, fresh: i32): i32 {
	isFast = fast != 0;
	isHc4 = hc4 != 0;
	if (load<i32>(BIT_PRICES) == 0) initTables();
	hash2Table = a2;
	hash3Table = a3;
	hash4Table = a4;
	tree = tr;
	buf = bf;
	out = ot;
	inputSize = size;
	cyclicSize = dict + 1;
	hash4Mask = mask4;
	niceLen = ni;
	depthLimit = dl;
	lc = c;
	literalPosMask = (1 << lp) - 1;
	posMask = (1 << pb) - 1;
	lenSymbols = max(ni - 1, 16);
	const d = dict - 1, hb = 31 - clz(d);
	distSlotPricesSize = d <= 4 ? d + 1 : (hb << 1) + ((d >>> (hb - 1)) & 1) + 1;
	lzPos = fresh ? cyclicSize : lzPos + cyclicSize;
	cyclicPos = -1;
	readPos = -1;
	readAhead = -1;
	state = 0;
	rep0 =
		rep1 =
		rep2 =
		rep3 =
			0;
	optCur = optEnd = 0;
	matchCount = 0;
	distPriceCount = alignPriceCount = 0;
	low = 0;
	range = 0xFFFFFFFF;
	memory.fill(LEN_COUNTERS, 0, 128);
	for (let i = 0, e = LITERAL + (0x300 << (c + lp)); i < e; ++i) store<u16>(PROBS + ((<usize> i) << 1), 1024);
	store<u8>(out++, 0);
	if (size > 0) {
		skip(1);
		encodeBit(0, 0);
		encodeLiteral(0);
		--readAhead;
		while (readPos - readAhead - 1 < size - 1) {
			const len = isFast ? getNextSymbolFast() : getNextSymbol(), at = readPos - readAhead, posState = at & posMask, im = (state << 4) + posState;
			if (back == -1) {
				encodeBit(im, 0);
				encodeLiteral(at);
			} else {
				encodeBit(im, 1);
				if (back < 4) {
					encodeBit(IS_REP + state, 1);
					encodeRepMatch(back, len, posState);
				} else {
					encodeBit(IS_REP + state, 0);
					encodeMatch(back - 4, len, posState);
				}
			}
			readAhead -= len;
		}
	}
	for (let i = 0; i < 4; ++i) {
		store<u8>(out++, low >>> 24);
		low <<= 8;
	}
	return <i32> (out - ot);
}

/** The position counter, for deciding whether the tables can be reused. */
export function getLzPos(): i32 {
	return lzPos;
}

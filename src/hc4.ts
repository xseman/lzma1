/**
 * Hash chain match finder with 2-, 3- and 4-byte hashing.
 *
 * Every position links to the previous position with the same 4-byte hash.
 * Faster than the binary tree finder but finds fewer long matches.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/lz/HC4.java`, by
 * Lasse Collin and Igor Pavlov.
 */

import {
	CRC32_TABLE_INT32,
	Hash234,
	HASH_2_MASK,
	HASH_3_MASK,
} from "./hash234.js";
import {
	getMatchLen,
	LzEncoder,
	type LzEncoderConfig,
	Matches,
	normalizePositions,
} from "./lz-encoder.js";

const MAX_POS = 0x7FFFFFFF;

export class HC4 extends LzEncoder {
	private readonly hash: Hash234;
	/** Previous position with the same hash, per position in the cyclic buffer. */
	private readonly chain: Int32Array;
	private readonly matches: Matches;
	private readonly depthLimit: number;
	private readonly cyclicSize: number;
	private cyclicPos = -1;
	/** Position counter stored in the hash tables and chain. */
	private lzPos: number;

	constructor(config: LzEncoderConfig) {
		super(config);
		this.hash = new Hash234(config.dictSize);
		this.cyclicSize = config.dictSize + 1;
		this.chain = new Int32Array(this.cyclicSize);
		this.lzPos = this.cyclicSize;
		this.matches = new Matches(config.niceLen - 1);
		this.depthLimit = config.depthLimit > 0 ? config.depthLimit : 4 + (config.niceLen >>> 2);
	}

	/**
	 * Prepares for a new input without clearing the tables: positions
	 * continue after the previous input, so its entries are too far back
	 * (`delta >= cyclicSize`) and get ignored like empty ones.
	 */
	override reset(): void {
		super.reset();
		this.cyclicPos = -1;
		this.lzPos += this.cyclicSize;

		if (this.lzPos >= MAX_POS - this.cyclicSize) {
			this.hash.clear();
			this.chain.fill(0);
			this.lzPos = this.cyclicSize;
		}
	}

	getMatches(): Matches {
		const matches = this.matches;
		const buf = this.buf;
		matches.count = 0;

		let matchLenLimit = this.matchLenMax;
		let niceLenLimit = this.niceLen;
		const avail = this.movePosition();

		if (avail < matchLenLimit) {
			if (avail === 0) return matches;

			matchLenLimit = avail;
			if (niceLenLimit > avail) niceLenLimit = avail;
		}

		const readPos = this.readPos;
		this.hash.calcHashes(buf, readPos);
		const lzPos = this.lzPos;
		const cyclicPos = this.cyclicPos;
		const cyclicSize = this.cyclicSize;
		const chain = this.chain;
		let delta2 = lzPos - this.hash.getHash2Pos();
		const delta3 = lzPos - this.hash.getHash3Pos();
		let match = this.hash.getHash4Pos();
		this.hash.updateTables(lzPos);
		chain[cyclicPos] = match;

		let lenBest = 0;
		const b0 = buf[readPos];

		// A 2-byte match from the hash table.
		if (delta2 < cyclicSize && buf[readPos - delta2] === b0) {
			lenBest = 2;
			matches.len[0] = 2;
			matches.dist[0] = delta2 - 1;
			matches.count = 1;
		}

		// A 3-byte match, if it's at a different distance.
		if (delta2 !== delta3 && delta3 < cyclicSize && buf[readPos - delta3] === b0) {
			lenBest = 3;
			matches.dist[matches.count++] = delta3 - 1;
			delta2 = delta3;
		}

		// Extend the hashed match as far as possible.
		if (matches.count > 0) {
			lenBest = getMatchLen(buf, readPos, delta2, lenBest, matchLenLimit);
			matches.len[matches.count - 1] = lenBest;

			if (lenBest >= niceLenLimit) return matches;
		}

		if (lenBest < 3) lenBest = 3;

		// Follow the chain of earlier positions with the same 4-byte hash.
		const matchLens = matches.len;
		const matchDists = matches.dist;
		const end = readPos + matchLenLimit;
		let bBest = buf[readPos + lenBest];
		let count = matches.count;
		let depth = this.depthLimit;

		while (true) {
			const delta = lzPos - match;

			if (depth-- === 0 || delta >= cyclicSize) {
				matches.count = count;
				return matches;
			}

			match = chain[cyclicPos - delta + (delta > cyclicPos ? cyclicSize : 0)];

			// Cheap checks first: a longer match must differ from the best
			// one at `lenBest`, and must start with the same byte.
			if (buf[readPos + lenBest - delta] === bBest && buf[readPos - delta] === b0) {
				let i = readPos + 1;
				while (i < end && buf[i] === buf[i - delta]) {
					++i;
				}
				const len = i - readPos;

				if (len > lenBest) {
					lenBest = len;
					matchLens[count] = len;
					matchDists[count] = delta - 1;
					++count;

					if (len >= niceLenLimit) {
						matches.count = count;
						return matches;
					}

					bBest = buf[readPos + lenBest];
				}
			}
		}
	}

	skip(len: number): void {
		while (len > 0) {
			// Positions that need neither the end-of-input nor the
			// normalization checks of `movePosition()`.
			const count = Math.min(len, this.writePos - this.readPos - 4, MAX_POS - 1 - this.lzPos);

			if (count > 0) {
				this.insert(count);
				len -= count;
				continue;
			}

			if (this.movePosition() !== 0) {
				this.hash.calcHashes(this.buf, this.readPos);
				this.chain[this.cyclicPos] = this.hash.getHash4Pos();
				this.hash.updateTables(this.lzPos);
			}

			--len;
		}
	}

	/**
	 * Moves `count` positions ahead, adding each to the tables. Without this
	 * loop, compressing repetitive logs at level 1 took up to 1.3 times as long.
	 */
	private insert(count: number): void {
		const buf = this.buf;
		const chain = this.chain;
		const cyclicSize = this.cyclicSize;
		const hash = this.hash;
		const hash2Table = hash.hash2Table;
		const hash3Table = hash.hash3Table;
		const hash4Table = hash.hash4Table;
		const hash4Mask = hash.hash4Mask;
		let cyclicPos = this.cyclicPos;
		let lzPos = this.lzPos;
		let next = this.readPos + 4;
		const end = next + count;

		// The hashes as in `getMatches()`, but each byte is read once.
		let b2 = buf[next - 2];
		let b3 = buf[next - 1];
		let crc1 = CRC32_TABLE_INT32[buf[next - 3]];
		let crc2 = CRC32_TABLE_INT32[b2];
		let crc3 = CRC32_TABLE_INT32[b3];

		do {
			if (++cyclicPos === cyclicSize) cyclicPos = 0;
			++lzPos;

			let temp = crc1 ^ b2;
			hash2Table[temp & HASH_2_MASK] = lzPos;
			temp ^= b3 << 8;
			hash3Table[temp & HASH_3_MASK] = lzPos;
			b2 = b3;
			b3 = buf[next];
			crc1 = crc2;
			crc2 = crc3;
			crc3 = CRC32_TABLE_INT32[b3];
			const hash4Value = (temp ^ (crc3 << 5)) & hash4Mask;
			chain[cyclicPos] = hash4Table[hash4Value];
			hash4Table[hash4Value] = lzPos;
		} while (++next < end);

		this.cyclicPos = cyclicPos;
		this.lzPos = lzPos;
		this.readPos += count;
	}

	private movePosition(): number {
		const avail = this.movePos(4, 4);

		if (avail !== 0) {
			if (++this.lzPos === MAX_POS) {
				const offset = MAX_POS - this.cyclicSize;
				this.hash.normalize(offset);
				normalizePositions(this.chain, offset);
				this.lzPos -= offset;
			}

			if (++this.cyclicPos === this.cyclicSize) {
				this.cyclicPos = 0;
			}
		}

		return avail;
	}
}

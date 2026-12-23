/**
 * Decoder-side LZ window: a circular buffer holding the most recent output
 * (the dictionary), which matches copy from.
 *
 * The buffer starts small and doubles until it reaches the dictionary size,
 * so small outputs don't allocate the whole dictionary up front, unless
 * `preallocate` is set. Bytes are passed to `sink` before they get
 * overwritten.
 *
 * Ported from XZ for Java (0BSD), `src/org/tukaani/xz/lz/LZDecoder.java`,
 * by Lasse Collin and Igor Pavlov; the fixed dictionary buffer flushed by
 * the caller became this growing buffer with a sink, and the Java code's
 * mid-match output limit (`pendingLen`) is not needed, because
 * `LzmaDecoder` enforces its output limit, the declared size or the end of
 * an LZMA2 chunk, before each match.
 */
export class LzDecoder {
	// Not private: `copyUncompressed` and `resetDictionary` in
	// lzma2-decoder.ts use them. As methods here they would ship in every
	// bundle, and as a subclass they make LZMA2 decoding about 10% slower on
	// Node.
	buf: Uint8Array;
	private readonly maxSize: number;
	private readonly sink: (chunk: Uint8Array) => void;
	/** Next write position. */
	pos = 0;
	/** Start of the bytes not yet passed to the sink. */
	start = 0;
	wrapped = false;

	/**
	 * @param dictSize Largest distance a match may reach back
	 * @param sink Receives decoded data. The chunk is only valid during the call.
	 * @param preallocate Allocate the whole dictionary now instead of growing
	 */
	constructor(dictSize: number, sink: (chunk: Uint8Array) => void, preallocate = false) {
		this.maxSize = dictSize;
		this.buf = new Uint8Array(preallocate ? dictSize : Math.min(dictSize, 1 << 16));
		this.sink = sink;
	}

	/** Returns the byte `dist + 1` positions back. */
	getByte(dist: number): number {
		let offset = this.pos - dist - 1;
		if (offset < 0) {
			offset += this.buf.length;
		}
		return this.buf[offset];
	}

	putByte(byte: number): void {
		this.buf[this.pos++] = byte;

		if (this.pos === this.buf.length) {
			this.onBufferEnd();
		}
	}

	/** Copies `len` bytes starting `dist + 1` positions back. */
	repeat(dist: number, len: number): void {
		const history = this.wrapped ? this.buf.length : this.pos;
		if (dist < 0 || dist >= history) {
			throw new Error("Corrupted input: match distance is too large");
		}

		while (len > 0) {
			const buf = this.buf;
			let pos = this.pos;
			let back = pos - dist - 1;
			if (back < 0) {
				back += buf.length;
			}

			const count = Math.min(len, buf.length - pos, buf.length - back);
			const end = pos + count;

			if (count < 32) {
				// A call costs more than it saves here. A forward byte copy
				// repeats short distances correctly.
				while (pos < end) {
					buf[pos++] = buf[back++];
				}
			} else if (dist === 0) {
				buf.fill(buf[back], pos, end);
			} else {
				// The first copy ends before the source overlaps the
				// destination; each one doubles the bytes that can be copied.
				let size = Math.min(count, dist + 1);
				while (pos < end) {
					buf.copyWithin(pos, back, back + size);
					pos += size;
					size = Math.min(size * 2, end - pos);
				}
			}

			this.pos = end;
			len -= count;

			if (end === buf.length) {
				this.onBufferEnd();
			}
		}
	}

	/** Passes all pending bytes to the sink. */
	flush(): void {
		if (this.pos > this.start) {
			this.sink(this.buf.subarray(this.start, this.pos));
		}
		this.start = this.pos;
	}

	/** Grows the buffer, or passes its bytes to the sink and wraps around. */
	onBufferEnd(): void {
		if (!this.wrapped && this.buf.length < this.maxSize) {
			const grown = new Uint8Array(Math.min(this.buf.length * 2, this.maxSize));
			grown.set(this.buf);
			this.buf = grown;
			return;
		}

		this.flush();
		this.pos = 0;
		this.start = 0;
		this.wrapped = true;
	}
}

# Verification of the LZMA coders

This document describes how the LZMA coders are checked against **XZ for Java**
at commit `6925f81244a99d0ea4f3fd021938e2ee1e6de2eb`
(<https://github.com/tukaani-project/xz-java>). The coders start from a
translation that follows the Java code's structure, names and control flow, so
each file can be compared with its Java source side by side. Every deliberate
departure from the Java code is recorded below: language adaptations, the
decoder's deviation from the Java decoder, and behavior-preserving
transformations, each transformation with the argument that it leaves behavior
unchanged. The arguments form a chain: first the translation, recorded file by
file, then each transformation, applied to the code as the ones before it leave
it. The README's Verification section explains why the arguments are needed
beyond the tests.

## Java sources and file mapping

| Port file                                 | Java source (`src/org/tukaani/xz/...` at the pinned commit)                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/range-coder.ts`                      | `rangecoder/RangeCoder.java`                                                                                         |
| `src/range-encoder.ts`                    | `rangecoder/RangeEncoder.java`, `rangecoder/RangeEncoderToBuffer.java`                                               |
| `src/range-decoder.ts`                    | `rangecoder/RangeDecoder.java`, `rangecoder/RangeDecoderFromStream.java`                                             |
| `src/lzma-coder.ts`                       | `lzma/LZMACoder.java`, `lzma/State.java`                                                                             |
| `src/lzma-encoder.ts`                     | `lzma/LZMAEncoder.java`                                                                                              |
| `src/lzma-encoder-fast.ts`                | `lzma/LZMAEncoderFast.java`                                                                                          |
| `src/lzma-encoder-normal.ts`              | `lzma/LZMAEncoderNormal.java`, `lzma/Optimum.java`                                                                   |
| `src/lzma-decoder.ts`                     | `lzma/LZMADecoder.java`                                                                                              |
| `src/lz-encoder.ts`                       | `lz/LZEncoder.java`, `lz/Matches.java`, `lz/MatchLength.java`                                                        |
| `src/lz-decoder.ts`                       | `lz/LZDecoder.java`                                                                                                  |
| `src/lzma2-decoder.ts`                    | `LZMA2InputStream.java`, `rangecoder/RangeDecoderFromBuffer.java`, `lz/LZDecoder.java` (`copyUncompressed`, `reset`) |
| `src/hash234.ts`                          | `lz/Hash234.java`, `lz/CRC32Hash.java`                                                                               |
| `src/hc4.ts`                              | `lz/HC4.java`                                                                                                        |
| `src/bt4.ts`                              | `lz/BT4.java`                                                                                                        |
| `createEncoder` in `src/alone-encoder.ts` | `lzma/LZMAEncoder.getInstance`, `lz/LZEncoder.getInstance`                                                           |

The API code (`options.ts`, `lzma.ts`, `header.ts`, `index.ts`,
`web-streams.ts`, `raw-web-streams.ts`, `utf8.ts`, `output-buffer.ts`,
`crc32.ts`, `memory-limit.ts`, and the rest of `alone-encoder.ts` and
`alone-decoder.ts`) is the library's own interface around the coders and is not
derived from the Java code, except in three places. The end check in
`alone-decoder.ts` follows `LZMAInputStream`'s end condition, as "End of the
stream" below describes. `getLzma1MemoryUsageKb` and `getDictSize` in
`options.ts` are `LZMAInputStream.getMemoryUsage` and its rounding, as "Raw
LZMA1" describes. `MemoryLimitError`'s message is `MemoryLimitException`'s.

## Translation

The core files are translated from the Java code at the pinned commit, keeping
the repository's file names, layout and porting rules. Translation policy: Java
`int[]` becomes `Int32Array` and `byte[]` becomes `Uint8Array` (typed arrays are
the faithful rendering of Java primitive arrays, since stores narrow the same
way); `short[]` probabilities become `Uint16Array`; Java's `long low` in the
range encoder becomes a JavaScript number; and the API code's known-size plumbing
(the input size and a reduced optimum-window size passed into the coders) is
kept.

Bound for `low` in the translated range encoder: at the start and after a
`shiftLow`, `low` and `range` are both below 2^32, and `low + range` never grows
before the next one. So `low < 2^33`, a double holds it exactly, and the carry is
0 or 1. "Range encoder in int32 with immediate carries" replaces this form.

### File-by-file ledger

Every difference from the Java code found in the side-by-side review of the
translation:

- **range-coder.ts** (`RangeCoder.java`): constants and `initProbs` are module
  exports instead of statics; `short[]` probabilities are `Uint16Array` behind
  the `Probs` alias; `(range & TOP_MASK) == 0` is expressed as the unsigned
  `range < TOP_VALUE`, equivalent for the unsigned-in-number representation.
- **range-encoder.ts** (`RangeEncoder.java`, `RangeEncoderToBuffer.java`): the
  Java code's method set (`encodeBit`, `encodeBitTree(probs, symbol)` with the
  tree size taken from `probs.length`, `encodeReverseBitTree`,
  `encodeDirectBits`, `shiftLow`, price statics as functions). `low` was a
  bounded number; "Range encoder in int32 with immediate carries" replaces it and
  `shiftLow`. The fixed output buffer plus
  `ArrayCache` is a growable buffer with `writeBytes`/`take`/`finish`, and
  `finish` returns the bytes instead of `bufPos`. `reset` is not ported, because
  each input gets a new `RangeEncoder`.
- **range-decoder.ts** (`RangeDecoder.java`, `RangeDecoderFromStream.java`):
  `normalize`, `decodeBit`, `decodeBitTree`, `decodeReverseBitTree`,
  `decodeDirectBits`. `Integer.compareUnsigned(code, bound) < 0` is a plain `<`
  on unsigned-in-number values, which "Range decoder values as int32" replaces.
  `(code - range) >>> 31` wraps through ToUint32
  to the same 32-bit pattern as Java's int subtraction, including the
  `code = 2^32-1, range = 2^31-1` corner, where both take the same branch. Since
  "Runs of literals and whole matches decoded in place", the four decoding methods
  are in `range-coder_test.ts`.
  Chunked input via `setInput` with a throwing `readByte` replaces the input
  stream, whose read past the end throws `EOFException`. `init` makes two header
  checks, including a `code == range` check the Java decoder does not make; the
  malformed-stream records cover both. `INPUT_MARGIN` has no Java counterpart:
  it is the library's own bound on the bytes one symbol reads, which
  `alone-decoder.ts` and `lzma2-decoder.ts` use for their input buffers.
- **lzma-coder.ts** (`LZMACoder.java`, `State.java`): structured probability
  arrays (`isMatch[12][16]`, per-tree `Uint16Array`s, the ten `distSpecial`
  trees of 2 to 32 leaves) and the `State` class with the Java code's
  transitions, which only the encoder uses since "Coder state of the decoder as a
  number". Nested `LiteralCoder` and `LiteralSubcoder`, since removed, and
  `LengthCoder` become top-level abstract classes; subclasses receive the outer coder or the range
  coder as an explicit parameter. `probsSize` is an exported function with the
  flat-layout value (1846 plus the literal tables), because the API code uses it
  as the key of its probability-reuse pool, which the translated decoder leaves
  inert (see lzma-decoder.ts). `getDistState` stays a module function.
- **hash234.ts** (`Hash234.java`, `CRC32Hash.java`): a faithful translation. The
  CRC table comes from `crc32.ts` (the same IEEE 802.3 table; byte masks make
  the signedness of entries irrelevant up to the hash masks); `clear()` is added
  for pooled reuse; `ArrayCache` and `getMemoryUsage` are dropped with the LZMA2
  scope.
- **lz-encoder.ts** (`LZEncoder.java`, `Matches.java`, `MatchLength.java`):
  near-faithful. A config object instead of the long parameter list,
  `getInstance` moved to `createEncoder`; `Matches` on `Int32Array`;
  `MatchLength.getLen` is the module function `getMatchLen` with the same
  byte-loop semantics, without the Java code's word-at-a-time `src9` variant;
  `getByte(forward, backward)` is not ported, because the encoders read `buf`
  directly, and neither are the two `getMatchLen` methods, because they call the
  module functions; a known input size caps the
  buffer (bound in the hazard checklist); `reset()` is added for pooled reuse;
  `setFlushing`, `copyUncompressed`, `setPresetDict` and `verifyMatches` are
  dropped with the streaming/LZMA2 scope; asserts are dropped.
- **hc4.ts / bt4.ts** (`HC4.java` / `BT4.java`): near-faithful. The private
  `movePos()` override is named `movePosition` to avoid colliding with the base
  method it wraps. The pooled `reset()` advances `lzPos` by `cyclicSize` so
  stale table entries fall out as `delta >= cyclicSize`, clearing only near the
  normalization bound, so a reused encoder sees the tables as empty. BT4 has two
  representation choices that preserve output: locals hoisted across the search
  loop, and the `tree[pair]`/`tree[pair + 1]` children loaded before the byte
  comparison instead of at use. The load reorder preserves behavior because the
  search path from the root never revisits a node: the slots written through
  `ptr0`/`ptr1` belong to already-visited nodes and are therefore disjoint from
  the node read at `pair` below them.
- **lzma-encoder.ts** (`LZMAEncoder.java`): structured probabilities,
  `State`-typed price helpers,
  `LiteralEncoder`/`LiteralSubencoder`/`LengthEncoder` with per-tree arrays, and
  unconditional price recomputation (`updateDistPrices` always walks the
  tables). `getDistSlot` uses `31 - Math.clz32(dist)` for
  `Integer.numberOfLeadingZeros`. `LiteralSubencoder` is gone since "Range
  encoder in int32 with immediate carries". The end-marker distance stays `-1`, and
  `(2 | (distSlot & 1)) << footerBits` wraps to the same int32 negative base as
  Java, so `distReduced` matches bit for bit. `getSubcoderIndex` is written out
  where it is used.
  `encodeForLZMA1`/`encodeLZMA1EndMarker` are `encode`/`encodeEndMarker` for the
  API code's callers; `restart(rc)` is added for the pool; the LZMA2 entry
  points, `getPendingSize`, the `uncompressedSize` accounting and
  `getMemoryUsage` are dropped; `readAhead` is public where Java has
  package-private.
- **lzma-encoder-fast.ts** (`LZMAEncoderFast.java`): faithful; only the
  shared-base differences above apply.
- **lzma-encoder-normal.ts** (`LZMAEncoderNormal.java`, `Optimum.java`): the
  Java code's `Optimum` objects (`state`, `reps`, `price`, `optPrev`,
  `backPrev`, `prev1IsLiteral`, `hasPrev2`, `optPrev2`, `backPrev2`, with
  `set1`/`set2`/`set3`/`reset`), `convertOpts`, `updateOptStateAndReps`, and the
  Java code's `calc1BytePrices`: unconditional literal pricing and its own
  short-rep guard (`optPrev == optCur || backPrev != 0`), with `nextIsByte`
  gating only the literal + rep0 extension. The LZMA SDK 18.06 variant, which
  considers short reps only in literal states and skips pricing a literal when a
  short rep reaches the next position, produces different output and is not
  used. The `opts` allocation honors the API code's known-size cap (bound in the
  hazard checklist). Java's `System.arraycopy` of reps becomes `TypedArray.set`;
  asserts are dropped.
- **lzma-decoder.ts** (`LZMADecoder.java`): the Java code's symbol-structured
  decode (`decodeMatch`, `decodeRepMatch`, `LiteralDecoder`/`LiteralSubdecoder`,
  `LengthDecoder`), which "Runs of literals and whole matches decoded in place"
  merges into two methods. Differences in the interface to the API code, covered by the
  malformed-stream records except where noted:
  - The loop is bounded by produced bytes and the input position
    (`decode(outLimit, inLimit)`) instead of the LZ window limit.
  - An optional pause point (`decode(outLimit, inLimit, pauseAt)`) also stops
    the loop, at the first symbol boundary at or after it, where the Java code
    stops exactly at its window limit; "Async decompression" below argues that
    this changes no decoded byte.
  - `posState` and the literal position come from `outPos`. The Java code reads
    them from `LZDecoder.getPos()`, its position in a circular dictionary buffer
    that `LZMAInputStream.getDictSize` rounds up to a multiple of 16 for exactly
    this purpose, so that position equals `outPos` modulo 16; the masks keep at
    most the low 4 bits (`pb`, `lp` <= 4), so the two agree for every dictionary
    size.
  - The end marker returns `true` instead of surfacing as the `repeat` error
    `LZMAInputStream` special-cases.
  - A match crossing the declared size throws before writing; the Java code
    splits it via `pendingLen` and its caller errors on the size mismatch, the
    same outcome kind.
  - The `probs` reuse parameter is accepted and ignored, and `probs` reads back
    `undefined`, which leaves the decoder pool inert without changing any
    decoded byte.
- **lz-decoder.ts** (`LZDecoder.java`): an adaptation to the library's interface
  rather than a translation: a growing buffer with a sink replaces the fixed
  dictionary flushed by the caller; `repeat`'s distance validation against the
  written history matches the Java code's `dist >= full` check in outcome kind,
  except in the gap the Java code's 16-byte rounding of the dictionary adds (see
  "Raw LZMA1");
  `pendingLen` is unnecessary since the output limit, the declared size or the
  end of an LZMA2 chunk, is enforced in `lzma-decoder.ts` before each match. The fast paths for
  long copies preserve output; see "Longer copies in the dictionary".
  `copyUncompressed` and `reset`, which only LZMA2 calls, are functions in
  `lzma2-decoder.ts` (that entry); `buf`, `pos`, `start`, `wrapped` and
  `onBufferEnd` are not private so that they can reach them.
- **lzma2-decoder.ts** (`LZMA2InputStream.java`,
  `RangeDecoderFromBuffer.java`, `LZDecoder.copyUncompressed` and
  `LZDecoder.reset`): `decodeChunkHeader` and `decodeProps` make the Java code's
  checks in the Java code's order, and the memory estimate is `getMemoryUsage`,
  named `getMemoryUsageKb` for its unit. Differences in the interface:
  - The two `LZDecoder` methods and the two methods of `RangeDecoderFromBuffer`
    are module functions that take the decoder. As methods of `LzDecoder` or
    `RangeDecoder` they would ship in bundles that decode only `.lzma` data. As
    subclasses they changed V8's inlining of the shared `LzmaDecoder`: the bit
    decoding stopped being inlined into the literal decoder, which made LZMA2
    about 10% slower on Node. This was measured before the bits were decoded in
    place.
  - `copyUncompressed` continues past the end of the buffer like `repeat`,
    where the Java code copies up to the end and leaves the rest to its
    caller's next call; the bytes reach the sink in the same order.
    `resetDictionary` (`reset`) passes pending bytes to the sink before the
    positions restart, which the Java caller has always done by then, clears
    `wrapped` where the Java code clears `full`, so `repeat` rejects every
    distance into the old data as `dist >= full` does, and zeroes the byte
    `getByte(0)` reads at position 0.
  - `prepareInputBuffer` starts the range decoder on a chunk's data at the start
    of `inBuf`, where the Java code puts it at the end of its buffer, so
    `isChunkFinished` compares `pos` with the chunk's length where the Java
    code's `isFinished` compares it with `buf.length`. It starts through `init`,
    which makes the `code == range` check the Java code does not make. The Java
    decoder rejects such a chunk later: from `code == range`, every bit decodes
    as 1 and keeps `code >= range` (a bit subtracts `bound` from both; direct
    bits leave `code - range >= range` after halving `range`; normalization
    multiplies both by 256 and adds a byte to `code`), so `code` never reaches 0
    and the chunk fails `isFinished`. The check only rejects it sooner.
  - Input arrives in pieces. The chunk header is collected until it is complete,
    an uncompressed chunk is copied as it arrives, and an LZMA chunk's compressed
    data, at most 64 KiB, is collected and then decoded at once, where the Java
    code reads from a stream on demand. Truncated input fails in `end()`, like
    the Java code's `EOFException`. A chunk shorter than the five range coder
    bytes is reported once its data has arrived instead of before.
  - `LzmaDecoder.decode(outLimit, inLimit)` decodes the chunk with `outLimit` at
    its last output byte and `inLimit` at the end of its data. Then `outPos` has
    to equal `outLimit` and the range decoder has to be finished, as the Java
    code requires `isFinished()` and no pending match when the chunk's size is
    reached. A match that crosses the chunk's end throws in `decode`, where the
    Java code leaves it pending; an end marker returns early from `decode` and
    fails the `outPos` check, where the Java code's `repeat` throws on its
    distance. Every case is an error in both.
  - A read past the chunk's data throws in the Java code. Here `inBuf` has
    `INPUT_MARGIN` spare bytes after the largest chunk, and the loop starts a
    symbol only while the position has not passed the end of the data, so a
    symbol that runs over reads at most 49 spare bytes (48 bits and the final
    normalization) and the chunk then fails `isChunkFinished`. Bytes decoded before
    the error can reach a stream's output, as the Java code hands out a chunk's
    earlier bytes before it reaches the error.
  - Position bits come from `outPos`, the number of bytes since the last
    dictionary reset, which is set to 0 where `resetDictionary` runs. The Java code
    reads `lz.getPos()`, its position in a buffer of `getDictSize(dictSize)`
    bytes, a multiple of 16 that `reset()` sets to 0, so the two agree modulo
    16, as in the lzma-decoder.ts entry.
  - The dictionary grows with the output instead of being allocated up front,
    and up to `dictSize` instead of `getDictSize(dictSize)`, which rounds up to
    a multiple of 16 (see "Raw LZMA2"). There is no preset dictionary.
  - A state reset (control `0xA0` to `0xBF`) calls `lzma.reset()` where the Java
    code calls `LZMADecoder.reset()`. That is `LzmaCoder.reset`, which zeroes
    the reps, resets the state and fills the whole probability array: the values
    the Java code's per-array resets write (see "Probabilities reset all at
    once").
  - After an uncompressed chunk the Java code also checks `rc.isFinished()`,
    which cannot fail there: the previous LZMA chunk ended with the same check,
    or no LZMA chunk came yet and the Java range decoder is in its initial,
    finished state. The check is left out.
  - Data after the end of the data (control byte `0x00`) is ignored; the Java
    code doesn't read it either.
- **`createEncoder` in alone-encoder.ts**: it carries only the known-size
  plumbing.

### End of the stream

At the declared size, `AloneDecoder` applies the end condition of
`LZMAInputStream` in its relaxed mode, which the Java code's `.lzma` header
constructor turns on. The range coder must be finished (`code == 0`), or the
next symbol must be an end marker after which it is finished. Anything else is
an error. The decoder decodes that one symbol with an output limit one byte past
the declared size, as the Java code does with `lz.setLimit(1)`. A literal or a
short rep fills the extra byte and a longer match crosses the limit, so both
throw, and the end marker returns before anything is written. A declared size of
0 takes the same path, so its five range coder bytes are read and checked, as
the Java constructor reads them before any output.

This rejects three kinds of stream that the decoder used to accept at the
declared length: corruption after the last symbol the declared size needs, a
declared size smaller than the data, and a size-0 stream without its range coder
bytes. The first two sometimes produced wrong bytes. Nothing else changes:

- _Output._ Decoding up to the declared size is unchanged, and the check runs
  after it, so every byte a stream produces is the byte it produced before.
- _Nothing past the declared size._ Before it decodes the extra symbol, the
  decoder passes every pending byte to the sink, and then it holds the sink
  back. A byte that symbol writes never reaches a stream, as the Java code never
  hands it out. In a contiguous output buffer it can overwrite the first byte
  after a wrap, but only right before the decoder throws.
- _Valid streams._ The encoder's output passes in both forms. Without a marker,
  the range coder is finished at the declared size; with a known size and a
  marker, as `compress()` writes with `endMarker: true`, the extra symbol is the
  marker.
- _Chunked input._ The extra symbol is decoded only when `INPUT_MARGIN` bytes are
  left or the input has ended, like every other symbol. Otherwise the decoder
  keeps the bytes and waits, so splitting the input anywhere gives the same
  outcome.
- _Probability pool._ A size-0 stream now reaches `release()` after its check,
  like every finished stream, and the one-owner argument of the pool entry
  covers it unchanged.

An end marker before the declared size is an error, as in every mode of the
Java decoder, where it reaches the `remainingSize != -1` rethrow. Earlier
versions accepted it by default, and `tolerateEarlyEndMarker` keeps that as an
opt-in, which has no counterpart in XZ for Java. The option skips that one
throw, so the data ends at the marker. Nothing else changes:

- _Other outcomes._ `AloneDecoder` reads the option in two places: the throw
  above, and `start()`, where it decides whether a declared size over
  `maxOutputLength` throws up front ("Output limit" below). Without a limit,
  every other path runs the same code, so every other stream gets the same
  output or the same error.
- _Data past the declared size._ The end condition at the declared size is
  unchanged, so a declared size smaller than the data is still an error.
- _Output._ At the marker, the decoder has written exactly the bytes the data
  encodes. When only the header's size is wrong, that is the encoder's input.

The identity checks decode the malformed set in both modes. Without the option,
every case gets the Java decoder's outcome, except for one reviewed class of
corrupt input that the decoder accepts, described in `fixtures/README.md`, and
`fixtures/generate.ts` stops on any other difference. With the option, a case
whose declared size exceeds its input decodes to exactly that input, and every
other case gets the outcome it gets without the option, down to the error
class.

### Raw LZMA1

`decompressRawLzma1` decodes what `LZMAInputStream`'s raw constructor
`LZMAInputStream(in, uncompSize, lc, lp, pb, dictSize, presetDict)` decodes
without a preset dictionary, with the relaxed end condition turned on when the
size is known. It runs the `.lzma` path: `AloneDecoder.start()` takes the
properties and the size that `decode` would read from a header, without
`tolerateEarlyEndMarker`. For the same properties, size and data, it therefore
behaves as on a `.lzma` stream with that header, and the arguments for that
path carry over. What remains to compare is the part the Java constructor does
differently from its header constructor:

- _Validation._ `lc` 0-8, `lp` 0-4 and `pb` 0-4 are the ranges the Java
  constructor accepts. An unknown size is an omitted `uncompressedSize` here and
  -1 in the Java code. The library differs from the Java constructor in three
  places, the deviations of raw LZMA1:
  - It accepts dictionary sizes up to `2^32 - 1`, the most a container can
    store, where the Java code throws an `IllegalArgumentException` above
    `DICT_SIZE_MAX` (`0x7FFFFFF0`). It allocates no more for them: the
    dictionary is capped by a known size and grows with the output either way.
  - It takes a known size up to `2^53 - 1` and throws a `RangeError` above it,
    where the Java code takes any `long`. The `.lzma` header has the same cap.
  - The Java code rounds the dictionary up to a multiple of 16 bytes
    (`getDictSize`), and `repeat` accepts distances up to that rounded size.
    Here the dictionary is the size given, at least 4 KiB, without the
    rounding. In data longer than a dictionary
    whose size is not a multiple of 16, a distance between the two sizes is an
    error here and accepted by the Java code. An encoder never writes one,
    because its distances stay below the dictionary size it declares. The
    `.lzma` path has the same difference.
- _End of the data._ With a known size, the relaxed end condition applies at
  that size (previous section). An end marker before it is an error in every
  mode of the Java code, where it reaches the `remainingSize != -1` rethrow, and
  it is an error here, as on the `.lzma` path by default. With an unknown size,
  the data has to end with a marker in both.
- _Size 0._ The Java constructor reads the five range coder bytes and checks the
  end condition. So does the library, because a size of 0 takes the general
  path (previous section).
- _Memory estimate._ `getLzma1MemoryUsageKb` is
  `LZMAInputStream.getMemoryUsage(dictSize, lc, lp)`, with a `Kb` suffix for the
  unit, as on `memoryLimitKb`. Both compute
  `10 + getDictSize(dictSize) / 1024 + ((2 * 0x300) << (lc + lp)) / 1024`, where
  `getDictSize` rounds `max(dictSize, 4096)` up to a multiple of 16. Java's
  `(d + 15) & ~15` equals `Math.ceil(d / 16) * 16` for every `d` up to
  `DICT_SIZE_MAX`, and Java's division of non-negative ints is `Math.floor`, so
  the estimates are equal wherever the Java code gives one. Above
  `DICT_SIZE_MAX`, `Math.ceil` stays exact where `& ~15` would turn negative.
  `(2 * 0x300) << 12` is below 2^23, so the shift does not wrap. The raw Java
  constructor takes no limit; the library checks `memoryLimitKb` before it
  allocates anything, as the Java header constructor checks its limit.
- _Recorded cases._ `fixtures/raw-malformed.json` holds the Java decoder's
  outcome for the unchanged, truncated, bit-flipped and resized bodies of four
  `.lzma` fixtures, and the library's outcome has to match it on every case.

Nothing else changes. `start()` is the method `decode` already called, now
public. `decompressData` takes the properties as an optional `header` and passes
it to `start()` before the data; without one it runs as before, so `.lzma` data
takes the same path.

### Raw LZMA2

`decompressRawLzma2` decodes what `LZMA2InputStream(in, dictSize)` decodes,
with two deviations, both about the dictionary size:

- The Java code accepts a dictionary size from `DICT_SIZE_MIN` (4096) to
  `DICT_SIZE_MAX` (`0x7FFFFFF0`) and throws an `IllegalArgumentException` above
  it. The library accepts sizes up to `2^32 - 1`, which the LZMA2 properties
  byte can state (`n = 40`). The dictionary grows with the output, so a large
  size costs nothing until the output does.
- The Java code rounds the dictionary up to a multiple of 16 bytes and accepts
  distances up to the rounded size, as for raw LZMA1. The properties byte states
  multiples of 16 below `n = 40`, so only a `dictSize` the caller picks leaves a
  gap.

`getMemoryUsageKb` rounds with `Math.ceil` as `getLzma1MemoryUsageKb`
does, so its estimate equals the Java code's up to `DICT_SIZE_MAX` and stays
exact above it. The `.lzma2` fixtures, XZ for Java's LZMA2 output for nineteen
corpus cells, decode to their inputs, and on the raw LZMA2 cases of
`fixtures/raw-malformed.json` the library's outcome matches the Java decoder's
on every case.

Nothing else changes for `.lzma` data. `buf`, `pos`, `start`, `wrapped` and
`onBufferEnd` of `LzDecoder` lose `private`, which changes no emitted code, and
`INPUT_MARGIN` is exported unchanged.

### Async compression

`compressAsync` passes its input to the same `AloneEncoder` as `compress`,
created with the same options, size and pool flag, but in slices of 16 KiB, and
awaits `onProgressAsync` between them. Without a callback it runs `compress`'s
code. No ported file changes. XZ for Java's `LZMAOutputStream`, whose
constructor takes the size as `AloneEncoder`'s does, accepts writes of any size,
and the encoder's design makes its output independent of how the input is
divided. The argument for this port:

- _Every match-finder step sees `matchLenMax` bytes ahead until `finish()`._
  `keepSizeAfter` is `extraSizeAfter + matchLenMax`: `OPTS` (4096) plus 273 in
  normal mode, 272 plus 273 in fast mode. Before `finish()`, `readLimit` is at
  most `writePos - keepSizeAfter` (it stays -1 until `writePos` reaches
  `keepSizeAfter`). `encodeSymbol` starts a symbol only while
  `hasEnoughData(readAhead + 1)` holds, and `encodeInit` encodes the first
  literal only if `hasEnoughData(0)` holds, so every symbol starts at a position
  `s` with `writePos - s >= keepSizeAfter`. While choosing it, the normal
  encoder moves the match finder at most `OPTS - 1` positions past `s` (the
  optimum search stops below `optEnd`, which stays at most
  `min(getAvail(), OPTS - 1)` as the hazard checklist shows, and its early
  returns skip at most 272 positions), and the fast encoder at most 272, through
  `skip(len - 1)`. So at every match-finder position `p`,
  `writePos - p >= matchLenMax`.
- _So the amount of input written never decides anything._ With that much
  lookahead, `movePos` never defers a position (it defers only when fewer than
  `matchLenMax` bytes remain and the encoder isn't finishing), so `pendingSize`
  stays 0 and `processPendingBytes` does nothing. The match finders'
  `matchLenLimit` and `niceLenLimit` are `matchLenMax` and `niceLen`, and the
  encoders' `Math.min(lz.getAvail(), MATCH_LEN_MAX)` and
  `Math.min(lz.getAvail(), OPTS - 1)`, both read at `s`, give the constant.
  Every other read of the input stays within those limits. So each symbol is a
  function of the coder's state and the input's bytes, which are the same
  however the input was divided.
- _The same symbols in the same order._ The encoder encodes every symbol it can
  as soon as the input allows. A symbol that starts at least `keepSizeAfter`
  bytes before the end of the input is chosen as above, whether a `write` or
  `finish()` encodes it; `setFinishing` only raises `readLimit` to
  `writePos - 1` and lets `movePos` use up the last `matchLenMax` bytes, which
  these symbols don't reach. Later symbols are encoded only by `finish()`, once
  all of the input is written, in both cases. Slicing changes when each symbol
  is encoded, relative to the writes, and not the symbol, so every probability,
  price and output byte is the same.
- _Window moves._ When the input is larger than the encoder's buffer,
  `fillWindow` moves the window as the read position nears the buffer's end, and
  slicing can change when that happens, and so where each byte sits in the
  buffer. The output doesn't depend on that position. `moveWindow` keeps the
  offset a multiple of 16, so `getPos()` keeps the low 4 bits that select
  `posState` and the literal position. The match finders store positions as
  `lzPos`, a counter of their own, not a buffer index, and read the buffer
  relative to `readPos`. And the window keeps `keepSizeBefore` (`dictSize` plus
  `extraSizeBefore`) bytes before the read position, so every distance a match
  finder accepts (below `cyclicSize`) still reaches the same byte. So does every
  backward read of the encoders themselves (`getByte`), which reaches at most a
  rep distance plus the read-ahead behind the read position; `extraSizeBefore`
  is sized for that read-ahead. These are the Java code's `moveWindow` and match
  finders.
- _The pool._ The encoder is created after the first callback returns. Its
  constructor takes a pooled encoder with `get` and `delete`, and only
  `finish()` returns it to the pool, after the last slice. The constructor,
  `write` and `finish()` don't await, so no other call runs between a `get` and
  its `delete`. While a call awaits its callback, its encoder is in no pool, so
  interleaved calls never share one, and a call cancelled before `finish()`
  never returns its encoder. As for `compress`, a pooled encoder is restarted
  with `restart` before use.

### Async decompression

`decompressAsync` and `decompressRawLzma1Async` decode with the same
`AloneDecoder` as `decompress` and `decompressRawLzma1`, made by
`createOneShotDecoder`, which `decompressData` also calls, so both paths build
the same sink and output collection. Without a callback they run
`decompressData`. With one, `decodeInMemory` decodes the whole input, which is
all in memory, and the driver awaits `onProgressAsync` each time it pauses,
after about 256 KiB of output. One ported file changes: `LzmaDecoder.decode`
takes an optional pause point, used only in its loop bound
`stopAt = Math.min(pauseAt, outLimit)`. XZ for Java's `LZMAInputStream` lets its
caller read any amount at a time and stops in the middle of a match when it has
to (`pendingLen`). Here a pause waits for the end of the current symbol, so a
step overshoots the threshold by at most 272 bytes. The output and the errors
are the same as without pauses:

- _Callers without a pause point are unchanged._ The pause point defaults to
  `outLimit`, so `stopAt` is `outLimit` and the loop is the old one, for the
  LZMA2 decoder, for the probe for an end marker after the declared size, and
  for `write()` and `end()`, whose `decode` passes `Infinity`.
  `AloneDecoder.decode` treats a stop as a pause only when `outPos` has reached
  the pause point, so with `Infinity` it never pauses and runs as before.
  `decompressData` runs the same statements as before, moved into
  `createOneShotDecoder`.
- _A pause splits the loop at a symbol boundary._ Each iteration decodes one
  whole symbol, and between symbols the decoder's state is all in fields:
  `state`, `reps`, `outPos` and the probabilities of `LzmaDecoder`, `range`,
  `code` and `pos` of the range decoder, and the LZ window. A pause leaves the
  loop where the next iteration would have started, and the next call starts the
  loop there. A pause happens only below the declared size and without an end
  marker, so another symbol has to follow, as it would have without the pause.
  This is the stop the `Decompress` stream already makes at every chunk
  boundary, with a second condition.
- _The extra normalization reads nothing new._ `decode` ends with
  `rc.normalize()`, which reads a byte when `range` is below `TOP_VALUE` (2^24).
  Without the pause, the next symbol's first bit, decoded in `decodeLiterals`,
  would have started with the same normalization, in the same state, so the same byte is read at the same
  point, and a truncated stream throws the same error there. After it, `range`
  is at least `TOP_VALUE`, so the next bit's normalization does nothing.
  That holds because probabilities stay between 31 and 2017 under the update
  rules: after a bit, `range` is at least 31 times `range >>> 11`, so at least
  `31 << 13` for a normalized `range`, and after a direct bit at least 2^23, so
  one normalization, a multiplication by 256, brings either above 2^24.
- _The range decoder resumes on the same bytes._ The driver passes the same
  `data` to every `decodeInMemory` call, and the public functions ask the caller
  not to change it until the promise settles. A resumed call skips `setInput`,
  because `paused` is set, and skips the header, which has been read, so
  `rc.pos` stays where the last call left it. `inLimit` is `Infinity` in every
  call, because `isLast` is true.
- _The end checks are the same._ A pausing call returns before them. Otherwise
  `decode` runs them as before, on the decoder state an unpaused decode would
  have reached. `decodeInMemory` passes `isLast` as true from its first call and
  throws `Truncated input` when a call neither pauses nor finishes, as `end()`
  does. The synchronous path decodes the same data in two calls, `write()` and
  then `end()`. `write()` starts a symbol only while at least `INPUT_MARGIN`
  (64) bytes are left, more than the 49 a symbol can read (lzma2-decoder.ts
  entry), so it also stops only between symbols, and `end()` continues on the
  rest of the same bytes. The previous bullets cover that stop as they cover a
  pause, so both paths reach the end checks in the same state.
- _The same bytes reach the output._ The sink receives the decoded bytes in
  order, in chunks that `LzDecoder` passes on when its buffer ends and at the
  flushes in `decode`; a pausing call returns before its flush. How the bytes
  are split into chunks differs between the paths (the synchronous one also
  flushes at the end of `write()`) and doesn't matter: the output collection
  appends each chunk to an `OutputBuffer`, or, for a contiguous buffer, keeps
  the end of the last one, whose bytes all lie in one buffer.
- _The pool._ `start()` takes a probability array from the spares. For `.lzma`
  data it runs when the first `decodeInMemory` call reads the header, and for
  raw LZMA1 data the driver calls it, both after the first callback returns.
  `release()` returns the array in the call that sets `done`, the driver stops
  calling `decodeInMemory` once it returns true, and a call cancelled before
  that drops its decoder and the array with it. Neither `start()`,
  `decodeInMemory` nor `release()` awaits, so the one-owner argument of
  "Probability arrays reused between one-shot decoders" holds for interleaved
  calls.

`decompressRawLzma2Async` decodes with the same `Lzma2Decoder` as
`decompressRawLzma2`. Both get it from `createLzma2OneShotDecoder`, so both
paths build the same sink and output collection. Without a callback, the async
function runs `decompressRawLzma2Data`. With one, `decodeInMemory` decodes the
whole input, which is all in memory, and stops once the output reaches the pause
point. The driver then awaits `onProgressAsync` and sets the next pause point
`DECOMPRESS_SLICE_SIZE` bytes past the output so far. One ported file changes:
the loop of `Lzma2Decoder.write` moves into a private method,
`decode(input, pos, pauseAt)`. It starts at `pos` and returns the position it
reached. It has one more loop condition, `outputLength < pauseAt`, where
`outputLength` counts the bytes each step decodes. Unlike LZMA1, a pause doesn't
stop inside `LzmaDecoder.decode`. With the whole input available, every step
that produces output completes its chunk, so a pause comes at the end of a
chunk, at most 2 MiB past the pause point. The output and the errors are the
same as without pauses:

- _`write` is unchanged._ It calls `decode` with `pos` 0 and `pauseAt`
  `Infinity`, so the extra condition always holds and the loop is the old one.
- _A pause is a split of the input._ `decode` checks its condition only at the
  top of the loop, between steps. After every step, the decoder's state is all
  in fields: the chunk header collected so far, the sizes left in the chunk,
  `inBuf` and `inPos`, the reset flags, `outPos`, the LZMA state and the
  dictionary. `write` already stops at such a point at the end of every piece of
  input that the stream receives, and the next `write` starts at position 0 of
  the next piece. A pause stops at the same kind of point. The next call
  continues on the same `input` from `inputPos`, and the public functions ask
  the caller not to change `input` until the promise settles. So a decode with
  pauses runs the same steps as `write` would, given the input split at the
  pause positions, and the decoder handles input split anywhere
  (lzma2-decoder.ts entry).
- _The end checks are the same._ The chunk checks run inside the steps, as
  before. `decode` stops early only on the pause condition, so `decodeInMemory`
  returns `false` only when the data hasn't ended and input is left. Otherwise
  it calls `end()`, which throws `Truncated input` if the end marker hasn't been
  read, as `decompressRawLzma2Data` does after `write`. Both paths ignore input
  after the end marker, because the loop stops at `endReached`.
- _The same bytes reach the output._ The loop flushes the dictionary after every
  step, so the sink receives the same bytes after each step on both paths. The
  output collection appends them in order. The `limitSink` wrapper sees the same
  byte counts, so `maxOutputLength` throws at the same chunk.
- _Cancellation and interleaved calls._ The decoder is created after the first
  callback returns, and LZMA2 doesn't use the probability spares, so concurrent
  calls don't share anything. A call cancelled at a callback drops its decoder.

### Output limit

`maxOutputLength` has no counterpart in XZ for Java. For `.lzma` and raw LZMA1
data, which both decode through `AloneDecoder`, it changes four things, all
outside the ported files:

- _A declared size over the limit._ By default, `start()` first calls
  `checkDeclaredSize`, which throws an `OutputLimitError` if the header's size,
  or the `uncompressedSize` of raw LZMA1, is over the limit, before anything is
  allocated or taken from the probability spares. Raw LZMA1 has no
  `tolerateEarlyEndMarker`, and `resolveRawLzma1Options` also checks it with the
  other options, as it checks `memoryLimitKb`, so that the async functions
  reject it before the first `onProgressAsync` call. With
  `tolerateEarlyEndMarker`, an end marker can still end the data within the
  limit, so `start()` leaves such a size to the cap and the counter, as for an
  unknown size.
- _Counting the output._ The sink wrapper in `start()` adds up the chunk lengths
  and throws an `OutputLimitError` before passing on a chunk that would exceed
  the limit. Bytes held back by `done` lie past the declared size, so they
  aren't counted. With a known size, the count can only exceed the limit if the
  size is over it, which only `tolerateEarlyEndMarker` lets through, so the
  error reports that size as `declaredSize`, as `checkDeclaredSize` does.
- _The dictionary_ is capped at `maxOutputLength + 1` bytes. The sink receives
  bytes only when the buffer ends and at the flushes in `decode`, which a
  one-shot call reaches only near the end of its input. Without the cap, a
  dictionary of up to 4 GiB, or one as large as a declared size over the limit,
  could fill before the counter saw any of it. With the cap, the buffer ends at
  `maxOutputLength + 1` bytes and passes them to the sink, which throws. A
  dictionary that is already no larger, including any for a known size within
  the limit, is unchanged, and it wraps every `dictSize` bytes.
- _The output collection._ `createOneShotDecoder` sizes its first `OutputBuffer`
  at four times the input with an unknown size, which junk after a valid stream
  can make far larger than the output, and at the declared size up to 16 MiB
  with a known one, which `tolerateEarlyEndMarker` lets exceed the limit. The
  limit caps both.

Nothing else changes:

- _Without the option._ The limit is `Infinity`, so `checkDeclaredSize` never
  throws, the caps change nothing and the count never exceeds the limit. The
  counter costs an addition and a comparison per chunk.
- _With and without `tolerateEarlyEndMarker`._ The two modes differ only for a
  known size over the limit: by default the decoder throws before decoding, and
  with the option it decodes the data as if the size were unknown, so a stream
  that an end marker ends within the limit decodes as it does without a limit.
- _Output within the limit._ With a known size within the limit, the dictionary
  is already no larger than the size, so neither cap applies. Otherwise the cap
  changes the dictionary only if it is larger than `maxOutputLength + 1` bytes,
  and then output within the limit reaches neither the capped size nor the
  original one, so neither buffer wraps. Before a wrap, `repeat` checks
  distances against `pos`, not the buffer size, the buffer holds output byte `i`
  at index `i` whatever its size, and the indexes from `pos` on, which `getByte`
  reads at the start of a stream, hold zeros. So the decoder writes the same
  bytes and reaches the same end checks and errors. The capacity of the output
  collection only decides when it grows.
- _Output over the limit._ If the cap applies, the previous bullet's argument
  holds for the first `maxOutputLength + 1` bytes, so a stream that fails before
  then fails with the same error, and one that gets there throws an
  `OutputLimitError` when the buffer ends. That includes a tolerated declared
  size of exactly `maxOutputLength + 1`, where the capped dictionary holds the
  whole declared output at once (`contiguousOutput`): its buffer ends at the
  same byte. If the cap doesn't apply, the decoder is unchanged, and the counter
  throws at the next flush, at most `dictSize` bytes after the output exceeds
  the limit, unless the stream fails first.
- _The pool._ An `OutputLimitError` drops the decoder with its probability
  array, as any other error does, which the one-owner argument of "Probability
  arrays reused between one-shot decoders" covers. One from `checkDeclaredSize`
  comes before the array is taken.

Raw LZMA2 data doesn't declare its size, so only the counter applies.
`decompressRawLzma2` and `DecompressRawLzma2` wrap their sink with `limitSink`,
which counts the output like the sink wrapper in `start()`, with `declaredSize`
undefined. None of the ported files change. The wrapper only reads the chunks it
receives, and either passes them on unchanged or throws, so it can't change what
`Lzma2Decoder` decodes or which errors it throws before the limit. Without the
option, the limit is `Infinity`, so the wrapper never throws. The dictionary
doesn't need a cap. `write` flushes after every LZMA2 chunk, whose uncompressed
size is at most 2 MiB, so the counter throws within 2 MiB of output after the
limit is exceeded, unless decoding fails first. The dictionary buffer grows with
the output by doubling, so before the error its capacity can reach twice the
bytes decoded, about `2 * (maxOutputLength + 2 MiB)`. The option limits the
output, not the memory. `decompressRawLzma2` caps its first `OutputBuffer` at
the limit, as `createOneShotDecoder` does.

`outputLimitChecks` in `fixtures/identity.ts` tests this on every committed
`.lzma` fixture, half of them with an unknown size, every `.lzma2` fixture and
every malformed `.lzma`, raw LZMA1 and raw LZMA2 case, decoding the `.lzma` data
both with and without `tolerateEarlyEndMarker`: 1,919 cases. At a limit of the
output's length, the output is unchanged, and one byte less throws an
`OutputLimitError`. For a fixture with a known size, one byte less with the
option is the tolerated `maxOutputLength + 1` case above. A case that fails
without a limit fails the same way under a limit nothing reaches.

### Java-to-JS hazard checklist

- **Signed versus unsigned shifts:** every Java `>>>` kept as `>>>`; `>>` only
  where Java has it (`prevByte >> (8 - lc)`, `distSlot >> 1`), on non-negative
  operands, and in the masked probability updates, where the operand can be
  negative and `>>` rounds down; see "Bits of literals and distances without a
  branch" and "Range encoder in int32 with immediate carries".
- **Int overflow and truncation:** `range`, `code`, `low` and `bound` are int32
  values that stand for unsigned ones: `| 0` or a shift follows every sum, `>>> 0`
  goes on both sides of every ordered comparison, and `Math.imul` is exact because
  `(range >>> 11) * prob < 2^32`; price sums stay below 2^30
  (`INFINITY_PRICE`) and fit int32.
- **`long` handling:** `RangeEncoder.low` and `cacheSize` are the only Java
  longs. `low` is an int32 whose carry goes to the written bytes at once, and
  `cacheSize` is computed from them when it is needed; see "Range encoder in
  int32 with immediate carries".
- **Byte sign extension:** all byte reads come from `Uint8Array` (0..255), so
  Java's `& 0xFF` masks are implicit; byte equality comparisons are unaffected
  by Java's signed bytes; BT4 and HC4's ordered comparison uses the unsigned
  values directly, as Java's masked values do.
- **Integer division:** Java `/` on ints appears in constants and table setup,
  where the operands divide exactly, and in the memory estimates and LZMA2's
  properties byte, where `Math.floor` or `| 0` of a non-negative quotient below
  2^31 is Java's truncating division.
- **Typed-array narrowing:** probability stores rely on `Uint16Array` masking
  exactly like Java's `(short)` casts (the values stay in 0..2047 anyway);
  `reps`, `Matches` and price tables on `Int32Array` wrap like Java ints, and
  the end-marker `-1` round-trips through `Int32Array` intentionally.
- **Zero-initialization:** typed arrays zero-fill like Java arrays; the hash
  tables and chains depend on it, and `clear()` restores it for reuse; `Optimum`
  fields initialize to Java's default values.
- **int32 `<<` wrap sites,** verified one by one:
  `(2 | (distSlot & 1)) << footerBits` (a negative base for slot 63, intended),
  `symbol << 1` chains (bounded below 2^17), `matchByte << 1` (bounded below
  2^17 within a literal), `result << 1` and `direct << 1` in direct bits (bounded below 2^27),
  `(1 + zero) << i` in reverse trees (below 2^5), `bound << 1` (wraps; only its
  value modulo 2^32 is used),
  LZMA2's `(control & 0x1F) << 16` (below 2^21) and `bytes[pos] << 8` (below
  2^16), and the memory estimates' `(2 * 0x300) << (lc + lp)` (below 2^23).
- **Output positions:** `outPos` counts output bytes or, for LZMA2, the bytes
  since the last dictionary reset. It is at most one past a declared size, which
  is at most 2^53 - 1, or a count of bytes actually written, so it stays an
  integer of at most 2^53, which doubles hold exactly. The
  position masks apply `&`, which takes it modulo 2^32 through ToInt32 and so
  keeps its low bits for every such integer.
- **Array bounds.** Java throws `ArrayIndexOutOfBoundsException` on an
  out-of-range index; a typed array silently drops an out-of-range write and
  reads `undefined`, which then compares unequal to every byte or turns
  arithmetic into `NaN`. So an escaped index that would crash the Java code can
  corrupt the port's output instead. XZ for Java commit `ac1aeb1` (included in
  the pinned commit) is an instance of the class: it fixed an index escape in
  `MatchLength.java`'s word-at-a-time match-length reader, a part of that file
  the port does not translate (the port uses the byte loop). The computed-index
  sites of the translated files:
  - _Index values._ Every computed index in the translated files is computed by
    a statement that corresponds to a Java statement, from values that the
    translation keeps equal (the integer-semantics items above). So for the same
    input, every index the port computes is the index the Java code computes,
    and an index the Java code never takes out of range is never out of range in
    the port, provided the port's array is at least as long as the Java code's.
    What remains to check is the allocations and the sites without a Java
    counterpart.
  - _Allocations equal to the Java code's:_ probability arrays (`isMatch`,
    `isRep*`, `isRep0Long`, `distSlots`, the ten `distSpecial` trees,
    `distAlign`, literal subcoders of `0x300`, length coders'
    `choice`/`low`/`mid`/`high`), price tables (`fullDistPrices[4][128]`,
    `distSlotPrices[4][64]`, where the Java code has only the slots of `dictSize`,
    both flat; `alignPrices[16]`,
    length prices per position state), `reps[4]`, `Matches(niceLen - 1)`, the
    hash tables (`1 << 10`, `1 << 16`, `getHash4Size(dictSize)`), the HC4 chain
    (`cyclicSize`) and the BT4 tree (`cyclicSize * 2`), all with the same
    `dictSize` the Java code is given.
  - _`opts` under the known-size cap_ (`lzma-encoder-normal.ts`; the Java code
    always allocates 4096). With a known input of N bytes the API code allocates
    `min(sizeClass + 2, 4096)` entries, where `sizeClass` is the least power of
    two at least `max(N, 64)`. Every index `getNextSymbol` and its helpers touch
    is at most `optEnd`; at the start of a block
    `optEnd <= min(lz.getAvail(), 273)`; in the loop, `avail` starts at
    `A0 = min(lz.getAvail(), 4095)` and decreases by one per position, and every
    write lands at `optCur + 1 + len` (literal + rep0, `len <= avail - 1`),
    `optCur + len` (`len <= avail`, matches shortened to `avail`), or
    `optCur + len + 1 + len2` (`len2 <= avail - len - 1`), each at most
    `optCur + avail = A0`. `lz.getAvail()` counts bytes from the read position
    to the end of the written input, at most N. So every index is at most
    `min(N, 4095) <= sizeClass + 1`, inside the allocation.
  - _The LZ encoder window under the known-size cap_ (`lz-encoder.ts`). The
    buffer is
    `min(keepSizeBefore + keepSizeAfter + reserve, sizeClass + keepSizeAfter)`
    bytes; the first term is the Java code's size. When the cap applies, the
    read position stays below `N <= sizeClass`, so the window never moves
    (`readPos >= buf.length - keepSizeAfter` is never reached), exactly as in
    the Java code, whose larger buffer does not move either; positions are
    absolute in both. Writes are clamped by `fillWindow` to the buffer. Every
    read (`getByte`, `getMatchLen`, the match finders'
    `buf[readPos ± ...]`) addresses written data at a distance the Java code
    also reads, and reads ahead at most `lenLimit <= avail` bytes, so it stays
    below `writePos <= buf.length`. `getMatchLen` is the byte loop, and
    `getLongMatchLen` reads a word only if all of it is below the limit, so the
    over-read that `ac1aeb1` fixed has no counterpart here.
  - _The decoder dictionary_ (`lz-decoder.ts`; growing buffer, no Java
    counterpart). `repeat` throws unless `dist < history` (the written bytes, or
    the full buffer once wrapped), before any index is formed, so `back` lies in
    `[0, buf.length)`. `getByte(dist)` is called with 0 (the previous byte; at
    position 0 it reads the last slot, which a new buffer has zero-initialized
    and `resetDictionary` zeroes, as the Java code reads the slot
    `LZDecoder.reset` zeroes) or with `reps[0]`. That is 0, or a distance a
    `repeat` validated since the current `LzmaDecoder` was created or last
    `reset()`, against a history that has only grown since. A dictionary reset
    is the one place the history shrinks, to zero, and only LZMA2 makes one.
    `resetDictionary` comes with `needProps`, so before the next LZMA symbol a
    chunk with properties has to come, and `decodeProps` creates a new
    `LzmaDecoder` whose reps start at 0; uncompressed chunks in between never
    call `getByte`. `repeat`, `copyUncompressed` and
    `decodeLiterals`, which reads and writes the buffer itself, grow or flush it
    when `pos` reaches its end, before the next write.
  - _Range coder streams_ (no Java counterpart): the encoder calls
    `ensureCapacity` before it writes, for as many bytes as the call can write; the decoder's `readByte` throws an
    explicit truncation error when the input is exhausted instead of indexing
    past it. `decodeLiterals` and `decodeMatch` read a missing byte as 0, and
    that error follows before the result is used (see "Runs of literals and whole matches decoded
    in place").
  - _LZMA2 buffers_ (`lzma2-decoder.ts`). The chunk header goes into a 6-byte
    array at `headerPos`, below the header's size of at most 6 by the copy
    limits. An LZMA chunk's data goes into `inBuf` at `inPos`, with each copy
    limited to `compressedSize - inPos` and `compressedSize` at most 65536,
    below `inBuf.length`; the range decoder reads at most 49 bytes past the
    data (lzma2-decoder.ts entry), inside the 64 spare bytes.
    `copyUncompressed` copies at most `buf.length - pos` bytes per step and
    calls `onBufferEnd` when `pos` reaches the end, as `repeat` does.
  - _Bit-tree and table indices from decoded data:_ tree walks stay inside their
    tree by construction (each level doubles the index, up to the tree's size),
    a decoded `distSlot` is below 64 and selects `distSpecial[distSlot - 4]`
    only for slots 4 to 13, `state` stays in 0..11 through `State`'s
    transitions, and `posState` and the literal subcoder index are masked. These
    are the Java code's values on the same input, as above.

## Behavior-preserving transformations

Each entry below changes how the translated code stores data or where it does
work, and argues that behavior is unchanged for every input. Each applies to the
code as the entries before it leave it. An entry that only prepares the next one
says so.

### Probabilities in one flat array

Change, in `lzma-coder.ts`, `range-encoder.ts`, `range-decoder.ts`,
`lzma-encoder.ts` and `lzma-decoder.ts`: all probabilities of a coder live in
one `Uint16Array`, in the layout the LZMA SDK and liblzma use.

1. `lzma-coder.ts` defines the layout: `IS_MATCH` 0, `IS_REP` 192, `IS_REP0`
   204, `IS_REP1` 216, `IS_REP2` 228, `IS_REP0_LONG` 240, `DIST_SLOT_OFFSET`
   432, `DIST_SPECIAL` 688, `DIST_ALIGN` 802, `MATCH_LEN` 818, `REP_LEN` 1332,
   `LITERAL` 1846; within a length coder `LEN_CHOICE` 0, `LEN_CHOICE2` 1,
   `LEN_LOW` 2, `LEN_MID` 130, `LEN_HIGH` 258, `LEN_SIZE` 514; and
   `distSpecialOffset(distSlot, base) = DIST_SPECIAL + base - distSlot - 1`.
   `LzmaCoder(lc, lp, pb)` allocates `probs` with `probsSize(lc, lp)` entries;
   `probsSize` reads `LITERAL + (0x300 << (lc + lp))`, the same value as before.
   `LiteralSubcoder(probs, literalOffset)` and `LengthCoder(probs, coder)` hold
   the outer coder's array and their offset in it; literal subcoder `i` is at
   `LITERAL + 0x300 * i`. Each `reset()` fills the regions of the arrays it used
   to fill, at the same call sites.
2. The range coder's tree methods and tree price functions take
   `(probs, offset, bits, ...)`, where the tree size used to come from
   `probs.length`; the literal loops in `LiteralSubencoder.encode` and
   `LiteralSubdecoder.decode` index the array at the subcoder's `literalOffset`
   plus their former index.
3. Every access in the encoder and decoder names the array slot:
   `isMatch[state][posState]` becomes
   `probs[IS_MATCH + (state << 4) + posState]`, `isRep*[state]` becomes
   `probs[IS_REP* + state]`, a tree becomes its offset and bit count
   (`DIST_SLOT_OFFSET + (distState << DIST_SLOT_BITS)` with 6 bits,
   `distSpecialOffset(distSlot, base)` with the footer bits, `DIST_ALIGN` with
   `ALIGN_BITS`, `coder + LEN_LOW + posState * LOW_SYMBOLS` and
   `coder + LEN_MID + posState * MID_SYMBOLS` with 3 bits, `coder + LEN_HIGH`
   with 8 bits), and the literal loops add `literalOffset`. Classes, loops and
   loop forms are unchanged.
4. Names: `DIST_SLOT_OFFSET` is the slot trees' region and `DIST_SLOT_BITS`
   their bit count; the Java code's `DIST_SLOTS` (the number of slots) keeps its
   name and expression. The literal loops keep the Java code's local `offset`,
   so a subcoder's base is `literalOffset`.
5. `LzmaDecoder` no longer declares its own `probs` field, which read
   `undefined`; the reuse parameter's explanation moves to the constructor.

Argument:

- _The mapping is one-to-one on used elements._ `isMatch[s][p]` maps to
  `16s + p`, `isRep[s]`, `isRep0[s]`, `isRep1[s]`, `isRep2[s]` to their base
  plus `s`, `isRep0Long[s][p]` to `240 + 16s + p`, `distSlots[d][j]` to
  `432 + 64d + j`, `distAlign[j]` to `802 + j`; a length coder at `c` maps
  `choice[0]`, `choice[1]` to `c`, `c + 1`, `low[p][j]` to `c + 2 + 8p + j`,
  `mid[p][j]` to `c + 130 + 8p + j`, `high[j]` to `c + 258 + j`, with `c` 818 or
  1332; literal subcoder `i` maps its `probs[j]` to `1846 + 0x300 i + j`. With
  `s < 12`, `p < 16`, `d < 4` and the former array lengths as bounds on `j`,
  each family fills exactly the half-open interval up to the next base, so the
  families are disjoint and together cover `[0, probsSize)`. The `distSpecial`
  tree of slot `s` (footer bits `f = (s >>> 1) - 1`, base
  `b = (2 | (s & 1)) << f`) maps its index `j` to `687 + b - s + j`. Its used
  indices `1 .. 2^f - 1` land on `[688 + b - s, 686 + b - s + 2^f]`, and the
  next slot's base is `b + 2^f`, so consecutive trees abut and the used entries
  of all ten trees are exactly `[688, 801]`, 114 distinct slots. Each tree's
  index 0 lands on the previous tree's last used slot (for slot 4, on the last
  slot-tree entry, 687), but index 0 of a tree is never read or written: every
  tree walk and tree price starts at index 1 and only moves to larger indices.
- _Every access reaches the mapped slot, in the same order._ Single-bit models:
  each `encodeBit`, `decodeBit` and `getBitPrice` on `a[x]` or `a[s][p]` becomes
  the same call on the mapped slot, with the same state and position values.
  Trees: the old methods walked a tree-local index from 1 and read and wrote
  `probs[index]`; the new ones walk the same tree-local index and read and write
  `probs[offset + index]`. The bound that came from `probs.length` comes from
  `1 << bits`, and at every call site `bits` is the logarithm of the former
  array's length: slot trees 64 and 6, align tree 16 and `ALIGN_BITS` 4, `low`
  and `mid` 8 and 3, `high` 256 and 8, the special tree of slot `s` `2^f` and
  `f`. So `mask`, the marker bit `symbol |= 1 << bits`, the decoder's loop test
  and its final subtraction take the same values. In `updateDistPrices`, the
  loop bound `limit`, formerly the special tree's length, is `1 << footerBits`,
  the same number. The encoder passes the special tree's `base` as computed
  above; the decoder passes `reps[0]`, which holds exactly
  `(2 | (distSlot & 1)) << limit`, the base, when the call's arguments are
  evaluated (the `|=` reads `reps[0]` before evaluating its right side and
  writes only after the tree is decoded). Literals: the old loops indexed the
  subcoder's array with `symbol >>> 8`, or `offset + matchBit + (symbol >>> 8)`
  for matched literals (`offset + matchBit + symbol` in the decoder); the new
  ones add the subcoder's `literalOffset`, whose subcoder index comes from the
  same `getSubcoderIndex`. Same values, same order, same number of iterations.
- _Bounds._ An out-of-range typed-array index would silently read `undefined` or
  drop a write instead of throwing (hazard checklist). Every mapped index lies
  inside its family's interval, because the structured index it replaces was
  inside the former array: those indices are the Java code's on the same input
  (`state` below 12 through `State`, masked `posState`, `distState` below 4,
  tree walks below the tree size, a decoded slot below 64 selecting a special
  tree only for slots 4 to 13), and the literal subcoder index from
  `getSubcoderIndex` is below `2^(lc + lp)`, the number of subcoders, so the
  largest literal index is below `probsSize(lc, lp)`, the array's length.
- _No new sharing._ Distinct used elements have distinct slots, so no write
  reaches a slot that another used element reads; the only shared slots are the
  special trees' never-accessed index 0 entries.
- _Reset._ The old resets set every element of every array to `PROB_INIT`; the
  new ones fill the regions `[0, 818)` (in the nine former model families'
  intervals), each length coder's `[c, c + 514)` (in the former `choice`, `low`,
  `mid` and `high` intervals) and each literal subcoder's `0x300` entries, at
  the same call sites and in the same order. Their union is the whole array, so
  every used element is `PROB_INIT` after a reset exactly when it was before.
  Before the first reset the array is zero-filled, as the former arrays were,
  and both encoder and decoder constructors reset before any use.
- _Construction._ With `target` ES2022, class fields are defined after `super()`
  returns. `LzmaCoder`'s constructor assigns `probs` before any subclass field
  initializer runs, so `LzmaDecoder`'s length decoder initializers and the
  encoder's and decoder's constructor bodies receive the array. No subclass
  declares `probs`, `literalOffset` or `coder`, which would redefine them as
  `undefined`; the decoder's former `probs` declaration is removed for exactly
  that reason.
- _API code._ A finished decoder's `probs` is now the array instead of
  `undefined`, so the API code keeps it as a spare and passes it to the next
  decoder of the same size, whose constructor still ignores the parameter and
  allocates its own array. No decoder reads or writes a spare, so decoding is
  unchanged; the only effect is that one finished array per size stays
  referenced.

### Probabilities reset all at once

Change, in `lzma-coder.ts`, `lzma-encoder.ts` and `lzma-decoder.ts`:
`LzmaCoder.reset` resets the whole probability array with one
`initProbs(this.probs)` instead of one call per former array region; it still
zeroes the four `reps` and resets `state` as the Java code does. The per-region
resets this makes redundant are deleted: `LiteralSubcoder.reset`,
`LengthCoder.reset`, `LiteralEncoder.reset`, `LiteralDecoder.reset`, and the
`LzmaDecoder.reset` override, which would only call `super.reset()`.
`LzmaEncoder.reset` no longer calls the literal encoder's reset, and
`LengthEncoder.reset` no longer calls `super.reset()`; it still zeroes its
counters.

Argument:

- _Same values._ `initProbs` is `fill(PROB_INIT)`, and every deleted reset was a
  sequence of `initProbs` calls, so every reset, old and new, writes the single
  value `PROB_INIT`.
- _Same elements, all of them._ The old resets covered `[0, MATCH_LEN)`
  (`LzmaCoder.reset`, nine contiguous regions), each length coder's
  `[c, c + LEN_SIZE)` for `c` = `MATCH_LEN` and `REP_LEN` (choice, all sixteen
  low and mid trees regardless of `pb`, and the high tree, contiguous), and each
  literal subcoder's `0x300` entries, for all `2^(lc + lp)` subcoders. As the
  flat-array entry shows, these intervals tile `[0, probsSize(lc, lp))`, the
  whole array. So after a reset every element, used or not, is `PROB_INIT` in
  both versions: the arrays are identical, not only equal on the used elements.
- _Order does not matter._ Within a reset, the old code interleaved the
  probability writes with writes to `reps`, `state`, the length encoders'
  counters, the encoder's price counters and `readAhead`. These are distinct
  storage locations, and no reset step reads any of them or any probability, so
  doing all probability writes as one fill in `LzmaCoder.reset` yields the same
  final state.
- _Same call sites._ Resets happen where they did: at the end of the
  `LzmaEncoder` and `LzmaDecoder` constructors, after every field the old resets
  used exists, and in `LzmaEncoder.restart`; `LzmaEncoderNormal.reset` still
  calls `super.reset()`. The decoder's constructor now reaches `LzmaCoder.reset`
  directly, which is all the deleted override did besides the deleted region
  resets. The counters are still zeroed by `LengthEncoder.reset`, which
  `LzmaEncoder.reset` still calls for both length encoders. LZMA2's state
  resets, which came later, reach `LzmaCoder.reset` through `lzma.reset()` in
  `Lzma2Decoder.decodeChunkHeader` (lzma2-decoder.ts entry).
- _No other callers._ The deleted methods were called only from the resets
  above; the type checker, run over the library and every test, confirms no
  remaining reference.

### Probability arrays reused between one-shot decoders

Change, in `lzma-coder.ts` and `lzma-decoder.ts`: the `LzmaCoder` constructor
takes an optional probability array to use instead of allocating one
(`this.probs = probs ?? new Uint16Array(probsSize(lc, lp))`), and `LzmaDecoder`
passes on the array its constructor already receives from the API code's pool in
`alone-decoder.ts`. The encoder passes no array and is unchanged.

Argument:

- _One owner at a time._ The pool (`spareProbs`, keyed by array length) receives
  an array only in `release()`, which runs at the end of `decode()` in the step
  that sets `done`; a done `AloneDecoder` returns at the top of `write()` and
  `end()`, and `decompressDataAsync` stops calling `decodeInMemory` once it
  returns true, so its `LzmaDecoder` never reads or writes that array again.
  `start()`, which runs once per `AloneDecoder`, removes the entry from the pool
  before passing it to exactly one new decoder. So each array belongs to at most
  one decoder that can still use it, and no two decoders share probabilities. A
  decoder that throws never returns its array, which only loses the array. Only
  decoders created with `reuse`, which `createOneShotDecoder` in `lzma.ts`
  creates for one-shot decoding of `.lzma` and raw LZMA1 data, synchronous or
  async, take from or give to the pool.
- _Right size._ The lookup key is `probsSize(lc, lp)` for the new header, and
  entries are stored under their own length, so a reused array has exactly the
  length a new allocation would have. Headers with different `(lc, lp)` but the
  same `lc + lp` share a key; their arrays have the same length and the same
  layout.
- _Previous contents never read._ Until its `reset()`, the `LzmaDecoder`
  constructor only stores references to the array (in `LzmaCoder`, its length
  decoders and its literal subdecoders). `reset()` fills the whole array with
  `PROB_INIT` (previous entry), so before the first probability is read, every
  element of a reused array equals the same element of a fresh array after its
  reset. From there on, decoding depends on the input alone, as before.

### Price computations in module functions

This entry only prepares the next one, which runs the encoder's price code on a
probability array other than the encoder's own.

Change, in `lzma-encoder.ts`: the loops of `updateDistPrices` and
`updateAlignPrices` after their counter assignments, and the whole body of
`LengthEncoder.updatePosStatePrices`, move unchanged into the module functions
`computeDistPrices(probs, distSlotPricesSize, distSlotPrices, fullDistPrices)`,
`computeAlignPrices(probs, alignPrices)` and
`computeLengthPrices(probs, coder, posState, prices)`. The methods keep their
counter assignments and call the functions with `this.probs`, the encoder's
fields, and for lengths the row `this.prices[posState]`. Inside the functions,
`this.x` reads become the parameters and `this.prices[posState]` becomes
`prices`; loops, loop forms, statement order and the Java comments stay.

Argument:

- _Same values bound._ Each method is the functions' only caller and passes
  exactly the fields the moved statements read (`probs`, `distSlotPricesSize`,
  `distSlotPrices`, `fullDistPrices`, `alignPrices`, `coder`). These fields are
  `readonly` and assigned only in the constructors, so a parameter holds the
  same reference or number the field would yield at any point of the call.
- _The length row._ `this.prices[posState]` is evaluated once, at the call,
  instead of at every access. The outer array is `readonly`, and no code assigns
  its elements (the only writes into price tables are element writes inside
  rows), so every former evaluation yields the row passed in, and
  `prices.length` equals the former `this.prices[posState].length`.
- _Same statements, same order._ The bodies are otherwise identical, so they
  perform the same reads and writes in the same order, and the methods do the
  same work before and after the call (the counter assignments come first, as
  before). No moved statement uses `this` for anything else.

### Initial price tables shared between encoders

Change, in `lzma-encoder.ts`: the encoder records whether it has coded a
distance since its last reset (`distModelsUsed`, set right after the distance
slot tree is coded in `encodeMatch`) and whether it has coded align bits
(`alignModelUsed`, set right after the align tree); each length encoder records
whether it has coded a length (`used`, set at the end of `encode`). The resets
clear the flags. When a price update finds its flag clear, it copies from tables
built once per module by `getInitialPrices()` instead of calling the compute
function: the compute functions of the previous entry run on a
`Uint16Array(LITERAL)` filled with `PROB_INIT`, for all 64 distance slots and
all 272 lengths (coder `MATCH_LEN`, position state 0), into tables of the Java
code's row shapes. The copy takes the first `distSlotPricesSize` slot prices of
each distance state, all full-distance and align prices, and the first
`prices[posState].length` length prices. The update counters, and so the update
points, are unchanged.

Argument:

- _Invariant: a clear flag means untouched probabilities._ After a reset, every
  probability is `PROB_INIT` (single-fill entry) and every flag is clear. The
  probabilities `computeDistPrices` reads (the slot trees and the special trees,
  `DIST_SLOT_OFFSET` up to `DIST_ALIGN`) are written only in `encodeMatch`: by
  the slot tree coding, which `distModelsUsed = true` follows directly, and by
  the special tree coding later in the same call. Those `computeAlignPrices`
  reads (`DIST_ALIGN` up to `MATCH_LEN`) are written only by the align tree
  coding in `encodeMatch`, which `alignModelUsed = true` follows directly. Those
  `computeLengthPrices` reads for a length encoder lie in its own 514-entry
  block, written only by its `encode`, which sets `used` at its end. No other
  code writes these regions: every probability write is in a range encoder
  method, and the other call sites address the single-bit models below
  `DIST_SLOT_OFFSET` and the literal region from `LITERAL` on, disjoint by the
  flat-array mapping. Price updates run only from `updatePrices()`, whose one
  caller, `LzmaEncoderNormal.getNextSymbol`, runs between symbols, never inside
  these methods; the fast encoder computes no prices. So whenever an update
  finds a flag clear, every probability its compute function would read is
  `PROB_INIT`. A throw between a write and its flag can come only from the range
  encoder's buffer growth (allocation failure); the encoder is then never used
  again (`compress` and `compressAsync` drop it, and a `TransformStream` whose
  `transform` threw is errored and calls nothing further), and the API code
  returns an encoder to its pool only after a successful `finish()`.
- _Flags, not counters._ The update counters cannot tell untouched models from
  touched ones: `LzmaEncoderNormal.getNextSymbol` returns a repeated or normal
  match of at least `niceLen` before its first `updatePrices()`, so such a match
  writes length and distance probabilities, and decrements the counters, before
  any price update. The first update after it must compute from those
  probabilities; the flags, set by the writes themselves, record exactly that.
- _The shared tables hold the values the encoder would compute._ The compute
  functions are deterministic in the probabilities they read and their
  parameters, and in the shared computation every read probability is also
  `PROB_INIT` (the array covers every index below `LITERAL`, which includes all
  three regions).
  - Distances: slot price `(d, s)` depends only on `d`, `s` and the slot tree's
    probabilities, so for `s < distSlotPricesSize` the shared entry equals the
    encoder's own result. The full-distance prices read slot prices 0 to 13 and
    the special trees only; the encoder computes those slot prices too, because
    `dictSize >= 4096` gives `distSlotPricesSize >= 24`. Each encoder row has
    `distSlotPricesSize <= 64` entries, so the `subarray` copy fills it exactly,
    and the full-distance rows have the same 128 entries in both.
  - Align: the 16 prices depend only on the align probabilities.
  - Lengths: the price at index `i` reads the coder's two choice bits and its
    low, mid or high tree for the position state. With all of them `PROB_INIT`,
    the result depends only on `i`, not on the coder's offset or the position
    state. The shared row has 272 entries and an encoder row has
    `lenSymbols = max(niceLen - 1, 16) <= 272` (`niceLen <= 273`), so the copy
    fills it exactly with entries computed by the same three loops.
- _No sharing of mutable state._ The shared tables are reachable only through
  `getInitialPrices()`, whose callers only read them (`set` copies values into
  the encoder's own rows; `subarray` makes a read-only use of a view). No
  encoder writes them, so every encoder sees the same values.
- _Same timing._ The counters are unchanged, so updates happen at the same
  points, and every price table holds the same values at every read as before.
- _New state._ The three flags are new fields initialized to `false`; their
  initializers read nothing, and the constructors' resets set them again before
  any use. `initialPrices` is a module variable read and written only by
  `getInitialPrices()`, which runs after the module has been evaluated.

### Optimum-search states as numbers

This entry only prepares the next one, which stores each position's state in a
typed array. The coder's own state stays the Java code's `State` object, and the
decoder and the encoder's coding paths are unchanged.

Change, in `lzma-coder.ts`, `lzma-encoder.ts` and `lzma-encoder-normal.ts`:

1. The bodies of `State.updateLiteral`, `updateMatch`, `updateLongRep`,
   `updateShortRep` and `isLiteral` move into the module functions
   `stateAfterLiteral`, `stateAfterMatch`, `stateAfterLongRep`,
   `stateAfterShortRep` and `isLiteralState`, which take and return a state
   value; the methods call them on their field, so the transitions are written
   once.
2. `Optimum.state` and `LzmaEncoderNormal.nextState` become number fields
   holding 0, the value a new `State` holds. The price helpers
   (`getAnyMatchPrice`, `getNormalMatchPrice`, `getAnyRepPrice`,
   `getShortRepPrice`, `getLongRepPrice`, `getLongRepAndLenPrice`) and
   `LiteralEncoder.getPrice` take the state as a number.
3. Call sites on these states map one to one: `x.set(y)` becomes `x = y`,
   `x.updateK()` becomes `x = stateAfterK(x)`, `x.isLiteral()` becomes
   `isLiteralState(x)`, and inside the helpers `state.get()` becomes `state`.
   Where the normal encoder passes the coder's own state (the first position of
   each block, and `opts[0]`'s initialization), it passes `this.state.get()`.

Argument:

- _Each replaced object held one integer, observed through one owner._
  `Optimum.state` and `nextState` were each created once into a `readonly` field
  and never stored anywhere else; values moved into and out of them only through
  `set(other)`, which copies the integer (the copying constructor has no
  caller), and the helpers received a `State` only as a parameter read during a
  synchronous call that mutates no state. So no two names ever referred to the
  same object, and a number held by the same owner behaves identically.
- _Same operations._ Each function is the body of the method of the same name
  with `this.state` replaced by the parameter and assignments replaced by
  returns, with the same constants, so for every input value it yields the value
  the method would have stored. The `State` methods compute their new value
  through the same functions, so the coder's transitions are unchanged.
- _Same values at every read._ Every rewritten call site reads and writes the
  same state at the same point as before: `this.state.get()` is the value the
  helper used to read through `state.get()`, and `this.state` does not change
  during the optimum search, which only reads it. So every probability index and
  price derived from a state is unchanged. The values stay in 0..11 through the
  same transitions.

### Optimum-search positions as struct-of-arrays

Change, in `lzma-encoder-normal.ts`: the `Optimum` class becomes `Optimums`,
holding `state` (`Uint8Array`), `reps` (`Int32Array` of `size * REPS`, position
`i` at `i * REPS`), `price`, `optPrev`, `backPrev`, `optPrev2`, `backPrev2`
(`Int32Array`) and `prev1IsLiteral`, `hasPrev2` (`Uint8Array`, 1 and 0),
allocated with the same `optsSize` as before. The Java code's methods stay with
their comments and take the position first: `this.opts[x].set1(...)` becomes
`this.opts.set1(x, ...)`, likewise `set2`, `set3` and `reset`. A field access
`this.opts[x].f` becomes `this.opts.f[x]`, a reps access `this.opts[x].reps[k]`
becomes `this.opts.reps[x * REPS + k]`, and a boolean read becomes `!== 0`. The
three whole-reps copies become `this.opts.reps.set(this.reps, 0)` and two
`copyWithin` calls over the same positions. In `convertOpts`, the object `opt`
captured at the top of each iteration becomes its index `cur`.

Argument:

- _Position objects and indexes correspond one to one._ `opts` was a `readonly`
  array whose objects were created once in the constructor and never replaced,
  reordered or stored elsewhere. So object `opts[i]` and index `i` correspond
  for the encoder's lifetime, every access `this.opts[x].f` reaches the same
  logical field as `this.opts.f[x]` with `x` evaluated at the same point, and
  the captured `opt` reaches the same fields as the captured `cur`, even after
  `this.optCur` changes in the loop body. Any aliasing between a captured
  position and a later index is therefore preserved exactly.
- _Every value fits its storage exactly._ Prices are below 2^30 or equal
  `INFINITY_PRICE` (2^30; hazard checklist), so `Int32Array` holds them exactly.
  `optPrev` and `optPrev2` are positions below 4096. `backPrev` and `backPrev2`
  are -1 or below `REPS + dictSize` (dictionary at most 768 MiB), so below 2^31.
  Reps were already `Int32Array`. States are 0 to 11 (previous entry) and fit a
  `Uint8Array`. Booleans are stored as 1 and 0 and read back with `!== 0`, which
  yields the boolean that was stored. So every read returns exactly the value
  the object field held.
- _Initial contents._ The typed arrays start at 0, as every field did: `price`
  0, positions and backs 0, booleans false, state 0 (the value of a new
  `State`), reps 0. Neither form clears the positions on `reset()` or `restart`;
  their contents persist identically.
- _Reps copies do not overlap._ The source position of each copy (`optPrev`,
  possibly after `--optPrev`) is strictly below the destination `optCur`: every
  `set1`, `set2` and `set3` records a predecessor below the position it writes,
  and `updateOptStateAndReps` only moves it lower. Each position owns the block
  `[i * REPS, i * REPS + REPS)`, so the source and destination ranges are
  disjoint, and `copyWithin` copies the same values as the Java code's copy
  between two arrays. The first-position copy `reps.set(this.reps, 0)` reads the
  coder's own array.
- _Bounds._ An out-of-range typed-array index reads `undefined` or drops a write
  silently, where the object form threw on the missing object, so equivalence
  depends on every index being in range. The known-size bound in the hazard
  checklist (every position touched is at most `min(N, 4095) <= sizeClass + 1`,
  below `optsSize`) did not depend on the storage and still holds, and every
  reps index `x * REPS + k` with `k < REPS` is then below `optsSize * REPS`.
  With an unknown size, `optsSize` is 4096 and positions stay below it as in the
  Java code.
- _Same order._ Each rewritten statement performs the same reads and writes in
  the same order; the method bodies keep their statements.

### Loop invariants of `calcLongRepPrices` read once per call

Change, in `lzma-encoder.ts` and `lzma-encoder-normal.ts`: `calcLongRepPrices`
reads `this.opts`, `opts.price`, `this.optCur`, `this.lz`, `optCur * REPS` and
the rep length price row into locals at its start. `getPrice(x, posState)`
becomes `lenPrices[x - MATCH_LEN_MIN]`, where `lenPrices` comes from the new
`LengthEncoder.getPriceRow(posState)`, which returns the row `getPrice` indexes.
Each rep's distance, read twice per iteration, is read once.

Argument:

- _The references are fixed._ `opts`, `lz`, `repLenEncoder`, `Optimums.price`
  and `LengthEncoder.prices` are assigned only in constructors, and the rows of
  `prices` are never replaced. `optCur` is assigned only in `reset`,
  `convertOpts` and `getNextSymbol`'s loop header, and nothing
  `calcLongRepPrices` calls reaches them. `posState` is a parameter that is not
  reassigned.
- _The price row's contents are fixed._ Length prices are written only by
  `updatePrices()`, which `getNextSymbol` calls before the optimum search, never
  during it. So the row read gives the value `getPrice` gave.
- _The rep distance is fixed._ Between its two reads, the code writes only
  `optEnd` and the fields `reset`, `set1` and `set3` write, none of them `reps`.
  `reps` is written only in `updateOptStateAndReps` and at the start of
  `getNextSymbol`'s search.

The new reads have no side effects, and every write and call happens with the
same arguments in the same order.

### Loop invariants of `calcNormalMatchPrices` read once per call

Change, in `lzma-encoder.ts` and `lzma-encoder-normal.ts`:

1. The distance part of `getMatchAndLenPrice` moves into
   `getDistPrice(distState, dist)`. With its last caller gone (item 3),
   `getMatchAndLenPrice` was later deleted.
2. `calcNormalMatchPrices` hoists its reads as the previous entry does, plus
   `this.matches` and its `len` and `dist` arrays, and reads `matches.count`
   once, after the block that shortens the matches.
3. Its length loop adds `normalMatchPrice`, the length price from the hoisted
   row, and a distance price instead of calling `getMatchAndLenPrice`. For
   `len < DIST_STATES + MATCH_LEN_MIN - 1` (lengths 2 to 4) the distance price
   is `getDistPrice(len - MATCH_LEN_MIN, dist)`. For longer lengths it is
   `longMatchDistPrice`, which is `getDistPrice(DIST_STATES - 1, dist)` computed
   once per match, before the loop and after each `++match` that continues it.

Argument:

- _The sum is unchanged._ `getDistPrice` returns what the old distance branch
  added, and the three terms are added in the same order. Prices are integers
  below 2^30, so the sums are exact.
- _The distance state is the same._ `getDistState(len)` is `len - MATCH_LEN_MIN`
  below `DIST_STATES + MATCH_LEN_MIN` and `DIST_STATES - 1` from there up. So
  the new code's state equals `getDistState(len)` for every length, including
  length 5, where both forms give `DIST_STATES - 1`.
- _The reads are fixed._ As in the previous entry, nothing this function calls
  assigns `optCur` or writes a price table. `matches` and its arrays are
  assigned only in `getNextSymbol` and the `Matches` constructor. The match
  finders, the only other writers of `count`, `len` and `dist`, run only from
  `getNextSymbol`, so after the shortening block nothing writes them during the
  call. So `dist` equals the old per-iteration read of `dist[match]`, because
  `match` changes only at `++match`, where `dist` is re-read.
  `longMatchDistPrice`, computed from the current `dist` and fixed tables,
  equals each call it replaces.
- _An unused value is harmless._ For a match whose lengths all stay below 5,
  `longMatchDistPrice` is computed and not used. `getDistPrice` only computes a
  slot and reads price tables, so computing it has no effect.

### Reps copied with element assignments

Change, in `lzma-encoder-normal.ts`: in `updateOptStateAndReps`, the copy of a
predecessor's four reps, and the copy of its first three into slots 1 to 3, are
element assignments instead of `copyWithin` calls.

Argument: `REPS` is 4, a format constant, so the assignments cover the same
index ranges. The struct-of-arrays entry shows the predecessor position is
strictly below `optCur`, so the source and destination blocks are disjoint and
no assignment overwrites an element still to be read. Assignments in any order
then copy what `copyWithin` copies.

### Bit prices from one table indexed by bit and probability

Change, in `range-encoder.ts`: `getBitPrice(prob, bit)` returns
`bitPrices[(bit << 7) | (prob >>> 4)]` instead of
`prices[(prob ^ (-bit & 2047)) >>> 4]`. `bitPrices` has 256 entries: `prices[q]`
at `q`, and `prices[127 - q]` at `128 + q`, for `q` in 0..127. `prices` is the
Java code's table, still built by `createPriceTable`, now exported for a test.

Argument:

- _Domain._ Every caller passes bit 0 or 1, as the Java code's comment requires:
  a literal, `rep - 2` for rep 2 or 3, or a bit taken with `& 1`. Probabilities
  lie in 0..2047: they are set to 1024 by `initProbs` or zero-filled, and
  `encodeBit`'s update keeps them in range.
- _Bit 0._ `-0 & 2047` is 0, so both index `q = prob >>> 4`, and `bitPrices[q]`
  is `prices[q]`.
- _Bit 1._ `-1 & 2047` is 2047. With `prob = 16q + r` (`r` in 0..15),
  `prob ^ 2047 = 16(127 - q) + (15 - r)`, so the old index is `127 - q`. The new
  index is `128 + q`, which holds `prices[127 - q]`.

### Hashing with an int32 copy of the CRC table

Change, in `hash234.ts`: `calcHashes` reads an `Int32Array` copy of
`CRC32_TABLE`, made when the module is evaluated.

Argument: the table's entries are in [0, 2^32), and the copy holds ToInt32 of
each. `calcHashes` uses an entry only as the left operand of `^` and `<<`, which
apply ToInt32 first, so they receive the same int32 and give the same result.
Indexes are bytes, in range for both. The library never writes either table. A
caller that changes the exported array at run time no longer affects hashing;
`crc32.ts` says so.

### Range decoder values as int32

Change, in `range-decoder.ts`: `range` and `code` hold int32 values instead of
unsigned 32-bit values in regular numbers. `>>> 0` after a shift or a
subtraction becomes `| 0` or goes away, `bound` is a `Math.imul`, bounds are
compared as `code >>> 0 < bound >>> 0`, and `range < TOP_VALUE` becomes
`range >>> 24 === 0`. Engines keep an int32 in a register, where an unsigned
value above 2^31 can become a heap number.

Argument. The invariant: each new field is ToInt32 of the old one, so `>>> 0` of
the new field is the old value.

- _Arithmetic._ `<<`, `|`, `-`, `&` and `>>>` followed by a conversion to 32 bits
  depend only on their operands modulo 2^32, so they keep the invariant. The old
  `range -= bound` and `code -= bound` needed no conversion, because the results
  are in [0, 2^32); `| 0` gives their int32. That holds for corrupt input too,
  whose direct bits can leave `code >= range`: `bound` is below `range`, because
  no probability exceeds 2017, and `code` loses `bound` only when it is not below
  it.
- _The bound._ `(range >>> 11) * prob` is below 2^21 \* 2^11 = 2^32, so
  `Math.imul`, the product modulo 2^32 as int32, loses nothing.
- _Comparisons._ Both sides of `<` are converted with `>>> 0`, which gives the
  old operands. `range >>> 24 === 0` holds exactly for an unsigned `range` below
  2^24. `isFinished`, `isChunkFinished` and the `code === range` check in `init`
  compare for equality, and ToInt32 is one-to-one on [0, 2^32) and keeps 0.
- _No other readers._ Only `range-decoder.ts`, `lzma-decoder.ts` and
  `isChunkFinished` read the fields.

### Runs of literals and whole matches decoded in place

Change, in `lzma-decoder.ts`: `decodeLiterals` decodes literals up to the next
match, including the bit that announces it, and `decodeMatch` decodes the rest of
a match. Both copy `range`, `code` and `pos` to local variables, decode every bit
in place and write the fields back at the end; `decodeLiterals` does the same
with the dictionary position. They replace `LiteralDecoder`, `LiteralSubdecoder`,
`LengthDecoder`, `decodeRepMatch` and the old `decodeMatch`. The state machine is
written out as well (next entry). The check for the end of the input moves from
each byte to the end of `decodeLiterals` and, for `decodeMatch`, to `decode`. The tree methods, `decodeBit` and
`decodeDirectBits` of `RangeDecoder` and `LzDecoder.putByte` have no callers left
and are removed. `range-coder_test.ts` keeps the `RangeDecoder` methods, to test
the range encoder.

Argument:

- _The bit step._ While input is left, each copy is `decodeBit` with its
  `normalize` and `readByte`: the same comparison, the same updates of `range`, `code` and the probability,
  and a byte read exactly when `range` is below 2^24. The probability is loaded
  before the byte is read, which can't matter, because reading a byte writes no
  probability. The loop for the direct bits is `decodeDirectBits`.
- _The same symbols._ `decode`'s loop checked `outPos < stopAt` and
  `rc.pos <= inLimit` before each symbol. `decodeLiterals` checks both before
  each symbol too: within one buffer, `outPos - lzPos` is the constant `outBase`,
  so `lzPos < stopAt - outBase` is the first check, exact because both numbers
  are integers of at most 2^53 or infinite. The third bound, `buf.length`, only
  ends the call; `decode` checks its conditions and calls it again. `lzPos` is
  below `buf.length` at every call, because `repeat`,
  `copyUncompressed` and `decodeLiterals` all call `onBufferEnd` when they reach
  the end, and the buffer is never empty: `AloneDecoder.start` and the option
  checks keep the dictionary size at 1 or more. So every call decodes at least
  the bit of one symbol. After that bit, a match is decoded without another
  check, as before.
- _Positions._ The position masks keep at most 4 bits, and
  `lzPos + (outBase & 15)` equals `outPos` modulo 16.
- _Literals._ `prevByte` is the byte `getByte(0)` would return: it is read with
  `getByte(0)` at the start, and is the last literal after that. The subcoder
  offset is `getSubcoderIndex`'s expression. `reps[0]` doesn't change within a
  run of literals, and the index of the match byte is `getByte(reps[0])`'s: its
  offset is negative exactly when `rep0 >= lzPos`.
- _Matched literals._ The old loop kept `offset` at 0x100 while each bit equalled
  the bit of the match byte, and at 0 from the first difference on, which makes
  the index `literalOffset + symbol`, that of an unmatched literal. The new loop
  ends at the first difference, and the unmatched loop decodes the bits that are
  left. With no difference, no bits are left.
- _The kind of match._ `IS_REP`, `IS_REP0`, `IS_REP1` and `IS_REP2` are tables of
  `STATES` entries, one after another. The old code read their bits in this
  order, all with the state before the match, and stopped at the first 0. The new
  loop does the same and counts the 1 bits: 0 is a match, 1 is rep 0, and 2, 3
  and 4 are `reps[1]`, `reps[2]` and `reps[3]`. For these three, the old
  assignments moved every rep in front of the selected one back by one place and
  put the selected one first, which is what the loop over `reps` does. The state
  is read once, before these bits, and changes after them.
- _Lengths._ `LEN_CHOICE` and `LEN_CHOICE2` are adjacent, so `lenTree` counts
  their 1 bits: 0 selects the low tree, 1 mid and 2 high. `LOW_SYMBOLS` equals
  `MID_SYMBOLS`, so `MATCH_LEN_MIN + lenTree * LOW_SYMBOLS` is the old base of
  all three.
- _Distances._ The slot, the special and align trees and the direct bits are
  decoded in the old order at the same indexes. `dist` holds what `reps[0]` held
  while it was built, as an int32, because `|` and `<<` give an int32. The loop
  over a reverse tree of `limit` bits ran while `symbol < 1 << limit`, which is
  `limit` times.
- _When the sink is called._ `decodeLiterals` calls `onBufferEnd` right after the
  literal that fills the buffer, before it decodes another bit, as `putByte` did.
  So the sink gets the same chunks, at the same points relative to every error.
- _Truncated input._ The old code threw at the first byte it needed past the end
  of the input. The new code reads that byte as 0, because `x | undefined` is `x`,
  and `pos` passes `input.length`. It never decreases, so the check after the
  symbols throws the same error exactly when the old code would have thrown. Until
  then, the code only decodes a different input, one with zeros after its end, so
  the bounds argued for corrupt input hold. It also ends: a match has a bounded
  number of bits, and `decodeLiterals` starts no symbol once `pos` is past
  `input.length`. If no byte is missing, `pos <= input.length` always holds, so
  the added loop limit changes nothing. The error comes before `onBufferEnd`, the
  end marker check and `repeat`, so nothing decoded from missing bytes reaches the
  sink or causes another error first.
- _Errors._ The checks after a match are unchanged. What differs is the state left
  behind by a throw. In `decodeLiterals`, the fields of the range decoder and the
  dictionary keep the values from the start of the method. A truncated symbol has
  updated more probabilities, and also free bytes of the dictionary buffer, or
  the reps, the coder state and the range decoder's fields. If the sink throws,
  `outPos` already counts the literal. Nothing reads that state. An error
  leaves `AloneDecoder.decode` or `Lzma2Decoder.decode` without another flush, the
  one-shot functions drop the decoder, and a `TransformStream` whose transformer
  has thrown calls it no more.

### Coder state of the decoder as a number

Change, in `lzma-coder.ts`, `lzma-decoder.ts` and `lzma-encoder.ts`: the `State`
object moves from `LzmaCoder` to `LzmaEncoder`, and `LzmaDecoder` keeps the coder
state in a number, `state`. `lzma-coder.ts` exports its constants. `decodeLiterals`
works on a local copy, and both methods write out the transitions of
`lzma-coder.ts`. Calling `isLiteralState` and the `stateAfter*` functions there
made decoding up to 6% slower on Node and first calls 3 to 8% slower; tables made
from the functions did not recover all of it.

Argument. The invariant: whenever no method of `LzmaDecoder` is running,
`state` is what `state.get()` returned before.

- _Start._ `State` starts at `LIT_LIT`, 0, and `State.reset()` sets it to 0.
  `state` starts at 0 and the `reset` override sets it to 0, for the
  constructor and for LZMA2's state resets, which both call `reset`.
- _Literals._ The `if` chain is `stateAfterLiteral`: 0 up to 3, `state - 3` up to
  9, `state - 6` above. It runs once after each literal, as `updateLiteral()`
  did, and `state >= LIT_STATES` is `!isLiteral()`. The local copy is written
  back before `decodeLiterals` returns, also when a match follows.
- _Matches._ The three expressions are `stateAfterMatch`, `stateAfterLongRep` and
  `stateAfterShortRep`, applied to the state before the match, once per match, as
  `updateMatch()`, `updateLongRep()` and `updateShortRep()` were.
- _The encoder._ `LzmaEncoder` creates the same object and resets it in its
  `reset`, right after `LzmaCoder.reset`, where the reset used to be. Nothing in
  between reads it.
- _No other readers._ `state` is private in the decoder. A throw leaves it at the
  value from the start of the method or after the match, and nothing reads it
  then (previous entry, "Errors").

### Bits of literals and distances without a branch

Change, in `lzma-decoder.ts`: in the loops for unmatched literals, distance slots
and the reverse distance trees, the two outcomes of a bit are computed with a
mask. These bits are often close to random, and a mispredicted branch costs more
than the extra arithmetic. `decodeLiterals` uses `bit`, the decoded bit, and
`mask = -bit`; `decodeMatch` uses `zero`, which is -1 for a 0 bit and 0 for a 1
bit. Each form was the faster one in its method.

Argument. `code >>> 0 >= bound >>> 0` is the condition of the old branch for a 1
bit, and `+` makes it 1 or 0. For a 0 bit, `-bit` is -0, which `&` converts to 0.
Modulo 2^32:

- _`mask`, a 1 bit_ (`mask` is -1): `range` becomes
  `bound + (range - 2 * bound)`, so `range - bound`; `code` becomes
  `code - bound`; `symbol` becomes `2 * symbol + 1`. All intermediate values are
  integers far below 2^53, so nothing is rounded before `| 0`.
- _`mask`, a 0 bit_ (`mask` is 0): `range` becomes `bound + 0`, `code` loses 0 and
  `symbol` becomes `2 * symbol`.
- _`zero`, a 1 bit_ (`zero` is 0): `range` becomes `range - bound` and stays that,
  `code` becomes `code - bound`, and `symbol` becomes `2 * symbol + 1`.
- _`zero`, a 0 bit_ (`zero` is -1): `range` becomes
  `(range - bound) + (bound - (range - bound))`, where the inner `range` is
  already reduced, so `bound`. `code` loses `bound & 0` and is unchanged.
  `symbol` becomes `2 * symbol`.
- _The probability._ `PROB_ZERO_STEP + PROB_ONE_STEP` is `BIT_MODEL_TOTAL`, 2048.
  So for a 1 bit both forms are `prob + ((31 - prob) >> 5)`, and for a 0 bit
  `prob + ((2048 - prob) >> 5)`. The first is `prob - (prob >>> 5)`:
  `(31 - prob) >> 5` is the floor of `(31 - prob) / 32`, which is minus the
  ceiling of `(prob - 31) / 32`, and that is the floor of `prob / 32`. In the
  second, `2048 - prob` is positive, so `>>` equals `>>>`.
- _Reverse trees._ `(1 + zero) << i` is `bit << i`.

### Longer copies in the dictionary

Change, in `lz-decoder.ts`: `repeat` keeps the write position in a local variable.
Copies of 32 bytes or more use `fill` for distance 0 and `copyWithin` for every
other distance, where overlapping copies used to go byte by byte. The copies that
double in size are those of `LZDecoder.repeat` in XZ for Java, which has them since
commit `09e93bd`.

Argument. A step copies `count` bytes from `back` to `pos`, and both ranges lie
inside the buffer, as before. The byte loop is the definition: byte `pos + j`
becomes byte `back + j`, read after the bytes before it have been written.

- _Distance 0._ With `count` of 32 or more, `back` is `pos - 1`: if it had
  wrapped, it would be the last index and `count` at most 1. The byte loop
  repeats that byte, as `fill` does.
- _Source before the destination_ (`back < pos`): `pos - back` is `dist + 1`. The
  first `copyWithin` copies at most `dist + 1` bytes, so its ranges don't
  overlap. After it, the bytes from `back` to the new `pos` repeat with period
  `dist + 1`, and there are `2 * (dist + 1)` of them. Each further copy starts at
  `back` again, a multiple of the period before `pos`, so it writes the bytes the
  byte loop writes, and its size is at most the bytes available, which double
  with it.
- _Source at or after the destination_ (`back >= pos`, wrapped): `buf.length - back`
  is `dist + 1 - pos`, so `count` is at most `dist + 1` and one `copyWithin`
  copies everything. A forward byte copy to a lower or equal address never reads
  a byte it has written, so it equals `copyWithin`.
- _The buffer's end._ `this.pos` is set before `onBufferEnd` is called, at the
  same point, so the buffer grows or is passed on as before.

### One empty input array

Change, in `range-decoder.ts` and `alone-decoder.ts`: `RangeDecoder.input` and
`AloneDecoder.pending` start as the shared `EMPTY_INPUT`, and `pending` is set to
it at the end of the stream, where each used to be a new `Uint8Array(0)`. The
allocations were about a tenth of the time of decompressing 83 bytes on Node.

Argument. An empty array has no element to write, and both fields are only read
or replaced, never compared by identity. `concat` returns its other argument when
`pending` is empty, `decode` takes a `slice` of a short input, and neither field
leaves its class, so no caller can detach the shared array's buffer.

### Range encoder in int32 with immediate carries

Change, in `range-encoder.ts` and `lzma-encoder.ts`:

1. `low` and `range` hold their unsigned 32-bit values as int32. `bound` is
   `Math.imul(range >>> 11, prob)`.
2. `shiftLow`, `cache` and `cacheSize` are gone. A renormalization writes
   `low >>> 24` to `buf` at once. When adding to `low` overflows 32 bits,
   `carry()` adds 1 to the number formed by the written bytes.
3. `encodeBitTree`, `encodeReverseBitTree`, `encodeDirectBits` and a new method,
   `encodeLiteralMatched`, code their bits in place, with the fields in locals.
   They select with `mask` (-1 for a 1 bit, else 0) instead of branching, and
   renormalize by `shift = Math.clz32(range) & 8`. `encodeLiteralMatched`, and
   `encodeBitTree` with 8 bits for unmatched literals, replace the loops of
   `LiteralSubencoder`, which is gone.
4. `buf` starts with the 0 byte that the Java code's initial `cache` becomes.
   `take()` keeps back the last `getPendingSize()` bytes and `writeBytes()` inserts
   before them. `reset()`, which had no callers, is gone.

Argument:

- _Same arithmetic._ `range >>> 11 < 2^21` and `prob < 2^11`, so the product is
  below 2^32 and `Math.imul` returns it exactly, as an int32. Additions and
  subtractions with `| 0` are exact modulo 2^32. `range` stays in [0, 2^32) in
  the old code, so its int32 form determines it, and `>>> 0` restores it for
  comparisons.
- _Carry test._ With `0 <= low, add < 2^32`, the 32-bit sum is less than `add`,
  as unsigned numbers, exactly when `low + add >= 2^32`.
- _Same number, same bytes._ Both forms compute one integer: the written bytes
  followed by `low`. The old code delays adding the carry until the next
  `shiftLow`, and holds back `cache` and `cacheSize - 1` bytes 0xFF for it. The
  new code adds it at once. Appending `low >>> 24` and shifting is the same step
  in both, so after the final flush the integers are equal.
- _Invariant._ Between calls, until `finish()`, the last `getPendingSize()`
  bytes of `buf` are the `cacheSize` bytes the old code still held back, with
  any carry already added. The bytes before them are the ones it had written.
  `take()` and `writeBytes()` move the pending bytes, `size`, `carrySize` and
  `carryEnd` by the same distance, so `size === carrySize` keeps its value.
  While it is true, `carryEnd` still marks the first pending byte. Otherwise
  `carryEnd` isn't read. A `carrySize` before the first pending byte stays
  before it, and the scan still stops at that byte, because it isn't 0xFF.
- _Same length._ With `n` renormalizations, the old code calls `shiftLow`
  `n + 5` times. A call either settles all `cacheSize` bytes it holds back and
  then holds one new byte, or settles none and holds one more. Either way, the
  settled bytes plus `cacheSize` grow by one. They start at 0 + 1, for the
  leading 0 byte in `cache`, so they end at `n + 6`. The first 4 calls of the
  flush shift all of `low` out, so the last one finds `low = 0` and settles,
  which leaves `cacheSize = 1` and `n + 5` bytes written. The new code writes the
  0 byte, `n` bytes, and 4 in `finish()`.
- _A carry stops inside the pending bytes._ The top of the interval,
  `low + range`, never grows. When a byte is written, `low < 2^32` and
  `range < 2^32`, so the top is below 2 units of the last written byte's place.
  So at most one carry can enter any written byte from below it. If the first
  pending byte isn't 0xFF, as the leading 0 byte, a carry stops there at the
  latest. If it is 0xFF, `getPendingSize()` stopped there because of the latest
  carry. Either `size === carrySize`, and that carry entered the last byte, so
  no other can come before the next write. Or the first pending byte is the first
  one written after that carry, which entered the byte before it, so no other can
  get past the first pending byte. So `take()` can leave only 0xFF bytes in the
  buffer, but `carry()` never leaves it.
- _Same chunks from `take()`._ `cacheSize` counts the bytes since the last one
  the old code settled. Without a carry since the last write, that is the last
  byte other than 0xFF and those after it, except that the first byte written
  after a carry becomes `cache` whatever its value. `getPendingSize()` therefore
  stops at `carrySize`. When a carry came after the last write, the old code
  still holds all the bytes it will change, which start at `carryEnd`.
- _Masks._ For `mask = -1`, `bound + (range - 2 * bound)` is `range - bound` and
  `add` is `bound`. For 0 they are `bound` and 0. The probability update
  subtracts `(prob + (~mask & -2017)) >> 5`. For a 1 bit that is `prob >>> 5`.
  For a 0 bit it is `floor((prob - 2017) / 32)`, and
  `-floor((prob - 2017) / 32) = ceil((2017 - prob) / 32) = floor((2048 - prob) / 32)`,
  the old increment.
- _Shift._ Probabilities stay in 31..2017, so from `range >= 2^24` a coded bit
  leaves at least `2^13 * 31 > 2^16`, and a direct bit at least 2^23. So
  `clz32(range)` is at most 15, and `& 8` gives 8 exactly when `range < 2^24`.
  `buf[size]` is written also when `size` doesn't advance; that byte is past the
  output and is overwritten or cut off.
- _Bounds._ Each multi-bit method first makes room for 32 bytes. None codes more
  than 26 bits, and each bit writes at most one byte past `size`. `encodeBit`,
  `writeBytes` and `finish` make room for what they write. The larger
  first allocation in `alone-encoder.ts` only avoids growing for tiny inputs.
- _Bit trees._ `encodeBitTree` keeps the tree index and the bits left to code in
  one number. With `n` bits, `n <= 8` at every call, and a symbol `s < 2^n`, it
  starts as `(2^n | s) << (8 - n)` and is shifted left once per bit. After `k`
  bits, `symbol >>> 8` is `(2^n | s) >>> (n - k)`, the old index, and bit 7 is
  the old `(s >>> (n - 1 - k)) & 1`. It first reaches `0x100 << n` after `n` bits.
- _Literals._ The bits, their order and their indexes are those of the old
  loops, and the subcoder offset is `getSubcoderIndex`'s expression. `encodeInit`
  runs right after a reset, where the state is a literal state, so it always took
  the unmatched loop.
- _Memory._ A pending run of 0xFF is stored instead of counted. It is part of the
  output, so the buffer's bound doesn't change.

### Price tables in flat arrays, filled node by node

Change, in `range-encoder.ts` and `lzma-encoder.ts`:

1. `bitPrices` is exported as `BIT_PRICES`, and the price helpers index it
   directly: `prob >>> 4` for a 0 bit, `128 | (prob >>> 4)` for a 1 bit.
2. `distSlotPrices` and `fullDistPrices` are flat arrays with rows of 64 and 128
   entries, one row per distance state.
3. `getBitTreePrices` replaces `getBitTreePrice` and fills the tables of slot and
   length prices. It computes the price of each node once, instead of once per
   symbol below it.
4. `LiteralEncoder.getPrice` contains the two loops of `LiteralSubencoder`,
   unrolled.

Argument:

- _Indexes._ `prob >>> 4` is in 0..127, so it doesn't overlap bit 7, and
  `(bit << 7) | (prob >>> 4)` is the constant form for either bit. In a literal
  the bit is `(s >>> 7) & 1`, so `bit << 7` is `s & 0x80`.
- _Flat rows._ A slot is below 64 and a full distance below 128, so the rows don't
  overlap. The copy of the initial prices now covers whole rows. The entries from
  `distSlotPricesSize` on are never read, because every distance is below
  `dictSize`.
- _Tree prices._ A symbol's price is the sum over the nodes on its path. All sums
  are integers below 2^30, so the order of addition doesn't matter. A node's
  price is its parent's plus one bit. `lastLeaf >>> (bits - depth)` is the last
  node at that depth above a requested symbol, so every parent is computed first.
- _Unrolled loops._ For a literal `s = curByte | 0x100`, step `k` read the node
  `(s << k) >>> 8`, which is `s >>> (8 - k)`. The matched form repeats the old
  loop's body eight times, and its last update of `offset` isn't read.

### Matches extended four bytes at a time

Change, in `lz-encoder.ts`, `lzma-encoder-fast.ts` and `lzma-encoder-normal.ts`:

1. Callers that need a match of at least 2 bytes compare the first two bytes
   themselves and call a match-length function, from length 2, only if both are
   equal. The last loop of the fast encoder, which needs exactly `limit` bytes,
   compares the first and the last one.
2. Repeated matches in `getNextSymbol` and `calcLongRepPrices` are extended with
   `getLongMatchLen`, which compares four bytes at a time through a `DataView` of
   the window.

Argument:

- _First bytes._ Each of these sites has a length limit of at least 2 inside the
  written input, so the bytes compared are bytes that the byte loop could read. If
  one of the first two differs, the length is 0 or 1, which every caller rejected.
  A match of `limit` bytes needs its first and last byte to be equal.
- _Words._ They are compared only while `i + 3 < end`, so only bytes that the byte
  loop could also read are read. The reads are little-endian on every platform, so
  the lowest set bit of the XOR lies in the first byte that differs, and its index
  divided by 8 is that byte's offset.

### Match finder loops

Change, in `bt4.ts`, `hc4.ts` and `hash234.ts`:

1. The search loops of `BT4` and `HC4` contain the byte loop of `getMatchLen`, and
   keep fields and repeatedly read bytes in locals.
2. `HC4.skip` adds runs of positions in `insert()`, which accesses the tables of
   `Hash234` directly and reads each byte and its CRC once.

Argument:

- _Lengths._ The loops visit the indexes `getMatchLen` visits, from the same start
  to the same limit. In `BT4`, `i` is then `readPos + len`, the index of the
  ordered comparison that follows. If `i` reaches `end`, the length is at least
  `niceLenLimit`, and the loop ends before that comparison.
- _Locals._ Nothing in the search loops writes the fields. `bBest` is read again
  whenever `lenBest` changes, and `matches.count` is stored on every way out.
- _Hashes in `insert()`._ It computes the expressions of `calcHashes`: at position
  `p`, `crc1` is the CRC of `buf[p]`, `b2` is `buf[p + 1]`, `b3` is `buf[p + 2]`
  and `next` is `p + 3`. The three tables are distinct arrays, so the order of
  writes between them doesn't matter, and the old `hash4Table` entry is read
  before it is replaced.
- _Limits of `insert()`._ `count` is at most `writePos - readPos - 4`, so each
  position has at least 4 bytes available, and `movePos(4, 4)` would return
  non-zero for it without touching `pendingSize`. It is at most
  `MAX_POS - 1 - lzPos`, so `lzPos` never reaches `MAX_POS` inside. What remains
  of `movePosition()` is the two increments and the wrap of `cyclicPos`. Positions
  outside those limits take the old path, one at a time.

### Optimum search with packed links and split loops

Change, in `lzma-encoder-normal.ts`:

1. `prev1IsLiteral` and `hasPrev2` are bits 16 and 17 of `optPrev`.
2. `calc1BytePrices` computes a literal's price only if the price so far plus the
   price of the bit that announces a literal is below the next position's price,
   or if literal + rep0 needs it.
3. `calcNormalMatchPrices` has one loop for lengths 2 to 4 and one for longer
   lengths. The rare prices that end in literal + rep0 are in `priceLitRep0`, which
   takes the state after the first match, long rep or not, as a parameter.
4. `updateOptStateAndReps` returns the state it stores, the callers pass it on, and
   the rotation of the reps is written out for each of the four cases. `nextState`
   is a local.

Argument:

- _Flags._ Positions are below 4096, so bits 16 and up are free. `set1` clears both
  flags, where the old code left `hasPrev2` stale, but that was read only when
  `prev1IsLiteral` was set, and the two methods that set it also write `hasPrev2`.
  `convertOpts` carries each position's own link, with its flags, in `link`, read
  by the statement that read `temp`, before that link is overwritten. The links it
  writes have no flags, and `getNextSymbol` reads them back as plain positions. A
  later search reads a position's link as a predecessor only after setting it. The
  short rep's guard can read an older one, and compares it without the flags, as
  before.
- _Skipped literal._ Prices are not negative, and a literal's price includes that
  of its first bit. So if the bound isn't below the next position's price, the
  literal's price isn't either, and the old code changed nothing. 0 marks a price
  that wasn't computed; a real price of 0 would only be computed twice.
- _Split loops._ Lengths 2, 3 and 4 have distance states 0, 1 and 2, and all longer
  ones have 3, so from length 5 the distance price is fixed for a match. Both loops
  visit the lengths and matches in the old order, and each check for literal +
  rep0 follows the price of the match's full length, as before.
- _Reps._ For `back` from 0 to 3, the old loops put `prev[back]` first, moved the
  reps in front of it back by one and left the rest. The four cases are these
  assignments. The source is another position's block, as the entry "Reps copied
  with element assignments" says.
- _State._ Nothing writes `opts.state[optCur]` during the calls that receive it.

### One-shot compression in WebAssembly (prototype)

Change: `wasm/encoder.ts` is a second port of the encoder, with both modes and
both match finders, written in AssemblyScript. One-shot compression, which is
`compress()`, `compressString()`, the same methods of `LZMA`, and
`compressAsync()` without a progress callback, uses it through
`src/wasm-encoder.ts` unless `endMarker` is set. Streams, other async
compression, and any failure to compile, allocate or run it use the TypeScript
encoder.

This entry isn't the full argument that a coder change needs. It lists what
differs from the TypeScript encoder and why each difference should not change the
output:

- _The window doesn't move._ The whole input is in memory, and the lookahead is
  the rest of the input. The TypeScript encoder starts a symbol only with
  `keepSizeAfter` bytes of lookahead or at the end of the input. No read goes
  further than that, so both see the same bytes and the same limits.
- _No normalization._ `compressWithWasm` clears the tables before `lzPos` could
  reach `MAX_POS`, and never passes an input long enough to reach it in one call.
- _Reused tables._ As in `BT4.reset` and `HC4.reset`, positions continue
  `cyclicSize` further, so old entries are too far back to be used.
- _Words._ `extendMatch` compares 8 bytes only while all of them are below the
  limit, and the lowest differing byte is the first one, as in `getLongMatchLen`.
- _Prices._ The tables are always computed, where the TypeScript encoder copies
  precomputed ones as long as the models have their initial probabilities.
- _Output bounds._ The output is the last block in memory. An output larger than
  its block runs past the end of memory and traps, or stays in unused memory.
  The caller then uses the TypeScript encoder, or gets the correct bytes.

### One-shot decompression in WebAssembly (prototype)

Change: `wasm/decoder.ts` is a second port of the LZMA decoder, written in
AssemblyScript. `decompress()`, `decompressString()`, `decompressRawLzma1()`, the
same methods of `LZMA`, and the async forms without a progress callback use it
through `src/wasm-decoder.ts` for inputs from 1 KiB to 256 MiB. Streams, LZMA2,
declared sizes above 256 MiB or the output limit, and any failure use the
TypeScript decoder. An output of unknown size above 256 MiB is therefore decoded
up to there twice.

Argument:

- _Errors._ An invalid header throws from the same `decodeHeader` as in
  `AloneDecoder`. The WebAssembly decoder itself reports no error. If it can't
  finish a stream within the limits, the TypeScript decoder decodes the whole input again,
  and returns or throws. So it is enough that the WebAssembly decoder accepts only what the
  TypeScript decoder accepts, with the same output.
- _Truncated input._ `inPos` never decreases, and a stream is accepted only with
  `inPos <= inEnd`. So no accepted stream used a byte past the input. The bytes
  read there are in the same memory, because the output block follows the input
  and has `OUTPUT_MARGIN` = 512 bytes more than the output. `decode` and
  `decodeLiterals` check `inPos` before each symbol, except for a match after a
  literal run and for the end marker. So at most two symbols are read past
  `inEnd`, with at most one byte for each of their fewer than 100 bits.
- _End of the stream._ `decode` makes the checks of `AloneDecoder.decode`. At the
  declared size, the code is 0 after normalizing, or one end marker follows and
  then the code is 0. An end marker is accepted earlier only for an unknown size or
  with `tolerateEarlyEndMarker`.
- _Distances._ The output never wraps, so a match is valid if its distance is
  below the output size and the dictionary size, which is at least 4 KiB as in
  `AloneDecoder.start`. There, `LzDecoder` compares with the output size until its
  buffer wraps, and then with the buffer's length. That is the dictionary size,
  unless the declared size or the limit is smaller, and then no accepted output is
  longer than the buffer.
- _Pausing._ `decode` stops for a larger output only between symbols. All its
  state is in globals and in memory, below the output's end, so it continues after
  the memory grows, and in another instance after `save()`, a copy and
  `restore()`.
- _Reuse._ An instance is used for many streams, but nothing of an earlier one can
  be read as data: `start` sets every global and all probabilities in use, the byte
  before the first literal counts as 0, and a match starts inside the output. Only
  reads past `inEnd` see old bytes, and such a stream is rejected.
- _Output bounds._ A symbol starts at least 280 bytes before the end of the output
  block. A match of `len` bytes writes at most `max(11, len + 7)` bytes, so at most
  280.
- _Output limit._ The block grows to at most the smallest limit and 512 bytes.
  `decode` pauses there only at an output of the limit and 232 bytes or more, so
  no output within the limit is given up.
- _Overlapping copies._ In `repeat`, a copy of 8 bytes at a distance `d < 8`
  writes `d` right bytes. The next one starts `d` further at twice the distance,
  so it has the same source, which now repeats for `2 * d` bytes. From distance 8
  on, a copy doesn't overlap its source.
- _Direct bits._ `decodeMatch` computes the mask from the sign of `code - range`, as
  `RangeDecoder.decodeDirectBits` does. `code >= range` is the same only while
  `code - range < 2^31`. `code < range` holds before the first direct bit. Halving
  an odd range `2n + 1` drops its top value, which no encoder produces. A damaged
  stream can have `code = 2n` there, which leaves `code = range = n` after the
  bit. From then on `code - range` can grow with each input byte, past `2^31`.
- _Bits without branches._ `clz(range) & 8` is 8 exactly if `range < 2^24`, because
  `range` is at least 2^16, as in the range encoder's entry. The next input byte is
  masked with 0 or 0xFFFFFFFF. For the update of a 1 bit, `(31 - prob) >> 5`
  rounds down, which is `-(prob >>> 5)`.

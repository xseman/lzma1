import {
	describe,
	expect,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CORPUS } from "../fixtures/corpus.ts";
import { buildInput } from "../fixtures/inputs.ts";
import { AloneDecoder } from "./alone-decoder.js";
import { compressData } from "./lzma.js";
import { decompressWithWasm } from "./wasm-decoder.js";

const INDEX = fileURLToPath(new URL("index.ts", import.meta.url));

/** Bytes that don't compress, so that the data is large enough for WebAssembly. */
function noise(length: number): Uint8Array {
	let seed = 1;
	return Uint8Array.from({ length }, () => (seed = (Math.imul(seed, 1103515245) + 12345) | 0) >>> 16);
}

function decodeInTypeScript(data: Uint8Array, tolerateEarlyEndMarker = false): Uint8Array {
	const chunks: Uint8Array[] = [];
	const decoder = new AloneDecoder((chunk) => chunks.push(chunk.slice()), 0, false, tolerateEarlyEndMarker);
	decoder.write(data);
	decoder.end();

	return new Uint8Array(Buffer.concat(chunks));
}

function withSize(data: Uint8Array, size: number): Uint8Array {
	const copy = data.slice();
	new DataView(copy.buffer).setBigUint64(5, BigInt(size), true);
	return copy;
}

function withUnknownSize(data: Uint8Array): Uint8Array {
	return data.slice().fill(0xFF, 5, 13);
}

// The identity test compares `decompress()` with XZ for Java through
// WebAssembly, so this keeps the TypeScript decoder covered too.
describe("decompressWithWasm()", () => {
	const inputs = CORPUS.map((cell) => ({ id: cell.id, input: buildInput(cell.input), cfg: cell.cfg }));

	test.each(inputs.map((cell) => [cell.id, cell] as const))("decodes the same bytes as the TypeScript decoder: %s", (_, { input, cfg }) => {
		const known = compressData(input, cfg);
		const unknown = withUnknownSize(compressData(input, { ...cfg, endMarker: true }));

		for (const data of [known, unknown]) {
			expect(decodeInTypeScript(data)).toEqual(input);
			const output = decompressWithWasm(data, false, undefined, Infinity);
			// Small inputs are left to the TypeScript decoder.
			expect(output).toEqual(data.length < 1024 ? undefined : input);
		}
	});

	test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("repeats a pattern of %i bytes", (period) => {
		const random = noise(2000);
		const input = Uint8Array.from({ length: 10_000 }, (_, i) => random[i < 2000 ? i : i % period]);

		expect(decompressWithWasm(compressData(input), false, undefined, Infinity)).toEqual(input);
	});

	test("continues in a larger memory when an output of unknown size grows", () => {
		const input = new Uint8Array(9 << 20).fill(7);
		input.set(noise(4000));
		const data = withUnknownSize(compressData(input, { level: 1, endMarker: true }));

		const output = decompressWithWasm(data, false, undefined, Infinity)!;

		expect(Buffer.compare(output, input)).toBe(0);
	});

	test("leaves errors and exceeded limits to the TypeScript decoder", () => {
		const input = noise(3000);
		const data = compressData(input);
		const unknown = withUnknownSize(compressData(input, { endMarker: true }));

		expect(decompressWithWasm(data.subarray(0, -1), false, undefined, Infinity)).toBeUndefined();
		expect(decompressWithWasm(data, false, undefined, 2999)).toBeUndefined();
		expect(decompressWithWasm(unknown, false, undefined, 2999)).toBeUndefined();
		expect(decompressWithWasm(unknown, false, undefined, 3000)).toEqual(input);
	});

	test("rejects a stream whose code leaves the range in the direct bits", () => {
		// An unsigned comparison there reads an end marker, and accepts it.
		const data = new Uint8Array(1037);
		data.set(Buffer.from(
			"AAAQAAD//////////wAg4PRXPWOWKJHncHfg5/J2MPOKVmK+O8ekWxsHEdoJ+ay/7L8tKLcdkH/ILlzE+E79xIeBb57Zz6hQboxU"
				+ "jhWCGRa4EXWR18Jk/03L6AQc2WTUs8+hlMHllZr4zvkc6nEBdzIiVxOtsD1evrrJugMJdW+Q5PDOIjCtAMDCnW5v+6yhzFUPVUzb"
				+ "q7GqtbJ/GqFciEjlWvqrS3Mqhdz43fWTQU/EiAaHcApFKb2oecgLb9eQI6Ggp4twXzlZtwPwkZDiB3bLZedudazFnVHSdbhFGcMc"
				+ "s0GX6nvGtPqyJCXDZewD597PLfZI6MOYnQmddYrniwtKITCSDUzpYzD//x7//QIgCg==",
			"base64",
		));

		expect(() => decodeInTypeScript(data)).toThrow("match distance is too large");
		expect(decompressWithWasm(data, false, undefined, Infinity)).toBeUndefined();
	});

	test("accepts only the damaged streams that the TypeScript decoder accepts", () => {
		const random = noise(6000);
		let accepted = 0;
		let rejected = 0;

		for (let i = 0; i < 40; ++i) {
			// Ends with a match at a distance of more or less than 4 KiB
			const matchLength = 20 + i;
			const input = new Uint8Array(5000 + i + matchLength);
			input.set(random.subarray(i, 5000 + 2 * i));
			const from = i % 2 === 0 ? 100 : 4000;
			input.copyWithin(5000 + i, from, from + matchLength);

			for (const endMarker of [false, true]) {
				const data = compressData(input, { level: 5, endMarker });
				const smallDict = data.slice();
				new DataView(smallDict.buffer).setUint32(1, 1, true);
				const firstByte = data.slice();
				firstByte[13] = 1;
				const damaged = [
					data,
					smallDict,
					withUnknownSize(smallDict),
					firstByte,
					withSize(data, input.length - 1),
					withSize(data, input.length + 1),
					withSize(data, input.length - matchLength),
				];
				for (let cut = 1; cut <= 8; ++cut) {
					damaged.push(data.subarray(0, -cut), withUnknownSize(data).subarray(0, -cut));
				}
				for (let k = 1; k <= 12; ++k) {
					const flipped = data.slice();
					flipped[k <= 6 ? data.length - k : 13 + k * 61] ^= 1 << (i % 8);
					damaged.push(flipped, withUnknownSize(flipped));
				}

				for (const stream of damaged) {
					for (const tolerate of [false, true]) {
						let expected: Uint8Array | undefined;
						try {
							expected = decodeInTypeScript(stream, tolerate);
							++accepted;
						} catch {
							// WebAssembly leaves the error to this decoder.
							++rejected;
						}
						expect(decompressWithWasm(stream, tolerate, undefined, Infinity)).toEqual(expected);
					}
				}
			}
		}

		// 160 of them aren't damaged.
		expect(accepted).toBeGreaterThan(160);
		expect(rejected).toBeGreaterThan(200);
	});

	test.each([false, true])("rejects a truncated stream that the bytes after it in memory complete (end marker: %p)", (endMarker) => {
		// The output follows the input, so its first byte replaces the missing
		// one. At this length, that byte is read only at the very end.
		const input = noise(1598);
		input[0] = 0;
		const data = compressData(input, { level: 1, endMarker });
		expect(data[data.length - 1]).toBe(0);

		const stream = endMarker ? withUnknownSize(data) : data;

		expect(decompressWithWasm(stream, false, undefined, Infinity)).toEqual(input);
		expect(decompressWithWasm(stream.subarray(0, -1), false, undefined, Infinity)).toBeUndefined();
	});

	test("takes no more memory than the output limit needs", () => {
		const script = `let peak = 0;
			const { grow } = WebAssembly.Memory.prototype;
			const { compress, decompress } = await import(${JSON.stringify(INDEX)});
			const input = new Uint8Array(20 << 20);
			input.set((${noise})(4000));
			const data = compress(input, { level: 1, endMarker: true }).fill(0xFF, 5, 13);
			WebAssembly.Memory.prototype.grow = function (pages) {
				const previous = grow.call(this, pages);
				peak = Math.max(peak, this.buffer.byteLength);
				return previous;
			};
			const output = decompress(data, { maxOutputLength: input.length });
			console.log(output.length === input.length, peak > input.length, peak < input.length + (1 << 20));`;

		const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

		expect(result.stdout).toBe("true true true\n");
	});

	test("reuses a decoder that is too large to keep", () => {
		const script = `let instances = 0;
			const { Instance } = WebAssembly;
			const { compress, decompress } = await import(${JSON.stringify(INDEX)});
			const input = new Uint8Array(6 << 20);
			input.set((${noise})(3000));
			const data = compress(input, 1);
			WebAssembly.Instance = class { constructor(module) { ++instances; return new Instance(module); } };
			for (let i = 0; i < 3; ++i) decompress(data);
			console.log(instances);`;

		const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

		expect(result.stdout).toBe("1\n");
	});

	test.each([
		["is missing", "delete globalThis.WebAssembly"],
		["is blocked", "WebAssembly.Module = class { constructor() { throw new WebAssembly.CompileError('blocked'); } }"],
		["runs out of memory", "WebAssembly.Memory.prototype.grow = () => { throw new RangeError('out of memory'); }"],
	])("decompress() still works when WebAssembly %s", (_, setup) => {
		const script = `${setup};
			const { compress, decompress } = await import(${JSON.stringify(INDEX)});
			const input = (${noise})(3000);
			console.log(Buffer.compare(decompress(compress(input)), input));`;

		const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

		expect(result.stdout).toBe("0\n");
	});
});

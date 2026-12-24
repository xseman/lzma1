import {
	describe,
	expect,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CORPUS } from "../fixtures/corpus.ts";
import { buildInput } from "../fixtures/inputs.ts";
import { AloneEncoder } from "./alone-encoder.js";
import { resolveOptions } from "./options.js";
import { compressWithWasm } from "./wasm-encoder.js";

const INDEX = fileURLToPath(new URL("index.ts", import.meta.url));
const OPTIONS = fileURLToPath(new URL("options.ts", import.meta.url));
const WASM_ENCODER = fileURLToPath(new URL("wasm-encoder.ts", import.meta.url));

// `compress()` compares these cells with XZ for Java through WebAssembly, so
// this keeps the TypeScript encoder covered too.
const cells = CORPUS.filter((cell) => cell.cfg.mode === "normal" && cell.cfg.matchFinder === "bt4");

describe("compressWithWasm()", () => {
	test.each(cells.map((cell) => [cell.id, cell] as const))("writes the same bytes as the TypeScript encoder: %s", (_, cell) => {
		const input = buildInput(cell.input);
		const options = resolveOptions(cell.cfg);
		const encoder = new AloneEncoder(options, input.length);
		encoder.write(input);

		const expected = encoder.finish();

		expect(compressWithWasm(input, options)).toEqual(expected);
		expect(compressWithWasm(input, options)).toEqual(expected);
	});

	test.each(
		[
			[{ mode: "fast" }],
			[{ matchFinder: "hc4" }],
			[{ endMarker: true }],
		] as const,
	)("leaves %p to the TypeScript encoder", (options) => {
		expect(compressWithWasm(new Uint8Array(100), resolveOptions(options))).toBeUndefined();
	});

	test.each([
		["is missing", "delete globalThis.WebAssembly"],
		["is blocked", "WebAssembly.Module = class { constructor() { throw new WebAssembly.CompileError('blocked'); } }"],
		["runs out of memory", "WebAssembly.Memory.prototype.grow = () => { throw new RangeError('out of memory'); }"],
	])("compress() still works when WebAssembly %s", (_, setup) => {
		const script = `${setup};
			const { compressString, decompressString } = await import(${JSON.stringify(INDEX)});
			const { compressWithWasm } = await import(${JSON.stringify(WASM_ENCODER)});
			const { resolveOptions } = await import(${JSON.stringify(OPTIONS)});
			console.log(compressWithWasm(new Uint8Array(100), resolveOptions()), decompressString(compressString("abc")));`;

		const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

		expect(result.stdout).toBe("undefined abc\n");
	});
});

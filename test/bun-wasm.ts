import { plugin } from 'bun';
import { Canvas } from '@napi-rs/canvas';

// Text-mask tests measure glyphs with a real 2D canvas in the CLI.
Object.defineProperty(globalThis, 'OffscreenCanvas', { value: Canvas });
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const directory = path.dirname(require.resolve('opencut-wasm/package.json'));
const glue = await import(pathToFileURL(path.join(directory, 'opencut_wasm_bg.js')).href);
const binary = new WebAssembly.Module(readFileSync(path.join(directory, 'opencut_wasm_bg.wasm')));
const instance = new WebAssembly.Instance(binary, { './opencut_wasm_bg.js': glue });

// The published bundler entry imports WebAssembly exports by name.
plugin({ name: 'OpenCut WASM', setup(build) {
  build.onLoad({ filter: /opencut_wasm_bg\.wasm$/ }, () => ({ loader: 'object', exports: instance.exports }));
} });

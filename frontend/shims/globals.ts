// Browser globals MeshJS's dependency tree expects from Node: Buffer and
// process. Imported first by wallet.ts so the polyfills are in place
// before any Mesh module evaluates. The Node-builtin module references
// (crypto/stream/events) are aliased to browserify polyfills in build.mjs.
import { Buffer } from "buffer";
import process from "process";

const g = globalThis as Record<string, unknown>;
g.Buffer ??= Buffer;
g.process ??= process;
g.global ??= globalThis;

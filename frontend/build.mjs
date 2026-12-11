// Bundle the wallet UI (wallet.ts + the off-chain browser library) into
// wallet.bundle.js so the frontend stays a static site: `just frontend`
// serves it locally and GitHub Pages hosts the same files. The dashboard
// (app.js) is not bundled — it stays dependency-free.
//
// MeshJS targets browsers but its dependency tree still references a few
// Node builtins (crypto/stream/events, via nanoid/cbor/bip39). The aliases
// below map them to the standard browserify polyfills declared in
// frontend/package.json — the same set webpack-based Mesh dApps use.
// Buffer/process globals are injected for the same reason.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "package.json"));
const { build } = require("esbuild");

// require.resolve("buffer") returns the Node builtin name, shadowing the
// polyfill package of the same name — resolve through package.json instead.
const polyfill = (name) => {
  const pkgJsonPath = require.resolve(`${name}/package.json`);
  const pkg = require(pkgJsonPath);
  const entry =
    typeof pkg.browser === "string" ? pkg.browser : (pkg.main ?? "index.js");
  return join(dirname(pkgJsonPath), entry);
};

await build({
  entryPoints: [join(here, "wallet.ts")],
  outfile: join(here, "wallet.bundle.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: false,
  alias: {
    crypto: polyfill("crypto-browserify"),
    stream: polyfill("stream-browserify"),
    events: polyfill("events"),
    buffer: polyfill("buffer"),
    process: polyfill("process"),
  },
  define: {
    "process.env.NODE_ENV": '"production"',
    global: "globalThis",
  },
  logLevel: "info",
});
console.log("frontend/wallet.bundle.js written");

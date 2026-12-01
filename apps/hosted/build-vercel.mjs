/**
 * Build for Vercel with the Build Output API (https://vercel.com/docs/build-output-api):
 *   .vercel/output/static            the console, calling /api on the same origin
 *   .vercel/output/functions/api.func the hosted backend, bundled into one Node function
 *   .vercel/output/config.json       routes: /api/* to the function, everything else to the console
 *
 *   pnpm build:vercel
 */
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const out = resolve(root, ".vercel/output");
rmSync(out, { recursive: true, force: true });

// 1. The console. An empty VITE_CONTROL_URL makes it call /api on its own origin.
execSync(`pnpm --filter @qorax/web exec vite build --outDir "${resolve(out, "static")}" --emptyOutDir`, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, VITE_CONTROL_URL: "" },
});

// 2. The backend: gateway, agent and control in one ESM bundle (all dependencies are pure JS).
const fn = resolve(out, "functions/api.func");
mkdirSync(fn, { recursive: true });

// @vercel/sandbox (data.analyze on Vercel) shares zod 4 with the MCP SDK. Bundled from its
// ES build, part of its dependency tree requires zod, so esbuild turns zod into lazily
// initialised modules and the MCP SDK then uses zod's classes before they exist ("is not a
// constructor" at load). Its CommonJS build requires zod's CommonJS build instead: a separate
// copy, and the ES zod the MCP SDK uses stays plain.
const sandboxRequire = createRequire(resolve(root, "packages/sandbox/package.json"));
const vercelSandboxCjs = {
  name: "vercel-sandbox-cjs",
  setup(b) {
    b.onResolve({ filter: /^@vercel\/sandbox$/ }, () => ({ path: sandboxRequire.resolve("@vercel/sandbox") }));
  },
};

await build({
  entryPoints: [resolve(here, "src/vercel.ts")],
  outfile: resolve(fn, "index.mjs"),
  plugins: [vercelSandboxCjs],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  legalComments: "none",
  logLevel: "warning",
  // CommonJS dependencies inside an ES module still expect these.
  banner: {
    js: [
      "import { createRequire as __qxRequire } from 'node:module';",
      "import { fileURLToPath as __qxPath } from 'node:url';",
      "import { dirname as __qxDir } from 'node:path';",
      "const require = __qxRequire(import.meta.url);",
      "const __filename = __qxPath(import.meta.url);",
      "const __dirname = __qxDir(__filename);",
    ].join(" "),
  },
});
writeFileSync(
  resolve(fn, ".vc-config.json"),
  JSON.stringify(
    { runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, supportsResponseStreaming: true, maxDuration: 300 },
    null,
    2,
  ),
);

// 3. Routes.
writeFileSync(
  resolve(out, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "^/api/(.*)$", dest: "/api?__path=$1" },
        // Pay per call at the path the on-chain manifests name: <gateway endpoint>/x402/<capability>.
        { src: "^/x402/(.*)$", dest: "/api?__path=x402/$1" },
        { handle: "filesystem" },
        { src: "^/(.*)$", dest: "/index.html" },
      ],
    },
    null,
    2,
  ),
);
console.log(`Vercel output written to ${out}`);

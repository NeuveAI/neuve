import { defineConfig } from "vite"
import type { Plugin } from "vite"
import { devtools } from "@tanstack/devtools-vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

/**
 * The loopback names the BFF answers to. The dev server refuses any
 * other Host header, so a page on another name that resolves to 127.0.0.1
 * (DNS rebinding) cannot reach the server functions or read their answers.
 */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1"]

/**
 * Workspace packages the server loads from their own package instead of
 * bundling them. `@neuve/harness` finds the parser and the
 * semantic-client worker beside its own sources (`createRequire(import.meta
 * .url)`), so bundling it would change what a review request freezes and its
 * run key. Records' packages stay external with it, so the server holds one
 * copy of each.
 */
const SERVER_EXTERNAL = [
  "@neuve/harness",
  "@neuve/records-core",
  "@neuve/records-schema",
  "@neuve/review-rules",
]
/** The same packages and their subpath exports, for the server build's bundler. */
const SERVER_EXTERNAL_IDS = new RegExp(
  `^(?:${SERVER_EXTERNAL.map((name) => name.replace("/", "\\/")).join("|")})(?:/.*)?$`
)

/**
 * The base a built app serves under, as an expression read when it runs. The
 * server takes `NEUVE_REVIEW_BASE` from the process that imports it ("/" when
 * unset); the browser takes the folder above its own chunk, since every chunk
 * sits in `<base>assets/`.
 */
const RUNTIME_BASE = {
  server: '(process.env.NEUVE_REVIEW_BASE || "/")',
  client: 'new URL("../", import.meta.url).pathname',
}

/**
 * Makes a production build serve under the base given when it is served, so
 * one build serves `/` and `/review/<project>/` alike. Vite's asset URLs,
 * `import.meta.env.BASE_URL`, the router's basepath and the server functions'
 * address all read the run-time base; Start's manifest is rebased per request
 * by the server entry (`src/server.ts`).
 */
const runtimeBase = (): Plugin => ({
  name: "neuve:runtime-base",
  apply: "build",
  config: () => ({
    experimental: {
      renderBuiltUrl: (filename, { hostType, ssr }) =>
        hostType === "css"
          ? { relative: true }
          : {
              runtime: `${ssr ? RUNTIME_BASE.server : RUNTIME_BASE.client} + ${JSON.stringify(filename)}`,
            },
    },
  }),
  configEnvironment: (name) => {
    const base = name === "client" ? RUNTIME_BASE.client : RUNTIME_BASE.server
    const serverFnBase = `(${base} + "_serverFn/")`
    return {
      define: {
        "import.meta.env.BASE_URL": base,
        "process.env.TSS_ROUTER_BASEPATH": base,
        "import.meta.env.TSS_ROUTER_BASEPATH": base,
        "process.env.TSS_SERVER_FN_BASE": serverFnBase,
        "import.meta.env.TSS_SERVER_FN_BASE": serverFnBase,
      },
    }
  },
})

const config = defineConfig({
  optimizeDeps: { holdUntilCrawlEnd: false },
  resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom", "jotai"] },
  server: { host: "127.0.0.1", allowedHosts: LOOPBACK_HOSTS },
  preview: { host: "127.0.0.1", allowedHosts: LOOPBACK_HOSTS },
  ssr: { external: SERVER_EXTERNAL },
  // Vite externalizes only JavaScript files by itself, and these packages
  // export TypeScript, which Bun runs; the server build leaves them as imports.
  environments: {
    ssr: { build: { rolldownOptions: { external: [SERVER_EXTERNAL_IDS] } } },
  },
  plugins: [
    devtools({ consolePiping: { enabled: false } }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    runtimeBase(),
  ],
})

export default config

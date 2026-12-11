import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { Effect, Option } from "effect";
import {
  GraphEngineUnavailable,
  observeGraphProvider,
} from "@neuve/graph-client";
import {
  BASE_REVISION,
  BASE_WEIGHTS_SHA256,
  RERANKER_WORKER_SHA256,
  WORKER_SHA256,
} from "@neuve/semantic-client";
import type { E0Runtime } from "./e0.ts";
import type { GraphRuntime } from "./graph-search.ts";
import { BENCH_R_IDENTITY } from "./hybrid.ts";
import {
  DEFAULT_RETRIEVER,
  type E0Config,
  type GraphConfig,
  type HybridConfig,
} from "./retriever.ts";
import type { Settings } from "./settings.ts";

/** What hybrid search needs on this machine, from the user's settings (`search.hybrid`). */

/** How long a relations round waits on Graph at a time; the read keeps running past it. */
export const GRAPH_DEADLINE_MS = 20_000;
/** Graph's pool depth, as the benchmark's G-fork arm and H3's Graph input. */
export const GRAPH_TOP_K = 50;

/** E0 as the benchmark encoded it (arms.dev.json `models.E0`). */
export const E0_RETRIEVER: E0Config = {
  id: "e0",
  model: {
    hfId: "google/embeddinggemma-2",
    revision: BASE_REVISION,
    weightsSha256: BASE_WEIGHTS_SHA256,
    recipe: "embeddinggemma2-code-retrieval-title-path-v1",
  },
  documents: {
    contract: "bench.encode-chunk@1",
    device: "cuda",
    dtype: "float32",
  },
  queries: {
    encoder: "semantic-client-base",
    workerSha256: WORKER_SHA256,
    device: "cpu",
    dtype: "float32",
  },
};

/** What hybrid leads need here (settings `search.hybrid`), apart from the agents' search tools. */
export interface HybridRuntime {
  readonly device: "cpu" | "mps";
  /** E0's encoder: chunk vectors on `device`, query vectors on the CPU. */
  readonly e0: E0Runtime;
  readonly graph: GraphRuntime;
  /** Model processes resident at once (settings `models`, 1 unless set). */
  readonly models: number;
  /** A job pauses before a hunk below this free disk or above this swap in use. */
  readonly limits: {
    readonly minFreeDiskBytes: number;
    readonly maxSwapUsedBytes: number;
  };
  readonly reranker: {
    readonly snapshot: string;
    readonly worker: string;
    readonly workerSha256: string;
  };
}

export interface SearchRuntime {
  readonly hybrid?: HybridRuntime | undefined;
  /** Why hybrid search has no runtime here. */
  readonly problem?: string | undefined;
}

const executable = (path: string) => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Finds the Graph executable for the harness and CLI, or throws `GraphEngineUnavailable`. */
export const discoverSearchGraphBinary = (
  input: Readonly<{ override: string | undefined; executable: string }> = {
    override: process.env.NEUVE_GRAPH_BINARY,
    executable: process.execPath,
  },
): string => {
  if (input.override !== undefined) {
    if (!executable(input.override))
      throw new GraphEngineUnavailable({
        message:
          "NEUVE_GRAPH_BINARY must name an executable Neuve Graph file, so no scope or code was read. Run neuve doctor to see how to fix it.",
      });
    return resolve(input.override);
  }
  const directory = dirname(realpathSync(input.executable));
  const installed = resolve(directory, "../lib/neuve/entire-graph");
  if (executable(installed)) return installed;
  const sibling = resolve(directory, "../../neuve-graph/entire-graph");
  if (executable(sibling)) return sibling;
  const source = resolve(
    import.meta.dir,
    "../../../apps/neuve-graph/entire-graph",
  );
  if (!Bun.main.startsWith("/$bunfs/") && executable(source)) return source;
  throw new GraphEngineUnavailable({
    message: `The Graph engine is missing, so no scope or code was read. Neuve looked at ${installed}, ${sibling} and, from source, ${source}. Run neuve doctor to see how to fix it.`,
  });
};

/**
 * A semantic-client worker script (`worker.py` by default): beside its sources in the workspace,
 * else the installed copy beside the CLI (`bun run install:cli`: `<prefix>/lib/neuve/semantic/`),
 * which a compiled binary needs because it cannot ship Python files inside itself.
 */
const semanticWorker = (file = "worker.py") => {
  try {
    const require = createRequire(import.meta.url);
    const beside = join(
      dirname(require.resolve("@neuve/semantic-client")),
      file,
    );
    if (existsSync(beside)) return beside;
  } catch {
    // Not in the workspace: the installed copy below.
  }
  const installed = resolve(
    dirname(realpathSync(process.execPath)),
    "../lib/neuve/semantic",
    file,
  );
  return existsSync(installed) ? installed : undefined;
};

const sha256File = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

const GIB = 1024 ** 3;

const sameFile = (path: string, sha256: string) => {
  try {
    return sha256File(path) === sha256;
  } catch {
    return false;
  }
};

/**
 * What the settings give this machine. `storeDirectory` is the Records store's folder: Graph's
 * clones and snapshot cache live under it, so they go with the store.
 */
export const searchRuntimeFrom = (
  settings: Option.Option<Settings>,
  storeDirectory: string,
  discovery = {
    override: process.env.NEUVE_GRAPH_BINARY,
    executable: process.execPath,
  },
): SearchRuntime => {
  const search = Option.getOrUndefined(settings)?.search;
  let problem: string | undefined;
  let hybrid: HybridRuntime | undefined;
  if (search?.hybrid !== undefined) {
    const setup = search.hybrid;
    const reranker =
      setup.reranker.worker ?? semanticWorker("reranker_worker.py");
    const encoder = setup.e0.worker ?? semanticWorker();
    let engine: string | undefined;
    try {
      engine = setup.graph?.executable ?? discoverSearchGraphBinary(discovery);
    } catch (error) {
      problem = String(error);
    }
    const paths = [setup.python, setup.e0.snapshot, setup.reranker.snapshot];
    if (engine !== undefined) {
      if (reranker === undefined || encoder === undefined)
        problem = "no semantic-client worker scripts found";
      else if (![...paths, engine, reranker, encoder].every(isAbsolute))
        problem =
          "the hybrid Python, snapshots, Graph engine and workers must be absolute paths";
      else if (!executable(engine)) problem = `no Graph engine at ${engine}`;
      else if (!executable(setup.python))
        problem = `no Python at ${setup.python} (search.hybrid.python)`;
      else if (!existsSync(setup.e0.snapshot))
        problem = `no embedding model at ${setup.e0.snapshot} (search.hybrid.e0.snapshot)`;
      else if (!existsSync(setup.reranker.snapshot))
        problem = `no reranker model at ${setup.reranker.snapshot} (search.hybrid.reranker.snapshot)`;
      else if (!sameFile(reranker, RERANKER_WORKER_SHA256))
        problem = `the reranker worker at ${reranker} is not the one this build expects`;
      else
        try {
          hybrid = {
            device: setup.device,
            models: setup.models ?? 1,
            limits: {
              minFreeDiskBytes: (setup.limits?.minFreeDiskGiB ?? 13) * GIB,
              maxSwapUsedBytes: (setup.limits?.maxSwapUsedGiB ?? 15) * GIB,
            },
            e0: {
              python: setup.python,
              snapshot: setup.e0.snapshot,
              worker: encoder,
            },
            graph: {
              executable: engine,
              workDirectory: join(storeDirectory, "graph"),
            },
            reranker: {
              snapshot: setup.reranker.snapshot,
              worker: reranker,
              workerSha256: RERANKER_WORKER_SHA256,
            },
          };
        } catch (error) {
          problem = `the reranker worker is unreadable: ${String(error)}`;
        }
    }
  }
  return { hybrid, problem };
};

/** The Graph engine's identity, as its provider reports it through graph-client. */
export const graphConfigFor = (runtime: GraphRuntime) =>
  Effect.map(
    observeGraphProvider({ executable: runtime.executable }),
    (provider): GraphConfig => ({
      id: "graph",
      engine: {
        sha256: provider.executable.sha256,
        provider: provider.name,
        version: provider.version,
        identityRevision: provider.identityRevision,
      },
      profile: "full",
      topK: GRAPH_TOP_K,
    }),
  );

/** The hybrid setup, or what this machine is missing for it. */
export const requireHybrid = (runtime: SearchRuntime) =>
  runtime.hybrid === undefined
    ? Effect.fail(
        new Error(
          `hybrid search is not set up on this machine (${runtime.problem ?? "no search.hybrid in your Neuve settings"})`,
        ),
      )
    : Effect.succeed(runtime.hybrid);

/**
 * Hybrid leads as the runtime serves them: BM25, E0 over chunk vectors encoded on
 * this machine (the benchmark's contract, this device), Graph's pool answer, the benchmark's
 * fusion settings and the reranker on this device.
 */
export const hybridConfigFor = (
  hybrid: HybridRuntime,
  graph: GraphConfig,
): HybridConfig => ({
  id: "hybrid",
  members: {
    bm25: DEFAULT_RETRIEVER,
    e0: {
      ...E0_RETRIEVER,
      // One encoder process serves the chunks and the queries, on the chunks' device.
      queries: { ...E0_RETRIEVER.queries, device: hybrid.device },
      documents: {
        contract: "bench.encode-chunk@1",
        device: hybrid.device,
        dtype: "float32",
        encoder: { name: "semantic-client-base", workerSha256: WORKER_SHA256 },
      },
    },
    graph,
  },
  fusion: {
    method: "layered-rrf",
    k: 60,
    inputTokens: 256_000,
    deepTokens: 512_000,
    minItems: 50,
    tokens: "chunk-estimate",
  },
  reranker: {
    model: {
      hfId: BENCH_R_IDENTITY.hfId,
      revision: BENCH_R_IDENTITY.revision,
      weightsSha256: BENCH_R_IDENTITY.weights["model.safetensors"],
      recipe: BENCH_R_IDENTITY.recipe,
      instruction: BENCH_R_IDENTITY.rerank.instruction,
    },
    runner: {
      workerSha256: hybrid.reranker.workerSha256,
      device: hybrid.device,
      dtype: "float32",
    },
    depth: 50,
  },
});

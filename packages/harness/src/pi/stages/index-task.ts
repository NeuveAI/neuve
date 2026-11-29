import type { Task, TaskRuntime } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { withCodeWork } from "../../code-work.ts";
import { captureOutlineSource } from "../../graph-outline.ts";
import { RangeManifest } from "../../manifest.ts";
import { cutoffAt, storedOutput } from "../../pipeline.ts";
import { indexOf } from "../../retrievers.ts";
import { definePolicyTask } from "../failure-policy.ts";
import type { StageServices } from "./services.ts";

/**
 * The head tree's index, which the `uses` and `defs` lookups and the relations read wait on, built
 * with or without a Graph engine as work the review starts and no step waits for. It is
 * `treeIndex`'s one run per tree, so a lookup that comes first or later joins it. The review owns
 * it: a stop ends it, and so does the review's cut-off. A failed build, the cut-off and a stop are
 * each written to the run log (`index.prefetch`) with their outcome. A failed build changes nothing
 * else: a lookup then makes its own attempt.
 */
export const INDEX_TASK = "neuve.index";
export type IndexInput = {
  /** The range manifest's computation key. */
  readonly manifest: string;
  readonly cutoffAt: number;
};
type IndexCheckpoint = { readonly phase: "run" };
type Runtime = TaskRuntime<IndexInput, IndexCheckpoint, null, object>;

export const indexTask = (
  services: StageServices,
): Task<IndexInput, IndexCheckpoint, null, object> => {
  const { ctx } = services;
  const end = (
    runtime: Runtime,
    context: Parameters<Runtime["commit"]>[1],
    status: "completed" | "aborted",
  ) =>
    runtime.commit(
      () => ({
        status: "terminal",
        outcome:
          status === "completed"
            ? { status, result: null }
            : { status, reason: "stopped", result: null },
      }),
      context,
    );
  return definePolicyTask<IndexInput, IndexCheckpoint, null>({
    name: INDEX_TASK,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const cutoff = AbortSignal.timeout(
          Math.max(0, task.input.cutoffAt - runtime.now()),
        );
        let tree: string | undefined;
        try {
          await services.run(
            withCodeWork(
              ctx.location,
              false,
              Effect.gen(function* () {
                const manifest = yield* storedOutput(
                  ctx,
                  task.input.manifest,
                  RangeManifest,
                );
                tree = manifest.range.headTree;
                yield* indexOf(ctx.repository, tree, captureOutlineSource());
              }),
              cutoffAt(ctx),
            ),
            AbortSignal.any([runtime.signal, cutoff]),
          );
        } catch (error) {
          // pi's own cancellation goes to `abort`; anything else ends this task, never the review.
          if (runtime.signal.aborted) throw error;
          ctx.log.write({
            type: "index.prefetch",
            manifest: task.input.manifest,
            ...(tree === undefined ? {} : { tree }),
            ...(cutoff.aborted
              ? { outcome: "cutoff" }
              : {
                  outcome: "failed",
                  error: String((error as { _tag?: unknown })._tag ?? "error"),
                }),
          });
        }
        await end(runtime, context, "completed");
      },
    },
    abort: async (task, runtime, context) => {
      ctx.log.write({
        type: "index.prefetch",
        manifest: task.input.manifest,
        outcome: "stopped",
      });
      await end(runtime, context, "aborted");
    },
  });
};

import { Effect } from "effect";
import { Worker } from "@neuve/records-core";
import type { OutlineSource } from "./graph-outline.ts";
import { treeIndex } from "./search-index.ts";

/** A tree's index. Every caller reaches treeIndex's one source-bound cross-process run. */
export const indexOf = (
  repository: string,
  tree: string,
  source: OutlineSource,
) =>
  Effect.flatMap(Worker.HeavyWork, (gate) =>
    gate.start(
      treeIndex(repository, tree, source).pipe(
        Effect.provideService(
          Worker.HeavyWork,
          Worker.HeavyWork.defaultValue(),
        ),
      ),
    ),
  );

import { Effect, Option } from "effect";
import type { z } from "zod";
import type { CaptureFiled } from "@neuve/records-schema";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Blobs,
  Log,
  captureMarkBasis,
  type StoreLocation,
} from "@neuve/records-core";
import { prunedScan, sealScan } from "./job.ts";
import { markFor } from "./records.ts";
import { runScanProcess } from "./process.ts";

/** Default audits observe. Explicit repairs append a new mark with the old mark as superseded. */
export const auditCapture = (input: {
  location: StoreLocation;
  event: z.infer<typeof CaptureFiled>;
  command: readonly string[];
  repair?: boolean;
}) =>
  Effect.gen(function* () {
    const rawCapture = input.event.payload.rawCapture;
    let filing = input.event.id;
    const mark = yield* markFor(rawCapture);
    if (
      input.repair === true &&
      Option.isNone(yield* Log.get(input.event.id))
    ) {
      // An unfiled legacy manifest must still be original at the moment it becomes a source.
      const sql = yield* SqlClient;
      const [stored] = yield* sql
        .withTransaction(
          Effect.andThen(
            Blobs.captureSource(rawCapture),
            Log.append([input.event]),
          ),
        )
        .pipe(
          Effect.catchTag("BlobPruned", (error) =>
            Effect.fail(prunedScan(error.message)),
          ),
        );
      filing = stored!.id;
    }
    const verdict = yield* runScanProcess({
      ...input,
      observe: input.repair !== true,
    });
    const basis = verdict.basis ?? "source-scan";
    const disagrees =
      mark === undefined ||
      verdict.outcome !== mark.payload.outcome ||
      verdict.reason !== mark.payload.reason ||
      verdict.record !== mark.payload.record ||
      captureMarkBasis(mark) !== basis;
    const repair =
      input.repair === true && disagrees
        ? yield* sealScan({ rawCapture, filing }, verdict, mark?.id)
        : { repaired: false };
    return {
      rawCapture,
      mark: mark?.payload.outcome ?? "unmarked",
      observed: verdict.outcome,
      basis,
      markBasis: mark === undefined ? "unmarked" : captureMarkBasis(mark),
      disagrees,
      ...repair,
    };
  });

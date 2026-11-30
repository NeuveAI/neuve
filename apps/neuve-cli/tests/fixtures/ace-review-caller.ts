import { mock } from "bun:test";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import {
  Ancestry,
  Caller,
  Sessions,
  storeLocationIn,
} from "@neuve/records-core";
import { Effect } from "effect";

mock.module("../../src/review-cli.ts", () => ({
  runReviewCli: async () => {
    const location = storeLocationIn(process.env.ACE_HOME!);
    const worker = {
      pid: process.ppid,
      ppid: 1,
      start: "Sat Oct 17 13:30:35 2026",
      command: "ace-worker",
    };
    const processes = new Map([
      [worker.pid, worker],
      [
        process.pid,
        { ...worker, pid: process.pid, ppid: worker.pid, command: "ace" },
      ],
    ]);
    const caller = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Sessions.writeSession(location, {
          version: 1,
          harness: "neuve-pi",
          sessionId: "0000000000000001",
          actorId: "a".repeat(64),
          owner: Ancestry.identityOf(worker),
        });
        return yield* Caller.resolveCaller(location, {
          processes: () => processes,
        });
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    console.log(JSON.stringify(caller));
    return 0;
  },
}));

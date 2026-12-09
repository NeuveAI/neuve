// Why: a dump must disclose a rejected capture or a torn line even after the writer exits.
import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDump } from "../../../src/pi/capture/build.ts";
import {
  JOURNAL_FILE,
  OBJECTS_DIRECTORY,
  openCaptureJournal,
  readCaptureLosses,
  sha256Of,
} from "../../../src/pi/capture/journal.ts";
import {
  CAPTURE_LOSS_FILE,
  CREDENTIAL_LOSS_RESERVE_FILE,
  DEFAULT_LIMITS,
  type CaptureEvent,
  type CaptureLoss,
} from "../../../src/pi/capture/types.ts";

const directory = mkdtempSync(join(tmpdir(), "harness-capture-journal-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const START: CaptureEvent = {
  type: "run.start",
  scope: { runId: "R" },
  runKind: "scored",
  sourceRevision: "abc123",
  route: "chatgpt",
  pricing: "subscription",
};
const END: CaptureEvent = {
  type: "run.end",
  scope: { runId: "R" },
  status: "completed",
};

const thrown = (run: () => void) => {
  try {
    run();
    return "kept";
  } catch (error) {
    return error;
  }
};

test("ordinary losses keep only the first loss in the fixed reserve", async () => {
  const folder = join(directory, "ordinary-loss-marker");
  const journal = openCaptureJournal(folder, "R", {
    allowCredentialLoss: true,
  });
  journal.capture(START);
  journal.capture(END);
  journal.close();
  const reserve = join(folder, CREDENTIAL_LOSS_RESERVE_FILE);
  const empty = readFileSync(reserve);
  const first: CaptureLoss = {
    callId: "9ebb6e01-424a-4b91-9137-43860e003713",
    event: "model.event",
    kind: "io",
    reason: "disk full",
    at: "2026-11-27T12:00:00.000Z",
  };
  const fault = spyOn(fs, "writeFileSync").mockImplementation(() => {
    throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
  });
  try {
    journal.capture.recordLoss?.(first, false);
    for (let index = 0; index < 12; index++)
      journal.capture.recordLoss?.(
        { ...first, callId: crypto.randomUUID() },
        false,
      );
  } finally {
    fault.mockRestore();
  }
  const recorded = readFileSync(reserve);
  expect(recorded.byteLength).toBe(4096);
  expect(recorded.subarray(0, 512)).not.toEqual(empty.subarray(0, 512));
  expect(recorded.subarray(512)).toEqual(empty.subarray(512));
  expect(readCaptureLosses(folder)).toEqual([
    { ...first, ordinaryOverflow: {} },
  ]);
  const { run } = await buildDump({ journal: folder, runId: "R" });
  expect(run.complete).toBe(false);
  expect(run.gaps).toContainEqual(
    expect.objectContaining({
      code: "journal-failed",
      count: 1,
      detail: expect.stringContaining("may be missing further ordinary losses"),
    }),
  );
});

const gapsOf = async (folder: string) =>
  (await buildDump({ runId: "R", journal: folder })).run.gaps.map((gap) => [
    gap.code,
    gap.count,
    gap.detail,
  ]);

for (const destination of ["loss file", "reserve", "log only"]) {
  test(`a full journal discloses a restart without model calls in the ${destination}`, async () => {
    const folder = join(directory, destination);
    const previous = openCaptureJournal(folder, "R", {
      allowCredentialLoss: true,
    });
    previous.capture(START);
    previous.capture(END);
    previous.close();
    expect(
      (await buildDump({ journal: folder, runId: "R" })).run.complete,
    ).toBe(true);
    const limits = {
      ...DEFAULT_LIMITS,
      journalBytes: statSync(join(folder, JOURNAL_FILE)).size,
    };
    const diskFull = () => {
      throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
    };
    const lossFileFault =
      destination === "loss file"
        ? undefined
        : spyOn(fs, "writeFileSync").mockImplementation(diskFull);
    const reserveFault =
      destination === "log only"
        ? spyOn(fs, "writeSync").mockImplementation(diskFull)
        : undefined;
    const reported: unknown[] = [];
    try {
      const journal = openCaptureJournal(folder, "R", {
        limits,
        allowCredentialLoss: true,
        onCaptureLoss: (loss, persisted) => reported.push({ loss, persisted }),
      });
      const scope = { runId: "R", conversationId: 1 };
      expect(
        thrown(() => journal.capture({ type: "session.bind", scope })),
      ).toMatchObject({ kind: "full", event: "journal.open" });
      expect(
        thrown(() =>
          journal.capture({
            type: "artifact",
            scope,
            name: "route-admission.json",
            mediaType: "application/json",
            bytes: Buffer.from("{}"),
          }),
        ),
      ).toMatchObject({ kind: "full", event: "journal.open" });
      expect(thrown(journal.close)).toMatchObject({
        kind: "full",
        event: "journal.open",
      });
    } finally {
      reserveFault?.mockRestore();
      lossFileFault?.mockRestore();
    }

    const { run } = await buildDump({ journal: folder, runId: "R", limits });
    const persisted = destination !== "log only";
    expect(run.complete).toBe(!persisted);
    const losses = readCaptureLosses(folder, limits);
    const startupLoss = expect.objectContaining({
      sessionId: expect.any(String),
      event: "journal.open",
      kind: "full",
      reason: "journal limit",
    });
    expect(reported).toEqual([{ loss: startupLoss, persisted }]);
    expect(losses).toEqual(persisted ? [startupLoss] : []);
    expect(fs.existsSync(join(folder, CAPTURE_LOSS_FILE))).toBe(
      destination === "loss file",
    );
    if (persisted) {
      const [loss] = losses;
      if (loss?.event !== "journal.open")
        throw new Error("Expected a journal open loss");
      expect(run.gaps).toEqual([
        {
          kind: "capture",
          code: "journal-failed",
          count: 1,
          detail: expect.stringContaining(
            `session ${loss.sessionId} lost capture at journal.open`,
          ),
        },
      ]);
    } else {
      expect(run.gaps).toEqual([]);
    }
  });
}

test("an invalid event is thrown to its emitter, nothing after it is kept, and the reopened journal's dump says so", async () => {
  const folder = join(directory, "invalid");
  const journal = openCaptureJournal(folder, "R");
  journal.capture(START);
  expect(
    thrown(() =>
      journal.capture({
        type: "stage.end",
        scope: { runId: "R", stage: "" },
        status: "completed",
      }),
    ),
  ).toMatchObject({
    _tag: "CaptureFailed",
    kind: "invalid",
    event: "stage.end",
  });
  expect(thrown(() => journal.capture(END))).toMatchObject({
    _tag: "CaptureFailed",
    kind: "failed",
    event: "run.end",
  });
  expect(thrown(() => journal.close())).toMatchObject({ kind: "invalid" });

  const reopened = openCaptureJournal(folder, "R");
  reopened.capture(END);
  reopened.close();
  expect(await gapsOf(folder)).toEqual([
    [
      "journal-failed",
      1,
      "stage.end: scope.stage Too small: expected string to have >=1 characters",
    ],
    [
      "journal-interrupted",
      1,
      "capture sessions opened at line 1 ended without a clean close (a crash, a failed capture, or a capture taken while one was open), so events may be missing",
    ],
  ]);
});

// The session writes through a descriptor it holds, which a later chmod does not refuse, so the
// refusal is the disk's own: a child under a file-size limit (its SIGXFSZ ignored, as a full disk
// returns an error rather than a signal) writes what fits of one line, then gets EFBIG.
test("a later append replaces the torn tail left by a failed model capture write", async () => {
  const folder = join(directory, "refused");
  const child = Bun.spawnSync(
    [
      "/bin/sh",
      "-c",
      'trap "" XFSZ; ulimit -f 8; exec "$0" "$@"',
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "journal-child.ts"),
      "refuse",
      folder,
    ],
    { env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } },
  );
  expect(child.exitCode).toBe(0);
  const seen = JSON.parse(child.stdout.toString());
  expect(seen).toMatchObject({
    refused: "io:model.request",
    next: "kept",
    closed: "io:model.request",
  });
  expect(seen.afterRefusal).toBeGreaterThan(seen.before);
  expect(seen.afterClose).toBeLessThan(seen.afterRefusal);
  expect(statSync(join(folder, JOURNAL_FILE)).size).toBe(seen.afterClose);
  expect((await gapsOf(folder)).map(([code]) => code)).toEqual([
    "journal-interrupted",
  ]);
});

test("a lost artifact leaves a gap in the dump after journal writes recover", async () => {
  const folder = join(directory, "lost-artifact");
  const journal = openCaptureJournal(folder, "R");
  journal.capture(START);
  const objects = join(folder, OBJECTS_DIRECTORY);
  chmodSync(objects, 0o500);
  try {
    expect(
      thrown(() =>
        journal.capture({
          type: "artifact",
          scope: { runId: "R" },
          name: "notes.txt",
          mediaType: "text/plain",
          bytes: Buffer.from("lost artifact"),
        }),
      ),
    ).toMatchObject({ kind: "io", event: "artifact" });
  } finally {
    chmodSync(objects, 0o700);
  }
  journal.capture(END);
  expect(thrown(() => journal.close())).toMatchObject({
    kind: "io",
    event: "artifact",
  });
  const { run } = await buildDump({ journal: folder, runId: "R" });
  expect(run.complete).toBe(false);
  expect(run.gaps.map(({ code, count }) => [code, count])).toEqual([
    ["journal-interrupted", 1],
  ]);
  expect(run.gaps[0]?.detail).toContain("Lost writes: artifact.");
});

// A tool's output file the journal can't keep must never stop the run's later capture.
test("a spill outside the roots is a lost write: later events are kept and the dump names the gap", async () => {
  const folder = join(directory, "refused-spill");
  const roots = join(directory, "refused-spill-roots");
  mkdirSync(roots);
  const journal = openCaptureJournal(folder, "R", { spillRoots: [roots] });
  journal.capture(START);
  const outside = "/tmp/tmp-90xNKY/pi-output-in-a-vm.log";
  expect(
    await journal
      .ingest({
        scope: { runId: "R" },
        name: "bash-c1-full-output",
        mediaType: "text/plain",
        path: outside,
      })
      .catch((error: unknown) => error),
  ).toMatchObject({
    kind: "io",
    event: "artifact",
    detail: `bash-c1-full-output: ${outside} is outside the tool-generated roots`,
  });
  expect(thrown(() => journal.capture(END))).toBe("kept");
  expect(thrown(() => journal.close())).toMatchObject({
    kind: "io",
    event: "artifact",
  });
  const { run } = await buildDump({ journal: folder, runId: "R" });
  expect(run.complete).toBe(false);
  expect(run.gaps.map(({ code }) => code)).toEqual(["journal-interrupted"]);
  expect(run.gaps[0]?.detail).toContain("Lost writes: artifact.");
});

test("a spill read through the environment that wrote it is kept though its path is not on this disk", async () => {
  const folder = join(directory, "read-through-spill");
  const journal = openCaptureJournal(folder, "R", { spillRoots: [] });
  journal.capture(START);
  const full = Buffer.from("full output written inside the VM\n");
  const failed = (path: string, read: () => Promise<Uint8Array>) =>
    journal
      .ingest({
        scope: { runId: "R" },
        name: `bash-${path}`,
        mediaType: "text/plain",
        path,
        read,
      })
      .catch((error: unknown) => error);
  expect(
    await failed("/tmp/tmp-vm/pi-output-1.log", async () => full),
  ).toBeUndefined();
  expect(
    await failed("/tmp/tmp-vm/pi-output-2.log", async () => {
      throw new Error(
        "/tmp/tmp-vm/pi-output-2.log is over the 33554432-byte limit",
      );
    }),
  ).toMatchObject({
    kind: "io",
    detail:
      "bash-/tmp/tmp-vm/pi-output-2.log: /tmp/tmp-vm/pi-output-2.log is over the 33554432-byte limit",
  });
  journal.capture(END);
  expect(thrown(() => journal.close())).toMatchObject({ kind: "io" });
  const dump = await buildDump({ journal: folder, runId: "R" });
  const [artifact] = dump.run.artifacts;
  expect(dump.run.artifacts).toHaveLength(1);
  expect(artifact).toMatchObject({
    name: "bash-/tmp/tmp-vm/pi-output-1.log",
    original: { sha256: sha256Of(full), size: full.byteLength },
  });
});

// A close that races an ingest must not mark the session whole while the spill lands after it, or
// the dump calls itself complete without the artifact.
test("a close while a spill is still being kept fails the journal instead of marking it whole", async () => {
  const folder = join(directory, "racing");
  const spills = join(directory, "racing-spills");
  mkdirSync(spills);
  writeFileSync(join(spills, "out.log"), "full output\n");
  const journal = openCaptureJournal(folder, "R", { spillRoots: [spills] });
  journal.capture(START);
  journal.capture(END);
  const ingesting = journal
    .ingest({
      scope: { runId: "R" },
      name: "bash full output",
      mediaType: "text/plain",
      path: join(spills, "out.log"),
    })
    .then(
      () => "kept",
      (error: { kind: string }) => error.kind,
    );
  expect(thrown(() => journal.close())).toMatchObject({
    _tag: "CaptureFailed",
    kind: "invalid",
    event: "journal.close",
  });
  expect(await ingesting).toBe("failed");
  const dump = await buildDump({ runId: "R", journal: folder });
  expect(dump.run.artifacts).toEqual([]);
  expect(dump.run.complete).toBe(false);
  expect(dump.run.gaps.map((gap) => [gap.code, gap.detail])).toEqual([
    [
      "journal-failed",
      "journal.close: 1 artifact ingest(s) still in flight; the session is not whole",
    ],
    [
      "journal-interrupted",
      "capture sessions opened at line 1 ended without a clean close (a crash, a failed capture, or a capture taken while one was open), so events may be missing",
    ],
  ]);
});

test("a line cut short by a crash is moved aside on reopen and disclosed as torn", async () => {
  const folder = join(directory, "torn");
  const journal = openCaptureJournal(folder, "R");
  journal.capture(START);
  const tail = '{"v":1,"seq":3,"at":1,"event":{"type":"' + "￥".repeat(30_000);
  appendFileSync(join(folder, JOURNAL_FILE), tail);
  const reopened = openCaptureJournal(folder, "R");
  reopened.capture(END);
  reopened.close();
  const torn = readdirSync(folder).filter((name) => name.startsWith("torn-"));
  expect(torn).toHaveLength(1);
  const [partial] = torn;
  if (!partial) throw new Error("Expected a torn journal frame");
  expect(readFileSync(join(folder, partial), "utf8")).toBe(tail);
  expect((await gapsOf(folder)).map(([code, count]) => [code, count])).toEqual([
    ["journal-torn", 1],
    ["journal-interrupted", 1],
  ]);
});

test("events of another run, calls never requested and artifacts their media type cannot read are refused at capture", () => {
  const capture = (event: CaptureEvent) => {
    const journal = openCaptureJournal(
      join(directory, `refuse-${Math.random()}`),
      "R",
    );
    return thrown(() => journal.capture(event));
  };
  expect(capture({ ...START, scope: { runId: "OTHER" } })).toMatchObject({
    kind: "invalid",
    detail: "belongs to run OTHER, not R",
  });
  expect(
    capture({
      ...START,
      sourceRevision: { status: "not-applicable", reason: "no repository" },
    }),
  ).toMatchObject({
    kind: "invalid",
    detail: "sourceRevision a review run names its source revision",
  });
  expect(
    capture({
      type: "model.request",
      scope: { runId: "R" },
      callId: "c1",
      route: "chatgpt",
      provider: "openai",
      model: "gpt-5.5",
      credentialCoverage: "none",
      headerNames: [],
      body: { status: "sent", json: { stream: Number.NaN } },
    }),
  ).toMatchObject({ kind: "invalid", event: "model.request" });
  expect(
    capture({
      type: "model.end",
      scope: { runId: "R" },
      callId: "c9",
      outcome: "completed",
    }),
  ).toMatchObject({ kind: "invalid", detail: "call c9 was never requested" });
  expect(
    capture({
      type: "artifact",
      scope: { runId: "R" },
      name: "review.json",
      mediaType: "application/json",
      bytes: new TextEncoder().encode('{"cut": "sho'),
    }),
  ).toMatchObject({ kind: "invalid", event: "artifact" });
  expect(
    capture({
      type: "artifact",
      scope: { runId: "R" },
      name: "notes.txt",
      mediaType: "text/plain",
      bytes: new Uint8Array([0xff, 0xfe, 0x00]),
    }),
  ).toMatchObject({
    kind: "invalid",
    detail:
      "notes.txt (text/plain): invalid or unsupported artifact text representation",
  });
});

test("a request body the provider could not read is kept as missing and the dump names the gap", async () => {
  const folder = join(directory, "bodiless");
  const journal = openCaptureJournal(folder, "R");
  journal.capture(START);
  journal.capture({
    type: "model.request",
    scope: { runId: "R", agent: "dispose.u1" },
    callId: "c1",
    route: "chatgpt",
    provider: "openai",
    model: "gpt-5.5",
    credentialCoverage: "none",
    headerNames: ["content-type"],
    body: { status: "missing", reason: "body was a stream" },
  });
  journal.capture({
    type: "model.end",
    scope: { runId: "R" },
    callId: "c1",
    outcome: "failed",
    error: { message: "x" },
  });
  journal.capture(END);
  journal.close();
  expect(
    (await gapsOf(folder)).filter(([code]) => code === "request-missing"),
  ).toEqual([["request-missing", 1, "c1: body was a stream"]]);
});

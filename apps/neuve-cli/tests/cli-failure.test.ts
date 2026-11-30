// Exercise the exit codes and single stderr document through both real entry points.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scripts } from "../../../package.json";
import { localStorageProfile } from "../../../scripts/pi-storage.ts";
import { markSetUp } from "./fixtures/set-up.ts";

type Cli = "neuve" | "ace";

const run = (directory: string, cli: Cli, args: string[]) => {
  const entry = cli === "neuve" ? "cli.ts" : "ace-cli.ts";
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dirname, "../src", entry),
      ...args,
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: dirname(directory),
        HOME: directory,
        ACE_HOME: directory,
        ACE_CONFIG_HOME: join(directory, "settings"),
        ACE_KEYCHAIN_SERVICE: `neuve-cli-fixture-${process.pid}`,
        ACE_USER: "fixture",
        ANTHROPIC_API_KEY: "",
        NEUVE_WORKSPACE_PROJECT: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  return {
    code: child.exitCode,
    stderr: child.stderr.toString(),
    stdout: child.stdout.toString(),
  };
};

const document = (stderr: string) => {
  expect(stderr.split("\n")).toHaveLength(2);
  return JSON.parse(stderr);
};

test("neuve distinguishes invalid syntax from unavailable repositories and revisions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neuve-failure-"));
  try {
    const typo = run(directory, "neuve", ["reivew", "--json"]);
    expect(typo.code).toBe(2);
    expect(typo.stdout).toBe("");
    expect(document(typo.stderr)).toEqual({
      status: "error",
      class: "usage",
      reason: "unknown_command",
      message: "Unknown command. Did you mean 'review'?",
      next: [
        {
          command: "neuve --help",
          argv: ["neuve", "--help"],
          when: "For usage",
        },
      ],
    });
    const subcommandTypo = run(directory, "neuve", [
      "review",
      "shwo",
      "--json",
    ]);
    expect({
      code: subcommandTypo.code,
      ...document(subcommandTypo.stderr),
    }).toMatchObject({
      code: 2,
      status: "error",
      class: "usage",
      reason: "unknown_command",
      message: "Unknown command. Did you mean 'show'?",
    });
    const malformed = run(directory, "neuve", [
      "review",
      "notarange",
      "--json",
    ]);
    expect(malformed.code).toBe(2);
    expect(document(malformed.stderr)).toEqual({
      status: "error",
      class: "usage",
      reason: "invalid_arguments",
      message: "neuve review needs a range: <base>..<head>",
    });
    const job = run(directory, "neuve", ["jobs", "inspect", "abc", "--json"]);
    expect(job.code).toBe(2);
    expect(document(job.stderr)).toEqual({
      status: "error",
      class: "usage",
      reason: "invalid_arguments",
      message: "Job ID takes a positive integer.",
    });

    const query = [
      "query",
      "--revision",
      "abcdef0",
      "--question",
      "Read the revision",
      "--json",
    ];
    const notGit = run(directory, "neuve", [...query, "--repo", directory]);
    expect(notGit.code).toBe(1);
    expect(document(notGit.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "not_a_repository",
      message: "--repo must name a folder inside a Git repository.",
    });
    const noDefaultRepository = run(directory, "neuve", query);
    expect(noDefaultRepository.code).toBe(1);
    expect(document(noDefaultRepository.stderr)).toMatchObject({
      class: "refused",
      reason: "not_a_repository",
    });

    expect(Bun.spawnSync(["git", "init", "-q", directory]).exitCode).toBe(0);
    const missing = run(directory, "neuve", [...query, "--repo", directory]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(document(missing.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "revision_not_found",
      message: "The revision names no commit in this repository.",
    });

    await markSetUp(directory);
    const review = run(directory, "neuve", [
      "review",
      "nosuch..HEAD",
      "--repo",
      directory,
      "--json",
    ]);
    expect(review.code).toBe(1);
    expect(review.stdout).toBe("");
    expect(document(review.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "revision_not_found",
      message:
        "The range's base names no commit in this repository.\nThe range's head names no commit in this repository.",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("review refuses without setup and admits the same range after setup", async () => {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "review setup-")),
  );
  try {
    const git = (args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd: directory,
        env: {
          ...process.env,
          GIT_CEILING_DIRECTORIES: dirname(directory),
          HOME: directory,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      });
    expect(git(["rev-parse", "--git-dir"]).exitCode).not.toBe(0);
    const args = [
      "review",
      "HEAD~1..HEAD",
      "--detach",
      "--json",
      "--route",
      "anthropic",
    ];
    const outside = run(directory, "neuve", args);
    expect(outside.code).toBe(1);
    expect(document(outside.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "not_a_repository",
      message: "--repo must name a folder inside a Git repository.",
    });
    expect(git(["init", "-q"]).exitCode).toBe(0);
    for (const message of ["base", "head"])
      expect(
        git([
          "-c",
          "user.name=Review Test",
          "-c",
          "user.email=review@example.test",
          "commit",
          "--allow-empty",
          "--no-gpg-sign",
          "-qm",
          message,
        ]).exitCode,
      ).toBe(0);
    const unconfigured = run(directory, "neuve", args);
    expect(unconfigured.code).toBe(1);
    expect(unconfigured.stdout).toBe("");
    expect(document(unconfigured.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "setup_required",
      message: `Neuve isn't set up in ${directory}.`,
      next: [
        {
          command: `neuve setup --repo '${directory}'`,
          argv: ["neuve", "setup", "--repo", directory],
          when: "To set up the repository",
        },
      ],
    });
    await markSetUp(directory);
    const review = run(directory, "neuve", args);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout).toMatch(
      /job \d+ review\.run \(waiting\), run [A-Z0-9]{26}/,
    );
    const history = run(directory, "neuve", [
      "records",
      "history",
      "--kind",
      "review.requested@1",
      "--json",
    ]);
    expect(history.code, history.stderr).toBe(0);
    expect(JSON.parse(history.stdout)).toMatchObject([
      { event: { kind: "review.requested@1" } },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ace diagnoses invalid options before loading a receipt from another checkout", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ace-failure-"));
  try {
    const source = join(await realpath(directory), "another checkout");
    await mkdir(source);
    expect(Bun.spawnSync(["git", "init", "-q", source]).exitCode).toBe(0);
    const entry = join(source, "apps/neuve-cli/src");
    await mkdir(entry, { recursive: true });
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({ scripts: { ace: scripts.ace } }),
    );
    await writeFile(
      join(entry, "ace-cli.ts"),
      "console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));",
    );
    await writeFile(
      join(directory, "workspace-runtime.json"),
      JSON.stringify({
        version: 1,
        source,
        profile: await localStorageProfile(source, directory),
        settings: join(directory, "settings"),
        keychain: "fixture",
        configuration: {},
      }),
    );
    const typo = run(directory, "ace", ["ls", "--porrt", "--json"]);
    expect(typo.code).toBe(2);
    expect(typo.stdout).toBe("");
    expect(document(typo.stderr)).toEqual({
      status: "error",
      class: "usage",
      reason: "unknown_option",
      message: "Unknown option '--porrt'. Did you mean '--port'?",
      next: [
        { command: "ace --help", argv: ["ace", "--help"], when: "For usage" },
      ],
    });
    const port = run(directory, "ace", ["ls", "--port", "abc", "--json"]);
    expect(port.code).toBe(2);
    expect(document(port.stderr)).toEqual({
      status: "error",
      class: "usage",
      reason: "invalid_arguments",
      message: "Invalid host port",
    });
    const args = ["ls", "--all", "--json"];
    const mismatch = run(directory, "ace", args);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toBe("");
    const failure = document(mismatch.stderr);
    expect(failure).toEqual({
      status: "error",
      class: "refused",
      reason: "workspace_checkout_mismatch",
      message: `The workspace runs from ${JSON.stringify(source)}.`,
      next: [
        {
          command: `bun --cwd '${source}' ace ls --all --json`,
          argv: ["bun", "--cwd", source, "ace", ...args],
          when: "To run the same Ace command from the active checkout",
        },
      ],
    });
    const replay = Bun.spawnSync(failure.next[0].argv, {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(replay.exitCode, replay.stderr.toString()).toBe(0);
    expect(JSON.parse(replay.stdout.toString())).toEqual({ cwd: source, args });

    const serve = run(directory, "ace", [
      "--port",
      "0",
      "serve",
      "--loopback",
      "--json",
    ]);
    expect(serve.code).toBe(1);
    expect(document(serve.stderr)).toEqual({
      status: "error",
      class: "refused",
      reason: "workspace_checkout_mismatch",
      message: `The workspace runs from ${JSON.stringify(source)}.`,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

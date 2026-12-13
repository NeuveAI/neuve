// Argument handling is portable even where the full installer suite needs macOS tools.
// Tiny releases exercise real scratch installs without touching an installed copy.
import { afterEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ACE_ASSET,
  ASSET,
  installer,
  removeAllScratch,
  run,
  scratch,
  snapshot,
  tinyRelease,
} from "./release-fixture.ts";

afterEach(removeAllScratch, 60_000);

const options = [
  "--version",
  "--prefix",
  "--archive",
  "--checksums",
  "--with",
  "--ace-archive",
];
const shells = ["sh", ...(Bun.which("dash") ? ["dash"] : [])];

describe.each(shells)("installer arguments under %s", (shell) => {
  test("both spellings install all six values, preserving spaces and later equals signs", async () => {
    const release = await tinyRelease("0.1.0", { ace: true });
    const assets = join(release.directory, "release files=one=two");
    await mkdir(assets);
    for (const name of [ASSET, ACE_ASSET, "SHA256SUMS"])
      await copyFile(join(dirname(release.archive), name), join(assets, name));

    for (const equals of [false, true]) {
      const context = await scratch();
      const prefix = join(context.home, "install folder=one=two");
      const values = [
        release.version,
        prefix,
        join(assets, ASSET),
        join(assets, "SHA256SUMS"),
        "ace",
        join(assets, ACE_ASSET),
      ];
      const args = options.flatMap((option, i) =>
        equals ? [`${option}=${values[i]}`] : [option, values[i]!],
      );
      const result = await run(
        [shell, installer, ...args, "--no-modify-path", "--no-skills"],
        context.env,
      );
      expect(result.code, result.output).toBe(0);
      expect(
        await readFile(join(prefix, "lib/neuve/ace/app/index.html"), "utf8"),
      ).toBe("<title>Ace 0.1.0</title>");
      expect(
        (await run([join(prefix, "bin/neuve"), "--version"], context.env))
          .stdout,
      ).toBe("neuve 0.1.0\n");
      expect(await Bun.file(context.cli).exists()).toBe(false);
    }
  });

  test("mixed repeats keep the last assignment and never swallow the next flag", async () => {
    const context = await scratch();
    const release = await tinyRelease("0.1.0", { ace: true });
    const missing = join(context.directory, "missing");
    const args = [
      "--version=0.0.1",
      "--version",
      release.version,
      "--prefix",
      missing,
      `--prefix=${context.prefix}`,
      `--archive=${missing}`,
      "--archive",
      release.archive,
      "--checksums",
      missing,
      `--checksums=${release.sums}`,
      "--with=ace",
      "--with",
      "ace",
      "--ace-archive",
      missing,
      `--ace-archive=${join(dirname(release.archive), ACE_ASSET)}`,
      "--dry-run",
      "--no-modify-path",
      "--no-skills",
    ];
    const before = await snapshot(context.directory);
    const result = await run([shell, installer, ...args], context.env);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("Would install Ace from ");
    expect(result.output).toContain(context.prefix);
    expect(result.output).toContain("0.1.0");
    expect(await snapshot(context.directory)).toEqual(before);
  });

  test("empty equals values match explicit empty two-word values", async () => {
    const context = await scratch();
    const release = await tinyRelease("0.1.0");
    const before = await snapshot(context.directory);
    for (const option of options) {
      const invoke = (value: string[]) =>
        run(
          [
            shell,
            installer,
            "--archive",
            release.archive,
            "--checksums",
            release.sums,
            ...value,
            "--dry-run",
            "--no-modify-path",
            "--no-skills",
          ],
          context.env,
        );
      const words = await invoke([option, ""]);
      const equals = await invoke([`${option}=`]);
      expect(equals.code, equals.output).toBe(words.code);
      expect(equals.output).toBe(words.output);
    }
    expect(await snapshot(context.directory)).toEqual(before);
  });

  test("missing values, invalid values, unknown names and boolean equals remain errors", async () => {
    const context = await scratch();
    for (const option of options) {
      const result = await run([shell, installer, option], context.env);
      expect(result.code).toBe(1);
      expect(result.output).toContain(`${option} needs a value.`);
    }
    for (const [args, message] of [
      [["--with=other"], "--with accepts ace."],
      [
        ["--version=not=a=version", "--dry-run"],
        "The version must be latest or a release version",
      ],
      ...[
        "--force",
        "--dry-run",
        "--uninstall",
        "--no-modify-path",
        "--no-skills",
        "--no-agent",
        "--help",
        "--unknown",
      ].map((option) => [
        [`${option}=true`],
        `Unknown option: ${option}=true.`,
      ]),
    ] as Array<[string[], string]>) {
      const result = await run([shell, installer, ...args], context.env);
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain(message);
    }
  });

  test("help explains both spellings and equals values leave the following flag intact", async () => {
    const context = await scratch();
    for (const option of options) {
      const value = option === "--with" ? "ace" : "";
      const result = await run(
        [shell, installer, `${option}=${value}`, "--help"],
        context.env,
      );
      expect(result.code, result.output).toBe(0);
      expect(result.stdout).toContain("--option value and --option=value");
      expect(result.stdout).toContain("--prefix=/some/folder");
    }
  });
});

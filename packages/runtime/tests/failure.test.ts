// Pin the exit codes and stderr document that both CLIs expose to callers.
import { expect, test } from "bun:test";
import {
  CliFailure,
  closest,
  failureExitCode,
  formatFailure,
  wantsJson,
} from "../src/failure.ts";

test("each failure class maps to its process exit code", () => {
  expect(
    failureExitCode(
      new CliFailure("usage", "unknown_option", "Unknown option."),
    ),
  ).toBe(2);
  expect(
    failureExitCode(
      new CliFailure("refused", "setup_required", "Neuve needs setup."),
    ),
  ).toBe(1);
  expect(
    failureExitCode(
      new CliFailure("failed", "command_failed", "Git did not answer."),
    ),
  ).toBe(1);
  expect(
    failureExitCode(new CliFailure("interrupted", "interrupted", "Stopped.")),
  ).toBe(130);
});

test("JSON carries the class, stable reason and full recovery command", () => {
  const failure = new CliFailure(
    "refused",
    "setup_required",
    "Neuve needs setup.",
    [
      {
        argv: ["neuve", "setup", "--repo", "/a b/o'neil"],
        when: "To set up the repository",
      },
    ],
  );
  expect(JSON.parse(formatFailure(failure, ["--json"]))).toEqual({
    status: "error",
    class: "refused",
    reason: "setup_required",
    message: "Neuve needs setup.",
    next: [
      {
        command: "neuve setup --repo '/a b/o'\\''neil'",
        argv: ["neuve", "setup", "--repo", "/a b/o'neil"],
        when: "To set up the repository",
      },
    ],
  });
  expect(formatFailure(failure, [])).toBe(
    "Neuve needs setup.\n\nTo set up the repository:\n  neuve setup --repo '/a b/o'\\''neil'",
  );
});

test("failure text strips terminal controls in human and JSON output", () => {
  const clipboard = "\x1b]52;c;ZXZpbA==\x07";
  const clear = "\x1b[2J";
  const c1 = "\u009b2J";
  const failure = new CliFailure(
    "refused",
    `setup_${clear}required`,
    `Set up this repository.${clipboard}${clear}${c1}\u202e`,
    [
      {
        argv: ["neuve", "setup", "--repo", "/repo"],
        when: `To ${clear}set it up`,
      },
    ],
  );
  expect(formatFailure(failure, [], `neuve: ${clear}`)).toBe(
    "neuve: Set up this repository.2J\n\nTo set it up:\n  neuve setup --repo /repo",
  );
  const json = formatFailure(failure, ["--json"]);
  expect(json).not.toMatch(/[\x1b\x07\u009b\u202e]/);
  expect(JSON.parse(json)).toEqual({
    status: "error",
    class: "refused",
    reason: "setup_required",
    message: "Set up this repository.2J",
    next: [
      {
        command: "neuve setup --repo /repo",
        argv: ["neuve", "setup", "--repo", "/repo"],
        when: "To set it up",
      },
    ],
  });
});

test("failure output omits unsafe recovery commands and keeps clean ones", () => {
  const failure = new CliFailure(
    "refused",
    "setup_required",
    "Neuve needs setup.",
    [
      {
        argv: ["neuve", "setup", "--repo", "/work/repo\x1b[2J"],
        when: "To set up the repository",
      },
      { argv: ["neuve", "setup", "--help"], when: "For setup options" },
    ],
  );
  expect(formatFailure(failure, [])).toBe(
    "Neuve needs setup.\n\nFor setup options:\n  neuve setup --help",
  );
  expect(JSON.parse(formatFailure(failure, ["--json"]))).toEqual({
    status: "error",
    class: "refused",
    reason: "setup_required",
    message: "Neuve needs setup.",
    next: [
      {
        command: "neuve setup --help",
        argv: ["neuve", "setup", "--help"],
        when: "For setup options",
      },
    ],
  });
});

test("suggests only a known word within the edit threshold", () => {
  expect(closest("tbas", ["tabs", "tab", "talk"])).toBe("tabs");
  expect(closest("reivwx", ["review", "restore"])).toBeUndefined();
  expect(closest("reivwe", ["record", "review"])).toBe("review");
  expect(closest("tbsa", ["tabs"])).toBeUndefined();
  expect(closest("tabs", ["tabs", "tab"])).toBeUndefined();
});

test("only the command's own --json selects JSON stderr", () => {
  expect(wantsJson(["run", "--", "child", "--json"])).toBe(false);
  expect(wantsJson(["run", "--json", "--", "child"])).toBe(true);
  expect(wantsJson(["run", "--json=false"])).toBe(false);
});

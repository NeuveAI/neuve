/** CLI failure shape from Vercel's Board, packages/board/src/cli/failure.ts, Apache-2.0. */
import { writeSync } from "node:fs";
import {
  parseArgs,
  type ParseArgsConfig,
  type ParseArgsOptionsConfig,
} from "node:util";

/**
 * Terminal escape sequences, control characters and bidirectional overrides. Every string a
 * packet stores, of either shape, was written by a model or read from a repository, so none may drive the
 * terminal or reorder what a person sees. It keeps tabs and line breaks, which each printer's
 * helpers handle: `one` and `clean` for the old shape, `line` and `block` for the new.
 *
 * An OSC's body (`ESC ]` to its BEL or `ESC \`) never runs past a line feed, so a sequence left
 * unterminated removes at most the rest of its own line, never the text after it. A CSI cannot
 * cross a line either. The other string-type openers (DCS `ESC P`, SOS `ESC X`, PM `ESC ^`, APC
 * `ESC _`) are removed as two-character escapes, their bodies kept as text; the C1 forms of every
 * opener are removed as single controls. Derived from `UNSAFE` in the CLI's `proof-cli.ts`, which
 * stops an OSC only at BEL or ESC.
 */
const UNSAFE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]?|\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|[@-Z\\-_])?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/**
 * Text with terminal escape sequences, control characters other than tab and line feed, and
 * bidirectional overrides removed, and every other character kept: the one definition of what may
 * reach a terminal, used by both printers here and by the CLI's guard on `review show`'s output.
 * Text without them is returned unchanged.
 */
export const terminalSafe = (text: string) => text.replace(UNSAFE, "");

type FailureClass = "usage" | "refused" | "failed" | "interrupted";
type Recovery = {
  argv: readonly [string, ...string[]];
  when: string;
};
type Recoveries = readonly [Recovery] | readonly [Recovery, Recovery];

export class CliFailure extends Error {
  constructor(
    readonly kind: FailureClass,
    readonly reason: string,
    message: string,
    readonly next?: Recoveries,
  ) {
    super(message);
  }
}

export const usageFailure = (message: string, next?: Recoveries) =>
  new CliFailure("usage", "invalid_arguments", message, next);

export const asCliFailure = (error: unknown) =>
  error instanceof CliFailure
    ? error
    : new CliFailure(
        "failed",
        "command_failed",
        error instanceof Error ? error.message : String(error),
      );

export function failureExitCode(failure: CliFailure): 1 | 2 | 130 {
  if (failure.kind === "usage") return 2;
  if (failure.kind === "interrupted") return 130;
  return 1;
}

export function wantsJson(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--json") return true;
  }
  return false;
}

const shellWord = (arg: string): string =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

const helpRecovery = (command: string): Recovery => {
  const [binary, ...subcommands] = command.split(" ");
  return { argv: [binary!, ...subcommands, "--help"], when: "For usage" };
};

export function formatFailure(
  { kind, reason, message, next }: CliFailure,
  args: readonly string[],
  prefix = "",
): string {
  const safeMessage = terminalSafe(message);
  const waysOut = next?.map(({ argv, when }) => {
    const safeArgv = argv.map(terminalSafe);
    return {
      command: safeArgv.map(shellWord).join(" "),
      argv: safeArgv,
      when: terminalSafe(when),
    };
  });
  if (wantsJson(args))
    return JSON.stringify({
      status: "error",
      class: kind,
      reason: terminalSafe(reason),
      message: safeMessage,
      ...(waysOut === undefined ? {} : { next: waysOut }),
    });
  const headline = `${terminalSafe(prefix)}${safeMessage}`;
  if (!waysOut?.length) return headline;
  return [
    headline,
    "",
    ...waysOut.flatMap(({ command, when }) => [`${when}:`, `  ${command}`]),
  ].join("\n");
}

export function reportFailure(
  failure: CliFailure,
  args: readonly string[],
  prefix?: string,
): 1 | 2 | 130 {
  writeSync(2, `${formatFailure(failure, args, prefix)}\n`);
  return failureExitCode(failure);
}

/** Suggest a known word within one edit, or two for words of six letters or more. */
export function closest(
  word: string,
  known: Iterable<string>,
): string | undefined {
  let best: string | undefined;
  let distance = word.length >= 6 ? 3 : 2;
  for (const candidate of known) {
    if (Math.abs(word.length - candidate.length) >= distance) continue;
    const count = edits(word.toLowerCase(), candidate.toLowerCase());
    if (count < distance) [best, distance] = [candidate, count];
  }
  return distance === 0 ? undefined : best;
}

function edits(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const row = d[i]!;
      const previous = d[i - 1]!;
      row[j] = Math.min(
        row[j - 1]! + 1,
        previous[j]! + 1,
        previous[j - 1]! + Number(a[i - 1] !== b[j - 1]),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

export const unknownOptionRefusal = (
  token: string | undefined,
  command: string,
  known: readonly string[] = [],
) => {
  const name = token?.split("=", 1)[0];
  const checked =
    name !== undefined && /^-{1,2}[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(name);
  const option = checked ? ` '${name}'` : "";
  const bare = (flag: string) => flag.replace(/^-{1,2}/, "");
  const suggestion = checked ? closest(bare(name), known.map(bare)) : undefined;
  const match = checked
    ? known.find(
        (flag) =>
          (flag !== name && bare(flag) === bare(name)) ||
          bare(flag) === suggestion,
      )
    : undefined;
  return new CliFailure(
    "usage",
    "unknown_option",
    `Unknown option${option}.${match === undefined ? "" : ` Did you mean '${match}'?`}`,
    [helpRecovery(command)],
  );
};

export const unknownCommandRefusal = (
  token: string,
  command: string,
  known: readonly string[],
  options: readonly string[] = ["--help"],
) => {
  if (token.startsWith("-"))
    return unknownOptionRefusal(token, command, options);
  const match = closest(token, known);
  return new CliFailure(
    "usage",
    "unknown_command",
    `Unknown command.${match === undefined ? "" : ` Did you mean '${match}'?`}`,
    [helpRecovery(command)],
  );
};

export function parserFailure(
  error: unknown,
  command: string,
  options: ParseArgsOptionsConfig = {},
): CliFailure | undefined {
  if (!(error instanceof TypeError) || !("code" in error)) return;
  switch (error.code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
      return unknownOptionRefusal(
        /^Unknown option '([^']*)'/.exec(error.message)?.[1],
        command,
        Object.entries(options).flatMap(([name, { short }]) =>
          short === undefined ? [`--${name}`] : [`--${name}`, `-${short}`],
        ),
      );
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
      return new CliFailure(
        "usage",
        "unexpected_positional",
        "Unexpected positional argument.",
        [helpRecovery(command)],
      );
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      return usageFailure(
        error.message.split(". ")[0] ?? "Invalid option value.",
        [helpRecovery(command)],
      );
  }
}

export function parseCliArgs<T extends ParseArgsConfig>(
  command: string,
  config: T,
): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (error) {
    throw parserFailure(error, command, config.options) ?? error;
  }
}

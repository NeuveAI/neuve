import { posix } from "node:path";

/** One check CI runs: a command started in `cwd`, relative to the repository root. */
export type Part = {
  id: string;
  cwd: string;
  command: string[];
  /** For a package's tests: the arguments CI also passes when it shards the suite by file. */
  testArguments?: string[];
};

const ROOT_HELD_OFF_LINUX =
  "the generated protocol preserves SDK and native types";

/** Test names, by their first words, that need macOS; CI's Linux runners hold them off. */
const HELD_OFF_LINUX: Record<string, string> = {
  "@neuve/records-core": "a process that can only read an older store",
  web: "the web app and the CLI freeze the same run key",
  "@neuve/cli": "the worker this build starts loads neither the project's",
  "@ace/host": "a closed channel backs up and restores with its WAL gone",
};

/** Suites whose tests get a 15-second default window on CI's runners. */
const LONG_TIMEOUT = new Set([
  "@neuve/cli",
  "@neuve/harness",
  "@neuve/records-core",
]);

const checked = (name: string) =>
  (name.startsWith("@neuve/") ||
    name.startsWith("@ace/") ||
    name.startsWith("@workspace/") ||
    name === "web") &&
  name !== "@neuve/graph";

/**
 * The plan CI runs on Linux for the checkout at `root`: root tests, typecheck and lint, each workspace
 * package's `test`, `typecheck` and `lint` scripts in path order, and the Ace and source lookup checks.
 */
export const ciPlan = async (root: string): Promise<Part[]> => {
  const { workspaces } = (await Bun.file(`${root}/package.json`).json()) as {
    workspaces: string[];
  };
  const manifests: string[] = [];
  for (const pattern of workspaces)
    for await (const path of new Bun.Glob(`${pattern}/package.json`).scan(root))
      manifests.push(path);
  const plan: Part[] = [
    {
      id: "test-root",
      cwd: ".",
      command: [
        "bun",
        "--no-env-file",
        "run",
        "test:root",
        "--test-name-pattern",
        `^(?!${ROOT_HELD_OFF_LINUX}).*$`,
      ],
    },
    {
      id: "typecheck-root",
      cwd: ".",
      command: ["bun", "--no-env-file", "run", "typecheck:root"],
    },
    {
      id: "lint-root",
      cwd: ".",
      command: ["bun", "--no-env-file", "run", "lint:root"],
    },
  ];
  for (const path of manifests.sort()) {
    const pkg = (await Bun.file(`${root}/${path}`).json()) as {
      name: string;
      scripts?: Record<string, string>;
    };
    if (!checked(pkg.name)) continue;
    const id = (kind: string) =>
      `${kind}-${pkg.name.replace("@", "").replace("/", "-")}`;
    const cwd = posix.dirname(path);
    if (pkg.scripts?.test) {
      const heldOff = HELD_OFF_LINUX[pkg.name];
      const testArguments = [
        ...(LONG_TIMEOUT.has(pkg.name) ? ["--timeout", "15000"] : []),
        ...(heldOff === undefined
          ? []
          : ["--test-name-pattern", `^(?!(?:${heldOff}.*)$).*$`]),
      ];
      plan.push({
        id: id("test"),
        cwd,
        command: ["bun", "--no-env-file", "run", "test", ...testArguments],
        testArguments,
      });
    }
    if (pkg.scripts?.["test:browser"])
      plan.push({
        id: id("test-browser"),
        cwd,
        command: ["bun", "--no-env-file", "run", "test:browser"],
      });
    if (pkg.scripts?.typecheck)
      plan.push({
        id: id("typecheck"),
        cwd,
        command: ["bun", "--no-env-file", "run", "typecheck"],
      });
    if (pkg.scripts?.lint)
      plan.push({
        id: id("lint"),
        cwd,
        command: ["bun", "--no-env-file", "run", "lint"],
      });
  }
  plan.push({
    id: "check-ace",
    cwd: ".",
    command: ["bun", "--no-env-file", "./scripts/check-ace.ts"],
  });
  plan.push({
    id: "check-lookups",
    cwd: ".",
    command: ["bun", "--no-env-file", "./scripts/check-source-lookups.ts"],
  });
  return plan;
};

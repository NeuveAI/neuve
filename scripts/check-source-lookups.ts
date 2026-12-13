import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/**
 * Fails when first-party code compiled into the `neuve` binary finds a file beside its source.
 * Shipped code is read from the release build's own module graph (`build.ts --metafile`). Inside
 * the binary such a path can point into Bun's embedded filesystem (`/$bunfs/...`) or back to the
 * build machine. List each occurrence in `LISTED` with how it behaves in the compiled build.
 * The line pattern can miss `import.meta` held in a variable, a lookup split across lines,
 * `process.argv[1]` or `Bun.main`, and reads relative to the working folder.
 * Usage: `bun scripts/check-source-lookups.ts [checkout]`, defaulting to this checkout.
 */
const LOOKUP =
  /\bimport\.meta\.(url|dir|dirname|path|filename|resolve|require)\b|\brequire\.resolve\s*\(|\bcreateRequire\s*\(|\b__dirname\b|\b__filename\b/;

const LISTED: { file: string; code: string; compiled: string }[] = [
  {
    file: "apps/neuve-cli/src/capture/setup-hooks.ts",
    code: 'entrypoints: [join(import.meta.dir, "..", "hook-main.ts")],',
    compiled: "Only source runs call buildHookBundle.",
  },
  {
    file: "apps/neuve-cli/src/cli-command.ts",
    code: 'Starter.currentCliCommand(resolve(import.meta.dir, "cli.ts"));',
    compiled:
      "currentCliCommand ignores the source entry and runs process.execPath.",
  },
  {
    file: "apps/neuve-cli/src/installed-copy.ts",
    code: 'const WORKSPACE_ROOT = resolve(import.meta.dir, "../../..");',
    compiled:
      "Only check:installed calls describeInstalledCopy, which uses this root when run from source.",
  },
  {
    file: "apps/neuve-cli/src/skills-cli.ts",
    code: 'const template = resolve(import.meta.dir, "../skills/neuve");',
    compiled:
      "The binary looks for the skill under ../share/neuve/skills relative to the executable.",
  },
  {
    file: "apps/neuve-cli/src/workspace-cli.ts",
    code: 'resolve(import.meta.dir, "../../..");',
    compiled:
      "The binary uses --source or the profile's required canonicalClone before this fallback.",
  },
  {
    file: "apps/neuve-cli/src/workspace-runtime.ts",
    code: ': await realpath(resolve(import.meta.dirname, "../../.."));',
    compiled:
      "Only release builds route ace to this code, and RELEASE_BUILD skips the checkout lookup.",
  },
  {
    file: "apps/neuve-host/src/app-gateway.ts",
    code: ': createRequire(import.meta.url)("../node_modules/ws/index.js");',
    compiled:
      "The binary has require, so the static call loads the bundled ws and skips this fallback.",
  },
  {
    file: "apps/neuve-host/src/config.ts",
    code: 'app: fileURLToPath(new URL("../../app/dist", import.meta.url)),',
    compiled:
      "In the binary this resolves to /app/dist at the disk root; the host config replaces it with the installed app, and without one the gateway returns 404 for the missing folder.",
  },
  {
    file: "apps/neuve-host/src/config.ts",
    code: 'services: fileURLToPath(new URL("../../../services", import.meta.url)),',
    compiled:
      "Broken: in the binary this resolves to /services at the disk root, and nothing but the desktop helper replaces it, so a team deploy from the compiled host looks for the services there.",
  },
  {
    file: "apps/neuve-host/src/config.ts",
    code: 'fileURLToPath(new URL("./worker.ts", import.meta.url)),',
    compiled:
      "The host config replaces this default with its required worker command.",
  },
  {
    file: "apps/neuve-host/src/private-gateway-client.ts",
    code: ': createRequire(import.meta.url)("../node_modules/ws/index.js");',
    compiled:
      "The binary has require, so the static call loads the bundled ws and skips this fallback.",
  },
  {
    file: "packages/harness/src/budget/local.ts",
    code: "import.meta.dir,",
    compiled:
      "currentCliCommand ignores the source entry and runs process.execPath.",
  },
  {
    file: "packages/harness/src/commit-prepare.ts",
    code: 'join(import.meta.dir, "../../../apps/neuve-cli/src/cli.ts"),',
    compiled:
      "Bun.main starts with /$bunfs/, so the worker command uses process.execPath alone.",
  },
  {
    file: "packages/harness/src/graph-outline.ts",
    code: ': resolve(import.meta.dir, "../../../apps/neuve-graph/entire-graph"));',
    compiled: "isCompiled() selects the installed lib/neuve/entire-graph path.",
  },
  {
    file: "packages/harness/src/parent-guard.ts",
    code: 'import.meta.url.endsWith(".ts")',
    compiled:
      "The URL does not end in .ts, so the guard selects parent-guard-worker.js, which the build embeds as its own entrypoint.",
  },
  {
    file: "packages/harness/src/parent-guard.ts",
    code: "import.meta.url,",
    compiled:
      "The URL resolves to parent-guard-worker.js, which the build embeds as a separate entrypoint.",
  },
  {
    file: "packages/harness/src/pi/capture/inspection-pool.ts",
    code: 'import.meta.url.endsWith(".ts")',
    compiled:
      "The URL does not end in .ts, so the pool selects retained-sdk-worker.js, which the build embeds as its own entrypoint.",
  },
  {
    file: "packages/harness/src/pi/capture/inspection-pool.ts",
    code: "import.meta.url,",
    compiled:
      "The URL resolves to retained-sdk-worker.js, which the build embeds as a separate entrypoint.",
  },
  {
    file: "packages/harness/src/pi/capture/retained-sdk.ts",
    code: 'import.meta.url.endsWith(".ts")',
    compiled:
      "The URL does not end in .ts, so the SDK selects retained-sdk-worker.js, which the build embeds as its own entrypoint.",
  },
  {
    file: "packages/harness/src/pi/capture/retained-sdk.ts",
    code: "import.meta.url,",
    compiled:
      "The URL resolves to retained-sdk-worker.js, which the build embeds as a separate entrypoint.",
  },
  {
    file: "packages/harness/src/search-config.ts",
    code: "import.meta.dir,",
    compiled: "Only source runs check this Graph executable path.",
  },
  {
    file: "packages/harness/src/search-config.ts",
    code: "const require = createRequire(import.meta.url);",
    compiled:
      "The binary finds no worker beside the module and falls back to the installed copy.",
  },
  {
    file: "packages/harness/src/search-config.ts",
    code: 'dirname(require.resolve("@neuve/semantic-client")),',
    compiled:
      "In the binary this require, made by createRequire from a /$bunfs URL, throws Cannot find module; the catch falls back to the installed copy beside the executable.",
  },
  {
    file: "packages/records-core/src/compatibility-capture.ts",
    code: 'const root = resolve(import.meta.dir, "../../..");',
    compiled:
      "readingBuild returns the executable's hash before reaching this lookup.",
  },
  {
    file: "packages/records-core/src/starter.ts",
    code: 'const sourceConfigPath = resolve(import.meta.dir, "../../../bunfig.toml");',
    compiled:
      "The binary runs process.execPath without the source run's --config flag.",
  },
];

const shippedFiles = async (root: string) => {
  const tmp = await mkdtemp(join(tmpdir(), "neuve-lookups-"));
  try {
    const metafile = join(tmp, "meta.json");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "apps/neuve-cli/scripts/build.ts",
        "--outfile",
        join(tmp, "neuve"),
        "--metafile",
        metafile,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (!build.success)
      throw new Error(
        `CLI build failed.\n${build.stdout}${build.stderr}`.trimEnd(),
      );

    const { inputs } = await Bun.file(metafile).json();
    return Object.keys(inputs)
      .map((path) => relative(root, resolve(root, path)).split(sep).join("/"))
      .filter(
        (file) =>
          !file.split("/").includes("node_modules") &&
          /\.(ts|tsx|js|mjs|cjs|mts|cts)$/.test(file),
      );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

const check = async (root: string) => {
  const files = await shippedFiles(root);
  const unused = [...LISTED];
  const failures: string[] = [];
  for (const file of files) {
    const source = await readFile(join(root, file), "utf8");
    for (const [index, line] of source.split("\n").entries()) {
      if (!LOOKUP.test(line)) continue;
      const code = line.trim();
      const match = unused.findIndex(
        (entry) => entry.file === file && entry.code === code,
      );
      if (match === -1)
        failures.push(
          `${file}:${index + 1} finds a file beside its source: ${code}`,
        );
      else unused.splice(match, 1);
    }
  }

  if (failures.length)
    failures.push(
      "In the compiled neuve binary this path is inside Bun's embedded filesystem (/$bunfs/...) or is the build machine's path, so the file is not on the user's disk.",
      'A file another process must run or read (a hook, a script, a config) is imported with { type: "text" } and written out to disk at run time.',
      'A file only this process reads may be imported with { type: "file" }, or made an entrypoint in apps/neuve-cli/scripts/build.ts.',
      "Or, if this code never runs in the compiled build or handles it, list it in scripts/check-source-lookups.ts with how it behaves there.",
    );
  for (const { file, code } of unused)
    failures.push(
      `${file} listed but no longer found; remove it from the list: ${code}`,
    );
  if (failures.length) throw new Error(failures.join("\n"));

  console.log(
    `Read ${files.length} shipped first-party files and found ${LISTED.length} listed lookups.`,
  );
};

try {
  const root = Bun.argv[2]
    ? resolve(Bun.argv[2])
    : resolve(import.meta.dirname, "..");
  await check(root);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

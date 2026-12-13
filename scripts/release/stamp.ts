import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ACE_RELEASE_PATH,
  RELEASE_TARGETS,
  releaseSchema,
  releaseVersionSchema,
} from "../../apps/neuve-cli/src/release-metadata.ts";

const root = resolve(import.meta.dir, "../..");

/** The installer as a release ships it: it names its own release, so its help can give the tag. */
export const stampInstaller = (script: string, version: string) => {
  const line = "\nshipped_version=\n";
  if (script.split(line).length !== 2)
    throw new Error(
      "scripts/install.sh has no single empty shipped_version= line to fill in.",
    );
  return script.replace(line, `\nshipped_version=${version}\n`);
};

type Publication = { version: string; commit: string; graph: string };

/** Read the version from the archive's own release record. */
const archiveVersion = async (
  archive: string,
  name: string,
  expected?: Publication,
) => {
  const top = name.replace(/\.tar\.gz$/, "");
  const ace = name.startsWith("neuve-ace-");
  const record = ace ? `${ACE_RELEASE_PATH}/version` : "lib/neuve/release.json";
  const child = Bun.spawn(["tar", "-xOzf", archive, `${top}/${record}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [text, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${name} has no readable ${record}.`);
  if (ace) return releaseVersionSchema.parse(text.trimEnd());
  const release = releaseSchema.parse(JSON.parse(text));
  if (top !== `neuve-${release.target}`)
    throw new Error(`${name} has the wrong target.`);
  if (
    expected &&
    (release.commit !== expected.commit ||
      release.graphRevision !== expected.graph ||
      release.dirty)
  )
    throw new Error(`${name} does not match the prepared source.`);
  return release.version;
};

/**
 * Writes `<folder>/install.sh`: `scripts/install.sh` stamped with the version every release archive
 * in `<folder>` holds. A stamped installer installs its own release by default.
 */
export const stampFolder = async (folder: string, expected?: Publication) => {
  const archives = (await readdir(folder))
    .filter((name) => /^neuve-.*\.tar\.gz$/.test(name))
    .sort();
  if (!archives.some((name) => !name.startsWith("neuve-ace-")))
    throw new Error(
      `${folder} has no release archives to stamp an installer for.`,
    );
  if (expected) {
    const required = RELEASE_TARGETS.flatMap((target) => [
      `neuve-${target}.tar.gz`,
      `neuve-ace-${target}.tar.gz`,
    ]).sort();
    if (archives.join("\n") !== required.join("\n"))
      throw new Error(
        `Expected exactly these archives: ${required.join(", ")}`,
      );
  }
  const versions = new Set(
    await Promise.all(
      archives.map((name) =>
        archiveVersion(join(folder, name), name, expected),
      ),
    ),
  );
  if (versions.size !== 1)
    throw new Error(
      `The release archives in ${folder} hold different versions: ${[...versions].join(", ")}.`,
    );
  const [version] = versions;
  if (expected && version !== expected.version)
    throw new Error(`Expected neuve ${expected.version}, got ${version}.`);
  const script = await readFile(join(root, "scripts/install.sh"), "utf8");
  await writeFile(
    join(folder, "install.sh"),
    stampInstaller(script, version!),
    { mode: 0o755 },
  );
  return version!;
};

if (import.meta.main) {
  if (Bun.argv.length !== 3)
    throw new Error("Usage: bun scripts/release/stamp.ts <folder>");
  const commit = process.env.RELEASE_SHA;
  const prepared = process.env.RELEASE_VERSION;
  if (!commit || !prepared)
    throw new Error("Set RELEASE_SHA and RELEASE_VERSION before stamping.");
  const graph = Bun.spawnSync(["git", "rev-parse", "HEAD:apps/neuve-graph"]);
  if (graph.exitCode !== 0) throw new Error("Missing Graph revision.");
  const version = await stampFolder(resolve(Bun.argv[2] ?? "."), {
    commit,
    graph: graph.stdout.toString().trim(),
    version: prepared,
  });
  await Bun.write(Bun.stdout, `install.sh stamped with ${version}\n`);
}

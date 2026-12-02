import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ACE_RELEASE_PATH,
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

/** Read the version from the archive's own release record. */
const archiveVersion = async (archive: string, name: string) => {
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
  return ace
    ? releaseVersionSchema.parse(text.trimEnd())
    : releaseSchema.parse(JSON.parse(text)).version;
};

/**
 * Writes `<folder>/install.sh`: `scripts/install.sh` stamped with the version every release archive
 * in `<folder>` holds. A stamped installer installs its own release by default.
 */
export const stampFolder = async (folder: string) => {
  const archives = (await readdir(folder))
    .filter((name) => /^neuve-.*\.tar\.gz$/.test(name))
    .sort();
  if (!archives.some((name) => !name.startsWith("neuve-ace-")))
    throw new Error(
      `${folder} has no release archives to stamp an installer for.`,
    );
  const versions = new Set(
    await Promise.all(
      archives.map((name) => archiveVersion(join(folder, name), name)),
    ),
  );
  if (versions.size !== 1)
    throw new Error(
      `The release archives in ${folder} hold different versions: ${[...versions].join(", ")}.`,
    );
  const [version] = versions;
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
  const version = await stampFolder(resolve(Bun.argv[2] ?? "."));
  await Bun.write(Bun.stdout, `install.sh stamped with ${version}\n`);
}

import { afterAll, expect, test } from "bun:test";
import { copyFile, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RELEASE_TARGETS } from "../../apps/neuve-cli/src/release-metadata.ts";
import { stampFolder } from "../../scripts/release/stamp.ts";
import {
  ACE_ASSET,
  ASSET,
  removeAllScratch,
  scratchDirectory,
  tinyRelease,
} from "./release-fixture.ts";

afterAll(removeAllScratch, 60_000);

test("stamps install.sh with the version the folder's archives hold, and its help names that tag", async () => {
  const release = await tinyRelease("0.4.0", { ace: true });
  const folder = await scratchDirectory("neuve-stamp-");
  await copyFile(release.archive, join(folder, ASSET));
  await copyFile(
    join(dirname(release.archive), ACE_ASSET),
    join(folder, ACE_ASSET),
  );
  expect(await stampFolder(folder)).toBe("0.4.0");
  const script = await readFile(
    resolve(import.meta.dir, "../../scripts/install.sh"),
    "utf8",
  );
  const stamped = await readFile(join(folder, "install.sh"), "utf8");
  expect(stamped).toBe(
    script.replace("\nshipped_version=\n", "\nshipped_version=0.4.0\n"),
  );
  const help = Bun.spawnSync(["sh", join(folder, "install.sh"), "--help"], {
    stdout: "pipe",
  }).stdout.toString();
  expect(help).toContain(
    "gh release download v0.4.0 --repo NeuveAI/neuve --pattern install.sh",
  );
});

test("refuses a folder with no release archive, and writes nothing", async () => {
  const folder = await scratchDirectory("neuve-stamp-empty-");
  await expect(stampFolder(folder)).rejects.toThrow("has no release archives");
  expect(await readdir(folder)).toEqual([]);
});

test("publication refuses a complete pair missing the other platforms", async () => {
  const release = await tinyRelease("0.4.0", { ace: true });
  await expect(
    stampFolder(dirname(release.archive), {
      version: release.version,
      commit: "a".repeat(40),
      graph: "b".repeat(40),
    }),
  ).rejects.toThrow("Expected exactly these archives");
});

test("publication requires every pair to match the prepared sources", async () => {
  const folder = await scratchDirectory("neuve-publication-");
  const expected = {
    version: "0.4.0",
    commit: "a".repeat(40),
    graph: "b".repeat(40),
  };
  for (const target of RELEASE_TARGETS) {
    const { archive } = await tinyRelease(expected.version, {
      ace: true,
      source: { ...expected, target },
    });
    const ace = `neuve-ace-${target}.tar.gz`;
    await copyFile(archive, join(folder, `neuve-${target}.tar.gz`));
    await copyFile(join(dirname(archive), ace), join(folder, ace));
  }
  for (const mismatch of [
    { graph: "c".repeat(40) },
    { commit: "d".repeat(40) },
    { version: "0.4.1" },
  ])
    await expect(
      stampFolder(folder, { ...expected, ...mismatch }),
    ).rejects.toThrow();
  expect(await Bun.file(join(folder, "install.sh")).exists()).toBe(false);
  expect(await stampFolder(folder, expected)).toBe(expected.version);
});

test("refuses an Ace archive built for another release version", async () => {
  const release = await tinyRelease("0.4.0");
  const other = await tinyRelease("0.4.1", { ace: true });
  const folder = await scratchDirectory("neuve-stamp-mixed-");
  await copyFile(release.archive, join(folder, ASSET));
  await copyFile(
    join(dirname(other.archive), ACE_ASSET),
    join(folder, ACE_ASSET),
  );
  await expect(stampFolder(folder)).rejects.toThrow("hold different versions");
  expect(await Bun.file(join(folder, "install.sh")).exists()).toBe(false);
});

import { afterAll, expect, test } from "bun:test";
import { copyFile, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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

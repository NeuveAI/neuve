import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  readAsItStands,
  readAsItStandsAsync,
  StoreChangedDuringRead,
  walWithoutLog,
} from "../src/read-only.ts";

test("the host yields for the last write second and reads without creating sidecars or widening access", async () => {
  const root = mkdtempSync(join(tmpdir(), "read-only-"));
  const path = join(root, "store.sqlite");
  const count = (db: DatabaseSync) =>
    db.prepare("SELECT count(*) AS n FROM t").get()?.["n"];
  try {
    const writer = new DatabaseSync(path);
    try {
      writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES (1)",
      );
      expect(await readAsItStandsAsync(path, count)).toEqual({
        value: 1,
        withoutLog: false,
      });
    } finally {
      writer.close();
    }
    rmSync(path + "-shm", { force: true });
    expect(walWithoutLog(path)).toBe(true);
    chmodSync(path, 0o400);
    chmodSync(root, 0o500);
    const settled = (Math.floor(statSync(path).mtimeMs / 1000) + 1) * 1000;
    const clock = spyOn(Date, "now").mockReturnValue(settled - 20);
    try {
      let yielded = false;
      const read = readAsItStandsAsync(path, (db) => {
        expect(yielded).toBe(true);
        expect(() => db.exec("INSERT INTO t VALUES (2)")).toThrow();
        return count(db);
      });
      await Promise.resolve();
      yielded = true;
      clock.mockReturnValue(settled);
      expect(await read).toEqual({ value: 1, withoutLog: true });
      expect(readAsItStands(path, count)).toEqual({
        value: 1,
        withoutLog: true,
      });
      await expect(
        readAsItStandsAsync(path, () => utimesSync(path, 0, 0)),
      ).rejects.toBeInstanceOf(StoreChangedDuringRead);
    } finally {
      clock.mockRestore();
    }
    expect(statSync(root).mode & 0o777).toBe(0o500);
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readdirSync(root)).toEqual(["store.sqlite"]);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { force: true, recursive: true });
  }
});

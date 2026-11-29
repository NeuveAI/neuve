/**
 * Prints how each file of the adopted Ace trees, as on disk, compares with the pinned Ace source:
 * `same` (byte-identical), `changed`, `own` (not in the pin) or `gone` (only in the pin), then the
 * totals. `bun scripts/ace-diff.ts [path prefix] [status]`; with a status it prints only the paths
 * of that status. `ACE_SOURCE` names a clone of Ace that holds the pin, `~/code/ace` by default.
 */
import { $ } from "bun";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const PIN = "fe66277931d2c46f12dcc250b63e1b4428a4e9ee";
const UPSTREAM = [
  "apps/app",
  "apps/host",
  "apps/desktop",
  "packages/channel",
  "packages/ui",
  "packages/split-tabs",
  "services",
];
const root = resolve(import.meta.dirname, "..");
const ace = process.env.ACE_SOURCE ?? join(homedir(), "code/ace");
if (
  (await $`git -C ${ace} cat-file -e ${PIN}^{commit}`.nothrow().quiet())
    .exitCode !== 0
) {
  console.error(
    `Ace ${PIN.slice(0, 7)} is not in ${ace}; set ACE_SOURCE to a clone of Ace that has it.`,
  );
  process.exit(1);
}

const rows: string[][] = [];
for (const upstream of UPSTREAM) {
  const ours = upstream === "apps/host" ? "apps/neuve-host" : upstream;
  const pinned = new Map<string, string>();
  for (const line of (
    await $`git -C ${ace} ls-tree -r -z ${PIN} -- ${upstream}`.text()
  )
    .split("\0")
    .filter(Boolean)) {
    const [meta, path] = line.split("\t") as [string, string];
    pinned.set(ours + path.slice(upstream.length), meta.split(" ")[2]!);
  }
  const files = (
    await $`git -C ${root} ls-files -z -co --exclude-standard -- ${ours}`.text()
  )
    .split("\0")
    .filter((path) => path && existsSync(join(root, path)));
  const hashes = (
    await $`git -C ${root} hash-object --stdin-paths < ${new Response(files.join("\n"))}`.text()
  ).split("\n");
  files.forEach((path, index) => {
    const pin = pinned.get(path);
    pinned.delete(path);
    rows.push([
      pin === undefined ? "own" : pin === hashes[index] ? "same" : "changed",
      path,
    ]);
  });
  for (const path of pinned.keys()) rows.push(["gone", path]);
}
const [prefix = "", only] = process.argv.slice(2);
const shown = rows
  .filter(([, path]) => path!.startsWith(prefix))
  .sort((a, b) => a[1]!.localeCompare(b[1]!));
if (only) {
  for (const [status, path] of shown) if (status === only) console.log(path);
  process.exit(0);
}
for (const row of shown) console.log(row.join("\t"));
const totals = Object.groupBy(shown, ([status]) => status!);
console.log(
  ["same", "changed", "own", "gone"]
    .map((status) => `${totals[status]?.length ?? 0} ${status}`)
    .join(", "),
);

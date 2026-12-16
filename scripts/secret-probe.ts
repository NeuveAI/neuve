// Temporary: times Bun.secrets reads against the runner's Secret Service. Removed before review.
const service = "dev.neuve.probe";
const time = async (name: string) => {
  const start = performance.now();
  await Bun.secrets.get({ service, name });
  return performance.now() - start;
};
const report = (label: string, values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b),
    at = (q: number) =>
      sorted[
        Math.min(sorted.length - 1, Math.floor(q * sorted.length))
      ]!.toFixed(1);
  console.log(
    `${label}: n=${values.length} p50=${at(0.5)} p90=${at(0.9)} p99=${at(0.99)} max=${sorted.at(-1)!.toFixed(1)} over50=${values.filter((v) => v > 50).length}`,
  );
};
if (process.argv[2] === "first") {
  await Bun.secrets.set({ service, name: "LINEAR_API_KEY", value: "probe" });
  console.log(
    JSON.stringify([
      await time("ANTHROPIC_API_KEY"),
      await time("OPENAI_API_KEY"),
      await time("LINEAR_API_KEY"),
    ]),
  );
  process.exit(0);
}
await Bun.secrets.set({ service, name: "LINEAR_API_KEY", value: "probe" });
const steady: number[] = [];
for (let i = 0; i < 400; i++)
  steady.push(await time(i % 3 ? `MISSING_${i % 40}` : "LINEAR_API_KEY"));
report("one process, sequential reads", steady);
const firsts: number[][] = [];
for (let i = 0; i < 30; i++) {
  const child = Bun.spawnSync([process.execPath, import.meta.path, "first"], {
    stdout: "pipe",
    stderr: "inherit",
  });
  firsts.push(JSON.parse(child.stdout.toString()));
}
for (const [index, name] of [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "LINEAR_API_KEY",
].entries())
  report(
    `fresh process, read ${index + 1} after set (${name})`,
    firsts.map((row) => row[index]!),
  );
report(
  "fresh process, any of the first three reads over 50 ms",
  firsts.map((row) => Math.max(...row)),
);

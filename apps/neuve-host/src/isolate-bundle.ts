import { fileURLToPath } from "node:url";

/** Each VM entry as a standalone script, bundled when the host is built or transpiled (a Bun macro). */
export function isolateScript(entry: "isolate-server" | "isolate-shim"): string {
	const built = Bun.spawnSync([
		process.execPath, "build", fileURLToPath(new URL(`./${entry}.ts`, import.meta.url)), "--target=bun",
	], { stderr: "pipe" });
	if (built.exitCode !== 0) throw new Error(`${entry} did not bundle: ${built.stderr.toString()}`);
	return built.stdout.toString();
}

import { fileURLToPath } from "node:url";

/** The isolate's server as one script, bundled when the host is built or transpiled (a Bun macro). */
export function isolateServer(): string {
	const built = Bun.spawnSync([
		process.execPath, "build", fileURLToPath(new URL("./isolate-server.ts", import.meta.url)), "--target=bun",
	], { stderr: "pipe" });
	if (built.exitCode !== 0) throw new Error(`The isolate server did not bundle: ${built.stderr.toString()}`);
	return built.stdout.toString();
}

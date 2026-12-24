import { join } from "node:path";

import { startHost } from "../../neuve-host/tests/fixture-host";

/**
 * Ace's own host on loopback, in a process of its own as in a release, over the scratch folder
 * named by the first argument. Its keychain is in memory and its model is the host tests' scripted
 * one, so it needs no account. Imports each made-up channel, then sends its address and
 * sign-in token to the parent.
 */
const [root, app] = process.argv.slice(2) as [string, string];
const { config, models, seeds } = (await Bun.file(join(root, "host.json")).json()) as {
	config: { home: string; user: string };
	models: { provider: string; modelId: string; efforts: ("off" | "low" | "high")[] }[];
	seeds: { name: string; file: string }[];
};

const host = await startHost({ config: { ...config, app }, models: () => models });
// Read only after the host has bound its catalog to the scratch folder.
const { importSeed } = await import("../../neuve-host/src/seed");
for (const { name, file } of seeds) await importSeed(file, { dir: join(root, "project"), name, now: true });
process.on("SIGTERM", () => void host.close().then(() => process.exit(0)));
process.send!({ url: `http://127.0.0.1:${host.port}/`, token: host.token });

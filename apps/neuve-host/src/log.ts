import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { home } from "./catalog";
import { processLog } from "./process-log";

export { failure } from "@ace/channel";

export let dir = join(home, "logs");

export const { open, log } = processLog({
	private: false,
	directory: () => dir = join(home, "logs"),
	debug: () => !!process.env.ACE_DEBUG,
});

/** Every log file, oldest rotation first, for `ace logs`. */
export function files(): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => join(dir, name));
}

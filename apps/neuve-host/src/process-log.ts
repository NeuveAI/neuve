import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { failure, type Fields, type Log } from "@ace/channel";

const LIMIT = 10 * 1024 * 1024;
const KEEP = 4;

type Options = {
	directory(): string;
	debug(): boolean;
} & ({ private: false } | { private: true; diagnostics(event: string, fields: Fields): Fields });

/** Each log owns its rotation and process handlers. Crash records must be written synchronously. */
export function processLog(options: Options) {
	let paths: string[] = [];
	let base: Fields = {};
	let size = 0;

	const log: Log = (level, event, fields) => {
		const file = paths[0];
		if (!file || (level === "debug" && !options.debug())) return;
		const data = { ...base, ...fields };
		const line = `${JSON.stringify({
			t: new Date().toISOString(), level, event,
			...(options.private ? options.diagnostics(event, data) : data),
		})}\n`;
		if (size + line.length > LIMIT) {
			for (let n = KEEP - 1; n >= 1; n--) {
				const from = paths[n - 1]!;
				if (!existsSync(from)) continue;
				if (options.private) chmodSync(from, 0o600);
				renameSync(from, paths[n]!);
			}
			size = 0;
		}
		appendFileSync(file, line, options.private ? { mode: 0o600 } : undefined);
		size += line.length;
	};

	function open(name: string, fields: Fields = {}): void {
		const dir = options.directory();
		mkdirSync(dir, options.private ? { recursive: true, mode: 0o700 } : { recursive: true });
		if (options.private) chmodSync(dir, 0o700);
		paths = Array.from({ length: KEEP }, (_, n) => join(dir, n ? `${name}.${n}.jsonl` : `${name}.jsonl`));
		if (options.private) {
			for (const path of paths) if (existsSync(path)) chmodSync(path, 0o600);
		}
		const file = paths[0]!;
		size = existsSync(file) ? statSync(file).size : 0;
		base = { proc: name, pid: process.pid, ...fields };
		process.on("uncaughtException", (error) => {
			log("error", "process.uncaught", failure(error));
			process.exit(1);
		});
		process.on("unhandledRejection", (error) => log("error", "process.unhandled", failure(error)));
		process.on("exit", (code) => log(code ? "error" : "debug", "process.exit", { code }));
	}

	return { log, open };
}

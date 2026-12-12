/**
 * Runs inside an isolate and serves its chat's file and shell calls over stdin and stdout, one
 * JSON message per line, with Ace's workspace protocol. Desktop, browser and image tools stay on
 * the host, so this side offers none. When the host's end closes, running calls are stopped.
 */
import { readlinkSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { type Call, PING, PONG, serve } from "@ace/channel/workspace";

import { commandBytes, MAX_COMMAND_BYTES, MAX_NEUVE_LINE, neuveSocket, PROOF_TEXT_MAX } from "./isolate-wire";

const refusal = (reason: string) => JSON.stringify({ stdout: "", stderr: `neuve: ${reason}\n`, code: 1 });
const largeProof = refusal("Proof text can be at most 1 MiB.");
const largeCommand = refusal("The command is too large. It can be at most 64 KiB.");

rmSync(neuveSocket, { force: true });
const waiting = new Map<Socket, { neuve: number; line: string }>();
let active: { neuve: number; socket: Socket } | undefined;
let next = 0;

/** Only the host's reply frees the link, even if the requesting shim has disconnected. */
function forward() {
	if (active) return;
	const first = waiting.entries().next().value;
	if (!first) return;
	const [socket, { neuve, line }] = first;
	waiting.delete(socket);
	active = { neuve, socket };
	process.stdout.write(line + "\n");
}

const server = createServer(socket => {
	const neuve = ++next;
	socket.on("error", () => socket.destroy());
	socket.on("close", () => waiting.delete(socket));
	socket.setEncoding("utf8");
	let request = "";
	let bytes = 0;
	let oversized: string | undefined;
	const receive = (chunk: string) => {
		const end = chunk.indexOf("\n");
		if (!oversized) {
			const part = end < 0 ? chunk : chunk.slice(0, end);
			bytes += Buffer.byteLength(part);
			if (bytes > MAX_NEUVE_LINE) {
				// The shim writes stdin last. Its key fits in the command allowance even when its value is truncated.
				const prefix = (request + part).slice(0, MAX_COMMAND_BYTES);
				oversized = prefix.includes(',"stdin":"') ? largeProof : largeCommand;
				request = "";
			} else request += part;
		}
		// The shim must finish writing before the socket closes or it can lose the refusal to EPIPE.
		if (end < 0) return;
		socket.off("data", receive);
		if (oversized) return socket.end(oversized);
		try {
			const parsed = JSON.parse(request);
			if (parsed.stdin !== undefined && typeof parsed.stdin !== "string") return socket.destroy();
			if (parsed.stdin?.length > PROOF_TEXT_MAX) return socket.end(largeProof);
			if (commandBytes(neuve, parsed) > MAX_COMMAND_BYTES) return socket.end(largeCommand);
			const line = JSON.stringify({ neuve, request: parsed });
			waiting.set(socket, { neuve, line });
			forward();
		} catch {
			socket.destroy();
		}
	};
	socket.on("data", receive);
});
await new Promise<void>((resolve, reject) => server.once("error", reject).listen(neuveSocket, resolve));

// Codex login shells can reset PATH. Both shells search /usr/local/bin.
const executable = process.argv[2];
const shim = join(import.meta.dir, "neuve");
try {
	symlinkSync(shim, executable);
} catch (error) {
	if (readlinkSync(executable) !== shim) throw error;
}

const envs = new Map<string, NodeExecutionEnv>();
const handle = serve((cwd) => {
	let env = envs.get(cwd);
	if (!env) envs.set(cwd, env = new NodeExecutionEnv({ cwd }));
	return env;
}, (reply) => process.stdout.write(`${JSON.stringify(reply)}\n`));

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		if (line === PING) process.stdout.write(`${PONG}\n`);
		else if (line) {
			const message: Call | { neuve: number; reply: unknown } = JSON.parse(line);
			if (!("neuve" in message)) void handle(message);
			else if (active && active.neuve === message.neuve) {
				const request = active;
				const { socket, neuve } = request;
				const report = (written: boolean) => {
					if (active !== request) return;
					socket.off("close", closed);
					process.stdout.write(JSON.stringify({ neuve, written }) + "\n");
					active = undefined;
					forward();
				};
				const closed = () => report(false);
				if (socket.destroyed || !socket.writable) closed();
				else {
					socket.once("close", closed);
					try {
						socket.end(JSON.stringify(message.reply), (error?: Error | null) => report(!error && !socket.destroyed));
					} catch {
						socket.destroy();
						closed();
					}
				}
			}
		}
	}
});
process.stdin.on("end", async () => {
	await handle.close();
	process.exit(0);
});

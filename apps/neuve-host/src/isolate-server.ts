/**
 * Runs inside an isolate and serves its chat's file and shell calls over stdin and stdout, one
 * JSON message per line, with Ace's workspace protocol. Desktop, browser and image tools stay on
 * the host, so this side offers none. When the host's end closes, running calls are stopped.
 */
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { type Call, PING, PONG, serve } from "@ace/channel/workspace";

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
		else if (line) void handle(JSON.parse(line) as Call);
	}
});
process.stdin.on("end", async () => {
	await handle.close();
	process.exit(0);
});

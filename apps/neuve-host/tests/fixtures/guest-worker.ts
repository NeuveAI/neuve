import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acquireAgent } from "../../../../packages/harness/src/budget/pool";
import { isolates, teardown } from "../../src/isolate";

// The worker must die without cleanup, either during a save or while another agent waits for its slot.
const [root, project, channel, store, command] = process.argv.slice(2);
if (!root || !project || !channel || !store || !command) throw new Error("Missing guest test inputs");
const options = { root, project, channel, container: { root, store, acceleration: "kvm" as const }, admit: acquireAgent };
if (command === "save") {
	await teardown({ ...options, chat: 1, log(_level, event) {
		if (event === "isolate.snapshot") process.kill(process.pid, "SIGKILL");
	} });
	throw new Error("No intermediate snapshot to interrupt");
}
if (!process.send) throw new Error("Missing guest test channel");
const set = isolates({ ...options, log: console.info });
let output = "";
const result = await set.env(project, 2).exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
if (!result.ok) throw result.error;
if (result.value.exitCode) throw new Error("Guest isolation probe failed");
process.send(output.trim());
await Bun.stdin.text();

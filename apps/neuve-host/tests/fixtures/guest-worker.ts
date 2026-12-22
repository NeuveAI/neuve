import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acquireAgent } from "../../../../packages/harness/src/budget/pool";
import { isolates } from "../../src/isolate";

// Keep a real VM and its grant live until the test kills this worker without running its cleanup.
const [root, project, channel, command] = process.argv.slice(2);
if (!root || !project || !channel || !command || !process.send) throw new Error("Missing guest test inputs");
const set = isolates({ root, project, channel, container: { root, acceleration: "kvm" }, admit: acquireAgent, log: console.info });
let output = "";
const result = await set.env(project, 2).exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
if (!result.ok) throw result.error;
if (result.value.exitCode) throw new Error("Guest isolation probe failed");
process.send(output.trim());
await Bun.stdin.text();

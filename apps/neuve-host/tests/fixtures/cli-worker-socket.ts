import { errorFrame } from "@ace/channel/frame";
import { parseRequest } from "@ace/channel/parse";
import { PLAN_ENTER_TOOL } from "@ace/channel/protocol";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Socket } from "node:net";
import { join } from "node:path";
import { Fixture, OWNER, until } from "../../../../packages/channel/tests/helpers";
import { parseWorkerEnvelope } from "../../src/parse";

const socketPath = join(process.env.ACE_HOME!, "channels", "0000000000000001", "channel.sock");
Socket.prototype.connect = function (...args) {
	const [options] = args;
	const path = Array.isArray(options) ? options[0]?.path : options;
	if (path !== socketPath) throw new Error("Unexpected worker socket");
	const socket = this;
	socket.write = (line: string | Uint8Array) => {
		const envelope = parseWorkerEnvelope(String(line));
		void reply(envelope).then((frame) => {
			socket.emit("data", JSON.stringify(frame) + "\n");
			if (envelope.op === "kill") socket.end();
		});
		return true;
	};
	socket.end = () => {
		socket.emit("close");
		return socket;
	};
	queueMicrotask(() => socket.emit("connect"));
	return socket;
};

async function reply({ id, ...request }: ReturnType<typeof parseWorkerEnvelope>) {
	const author = "author" in request ? request.author : undefined;
	const parsed = parseRequest(request, author ?? OWNER);
	if (author !== undefined) await Bun.write(join(process.env.ACE_HOME!, "author"), author);
	let waitingForPlanAnswer = false;
	const fixture = await Fixture.create({
		planFiles: { stage: async () => {}, read: async (_file, _hash, bytes) => bytes },
		onRun: run => { waitingForPlanAnswer = run.outcome === "question"; },
	});
	try {
		if (parsed.op === "answer") {
			fixture.script(fauxAssistantMessage(fauxToolCall(PLAN_ENTER_TOOL, {}, { id: "enter-plan" }), { stopReason: "toolUse" }));
			await fixture.request({ op: "ask", author: OWNER, text: "Make a plan" });
			await until(() => waitingForPlanAnswer, 5_000, "the Plan mode question");
		}
		const value = await fixture.request(parsed);
		return { id, ok: true, value: value ?? null };
	} catch (error) {
		return errorFrame(id, error);
	} finally {
		await fixture.dispose();
	}
}

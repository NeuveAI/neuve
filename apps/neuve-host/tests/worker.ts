import "./fixtures/memory-secrets";
/**
 * A channel worker as root's entry runs one, with pi-ai's no-network faux provider for Models.
 * Responses come from the JSON script in NEUVE_TEST_SCRIPT; a cursor file beside it records how
 * many were used, so a worker started after a restart continues the script instead of repeating it.
 */
import { mock } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	type FauxResponseStep,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { emptyRouting } from "@neuve/runtime/routing";
import * as store from "@neuve/runtime/routing-store";

import { nativeReview } from "../src/native-review";
import { runWorker } from "../src/worker-runtime";
import { configureRuntime } from "../src/runtime-hooks";
import { fauxNonTurnModels } from "./fixtures/non-turn-models";

export type Step =
	| { users: true }
	| { text: string }
	| { tool: string; args: JsonObject; id: string }
	| { error: string }
	/** Streams the lines of a file as a test appends them, each a JSON string, until the line `null`. */
	| { follow: string };

const script = () => process.env.NEUVE_TEST_SCRIPT!;
const cursor = () => `${script()}.cursor`;
const model = { provider: "faux", modelId: "coder" };
const nonTurnModels = fauxNonTurnModels(model);

// The scripted worker offers one in-memory provider. The gateway still checks the team's live policy.
mock.module("@neuve/runtime/routing-store", () => ({
	...store,
	hostedRouting() {
		const config = emptyRouting();
		config.policy.allowedModels = [model];
		return config;
	},
}));

const next: FauxResponseStep = ({ messages }) => {
	if (process.env.NEUVE_TEST_OFFERED_TOOLS) {
		writeFileSync(process.env.NEUVE_TEST_OFFERED_TOOLS, JSON.stringify({
			tools: getCurrentTools(messages).map(tool => tool.name),
			results: messages.filter(message => message.role === "toolResult").map(result => ({
				name: result.toolName, failed: result.isError,
			})),
		}));
	}
	const steps = JSON.parse(readFileSync(script(), "utf8")) as Step[];
	const used = Number(readFileSync(cursor(), "utf8").trim() || "0");
	writeFileSync(cursor(), String(used + 1));
	const step = steps[used];
	if (!step) return fauxAssistantMessage("The script has no more steps");
	if ("users" in step) return fauxAssistantMessage(JSON.stringify(messages.filter(message => message.role === "user").map(message => message.content)));
	if ("follow" in step) throw new Error("A followed file streams through `followed`");
	if ("text" in step) return fauxAssistantMessage(step.text);
	if ("error" in step) return fauxAssistantMessage("", { stopReason: "error", errorMessage: step.error });
	return fauxAssistantMessage(fauxToolCall(step.tool, step.args, { id: step.id }), { stopReason: "toolUse" });
};

/** The file the next step follows, once taken; undefined leaves the step to `next`. */
function followed(): string | undefined {
	const steps = JSON.parse(readFileSync(script(), "utf8")) as Step[];
	const used = Number(readFileSync(cursor(), "utf8").trim() || "0");
	const step = steps[used];
	if (!step || !("follow" in step)) return;
	writeFileSync(cursor(), String(used + 1));
	return step.follow;
}

/** A reply that grows only when its file does, so a test decides when each piece arrives. */
function follow(file: string, signal: AbortSignal | undefined) {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const block = { type: "text" as const, text: "" };
		const message = {
			...fauxAssistantMessage([block]),
			api: "faux",
			provider: model.provider,
			model: model.modelId,
		};
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		for (let read = 0, open = true; open && !signal?.aborted; await Bun.sleep(10)) {
			const lines = readFileSync(file, "utf8").split("\n").slice(read, -1);
			read += lines.length;
			for (const line of lines) {
				const delta = JSON.parse(line) as string | null;
				if (delta === null) {
					open = false;
					break;
				}
				block.text += delta;
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
			}
		}
		stream.push({ type: "done", reason: "stop", message });
		stream.end(message);
	})();
	return stream;
}

// Accelerate only the idle clock in the real worker process; production retirement constants stay unchanged.
const retirement = process.env.NEUVE_TEST_RETIRE_NOW;
if (retirement) {
	const clock = Date.now;
	let elapsed = 0;
	Date.now = () => clock() + (existsSync(retirement) ? (elapsed += 11 * 60_000) : 0);
	const interval = globalThis.setInterval;
	globalThis.setInterval = (callback, ms, ...args) => interval(callback, ms === 30_000 ? 20 : ms, ...args);
}

// Give the test control of when the installation changes without replacing its own executable.
configureRuntime({ onUpgrade(restart) {
	const upgraded = process.env.NEUVE_TEST_REPLACEMENT;
	if (upgraded) process.once("SIGUSR2", () => restart(() => {
		writeFileSync(upgraded, "");
		process.exit(0);
	}));
} });

let reviewAdapter: ReturnType<typeof nativeReview> | undefined;
const agents = process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm"
	? (await import("../../neuve-cli/src/workspace-chat-runtime")).channelAgents() : undefined;
await runWorker({
	...(agents ? { neuve: { command: [], admit: () => agents.askAgent, holdsAgent: (_, chat) => agents.holdsAgent(chat) } } : {}),
 review(worker) { reviewAdapter = nativeReview(worker.sessionId); return reviewAdapter.review; },
	async close({ worker, reads, context }) {
 reviewAdapter?.close();
		const wait = process.env.NEUVE_TEST_CLOSE_WAIT;
		if (wait) {
			writeFileSync(`${wait}.closing`, "");
			while (!existsSync(wait)) await Bun.sleep(10);
		}
		const conversations = await reads.scanConversations({}, 256, undefined, context);
		writeFileSync(join(worker.stateDirectory, "read-before-close.json"), JSON.stringify(conversations.items.map(({ id }) => id)));
		if (process.env.NEUVE_TEST_CLOSE_FAIL === "1") throw new Error("Synthetic capture export failure");
	},
	models({ sessionId, stateDirectory, config }) {
		// What root's factory would bind capture to, recorded for the host test to compare.
		writeFileSync(join(stateDirectory, "models-context.json"), JSON.stringify({ sessionId, stateDirectory, home: config.home }));
		const faux = fauxProvider({ provider: model.provider, models: [{ id: model.modelId, contextWindow: 200_000 }] });
		faux.setResponses(Array.from({ length: 64 }, () => next));
		const models = createModels();
		models.setProvider({
			...faux.provider,
			streamSimple(...input) {
				const file = followed();
				return file === undefined ? faux.provider.streamSimple(...input) : follow(file, input[2]?.signal);
			},
		});
		return models;
	},
	nonTurnModels: (_, kind) => nonTurnModels(kind),
	defaultModel: async () => model,
});

import "./fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = (name: string) => JSON.stringify(join(import.meta.dir, "../src", `${name}.ts`));

// A worker opens both logs. Only the private log must drop payloads, including after rotation.
test("the host keeps its own fields while operational files stay private on create, reopen and rotation", async () => {
	if (!process.env.TMPDIR)
		throw new Error("Set TMPDIR to the external temporary directory");
	const root = await mkdtemp(join(tmpdir(), "host-log-"));
	try {
		const approvedPlanId = "synthetic-approved-plan";
		const script = `
import { mock } from "bun:test";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { config } from ${source("host-config")};
import { log, open } from ${source("private-log")};
config.home = ${JSON.stringify(root)};
config.environment = { NEUVE_HOST_DEBUG: "1" };
const secret = "synthetic-operational-payload";
const path = config.home + "/logs/probe.jsonl";
open("probe");
mock.module(${source("catalog")}, () => ({ home: config.home }));
const host = await import(${source("log")});
host.open("host", { channel: "local" });
host.log("debug", "host.hidden");
process.env.ACE_DEBUG = "1";
log("info", "probe.payload", { args: { command: secret }, prompt: secret, content: secret, result: secret, error: secret, stack: secret, cause: { error: secret }, call: secret, tool: secret, model: { provider: secret, modelId: secret }, requestId: secret, author: secret, trace: secret, channel: secret, name: secret, project: secret, url: secret, reason: secret, op: secret, provider: secret, unknown: secret, constructor: secret, usage: { input: 7, output: 2, cost: { total: 1 } }, chat: 3, task: 4, ms: 5, failed: true });
log("info", "plan.mode.exited", { chat: 3, previousChatMode: "plan", chatMode: "ace", approvedPlanId: ${JSON.stringify(approvedPlanId)}, text: secret });
log("info", "plugin.connected", { plugin: "linear", server: "linear", tools: 2 });
log("info", "plugin.tool.call", { plugin: "linear", tool: "linear_update_issue", outcome: "ok", args: { text: secret } });
const bytes = readFileSync(path, "utf8");
const modes = [statSync(path).mode & 0o777];
chmodSync(path, 0o644);
open("probe");
modes.push(statSync(path).mode & 0o777);
writeFileSync(path, " ".repeat(10 * 1024 * 1024));
open("probe");
log("info", "tool.end", { tool: "bash", call: "id", chat: 3, task: 4, error: false, ms: 1 });
for (const op of ["plan-comment", "plan-comment-reply", "plan-comment-edit", "plan-comment-remove", "plan-comments-send"]) {
	log("info", "request", { op, text: secret });
}
log("info", "tool.start", { tool: "plan_comment_answer", args: { text: secret } });
host.log("debug", "host.visible", { detail: "recorded" });
modes.push(statSync(path).mode & 0o777, statSync(path.replace(".jsonl", ".1.jsonl")).mode & 0o777);
writeFileSync(config.home + "/receipt.json", JSON.stringify({ modes, dir: statSync(config.home + "/logs").mode & 0o777, contains: bytes.includes(secret), records: bytes.trim().split("\\n").map(JSON.parse), rotated: readFileSync(path, "utf8").trim().split("\\n").map(JSON.parse) }));
`;
		const child = Bun.spawnSync(
			[process.execPath, "--no-env-file", "--eval", script],
			{
				env: {
					PATH: process.env.PATH,
					TMPDIR: process.env.TMPDIR,
					BUN_RUNTIME_TRANSPILER_CACHE_PATH:
						process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(child.stderr.toString()).toBe("");
		expect(child.exitCode).toBe(0);
		const host = await readFile(join(root, "logs", "host.jsonl"), "utf8");
		expect(host.trim().split("\n").map(line => JSON.parse(line))).toMatchObject([
			{ event: "host.visible", proc: "host", channel: "local", detail: "recorded" },
			{ event: "process.exit", code: 0 },
		]);
		const receipt = JSON.parse(
			await readFile(join(root, "receipt.json"), "utf8"),
		);
		expect(receipt.contains).toBe(false);
		expect(receipt.modes).toEqual([0o600, 0o600, 0o600, 0o600]);
		expect(receipt.dir).toBe(0o700);
		expect(receipt.records[0]).toMatchObject({
			event: "probe.payload",
			chat: 3,
			task: 4,
			ms: 5,
			failed: true,
			usage: { input: 7, output: 2, cost: { total: 1 } },
		});
		expect(receipt.records[0].callHash).toMatch(/^[a-f0-9]{64}$/);
		expect(receipt.records[0]).not.toHaveProperty("args");
		expect(receipt.records[1]).toMatchObject({
			event: "plan.mode.exited",
			chat: 3,
			previousChatMode: "plan",
			chatMode: "ace",
			approvedPlanIdHash: createHash("sha256").update(approvedPlanId).digest("hex"),
		});
		expect(JSON.stringify(receipt.records[1])).not.toContain(approvedPlanId);
		expect(receipt.records[2]).toMatchObject({ event: "plugin.connected", plugin: "linear", server: "linear", tools: 2 });
		expect(receipt.records[3]).toMatchObject({ event: "plugin.tool.call", plugin: "linear", tool: "linear_update_issue", outcome: "ok" });
		expect(receipt.records[3]).not.toHaveProperty("args");
		expect(receipt.rotated[0]).toMatchObject({
			event: "tool.end",
			tool: "bash",
			error: false,
			ms: 1,
		});
		expect(receipt.rotated.slice(1).map(({ op, tool }: { op?: string; tool?: string }) => op ?? tool)).toEqual([
			"plan-comment", "plan-comment-reply", "plan-comment-edit", "plan-comment-remove",
			"plan-comments-send", "plan_comment_answer",
		]);
		expect(JSON.stringify(receipt.rotated)).not.toContain("synthetic-operational-payload");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

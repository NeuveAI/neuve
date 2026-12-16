import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import { bringIn } from "../src/arrivals";
import { isolateName, isolates, teardownChannel } from "../src/isolate";
import { isolateRuntime } from "../src/isolate-runtime";

// A Docker name is shared with every other workload on the machine. Only the matching Kata VM may be resumed.
test("Docker inspection distinguishes an absent isolate from a failed lookup and refuses an unrelated container", async () => {
	const runtime = isolateRuntime("docker");
	const name = isolateName("channel", 1);
	const labels = { "neuve.channel": "channel", "neuve.chat": "1" };
	const state = (runtimeName: string, owner = labels, stderr = "") => runtime.state(name, "channel", 1, async argv => {
		expect(argv.slice(0, 4)).toEqual(["docker", "--host=unix:///var/run/docker.sock", "container", "inspect"]);
		return { code: stderr ? 1 : 0, stdout: JSON.stringify({ name: "/" + name, runtime: runtimeName, labels: owner, state: "exited" }), stderr };
	});
	expect(await state("kata")).toBe("exited");
	expect(await state("", labels, "Error response from daemon: No such container: " + name)).toBe("missing");
	await expect(state("", labels, "socket not found")).rejects.toThrow("socket not found");
	await expect(state("runc")).rejects.toThrow("Kata");
	await expect(state("kata", { ...labels, "neuve.chat": "2" })).rejects.toThrow("labels");
	expect(runtime.run).toContain("--runtime=kata");
});

test.skipIf(process.platform !== "linux")("a Docker alias that shares the host kernel cannot serve a chat", async () => {
	const runtime = isolateRuntime("docker");
	await expect(runtime.verify("guest", async () => readFile("/proc/sys/kernel/random/boot_id", "utf8"))).rejects.toThrow("separate guest kernel");
	await expect(runtime.verify("guest", async () => "")).rejects.toThrow("separate guest kernel");
});

// A stand-in cannot prove a separate kernel, read-only host mounts or a clone surviving a cold boot.
test.skipIf(process.env.NEUVE_TEST_MICROVM !== "1")("real chat VMs keep separate clones, deliver Git commits, resume and tear down", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "neuve-vm-")));
	const project = join(root, "project with spaces");
	const channel = randomUUID();
	const runtime = isolateRuntime();
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", "-C", project, ...args]);
		if (!result.success) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	const options = { root, project, channel, log: console.info, door: {
		async arrived(arrival: Parameters<typeof bringIn>[2]) { await bringIn(project, channel, arrival); },
	} };
	const set = isolates(options);
	const exec = async (chat: number, shell: string) => {
		let output = "";
		const result = await set.env(project, chat).exec(shell, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		return output.trim();
	};
	try {
		await mkdir(project);
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Agent");
		git("config", "user.email", "agent@isolate.invalid");
		git("commit", "-q", "--allow-empty", "-m", "base");
		const boot = "cat /proc/sys/kernel/random/boot_id";
		const first = await exec(1, boot);
		expect(first).toMatch(/^[a-f0-9-]{36}$/);
		await exec(1, "test ! -w /neuve/mirror && test ! -w /neuve/server && echo saved > note && git add note && git commit -qm saved && echo draft > next");
		expect(git("show", set.ref(1, project) + ":note")).toBe("saved");
		expect(await Bun.file(join(project, "note")).exists()).toBe(false);
		await set.idle(1);
		const second = await exec(2, "test ! -e note && test ! -e next && " + boot);
		expect(second).not.toBe(first);
		await set.idle(2);
		expect(await exec(1, "cat next")).toBe("draft");
		await set.idle(1);
		expect(await teardownChannel(options)).toEqual(new Map());
		for (const chat of [1, 2]) {
			expect(await runtime.state(isolateName(channel, chat), channel, chat, async argv => {
				const result = Bun.spawnSync(argv);
				return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
			})).toBe("missing");
		}
	} finally {
		await set.close();
		for (const chat of [1, 2]) Bun.spawnSync([...runtime.cli, ...runtime.remove(isolateName(channel, chat))]);
		await rm(root, { recursive: true, force: true });
	}
}, 600_000);

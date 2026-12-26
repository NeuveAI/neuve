import { expect, onTestFinished, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { hostBudget } from "../../../packages/harness/src/budget/local";
import { acquireAgent } from "../../../packages/harness/src/budget/pool";

import { bringIn } from "../src/arrivals";
import { isolateName, isolates, teardown, teardownChannel, type TeardownOptions } from "../src/isolate";
import { isolateRuntime } from "../src/isolate-runtime";
import * as runtimes from "../src/isolate-runtime";
import { StorageRefusal } from "../src/vm-disks";
import { confirmClose, recordClose } from "../src/worker-close";
import { isInactive } from "../src/protocol";

const guest = { name: isolateName("channel", 1), memory: "8G", channel: "channel", chat: 1, image: "image", mounts: [] };

test("archive eligibility starts after six idle hours and never includes a running turn", () => {
	const active = Date.now();
	const channel = { created: active - 1, active };
	const cutoff = active + 6 * 60 * 60_000;
	expect(isInactive(channel, cutoff)).toBe(false);
	expect(isInactive(channel, cutoff + 1)).toBe(true);
	expect(isInactive({ ...channel, busy: true }, cutoff + 1)).toBe(false);
});

// A stale chat folder must never select another checkout for export, even through a symlink.
test("hosted clones admit only the assigned checkout and the chat's own work lane", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "neuve-sources-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const project = join(root, "project");
	const other = join(root, "other");
	const lanes = { lanes: join(root, "lanes"), name: "channel" };
	const lane = join(lanes.lanes, "chat-1");
	await mkdir(join(project, ".git"), { recursive: true });
	await mkdir(join(other, ".git"), { recursive: true });
	await mkdir(lanes.lanes);
	let admitted = 0;
	const set = isolates({
		root, project, lanes, channel: "channel", container: { root, acceleration: "kvm" }, log() {},
		async admit() { admitted++; throw new Error("Stop before VM boot"); },
		neuve: {
			command: [], admit: async () => undefined, reviews: () => [],
			async lane(chat, cwd) {
				if (chat === 1 && cwd === lane) return { branch: "channel/chat-1", base: undefined, refs: { head: "" } };
			},
		},
	});
	const tryClone = async (cwd: string, chat = 1) =>
		expect((await set.env(cwd, chat).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
	await tryClone(other);
	await tryClone(lane, 2);
	await tryClone(lanes.lanes + "/..");
	expect(admitted).toBe(0);
	await tryClone(project);
	await tryClone(lane);
	expect(admitted).toBe(2);
	await symlink(other, lane);
	await tryClone(lane);
	await rm(project, { recursive: true });
	await symlink(other, project);
	await tryClone(project);
	expect(admitted).toBe(2);
});

// A pod without the device must fail before it can delegate anything to a host process.
test("the hosted KVM runtime never consults a Docker socket or retries a failed VM on another runtime", async () => {
	const root = "/state/hosted workspace";
	const runtime = isolateRuntime({ root, acceleration: "kvm" });
	expect(runtime.cli).toEqual(["/usr/bin/python3", "-I", "/opt/neuve/guest/guest.py", root, "kvm"]);
	const { name } = guest;
	const calls: string[][] = [];
	await expect(runtime.create(root, guest, async args => {
		calls.push(args);
		if (args[0] === "start") throw new Error("KVM unavailable");
		return "";
	})).rejects.toThrow("KVM unavailable");
	expect(calls.map(args => args[0])).toEqual(["create", "start", "remove"]);
	const missing = (stderr: string) => runtime.state(name, "channel", 1, async () => ({ code: 1, stdout: "", stderr }));
	expect(await missing("Guest not found")).toBe("missing");
	await expect(missing("KVM device not found")).rejects.toThrow("KVM device not found");
});

test.each(["pid", "machine.json"])("a damaged KVM %s blocks its own chat without preventing recovery", async file => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guest-recovery-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const project = join(root, "project");
	await mkdir(join(project, ".git"), { recursive: true });
	const container = { root, acceleration: "kvm" as const };
	const runtime = isolateRuntime(container);
	runtime.cli.splice(0, 3, "python3", "-I", join(import.meta.dir, "../guest/guest.py"));
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const channel = "channel";
	const broken = join(root, "guests", guest.name);
	for (const chat of [1, 2]) {
		const name = isolateName(channel, chat);
		const path = join(root, "guests", name);
		await mkdir(path, { recursive: true });
		await writeFile(join(path, "machine.json"), JSON.stringify({ ...guest, name, chat, user: "agent" }));
		await writeFile(join(path, "disk.qcow2"), "only draft");
	}
	await writeFile(join(broken, file), file === "pid" ? "" : '{"chat":');
	const events: string[] = [];
	const set = isolates({ root, project, channel, container, log: (_, event) => { events.push(event); } });
	await set.recover();
	expect(events).toContain("isolate.recover.unavailable");
	const healthy = await runtime.state(isolateName(channel, 2), channel, 2, async argv => {
		const result = Bun.spawnSync(argv);
		return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
	});
	expect(healthy).toBe("stopped");
	const call = await set.env(project, 1).exec("false", {}, BACKGROUND_CONTEXT);
	expect(call.ok).toBe(false);
	if (!call.ok) expect(call.error.message).toMatch(/sandbox.*nothing ran.*disk.*operator/i);
	await expect(set.close()).rejects.toThrow(/chat 1/i);
	expect(await readFile(join(broken, "disk.qcow2"), "utf8")).toBe("only draft");
});

test.each(["verification", "idle", "close", "creation", "creation then idle", "boot", "boot then idle", "budget", "budget then idle"])("a confirmed forced KVM stop at %s releases the place and fails the close receipt", async stage => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guest-place-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, ".git"));
	const container = { root, acceleration: "kvm" as const };
	const runtime = isolateRuntime(container);
	const budget = stage.startsWith("budget");
	const creating = budget || stage.startsWith("creation");
	if (stage === "budget then idle") {
		// A clone list from a previous disk does not prove that the replacement passed admission.
		await mkdir(join(root, "clones"));
		await writeFile(join(root, "clones", guest.name), root);
	}
	let inspected = false;
	runtime.state = async () => {
		if (stage === "boot then idle" && inspected) throw new Error("Cannot verify the guest exited");
		inspected = true;
		return creating ? "missing" : stage.startsWith("boot") ? "stopped" : "running";
	};
	runtime.verify = async () => { if (!budget) throw new Error("Guest kernel verification failed"); };
	const forced = "echo 'forced' >&2; exit 4";
	const immediate = ["verification", "creation", "boot", "budget"].includes(stage);
	const stop = immediate ? forced : "exit 1";
	runtime.cli = ["sh", "-c", creating ? 'case "$0" in create|start) exit 0 ;; esac; ' + stop : stop];
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const events: string[] = [];
	const grant = await open("/dev/null", "r");
	onTestFinished(() => grant.close());
	let releases = 0;
	let refusal: unknown;
	const set = isolates({ root, project: root, channel: "channel", container,
		async checkStorage(created) { if (budget && created) throw new StorageRefusal("Storage budget exceeded"); },
		log: (_, event, fields) => {
			events.push(event);
			if (event === "isolate.unavailable") refusal = fields?.message;
		},
		async admit() { return { descriptor: grant.fd, release() { releases++; } }; },
	});
	expect((await set.env(root, 1).exec("false", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
	if (budget) expect(refusal).toContain("Storage budget exceeded");
	else expect(refusal).toContain(stage.startsWith("boot") ? "Sandbox launch failed" : "Guest kernel verification failed");
	if (stage === "boot") expect(refusal).toContain("forced");
	expect(releases).toBe(immediate ? 1 : 0);
	if (stage === "budget then idle") {
		expect(events).toContain("isolate.kept");
		runtime.state = async () => "running";
		runtime.verify = async () => { throw new Error("Tried to attach a refused guest"); };
		const retry = await set.env(root, 1).exec("false", {}, BACKGROUND_CONTEXT);
		if (retry.ok) throw new Error("An over-budget guest ran a command");
		expect(retry.error.message).toContain("Storage budget exceeded");
		expect(releases).toBe(0);
	}
	runtime.cli[2] = forced;
	if (stage.endsWith("idle")) {
		runtime.state = async () => "running";
		await set.idle(1);
		expect(releases).toBe(1);
	}
	if (stage !== "close") runtime.state = async () => "stopped";
	const errors: unknown[] = [];
	await set.close(2_000).catch(error => { errors.push(error); });
	recordClose(root, errors);
	expect(() => confirmClose(root, process.pid)).toThrow(/forced.*chat 1/i);
	expect(events).toContain("isolate.stop.forced");
	expect(releases).toBe(1);
});

test.each(["kept", "verification", "remove", "start", "normal", "unconfirmed", "unconfirmed start", "standalone", "standalone launch", "standalone unconfirmed", "standalone concurrent unconfirmed inspection", "standalone unconfirmed retry"])("KVM teardown accounts for the guest and its place on %s", async stage => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guest-teardown-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const grant = await open(join(root, "grant"), "w+");
	onTestFinished(() => grant.close());
	const state = join(root, "state");
	await writeFile(state, "stopped");
	const list = join(root, "clones", guest.name);
	if (stage === "remove") {
		await mkdir(join(root, "clones"));
		await writeFile(list, "");
	}
	const container = { root, acceleration: "kvm" as const };
	const runtime = isolateRuntime(container);
	let unreadable = stage.endsWith("inspection") || stage.endsWith("retry");
	runtime.state = async () => {
		const value = await readFile(state, "utf8");
		if (unreadable && value === "running") throw new Error("Cannot inspect guest");
		return value;
	};
	runtime.verify = async () => {
		if (stage === "standalone concurrent unconfirmed inspection") await Bun.sleep(20);
		if (stage === "verification" || stage.startsWith("standalone")) throw new Error("Guest kernel verification failed");
	};
	runtime.cli = ["sh", "-ec", [
		'if [ "$3" = start ] && [ "$2" = "standalone launch" ]; then echo "no VM started" >&2; exit 1; fi',
		'if [ "$3" = start ]; then printf running > "$1"; case "$2" in *start) ;; *) exit 0 ;; esac; fi',
		'if [ "$3" = wait ] && [ "$2" = "standalone unconfirmed" ]; then printf stopped > "$1"; exit 0; fi',
		'case "$2" in *unconfirmed*) echo "cannot confirm exit" >&2; exit 1 ;; esac',
		'printf stopped > "$1"',
		'[ "$2" = normal ] && exit 0',
		'echo "forced $3" >&2; exit 4',
	].join("\n"), "controller", state, stage];
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const events: string[] = [];
	let releases = 0;
	const released = Promise.withResolvers<string>();
	const waitFailed = Promise.withResolvers<void>();
	const releasesAtAdmission: number[] = [];
	const options: TeardownOptions = { root, project: root, channel: guest.channel, chat: guest.chat, container,
		log: (_, event) => {
			events.push(event);
			if (event === "isolate.stop.wait.failed") waitFailed.resolve();
		},
		async admit() {
			releasesAtAdmission.push(releases);
			return { descriptor: grant.fd, release() {
				releases++;
				if (stage === "standalone unconfirmed" || stage.endsWith("retry")) released.resolve(readFile(state, "utf8"));
			} };
		},
	};
	if (stage === "standalone launch") {
		await expect(teardown(options)).rejects.toThrow("no VM started");
		expect(await readFile(state, "utf8")).toBe("stopped");
		expect(releases).toBe(1);
		return;
	}
	if (stage.startsWith("standalone")) {
		const first = teardown(options).then(() => undefined, error => error);
		const second = stage === "standalone concurrent unconfirmed inspection"
			? teardown(options).then(() => undefined, error => error)
			: undefined;
		const failures = await Promise.all(second ? [first, second] : [first]);
		for (const failure of failures) expect(String(failure)).toContain("Guest kernel verification failed");
		expect(releasesAtAdmission).toEqual([0]);
		expect(events).toContain(stage === "standalone" ? "isolate.stop.forced" : "isolate.stop.failed");
		if (unreadable) {
			await waitFailed.promise;
			expect(releases).toBe(0);
			unreadable = false;
			if (stage.endsWith("retry")) {
				runtime.cli[5] = "standalone unconfirmed";
				await expect(teardown(options)).rejects.toThrow("Guest kernel verification failed");
				expect(await released.promise).toBe("stopped");
				expect(releasesAtAdmission).toEqual([0]);
				expect(releases).toBe(1);
				return;
			}
			await writeFile(state, "stopped");
			runtime.cli[5] = "normal";
			runtime.verify = async () => {};
			expect((await teardown(options)).kept).toContain("no list");
			expect(releasesAtAdmission).toEqual([0, 1]);
			expect(releases).toBe(2);
			return;
		}
		if (stage === "standalone unconfirmed") expect(await released.promise).toBe("stopped");
		expect(releases).toBe(1);
		return;
	}
	const set = isolates({ ...options, door: { async arrived() {} } });
	const unknown = stage.startsWith("unconfirmed");
	const forced = stage !== "normal" && !unknown;
	const result = set.teardown(guest.chat);
	if (unknown) await expect(result).rejects.toThrow("cannot confirm exit");
	else if (stage === "verification") await expect(result).rejects.toThrow("Guest kernel verification failed");
	else if (stage === "start") await expect(result).rejects.toThrow("forced start");
	else if (stage === "remove") {
		await expect(result).rejects.toThrow("forced remove");
		expect(await readFile(list, "utf8")).toBe("");
	} else expect((await result).kept).toContain("no list");
	expect(releases).toBe(unknown ? 0 : 1);
	expect(events.filter(event => event === "isolate.stop.forced")).toHaveLength(forced ? 1 : 0);
	expect(events).not.toContain("isolate.torn.down");
	const retry = stage === "unconfirmed start" || stage === "verification";
	if (retry) {
		runtime.cli[5] = "normal";
		runtime.verify = async () => {};
		expect((await set.teardown(guest.chat)).kept).toContain("no list");
		expect(releases).toBe(2);
	}
	const errors: unknown[] = [];
	await set.close(2_000).catch(error => { errors.push(error); });
	recordClose(root, errors);
	const confirm = () => confirmClose(root, process.pid);
	if (forced) expect(confirm).toThrow(/forced.*chat 1/i);
	else if (stage === "unconfirmed") expect(confirm).toThrow(/could not confirm/i);
	else confirm();
	expect(releases).toBe(stage === "unconfirmed" ? 0 : retry ? 2 : 1);
});

test("recovery continues after a confirmed forced stop but still reports it on close", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guest-resume-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const channel = "channel";
	const container = { root, acceleration: "kvm" as const };
	const runtime = isolateRuntime(container);
	runtime.list = async () => [1, 2].map(chat => ({
		configuration: { id: isolateName(channel, chat), labels: { "neuve.channel": channel, "neuve.chat": String(chat) } },
		status: { state: "running" },
	}));
	runtime.cli = ["sh", "-c", 'case "$3" in *-1) exit 4 ;; *-2) exit 0 ;; *) exit 1 ;; esac'];
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const events: string[] = [];
	const set = isolates({ root, project: root, channel, container, log: (_, event, fields) => { events.push(event + ":" + fields?.chat); } });
	await set.recover();
	expect(events).toEqual(["isolate.stop.forced:1", "isolate.recovered:2"]);
	await expect(set.close(2_000)).rejects.toThrow(/forced.*chat 1/i);
	runtime.cli[2] = "exit 1";
	const next = isolates({ root, project: root, channel, container, log() {} });
	await expect(next.recover()).rejects.toThrow();
	await next.close(2_000);
});

test.each(["refused", "timed out"])("a KVM stop that %s cannot produce a clean worker receipt", async outcome => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guest-close-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const container = { root, acceleration: "kvm" as const };
	const runtime = isolateRuntime(container);
	runtime.state = async () => "running";
	runtime.cli = ["sh", "-c", outcome === "refused" ? "exit 1" : "exec sleep 2"];
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const events: string[] = [];
	const set = isolates({ root, project: root, channel: "channel", container, log: (_, event) => { events.push(event); } });
	set.env(root, 1);
	const errors: unknown[] = [];
	await set.close(outcome === "refused" ? 10_000 : 100).catch(error => { errors.push(error); });
	recordClose(root, errors);
	expect(() => confirmClose(root, process.pid)).toThrow(/chat 1.*sandbox disk/i);
	expect(events).toContain("isolate.stop.failed");
	if (outcome === "timed out") expect(events).toContain("isolate.cut");
});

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
});

test("a disappearing Docker guest doesn't hide its peers or mask another lookup failure", async () => {
	const runtime = isolateRuntime("docker");
	const name = isolateName("channel", 1);
	const gone = isolateName("other", 2);
	const list = (failure: string) => runtime.list(async args => {
		if (args[0] === "ps") return [name, gone].join("\n");
		if (args.includes(gone)) throw new Error(failure);
		expect(args.at(-1)).toBe(name);
		return JSON.stringify({ name: "/" + name, runtime: "kata", labels: { "neuve.channel": "channel", "neuve.chat": "1" }, state: "exited" });
	});
	const missing = "Error response from daemon: No such container: ";
	const remaining = await list(missing + gone);
	expect(remaining.map(vm => vm.configuration.id)).toEqual([name]);
	expect(await list(missing + gone + "\n" + missing + name)).toEqual([]);
	await expect(list(missing + gone + "\npermission denied")).rejects.toThrow("permission denied");
	await expect(list("No such container: unknown")).rejects.toThrow("unknown");
	await expect(list("permission denied")).rejects.toThrow("permission denied");
});

test("Apple inspection refuses a matching name owned by a different channel", async () => {
	const name = isolateName("channel", 1);
	const other = { id: name, labels: { "neuve.channel": "other", "neuve.chat": "1" } };
	await expect(isolateRuntime("container").state(name, "channel", 1, async () => ({
		code: 0, stdout: JSON.stringify([{ configuration: other, status: { state: "running" } }]), stderr: "",
	}))).rejects.toThrow("labels");
});

test("a failed Kata start removes only its newly created guest and a name collision removes nothing", async () => {
	const runtime = isolateRuntime("docker");
	const id = "b".repeat(64);
	const calls: string[][] = [];
	const create = (collision: boolean) => runtime.create("/isolates", guest, async args => {
		calls.push(args);
		if (args.includes("create")) {
			if (collision) throw new Error("name in use");
			return id;
		}
		if (args[0] === "start") throw new Error("boot failed");
		return "";
	});
	await expect(create(false)).rejects.toThrow("boot failed");
	expect(calls[0]!.slice(0, 4)).toEqual(["--config", "/isolates/docker", "create", "--runtime=kata"]);
	expect(calls[0]).toContain("--pull=never");
	expect(calls.slice(1)).toEqual([["start", id], ["rm", "--force", id]]);
	calls.length = 0;
	await expect(create(true)).rejects.toThrow("name in use");
	expect(calls).toHaveLength(1);
});

test.skipIf(process.platform !== "linux")("a new guest with a shared or missing kernel boot ID is rejected and removed", async () => {
	const runtime = isolateRuntime("docker");
	const id = "c".repeat(64);
	const host = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
	for (const boot of [host, ""]) {
		const calls: string[][] = [];
		const create = runtime.create("/isolates", guest, async args => {
			calls.push(args);
			if (args.includes("create")) return id;
			return args[0] === "exec" ? boot : "";
		});
		await expect(create).rejects.toThrow("sandbox with its own kernel");
		expect(calls.at(-1)).toEqual(["rm", "--force", id]);
	}
});

// A stand-in cannot prove a separate kernel, read-only host mounts or a clone surviving a cold boot.
test.skipIf(process.env.NEUVE_TEST_MICROVM !== "1")("real chat VMs keep separate clones, deliver commits and preserve project and submodule drafts", async () => {
	const phase = process.env.NEUVE_TEST_CONTROLLER;
	const volume = process.env.NEUVE_TEST_VOLUME?.slice(0, 12);
	if (phase && !/^[a-f0-9]{12}$/.test(volume ?? "")) throw new Error("Missing disposable test volume");
	const root = phase ? `/var/tmp/neuve-vm-${volume}` : await realpath(await mkdtemp(join(tmpdir(), "neuve-vm-")));
	const skills = join(root, "..", "skills");
	if (phase === "initial") {
		await mkdir(root, { mode: 0o700 });
		await mkdir(skills, { mode: 0o700 });
		await writeFile(join(skills, "sample"), "installed", { mode: 0o600 });
	}
	const project = join(root, "project with spaces");
	const channel = phase ? "controller-replacement" : randomUUID();
	const store = join(root, "Neuve VMs-test");
	const container = process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm" ? { root, acceleration: "kvm" as const, store } : undefined;
	if (container && phase !== "replacement") await mkdir(store, { mode: 0o700 });
	const runtime = isolateRuntime(container);
	if (container) expect(Bun.spawnSync([...runtime.cli, "check"]).success).toBe(true);
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", "-C", project, ...args]);
		if (!result.success) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	const directory = join(root, "budget");
	const workerCommand = [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/guest-worker.ts"), root, project, channel, store];
	// Allow one bounded boot (130s), the probe and the 45s admission check.
	const workerTimeout = 3 * 60_000;
	const previous = process.env.NEUVE_BUDGET_DIRECTORY;
	const engine = container && await hostBudget({ directory, threads: 2 });
	if (container) {
		if (!engine) throw new Error("Could not start the disposable agent pool");
		process.env.NEUVE_BUDGET_DIRECTORY = directory;
	}
	// A cold start and an archive both wait for admission before launching the guest.
	const admit = async (input: Parameters<typeof acquireAgent>[0]) => {
		const started = performance.now();
		console.info("Requesting an agent place");
		const place = await acquireAgent({ ...input, onQueued: () => console.info("Waiting for a free agent place") });
		console.info("Received an agent place", { ms: Math.round(performance.now() - started) });
		return place;
	};
	const options = { root, project, channel, container, ...(container ? { admit } : {}),
		shared: phase ? [{ source: skills, target: skills }] : [], log: console.info, door: {
		async arrived(arrival: Parameters<typeof bringIn>[2]) { await bringIn(project, channel, arrival); },
	} };
	// A lost PID file must not hide a running VM. Inspect only the disposable controller's processes.
	const checkGuests = async (count: number) => {
		if (!engine) return;
		expect((await engine.scheduler.observe()).agentHeld).toBe(count);
		if (!phase) return;
		const ps = Bun.spawnSync(["ps", "-eo", "state=,comm="]);
		expect(ps.success).toBe(true);
		expect(ps.stdout.toString().split("\n").filter(line => /^[^Z]\s+qemu-system/.test(line.trim()))).toHaveLength(count);
	};
	let set = isolates(options);
	const exec = async (chat: number, shell: string) => {
		let output = "";
		const result = await set.env(project, chat).exec(shell, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		return output.trim();
	};
	const state = (chat: number) => runtime.state(isolateName(channel, chat), channel, chat, async argv => {
		const result = Bun.spawnSync(argv);
		return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
	});
	// Bun skips a timed-out test's finally block. Leave no guest running even if the last boot stalls.
	let keepDisk = false;
	onTestFinished(async () => {
		await set.close();
		try {
			if (keepDisk) return;
			for (const chat of [1, 2]) {
				if (await state(chat) === "missing") continue;
				const removed = Bun.spawnSync([...runtime.cli, ...runtime.remove(isolateName(channel, chat))]);
				if (!removed.success) throw new Error(removed.stderr.toString());
			}
		} finally {
			await engine?.close();
			if (previous === undefined) delete process.env.NEUVE_BUDGET_DIRECTORY;
			else process.env.NEUVE_BUDGET_DIRECTORY = previous;
			if (!phase) await rm(root, { recursive: true, force: true });
		}
	}, 120_000);
	if (phase === "replacement") {
		await set.recover();
		expect(await state(1)).toBe("stopped");
		const expected = git("rev-parse", set.work(1, project) + ":draft.bin");
		const [previous, recovered] = (await exec(1, 'cat "$HOME/controller" && git hash-object draft.bin')).split("\n");
		expect(previous).toMatch(/^[a-f0-9]{12}$/);
		expect(previous).not.toBe(hostname());
		expect(recovered).toBe(expected);
		console.info("Recovered the guest disk and draft on a different controller", { previous, current: hostname() });
		await set.idle(1);
		expect(await teardownChannel(options)).toEqual(new Map());
		expect(await state(1)).toBe("missing");
		await checkGuests(0);
		return;
	}
	await mkdir(project);
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Agent");
	git("config", "user.email", "agent@isolate.invalid");
	// Linux bind mounts retain the host uid, so a real guest must trust the nested submodule mirror too.
	const upstream = join(root, "upstream");
	git("init", "-q", "-b", "main", upstream);
	git("-C", upstream, "-c", "user.name=Agent", "-c", "user.email=agent@isolate.invalid", "commit", "-q", "--allow-empty", "-m", "library");
	git("-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "deps/lib");
	git("commit", "-qm", "base");
	const boot = "cat /proc/sys/kernel/random/boot_id";
	const [first, linked] = (await exec(1, boot + " && git -C deps/lib rev-parse HEAD")).split("\n");
	expect(first).toMatch(/^[a-f0-9-]{36}$/);
	expect(linked).toBe(git("rev-parse", "HEAD:deps/lib"));
	if (container) {
		expect((await stat(join(store, "guests", isolateName(channel, 1), "disk.qcow2"))).blocks).toBeGreaterThan(0);
		// The regular clone exercises a nonstandard folder with spaces. Check the service's paths too.
		await exec(1, [
			'test "$(id -u)" = 33 && test "$(id -g)" = 33 && test -w "$HOME"',
			"grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status && grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status",
			"test ! -r /run/host && test ! -w /sbin/neuve-init && test ! -w /usr/local/bin",
			"test -x /usr/local/bin/neuve && codex exec-server --help >/dev/null",
			"git clone -q --shared --no-checkout /neuve/mirror /state/project",
			"mkdir -p /state/.local/state/neuve/workspace/worktrees/neuve-hosted-lanes/one",
			"! mv /state/.local /state/redirected 2>/dev/null",
			...(phase ? ['test "$(cat /var/tmp/skills/sample)" = installed && ! touch /var/tmp/skills/probe 2>/dev/null'] : []),
		].join(" && "));
		console.info("Verified unprivileged guest commands, tools and workspace paths");
	}
	await exec(1, "test ! -w /neuve/mirror && test ! -w /neuve/server && echo saved > note && git add note && git commit -qm saved && echo draft > next && echo inner > deps/lib/work");
	expect(git("show", set.ref(1, project) + ":note")).toBe("saved");
	expect(git("status", "--porcelain", "--ignore-submodules=none")).toBe("");
	// Random data stays above the pilot's 16 MiB checkpoint ceiling even after Git compression.
	const large = container && await exec(1, "dd if=/dev/urandom of=draft.bin bs=1M count=17 status=none && git hash-object draft.bin");
	if (container) expect(git("rev-parse", set.work(1, project) + ":draft.bin")).toBe(large);
	const secret = container && git("rev-parse", set.work(1, project));
	if (!container) await set.idle(1);
	const clean = "test ! -e note && test ! -e next && test ! -e deps/lib/work && ";
	let second: string;
	if (engine) {
		const probe = clean + [
			`! git cat-file -e ${secret} 2>/dev/null`,
			"! touch /neuve/mirror/probe 2>/dev/null && ! touch /neuve/server/probe 2>/dev/null",
			`awk '$3 == "9p" { n++; if ($4 !~ /^ro,/) exit 1 } END { if (n != 2) exit 1 }' /proc/mounts`,
			'test "$(ls /sys/class/net)" = lo && routes="$(/bin/busybox ip route show)" && test -z "$routes"',
			"test ! -e /run/secrets/kubernetes.io/serviceaccount && test ! -e /dev/kvm",
			"test ! -e /run/docker.sock && test ! -e /run/containerd/containerd.sock",
			"! env | grep -Eq '^(KUBERNETES_|NEUVE_CONTROLLER_TOKEN=|NEUVE_BUDGET_DIRECTORY=)'",
			'echo durable > "$HOME/recovery" && sync', boot,
		].join(" && ");
		const ready = Promise.withResolvers<string>();
		const worker = Bun.spawn([...workerCommand, probe], {
			env: { ...process.env, NEUVE_BUDGET_DIRECTORY: directory, NEUVE_CONTROLLER_TOKEN: "private-test-value" },
			timeout: workerTimeout, stdin: "pipe", stdout: "inherit", stderr: "inherit", ipc(message) { ready.resolve(String(message)); },
		});
		try {
			second = await Promise.race([ready.promise, worker.exited.then(code => { throw new Error(`Worker exited early: ${code}`); })]);
			expect((await engine.scheduler.capacity()).agentCap).toBe(2);
			await checkGuests(2);
			const queued = Promise.withResolvers<void>();
			const waiting = acquireAgent({ folder: project, command: "next guest", signal: AbortSignal.timeout(45_000), onQueued: queued.resolve });
			await Promise.race([queued.promise, waiting.then(() => { throw new Error("Third agent started early"); })]);
			worker.kill("SIGKILL");
			await worker.exited;
			expect(worker.signalCode).toBe("SIGKILL");
			// A grant held only by the worker would become available while its VM was still running.
			const next = await waiting;
			try { expect(await state(2)).toBe("stopped"); }
			finally { await next?.release(); }
		} finally {
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			await worker.exited;
		}
		expect(await exec(2, 'cat "$HOME/recovery"')).toBe("durable");
	} else second = await exec(2, clean + boot);
	expect(second).toMatch(/^[a-f0-9-]{36}$/);
	expect(second).not.toBe(first);
	await set.idle(2);
	if (container) {
		await set.idle(1);
		expect(await state(1)).toBe("stopped");
		await checkGuests(0);
		console.info("Both guests stopped and returned their places");
		await set.close();
		set = isolates(options);
		await set.recover();
		console.info("Recovered the inventory, starting the saved guest");
	}
	const [resumed, draft, inner] = (await exec(1, boot + " && cat next deps/lib/work")).split("\n");
	expect(resumed).toMatch(/^[a-f0-9-]{36}$/);
	expect(resumed).not.toBe(first);
	expect(draft).toBe("draft");
	expect(inner).toBe("inner");
	if (container) expect(await exec(1, "git hash-object draft.bin")).toBe(large);
	await set.idle(1);
	if (!container) {
		// A failed final send drops the project copy. The mirror cannot account for the edit in deps/lib.
		const work = set.work(1, project);
		git("update-ref", "-d", work, git("rev-parse", work));
		expect((await teardown({ ...options, chat: 1, absent: true, left: true })).kept).toContain("submodule");
	}
	if (container) {
		// Interrupt between publishing the submodule and its parent. A fresh worker must finish the same save.
		await set.close();
		const saving = Bun.spawn([...workerCommand, "save"], {
			env: { ...process.env, NEUVE_BUDGET_DIRECTORY: directory },
			timeout: workerTimeout, stdin: "ignore", stdout: "inherit", stderr: "inherit",
		});
		await saving.exited;
		expect(saving.signalCode).toBe("SIGKILL");
		expect(git("-C", "deps/lib", "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots/")).toContain("refs/neuve/snapshots/");
		expect(git("for-each-ref", "refs/neuve/snapshots/")).toBe("");
		console.info("Interrupted a save after the submodule snapshot");
		set = isolates(options);
		await set.recover();
	}
	expect(await teardownChannel(options)).toEqual(new Map());
	const snapshots = git("for-each-ref", "--format=%(refname)", "refs/neuve/snapshots/").split("\n");
	expect(snapshots).toHaveLength(1);
	expect(git("show", snapshots[0] + ":next")).toBe("draft");
	const saved = git("rev-parse", snapshots[0] + ":deps/lib");
	expect(git("-C", "deps/lib", "show", saved + ":work")).toBe("inner");
	for (const chat of [1, 2]) expect(await state(chat)).toBe("missing");
	await checkGuests(0);
	if (container) {
		expect(git("rev-parse", snapshots[0] + ":draft.bin")).toBe(large);
		await set.close();
		set = isolates(options);
		expect(await exec(1, "git hash-object draft.bin")).toBe(large);
		if (phase === "initial") {
			expect(hostname()).toMatch(/^[a-f0-9]{12}$/);
			await exec(1, `echo ${hostname()} > "$HOME/controller" && sync`);
			await set.idle(1);
			keepDisk = true;
			return;
		}
		await set.idle(1);
		expect(await teardownChannel(options)).toEqual(new Map());
		expect(await state(1)).toBe("missing");
	}
	// Two new guests, one resume and two snapshot boots can take over ten minutes under nested KVM.
}, 15 * 60_000);

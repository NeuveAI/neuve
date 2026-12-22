import "./fixtures/memory-secrets";
import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acquireAgent } from "../../../packages/harness/src/budget/pool";

import { bringIn } from "../src/arrivals";
import * as catalog from "../src/catalog";
import { configure } from "../src/host-config";
import { isolateName, isolates } from "../src/isolate";
import { isolateRuntime } from "../src/isolate-runtime";
import { cleanupVms } from "../src/manage";
import { HostRequestSchema } from "../src/parse";
import { saveVmPreferences } from "../src/preferences";
import { appleDisk, checkStore, discardGuest, guestFolder, kataVolumes, stageAppleDisk, storeLabel } from "../src/vm-disks";
import { channelContainer, checkVmStorage, configureVm, vmStorage } from "../src/vm-storage";
import { testTemporaryDirectory } from "./fixtures/temporary";

async function setup(live = false) {
	const hosted = live && process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm";
	const root = await realpath(await mkdtemp(join(testTemporaryDirectory(), "vm-")));
	if (!live) onTestFinished(() => rm(root, { force: true, recursive: true }));
	const home = join(root, "home"), project = join(root, "checkout"), lanes = join(root, "lanes");
	const state = join(home, "isolates"), bin = join(root, "bin");
	for (const dir of [state, project, lanes, bin]) await mkdir(dir, { recursive: true });
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", "-C", project, ...args]);
		if (!result.success) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	git("init", "--quiet", "-b", "main");
	git("config", "user.name", "Operator");
	git("config", "user.email", "operator@test.invalid");
	git("commit", "--allow-empty", "-qm", "base");
	const start = (available = true) => {
		configure({
			home, lanes, ...(available ? { isolates: state } : {}), user: "owner", port: 0,
			...(hosted ? { hosted, guestRuntime: "kvm" } : {}),
			environment: { HOME: root, PATH: live ? process.env.PATH : `${bin}:/bin:/usr/bin` }, worker: [process.execPath],
		});
		catalog.bind({ home, user: "owner", local: true, ...(hosted ? { hostedProject: project } : {}) });
	};
	start();
	return { root, project, home, lanes, state, bin, start, git, hosted };
}

test("only new channels and forks follow the operator's saved mode and storage", async () => {
	const { home, project, start, lanes, root } = await setup();
	const before = catalog.create(project);
	expect(before.isolated).toBe(true);
	await configureVm({ op: "vm-configure", enabled: false, budgetBytes: 512 });
	start();
	const plain = catalog.create(project);
	expect(plain.isolated).toBeUndefined();
	expect(catalog.fork(before, undefined).isolated).toBeUndefined();
	expect(catalog.read(before.id).isolated).toBe(true);
	for (const folder of [project, home, lanes, "relative", join(root, "missing")]) {
		await expect(configureVm({ op: "vm-configure", folder })).rejects.toThrow();
	}
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	await configureVm({ op: "vm-configure", enabled: true });
	const next = catalog.create(project);
	expect(next.vmStore).toBe(store);
	expect(catalog.fork(plain, undefined).vmStore).toBe(store);
	await configureVm({ op: "vm-configure", folder: null, budgetBytes: null });
	expect(catalog.read(next.id).vmStore).toBe(store);
	expect(catalog.create(project).vmStore).toBeUndefined();
	expect(catalog.read(plain.id).isolated).toBeUndefined();
	start(false);
	expect(await vmStorage()).toMatchObject({ enabled: true, available: false, bytes: null, budgetBytes: null });
	expect(() => catalog.create(project)).toThrow("runtime is unavailable");
	await configureVm({ op: "vm-configure", enabled: false });
	await expect(configureVm({ op: "vm-configure", enabled: true })).rejects.toThrow("No microVM runtime");
	expect(catalog.create(project).isolated).toBeUndefined();
	await rename(store, join(root, "other"));
	await expect(checkStore(store)).rejects.toThrow("unavailable");
	saveVmPreferences({ store });
	expect(await vmStorage()).toMatchObject({ problem: expect.stringContaining("unavailable"), bytes: null });
	await symlink(join(root, "other"), store);
	await expect(checkStore(store)).rejects.toThrow("unavailable");
});

test("replaced Kata bind sources cannot be mounted or deleted, even inside a private store", async () => {
	const { root } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	const name = isolateName("guest", 1);
	const base = join(store, name);
	const unrelated = join(root, "unrelated");
	await mkdir(unrelated);
	await writeFile(join(unrelated, "private"), "keep");
	const mounts = await kataVolumes(store, name, "/work/lanes");
	expect(mounts).toContain(`${join(base, "lanes")}:/work/lanes:rw`);
	expect(await guestFolder(store, name, true)).toBe(base);
	await rename(join(base, "lanes"), join(base, "gone"));
	await symlink(unrelated, join(base, "lanes"));
	await expect(guestFolder(store, name, true)).rejects.toThrow("Kata storage");
	await expect(discardGuest(store, name, true)).rejects.toThrow("Kata storage");
	expect(await readFile(join(unrelated, "private"), "utf8")).toBe("keep");
});

test("the initial Apple disk counts during placement but cannot be resumed or reclaimed before the switch", async () => {
	const { root, project, bin } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	const containers = join(root, "containers");
	const disk = join(containers, name, "rootfs.ext4");
	await mkdir(dirname(disk), { recursive: true });
	await writeFile(disk, "initial disk");
	const labels = { "neuve.channel": record.id, "neuve.chat": "1", "neuve.store": storeLabel(store) };
	const list = [{ configuration: { id: name, labels }, status: { state: "stopped" } }];
	const system = JSON.stringify({ paths: { appRoot: root } });
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
list) echo '${JSON.stringify(list)}';;
system) echo '${system}';;
*) exit 1;;
esac`, { mode: 0o700 });
	{
		await using transfer = await stageAppleDisk(store, name);
		await expect(appleDisk(containers, name, store)).rejects.toThrow("does not match");
		expect((await appleDisk(containers, name, store, true)).starting).toBe(true);
		if (process.platform === "darwin") {
			const view = await vmStorage();
			expect(view).toMatchObject({ bytes: (await stat(disk)).blocks * 512, guests: [{ state: "starting" }] });
			const targets = view.guests.map(guest => guest.key);
			expect(await cleanupVms({ op: "vm-cleanup", action: "purge", targets, confirm: true })).toMatchObject({
				removed: 0, kept: [{ reason: "This guest is starting." }],
			});
			await transfer.place(async () => system);
		}
	}
	if (process.platform === "darwin") {
		expect((await vmStorage()).guests).toMatchObject([{ state: "stopped" }]);
		expect(await readFile(disk, "utf8")).toBe("initial disk");
	} else {
		await expect(stat(join(store, name))).rejects.toThrow();
		await expect(appleDisk(containers, name, store, true)).rejects.toThrow("does not match");
	}
});

test("strict gateway requests cannot supply disk paths for cleanup or bypass purge confirmation", () => {
	for (const name of ["", "  ", ".", "..", "sub/name", "../other", "a\\b", "\0", "a\nb"]) {
		expect(HostRequestSchema.safeParse({ op: "folder-create", parent: "/", name }).success).toBe(false);
	}
	for (const budgetBytes of [0, -1, 0.3, "1", Number.MAX_SAFE_INTEGER + 1]) {
		expect(HostRequestSchema.safeParse({ op: "vm-configure", budgetBytes }).success).toBe(false);
	}
	const purge = { op: "vm-cleanup", action: "purge", targets: ["a".repeat(64)] };
	for (const request of [purge, { ...purge, confirm: false }, { ...purge, confirm: true, targets: ["/"] },
		{ ...purge, confirm: true, targets: [] }, { op: "vm-configure" }, { op: "vm-configure", enabled: "yes" },
		{ op: "vm-storage", path: "/" }, { op: "folders", path: "/\0" }]) {
		expect(HostRequestSchema.safeParse(request).success).toBe(false);
	}
	expect(HostRequestSchema.safeParse({ ...purge, confirm: true }).success).toBe(true);
});

test("a budget counts owned guests once and refuses a cold start if usage is unknown", async () => {
	const { root, project, bin } = await setup();
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	const other = isolateName("other", 1);
	const labels = { "neuve.channel": record.id, "neuve.chat": "1" };
	const file = join(root, "containers", name, "rootfs.ext4");
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, "guest");
	const bytes = (await stat(file)).blocks * 512;
	const apple = [{ configuration: { id: name, labels }, status: { state: "running" } },
		{ configuration: { id: other, labels }, status: { state: "stopped" } }];
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
list) echo '${JSON.stringify(apple)}';;
system) echo '${JSON.stringify({ paths: { appRoot: root } })}';;
*) exit 1;;
esac`, { mode: 0o700 });
	const docker = { name, runtime: "kata", labels, state: "running" };
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2/$4" in
ps/*) echo '${name}'; echo '${other}';;
container/--size) echo '${JSON.stringify({ id: "guest", bytes, stopped: "" })}';;
container/--format) echo '${JSON.stringify(docker)}'; echo '${JSON.stringify({ ...docker, name: other })}';;
*) exit 1;;
esac`, { mode: 0o700 });
	const storage = await vmStorage();
	expect(storage.problem).toBeUndefined();
	expect(storage.bytes).toBe(bytes);
	expect(storage.guests).toHaveLength(1);
	const targets = storage.guests.map(({ key }) => key);
	expect(await cleanupVms({ op: "vm-cleanup", action: "prune", targets })).toMatchObject({
		removed: 0, kept: [{ reason: "This guest is running." }],
	});
	await expect(cleanupVms({ op: "vm-cleanup", action: "purge", targets })).rejects.toThrow("Confirm");
	await expect(cleanupVms({ op: "vm-cleanup", action: "purge", targets: ["a".repeat(64)], confirm: true })).rejects.toThrow("changed");
	await configureVm({ op: "vm-configure", budgetBytes: bytes });
	await expect(checkVmStorage()).rejects.toThrow("budget is full");
	await checkVmStorage(name);
	await expect(checkVmStorage(other)).rejects.toThrow("Cannot verify");
	await configureVm({ op: "vm-configure", budgetBytes: bytes + 1 });
	await checkVmStorage();
	for (const cli of ["container", "docker"]) await writeFile(join(bin, cli), "#!/bin/sh\nexit 1\n");
	await expect(checkVmStorage()).rejects.toThrow("Cannot verify");
	await configureVm({ op: "vm-configure", budgetBytes: null });
	await checkVmStorage();
});

test("overlapping starts share a scan, then measure a guest created after it began", async () => {
	const { root, project, bin } = await setup();
	const record = catalog.create(project);
	const [first, second] = [isolateName(record.id, 1), isolateName(record.id, 2)] as const;
	const rows = [first, second].map((id, i) => ({
		configuration: { id, labels: { "neuve.channel": record.id, "neuve.chat": String(i + 1) } },
		status: { state: "running" },
	}));
	for (const name of [first, second]) {
		const dir = join(root, "containers", name);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "rootfs.ext4"), "guest");
	}
	const log = join(bin, "scans");
	const lists = (one: string, both: string) => `if test -f '${log}'; then echo '${both}'; else echo '${one}'; fi; echo scan >> '${log}'`;
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
list) ${lists(JSON.stringify(rows.slice(0, 1)), JSON.stringify(rows))};;
system) echo '${JSON.stringify({ paths: { appRoot: root } })}';;
*) exit 1;;
esac`, { mode: 0o700 });
	const metadata = rows.map(({ configuration }) => JSON.stringify({ name: configuration.id, runtime: "kata", labels: configuration.labels, state: "running" }));
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2/$4" in
ps/*) ${lists(first, first + "\n" + second)};;
container/--format) echo '${metadata[0]}'; if test "$7" = '${second}'; then echo '${metadata[1]}'; fi;;
container/--size) echo '{"id":"guest","bytes":4096,"stopped":""}';;
*) exit 1;;
esac`, { mode: 0o700 });
	await configureVm({ op: "vm-configure", budgetBytes: 1024 ** 3 });
	await Promise.all([checkVmStorage(first), checkVmStorage(second)]);
	expect(await readFile(log, "utf8")).toBe("scan\nscan\n");
});

test.skipIf(!process.env.NEUVE_TEST_VM_FOLDER)("concurrent real guests share a budget and selected volume, then restore a draft after purge", async () => {
	const { root, project, state, git, hosted } = await setup(true);
	const folder = await realpath(await mkdtemp(join(process.env.NEUVE_TEST_VM_FOLDER!, "external storage ")));
	const cleanup: Array<() => Promise<void>> = [];
	onTestFinished(async () => {
		for (const stop of cleanup) await stop();
		await rm(folder, { force: true, recursive: true });
		await rm(root, { force: true, recursive: true });
	}, 120_000);
	await configureVm({ op: "vm-configure", enabled: true, folder, budgetBytes: 16 * 1024 ** 3 });
	const record = catalog.create(project, undefined, undefined, hosted ? "member" : undefined);
	const channel = record.id, name = isolateName(channel, 1);
	expect(dirname(record.vmStore!)).toBe(folder);
	const container = channelContainer(record);
	const runtime = isolateRuntime(container);
	const options = { root: state, channel, project, container, checkStorage: checkVmStorage, admit: acquireAgent, log: console.info,
		lanes: { lanes: catalog.paths(record).lanes!, name: record.prefix }, door: {
			async arrived(arrival: Parameters<typeof bringIn>[2]) { await bringIn(project, channel, arrival); },
		} };
	let set = isolates(options);
	cleanup.push(async () => {
		await set.close();
		const found = await runtime.list(async args => {
			const result = Bun.spawnSync([...runtime.cli, ...args]);
			if (!result.success) throw new Error(result.stderr.toString());
			return result.stdout.toString();
		}, channel);
		for (const chat of [1, 2]) {
			const id = isolateName(channel, chat);
			if (found.some(({ configuration }) => configuration.id === id
				&& configuration.labels["neuve.channel"] === channel && configuration.labels["neuve.chat"] === String(chat))) {
				const result = Bun.spawnSync([...runtime.cli, ...runtime.remove(id)]);
				if (!result.success) throw new Error(result.stderr.toString());
			}
		}
	});
	const exec = async (command: string, chat = 1) => {
		let output = "";
		const result = await set.env(project, chat).exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		return output.trim();
	};
	const boot = "cat /proc/sys/kernel/random/boot_id";
	const ids = await Promise.all([1, 2].map(chat => exec(chat === 1 ? "echo retained > draft && " + boot : boot, chat)
		.finally(() => set.idle(chat))));
	expect(new Set(ids).size).toBe(2);
	const pair = await vmStorage();
	expect(pair.problem).toBeUndefined();
	expect(pair.guests).toHaveLength(2);
	expect(await cleanupVms({ op: "vm-cleanup", action: "prune", targets: [pair.guests.find(g => g.chat === 2)!.key] })).toMatchObject({ removed: 1 });
	const first = await exec(boot);
	if (runtime.kata) {
		const lanes = options.lanes.lanes;
		await exec(`umask 077; mkdir -p "$HOME/.cache/packages" "${lanes}/work/.git" && echo cached > "$HOME/.cache/packages/index" && echo lane > "${lanes}/work/.git/HEAD"`);
		const data = join(record.vmStore!, name);
		expect(await readFile(join(data, "cache/packages/index"), "utf8")).toBe("cached\n");
		expect(await readFile(join(data, "lanes/work/.git/HEAD"), "utf8")).toBe("lane\n");
	}
	const used = await vmStorage();
	expect(used.problem).toBeUndefined();
	expect(used.guests).toMatchObject([{ state: "running", folder }]);
	expect(used.bytes).toBeGreaterThan(0);
	await configureVm({ op: "vm-configure", budgetBytes: 1, folder: null });
	expect(await exec(boot)).toBe(first);
	await set.idle(1);
	expect((await set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
	await configureVm({ op: "vm-configure", budgetBytes: null });
	const resumed = await exec("cat draft && " + boot);
	expect(resumed).toStartWith("retained\n");
	expect(resumed).not.toContain(first);
	await set.close();
	const preview = async () => (await vmStorage()).guests.map(guest => guest.key);
	expect((await cleanupVms({ op: "vm-cleanup", action: "prune", targets: await preview() })).kept[0]?.reason).toContain("snapshot");
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).removed).toBe(1);
	expect((await vmStorage()).guests).toHaveLength(0);
	const disk = join(record.vmStore!, hosted ? "guests" : "", name);
	await expect(stat(disk)).rejects.toThrow();
	const ref = git("for-each-ref", "--format=%(refname)", "refs/neuve/snapshots");
	expect(git("show", ref + ":draft")).toBe("retained");
	set = isolates(options);
	await configureVm({ op: "vm-configure", budgetBytes: 1 });
	expect((await set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
	expect((await vmStorage()).guests).toHaveLength(0);
	await expect(stat(disk)).rejects.toThrow();
	await configureVm({ op: "vm-configure", budgetBytes: null });
	expect(await exec("cat draft")).toBe("retained");
	await set.close();
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).removed).toBe(1);
	expect(await readFile(join(project, "draft"), "utf8").catch(() => undefined)).toBeUndefined();
}, 900_000);

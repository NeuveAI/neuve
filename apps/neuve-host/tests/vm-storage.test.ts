import "./fixtures/memory-secrets";
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acquireAgent } from "../../../packages/harness/src/budget/pool";

import { bringIn } from "../src/arrivals";
import * as catalog from "../src/catalog";
import { CONFIG_VARIABLE, configure } from "../src/host-config";
import { agentName, chatRefs, isolateName, isolates, teardownChannel } from "../src/isolate";
import { isolateRuntime } from "../src/isolate-runtime";
import * as runtimes from "../src/isolate-runtime";
import { archive, cleanupVms, remove } from "../src/manage";
import { HostRequestSchema } from "../src/parse";
import { lanePreferences, saveVmPreferences, vmPreferences } from "../src/preferences";
import { setLanePreferences } from "../src/settings";
import { appleDisk, checkStore, discardGuest, guestFolder, kataVolumes, markRemoval, pendingGuest, publishGuest, stageAppleDisk, storeLabel } from "../src/vm-disks";
import { channelContainer, checkVmStorage, configureVm, vmStorage } from "../src/vm-storage";
import { testTemporaryDirectory } from "./fixtures/temporary";

async function setup(live = false) {
	const hosted = live && process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm";
	const root = await realpath(await mkdtemp(join(testTemporaryDirectory(), "vm-")));
	if (!live) onTestFinished(() => rm(root, { force: true, recursive: true }));
	const home = join(root, "home"), project = join(root, "checkout"), lanes = join(root, "lanes");
	const state = join(home, "isolates"), bin = join(root, "bin");
	for (const dir of [state, project, lanes, bin]) await mkdir(dir, { recursive: true });
	if (!live) {
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		onTestFinished(() => { process.env.PATH = path; });
	}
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

test("a failed Git check keeps worktree and sandbox storage out of a checkout", async () => {
	const { root, project, lanes, bin } = await setup();
	const nested = join(project, "data");
	await mkdir(nested);
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	process.env.PATH = bin;
	await expect(configureVm({ op: "vm-configure", folder: nested })).rejects.toThrow("Git is unavailable");
	await expect(setLanePreferences({ lanesFolder: nested })).rejects.toThrow("Git is unavailable");
	expect(vmPreferences().store).toBe(store);
	expect(lanePreferences().lanesFolder).toBe(lanes);
});

test("only new channels and forks follow the operator's saved mode and storage", async () => {
	const { home, project, start, lanes, root } = await setup();
	start(false);
	expect(catalog.create(project)).not.toHaveProperty("unsandboxed");
	start();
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
	expect(await remove(next.id)).toBeUndefined();
	const fallen = catalog.create(project);
	expect(fallen).toMatchObject({ unsandboxed: true });
	expect(fallen).not.toHaveProperty("isolated");
	expect(catalog.fork(before, undefined)).toMatchObject({ unsandboxed: true });
	start();
	expect(catalog.create(project)).toMatchObject({ isolated: true });
	expect(catalog.create(project)).not.toHaveProperty("unsandboxed");
	start(false);
	await configureVm({ op: "vm-configure", enabled: false });
	expect(catalog.create(project)).not.toHaveProperty("unsandboxed");
	await expect(configureVm({ op: "vm-configure", enabled: true })).rejects.toThrow("No sandbox runtime");
	expect(catalog.create(project).isolated).toBeUndefined();
	await rename(store, join(root, "other"));
	await expect(checkStore(store)).rejects.toThrow("unavailable");
	saveVmPreferences({ store });
	expect(await vmStorage()).toMatchObject({ problem: expect.stringContaining("unavailable"), bytes: null });
	await symlink(join(root, "other"), store);
	await expect(checkStore(store)).rejects.toThrow("unavailable");
});

test.each([true, false])("a channel whose worker starts without the runtime is marked only if sandboxes were switched on (%s), and an archived one never is", async (enabled) => {
	const { home, project, start } = await setup();
	saveVmPreferences({ enabled: true });
	const [moved, archived] = [catalog.create(project), catalog.create(project)];
	saveVmPreferences({ enabled });
	start(false);
	await archive(archived.id, true);
	expect(catalog.read(archived.id).isolated).toBe(false);
	expect(catalog.read(archived.id)).not.toHaveProperty("unsandboxed");
	const worker = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "worker.ts"), moved.id], {
		env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ACE_HOME: home, [CONFIG_VARIABLE]: process.env[CONFIG_VARIABLE] },
		stdout: "ignore", stderr: "ignore",
	});
	try {
		while (catalog.read(moved.id).isolated !== false) await Bun.sleep(20);
		expect(catalog.read(moved.id).unsandboxed).toBe(enabled || undefined);
	} finally {
		worker.kill();
		await worker.exited;
	}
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
		const transfer = await stageAppleDisk(store, name);
		await expect(appleDisk(containers, name, store)).rejects.toThrow("does not match");
		expect((await appleDisk(containers, name, store, true)).starting).toBe(true);
		if (process.platform === "darwin") {
			expect(catalog.lock(record.id)).toBe(true);
			try {
				const view = await vmStorage();
				expect(view).toMatchObject({ bytes: (await stat(disk)).blocks * 512, guests: [{ state: "starting" }] });
				const targets = view.guests.map(guest => guest.key);
				expect(await cleanupVms({ op: "vm-cleanup", action: "purge", targets, confirm: true })).toMatchObject({
					removed: 0, kept: [{ reason: "This sandbox is starting." }],
				});
				await transfer(async () => system);
				await publishGuest(store, name);
			} finally { catalog.unlock(record.id); }
		} else await discardGuest(store, name, false);
	}
	if (process.platform === "darwin") {
		expect((await vmStorage()).guests).toMatchObject([{ state: "stopped" }]);
		expect(await readFile(disk, "utf8")).toBe("initial disk");
	} else {
		await expect(stat(join(store, name))).rejects.toThrow();
		await expect(appleDisk(containers, name, store, true)).rejects.toThrow("does not match");
	}
});

for (const failure of ["copy", "permissions", "creation"]) test.skipIf(process.platform !== "darwin")(`chat receives the storage reason for an Apple disk ${failure} failure`, async () => {
	const { root, project, bin, state } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	const base = join(store, name);
	const disk = join(root, "containers", name, "rootfs.ext4");
	await mkdir(dirname(disk), { recursive: true });
	await writeFile(disk, "initial disk");
	const labels = { "neuve.channel": record.id, "neuve.chat": "1", "neuve.store": storeLabel(store) };
	const list = [{ configuration: { id: name, labels }, status: { state: "stopped" } }];
	if (failure !== "copy") {
		await mkdir(base);
		await chmod(base, 0o755);
	}
	// The engine responds, but the destination disappears before the sparse copy.
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
image|build|stop|delete) exit 0;;
inspect) test '${failure}' != creation && test -d '${base}' && echo '${JSON.stringify(list)}' || { echo 'not found' >&2; exit 1; };;
system) echo '${JSON.stringify({ paths: { appRoot: root } })}';;
run) rmdir '${base}/.starting';;
*) exit 1;;
esac`, { mode: 0o700 });
	let diagnostic: unknown;
	const set = isolates({ root: state, project, channel: record.id, container: channelContainer(record),
		log: (_, event, fields) => { if (event === "isolate.unavailable") diagnostic = fields?.message; },
	});
	try {
		const result = await set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT);
		if (result.ok) throw new Error("The unverified guest started");
		expect(diagnostic).toContain(failure === "copy" ? "rootfs.ext4" : failure === "creation" ? "EEXIST" : "permissions");
		expect(result.error.message).toContain(failure === "copy" ? "free space" : "permissions");
		expect(result.error.message).not.toContain(root);
		expect(result.error.message).not.toContain("container system start");
		expect(await readFile(disk, "utf8")).toBe("initial disk");
	} finally { await set.close(); }
});

test.skipIf(process.platform !== "darwin")("a dead worker's initial disk can be reclaimed, but only before a clone has attached", async () => {
	const { root, project, bin, state } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	const initial = join(root, "containers", name, "rootfs.ext4");
	const labels = { "neuve.channel": record.id, "neuve.chat": "1", "neuve.store": storeLabel(store) };
	const list = [{ configuration: { id: name, labels }, status: { state: "running" } }];
	await mkdir(dirname(initial), { recursive: true });
	await mkdir(join(state, "clones"));
	const clones = join(state, "clones", name);
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
list|inspect) if test -f '${initial}'; then echo '${JSON.stringify(list)}'; else echo '[]'; fi;;
system) echo '${JSON.stringify({ paths: { appRoot: root } })}';;
delete) test "$3" = '${name}' && rm '${initial}';;
*) exit 1;;
esac`, { mode: 0o700 });
	await stageAppleDisk(store, name);
	await writeFile(initial, "only sleep has run");
	await writeFile(join(store, name, ".starting", "rootfs.ext4"), "partial");
	const view = await vmStorage();
	expect(view.guests).toMatchObject([{ channel: record.name, chat: 1, state: "stopped" }]);
	const clean = () => cleanupVms({ op: "vm-cleanup", action: "prune", targets: [view.guests[0]!.key] });
	await writeFile(clones, project);
	expect((await clean()).kept[0]?.reason).toContain("interrupted sandbox");
	expect(await readFile(initial, "utf8")).toContain("sleep");
	await rm(clones);
	expect(await clean()).toMatchObject({ removed: 1, kept: [] });
	expect((await vmStorage()).guests).toHaveLength(0);
	await expect(stat(join(store, name))).rejects.toThrow();
	await stageAppleDisk(store, name);
	await discardGuest(store, name, false);
});

async function emptyEngine(bin: string, name: string) {
	await writeFile(join(bin, "container"), `#!/bin/sh
case "$1" in
list) echo '[]';;
image) exit 0;;
inspect) echo 'not found' >&2; exit 1;;
*) exit 1;;
esac`, { mode: 0o700 });
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2/$4" in
ps/*|image/*) exit 0;;
container/--format) echo 'No such container: ${name}' >&2; exit 1;;
*) exit 1;;
esac`, { mode: 0o700 });
}

test("deleting a channel on a lost drive saves sent work before releasing its budget", async () => {
	const { root, project, bin, state, git } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const { id } = catalog.create(project);
	const name = isolateName(id, 1);
	await emptyEngine(bin, name);
	await mkdir(join(state, "clones"));
	const clone = join(state, "clones", name);
	await writeFile(clone, project);
	const refs = chatRefs(id, 1, project);
	const head = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "sent");
	git("update-ref", refs.head, head);
	await writeFile(join(store, "offline"), "only on the drive");
	await configureVm({ op: "vm-configure", folder: null, budgetBytes: 512 });
	await rename(store, store + ".offline");
	await expect(checkVmStorage()).rejects.toThrow("Cannot verify");
	await symlink(store + ".offline", store);
	await expect(remove(id)).rejects.toThrow("Could not verify");
	await rm(store);
	expect((await archive(id, true)).kept).toBeTruthy();
	expect(catalog.owns(id)).toBe(true);
	await expect(remove(id)).rejects.toThrow("working tree waits");
	expect(catalog.owns(id)).toBe(true);
	expect(await readFile(clone, "utf8")).toBe(project);
	await writeFile(join(project, "draft"), "last sent");
	git("add", "draft");
	git("update-ref", refs.work, git("commit-tree", git("write-tree"), "-p", head, "-m", "draft"));
	const notice = await remove(id);
	expect(notice).toContain(store);
	expect(notice).toContain("did not send");
	expect(catalog.owns(id)).toBe(false);
	expect(git("show", `refs/neuve/snapshots/${agentName(id, 1, project)}:draft`)).toBe("last sent");
	await expect(stat(clone)).rejects.toThrow();
	expect(await readFile(join(store + ".offline", "offline"), "utf8")).toBe("only on the drive");
	await checkVmStorage();
});

for (const missing of ["first commit", "newer commit", "draft", "commit behind an unchanged tree"]) test(`deleting a channel on a lost drive keeps a ${missing} held only in its mirror`, async () => {
	const { root, project, bin, state, git } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const { id } = catalog.create(project);
	const name = isolateName(id, 1);
	await emptyEngine(bin, name);
	await mkdir(join(state, "clones"));
	const clone = join(state, "clones", name);
	await writeFile(clone, project);
	const mirror = join(state, "mirrors", `${new Bun.CryptoHasher("sha256").update(project).digest("hex").slice(0, 16)}.git`);
	git("clone", "--bare", "--no-local", project, mirror);
	const refs = chatRefs(id, 1, project);
	if (missing !== "first commit") git("update-ref", refs.head, "HEAD");
	if (missing === "draft") git("-C", mirror, "update-ref", refs.head, "HEAD");
	const unchanged = missing === "commit behind an unchanged tree";
	const ref = missing === "draft" || unchanged ? refs.work : refs.head;
	await writeFile(join(root, "only"), "received by the host");
	const blob = git("-C", mirror, "hash-object", "-w", join(root, "only"));
	git("-C", mirror, "update-index", "--add", "--cacheinfo", `100644,${blob},only`);
	const tip = git("-C", mirror, "-c", "user.name=Chat", "-c", "user.email=chat@test.invalid", "commit-tree", git("-C", mirror, "write-tree"), "-p", "HEAD", "-m", missing);
	// A guest committed a file and locally removed it again before the host received its head.
	const work = unchanged ? git("-C", mirror, "-c", "user.name=Chat", "-c", "user.email=chat@test.invalid", "commit-tree", "HEAD^{tree}", "-p", tip, "-m", "draft") : tip;
	if (unchanged) git("update-ref", `refs/neuve/snapshots/${agentName(id, 1, project)}`, git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "earlier"));
	git("-C", mirror, "update-ref", ref, work);
	await rename(store, store + ".offline");
	const refused = async () => {
		await expect(remove(id)).rejects.toThrow("reached the host");
		expect(catalog.owns(id)).toBe(true);
		expect(await readFile(clone, "utf8")).toBe(project);
		expect(git("-C", mirror, "rev-parse", ref)).toBe(work);
	};
	await refused();
	git("fetch", "--no-write-fetch-head", "--no-tags", mirror, ref);
	await refused();
	git("branch", "recovered", git("commit-tree", "HEAD^{tree}", "-p", tip, "-m", "later"));
	await remove(id);
	expect(catalog.owns(id)).toBe(false);
	expect(git("-C", mirror, "for-each-ref", "--format=%(refname)", ref)).toBe("");
	expect(git("show", "recovered^:only")).toBe("received by the host");
});

test("a former drive can be disconnected after its last guest and clone list have gone", async () => {
	const { root, project, bin, state } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	await emptyEngine(bin, name);
	await rename(store, store + ".offline");
	await configureVm({ op: "vm-configure", budgetBytes: 512 });
	await expect(checkVmStorage()).rejects.toThrow("Cannot verify");
	await configureVm({ op: "vm-configure", folder: null });
	await mkdir(join(state, "clones"));
	const clone = join(state, "clones", name);
	await writeFile(clone, project);
	await expect(checkVmStorage()).rejects.toThrow("Cannot verify");
	// The disconnected drive blocks its own channel and prevents a budget check for channels elsewhere.
	const blocked = async (item: catalog.Listing) => {
		const set = isolates({ root: state, project, channel: item.id, container: channelContainer(item), checkStorage: checkVmStorage, log: () => {} });
		try {
			const result = await set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT);
			if (result.ok) throw new Error("The sandbox started");
			expect(result.error.message).not.toContain(root);
			return result.error.message;
		} finally { await set.close(); }
	};
	expect(await blocked(record)).toContain("reconnect the drive");
	const other = catalog.create(project);
	await emptyEngine(bin, isolateName(other.id, 1));
	expect(await blocked(other)).toContain("Cannot verify");
	await emptyEngine(bin, name);
	await rm(clone);
	await checkVmStorage();
	expect((await teardownChannel({
		root: state, project, channel: record.id, container: channelContainer(record), log: console.info,
	})).size).toBe(0);
});

test("cleanup leaves a sandbox replaced after it was picked, and one whose channel is in use", async () => {
	const { root, project, bin } = await setup();
	const record = catalog.create(project), name = isolateName(record.id, 1);
	const labels = { "neuve.channel": record.id, "neuve.chat": "1" };
	const disk = join(root, "containers", name, "rootfs.ext4"), swap = join(root, "swap"), calls = join(root, "calls");
	await mkdir(dirname(disk), { recursive: true });
	await writeFile(disk, "picked");
	// The engine replaces the guest once the cleanup has matched it and asks for its state.
	const vm = JSON.stringify([{ configuration: { id: name, labels }, status: { state: "stopped" } }]);
	await writeFile(join(bin, "container"), `#!/bin/sh
echo "$1" >> '${calls}'
case "$1" in
list) echo '${vm}';;
inspect) echo '${vm}'; if test -f '${swap}'; then mv '${swap}' '${disk}'; fi;;
system) echo '${JSON.stringify({ paths: { appRoot: root } })}';;
*) exit 1;;
esac`, { mode: 0o700 });
	await writeFile(join(bin, "docker"), `#!/bin/sh
echo "$2" >> '${calls}'
case "$2/$4" in
ps/*) echo '${name}';;
container/--format) echo '${JSON.stringify({ name, labels, runtime: "kata", state: "exited" })}';;
container/--size) if test -f '${swap}.done'; then id=replacement; else id=picked; fi
	echo "{\\"id\\":\\"$id\\",\\"bytes\\":1,\\"stopped\\":\\"\\"}"
	if test -f '${swap}'; then mv '${swap}' '${swap}.done'; fi;;
*) exit 1;;
esac`, { mode: 0o700 });
	const purge = async (targets: string[]) =>
		cleanupVms({ op: "vm-cleanup", action: "purge", targets, confirm: true });
	const targets = async () => (await vmStorage()).guests.map(({ key }) => key);

	const holder = Bun.spawn([process.execPath, "-e", `
		const { Database } = require("bun:sqlite");
		const db = new Database(${JSON.stringify(catalog.paths(record.id).lock)});
		db.run("BEGIN EXCLUSIVE");
		console.log("held");
		setInterval(() => {}, 1000);
	`], { stdout: "pipe" });
	try {
		await holder.stdout.getReader().read();
		expect(await purge(await targets())).toMatchObject({ removed: 0, kept: [{ reason: "The channel is busy." }] });
	} finally {
		holder.kill();
		await holder.exited;
	}

	const picked = await targets();
	await writeFile(swap, "replacement");
	expect(await purge(picked)).toMatchObject({ removed: 0, kept: [{ reason: "The sandbox changed. Refresh storage and try again." }] });
	expect((await readFile(calls, "utf8")).split("\n").filter(call => /start|delete|rm/.test(call))).toEqual([]);
});

test("resumed work survives engine loss and an interrupted replacement can be retried", async () => {
	const { root, project, bin, state } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const runtime = isolateRuntime(channelContainer(record));
	const name = isolateName(record.id, 1);
	const base = join(store, name);
	const file = runtime.kata ? "cache/draft" : "rootfs.ext4";
	const start = () => runtime.kata ? kataVolumes(store, name, "/work/lanes") : stageAppleDisk(store, name);
	await emptyEngine(bin, name);
	await start();
	await writeFile(join(base, file), "old");
	if (!runtime.kata) {
		const bundle = join(root, "containers", name);
		await mkdir(bundle, { recursive: true });
		await symlink(join(base, file), join(bundle, file));
	}
	await publishGuest(store, name);
	await markRemoval(store, name, runtime.kata);
	const labels = { "neuve.channel": record.id, "neuve.chat": "1", "neuve.store": storeLabel(store) };
	const info = runtime.kata ? { name, labels, runtime: "kata", state: "exited" }
		: [{ configuration: { id: name, labels }, status: { state: "stopped" } }];
	await runtime.state(name, record.id, 1, async argv => ({
		code: 0, stdout: JSON.stringify(argv.includes("system") ? { paths: { appRoot: root } } : info), stderr: "",
	}));
	expect(pendingGuest(store, name)).toBeUndefined();
	await writeFile(join(base, file), "newer work");
	const before = await vmStorage();
	expect(before.guests).toMatchObject([{ state: "kept", folder: base }]);
	expect(before.bytes).toBeGreaterThan(0);
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", targets: [before.guests[0]!.key], confirm: true })).removed).toBe(0);
	// The engine has lost the old guest, but its clone list and files survived.
	await mkdir(join(state, "clones"));
	await writeFile(join(state, "clones", name), project);
	const options = { root: state, project, channel: record.id, container: channelContainer(record), log: console.info };
	const set = isolates(options);
	try {
		expect((await set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
		// A refused Docker create removes the empty mounts. Interrupt the following attempt during placement.
		if (runtime.kata) await start();
		expect(pendingGuest(store, name)).toBe("starting");
		await set.recover();
		expect(pendingGuest(store, name)).toBeUndefined();
	} finally { await set.close(); }
	const after = await vmStorage();
	expect(after.guests).toMatchObject([{ state: "kept" }]);
	expect(after.guests[0]!.folder).toContain(".kept-");
	expect(await readFile(join(after.guests[0]!.folder, file), "utf8")).toBe("newer work");
	await mkdir(base, { mode: 0o700 });
	await writeFile(join(base, ".DS_Store"), "metadata");
	await start();
	await discardGuest(store, name, runtime.kata);
	expect(await readFile(join(base, ".DS_Store"), "utf8")).toBe("metadata");
	await expect(remove(record.id)).rejects.toThrow("Move them to safety");
	expect((await vmStorage()).guests).toHaveLength(1);
	// A failed size check is not evidence that the disk has gone.
	await writeFile(join(bin, "du"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	expect((await vmStorage()).bytes).toBeNull();
	await expect(remove(record.id)).rejects.toThrow("Could not verify");
	expect(catalog.read(record.id).vmStore).toBe(store);
	const empty = catalog.create(project);
	await remove(empty.id);
	await rm(join(bin, "du"));
	await rename(after.guests[0]!.folder, join(root, "recovered"));
	await remove(record.id);
	expect(await readFile(join(root, "recovered", file), "utf8")).toBe("newer work");
	expect(catalog.list()).toHaveLength(0);
});

test("the owner can retry after the engine is gone, even after a partial removal", async () => {
	const { root, project, bin } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project);
	const name = isolateName(record.id, 1);
	const base = join(store, name);
	const kata = isolateRuntime().kata;
	const disk = join(base, kata ? "cache" : "rootfs.ext4");
	const other = join(root, "external");
	await mkdir(other);
	await writeFile(join(other, "keep"), "safe");
	if (kata) await kataVolumes(store, name, "/work/lanes");
	else {
		await stageAppleDisk(store, name);
		await writeFile(disk, "draft already saved");
	}
	await publishGuest(store, name);
	await markRemoval(store, name, kata);
	if (kata) await rm(join(base, "lanes"), { recursive: true });
	await rename(disk, disk + ".saved");
	await symlink(other, disk);
	await emptyEngine(bin, name);
	const clean = async () => {
		const view = await vmStorage();
		expect(view.problem).toBeUndefined();
		expect(view.guests).toMatchObject([{ channel: record.name, chat: 1, state: "stopped" }]);
		return cleanupVms({ op: "vm-cleanup", action: "prune", targets: [view.guests[0]!.key] });
	};
	expect((await clean()).kept).toHaveLength(1);
	expect(pendingGuest(store, name)).toBe("removing");
	await rm(disk);
	await rename(disk + ".saved", disk);
	expect(await clean()).toMatchObject({ removed: 1, kept: [] });
	expect((await vmStorage()).guests).toHaveLength(0);
	expect(await readFile(join(other, "keep"), "utf8")).toBe("safe");
	if (kata) await kataVolumes(store, name, "/work/lanes");
	else await stageAppleDisk(store, name);
	expect(pendingGuest(store, name)).toBe("starting");
	await discardGuest(store, name, kata);
});

test("Kata cleanup removes private read-only caches without following links", async () => {
	const { root } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	const name = isolateName("cache", 1);
	const base = join(store, name);
	await kataVolumes(store, name);
	await publishGuest(store, name);
	const cache = join(base, "cache", "packages"), other = join(root, "other");
	await mkdir(cache);
	await mkdir(other);
	await writeFile(join(other, "keep"), "safe");
	await writeFile(join(cache, "pkg"), "data");
	await symlink(other, join(cache, "link"));
	await chmod(cache, 0o500);
	await markRemoval(store, name, true);
	await discardGuest(store, name, true);
	await expect(stat(base)).rejects.toThrow();
	expect(await readFile(join(other, "keep"), "utf8")).toBe("safe");
});

test("strict gateway requests cannot supply disk paths for cleanup or bypass purge confirmation", () => {
	for (const budgetBytes of [0, -1, 0.3, "1", Number.MAX_SAFE_INTEGER + 1]) {
		expect(HostRequestSchema.safeParse({ op: "vm-configure", budgetBytes }).success).toBe(false);
	}
	const purge = { op: "vm-cleanup", action: "purge", targets: ["a".repeat(64)] };
	for (const request of [purge, { ...purge, confirm: false }, { ...purge, confirm: true, targets: ["/"] },
		{ ...purge, confirm: true, targets: [] }, { op: "vm-configure" }, { op: "vm-configure", enabled: "yes" },
		{ op: "vm-storage", path: "/" }, { op: "folders", path: "/\0" }, {op: "folder-pick", path: "/\n"}]) {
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
		removed: 0, kept: [{ reason: "This sandbox is running." }],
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

test("a KVM guest with unreadable identity blocks a budgeted start without hiding healthy guests", async () => {
	const { state, project } = await setup();
	const { id } = catalog.create(project);
	const runtime = isolateRuntime({ root: state, acceleration: "kvm" });
	runtime.cli.splice(0, 3, Bun.which("python3")!, "-I", join(import.meta.dir, "../guest/guest.py"));
	const mock = spyOn(runtimes, "isolateRuntime").mockReturnValue(runtime);
	onTestFinished(() => mock.mockRestore());
	const name = isolateName(id, 1);
	const disk = join(state, "guests", name, "disk.qcow2");
	await mkdir(dirname(disk), { recursive: true });
	await writeFile(disk, "work");
	await writeFile(join(dirname(disk), "machine.json"), JSON.stringify({ name, channel: id, chat: 1, memory: "8G", mounts: [] }));
	const broken = join(state, "guests", isolateName(id, 2));
	await mkdir(broken);
	await writeFile(join(broken, "disk.qcow2"), "only copy");
	await configureVm({ op: "vm-configure", budgetBytes: 1024 ** 3 });
	const report = await vmStorage();
	expect(report.bytes).toBeNull();
	expect(report.guests.map(guest => guest.chat)).toEqual([1]);
	await expect(checkVmStorage()).rejects.toThrow("Cannot verify");
	await rename(broken, join(state, "guests", isolateName("another workspace", 2)));
	expect((await vmStorage()).bytes).toBe((await stat(disk)).blocks * 512);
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

test("a guest removed while measuring is omitted once the engine confirms it is gone", async () => {
	const { project, bin } = await setup();
	const record = catalog.create(project), name = isolateName(record.id, 1);
	const labels = { "neuve.channel": record.id, "neuve.chat": "1" };
	const vm = [{ configuration: { id: name, labels }, status: { state: "stopped" } }];
	const once = join(bin, "once");
	await writeFile(join(bin, "container"), `#!/bin/sh
if test "$1" = list; then
	if test -f '${once}'; then echo '[]'; else echo '${JSON.stringify(vm)}'; fi
else
	touch '${once}'; exit 1
fi`, { mode: 0o700 });
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2/$4" in
ps/*) if ! test -f '${once}'; then echo '${name}'; fi;;
container/--format) echo '${JSON.stringify({ name, labels, runtime: "kata", state: "exited" })}';;
*) touch '${once}'; exit 1;;
esac`, { mode: 0o700 });
	expect(await vmStorage()).toMatchObject({ bytes: 0, guests: [] });
	expect(await readFile(once, "utf8")).toBe("");
});

test.skipIf(process.platform !== "linux")("Kata counts a changing cache but never ignores a permission failure", async () => {
	const { root, project, bin } = await setup();
	const store = await mkdtemp(join(root, "Neuve VMs-"));
	saveVmPreferences({ store });
	const record = catalog.create(project), name = isolateName(record.id, 1);
	const labels = { "neuve.channel": record.id, "neuve.chat": "1", "neuve.store": storeLabel(store) };
	await kataVolumes(store, name);
	await publishGuest(store, name);
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2/$4" in
ps/*) echo '${name}';;
container/--format) echo '${JSON.stringify({ name, labels, runtime: "kata", state: "running" })}';;
container/--size) echo '{"id":"guest","bytes":1024,"stopped":""}';;
*) exit 1;;
esac`, { mode: 0o700 });
	const failing = (problem: string) => writeFile(join(bin, "du"), `#!/bin/sh
echo "du: cannot access 'cache/tmp': ${problem}" >&2
echo "4 $2"
exit 1`, { mode: 0o700 });
	await failing("No such file or directory");
	expect((await vmStorage()).bytes).toBe(5 * 1024);
	await failing("Permission denied");
	expect(await vmStorage()).toMatchObject({ bytes: null, problem: expect.stringContaining("Permission denied") });
});

async function liveStorage() {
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
	return { root, project, hosted, git, folder, record, channel, name, runtime, options, exec,
		get set() { return set; },
		reopen() { set = isolates(options); },
	};
}

test.skipIf(!process.env.NEUVE_TEST_VM_FOLDER)("concurrent real guests share a budget and selected volume, then restore a draft after purge", async () => {
	const live = await liveStorage();
	const { project, hosted, git, folder, record, channel, name, runtime, options, exec } = live;
	const boot = "cat /proc/sys/kernel/random/boot_id";
	const ids = await Promise.all([1, 2].map(chat => exec(chat === 1 ? "echo retained > draft && " + boot : boot, chat)
		.finally(() => live.set.idle(chat))));
	expect(new Set(ids).size).toBe(2);
	const pair = await vmStorage();
	expect(pair.problem).toBeUndefined();
	expect(pair.guests).toHaveLength(2);
	expect(await cleanupVms({ op: "vm-cleanup", action: "prune", targets: [pair.guests.find(g => g.chat === 2)!.key] })).toMatchObject({ removed: 1 });
	const first = await exec(boot);
	if (runtime.kata) {
		const lanes = options.lanes.lanes;
		await exec(`umask 077; mkdir -p "$HOME/.cache/packages" "${lanes}/work/.git" && echo cached > "$HOME/.cache/packages/index" && chmod 500 "$HOME/.cache/packages" && echo lane > "${lanes}/work/.git/HEAD"`);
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
	await live.set.idle(1);
	const blocked = await live.set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT);
	if (blocked.ok) throw new Error("The sandbox started over budget");
	expect(blocked.error.message).toContain("budget is full");
	await configureVm({ op: "vm-configure", budgetBytes: null });
	const resumed = await exec("cat draft && " + boot);
	expect(resumed).toStartWith("retained\n");
	expect(resumed).not.toContain(first);
	await live.set.close();
	const preview = async () => (await vmStorage()).guests.map(guest => guest.key);
	expect((await cleanupVms({ op: "vm-cleanup", action: "prune", targets: await preview() })).kept[0]?.reason).toContain("snapshot");
	const waiting = await teardownChannel({ ...options, absent: true });
	expect(waiting.get(1)).toContain("can only be removed");
	const saved = `refs/neuve/snapshots/${agentName(channel, 1, project)}`;
	expect(git("show", saved + ":draft")).toBe("retained");
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).removed).toBe(1);
	expect((await vmStorage()).guests).toHaveLength(0);
	const disk = join(record.vmStore!, hosted ? "guests" : "", name);
	await expect(stat(disk)).rejects.toThrow();
	const ref = git("for-each-ref", "--format=%(refname)", "refs/neuve/snapshots");
	expect(git("show", ref + ":draft")).toBe("retained");
	live.reopen();
	await configureVm({ op: "vm-configure", budgetBytes: 1 });
	expect((await live.set.env(project, 1).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
	expect((await vmStorage()).guests).toHaveLength(0);
	await expect(stat(disk)).rejects.toThrow();
	await configureVm({ op: "vm-configure", budgetBytes: null });
	expect(await exec("cat draft")).toBe("retained");
	await exec("mkdir inside outside && echo before > outside/note && echo other > outside/other && git add outside && git commit -qm folders");
	await exec("git sparse-checkout set --cone --sparse-index inside && mkdir -p outside && echo after > outside/note");
	const sent = live.set.work(1, project);
	expect(git("show", sent + ":draft")).toBe("retained");
	expect(git("show", sent + ":outside/note")).toBe("after");
	expect(git("show", sent + ":outside/other")).toBe("other");
	await live.set.close();
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).kept[0]?.reason).toContain("changes outside the snapshot");
	live.reopen();
	await exec("git sparse-checkout add outside");
	expect(await exec("cat outside/note")).toBe("after");
	await exec("mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch .git/ran-hook\\nexit 1\\n' > .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout && cp .git/index .git/index.lock && echo staged > draft && GIT_INDEX_FILE=.git/index.lock git add draft && echo locked > draft");
	expect(git("show", sent + ":draft")).toBe("locked");
	expect(git("show", sent + ":outside/other")).toBe("other");
	await live.set.close();
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).kept[0]?.reason).toContain("index.lock");
	live.reopen();
	expect(await exec("test ! -e .git/ran-hook && test \"$(GIT_INDEX_FILE=.git/index.lock git show :draft)\" = staged && rm .git/index.lock .git/hooks/post-checkout && git sparse-checkout disable && cat draft")).toBe("locked");
	await live.set.close();
	expect((await cleanupVms({ op: "vm-cleanup", action: "purge", confirm: true, targets: await preview() })).removed).toBe(1);
	expect(await readFile(join(project, "draft"), "utf8").catch(() => undefined)).toBeUndefined();
	await configureVm({ op: "vm-configure", budgetBytes: 512 });
	await rename(record.vmStore!, record.vmStore! + ".offline");
	try {
		await checkVmStorage();
		expect((await teardownChannel(options)).size).toBe(0);
	} finally {
		await rename(record.vmStore! + ".offline", record.vmStore!);
	}
}, 900_000);

test.skipIf(!process.env.NEUVE_TEST_VM_FOLDER)("a real guest preserves replaced links and submodule drafts through cleanup and restart", async () => {
	const live = await liveStorage();
	const { root, project, channel, git, exec } = live;
	const upstream = join(root, "submodule");
	git("init", "-q", "-b", "main", upstream);
	git("-C", upstream, "-c", "user.name=Agent", "-c", "user.email=agent@test.invalid", "commit", "-qm", "base", "--allow-empty");
	for (const name of ["graph", "gone", "later-file", "later-link", "absent", "undone", "cached"]) git("-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, name);
	for (const path of ["file", "link", "unlisted"]) git("update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", ":graph") + "," + path);
	git("commit", "-qm", "submodules");
	git("submodule", "deinit", "-q", "--", "absent", "undone", "cached");
	const save = async (action?: "prune" | "purge") => {
		await live.set.idle(1);
		return live.set.teardown(1, action && { action, unchanged: async () => true });
	};
	const restart = async () => {
		await live.set.close();
		live.reopen();
	};
	await exec("git rm -q --cached gone later-file later-link && rm -rf undone cached gone later-file later-link .git/modules/gone .git/modules/later-file .git/modules/later-link");
	await exec("rmdir file link && echo content > file && ln -s ../target link && echo keep > graph/note && : > .gitmodules && git add .gitmodules");
	await exec("echo first > unlisted/note && echo second > absent/note");
	expect(await save("purge")).toEqual({});
	await restart();
	expect(await exec("test ! -s .gitmodules && cat file && readlink link && cat graph/note")).toBe("content\n../target\nkeep");
	await exec("git restore -- undone cached && echo cached/ > .git/info/exclude && echo ignored > cached/note");
	expect(await exec("git status --porcelain -- undone cached")).toBe("");
	await exec("mv unlisted moved && ln -s moved unlisted && mv absent other && ln -s other absent");
	await exec("git diff --cached --exit-code -- gone later-file later-link && printf 'later-file\\nlater-link\\n' > .gitignore");
	await exec("test ! -e gone/.git && mkdir -p gone && echo new > gone/note && echo later > later-file && ln -s . later-link");
	expect(await save()).toEqual({});
	await restart();
	expect(await exec("cat gone/note later-file && readlink later-link")).toBe("new\nlater\n.");
	expect(await exec("git add -A -- undone cached && git diff --cached --exit-code -- undone cached")).toBe("");
	expect(await exec("git rev-parse :undone :cached")).toBe(git("rev-parse", "HEAD:undone", "HEAD:cached"));
	expect(await exec("readlink unlisted && readlink absent && cat unlisted/note absent/note")).toBe("moved\nother\nfirst\nsecond");
	await exec("git restore --source=HEAD --staged --worktree .gitmodules && git rm -q --cached graph && echo graph > .gitignore && git add .gitignore");
	expect((await save()).kept).toContain("staged for removal");
	await restart();
	expect(await exec("test -z \"$(git ls-files graph)\" && cat graph/note")).toBe("keep");
	await exec("git commit -qm removed");
	for (const action of ["prune", "purge"] as const) expect((await save(action)).kept).toContain("submodule");
	expect(await save()).toEqual({});
	const ref = `refs/neuve/snapshots/${agentName(channel, 1, project)}`;
	const repository = "--git-dir=" + join(project, ".git", "modules", "graph");
	expect(git("rev-parse", ref + ":undone", ref + ":cached")).toBe(git("rev-parse", "HEAD:undone", "HEAD:cached"));
	expect(git("show", ref + ":gone/note")).toBe("new");
	expect(git("show", ref + ":later-file")).toBe("later");
	expect(git("show", ref + ":later-link")).toBe(".");
	expect(git("rev-parse", ref + ":graph")).toBe(git(repository, "rev-parse", ref));
	await restart();
	expect(await exec("git log -1 --format=%s && cat file && readlink link && cat gone/note")).toBe("removed\ncontent\n../target\nnew");
	expect(await save()).toEqual({});
	expect(git(repository, "show", ref + ":note")).toBe("keep");
	expect((await vmStorage()).guests).toHaveLength(0);
}, 900_000);

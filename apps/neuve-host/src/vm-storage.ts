import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

import { SharedWork } from "@neuve/records-core/shared-work";
import * as catalog from "./catalog";
import { config } from "./host-config";
import { clonedChats, isolateName, type TeardownOptions } from "./isolate";
import { type Container, isolateRuntime, localContainer } from "./isolate-runtime";
import { log } from "./log";
import { saveVmPreferences, vmPreferences } from "./preferences";
import { storageParent } from "./projects";
import type { HostRequest, VmGuest, VmStorage } from "./extension-protocol";
import { privateFolder } from "./storage-folder";
import { appleContainers, appleDisk, checkStore, guestFolder, hasGuestData, makeStore, missingStore, pendingGuest, StorageRefusal, storeLabel } from "./vm-disks";

type Configure = Extract<HostRequest, { op: "vm-configure" }>;
type Disk = { record: catalog.Listing; guest: VmGuest; unmanaged: boolean; pending?: boolean };
type Inventory = { disks: Disk[]; problem?: string };
const reading = new SharedWork<Inventory>();
const choosing = new SharedWork<string>();

/** Runtime metadata and the read-only exports stay in the host's private state directory. */
export function channelContainer({ vmStore: store }: Pick<catalog.Listing, "vmStore">): Container {
	return config.hosted
		? { root: config.isolates!, acceleration: config.guestRuntime, ...(store ? { store } : {}) }
		: store ? { store } : localContainer;
}

async function selectFolder(value: string) {
	const path = await storageParent(value);
	if (localContainer === "docker" && !config.guestRuntime && path.includes(":")) {
		throw new Error("Choose a folder without a colon for Kata.");
	}
	const { outcome } = await choosing.run({
		scope: config.home, key: path, run: async () => {
			const previous = vmPreferences().store;
			const store = previous && dirname(previous) === path ? previous
				: catalog.list().find(record => record.vmStore && dirname(record.vmStore) === path)?.vmStore;
			try {
				return { kind: "succeeded", value: await makeStore(path, store) };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code) throw new Error("Choose a writable folder for microVMs.");
				throw error;
			}
		},
	});
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

export async function configureVm(request: Configure) {
	if (request.enabled && !config.isolates) throw new Error("No microVM runtime is available. Install or start it and restart the workspace.");
	const store = request.folder ? await selectFolder(request.folder) : undefined;
	saveVmPreferences({
		...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
		...(request.folder !== undefined ? { store } : {}),
		...(request.budgetBytes !== undefined ? { budgetBytes: request.budgetBytes ?? undefined } : {}),
	});
	log("info", "vm.configured", {
		enabled: request.enabled, budgetBytes: request.budgetBytes,
		...(request.folder !== undefined ? { external: !!store } : {}),
	});
}

async function command(argv: string[]) {
	const sizing = argv[0] === "du";
	const child = Bun.spawn(argv, {
		stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000),
		env: sizing ? { ...config.environment, LC_ALL: "C" } : config.environment,
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	// GNU du still emits the total for a changing tree. Only ENOENT on a child is benign.
	const changed = sizing && code === 1 && /^\d+\s/.test(stdout)
		&& stderr.trim().split("\n").every(line => line.startsWith("du: ") && line.endsWith(": No such file or directory"));
	if (code !== 0 && !changed) throw new Error(stderr.trim() || "Could not read microVM usage.");
	return stdout.trim();
}

const dockerDisk = z.object({ id: z.string().min(1), bytes: z.int().nonnegative(), stopped: z.string() });

export const allocated = async (path: string) => z.int().nonnegative().parse(Number((await command(["du", "-sk", path])).split(/\s/)[0]) * 1024);
export const diskKey = (...identity: unknown[]) => createHash("sha256").update(JSON.stringify(identity)).digest("hex");

/** Count allocated disk blocks, never the capacity advertised by a sparse disk. */
async function measure(record: catalog.Listing, name: string, containers?: string) {
	const runtime = isolateRuntime(channelContainer(record));
	const { vmStore: store } = record;
	if (store && !runtime.kvm) await guestFolder(store, name, runtime.kata);
	if (runtime.kata) {
		const format = '{"id":{{json .Id}},"bytes":{{json .SizeRw}},"stopped":{{json .State.FinishedAt}}}';
		const { id, bytes, stopped } = dockerDisk.parse(JSON.parse(await command([
			...runtime.cli, "container", "inspect", "--size", "--format", format, name,
		])));
		const extra = store ? await allocated(join(store, name)) : 0;
		if (store) await guestFolder(store, name, true);
		return { bytes: z.int().nonnegative().parse(bytes + extra), generation: [id, stopped], folder: store ? dirname(store) : "Docker",
			unmanaged: false, starting: !!store && pendingGuest(store, name) === "starting" };
	}
	const { info, folder, external, starting } = runtime.kvm
		? { info: await lstat(join(store ?? config.isolates!, "guests", name, "disk.qcow2")), folder: config.isolates!, external: false, starting: false }
		: await appleDisk(containers!, name, store, true);
	if (!starting && !info.isFile()) throw new Error("The microVM disk is unavailable.");
	return {
		bytes: info.blocks * 512, folder: store ? dirname(store) : folder,
		generation: [info.dev, info.ino, info.birthtimeMs, info.mtimeMs],
		unmanaged: external && !store, starting,
	};
}

/** A disconnected former volume with no clones or engine entries no longer affects other channels. */
async function unused(store: string, records: catalog.Listing[]) {
	if (!await missingStore(store)) return false;
	for (const record of records) {
		if (record.vmStore === store && (await clonedChats(config.isolates!, record.id)).length) return false;
	}
	return true;
}

/** An engine can lose a guest before cleanup, or independently of Neuve. Only marked files can be reclaimed. */
async function leftovers(records: catalog.Listing[], listed: Set<string>, exclusive: boolean): Promise<Disk[]> {
	const byName = new Map(records.filter(r => r.vmStore).map(r => [isolateName(r.id, 0).slice(0, -1), r]));
	const result: Disk[] = [];
	for (const store of new Set([...byName.values()].map(r => r.vmStore!))) {
		if (await unused(store, records)) continue;
		for (const entry of await readdir(await checkStore(store))) {
			if (listed.has(entry)) continue;
			const name = entry.replace(/\.kept-[0-9a-f-]{36}$/, "");
			const index = name.lastIndexOf("-") + 1;
			const record = byName.get(name.slice(0, index)), chat = Number(name.slice(index));
			if (!record || record.vmStore !== store || !Number.isSafeInteger(chat) || chat < 1 || isolateName(record.id, chat) !== name) continue;
			const path = join(store, entry);
			const phase = entry === name ? pendingGuest(store, name) : undefined;
			try {
				if (!privateFolder(path, entry)) throw new Error("Cannot verify the microVM folder. Check its ownership and permissions.");
				if (!phase && !await hasGuestData(path)) continue;
				const info = await lstat(phase ? join(path, "." + phase) : path);
				const bytes = await allocated(path);
				const key = diskKey(path, phase, info.dev, info.ino, info.birthtimeMs);
				result.push({ record, unmanaged: !phase, pending: true, guest: {
					key, channel: record.name, chat, folder: phase ? dirname(store) : path, bytes,
					state: !phase ? "kept" : phase === "starting" && !exclusive && catalog.isWorkerAlive(record.id) ? "starting" : "stopped",
				} });
			} catch (error) {
				if (phase ? pendingGuest(store, name) : !await missingStore(path)) throw error;
			}
		}
	}
	return result;
}

async function scan(records: catalog.Listing[], exclusive = false): Promise<Inventory> {
	const disks: Disk[] = [];
	let problem: string | undefined;
	const byId = new Map(records.filter(record => !record.hosted && !record.moving && !record.compute).map(record => [record.id, record]));
	// Native engines have one machine-wide list. KVM keeps a list in each selected storage directory.
	const roots = new Set(config.guestRuntime ? [...byId.values()].map(record => record.vmStore) : [undefined]);
	for (const store of roots) {
		try {
			if (store) {
				if (await unused(store, [...byId.values()])) continue;
				await checkStore(store);
			}
			const runtime = isolateRuntime(channelContainer({ vmStore: store }));
			const call = (args: string[]) => command([...runtime.cli, ...args]);
			const machines = await runtime.list(call);
			const failed = new Map<string, string>();
			let containers: string | undefined;
			for (const { configuration: { id, labels }, status } of machines) {
				// KVM cannot supply labels for a damaged guest. Its name can block a start, never authorize cleanup.
				if (runtime.kvm && status.state === "unavailable") {
					const chat = Number(id.split("-").pop());
					if (records.some(r => byId.has(r.id) && r.vmStore === store && isolateName(r.id, chat) === id)) {
						failed.set(id, "A hosted sandbox could not be verified. Keep its disk and check its guest files.");
					}
					continue;
				}
				const record = byId.get(labels["neuve.channel"] ?? "");
				const chat = Number(labels["neuve.chat"]);
				if (!record || !Number.isSafeInteger(chat) || chat < 1 || String(chat) !== labels["neuve.chat"]
					|| id !== isolateName(record.id, chat) || (runtime.kvm && record.vmStore !== store)) continue;
				try {
					if (!runtime.kvm && labels["neuve.store"] !== storeLabel(record.vmStore)) {
						throw new Error("A sandbox does not match the channel’s storage folder.");
					}
					if (!runtime.kata && !runtime.kvm) containers ??= await appleContainers(call);
					const { generation, bytes, folder, unmanaged, starting } = await measure(record, id, containers);
					const key = diskKey(id, folder, generation, starting);
					const stopped = status.state === "stopped" || status.state === "exited";
					disks.push({ record, unmanaged, pending: starting, guest: {
						key, channel: record.name, chat, folder, bytes,
						state: starting ? (!exclusive && catalog.isWorkerAlive(record.id) ? "starting" : "stopped") : stopped ? "stopped" : "running",
					} });
				} catch (error) {
					failed.set(id, (error as Error).message);
				}
			}
			// A simultaneous teardown can remove the container and its disk between list and stat.
			if (failed.size) {
				for (const { configuration: { id } } of await runtime.list(call)) problem ??= failed.get(id);
			}
			if (!runtime.kvm) disks.push(...await leftovers([...byId.values()], new Set(machines.map(m => m.configuration.id)), exclusive));
		} catch (error) {
			problem ??= (error as Error).message;
		}
	}
	return { disks, ...(problem ? { problem } : {}) };
}

/** Only deletion can leave an absent drive to the operator. A failed scan is not evidence that the drive is gone. */
export async function prepareVmRemoval(record: catalog.Listing) {
	const absent = !config.isolates || !!record.vmStore && await missingStore(record.vmStore);
	if (!absent && record.vmStore && !config.guestRuntime) {
		const { disks, problem } = await scan([record], true);
		if (problem) throw new Error(`Could not verify this channel’s sandbox storage. ${problem}`);
		if (disks.some(d => d.guest.state === "kept")) {
			throw new Error("A lost sandbox left files behind. Move them to safety before deleting the channel. Find them in General → Storage → Manage storage.");
		}
	}
	return { absent, abandon: true };
}

/** Scope a machine-wide listing to this operator's catalog, including channels on earlier volumes. */
export async function inventory(): Promise<Inventory> {
	if (!config.isolates) return { disks: [], problem: "The microVM runtime is unavailable." };
	const { outcome } = await reading.run({
		scope: "vm-storage", key: config.home,
		run: async () => ({ kind: "succeeded", value: await scan(catalog.list()) }),
	});
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

export async function vmStorage(created?: string): Promise<VmStorage> {
	const prefs = vmPreferences();
	let { disks, problem: failed } = await inventory();
	const missing = () => !disks.some(({ record, guest, pending }) => !pending && isolateName(record.id, guest.chat) === created);
	// Joining a scan begun before creation is safe only when that scan already saw this guest.
	if (created && missing()) ({ disks, problem: failed } = await inventory());
	let problem = failed;
	if (created && missing()) {
		problem ??= "The new sandbox is missing from the storage report.";
	}
	if (prefs.store) {
		try { await checkStore(prefs.store); }
		catch (error) { problem = (error as Error).message; }
	}
	const guests = disks.map(disk => disk.guest);
	const available = !!config.isolates;
	return {
		enabled: prefs.enabled ?? available, available, hosted: !!config.hosted,
		runtime: config.guestRuntime ?? (localContainer === "docker" ? "kata" : "apple"),
		folder: prefs.store ? dirname(prefs.store) : null, budgetBytes: prefs.budgetBytes ?? null,
		bytes: problem ? null : guests.reduce((total, guest) => total + guest.bytes!, 0), guests,
		...(problem ? { problem } : {}),
	};
}

/** Unlimited workspaces do no accounting on the execution path. Recovery is never subject to a budget. */
export async function checkVmStorage(created?: string) {
	const { enabled, budgetBytes } = vmPreferences();
	if (config.hosted && enabled === false) throw new StorageRefusal("Sandboxes are paused. The owner can turn them back on in General → Storage.");
	if (!budgetBytes) return;
	const { bytes } = await vmStorage(created);
	if (bytes === null || bytes > budgetBytes || (!created && bytes === budgetBytes)) {
		log("warn", "vm.budget.refused", { bytes, budgetBytes, created: !!created });
		throw new StorageRefusal(bytes === null ? "Cannot verify the sandbox budget. The owner can check usage in General → Storage."
			: "The sandbox budget is full. The owner can free up space or raise it in General → Storage.");
	}
}

export function cleanupCheck(record: catalog.Listing, chat: number, action: "prune" | "purge", key: string): NonNullable<TeardownOptions["cleanup"]> {
	return { action, async unchanged() {
		const { disks } = await scan([record], true);
		return disks.some(({ guest, unmanaged }) => !unmanaged && guest.state === "stopped" && guest.chat === chat && guest.key === key);
	} };
}

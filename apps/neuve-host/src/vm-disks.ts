import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { privateFolder } from "./storage-folder";

/** Only the short explanation goes to the chat. The host can keep a path in its diagnostic. */
export class StorageRefusal extends Error {
	constructor(readonly forChat: string, diagnostic = forChat) { super(diagnostic); }
}

const prefix = "Neuve VMs-";
export const storeLabel = (store?: string) => store ? createHash("sha256").update(store).digest("hex") : undefined;

async function removeEmpty(path: string) {
	await rmdir(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
	});
}

/** A picker selects a parent. Only the private directory we create under it ever holds guest data. */
export async function makeStore(folder: string, previous?: string): Promise<string> {
	if (previous && dirname(previous) === folder) return checkStore(previous);
	const store = await mkdtemp(join(folder, prefix));
	try {
		await checkStore(store);
		if (process.platform === "darwin") {
			// Apple's sparse block device is hundreds of GiB even for an empty guest.
			const probe = await open(join(store, ".sparse"), "wx", 0o600);
			try {
				await probe.truncate(1024 * 1024);
				if ((await probe.stat()).blocks * 512 >= 1024 * 1024) {
					throw new Error("Choose an APFS volume or a mounted APFS disk image for sandboxes.");
				}
			} finally {
				await probe.close();
				await rm(join(store, ".sparse"));
			}
		}
		return store;
	} catch (error) {
		await removeEmpty(store);
		throw error;
	}
}

/** An unmounted or substituted volume must never silently start an empty guest. */
export async function checkStore(store: string): Promise<string> {
	if (privateFolder(store, prefix)) return store;
	throw new StorageRefusal(
		"This chat's sandbox folder is unavailable. The owner can reconnect the drive or check its permissions.",
		`The sandbox folder at ${dirname(store)} is unavailable. Reconnect the drive and check its permissions.`,
	);
}

export const missingStore = async (store: string) => !await optionalStat(store);

type Call = (args: string[]) => Promise<string>;
const system = z.object({ paths: z.object({ appRoot: z.string().refine(isAbsolute) }) });

/** The running service supplies its root. Other workspaces and its shared images stay in place. */
export async function appleContainers(call: Call): Promise<string> {
	const { paths } = system.parse(JSON.parse(await call(["system", "status", "--format", "json"])));
	return join(await realpath(paths.appRoot), "containers");
}

const appleRoot = (containers: string, name: string) => join(containers, name, "rootfs.ext4");
const externalRoot = (store: string, name: string) => join(store, name, "rootfs.ext4");
const staging = (store: string, name: string) => join(store, name, ".starting");
const guestName = /^neuve-[a-f0-9]{12}-[1-9]\d*$/;

/** These directories live outside all guest mounts. Only an unpublished or already saved guest can leave one. */
export function pendingGuest(store: string, name: string) {
	const base = join(store, name);
	if (!guestName.test(name) || !privateFolder(base, name)) return;
	if (privateFolder(staging(store, name), ".starting")) return "starting";
	if (privateFolder(join(base, ".removing"), ".removing")) return "removing";
}

export async function pendingGuests(store: string) {
	if (await missingStore(store)) return [];
	return (await readdir(await checkStore(store))).filter(name => pendingGuest(store, name));
}

/** An engine can lose a guest outside Neuve. A directory with its data is never safe to reuse. */
export async function hasGuestData(base: string) {
	return (await readdir(base)).some(entry => ["lanes", "cache", "rootfs.ext4"].includes(entry));
}

function placementFailure(error: unknown): never {
	if (error instanceof StorageRefusal) throw error;
	throw new StorageRefusal(
		"Could not prepare sandbox storage. The owner can check the drive’s free space and folder permissions.",
		String(error),
	);
}

async function beginGuest(store: string, name: string) {
	const base = join(await checkStore(store), name);
	if (!guestName.test(name)) throw new Error("Unexpected sandbox name.");
	if (privateFolder(base, name)) {
		if (pendingGuest(store, name)) throw new StorageRefusal("The earlier sandbox still needs cleanup.");
		if (await hasGuestData(base)) await rename(base, `${base}.kept-${randomUUID()}`);
	}
	// Finder can leave a .DS_Store in an otherwise empty directory.
	if (!privateFolder(base, name)) await mkdir(base, { mode: 0o700 });
	try {
		await mkdir(staging(store, name), { mode: 0o700 });
	} catch (error) {
		await removeEmpty(base);
		throw error;
	}
	return base;
}

/** No clone or agent can attach before the new disk and guest have both been verified. */
export async function publishGuest(store: string, name: string) {
	await rmdir(staging(store, name));
}

/** Mark the saved guest before the engine loses its labels, so a failed unlink is retryable. */
export async function markRemoval(store: string, name: string, kata: boolean) {
	const base = await guestFolder(store, name, kata);
	if (!pendingGuest(store, name)) await mkdir(join(base, ".removing"), { mode: 0o700 });
}

/** A saved teardown never authorizes removing work from a later run of the same guest. */
export async function cancelRemoval(store: string, name: string) {
	if (pendingGuest(store, name) === "removing") await rmdir(join(store, name, ".removing"));
}

/**
 * Apple's container materializes its sparse ext4 disk on first boot. Only a new guest running
 * sleep may be placed, stopped, before any chat attaches. Replace the original atomically after
 * a complete sparse copy. A failed copy leaves the engine's original intact.
 */
export async function stageAppleDisk(store: string, name: string) {
	await beginGuest(store, name).catch(placementFailure);
	const target = externalRoot(store, name);
	const partial = join(staging(store, name), "rootfs.ext4");
	return async (call: Call, signal?: AbortSignal) => {
		const source = appleRoot(await appleContainers(call), name);
		const link = source + "." + randomUUID();
		const original = await lstat(source);
		if (!original.isFile() || await realpath(source) !== source) throw new Error("Unexpected Apple container disk layout.");
		const copy = Bun.spawn(["/bin/cp", "-c", source, partial], {
			stdin: "ignore", stdout: "ignore", stderr: "pipe", ...(signal ? { signal } : {}),
		});
		const [message, code] = await Promise.all([new Response(copy.stderr).text(), copy.exited]);
		if (code !== 0 || (await lstat(partial)).size !== original.size) {
			throw new StorageRefusal(
				"Could not copy the sandbox disk. The owner can check the drive’s free space and folder permissions.",
				`Could not place the sandbox disk. ${message.trim()}`,
			);
		}
		await rename(partial, target);
		try {
			await symlink(target, link);
			await rename(link, source);
		} catch (error) {
			await rm(link, { force: true });
			await rm(target, { force: true });
			throw error;
		}
	};
}

/** Only inventory may count the original disk while a fresh guest is being placed. */
export async function appleDisk(containers: string, name: string, store?: string, inventory = false) {
	const block = appleRoot(containers, name);
	const starting = !!store && inventory && pendingGuest(store, name) === "starting";
	const path = await realpath(block).catch(async (error: NodeJS.ErrnoException) => {
		if (!starting || error.code !== "ENOENT" || await optionalStat(block)) throw error;
		// The engine can list a new guest before its first disk has materialized.
		return undefined;
	});
	if (!path) return { info: await lstat(staging(store!, name)), folder: dirname(store!), external: false, starting: true };
	if (store && path !== externalRoot(await checkStore(store), name) && !(starting && path === block)) {
		throw new StorageRefusal("The sandbox disk does not match the channel’s storage folder.");
	}
	const info = await stat(path);
	if (!info.isFile()) throw new StorageRefusal("The sandbox disk is unavailable.");
	return { info, folder: dirname(dirname(path)), external: path !== block, starting };
}

/** A Kata guest gets its own empty work and cache directories, never a host checkout. */
export async function kataVolumes(store: string, name: string, lanes?: string) {
	const base = await beginGuest(store, name).catch(placementFailure);
	// Match the host account so private Git directories remain measurable and removable after shutdown.
	const mounts = ["--user", `${process.getuid!()}:${process.getgid!()}`, "--env", "HOME=/home/neuve"];
	try {
		for (const [part, target] of [["cache", "/home/neuve/.cache"], ["lanes", lanes]] as const) {
			const source = join(base, part);
			await mkdir(source, { mode: 0o700 });
			if (!target) continue;
			if (source.includes(":") || target.includes(":")) throw new StorageRefusal("Choose a folder without a colon for Kata.");
			mounts.push("--volume", `${source}:${target}:rw`);
		}
		return mounts;
	} catch (error) {
		await discardGuest(store, name, true);
		return placementFailure(error);
	}
}

/** Recheck the bind sources as well as their parent. Docker would recreate a missing directory on start. */
export async function guestFolder(store: string, name: string, kata: boolean, partial = false) {
	const base = join(await checkStore(store), name);
	if (!guestName.test(name) || !privateFolder(base, name)) {
		throw new StorageRefusal("Cannot verify the sandbox folder. Check its ownership and permissions.");
	}
	if (kata) {
		for (const part of ["lanes", "cache"]) {
			const info = await optionalStat(join(base, part));
			if (info ? !info.isDirectory() : !partial) throw new StorageRefusal("Cannot verify the sandbox folders. Check their ownership and permissions.", "Unexpected Kata storage path.");
		}
	}
	return base;
}

async function optionalStat(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
}

/** Some build caches contain read-only trees. Repair only directories, never links or linked files. */
async function writableDirectories(path: string) {
	const entry = await optionalStat(path);
	if (!entry?.isDirectory()) return;
	if ((entry.mode & 0o700) !== 0o700) await chmod(path, 0o700);
	for (const item of await readdir(path, { withFileTypes: true })) {
		if (item.isDirectory()) await writableDirectories(join(path, item.name));
	}
}

/** After the engine has removed the guest, delete just its dedicated disk or bind mounts. */
export async function discardGuest(store: string, name: string, kata: boolean) {
	const phase = pendingGuest(store, name);
	const base = await guestFolder(store, name, kata, !!phase);
	if (kata) {
		for (const part of ["lanes", "cache"]) {
			const path = join(base, part);
			try {
				await rm(path, { recursive: true, force: true });
			} catch (error) {
				if (!["EPERM", "EACCES", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code!)) throw error;
				await writableDirectories(path);
				await rm(path, { recursive: true, force: true });
			}
		}
	} else {
		const file = await optionalStat(externalRoot(store, name));
		if (file && !file.isFile()) throw new Error("Unexpected Apple container disk layout.");
		await rm(externalRoot(store, name), { force: !!phase });
		if (phase === "starting") await rm(join(staging(store, name), "rootfs.ext4"), { force: true });
	}
	if (phase) await rmdir(join(base, "." + phase));
	await removeEmpty(base);
}

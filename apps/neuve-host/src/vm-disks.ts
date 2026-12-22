import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { privateFolder } from "./storage-folder";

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
					throw new Error("Choose an APFS volume or a mounted APFS disk image for microVMs.");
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
	throw new Error(`The microVM folder at ${dirname(store)} is unavailable. Reconnect the drive and check its permissions.`);
}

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

/**
 * Apple's container materializes its sparse ext4 disk on first boot. Only a new guest running
 * sleep may be placed, stopped, before any chat attaches. Replace the original atomically after
 * a complete sparse copy. A failed copy leaves the engine's original intact.
 */
export async function stageAppleDisk(store: string, name: string) {
	const target = externalRoot(await checkStore(store), name);
	const directory = staging(store, name);
	const partial = join(directory, "rootfs.ext4");
	await mkdir(dirname(target), { mode: 0o700 });
	try {
		await mkdir(directory, { mode: 0o700 });
	} catch (error) {
		await removeEmpty(dirname(target));
		throw error;
	}
	return {
		async place(call: Call, signal?: AbortSignal) {
			const source = appleRoot(await appleContainers(call), name);
			const link = source + "." + randomUUID();
			const original = await lstat(source);
			if (!original.isFile() || await realpath(source) !== source) throw new Error("Unexpected Apple container disk layout.");
			const copy = Bun.spawn(["/bin/cp", "-c", source, partial], {
				stdin: "ignore", stdout: "ignore", stderr: "pipe", ...(signal ? { signal } : {}),
			});
			const [message, code] = await Promise.all([new Response(copy.stderr).text(), copy.exited]);
			if (code !== 0 || (await lstat(partial)).size !== original.size) {
				throw new Error(`Could not place the microVM disk. ${message.trim()}`);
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
		},
		async [Symbol.asyncDispose]() {
			await rm(partial, { force: true });
			await removeEmpty(directory);
			await removeEmpty(dirname(target));
		},
	};
}

/** Only inventory may count the original disk while a fresh guest is being placed. */
export async function appleDisk(containers: string, name: string, store?: string, inventory = false) {
	const block = appleRoot(containers, name);
	const starting = !!store && inventory && privateFolder(staging(store, name), ".starting");
	const path = await realpath(block);
	if (store && path !== externalRoot(await checkStore(store), name) && !(starting && path === block)) {
		throw new Error("The microVM disk does not match the channel’s storage folder.");
	}
	const info = await stat(path);
	if (!info.isFile()) throw new Error("The microVM disk is unavailable.");
	return { info, folder: dirname(dirname(path)), external: path !== block, starting };
}

/** A Kata guest gets its own empty work and cache directories, never a host checkout. */
export async function kataVolumes(store: string, name: string, lanes?: string) {
	const base = join(await checkStore(store), name);
	await mkdir(base, { mode: 0o700 });
	// Match the host account so private Git directories remain measurable and removable after shutdown.
	const mounts = ["--user", `${process.getuid!()}:${process.getgid!()}`, "--env", "HOME=/home/neuve"];
	try {
		for (const [part, target] of [["cache", "/home/neuve/.cache"], ["lanes", lanes]] as const) {
			const source = join(base, part);
			await mkdir(source, { mode: 0o700 });
			if (!target) continue;
			if (source.includes(":") || target.includes(":")) throw new Error("Choose a folder without a colon for Kata.");
			mounts.push("--volume", `${source}:${target}:rw`);
		}
		return mounts;
	} catch (error) {
		for (const part of ["lanes", "cache"]) await removeEmpty(join(base, part));
		await removeEmpty(base);
		throw error;
	}
}

/** Recheck the bind sources as well as their parent. Docker would recreate a missing directory on start. */
export async function guestFolder(store: string, name: string, kata: boolean) {
	const base = join(await checkStore(store), name);
	if (!/^neuve-[a-f0-9]{12}-[1-9]\d*$/.test(name) || !privateFolder(base, name)) {
		throw new Error("Unexpected microVM storage path.");
	}
	if (kata) {
		for (const part of ["lanes", "cache"]) {
			if (!(await lstat(join(base, part))).isDirectory()) throw new Error("Unexpected Kata storage path.");
		}
	}
	return base;
}

/** After the engine has removed the guest, delete just its dedicated disk or bind mounts. */
export async function discardGuest(store: string, name: string, kata: boolean) {
	const base = await guestFolder(store, name, kata);
	if (kata) {
		for (const part of ["lanes", "cache"]) await rm(join(base, part), { recursive: true });
	} else {
		await rm(externalRoot(store, name));
	}
	await removeEmpty(base);
}

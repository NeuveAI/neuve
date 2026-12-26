/**
 * The team's directory served by this host on its tailnet listener, at `/directory`, with the
 * same API as services/directory. Tailscale names every caller, so it needs no team secret: a host
 * publishes only under its own machine name and login, and shares only as its owner.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { SharedWork } from "@neuve/records-core/shared-work";

import type { LobbyDown, LobbyUp, Presence, Share } from "@ace/directory/protocol";
import { PING, PONG } from "@ace/directory/protocol";

import * as catalog from "./catalog";
import { failure, log } from "./log";
import { snapshot } from "./sqlite-snapshot";
import { storageParent } from "./projects";
import { privateFolder } from "./storage-folder";

/** Older lifecycle events are pruned; a host resuming from before them reads listings again. */
const RETAIN = 30 * 24 * 60 * 60_000;
/** A busy project still keeps a bounded log. */
const CAP = 2000;
const NAME = 256;
const HOST = /^\/hosts\/([A-Za-z0-9._-]{1,128})$/;
const LOBBY = /^\/lobbies\/([^/]{1,1024})$/;

/** Applied in order and counted in `user_version`. Never edit one that has shipped. */
const MIGRATIONS = [
	`CREATE TABLE hosts (name TEXT PRIMARY KEY, host TEXT NOT NULL);
	CREATE TABLE channels (id TEXT PRIMARY KEY, host TEXT NOT NULL, listing TEXT NOT NULL);
	CREATE INDEX channels_host ON channels (host);
	CREATE TABLE shares (
		project TEXT NOT NULL,
		person TEXT NOT NULL,
		shared_by TEXT NOT NULL,
		at INTEGER NOT NULL,
		PRIMARY KEY (project, person)
	);
	CREATE TABLE lobbies (project TEXT PRIMARY KEY, seq INTEGER NOT NULL);
	CREATE TABLE events (
		project TEXT NOT NULL,
		seq INTEGER NOT NULL,
		at INTEGER NOT NULL,
		event TEXT NOT NULL,
		PRIMARY KEY (project, seq)
	);
	CREATE INDEX events_at ON events (at);`,
];

/** Who Tailscale says is calling. */
export type Caller = { login: string; host: string };

/** A lobby socket's state; presence stays in memory, as in services/directory. */
export type Seat = {
	project: string;
	caller: Caller;
	host?: string;
	process?: string;
	presence: Presence | null;
};

type Socket = Bun.ServerWebSocket<{ lobby?: Seat }>;

type Publication = { login: string; github?: string; address?: string; channels: { id: string }[] };

let db: { path: string; identity: string; local?: Database } | undefined;
const seated = new Map<string, Set<Socket>>();

const placements = new SharedWork<void>();
const prefix = "Neuve team-";
const filename = "directory.sqlite";
const entry = () => join(catalog.home, filename);

export function isServing(): boolean {
	return !!lstatSync(entry(), { throwIfNoEntry: false });
}

/** The workspace entry is the original database or one link to the host's private copy. */
function location(): string {
	const path = entry();
	if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
	const selected = readlinkSync(path);
	if (!isAbsolute(selected) || basename(selected) !== filename || !basename(dirname(selected)).startsWith(prefix)) {
		throw new Error("Unrecognized team directory location.");
	}
	return selected;
}

function check(path: string) {
	const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if ((path !== entry() && !privateFolder(dirname(path), prefix))
		|| !file?.isFile()) {
		throw new Error("Team directory storage is unavailable. Reconnect the drive and check its permissions.");
	}
	// A remount can change the device number. Without a birth time, keep requiring the same device.
	const origin = path !== entry() && file.birthtimeNs > 0n ? `born:${file.birthtimeNs}` : `device:${file.dev}`;
	const identity = `${origin}:${file.ino}`;
	if (db && (db.path !== path || db.identity !== identity)) {
		throw new Error("The team directory file changed. Reconnect the original drive, or restart the workspace to accept a restored file.");
	}
	return identity;
}

function missing(path: string) {
	return path !== entry() && (!db || db.path === path) && !lstatSync(path, { throwIfNoEntry: false });
}

function connect(path: string, mode: "serve" | "new" | "copy" = "serve") {
	const sql = new Database(path, { create: mode === "new", readwrite: true, strict: true });
	try {
		// A move renames one file. Keep its changes in that file until the serving connection opens.
		sql.run(mode === "serve" ? "PRAGMA journal_mode = WAL" : "PRAGMA journal_mode = DELETE");
		const version = sql.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
		if (version < MIGRATIONS.length) sql.transaction(() => {
			for (const migration of MIGRATIONS.slice(version)) sql.run(migration);
			sql.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
		})();
		return sql;
	} catch (error) {
		sql.close();
		throw error;
	}
}

/** Keep the default database open. A selected volume must be ejectable between requests. */
function withDirectory<T>(use: (sql: Database) => T): T {
	const path = location();
	const identity = check(path);
	if (db?.local) return use(db.local);
	const sql = connect(path);
	db ??= { path, identity };
	if (path === entry()) {
		db.local = sql;
		return use(sql);
	}
	using external = sql;
	return use(external);
}

function clearSidecars(path: string) {
	for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

/** Remove only the database and SQLite sidecars in a store we provisioned. */
function forget(path: string) {
	rmSync(path, { force: true });
	clearSidecars(path);
	if (path !== entry()) {
		try { rmdirSync(dirname(path)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; }
	}
}

/** The sole directory writer cannot yield between copying the live data and replacing its entry. */
function place(parent: string | null, source?: string) {
	const base = entry();
	if (source) {
		check(source);
		if ((source === base ? null : dirname(dirname(source))) === parent) return;
	}
	const store = mkdtempSync(join(parent ?? catalog.home, prefix));
	const target = join(store, filename);
	const stage = join(catalog.home, `.directory-${randomUUID()}`);
	try {
		if (!privateFolder(store, prefix)) throw new Error("Choose a private, writable folder on a local disk.");
		if (source) snapshot(source, target);
		connect(target, source ? "copy" : "new").close();
		if (parent) symlinkSync(target, stage);
		db?.local?.close();
		db = undefined;
		// A crash after switching away can leave an earlier default database's WAL here.
		if (!parent) clearSidecars(base);
		renameSync(parent ? stage : target, base);
	} catch (error) {
		rmSync(stage, { force: true });
		forget(target);
		throw error;
	}
	try {
		if (source === base) clearSidecars(base);
		else if (source) forget(source);
		if (!parent) rmdirSync(store);
	} catch (error) {
		log("warn", "directory.cleanup.failed", { message: (error as Error).message });
	}
	log("info", "directory.placed", { external: !!parent, moved: !!source });
}

async function choose(folder: string | null, creating: boolean) {
	const { outcome } = await placements.run({
		scope: entry(), key: JSON.stringify([creating, folder]),
		run: async () => {
			const parent = folder === null ? null : await storageParent(folder);
			if (creating === isServing()) throw new Error("The team directory changed. Refresh Team settings.");
			place(parent, creating ? undefined : location());
			return { kind: "succeeded", value: undefined };
		},
	});
	if (outcome.kind === "failed") throw outcome.error;
}

/** Start serving or rejoin an existing directory. Only an explicit move changes an existing location. */
export async function create(folder?: string) {
	if (folder || !isServing()) await choose(folder ?? null, true);
	withDirectory(() => log("info", "directory.serve", {}));
}

export const relocate = (folder: string | null) => choose(folder, false);

/** A missing drive can be disconnected explicitly. Its database must never be deleted on reconnect. */
export function remove(forgetMissing = false): void {
	if (!isServing()) return;
	const path = location();
	if (forgetMissing) {
		if (!missing(path)) throw new Error("The team directory changed. Refresh Team settings.");
	} else check(path);
	for (const sockets of seated.values()) for (const socket of sockets) socket.close(1001, "gone");
	seated.clear();
	db?.local?.close();
	db = undefined;
	if (!forgetMissing) forget(path);
	if (path !== entry()) rmSync(entry());
	log("info", "directory.removed", { forgetMissing });
}

function shares(sql: Database) {
	return sql.query<Share, []>('SELECT project, person, shared_by AS "by", at FROM shares').all();
}

/** The project shares stopping deletes and, for the operator alone, the storage choice. */
export function status(owner: boolean) {
	if (!isServing()) return { serving: false, shares: [] };
	const storage: { storageFolder?: string | null; storageMissing?: boolean } = {};
	try {
		const path = location();
		if (owner) {
			storage.storageFolder = path === entry() ? null : dirname(dirname(path));
			if (missing(path)) storage.storageMissing = true;
		}
		return { serving: true, shares: withDirectory(shares), ...storage };
	} catch (error) {
		return { serving: true, shares: [], ...storage, ...(owner ? { storageError: (error as Error).message } : {}) };
	}
}

/**
 * Requests under `/directory`, with `path` the rest; `members` runs when a host publishes for the
 * first time or leaves, so this host's own views follow at once.
 */
export async function handle(
	path: string,
	request: Request,
	caller: Caller,
	members: () => void,
): Promise<Response> {
	if (!isServing()) return new Response("This host serves no directory", { status: 404 });
	if (path === "/" && request.method === "GET") return Response.json(withDirectory(read));
	const host = HOST.exec(path)?.[1];
	if (host && request.method === "PUT") {
		const publication = await request.json() as Publication;
		// Tailscale vouches for the machine and its owner, so neither can be claimed for another.
		if (host !== caller.host || publication.login !== caller.login) {
			return new Response("Hosts publish only as themselves", { status: 403 });
		}
		const known = withDirectory((sql) => {
			const existing = sql.query("SELECT 1 FROM hosts WHERE name = ?").get(host);
			publish(sql, host, publication);
			return existing;
		});
		if (!known) members();
		return new Response(null, { status: 204 });
	}
	if (host && request.method === "DELETE") {
		if (host !== caller.host) {
			return new Response("Hosts leave only as themselves", { status: 403 });
		}
		withDirectory((sql) => sql.transaction(() => {
			sql.run("DELETE FROM hosts WHERE name = ?", [host]);
			sql.run("DELETE FROM channels WHERE host = ?", [host]);
		})());
		members();
		return new Response(null, { status: 204 });
	}
	if (path === "/shares" && request.method === "POST") {
		const { project, person, by, shared } = await request.json() as Omit<Share, "at"> & {
			shared: boolean;
		};
		if (by !== caller.login) return new Response("Share only as yourself", { status: 403 });
		withDirectory((sql) => {
			if (shared) sql.run("INSERT OR REPLACE INTO shares VALUES (?, ?, ?, ?)", [project, person, by, Date.now()]);
			else sql.run("DELETE FROM shares WHERE project = ? AND person = ?", [project, person]);
		});
		return new Response(null, { status: 204 });
	}
	return new Response("Not found", { status: 404 });
}

/** The project a lobby upgrade asks for, or undefined when `path` isn't a lobby. */
export function lobbyOf(path: string): string | undefined {
	const project = LOBBY.exec(path)?.[1];
	if (!project) return;
	try {
		return decodeURIComponent(project);
	} catch {
		return;
	}
}

function read(sql: Database) {
	return {
		hosts: sql.query<{ host: string }, []>("SELECT host FROM hosts").all().map((row) =>
			JSON.parse(row.host)
		),
		channels: sql.query<{ listing: string }, []>("SELECT listing FROM channels").all().map((row) =>
			JSON.parse(row.listing)
		),
		shares: shares(sql),
	};
}

/** Each publication replaces the host's whole channel set. */
function publish(sql: Database, name: string, { channels, ...rest }: Publication) {
	sql.transaction(() => {
		sql.run("INSERT OR REPLACE INTO hosts VALUES (?, ?)", [
			name,
			JSON.stringify({ ...rest, name, seen: Date.now() }),
		]);
		sql.run("DELETE FROM channels WHERE host = ?", [name]);
		using insert = sql.prepare("INSERT OR REPLACE INTO channels VALUES (?, ?, ?)");
		for (const channel of channels) insert.run(channel.id, name, JSON.stringify(channel));
	})();
}

export function opened(socket: Socket) {
	const { project } = socket.data.lobby!;
	let sockets = seated.get(project);
	if (!sockets) seated.set(project, sockets = new Set());
	sockets.add(socket);
}

export function received(socket: Socket, raw: string | Buffer) {
	try {
		receive(socket, raw);
	} catch (error) {
		// A failed replay or write needs a fresh hello so the client resends unacknowledged events.
		socket.close(1011, "Directory unavailable");
		log("warn", "directory.lobby.failed", failure(error));
	}
}

function receive(socket: Socket, raw: string | Buffer) {
	const seat = socket.data.lobby!;
	const text = String(raw);
	if (text === PING) return void socket.send(PONG);
	const up = JSON.parse(text) as LobbyUp;
	if (up.op === "hello") {
		if (up.host.length > NAME || up.process.length > NAME) {
			return socket.close(1008, "names too long");
		}
		if (up.host !== seat.caller.host) return socket.close(1008, "hosts join only as themselves");
		seat.host = up.host;
		seat.process = up.process;
		// A reconnect can arrive before the same process's previous socket closes.
		for (const old of seated.get(seat.project) || []) {
			const other = old.data.lobby!;
			if (old !== socket && other.host === up.host && other.process === up.process) {
				old.close(1000, "replaced");
			}
		}
		withDirectory((sql) => replay(sql, socket, seat.project, up.since));
		return send(socket, { kind: "presence", people: people(seat.project) });
	}
	if (!seat.host) return socket.close(1008, "hello first");
	if (up.op === "presence") {
		seat.presence = up.presence && { ...up.presence, host: seat.host };
		return broadcast(seat.project, { kind: "presence", people: people(seat.project) });
	}
	const event = { ...up.event, host: seat.host };
	const now = Date.now();
	const seq = withDirectory((sql) => sql.transaction(() => {
		const next = latest(sql, seat.project) + 1;
		sql.run("INSERT OR REPLACE INTO lobbies VALUES (?, ?)", [seat.project, next]);
		sql.run("INSERT INTO events VALUES (?, ?, ?, ?)", [
			seat.project,
			next,
			now,
			JSON.stringify(event),
		]);
		sql.run("DELETE FROM events WHERE project = ? AND (at < ? OR seq <= ?)", [
			seat.project,
			now - RETAIN,
			next - CAP,
		]);
		return next;
	})());
	broadcast(seat.project, { kind: "lifecycle", seq, event });
}

export function left(socket: Socket) {
	const { project, presence } = socket.data.lobby!;
	const sockets = seated.get(project);
	sockets?.delete(socket);
	if (!sockets?.size) seated.delete(project);
	if (presence) broadcast(project, { kind: "presence", people: people(project) });
}

function latest(sql: Database, project: string): number {
	return sql.query<{ seq: number }, [string]>("SELECT seq FROM lobbies WHERE project = ?")
		.get(project)?.seq || 0;
}

function people(project: string): Presence[] {
	return [...seated.get(project) || []].flatMap((socket) => {
		const { presence } = socket.data.lobby!;
		return presence ? [presence] : [];
	});
}

/** Sends the events after `since`, or asks the host to read listings again when they are gone. */
function replay(sql: Database, socket: Socket, project: string, since: number | undefined) {
	const last = latest(sql, project);
	const oldest = sql.query<{ seq: number | null }, [string]>(
		"SELECT min(seq) AS seq FROM events WHERE project = ?",
	).get(project)!.seq;
	const resync = since === undefined || since > last || since < (oldest || last + 1) - 1;
	if (!resync) {
		const rows = sql.query<{ seq: number; event: string }, [string, number]>(
			"SELECT seq, event FROM events WHERE project = ? AND seq > ? ORDER BY seq",
		).all(project, since);
		for (const row of rows) {
			send(socket, { kind: "lifecycle", seq: row.seq, event: JSON.parse(row.event) });
		}
	}
	send(socket, { kind: "synced", seq: last, resync });
}

function send(socket: Socket, down: LobbyDown) {
	socket.send(JSON.stringify(down));
}

function broadcast(project: string, down: LobbyDown) {
	const frame = JSON.stringify(down);
	for (const socket of seated.get(project) || []) if (socket.data.lobby!.host) socket.send(frame);
}

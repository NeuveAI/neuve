import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function vacuumInto(database: DatabaseSync, target: string): void {
	try {
		// INTO includes committed WAL data without changing or stopping the live channel.
		database.exec("PRAGMA synchronous = FULL");
		// exec holds no statement, so the close is real on Bun versions that wait to collect statements.
		database.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
	} finally {
		database.close();
	}
}

/** Copy committed data, including the WAL, to a new file in a private folder and verify it. */
export function snapshot(source: string, target: string): void {
	try {
		vacuumInto(new DatabaseSync(source, { readOnly: true, timeout: 5_000 }), target);
	} catch (error) {
		if ((error as { errcode?: number }).errcode !== 14) throw error;
		// A clean close deletes the WAL, and Apple's SQLite then refuses a read-only open. A normal
		// connection opens it and keeps SQLite's locks, so a channel opening meanwhile can't mix
		// states into the copy. VACUUM INTO writes nothing to the source, and its sidecars go when it closes.
		vacuumInto(new DatabaseSync(source, { timeout: 5_000 }), target);
	}
	chmodSync(target, 0o600);
	const copy = new DatabaseSync(target, { readOnly: true });
	try {
		const rows = copy.prepare("PRAGMA quick_check").all();
		if (rows.length !== 1 || rows[0]!.quick_check !== "ok") {
			throw new Error("The copy failed SQLite's integrity check");
		}
	} finally {
		copy.close();
	}
}

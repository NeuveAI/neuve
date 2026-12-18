import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { Effect } from "effect";
import { resolveStoreLocation } from "@neuve/records-core/capture";
import { readAsItStandsAsync } from "@neuve/records-core/read-only";
import { SharedWork } from "@neuve/records-core/shared-work";
import type { RoutingUsage } from "@neuve/runtime/routing";

import * as catalog from "./catalog";
import { config } from "./config";
import * as projects from "./projects";
import { chatUsage } from "./routing-usage-chats";
import { display, Projection } from "./routing-usage-rows";

const reports = new SharedWork<RoutingUsage>();

/** One local owner report per active workspace. No worker starts, history imports or writes. */
export async function routingUsage(): Promise<RoutingUsage> {
	const key = JSON.stringify([catalog.home, catalog.user, catalog.tailnet]);
	const { outcome } = await reports.run({
		scope: "routing-usage", key,
		run: async () => {
			const value = await collectUsage().catch(() => ({ rows: [], gaps: [{ message: "The workspace catalog could not be read." }] }));
			return { kind: "succeeded", value };
		},
	});
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

async function read<A>(path: string, report: Projection, collect: (database: DatabaseSync) => A) {
	const canonical = realpathSync(path);
	const { withoutLog, value } = await readAsItStandsAsync(path, database => {
		if (realpathSync(path) !== canonical) throw new Error("The store moved during the read.");
		database.exec("BEGIN");
		try { return collect(database); } finally { database.exec("ROLLBACK"); }
	});
	if (withoutLog) report.gaps.add("Some stores have no write-ahead log. Their latest changes could be missing.");
	return value;
}

async function collectUsage(): Promise<RoutingUsage> {
	const rows: RoutingUsage["rows"] = [];
	const gaps: RoutingUsage["gaps"] = [];
	const { home, user } = catalog;
	const own = catalog.list().filter(channel => channel.owner === user && !channel.hosted && !channel.moving &&
		isAbsolute(channel.project) && catalog.owns(channel.id));
	const roots = new Map<string, catalog.Listing[]>();
	const checkouts = await Promise.all(own.map(channel => projects.checkout(channel.project)));
	for (const [index, channel] of own.entries()) {
		const { root } = checkouts[index];
		const group = roots.get(root) ?? [];
		group.push(channel);
		roots.set(root, group);
	}
	if (home === config.home) {
		const opened = await projects.list([]).catch(() => {
			gaps.push({ message: "Some open projects could not be read." });
			return [];
		});
		for (const { path } of opened) if (!roots.has(path)) roots.set(path, []);
	}
	const names = new Set<string>();
	const stores = new Set<string>();
	for (const [path, channels] of roots) {
		const seen = new Set<string>();
		const workspace = display(basename(path), "Project");
		let title = workspace;
		for (let suffix = 2; names.has(title); suffix++) title = workspace + " (" + suffix + ")";
		names.add(title);
		const warnings = new Set<string>();
		const append = (report: Projection) => {
			for (const row of report.rows) rows.push(row);
			for (const gap of report.gaps) warnings.add(gap);
		};
		for (const channel of channels) {
			await setImmediate();
			try {
				if (catalog.home !== home || catalog.user !== user || !catalog.owns(channel.id)) continue;
				const { storage } = catalog.paths(channel);
				if (!existsSync(storage)) {
					if (channel.active) warnings.add("Some chat usage is unavailable.");
					continue;
				}
				if (realpathSync(storage) !== join(realpathSync(home), "channels", channel.id, "channel.sqlite"))
					throw new Error("The channel store is outside this workspace.");
				const report = new Projection(title);
				const label = display(channel.name, "Chat");
				const responses = await read(storage, report, db => chatUsage(db, report, label, channel.active ?? channel.created, seen));
				for (const response of responses) seen.add(response);
				append(report);
			} catch {
				warnings.add("Some chat usage is unavailable.");
			}
		}

		try {
			if (!isAbsolute(path) || !existsSync(join(path, ".git"))) continue;
			const { database, directory } = await Effect.runPromise(resolveStoreLocation(path));
			if (!existsSync(database)) continue;
			const canonical = realpathSync(database);
			if (canonical !== join(realpathSync(dirname(directory)), "neuve", "records.sqlite"))
				throw new Error("The review store is outside this project.");
			if (stores.has(canonical)) continue;
			stores.add(canonical);
			const { reviewUsage } = await import("./routing-usage-reviews");
			const report = new Projection(title);
			await read(database, report, db => reviewUsage(db, report, channels.map(c => c.id)));
			append(report);
		} catch {
			warnings.add("Review usage is unavailable.");
		} finally {
			for (const message of warnings) gaps.push({ workspace: title, message });
		}
	}
	if (catalog.home !== home || catalog.user !== user) throw new Error("The workspace changed during the read.");
	rows.sort((left, right) => right.at.localeCompare(left.at));
	return { rows, gaps };
}

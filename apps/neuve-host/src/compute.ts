/**
 * The cloud compute beta: a hosted channel whose workspace is a container on the team's compute
 * service (services/compute) instead of this host. Its record keeps `hosted`, so clients reach
 * the channel at the service's `/channels/:id` like any hosted channel.
 */
import type { GitCommand } from "@ace/channel/git";
import type { ModelRef } from "@ace/channel/protocol";

import * as catalog from "./catalog";
import { hostedAuth, requireDelegation } from "./client";
import * as directory from "./directory";
import { project as repoOf } from "./github";
import { config } from "./host-config";
import { refusal } from "./http";
import { project } from "./manage";
import { computePreference } from "./preferences";
import { git, workLanes } from "./projects";
import type { Compute } from "./protocol";

/** Startup clones the repository; the service gives its own container 120 seconds to boot. */
const CONNECT_WAIT = 5 * 60_000;

/** The team's directory supplies Cloud compute only when the host has no saved setting. */
export function computeSettings(): Compute {
	if (config.hosted) return { enabled: false, url: null };
	const own = computePreference();
	if (own) return own;
	const team = directory.read().compute;
	return team ? { enabled: true, url: team } : { enabled: false, url: null };
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
	let response: Response;
	try {
		response = await fetch(url, {
			...init,
			headers: { ...(await hostedAuth()), "content-type": "application/json" },
		});
	} catch (error) {
		throw new Error(`Could not reach ${new URL(url).host}: ${(error as Error).message}.`, {
			cause: error,
		});
	}
	if (!response.ok) throw new Error(await refusal(response, "Cloud compute"));
	return await response.json() as T;
}

async function author(root: string): Promise<{ name: string; email: string }> {
	const [name, email] = await Promise.all(
		["user.name", "user.email"].map(async (key) =>
			(await git(root, ["config", "--get", key])).stdout.trim()
		),
	);
	if (!name || !email) {
		throw new Error("Set Git's user.name and user.email for this project to run it in the cloud.");
	}
	return { name, email };
}

/** Whether this host can move a channel in `root` to a cloud workspace. */
export async function available(root: string): Promise<boolean> {
	const { enabled, url } = computeSettings();
	return enabled && !!url && !!(await repoOf(root));
}

type Lane = { path: string; branch: string };

/** A lane a cloud workspace can't check out yet, and why. */
export type Unready = { name: string; path: string; branch?: string; problem: string };

export function listed(lanes: Unready[]): string {
	return lanes.map((lane) => `${lane.name} (${lane.problem})`).join(", ");
}

async function output(dir: string, args: GitCommand): Promise<string> {
	const result = await git(dir, args);
	if (result.status !== 0) {
		throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
	}
	return result.stdout.trim();
}

/** A cloud workspace starts from a fresh clone, so lanes travel only as pushed branches. */
async function lanes(record: catalog.Listing): Promise<{ ready: Lane[]; unready: Unready[] }> {
	const { project: root, id } = record;
	const found = await workLanes(root, catalog.paths(id).lanes, record.lane);
	if (!found.length) return { ready: [], unready: [] };
	const pushed = new Map(
		(await output(root, ["ls-remote", "--heads", "origin", ...found.flatMap(lane => lane.branch ? [lane.branch] : [])])).split("\n")
			.filter(Boolean)
			.map((line) => {
				const [commit, ref] = line.split("\t");
				return [ref!.slice("refs/heads/".length), commit];
			}),
	);
	const unready: Unready[] = [];
	const ready: Lane[] = [];
	for (const { path, name, head, branch } of found) {
		const blocked = (problem: string) =>
			unready.push({ name, path, ...(branch ? { branch } : {}), problem });
		if (!branch) {
			blocked("no branch");
			continue;
		}
		// Untracked files stay on this host.
		const changed = (await output(path, ["diff", "--name-only", "HEAD"])).split("\n")
			.filter(Boolean);
		if (changed.length) {
			const more = changed.length > 3 ? `, and ${changed.length - 3} more` : "";
			blocked(`uncommitted changes to ${changed.slice(0, 3).join(", ")}${more}`);
		} else if (pushed.get(branch) !== head) blocked("not pushed");
		else ready.push({ path, branch });
	}
	return { ready, unready };
}

/** The channel's lanes that must be committed and pushed before it moves to a cloud workspace. */
export async function unready(record: catalog.Listing): Promise<Unready[]> {
	return (await lanes(record)).unready;
}

/**
 * What the compute service needs to adopt a moved channel. The channel's records name paths on
 * this host, so the workspace serves its clone at the same project path.
 */
export async function adoption(record: catalog.Listing) {
	const { url } = computeSettings();
	if (!url || !(await available(record.project))) {
		throw new Error("Moving to a cloud workspace needs Cloud compute and a GitHub project.");
	}
	const { ready, unready } = await lanes(record);
	if (unready.length) {
		throw new Error(
			`The cloud workspace starts from a fresh clone, so commit and push these lanes first, or remove them: ${
				listed(unready)
			}.`,
		);
	}
	return {
		url,
		body: {
			repository: `https://github.com/${await repoOf(record.project)}.git`,
			owner: record.owner,
			author: await author(record.project),
			name: record.name,
			prefix: record.prefix,
			named: record.named,
			model: record.model,
			project: record.project,
			lanes: ready,
			lanesFolder: catalog.paths(record).lanes,
			...(record.lane ? { given: record.lane.path } : {}),
		},
	};
}

/** Creates the channel and its stopped workspace; `start` brings the workspace up. */
export async function create(
	dir: string,
	model: ModelRef | undefined,
	name: string | undefined,
	items?: catalog.Listing["items"],
): Promise<catalog.Listing> {
	requireDelegation();
	const { enabled, url } = computeSettings();
	if (!enabled || !url) throw new Error("Turn on Cloud compute in Settings → Beta first.");
	const root = await project(dir);
	const repo = await repoOf(root);
	if (!repo) throw new Error("Run in cloud needs a project with a GitHub repository.");
	const record: catalog.Listing = {
		...catalog.draft(root, model, name, url),
		...(items?.length ? { items } : {}),
		compute: true,
		stopped: true,
	};
	await call(`${url}/workspaces/${record.id}/init`, {
		method: "POST",
		body: JSON.stringify({
			repository: `https://github.com/${repo}.git`,
			owner: record.owner,
			author: await author(root),
			name: record.name,
			prefix: record.prefix,
			named: record.named,
			model,
		}),
	});
	// The service has the channel now, so its record must exist even if starting fails.
	return catalog.save(record);
}

/** A failed start leaves the channel frozen: it runs nothing and refuses connections. */
export async function frozen(id: string): Promise<boolean> {
	requireDelegation();
	const { hosted } = catalog.read(id);
	return (await call<{ frozen: boolean }>(`${hosted}/workspaces/${id}/status`)).frozen;
}

/** Checkpoints the workspace and stops its container; the chat stays readable while stopped. */
export async function stop(id: string): Promise<void> {
	requireDelegation();
	const { hosted, compute } = catalog.read(id);
	if (!compute) throw new Error("The channel does not run on cloud compute");
	await call(`${hosted}/workspaces/${id}/stop`, { method: "POST", body: "{}" });
	catalog.write({ ...catalog.read(id), stopped: true });
}

/** Starting again after a failure is the retry: the service replaces an incomplete start. */
export async function start(id: string, waiting: (text: string | null) => void): Promise<void> {
	requireDelegation();
	const { hosted, compute } = catalog.read(id);
	if (!compute) throw new Error("The channel does not run on cloud compute");
	// The service restores its checkpoint when it has one; only a workspace without one clones.
	const { checkpoint } = await call<{ checkpoint?: unknown }>(`${hosted}/workspaces/${id}/status`);
	waiting(
		checkpoint
			? "Resuming the cloud workspace from its checkpoint…"
			: "Starting the cloud workspace and cloning the repository…",
	);
	await call(`${hosted}/workspaces/${id}/start`, { method: "POST", body: "{}" });
	catalog.write({ ...catalog.read(id), stopped: undefined });
	waiting("Waiting for the cloud workspace to connect…");
	const deadline = Date.now() + CONNECT_WAIT;
	while (Date.now() < deadline) {
		const status = await call<{ runner: { connected: boolean } | null }>(
			`${hosted}/workspaces/${id}/status`,
		);
		if (status.runner?.connected) return waiting(null);
		await Bun.sleep(2000);
	}
	throw new Error("The cloud workspace started but did not connect within five minutes.");
}

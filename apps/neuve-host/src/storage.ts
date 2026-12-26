import { join } from "node:path";
import type { Options } from "@ace/channel";

import { config } from "./config";
import type { HostRequest } from "./extension-protocol";
import { gateway } from "./loopback";
import { DEFAULT_PROJECTS_FOLDER } from "./preferences";
import type { Diagnostics, VmStorage, WorktreeStorage } from "./protocol";

const cancelled = { changed: false, reason: "The change was declined or cancelled." };
const labels = { projects: "new projects", team: "the locally served team directory", worktrees: "new channels' worktrees", sandboxes: "new sandboxes" };

/** The worker asks the same host as Settings. No command, path or confirmation from the model is a host request. */
export const manageStorage: NonNullable<Options["manageStorage"]> = async (command, confirm, signal) => {
	const host = await gateway(Number(await Bun.file(join(config.home, "host.port")).text()));
	const close = () => host.close();
	signal?.addEventListener("abort", close, { once: true });
	const worktrees = () => host.request<WorktreeStorage>({ op: "worktree-storage" });
	const sandboxes = () => host.request<VmStorage>({ op: "vm-storage" });
	const change = async (request: HostRequest) => {
		signal?.throwIfAborted();
		await host.request(request);
		return { changed: true };
	};
	try {
		signal?.throwIfAborted();
		switch (command.action) {
			case "inspect": {
				if (command.kind === "worktrees") return await worktrees();
				if (command.kind === "sandboxes") return await sandboxes();
				if (command.kind === "projects") return { folder: await host.request<string>({ op: "folder" }) };
				if (command.kind === "team") {
					const { directory } = await host.request<Diagnostics>({ op: "diagnostics" });
					const { serving, storageFolder, storageError, storageMissing } = directory;
					return { serving, storageFolder, storageError, storageMissing };
				}
				const [trees, guests] = await Promise.all([worktrees(), sandboxes()]);
				return { worktrees: trees, sandboxes: guests };
			}
			case "budget": {
				const { gib } = command;
				const budgetBytes = gib === null ? null : Math.round(gib * 2 ** 30);
				if (budgetBytes !== null && (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1)) throw new Error("Choose a valid budget in GiB.");
				if (!await confirm(gib === null ? "Remove the sandbox storage budget?" : `Set the sandbox storage budget to ${gib} GiB? This limits new starts and keeps existing data.`)) return cancelled;
				return await change({ op: "vm-configure", budgetBytes });
			}
			case "sandboxes": {
				const { enabled } = command;
				const question = enabled ? "Turn on sandboxes for new channels?" : "Turn off sandboxes? New channels' agents will run directly on this computer, with your permissions.";
				if (!await confirm(question)) return cancelled;
				return await change({ op: "vm-configure", enabled });
			}
			case "folder": {
				const { kind, folder } = command;
				const choice = folder === undefined ? "Choose a folder on this computer" : `Use ${folder === null ? "the default folder" : JSON.stringify(folder)}`;
				if (!await confirm(`${choice} for ${labels[kind]}?`)) return cancelled;
				const path = folder === undefined ? await host.request<string | null | false>({ op: "folder-pick" }) : folder;
				if (path === false) throw new Error("The system folder picker is unavailable. Choose a folder in Settings.");
				if (path === null && folder === undefined) return cancelled;
				switch (kind) {
					case "worktrees": return await change({ op: "preferences", lanesFolder: path ?? "" });
					case "projects": return await change({ op: "preferences", folder: path ?? DEFAULT_PROJECTS_FOLDER });
					case "sandboxes": return await change({ op: "vm-configure", folder: path });
					case "team": return await change({ op: "directory-storage", folder: path });
				}
			}
			case "prune":
			case "purge": {
				const { kind, action } = command;
				const wanted = new Set(command.targets);
				const targets = [...wanted];
				const trees = kind === "worktrees";
				const items = trees ? (await worktrees()).worktrees : (await sandboxes()).guests;
				const selected = items.filter(item => wanted.has(item.key));
				if (selected.length !== targets.length || selected.some(item => item.state !== (trees ? "ready" : "stopped"))) {
					throw new Error("The selection changed or is in use. Inspect storage again.");
				}
				const list = selected.map(item => {
					const where = "branch" in item ? `${item.branch} in ${item.path}` : item.folder;
					return `#${item.channel}${item.chat ? ", chat " + item.chat : ""} · ${where}`;
				});
				const purge = action === "purge";
				const effect = purge ? "Save drafts and commits in the project first. Anything that cannot be saved stays in place." : "Keep items with unsaved work.";
				if (!await confirm(`${purge ? "Purge" : "Prune"} these ${kind}? ${effect} Removed items lose ignored files, caches and everything a sandbox keeps outside the project.\n${list.join("\n")}`)) return cancelled;
				return await host.request({ op: trees ? "worktree-cleanup" : "vm-cleanup", action, targets, ...(purge && { confirm: true as const }) });
			}
		}
	} finally {
		signal?.removeEventListener("abort", close);
		host.close();
	}
};

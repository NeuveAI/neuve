import { useEffect, useState, useSyncExternalStore } from "react";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Switch,
} from "@ace/ui";
import type {
	Settings,
	StoredWorktree,
	VmCleanup,
	VmGuest,
	VmStorage,
	WorktreeCleanup,
	WorktreeStorage,
} from "@ace/host/protocol";

import { here } from "./desktop";
import { FolderRow } from "./folder-chooser";
import { host } from "./host";
import { decimalNumber } from "./routing-data";
import { Group, Problem, Row, Status, TextRow } from "./settings-layout";

const GIB = 2 ** 30;
const rounded = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function size(bytes: number) {
	if (!bytes || bytes >= GIB) return `${rounded.format(bytes / GIB)} GiB`;
	return bytes >= 2 ** 20
		? `${Math.round(bytes / 2 ** 20)} MiB`
		: `${Math.max(1, Math.round(bytes / 2 ** 10))} KiB`;
}

/** What `items` hold together, with a plus when some were not measured. */
function total(items: { bytes: number | null }[]) {
	const known = items.flatMap((item) => item.bytes === null ? [] : [item.bytes]);
	if (!known.length) return "size unknown";
	return `${size(known.reduce((sum, bytes) => sum + bytes, 0))}${known.length < items.length ? "+" : ""}`;
}

/** What the list says of an item's state. One ready to clean needs no word. */
const states: Record<VmGuest["state"] | StoredWorktree["state"], string> = {
	starting: "Starting",
	running: "Running",
	stopped: "",
	kept: "Container gone · Files kept",
	ready: "",
	busy: "In use",
	external: "Not managed by Neuve",
	locked: "Locked in Git",
	changed: "Changed since it was made",
	missing: "Folder missing",
};

/** What the list calls one kind of stored work, and what purging does to it. */
type Words = { title: string; one: string; many: string; purge: string };

const sandboxes: Words = {
	title: "Sandboxes",
	one: "sandbox",
	many: "sandboxes",
	purge: "Drafts and commits in sandboxes are saved in the project first. Each chat restores them when it next runs, or says where they are if its branch has moved on. A sandbox whose work can't be saved is kept. Ignored files, caches and everything else in them are lost.",
};

const worktrees: Words = {
	title: "Worktrees",
	one: "worktree",
	many: "worktrees",
	purge: "Uncommitted changes in worktrees are saved in the project first. Each chat restores them when it next runs, unless its branch has moved on. A worktree whose changes can't be saved is kept. Branches stay. Ignored files and caches are lost.",
};

const count = (value: number, { one, many }: Words) => `${value} ${value === 1 ? one : many}`;

/** The bytes in a typed number of GiB, or null for no limit. */
function budgetOf(text: string) {
	if (!text) return null;
	const bytes = Math.round(decimalNumber(text) * GIB);
	if (bytes > 0 && Number.isSafeInteger(bytes)) return bytes;
	throw new Error("Enter a size in GiB above 0, or leave it empty for no limit.");
}

/** Where agents run, and what turning sandboxes off does. */
function effect({ available, enabled, hosted }: VmStorage) {
	if (hosted) {
		return `${enabled ? "Off pauses new agent starts" : "New agent starts are paused"}. Running agents and chat continue.`;
	}
	if (available) return `For new channels. Off runs their agents directly on ${here}, with your permissions.`;
	return enabled
		? "No VM runtime is available. New channels can't start until it returns or you turn this off."
		: `No VM runtime is available, so new channels' agents run directly on ${here}, with your permissions.`;
}

const locations: Record<VmStorage["runtime"], string> = {
	apple: "For new channels, on an APFS volume",
	kata: "For new channels' work and caches. Docker keeps its images where they are.",
	kvm: "For new channels",
};

/**
 * What the host answers `op` with, measured only while `shown`, and again whenever the host announces
 * a change. A failed read keeps the last answer.
 */
function useStorage<T extends VmStorage | WorktreeStorage>(op: "vm-storage" | "worktree-storage", shown: boolean) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [retry, setRetry] = useState(0);
	const [result, setResult] = useState<{ storage?: T; error?: string; reading?: boolean }>({});
	useEffect(() => {
		if (!shown || status !== "open") return;
		let active = true;
		setResult(({ storage }) => ({ storage, reading: true }));
		host.request<T>({ op }).then(
			(storage) => active && setResult({ storage }),
			(error: Error) => active && setResult(({ storage }) => ({ storage, error: error.message })),
		);
		return () => {
			active = false;
		};
	}, [op, shown, status, version, retry]);
	return {
		...result,
		refresh: () => setRetry((value) => value + 1),
		/** Shows a saved change at once, since measuring again can take a while. */
		show: (change: Partial<T>) =>
			setResult((last) => last.storage ? { ...last, storage: { ...last.storage, ...change } } : last),
	};
}

/**
 * Where new channels keep their worktrees and sandboxes, and the one list of what every channel
 * already keeps. Only the host's own operator gets more than the lanes folder.
 */
export function StorageSettings({ settings, active, offline }: {
	settings?: Settings;
	active: boolean;
	offline: boolean;
}) {
	const operator = !!settings?.canManageSandboxes;
	const [managing, setManaging] = useState(false);
	const vm = useStorage<VmStorage>("vm-storage", operator && active);
	// Sizing worktrees is slow, so they are read only while listed.
	const lanes = useStorage<WorktreeStorage>("worktree-storage", operator && managing);
	const [action, setAction] = useState<{ busy?: boolean; error?: string }>({});
	const { storage, error, reading } = vm;
	const budget = storage?.budgetBytes ?? null;
	const inState = (state: VmGuest["state"]) => storage?.guests.filter((guest) => guest.state === state).length ?? 0;
	const starting = inState("starting");
	const running = inState("running");
	const kept = inState("kept");

	async function configure(change: Partial<Pick<VmStorage, "enabled" | "folder" | "budgetBytes">>) {
		await host.request({ op: "vm-configure", ...change });
		vm.show(change);
	}

	async function toggle(enabled: boolean) {
		setAction({ busy: true });
		try {
			await configure({ enabled });
			setAction({});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	const stores: Store[] = [
		{
			...lanes,
			words: worktrees,
			problem: lanes.storage?.problem,
			items: lanes.storage?.worktrees.map((worktree) => ({
				...worktree,
				label: `#${worktree.channel}${worktree.chat === null ? "" : `, chat ${worktree.chat}`}`,
				state: states[worktree.state],
				about: `${worktree.project.split("/").pop() || worktree.project} · ${worktree.branch ?? "Detached HEAD"}`,
				ready: worktree.state === "ready",
			})),
			clean: async (request) => {
				const { removed, kept } = await host.request<WorktreeCleanup>({ op: "worktree-cleanup", ...request });
				return { removed, kept: kept.map(({ path, reason }) => ({ name: path, reason })) };
			},
		},
		{
			...vm,
			words: sandboxes,
			problem: storage?.problem,
			items: storage?.guests.map((guest) => ({
				...guest,
				label: `#${guest.channel}, chat ${guest.chat}`,
				state: states[guest.state],
				ready: storage.available && guest.state === "stopped",
			})),
			clean: async (request) => {
				const { removed, kept } = await host.request<VmCleanup>({ op: "vm-cleanup", ...request });
				return {
					removed,
					kept: kept.map(({ channel, chat, reason }) => ({ name: `#${channel}, chat ${chat}`, reason })),
				};
			},
		},
	];

	return (
		<Group
			title="Storage"
			action={operator && <Manage stores={stores} open={managing} onOpenChange={setManaging} offline={offline} />}
		>
			<FolderRow
				label="Lanes folder"
				description="Where new channels keep their worktrees. Existing ones stay where they are."
				placeholder="Default"
				saved={settings?.lanesFolder}
				disabled={offline}
				onSave={async (value) => {
					await host.request({ op: "preferences", lanesFolder: value });
				}}
			/>
			{operator && (
				<>
					<Row
						id="sandboxes-label"
						label="Run agents in sandboxes"
						description={storage && effect(storage)}
						footer={action.error && <Problem>{action.error}</Problem>}
					>
						<Switch
							aria-labelledby="sandboxes-label"
							checked={!!storage?.enabled}
							// Without a runtime the host refuses on, but always accepts off.
							disabled={!storage || offline || action.busy || (!storage.available && !storage.enabled)}
							onCheckedChange={(enabled) => void toggle(enabled)}
						/>
					</Row>
					<FolderRow
						label="Sandbox folder"
						description={storage && locations[storage.runtime]}
						placeholder="Default"
						reset
						saved={storage && (storage.folder ?? "")}
						disabled={offline}
						onSave={(value) => configure({ folder: value || null })}
					/>
					<TextRow
						label="Sandbox budget (GiB)"
						description="Worktrees don't count. Once it is full, no new sandbox starts. Running ones continue."
						placeholder="No limit"
						inputMode="decimal"
						className="h-7 w-24 text-xs tabular-nums"
						saved={storage && (budget === null ? "" : String(Number((budget / GIB).toPrecision(6))))}
						disabled={offline}
						onSave={async (value) => configure({ budgetBytes: budgetOf(value) })}
					/>
					<Row
						label="Sandbox storage used"
						description={storage && [
							storage.bytes === null
								? "Size unknown"
								: `${size(storage.bytes)}${budget === null ? "" : ` of ${size(budget)}`}`,
							storage.guests.length ? count(storage.guests.length, sandboxes) : !storage.problem && "No sandboxes",
							starting > 0 && `${starting} starting`,
							running > 0 && `${running} running`,
							kept > 0 && `${kept} with files kept`,
						].filter(Boolean).join(" · ")}
						footer={
							<>
								{storage && storage.bytes !== null && budget !== null && storage.bytes >= budget && (
									<p className="text-xs/relaxed text-warning-strong">The budget is full.</p>
								)}
								{!storage && reading && !offline && <Status>Loading…</Status>}
								{storage?.problem && <Problem>{storage.problem}</Problem>}
								{error && !offline && <Problem>{error}</Problem>}
							</>
						}
					>
						{!offline && (error || storage?.problem) && (
							<Button variant="outline" onClick={vm.refresh}>{reading ? "Measuring…" : "Try again"}</Button>
						)}
					</Row>
				</>
			)}
		</Group>
	);
}

/** A sandbox or worktree as the list shows it. Only a `ready` one can be picked. */
type Item = {
	key: string;
	folder: string;
	label: string;
	/** Why it can't be picked, empty when nothing about it stands in the way. */
	state: string;
	/** What else identifies it. */
	about?: string;
	/** Where it is, when `folder` alone doesn't say. */
	path?: string;
	ready: boolean;
	bytes: number | null;
};

type Cleaned = { removed: number; kept: { name: string; reason: string }[] };

/** One kind of stored work: what its last read found, and how to read and clean it. */
type Store = {
	words: Words;
	/** Absent until the first read answers. */
	items?: Item[];
	reading?: boolean;
	/** Why the last read failed. The items are then from an earlier one. */
	error?: string;
	/** Why some of it could not be measured. */
	problem?: string;
	refresh: () => void;
	clean: (request: { action: "prune" | "purge"; targets: string[]; confirm?: true }) => Promise<Cleaned>;
};

/** How cleaning one kind ended. */
type Result = Cleaned & { words: Words; error?: string };

/**
 * Lists every kind of stored work by folder and prunes or purges the ones a person picks. Nothing is
 * picked for them, and only ready ones are ever sent. A pick ends when its item can no longer be
 * cleaned, and doesn't return with it. Closing it stops no cleanup.
 * A failed read locks its own kind, since that list may be old. When only some storage could not be
 * measured, what was measured can still be cleaned.
 */
function Manage({ stores, open, onOpenChange, offline }: {
	stores: Store[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	offline: boolean;
}) {
	const [confirming, setConfirming] = useState(false);
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	const [action, setAction] = useState<{ busy?: "prune" | "purge"; done?: Result[] }>({});
	const pickable = new Set(
		stores.flatMap(({ items, error }) => error ? [] : items?.filter((item) => item.ready).map((item) => item.key) ?? []),
	);
	const lasting = [...picked].filter((key) => pickable.has(key));
	// Set while rendering, so no frame shows or sends a pick that has ended.
	if (lasting.length < picked.size) {
		setPicked(new Set(lasting));
		if (!lasting.length) setConfirming(false);
	}
	const cleaning = stores.map((store) => ({
		...store,
		chosen: store.items?.filter((item) => picked.has(item.key)) ?? [],
	})).filter(({ chosen }) => chosen.length);
	const chosen = cleaning.flatMap((store) => store.chosen);
	const summary = cleaning.map((store) => count(store.chosen.length, store.words)).join(" and ") || "0 items";
	const locked = offline || !!action.busy || !chosen.length || cleaning.some(({ reading }) => reading);

	function show() {
		onOpenChange(true);
		setPicked(new Set());
		if (!action.busy) setAction({});
	}

	function pick(values: Item[], on: boolean) {
		setPicked((last) => {
			const next = new Set(last);
			for (const { key } of values) {
				if (on) next.add(key);
				else next.delete(key);
			}
			return next;
		});
	}

	async function clean(kind: "prune" | "purge") {
		setConfirming(false);
		setAction({ busy: kind });
		const done: Result[] = [];
		// One kind at a time, since a channel's worktrees and sandboxes are cleaned under the same claim.
		for (const { words, chosen, clean, refresh } of cleaning) {
			try {
				const cleaned = await clean({
					action: kind,
					targets: chosen.map((item) => item.key),
					...(kind === "purge" ? { confirm: true as const } : {}),
				});
				done.push({ words, ...cleaned });
			} catch (error) {
				done.push({ words, removed: 0, kept: [], error: (error as Error).message });
				// The host announces a finished cleanup, which reads everything again, but not a failed one.
				refresh();
			}
		}
		setAction({ done });
	}

	return (
		<>
			<Button variant="outline" onClick={show}>Manage storage…</Button>
			<Dialog open={open} onOpenChange={onOpenChange}>
				{/* The list gives up its height first, so the buttons stay in view. Below its minimum the dialog scrolls. */}
				<DialogContent className="flex flex-col gap-3 sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>Manage storage</DialogTitle>
						<DialogDescription>
							Prune removes only items with nothing unsaved. Purge saves unsaved work in the project first,
							then removes those items too. Branches stay. Both delete ignored files and caches.
						</DialogDescription>
					</DialogHeader>
					<div className="flex max-h-96 min-h-32 flex-col gap-3 overflow-y-auto rounded-md border border-border p-1">
						{stores.map(({ words, items, reading, error, problem }) => (
							<section key={words.title} aria-label={words.title} className="flex shrink-0 flex-col gap-1">
								<div className="flex flex-col px-2 pt-1">
									<div className="flex items-center justify-between gap-2">
										<h3 className="text-sm font-medium">{words.title}</h3>
										{!offline && <Status>{reading ? "Measuring…" : !!items?.length && total(items)}</Status>}
									</div>
									{!offline && (error || problem) && <Problem>{error || problem}</Problem>}
									{items && !items.length && !error && !problem && <Status>No {words.many}</Status>}
								</div>
								{[...new Set(items?.map((item) => item.folder))].map((folder) => {
									const values = items?.filter((item) => item.folder === folder) ?? [];
									const ready = values.filter((item) => pickable.has(item.key));
									const on = ready.filter((item) => picked.has(item.key)).length;
									const placed = values.filter((item) => item.path);
									return (
										<fieldset key={folder} aria-label={folder} className="min-w-0">
											<Pick
												label={folder}
												detail={total(values)}
												strong
												checked={on > 0 && on === ready.length}
												partly={on > 0 && on < ready.length}
												disabled={!ready.length || !!action.busy}
												onChange={(value) => pick(ready, value)}
											/>
											{values.map((item) => (
												<Pick
													key={item.key}
													label={item.label}
													state={item.state}
													about={item.about}
													detail={total([item])}
													checked={picked.has(item.key)}
													disabled={!pickable.has(item.key) || !!action.busy}
													onChange={(value) => pick([item], value)}
												/>
											))}
											{placed.length > 0 && (
												<details className="py-1 pr-2 pl-6 text-xs text-muted-foreground">
													<summary className="cursor-pointer rounded outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/50">
														Paths
													</summary>
													<ul className="mt-1.5 flex flex-col gap-1 wrap-anywhere">
														{placed.map((item) => <li key={item.key}>{item.label}: {breakable(item.path ?? "")}</li>)}
													</ul>
												</details>
											)}
										</fieldset>
									);
								})}
							</section>
						))}
					</div>
					{action.done && (
						<div className="flex max-h-32 shrink-0 flex-col gap-1 overflow-y-auto">
							{action.done.map(({ words, removed, kept, error }) => (
								<div key={words.title} className="shrink-0">
									{error
										? <Problem>{words.title}: {error}</Problem>
										: (
											<Status>
												Removed {count(removed, words)}
												{kept.length > 0 && `, kept ${kept.length}`}.
											</Status>
										)}
									{kept.length > 0 && (
										<ul className="text-xs/relaxed wrap-anywhere">
											{kept.map(({ name, reason }) => <li key={name}>{breakable(name)}: {reason}</li>)}
										</ul>
									)}
								</div>
							))}
						</div>
					)}
					<DialogFooter className="sm:items-center">
						<div className="flex items-center gap-2 sm:mr-auto">
							<Button
								variant="outline"
								disabled={offline || !!action.busy}
								onClick={() => stores.forEach(({ refresh }) => refresh())}
							>
								Refresh
							</Button>
							<Status>
								{offline
									? "Waiting for Neuve Helper…"
									: chosen.length > 0 && `${chosen.length} selected, ${total(chosen)}`}
							</Status>
						</div>
						<Button variant="outline" disabled={locked} onClick={() => void clean("prune")}>
							{action.busy === "prune" ? "Pruning…" : "Prune"}
						</Button>
						<Button variant="destructive" disabled={locked} onClick={() => setConfirming(true)}>
							{action.busy === "purge" ? "Purging…" : "Purge…"}
						</Button>
					</DialogFooter>
					{/* Inside the list's dialog, so Escape closes only the question. */}
					<Dialog open={confirming} onOpenChange={setConfirming}>
						<DialogContent className="gap-3 sm:max-w-80" showCloseButton={false}>
							<DialogHeader>
								<DialogTitle>Purge {summary}?</DialogTitle>
								<DialogDescription className="flex flex-col gap-2">
									{cleaning.map(({ words }) => <span key={words.title}>{words.purge}</span>)}
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
								<Button variant="destructive" disabled={locked} onClick={() => void clean("purge")}>
									Purge {summary}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** Text whose paths break after a slash before they break inside a name. */
const breakable = (text: string) =>
	text.split("/").flatMap((part, index) => index ? ["/", <wbr key={index} />, part] : part);

/** One entry of the list, or in bold the folder that picks all its ready ones. */
function Pick({ label, state, about, detail, strong, checked, partly, disabled, onChange }: {
	label: string;
	state?: string;
	about?: string;
	detail: string;
	strong?: boolean;
	checked: boolean;
	partly?: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<label
			className={`flex items-start gap-2 rounded-md px-2 py-1 text-xs hover:bg-foreground/5 ${
				strong ? "font-medium" : "pl-6"
			}`}
		>
			<input
				type="checkbox"
				className="mt-0.5 size-3.5 shrink-0 accent-foreground"
				ref={(input) => {
					if (input) input.indeterminate = !!partly;
				}}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span className="min-w-0 flex-1 wrap-anywhere">
				{breakable(label)}
				{(state || about) && (
					<span className="block text-muted-foreground">
						{state && <span className="text-foreground">{state}</span>}
						{state && about && " · "}
						{about && breakable(about)}
					</span>
				)}
			</span>
			<span className="shrink-0 text-right tabular-nums">{detail}</span>
		</label>
	);
}

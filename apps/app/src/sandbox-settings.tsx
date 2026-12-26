import { atom, type PrimitiveAtom, useAtom, useAtomValue, type WritableAtom } from "jotai";
import { useEffect, useMemo } from "react";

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
import { settingsVersionFact, statusFact, useHostFact } from "./host-facts";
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
	purge: "Uncommitted changes in worktrees are saved in the project first. They return when a chat next uses that worktree, unless its branch has moved on. A worktree is kept if its changes can't be saved, and may be kept if it holds another Git repository, such as a downloaded dependency. Branches stay. Ignored files and caches are lost.",
};

const count = (value: number, { one, many }: Words) => `${value} ${value === 1 ? one : many}`;

/** The bytes in a typed number of GiB, or null for no limit. */
function budgetOf(text: string) {
	if (!text) return null;
	const bytes = Math.round(decimalNumber(text) * GIB);
	if (bytes > 0 && Number.isSafeInteger(bytes)) return bytes;
	throw new Error("Enter a size in GiB above 0, or leave it empty for no limit.");
}

/** Where the agents of `channels` run when the host has no runtime for sandboxes. */
export const unsandboxed = (channels: "this channel" | "new channels") =>
	`Sandboxes aren't available, so ${channels === "this channel" ? "this channel's" : "new channels'"} agents run directly on ${here}, with your permissions.`;

/** Where agents run, and what turning sandboxes off does. */
function effect({ available, enabled, hosted }: VmStorage) {
	if (hosted) {
		return `${enabled ? "Off pauses new agent starts" : "New agent starts are paused"}. Running agents and chat continue.`;
	}
	if (available) return `For new channels. Off runs their agents directly on ${here}, with your permissions.`;
	const fallback = unsandboxed("new channels");
	return enabled ? <span className="text-warning-strong">{fallback}</span> : fallback;
}

const locations: Record<VmStorage["runtime"], string> = {
	apple: "For new channels, on an APFS volume",
	kata: "For new channels' work and caches. Docker keeps its images where they are.",
	kvm: "For new channels",
};

const worktreeItems = (storage: WorktreeStorage): Item[] =>
	storage.worktrees.map((worktree) => ({
		...worktree,
		label: `#${worktree.channel}${worktree.chat === null ? "" : `, chat ${worktree.chat}`}`,
		state: states[worktree.state],
		about: `${worktree.project.split("/").pop() || worktree.project} · ${worktree.branch ?? "Detached HEAD"}`,
		ready: worktree.state === "ready",
	}));

const sandboxItems = (storage: VmStorage): Item[] =>
	storage.guests.map((guest) => ({
		...guest,
		label: `#${guest.channel}, chat ${guest.chat}`,
		state: states[guest.state],
		ready: storage.available && guest.state === "stopped",
	}));

/**
 * Where measuring one kind of storage stands. A read starts once the storage is shown and the host is
 * connected. Reading again, or failing to, keeps the last answer.
 */
type Measure<T> =
	| { at: "reading"; storage: T | undefined }
	| { at: "read"; storage: T }
	| { at: "failed"; storage: T | undefined; error: string };

/**
 * The list and what is picked in it. The purge question stands over the list, and only while something
 * is picked. A closed list keeps its picks while it fades out, and opens again with none.
 */
type View = { at: "closed" | "list" | "confirming"; picked: ReadonlySet<string> };

/**
 * The last cleanup sent. Closing the list stops no cleanup and clears only a result it showed, so one
 * that arrives while the list is closed shows when it next opens.
 */
type Cleanup =
	| { at: "rest" }
	| { at: "cleaning"; action: "prune" | "purge" }
	| { at: "done"; results: Result[] };

/** The switch's own save, until the host answers it. */
type Toggle = { at: "rest" } | { at: "saving" } | { at: "refused"; error: string };

/** The items that can be cleaned. After a failed read there are none, since that list may be old. */
const readyItems = <T,>(measure: Measure<T>, items: (storage: T) => Item[]) =>
	measure.at !== "failed" && measure.storage ? items(measure.storage).filter((item) => item.ready) : [];

/** One operator's own state of the storage settings and the list they open. */
const storageState = () => {
	const lanes = atom<Measure<WorktreeStorage>>({ at: "reading", storage: undefined });
	const vm = atom<Measure<VmStorage>>({ at: "reading", storage: undefined });
	const view = atom<View>({ at: "closed", picked: new Set<string>() });
	/** The keys that can be picked. */
	const pickable = atom((get) =>
		new Set([...readyItems(get(lanes), worktreeItems), ...readyItems(get(vm), sandboxItems)].map((item) => item.key))
	);
	/**
	 * Moves a measure on and ends the picks it leaves uncleanable, with the purge question once none is
	 * left. It is one write, so nothing shows or sends a pick that has ended.
	 */
	const measured = <T,>(measure: PrimitiveAtom<Measure<T>>) =>
		atom((get) => get(measure), (get, set, next: (last: Measure<T>) => Measure<T>) => {
			set(measure, next);
			const { at, picked } = get(view);
			const left = get(pickable);
			const lasting = [...picked].filter((key) => left.has(key));
			if (lasting.length === picked.size) return;
			set(view, { at: at === "confirming" && !lasting.length ? "list" : at, picked: new Set(lasting) });
		});
	return {
		lanes: measured(lanes),
		vm: measured(vm),
		view,
		pickable,
		open: atom((get) => get(view).at !== "closed"),
		cleanup: atom<Cleanup>({ at: "rest" }),
		toggle: atom<Toggle>({ at: "rest" }),
		/** The sandbox folder saved here, null for the default. It stands in until the first measure answers. */
		savedFolder: atom<string | null | undefined>(undefined),
	};
};

/**
 * What the host answers `op` with, measured only while `shown`, and again whenever the host announces
 * a change.
 */
function useStorage<T extends VmStorage | WorktreeStorage>(
	op: "vm-storage" | "worktree-storage",
	shown: boolean,
	measured: WritableAtom<Measure<T>, [(last: Measure<T>) => Measure<T>], void>,
) {
	const status = useHostFact(statusFact);
	const version = useHostFact(settingsVersionFact);
	const [measure, setMeasure] = useAtom(measured);
	/** How often a person asked to measure again. */
	const [retry, setRetry] = useAtom(useMemo(() => atom(0), []));
	useEffect(() => {
		if (!shown || status !== "open") return;
		let active = true;
		setMeasure(({ storage }) => ({ at: "reading", storage }));
		host.request<T>({ op }).then(
			(storage) => active && setMeasure(() => ({ at: "read", storage })),
			(error: Error) => active && setMeasure(({ storage }) => ({ at: "failed", storage, error: error.message })),
		);
		return () => {
			active = false;
		};
	}, [op, shown, status, version, retry, measured]);
	return {
		storage: measure.storage,
		reading: measure.at === "reading",
		error: measure.at === "failed" ? measure.error : undefined,
		refresh: () => setRetry((value) => value + 1),
		/** Shows a saved change at once, since measuring again can take a while. */
		show: (change: Partial<T>) =>
			setMeasure((last) => last.storage ? { ...last, storage: { ...last.storage, ...change } } : last),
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
	// Made again when the right to manage storage comes or goes, so no pick or question outlasts it.
	const state = useMemo(storageState, [operator]);
	const managing = useAtomValue(state.open);
	const [toggled, setToggled] = useAtom(state.toggle);
	const [savedFolder, setSavedFolder] = useAtom(state.savedFolder);
	const vm = useStorage<VmStorage>("vm-storage", operator && active, state.vm);
	// Sizing worktrees is slow, so they are read only while listed.
	const lanes = useStorage<WorktreeStorage>("worktree-storage", operator && managing, state.lanes);
	const { storage, error, reading } = vm;
	const budget = storage?.budgetBytes ?? null;
	/** Undefined while unknown, which stops neither choosing another nor saving it. */
	const folder = storage ? storage.folder : savedFolder;
	const inState = (state: VmGuest["state"]) => storage?.guests.filter((guest) => guest.state === state).length ?? 0;
	const starting = inState("starting");
	const running = inState("running");
	const kept = inState("kept");

	async function configure(change: Partial<Pick<VmStorage, "enabled" | "folder" | "budgetBytes">>) {
		await host.request({ op: "vm-configure", ...change });
		vm.show(change);
	}

	async function toggle(enabled: boolean) {
		setToggled({ at: "saving" });
		try {
			await configure({ enabled });
			setToggled({ at: "rest" });
		} catch (error) {
			setToggled({ at: "refused", error: (error as Error).message });
		}
	}

	const stores: Store[] = [
		{
			...lanes,
			words: worktrees,
			problem: lanes.storage?.problem,
			items: lanes.storage && worktreeItems(lanes.storage),
			clean: async (request) => {
				const { removed, kept } = await host.request<WorktreeCleanup>({ op: "worktree-cleanup", ...request });
				return { removed, kept: kept.map(({ path, reason }) => ({ name: path, reason })) };
			},
		},
		{
			...vm,
			words: sandboxes,
			problem: storage?.problem,
			items: storage && sandboxItems(storage),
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
			action={operator && <Manage stores={stores} state={state} offline={offline} />}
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
						footer={toggled.at === "refused" && <Problem>{toggled.error}</Problem>}
					>
						<Switch
							aria-labelledby="sandboxes-label"
							checked={!!storage?.enabled}
							// Without a runtime the host refuses on, but always accepts off.
							disabled={!storage || offline || toggled.at === "saving" || (!storage.available && !storage.enabled)}
							onCheckedChange={(enabled) => void toggle(enabled)}
						/>
					</Row>
					<FolderRow
						label="Sandbox folder"
						description={storage && locations[storage.runtime]}
						placeholder={folder !== undefined ? "Default" : error ? "Unknown" : "Loading…"}
						reset
						saved={folder ?? ""}
						readOnly={folder === undefined}
						disabled={offline}
						onSave={async (value) => {
							// Enter submits a read-only field too, and an unknown folder is not the default.
							if (!value && folder === undefined) return;
							await configure({ folder: value || null });
							setSavedFolder(value || null);
						}}
					/>
					<TextRow
						label="Sandbox budget (GiB)"
						description="Worktrees don't count. Once it is full, no new or stopped sandbox starts. Running ones continue."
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
								{storage?.available && storage.problem && <Problem>{storage.problem}</Problem>}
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
function Manage({ stores, state, offline }: {
	stores: Store[];
	state: ReturnType<typeof storageState>;
	offline: boolean;
}) {
	const [view, setView] = useAtom(state.view);
	const [cleanup, setCleanup] = useAtom(state.cleanup);
	const pickable = useAtomValue(state.pickable);
	const { picked } = view;
	const busy = cleanup.at === "cleaning" ? cleanup.action : undefined;
	const cleaning = stores.map((store) => ({
		...store,
		chosen: store.items?.filter((item) => picked.has(item.key)) ?? [],
	})).filter(({ chosen }) => chosen.length);
	const chosen = cleaning.flatMap((store) => store.chosen);
	const summary = cleaning.map((store) => count(store.chosen.length, store.words)).join(" and ") || "0 items";
	const locked = offline || !!busy || !chosen.length || cleaning.some(({ reading }) => reading);

	function show() {
		setView({ at: "list", picked: new Set<string>() });
		stores.forEach(({ refresh }) => refresh());
	}

	function close() {
		setView((last) => ({ ...last, at: "closed" }));
		if (cleanup.at === "done") setCleanup({ at: "rest" });
	}

	/** Takes the purge question away. A list that has closed stays closed. */
	const dismiss = () => setView((last) => last.at === "confirming" ? { ...last, at: "list" } : last);

	function pick(values: Item[], on: boolean) {
		setView((last) => {
			const next = new Set(last.picked);
			for (const { key } of values) {
				if (on) next.add(key);
				else next.delete(key);
			}
			return { ...last, picked: next };
		});
	}

	async function clean(kind: "prune" | "purge") {
		// A dialog that has closed can still be pressed while it fades out.
		if (view.at !== (kind === "purge" ? "confirming" : "list")) return;
		dismiss();
		setCleanup({ at: "cleaning", action: kind });
		const results: Result[] = [];
		// One kind at a time, since a channel's worktrees and sandboxes are cleaned under the same claim.
		for (const { words, chosen, clean, refresh } of cleaning) {
			try {
				const cleaned = await clean({
					action: kind,
					targets: chosen.map((item) => item.key),
					...(kind === "purge" ? { confirm: true as const } : {}),
				});
				results.push({ words, ...cleaned });
			} catch (error) {
				results.push({ words, removed: 0, kept: [], error: (error as Error).message });
				// The host announces a finished cleanup, which reads everything again, but not a failed one.
				refresh();
			}
		}
		setCleanup({ at: "done", results });
	}

	return (
		<>
			<Button variant="outline" onClick={show}>Manage storage…</Button>
			<Dialog open={view.at !== "closed"} onOpenChange={(open) => open || close()}>
				{/* The list gives up its height first, so the buttons stay in view. Below its minimum the dialog scrolls. */}
				<DialogContent className="flex flex-col gap-3 sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>Manage storage</DialogTitle>
						<DialogDescription className="text-foreground">
							Prune removes only items with no unsaved changes or commits. Purge saves those in the project
							first, then removes the items too. Branches stay. Both delete ignored files and caches, and
							a sandbox's files outside the project. A worktree that holds another Git repository may be kept.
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
												disabled={!ready.length || !!busy}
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
													disabled={!pickable.has(item.key) || !!busy}
													onChange={(value) => pick([item], value)}
												/>
											))}
											{placed.length > 0 && (
												<details className="py-1 pr-2 pl-6 text-xs text-muted-foreground">
													<summary className="cursor-pointer rounded-sm select-none">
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
					{cleanup.at === "done" && (
						<div className="flex shrink-0 flex-col gap-1">
							{cleanup.results.map(({ words, removed, kept, error }) => (
								<div key={words.title} className="flex flex-col gap-1">
									{error
										? <Problem>{words.title}: {error}</Problem>
										: (
											<p role="status" className="text-xs/relaxed">
												Removed {count(removed, words)}
												{kept.length > 0 && `, kept ${kept.length}`}.
											</p>
										)}
									{kept.length > 0 && (
										<ul className="flex flex-col gap-1 text-xs/relaxed wrap-anywhere">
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
								disabled={offline || !!busy}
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
							{busy === "prune" ? "Pruning…" : "Prune"}
						</Button>
						<Button
							variant="destructive"
							disabled={locked}
							onClick={() => setView((last) => last.at === "list" ? { ...last, at: "confirming" } : last)}
						>
							{busy === "purge" ? "Purging…" : "Purge…"}
						</Button>
					</DialogFooter>
					{/* Inside the list's dialog, so Escape closes only the question. */}
					<Dialog open={view.at === "confirming"} onOpenChange={(open) => open || dismiss()}>
						<DialogContent className="gap-3 sm:max-w-80" showCloseButton={false}>
							<DialogHeader>
								<DialogTitle>Purge {summary}?</DialogTitle>
								<DialogDescription className="flex flex-col gap-2 text-foreground">
									{cleaning.map(({ words }) => <span key={words.title}>{words.purge}</span>)}
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="outline" onClick={dismiss}>Cancel</Button>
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

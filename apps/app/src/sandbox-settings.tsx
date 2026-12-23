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
	return !bytes || bytes >= GIB
		? `${rounded.format(bytes / GIB)} GiB`
		: `${Math.max(1, Math.round(bytes / 2 ** 20))} MiB`;
}

/** What `items` hold together, with a plus when some were not measured. */
function total(items: { bytes: number | null }[]) {
	const known = items.flatMap((item) => item.bytes === null ? [] : [item.bytes]);
	if (!known.length) return "size unknown";
	return `${size(known.reduce((sum, bytes) => sum + bytes, 0))}${known.length < items.length ? "+" : ""}`;
}

const states: Record<VmGuest["state"], string> = {
	starting: "Starting · ",
	running: "Running · ",
	stopped: "",
	kept: "Container gone · Files kept · ",
};

const worktreeStates: Record<StoredWorktree["state"], string> = {
	ready: "",
	busy: "In use",
	external: "Not managed by Neuve",
	locked: "Locked in Git",
	changed: "Changed since it was made",
	missing: "Folder missing",
};

/** What the list calls the things it cleans, and what cleaning does to them. */
type Words = { title: string; one: string; many: string; about: string; purge: string };

const sandboxes: Words = {
	title: "Sandboxes",
	one: "sandbox",
	many: "sandboxes",
	about: "Prune removes those with no unsaved drafts or commits. Purge saves that work in the project first, then removes them too. Both delete ignored files and caches.",
	purge: "Drafts and commits are saved in the project first. Each chat restores them when it next runs, or says where they are if its branch has moved on. A sandbox whose work can't be saved is kept. Ignored files, caches and everything else in them are lost.",
};

const worktrees: Words = {
	title: "Worktrees",
	one: "worktree",
	many: "worktrees",
	about: "Prune removes those with no uncommitted changes. Purge saves the changes in the project first, then removes them too. Both keep the branches and delete ignored files and caches.",
	purge: "Uncommitted changes are saved in the project first. Each chat restores them when it next runs, unless its branch has moved on. A worktree whose changes can't be saved is kept. Branches stay. Ignored files and caches are lost.",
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

/** What the host answers `op` with, measured only while `shown`. A failed read keeps the last answer. */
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

/** Whether agents run in sandboxes, and where those keep their data and how much. */
export function Sandboxes({ active, offline }: { active: boolean; offline: boolean }) {
	const { storage, error, reading, refresh, show } = useStorage<VmStorage>("vm-storage", active);
	const [managing, setManaging] = useState(false);
	const [action, setAction] = useState<{ busy?: boolean; error?: string }>({});
	const budget = storage?.budgetBytes ?? null;
	const retry = !!(error || storage?.problem);
	const inState = (state: VmGuest["state"]) => storage?.guests.filter((guest) => guest.state === state).length ?? 0;
	const starting = inState("starting");
	const running = inState("running");
	const kept = inState("kept");

	async function configure(change: Partial<Pick<VmStorage, "enabled" | "folder" | "budgetBytes">>) {
		await host.request({ op: "vm-configure", ...change });
		show(change);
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

	return (
		<Group title="Sandboxes">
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
				label="Storage folder"
				description={storage && locations[storage.runtime]}
				placeholder="Default"
				reset
				saved={storage && (storage.folder ?? "")}
				disabled={offline}
				onSave={(value) => configure({ folder: value || null })}
			/>
			<TextRow
				label="Storage budget (GiB)"
				description="Once it is full, no new sandbox starts. Running ones continue."
				placeholder="No limit"
				inputMode="decimal"
				className="h-7 w-24 text-xs tabular-nums"
				saved={storage && (budget === null ? "" : String(Number((budget / GIB).toPrecision(6))))}
				disabled={offline}
				onSave={async (value) => configure({ budgetBytes: budgetOf(value) })}
			/>
			<Row
				label="Storage used"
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
				{!offline && (retry || storage?.guests.length === 0) && (
					<Button variant="outline" onClick={refresh}>
						{reading ? "Measuring…" : retry ? "Try again" : "Refresh"}
					</Button>
				)}
				{storage && (
					<Manage
						words={sandboxes}
						button="Manage…"
						offered={storage.guests.length > 0}
						items={storage.guests.map((guest) => ({
							...guest,
							label: storage.guests.some((other) =>
									other !== guest && other.folder === guest.folder && other.channel === guest.channel
								)
								? `#${guest.channel}, chat ${guest.chat}`
								: `#${guest.channel}`,
							detail: `${states[guest.state]}${total([guest])}`,
							ready: guest.state === "stopped",
						}))}
						open={managing}
						onOpenChange={setManaging}
						reading={!!reading}
						error={error}
						problem={storage.problem}
						blocked={storage.available ? undefined : "Cleaning needs a working VM runtime."}
						offline={offline}
						onRefresh={refresh}
						onClean={async (request) => {
							const { removed, kept } = await host.request<VmCleanup>({ op: "vm-cleanup", ...request });
							return {
								removed,
								kept: kept.map(({ channel, chat, reason }) => ({ name: `#${channel}, chat ${chat}`, reason })),
							};
						}}
					/>
				)}
			</Row>
		</Group>
	);
}

/** The Git worktrees of this host's channels. Sizing them is slow, so they are read only while listed. */
export function Worktrees({ offline }: { offline: boolean }) {
	const [open, setOpen] = useState(false);
	const { storage, error, reading, refresh } = useStorage<WorktreeStorage>("worktree-storage", open);
	return (
		<Row label="Worktrees">
			<Manage
				words={worktrees}
				button="Manage worktrees…"
				offered
				items={storage?.worktrees.map((worktree) => ({
					...worktree,
					label: worktree.path,
					about: [
						worktreeStates[worktree.state],
						`#${worktree.channel}${worktree.chat === null ? "" : `, chat ${worktree.chat}`}`,
						worktree.project.split("/").pop() || worktree.project,
						worktree.branch ?? "Detached HEAD",
					].filter(Boolean).join(" · "),
					detail: total([worktree]),
					ready: worktree.state === "ready",
				}))}
				open={open}
				onOpenChange={setOpen}
				reading={!!reading}
				error={error}
				problem={storage?.problem}
				offline={offline}
				onRefresh={refresh}
				onClean={async (request) => {
					const { removed, kept } = await host.request<WorktreeCleanup>({ op: "worktree-cleanup", ...request });
					return { removed, kept: kept.map(({ path, reason }) => ({ name: path, reason })) };
				}}
			/>
		</Row>
	);
}

/** A sandbox or worktree as the list shows it. Only a `ready` one can be picked. */
type Item = {
	key: string;
	folder: string;
	label: string;
	/** A second line under the label. */
	about?: string;
	detail: string;
	ready: boolean;
	bytes: number | null;
};

type Cleaned = { removed: number; kept: { name: string; reason: string }[] };

/**
 * Lists sandboxes or worktrees by folder and prunes or purges the ones a person picks. Nothing is
 * picked for them, and only ready ones are ever sent. Closing it stops no cleanup.
 * A failed read locks cleanup, since its list may be old. When only some storage could not be
 * measured, what was measured can still be cleaned.
 */
function Manage({
	words, button, offered, items, open, onOpenChange, reading, error, problem, blocked, offline, onRefresh, onClean,
}: {
	words: Words;
	button: string;
	/** Whether the button shows while the list is closed. */
	offered: boolean;
	/** Absent until the first read answers. */
	items?: Item[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	reading: boolean;
	error?: string;
	problem?: string;
	/** Why nothing can be cleaned at all. */
	blocked?: string;
	offline: boolean;
	onRefresh: () => void;
	onClean: (request: { action: "prune" | "purge"; targets: string[]; confirm?: true }) => Promise<Cleaned>;
}) {
	const [confirming, setConfirming] = useState(false);
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	const [action, setAction] = useState<{ busy?: "prune" | "purge"; error?: string; done?: Cleaned }>({});
	const chosen = items?.filter((item) => item.ready && picked.has(item.key)) ?? [];
	const locked = offline || reading || !!error || !!blocked || !!action.busy || !chosen.length;
	const folders = [...new Set(items?.map((item) => item.folder))];

	function show() {
		onOpenChange(true);
		setPicked(new Set());
		if (!action.busy) setAction({});
		onRefresh();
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
		try {
			const done = await onClean({
				action: kind,
				targets: chosen.map((item) => item.key),
				...(kind === "purge" ? { confirm: true as const } : {}),
			});
			setAction({ done });
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
		onRefresh();
	}

	return (
		<>
			{(offered || open) && <Button variant="outline" onClick={show}>{button}</Button>}
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="grid-cols-1 gap-3 sm:max-w-md">
					<DialogHeader>
						<DialogTitle>{words.title}</DialogTitle>
						<DialogDescription>{words.about}</DialogDescription>
					</DialogHeader>
					{items?.length
						? (
							<div className="flex max-h-[min(20rem,45dvh)] flex-col gap-2 overflow-y-auto overscroll-contain rounded-md border border-border p-1">
								{folders.map((folder) => {
									const values = items.filter((item) => item.folder === folder);
									const ready = values.filter((item) => item.ready);
									const on = ready.filter((item) => picked.has(item.key)).length;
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
													about={item.about}
													detail={item.detail}
													checked={item.ready && picked.has(item.key)}
													disabled={!item.ready || !!action.busy}
													onChange={(value) => pick([item], value)}
												/>
											))}
										</fieldset>
									);
								})}
							</div>
						)
						: items && !problem && <Status>No {words.many}</Status>}
					{action.done && (
						<div className="flex flex-col gap-1">
							<Status>
								Removed {count(action.done.removed, words)}
								{action.done.kept.length > 0 && `, kept ${action.done.kept.length}`}.
							</Status>
							{action.done.kept.length > 0 && (
								<ul className="text-xs/relaxed wrap-anywhere">
									{action.done.kept.map(({ name, reason }) => <li key={name}>{name}: {reason}</li>)}
								</ul>
							)}
						</div>
					)}
					{action.error && <Problem>{action.error}</Problem>}
					{!offline && (error || problem) && <Problem>{error || problem}</Problem>}
					<DialogFooter className="sm:items-center">
						<div className="flex items-center gap-2 sm:mr-auto">
							<Button variant="outline" disabled={offline || !!action.busy} onClick={onRefresh}>Refresh</Button>
							<Status>
								{offline
									? "Waiting for Neuve Helper…"
									: blocked
									? blocked
									: reading
									? "Measuring…"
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
								<DialogTitle>Purge {count(chosen.length, words)}?</DialogTitle>
								<DialogDescription>{words.purge}</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
								<Button variant="destructive" disabled={locked} onClick={() => void clean("purge")}>
									Purge {count(chosen.length, words)}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** One entry of the list, or in bold the folder that picks all its ready ones. */
function Pick({ label, about, detail, strong, checked, partly, disabled, onChange }: {
	label: string;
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
				{/* A path breaks after a slash before it breaks inside a name. */}
				{label.split("/").flatMap((part, index) => index ? ["/", <wbr key={index} />, part] : part)}
				{about && <span className="block">{about}</span>}
			</span>
			<span className="max-w-1/2 shrink-0 text-right tabular-nums sm:max-w-none">{detail}</span>
		</label>
	);
}

import { atom, useAtom } from "jotai";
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
import type { VmCleanup, VmGuest, VmStorage } from "@ace/host/protocol";

import { here } from "./desktop";
import { FolderRow } from "./folder-chooser";
import { host } from "./host";
import { settingsVersionFact, statusFact, useHostFact } from "./host-facts";
import { decimalNumber } from "./routing-data";
import { Group, Problem, Row, Status, TextRow } from "./settings-layout";

const GIB = 2 ** 30;
const rounded = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function size(bytes: number) {
	return !bytes || bytes >= GIB
		? `${rounded.format(bytes / GIB)} GiB`
		: `${Math.max(1, Math.round(bytes / 2 ** 20))} MiB`;
}

/** What `guests` hold together, with a plus when some were not measured. */
function total(guests: VmGuest[]) {
	const known = guests.flatMap((guest) => guest.bytes === null ? [] : [guest.bytes]);
	if (!known.length) return "size unknown";
	return `${size(known.reduce((sum, bytes) => sum + bytes, 0))}${known.length < guests.length ? "+" : ""}`;
}

const states: Record<VmGuest["state"], string> = {
	starting: "Starting · ",
	running: "Running · ",
	stopped: "",
	kept: "Container gone · Files kept · ",
};

const count = (value: number) => `${value} ${value === 1 ? "sandbox" : "sandboxes"}`;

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
 * Where measuring the storage stands. Reading again, or failing to, keeps the last measure.
 * `folder` is one saved here before there was any measure to show it in.
 */
type Measure = { storage: VmStorage | undefined; folder?: string | null | undefined } & (
	| { at: "reading" }
	| { at: "read" }
	| { at: "failed"; error: string }
);

/** The host's sandbox settings and usage, measured only while `shown`. */
function useSandboxes(shown: boolean) {
	const status = useHostFact(statusFact);
	const version = useHostFact(settingsVersionFact);
	const state = useMemo(() => ({
		measure: atom<Measure>({ at: "reading", storage: undefined }),
		/** How often a person asked to measure again. */
		retries: atom(0),
	}), []);
	const [measure, setMeasure] = useAtom(state.measure);
	const [retry, setRetry] = useAtom(state.retries);
	useEffect(() => {
		if (!shown || status !== "open") return;
		let active = true;
		setMeasure(({ storage, folder }) => ({ at: "reading", storage, folder }));
		host.request<VmStorage>({ op: "vm-storage" }).then(
			(storage) => active && setMeasure({ at: "read", storage }),
			(error: Error) =>
				active && setMeasure(({ storage, folder }) => ({ at: "failed", storage, folder, error: error.message })),
		);
		return () => {
			active = false;
		};
	}, [shown, status, version, retry]);
	return {
		measure,
		refresh: () => setRetry((value) => value + 1),
		/**
		 * Saves one setting and shows it at once, since measuring again can take a while. The host tells
		 * its apps before it answers, which drops a read asked before the save.
		 */
		async configure(change: Partial<Pick<VmStorage, "enabled" | "folder" | "budgetBytes">>) {
			await host.request({ op: "vm-configure", ...change });
			setMeasure((last) =>
				last.storage
					? { ...last, storage: { ...last.storage, ...change } }
					: { ...last, folder: change.folder }
			);
		},
	};
}

/** The switch's own save, until the host answers it. */
type Toggle = { at: "rest" } | { at: "saving" } | { at: "refused"; error: string };

/** Whether agents run in sandboxes, and where those keep their data and how much. */
export function Sandboxes({ active, offline }: { active: boolean; offline: boolean }) {
	const { measure, refresh, configure } = useSandboxes(active);
	const [toggled, setToggled] = useAtom(useMemo(() => atom<Toggle>({ at: "rest" }), []));
	const { storage } = measure;
	/** Null is the default, and undefined isn't known yet. */
	const folder = storage ? storage.folder : measure.folder;
	const reading = measure.at === "reading";
	const error = measure.at === "failed" ? measure.error : undefined;
	const budget = storage?.budgetBytes ?? null;
	const retry = !!(error || storage?.problem);
	const inState = (state: VmGuest["state"]) => storage?.guests.filter((guest) => guest.state === state).length ?? 0;
	const starting = inState("starting");
	const running = inState("running");
	const kept = inState("kept");

	async function toggle(enabled: boolean) {
		setToggled({ at: "saving" });
		try {
			await configure({ enabled });
			setToggled({ at: "rest" });
		} catch (error) {
			setToggled({ at: "refused", error: (error as Error).message });
		}
	}

	return (
		<Group title="Sandboxes">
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
				label="Storage folder"
				description={storage && locations[storage.runtime]}
				placeholder={folder !== undefined ? "Default" : reading && !offline ? "Loading…" : "Unknown"}
				reset
				// A folder can be picked before the disks are measured, but not typed over one not known yet.
				saved={folder ?? ""}
				readOnly={folder === undefined}
				disabled={offline}
				onSave={async (value) => {
					// Enter submits a read-only field too, and its empty value would mean the default.
					if (value || folder !== undefined) await configure({ folder: value || null });
				}}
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
					storage.guests.length ? count(storage.guests.length) : !storage.problem && "No sandboxes",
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
					<Manage storage={storage} reading={reading} error={error} offline={offline} onRefresh={refresh} />
				)}
			</Row>
		</Group>
	);
}

/** The last cleanup sent from the list, at rest once the person has closed the list on its result. */
type Cleanup =
	| { at: "rest" }
	| { at: "cleaning"; kind: "prune" | "purge" }
	| { at: "cleaned"; result: VmCleanup }
	| { at: "refused"; error: string };

/** One Manage button's own state. */
const manageState = () => ({
	/** The purge question is asked over the list, never without it. */
	view: atom<"closed" | "list" | "confirming">("closed"),
	picked: atom<ReadonlySet<string>>(new Set<string>()),
	cleanup: atom<Cleanup>({ at: "rest" }),
});

/**
 * Lists the sandboxes by storage folder and prunes or purges the ones a person picks. Nothing is
 * picked for them, and only stopped sandboxes are ever sent. Closing it stops no cleanup.
 * A failed read locks cleanup, since its list may be old. When only some storage could not be
 * measured, the sandboxes that were can still be cleaned.
 */
function Manage({ storage, reading, error, offline, onRefresh }: {
	storage: VmStorage;
	reading: boolean;
	error?: string;
	offline: boolean;
	onRefresh: () => void;
}) {
	const state = useMemo(manageState, []);
	const [view, setView] = useAtom(state.view);
	const [picked, setPicked] = useAtom(state.picked);
	const [cleanup, setCleanup] = useAtom(state.cleanup);
	const open = view !== "closed";
	const cleaning = cleanup.at === "cleaning" ? cleanup.kind : undefined;
	const { guests, available } = storage;
	const chosen = guests.filter((guest) => guest.state === "stopped" && picked.has(guest.key));
	const locked = offline || reading || !!error || !available || !!cleaning || !chosen.length;
	const folders = [...new Set(guests.map((guest) => guest.folder))];

	function show() {
		setView("list");
		setPicked(new Set<string>());
		onRefresh();
	}

	/** Closes the list with the result it shows. One still to come waits for the list to open again. */
	function close() {
		setView("closed");
		if (!cleaning) setCleanup({ at: "rest" });
	}

	/** Takes the purge question away. A list that has closed stays closed. */
	const dismiss = () => setView((last) => last === "confirming" ? "list" : last);

	function pick(values: VmGuest[], on: boolean) {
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
		dismiss();
		setCleanup({ at: "cleaning", kind });
		try {
			const result = await host.request<VmCleanup>({
				op: "vm-cleanup",
				action: kind,
				targets: chosen.map((guest) => guest.key),
				...(kind === "purge" ? { confirm: true as const } : {}),
			});
			setCleanup({ at: "cleaned", result });
		} catch (error) {
			setCleanup({ at: "refused", error: (error as Error).message });
		}
		onRefresh();
	}

	return (
		<>
			{(guests.length > 0 || open || cleanup.at !== "rest") && <Button variant="outline" onClick={show}>Manage…</Button>}
			<Dialog open={open} onOpenChange={(next) => next || close()}>
				<DialogContent className="grid-cols-1 gap-3 sm:max-w-md">
					<DialogHeader>
						<DialogTitle>Sandboxes</DialogTitle>
						<DialogDescription>
							Prune removes those with no unsaved drafts or commits. Purge saves that work in the project
							first, then removes them too. Both delete ignored files and caches.
						</DialogDescription>
					</DialogHeader>
					{guests.length > 0
						? (
							<div className="flex max-h-[min(20rem,45dvh)] flex-col gap-2 overflow-y-auto overscroll-contain rounded-md border border-border p-1">
								{folders.map((folder) => {
									const values = guests.filter((guest) => guest.folder === folder);
									const stopped = values.filter((guest) => guest.state === "stopped");
									const on = stopped.filter((guest) => picked.has(guest.key)).length;
									return (
										<fieldset key={folder} aria-label={folder} className="min-w-0">
											<Pick
												label={folder}
												detail={total(values)}
												strong
												checked={on > 0 && on === stopped.length}
												partly={on > 0 && on < stopped.length}
												disabled={!stopped.length || !!cleaning}
												onChange={(value) => pick(stopped, value)}
											/>
											{values.map((guest) => (
												<Pick
													key={guest.key}
													label={values.some((other) => other !== guest && other.channel === guest.channel)
														? `#${guest.channel}, chat ${guest.chat}`
														: `#${guest.channel}`}
													detail={`${states[guest.state]}${total([guest])}`}
													checked={guest.state === "stopped" && picked.has(guest.key)}
													disabled={guest.state !== "stopped" || !!cleaning}
													onChange={(value) => pick([guest], value)}
												/>
											))}
										</fieldset>
									);
								})}
							</div>
						)
						: !storage.problem && <Status>No sandboxes</Status>}
					{cleanup.at === "cleaned" && (
						<div className="flex flex-col gap-1">
							<Status>
								Removed {count(cleanup.result.removed)}
								{cleanup.result.kept.length > 0 && `, kept ${cleanup.result.kept.length}`}.
							</Status>
							{cleanup.result.kept.length > 0 && (
								<ul className="text-xs/relaxed wrap-anywhere">
									{cleanup.result.kept.map(({ channel, chat, reason }) => (
										<li key={`${channel}/${chat}`}>#{channel}, chat {chat}: {reason}</li>
									))}
								</ul>
							)}
						</div>
					)}
					{cleanup.at === "refused" && <Problem>{cleanup.error}</Problem>}
					{!offline && (error || storage.problem) && <Problem>{error || storage.problem}</Problem>}
					<DialogFooter className="sm:items-center">
						<div className="flex items-center gap-2 sm:mr-auto">
							<Button variant="outline" disabled={offline || !!cleaning} onClick={onRefresh}>Refresh</Button>
							<Status>
								{offline
									? "Waiting for Neuve Helper…"
									: !available
									? "Cleaning needs a working VM runtime."
									: reading
									? "Measuring…"
									: chosen.length > 0 && `${chosen.length} selected, ${total(chosen)}`}
							</Status>
						</div>
						<Button variant="outline" disabled={locked} onClick={() => void clean("prune")}>
							{cleaning === "prune" ? "Pruning…" : "Prune"}
						</Button>
						<Button variant="destructive" disabled={locked} onClick={() => setView("confirming")}>
							{cleaning === "purge" ? "Purging…" : "Purge…"}
						</Button>
					</DialogFooter>
					{/* Inside the list's dialog, so Escape closes only the question. */}
					<Dialog open={view === "confirming"} onOpenChange={(next) => next || dismiss()}>
						<DialogContent className="gap-3 sm:max-w-80" showCloseButton={false}>
							<DialogHeader>
								<DialogTitle>Purge {count(chosen.length)}?</DialogTitle>
								<DialogDescription>
									Drafts and commits are saved in the project first. Each chat restores them when it next
									runs, or says where they are if its branch has moved on. A sandbox whose work can't be
									saved is kept. Ignored files, caches and everything else in them are lost.
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="outline" onClick={dismiss}>Cancel</Button>
								<Button variant="destructive" disabled={locked} onClick={() => void clean("purge")}>
									Purge {count(chosen.length)}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** One line of the list: a sandbox, or in bold the folder that picks all its stopped ones. */
function Pick({ label, detail, strong, checked, partly, disabled, onChange }: {
	label: string;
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
			</span>
			<span className="max-w-1/2 shrink-0 text-right tabular-nums sm:max-w-none">{detail}</span>
		</label>
	);
}

import { atom, useAtom, useSetAtom } from "jotai";
import { type ComponentProps, useEffect, useMemo } from "react";

import { Button, CommandPalette, type CommandPaletteItem, Input } from "@ace/ui";
import type { FolderListing } from "@ace/host/protocol";

import { desktop } from "./desktop";
import { host } from "./host";
import { useSettingsSection } from "./settings-address";
import { Problem, TextRow } from "./settings-layout";

/** A path for `name` inside `folder`, which may be the root. */
export const inside = (folder: string, name: string) => `${folder.replace(/\/+$/, "")}/${name}`;

/** A path on one line. One too long for its place loses its start, so its last folder still shows. */
export function PathEnd({ children, className = "" }: { children: string; className?: string }) {
	return (
		<span className={`truncate text-left [direction:rtl] ${className}`}>
			<bdi dir="ltr">{children}</bdi>
		</span>
	);
}

/** A field for a path that shows the path's end until it is focused. `className` sizes the whole field. */
export function PathInput({ className = "", tall, ...props }: ComponentProps<typeof Input>) {
	return (
		<div className={`relative min-w-0 ${className}`}>
			<Input
				{...props}
				tall={tall}
				className="peer transition-none not-focus:text-transparent disabled:text-transparent forced-colors:not-focus:text-[FieldText]"
			/>
			<span
				aria-hidden
				className={`pointer-events-none absolute inset-x-2.75 inset-y-0 flex items-center ${tall ? "text-sm" : "text-ui"} peer-focus:hidden touch:text-base forced-colors:hidden`}
			>
				<PathEnd className="flex-1">{String(props.value ?? "")}</PathEnd>
			</span>
		</div>
	);
}

const list = (path?: string) => host.request<FolderListing>({ op: "folders", ...(path && { path }) });

/** The palette sorts by group, which puts the listed folder first, then its parent, then its children. */
function items({ parent, folders }: FolderListing, loading: boolean): CommandPaletteItem[] {
	const item = (id: string, group: string, label: string, hiddenUntilSearch = false): CommandPaletteItem => ({
		kind: "command", id, group, label, hiddenUntilSearch, disabled: loading,
	});
	return [
		item("current", "Current", "Use this folder"),
		...(parent ? [item("parent", "Enclosing folder", parent.split("/").pop() || parent)] : []),
		...folders.map((name, index) => item(String(index), "Folder", name, name.startsWith("."))),
	];
}

/** Whether a system dialog is open. A second one's answer could reach the wrong setting. */
const picking = atom(false);

type FolderChoice = {
	title: string;
	start?: string | undefined;
	onChoose: (path: string) => Promise<void> | void;
	/** Hears why no folder could be picked, or why `onChoose` refused one. */
	onError: (message: string) => void;
};

/** How far one picker has got. */
type Phase =
	| { at: "rest" }
	/** Waiting for the system dialog's answer or the first list, with nothing to show yet. */
	| { at: "asking" }
	| { at: "listing"; listing: FolderListing }
	/** Another folder is on its way. The last one still shows, and nothing in it can be chosen. */
	| { at: "loading"; listing: FolderListing };

const REST: Phase = { at: "rest" };

/** One picker's own state. */
const pickerState = () => {
	const phase = atom<Phase>(REST);
	return {
		phase,
		/** Moves on from the very phase that asked. Once anything has replaced it, the answer is late and refused. */
		answer: atom(null, (get, set, asked: Phase, next: Phase) => {
			if (get(phase) !== asked) return false;
			set(phase, next);
			return true;
		}),
	};
};

/**
 * Asks for a folder on the host in its system dialog and hands it to `onChoose`. A host with no
 * display lists its folders in `palette` instead. Cancelling calls nothing.
 */
export function useFolderPicker({ title, start, onChoose, onError }: FolderChoice) {
	const state = useMemo(pickerState, []);
	const [phase, setPhase] = useAtom(state.phase);
	const answer = useSetAtom(state.answer);
	const [busy, setPicking] = useAtom(picking);
	/** Closes the list and drops an answer still to come. */
	const close = () => setPhase(REST);
	useEffect(() => close, []);
	const section = useSettingsSection();
	// An open list stays with the section of Settings it was opened in, or with the page.
	useEffect(() => () => setPhase((last) => "listing" in last ? REST : last), [section]);

	async function choose(path: string) {
		try {
			await onChoose(path);
		} catch (error) {
			onError((error as Error).message);
		}
	}

	/** Lists the folder on its way, over the one in `last` when a list is already open. */
	async function show(next: Promise<FolderListing>, last?: FolderListing) {
		const asked: Phase = last ? { at: "loading", listing: last } : { at: "asking" };
		setPhase(asked);
		try {
			answer(asked, { at: "listing", listing: await next });
		} catch (error) {
			if (answer(asked, REST)) onError((error as Error).message);
		}
	}

	/** `from` is the control that asked. If its section is hidden by the time the host answers, no list opens. */
	async function pick(from?: Element) {
		if (busy) return;
		setPicking(true);
		const asked: Phase = { at: "asking" };
		setPhase(asked);
		try {
			const path = desktop
				? await desktop.project()
				: await host.request<string | null | false>({ op: "folder-pick", ...(start && { path: start }) });
			if (!answer(asked, REST)) return;
			if (path) void choose(path);
			// A start on a missing drive still leaves the home folder to begin from.
			else if (path === false && !from?.closest("[hidden]")) void show(list(start).catch(() => list()));
		} catch (error) {
			if (answer(asked, REST)) onError((error as Error).message);
		} finally {
			setPicking(false);
		}
	}

	const listing = phase.at === "listing" || phase.at === "loading" ? phase.listing : undefined;
	const palette = listing && (
		<CommandPalette
			title={title}
			description={listing.path}
			placeholder={listing.path}
			emptyLabel="No matching folders"
			items={items(listing, phase.at === "loading")}
			onOpenChange={(open) => open || close()}
			onSelect={({ id, label }) => {
				if (id === "current") return void choose(listing.path);
				void show(list(id === "parent" ? listing.parent! : inside(listing.path, label)), listing);
				return false;
			}}
		/>
	);
	return { pick, palette, close, busy, asking: phase.at === "asking" };
}

/**
 * A button that asks for a folder on the host. Disabling it drops an answer still to come, and so
 * does the way back to the default that `onReset` adds beside it.
 */
export function ChooseFolder({ title, start, onChoose, onError, onReset, disabled, ...props }:
	& Omit<ComponentProps<typeof Button>, "title" | "onClick" | "onError">
	& FolderChoice
	& { onReset?: (() => void) | undefined })
{
	const { pick, palette, close, busy, asking } = useFolderPicker({ title, start, onChoose, onError });
	useEffect(() => {
		if (disabled) close();
	}, [disabled]);
	return (
		<>
			<Button
				type="button"
				variant="outline"
				disabled={disabled || busy || asking}
				// The focus stays while the host is asked, for the answer to come back to.
				focusableWhenDisabled={busy || asking}
				aria-busy={asking || undefined}
				onClick={(event) => void pick(event.currentTarget)}
				{...props}
			/>
			{onReset && (
				<Button
					type="button"
					variant="ghost"
					disabled={disabled}
					onClick={() => {
						close();
						onReset();
					}}
				>
					Use default
				</Button>
			)}
			{palette}
		</>
	);
}

/**
 * A setting that holds a folder on the host, picked or typed. A picked folder is saved at once.
 * `reset` offers a way back to the default, saved as an empty value.
 */
export function FolderRow({ footer, onSave, reset, ...props }:
	& Omit<ComponentProps<typeof TextRow>, "control" | "field">
	& { reset?: boolean })
{
	/** Why the last pick gave no folder, or empty. The row itself says why a save was refused. */
	const [error, setError] = useAtom(useMemo(() => atom(""), []));
	return (
		<TextRow
			{...props}
			field={PathInput}
			className="w-full md:w-61"
			title={props.saved}
			footer={(footer || error) && (
				<>
					{footer}
					{error && <Problem>{error}</Problem>}
				</>
			)}
			onSave={async (value) => {
				setError("");
				await onSave(value);
			}}
			control={(save, locked) => (
				<ChooseFolder
					title={props.label}
					aria-label={`Choose ${props.label.toLowerCase()}…`}
					start={props.saved}
					disabled={locked}
					onChoose={save}
					onError={setError}
					onReset={reset && props.saved ? () => void save("") : undefined}
				>
					Choose…
				</ChooseFolder>
			)}
		/>
	);
}

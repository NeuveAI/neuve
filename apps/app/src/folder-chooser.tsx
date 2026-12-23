import { type ComponentProps, useEffect, useRef, useState } from "react";

import { Button, CommandPalette, type CommandPaletteItem, Input } from "@ace/ui";
import type { FolderListing } from "@ace/host/protocol";

import { desktop } from "./desktop";
import { host } from "./host";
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
export function PathInput({ className = "", ...props }: ComponentProps<typeof Input>) {
	return (
		<div className={`relative min-w-0 ${className}`}>
			<Input
				{...props}
				className="peer transition-none not-focus:text-transparent forced-colors:not-focus:text-[FieldText]"
			/>
			<span
				aria-hidden
				className="pointer-events-none absolute inset-x-2.25 inset-y-0 flex items-center text-base peer-focus:hidden peer-disabled:opacity-50 md:text-xs/relaxed forced-colors:hidden"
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
let picking = false;

type FolderChoice = {
	title: string;
	start?: string | undefined;
	onChoose: (path: string) => Promise<void> | void;
	/** Hears why no folder could be picked, or why `onChoose` refused one. */
	onError: (message: string) => void;
};

/**
 * Asks for a folder on the host in its system dialog and hands it to `onChoose`. A host with no
 * display lists its folders in `palette` instead. Cancelling calls nothing.
 */
export function useFolderPicker({ title, start, onChoose, onError }: FolderChoice) {
	const [listing, setListing] = useState<FolderListing & { loading?: true }>();
	/** The latest request. An answer to an earlier one, or after unmounting, is dropped. */
	const latest = useRef(0);
	useEffect(() => () => void latest.current++, []);

	function close() {
		latest.current++;
		setListing(undefined);
	}

	async function choose(path: string) {
		try {
			await onChoose(path);
		} catch (error) {
			onError((error as Error).message);
		}
	}

	async function show(next: Promise<FolderListing>) {
		const request = ++latest.current;
		setListing((last) => last && { ...last, loading: true });
		try {
			const listing = await next;
			if (request === latest.current) setListing(listing);
		} catch (error) {
			if (request !== latest.current) return;
			close();
			onError((error as Error).message);
		}
	}

	/** `from` is the control that asked. If its section is hidden by the time the host answers, no list opens. */
	async function pick(from?: Element) {
		if (picking) return;
		picking = true;
		const request = ++latest.current;
		try {
			const path = desktop
				? await desktop.project()
				: await host.request<string | null | false>({ op: "folder-pick", ...(start && { path: start }) });
			if (request !== latest.current) return;
			if (path) void choose(path);
			// A start on a missing drive still leaves the home folder to begin from.
			else if (path === false && !from?.closest("[hidden]")) void show(list(start).catch(() => list()));
		} catch (error) {
			if (request === latest.current) onError((error as Error).message);
		} finally {
			picking = false;
		}
	}

	const palette = listing && (
		<CommandPalette
			open
			title={title}
			description={listing.path}
			placeholder={listing.path}
			emptyLabel="No matching folders"
			items={items(listing, !!listing.loading)}
			onOpenChange={(open) => open || close()}
			onSelect={({ id, label }) => {
				if (id === "current") return void choose(listing.path);
				void show(list(id === "parent" ? listing.parent! : inside(listing.path, label)));
				return false;
			}}
		/>
	);
	return { pick, palette, close };
}

/** A button that asks for a folder on the host. Disabling it drops an answer still to come. */
export function ChooseFolder({ title, start, onChoose, onError, disabled, ...props }:
	& Omit<ComponentProps<typeof Button>, "title" | "onClick" | "onError">
	& FolderChoice)
{
	const { pick, palette, close } = useFolderPicker({ title, start, onChoose, onError });
	useEffect(() => {
		if (disabled) close();
	}, [disabled]);
	return (
		<>
			<Button
				type="button"
				variant="outline"
				disabled={disabled}
				onClick={(event) => void pick(event.currentTarget)}
				{...props}
			/>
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
	const [error, setError] = useState("");
	return (
		<TextRow
			{...props}
			field={PathInput}
			className="w-48 *:text-xs @min-[40rem]:w-64"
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
				<>
					<ChooseFolder
						title={props.label}
						aria-label={`Choose ${props.label.toLowerCase()}…`}
						start={props.saved}
						disabled={locked}
						onChoose={save}
						onError={setError}
					>
						Choose…
					</ChooseFolder>
					{reset && props.saved && (
						<Button variant="ghost" disabled={locked} onClick={() => void save("")}>Use default</Button>
					)}
				</>
			)}
		/>
	);
}

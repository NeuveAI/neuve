import { type ComponentProps, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input } from "@ace/ui";
import { IconArrowUpMicro, IconChevronRight, IconHome, IconX } from "@ace/ui/icons";
import type { FolderListing } from "@ace/host/protocol";

import { desktop } from "./desktop";
import { host } from "./host";
import { Problem, Status, TextRow } from "./settings-layout";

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

/** The folder, then each folder above it, then home, so a missing folder opens at the nearest one left. */
function nearest(start?: string): (string | undefined)[] {
	const paths: (string | undefined)[] = [];
	for (let path = start?.trim().replace(/(.)\/+$/, "$1"); path; path = path.replace(/\/[^/]*$/, "")) {
		paths.push(path);
		if (!path.includes("/")) break;
	}
	if (start?.startsWith("/") && !paths.includes("/")) paths.push("/");
	return [...paths, undefined];
}

/** Every folder from the root to `path`, each with its full path. */
function crumbs(path: string) {
	const names = path.split("/").filter(Boolean);
	return [
		{ name: "Root", path: "/" },
		...names.map((name, index) => ({ name, path: `/${names.slice(0, index + 1).join("/")}` })),
	];
}

const row =
	"flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

/** Moves between the listed folders with the arrow keys. */
function move(event: KeyboardEvent<HTMLElement>) {
	const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
	if (!step) return;
	const buttons = [...event.currentTarget.querySelectorAll("button")];
	const next = buttons[buttons.indexOf(document.activeElement as HTMLButtonElement) + step];
	if (!next) return;
	event.preventDefault();
	next.focus();
}

/**
 * Browses the host's folders and hands the one it is in to `onChoose`. It closes once that
 * succeeds; a failure is shown here so the person can pick another folder.
 */
export function FolderChooser({ title, action = "Choose", start, onChoose, onClose }: {
	title: string;
	/** The verb on the confirming button, before the folder's name. */
	action?: string;
	start?: string;
	onChoose: (path: string) => Promise<void> | void;
	onClose: () => void;
}) {
	const [listing, setListing] = useState<FolderListing>();
	const [query, setQuery] = useState("");
	const [hidden, setHidden] = useState(false);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	/** The new folder's name while the person types it. */
	const [naming, setNaming] = useState<string>();
	const asked = useRef(0);
	const search = useRef<HTMLInputElement>(null);
	const newFolder = useRef<HTMLButtonElement>(null);
	const nameField = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);

	/** Shows the first of `paths` the host can read. Only the latest request changes the view. */
	async function browse(...paths: (string | undefined)[]) {
		const turn = ++asked.current;
		setLoading(true);
		setError("");
		let failure = "";
		for (const path of paths) {
			try {
				const next = await host.request<FolderListing>({
					op: "folders",
					...(path === undefined ? {} : { path }),
				});
				if (turn !== asked.current) return;
				setListing(next);
				// Text typed while waiting filters the new listing.
				setQuery((value) => value === query ? "" : value);
				failure = "";
				break;
			} catch (error) {
				if (turn !== asked.current) return;
				failure ||= (error as Error).message;
			}
		}
		setError(failure);
		setLoading(false);
	}

	const open = () => browse(...nearest(start));
	useEffect(() => {
		void open();
		return () => void asked.current++;
	}, []);

	// Going to another folder removes or disables the control that was pressed.
	useLayoutEffect(() => {
		const at = document.activeElement;
		if (listing && (!at || at === document.body || at.matches(":disabled"))) {
			list.current?.focus({ preventScroll: true });
		}
	}, [listing]);

	const text = query.trim();
	const typed = /^[/~]/.test(text) ? text : undefined;
	const filter = typed ? "" : text.toLowerCase();
	const matches = listing?.folders.filter((name) => name.toLowerCase().includes(filter)) ?? [];
	const plain = filter ? matches : matches.filter((name) => !name.startsWith("."));
	const dotted = filter ? [] : matches.filter((name) => name.startsWith("."));
	const trail = listing ? crumbs(listing.path) : [];
	const target = typed ?? listing?.path;

	async function choose() {
		if (!target || busy) return;
		setBusy(true);
		setError("");
		try {
			await onChoose(target);
			onClose();
		} catch (error) {
			setError((error as Error).message);
			setBusy(false);
		}
	}

	/** Makes a folder in the listed one and opens it. Choosing it stays a separate step. */
	async function create() {
		const name = naming?.trim();
		if (!name || !listing || busy || loading) return;
		setBusy(true);
		setError("");
		try {
			const { path } = await host.request<{ path: string }>({ op: "folder-create", parent: listing.path, name });
			setNaming(undefined);
			void browse(path, listing.path);
		} catch (error) {
			setError((error as Error).message);
			nameField.current?.focus();
		}
		setBusy(false);
	}

	function stopNaming() {
		if (busy) return;
		flushSync(() => {
			setNaming(undefined);
			setError("");
		});
		newFolder.current?.focus();
	}

	const folder = (name: string) => (
		<li key={name}>
			<button
				type="button"
				tabIndex={-1}
				disabled={busy}
				className={row}
				onClick={() => void browse(inside(listing!.path, name))}
			>
				<span className="min-w-0 wrap-anywhere">{name}</span>
				<IconChevronRight className="size-3.5 shrink-0" aria-hidden />
			</button>
		</li>
	);

	return (
		<Dialog
			open
			onOpenChange={(value) => {
				if (!value && !busy) onClose();
			}}
		>
			<DialogContent
				// Focusing a field on a touch screen would open its keyboard over the folders.
				initialFocus={() => matchMedia("(pointer: coarse)").matches ? list.current : search.current}
				className="grid-cols-1 gap-3 sm:max-w-md"
			>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
				</DialogHeader>
				<div className="flex min-w-0 items-start gap-1">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Home folder"
						title="Home folder"
						disabled={busy}
						onClick={() => void browse(undefined)}
					>
						<IconHome aria-hidden />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Parent folder"
						title="Parent folder"
						disabled={busy || !listing?.parent}
						onClick={() => void browse(listing!.parent!)}
					>
						<IconArrowUpMicro aria-hidden />
					</Button>
					<nav aria-label="Current folder" className="min-w-0 flex-1">
						<ol className="flex min-h-6.5 flex-wrap items-center text-xs">
							{trail.map(({ name, path }, index) => (
								<li key={path} className="flex min-w-0 items-center">
									{index > 0 && <span aria-hidden>/</span>}
									{index === trail.length - 1
										? (
											<span aria-current="location" className="px-1 font-medium wrap-anywhere">
												{name}
											</span>
										)
										: (
											<button
												type="button"
												disabled={busy}
												className="rounded-sm px-1 text-left outline-none wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
												onClick={() => void browse(path)}
											>
												{name}
											</button>
										)}
								</li>
							))}
						</ol>
					</nav>
				</div>
				{naming === undefined
					? (
						<div className="flex min-w-0 gap-2">
							<Input
								ref={search}
								aria-label="Filter folders or paste a path"
								placeholder="Filter or paste a path"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={query}
								disabled={busy}
								onChange={(event) => {
									setQuery(event.target.value);
									setError("");
								}}
								onKeyDown={(event) => {
									if (event.nativeEvent.isComposing) return;
									if (event.key === "ArrowDown") {
										event.preventDefault();
										list.current?.querySelector("button")?.focus();
									}
									if (event.key !== "Enter") return;
									event.preventDefault();
									if (typed) void browse(typed);
									else if (filter && plain[0]) void browse(inside(listing!.path, plain[0]));
								}}
							/>
							<Button
								ref={newFolder}
								variant="outline"
								disabled={busy || loading || !listing}
								onClick={() => {
									setQuery("");
									setError("");
									setNaming("");
								}}
							>
								New folder
							</Button>
						</div>
					)
					: (
						<form
							className="flex min-w-0 items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								// React would carry this on to a form the chooser was opened from.
								event.stopPropagation();
								void create();
							}}
							onKeyDown={(event) => {
								if (event.key !== "Escape") return;
								// Escape cancels the new folder before it reaches the dialog.
								event.stopPropagation();
								stopNaming();
							}}
						>
							<Input
								ref={nameField}
								autoFocus
								aria-label="New folder name"
								placeholder="Folder name"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								value={naming}
								readOnly={busy}
								onChange={(event) => {
									setNaming(event.target.value);
									setError("");
								}}
							/>
							<Button type="submit" disabled={busy || loading || !naming.trim()}>
								{busy ? "Creating…" : "Create"}
							</Button>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label="Cancel new folder"
								title="Cancel new folder"
								disabled={busy}
								onClick={stopNaming}
							>
								<IconX aria-hidden />
							</Button>
						</form>
					)}
				<div
					key={listing?.path}
					ref={list}
					role="group"
					aria-label={listing ? `Folders in ${listing.path}` : "Folders"}
					aria-busy={loading}
					// One tab stop, so a long listing never stands between the field and the buttons.
					tabIndex={0}
					onKeyDown={move}
					className="h-[min(16rem,40dvh)] overflow-y-auto overscroll-contain rounded-md border border-border p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					{plain.length > 0 && <ul>{plain.map(folder)}</ul>}
					{dotted.length > 0 && (
						<>
							<button
								type="button"
								tabIndex={-1}
								aria-expanded={hidden}
								disabled={busy}
								className={row}
								onClick={() => setHidden(!hidden)}
							>
								{hidden ? "Hide" : "Show"} {dotted.length} hidden {dotted.length === 1 ? "folder" : "folders"}
							</button>
							{hidden && <ul>{dotted.map(folder)}</ul>}
						</>
					)}
					{listing && !matches.length && (
						<div className="px-2 py-1">
							<Status>{filter ? "No matching folders" : "No folders in here"}</Status>
						</div>
					)}
					{!listing && !loading && (
						<Button variant="outline" onClick={() => void open()}>Try again</Button>
					)}
				</div>
				{error && <Problem>{error}</Problem>}
				<DialogFooter className="min-w-0 sm:items-center">
					{loading && <div className="sm:mr-auto"><Status>Loading…</Status></div>}
					<Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
					<Button
						className="min-w-0 shrink"
						disabled={busy || loading || !target || naming !== undefined}
						onClick={() => void choose()}
					>
						{action} <PathEnd>{typed ?? trail.at(-1)?.name ?? "folder"}</PathEnd>
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * A button that asks for a folder on the host, in the desktop's own dialog or the in-app chooser,
 * and hands it to `onChoose`. Cancelling calls nothing.
 */
export function ChooseFolder({ title, start, onChoose, onError, disabled, ...props }:
	& Omit<ComponentProps<typeof Button>, "title" | "onClick" | "onError">
	& Pick<ComponentProps<typeof FolderChooser>, "title" | "start" | "onChoose">
	& {
		/** Hears a failure of the desktop's dialog, or of `onChoose` after it closed; the in-app chooser shows its own. */
		onError: (message: string) => void;
	})
{
	const [open, setOpen] = useState(false);
	const picking = useRef(false);

	async function pick() {
		if (!desktop) return setOpen(true);
		if (picking.current) return;
		picking.current = true;
		try {
			const path = await desktop.project();
			if (path) await onChoose(path);
		} catch (error) {
			onError((error as Error).message);
		} finally {
			picking.current = false;
		}
	}

	return (
		<>
			<Button type="button" variant="outline" disabled={disabled} onClick={() => void pick()} {...props} />
			{open && (
				<FolderChooser title={title} start={start} onChoose={onChoose} onClose={() => setOpen(false)} />
			)}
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
			control={(save) => (
				<>
					<ChooseFolder
						title={props.label}
						aria-label={`Choose ${props.label.toLowerCase()}…`}
						start={props.saved}
						disabled={props.saved === undefined || props.disabled}
						onChoose={save}
						onError={setError}
					>
						Choose…
					</ChooseFolder>
					{reset && props.saved && (
						<Button
							variant="ghost"
							disabled={props.disabled}
							onClick={() => void save("").catch((error: Error) => setError(error.message))}
						>
							Use default
						</Button>
					)}
				</>
			)}
		/>
	);
}

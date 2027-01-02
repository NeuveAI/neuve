import { type ComponentProps, type ComponentType, type KeyboardEvent, type ReactNode } from "react";

import { Button, DESTRUCTIVE_ACTION, face, initials, Input, LIST } from "@ace/ui";
import type { CredentialStatus } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

/** What a link in Settings' words looks like. */
export const LINK = "rounded-sm [--focus-offset:2px] text-foreground underline decoration-input underline-offset-2 hover:text-accent hover:decoration-current";

export function Link({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className={LINK}
		>
			{children}
		</a>
	);
}

/** One outlined list in a dialog, a line for each person, machine or question. */
export const DIALOG_LIST = "flex min-w-0 flex-col divide-y divide-[light-dark(#f0ebe0,var(--nv-line-2))] rounded-lg border border-edge bg-card text-ui *:flex *:min-h-11 *:min-w-0 *:items-center *:gap-2.5 *:px-3 *:py-1.75";

/** A person's picture from GitHub, or their initials. One who is `away` has only a ring. */
export function Person({ name, github, away }: { name: string; github?: string | undefined; away?: boolean }) {
	if (github) return <img src={`https://github.com/${github}.png?size=48`} alt="" className="size-6 shrink-0 rounded-full bg-muted" />;
	return (
		<span
			aria-hidden
			className={`grid size-6 shrink-0 place-items-center rounded-full text-[10px]/2.5 font-semibold ${away ? "bg-(--nv-expand) text-(--nv-ink-2) inset-ring inset-ring-input" : ""}`}
			style={away ? undefined : { background: face(name) }}
		>
			{initials(name)}
		</span>
	);
}

/** Keeps Enter from submitting the form around a field or a choice, where that would test or save before the person asks. */
export function holdEnter(event: KeyboardEvent) {
	if (event.key === "Enter") event.preventDefault();
}

export function Page({ children }: { children: ReactNode }) {
	return <div className="flex flex-col gap-7">{children}</div>;
}

/** A titled list of rows. */
export function Group({ title, action, children }: {
	title?: string;
	/** A control beside the title. */
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="flex flex-col gap-2" aria-label={title}>
			{title && (
				<div className="flex min-h-7 items-center justify-between gap-2">
					<h3 className="text-xs/4.5 font-semibold text-(--nv-ink-2)">{title}</h3>
					{action}
				</div>
			)}
			<div className={`${LIST} empty:hidden`}>{children}</div>
		</section>
	);
}

/** Label and at most one line of description on the left, controls on the right, or under it where they don't fit beside it. */
export function Row({ label, description, children, busy, footer, id, under }: {
	label: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	/** What the row does with a change just made, such as "Saving…", placed so that the controls stay where they were pressed. */
	busy?: string | false;
	/** Full-width content under the row: inline forms, confirmations, and action results. */
	footer?: ReactNode;
	id?: string;
	/** Belongs to the row above it. */
	under?: boolean;
}) {
	return (
		<div className={`flex flex-col gap-2 pb-2.5 ${under ? "" : "pt-2.5"}`}>
			<div className="flex min-h-8 flex-wrap items-center gap-2 md:flex-nowrap">
				<div className="flex min-w-0 grow basis-45 flex-col gap-px wrap-anywhere md:pr-2">
					<div id={id} className={`font-medium text-foreground ${under ? "text-ui" : "text-sm"}`}>{label}</div>
					{description && (
						<div data-slot="value" className="text-xs/4.5 text-pretty text-(--nv-ink-2)">
							{description}
						</div>
					)}
				</div>
				{busy && <div className="order-last basis-full md:order-none md:basis-auto"><Status>{busy}</Status></div>}
				{children && <div className="contents shrink-0 flex-wrap items-center gap-2 md:flex md:max-w-[calc(100%-5.5rem)]">{children}</div>}
			</div>
			{footer}
		</div>
	);
}

/** A field under its visible label, with what else to know about it below. */
export function Labeled({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id: string }) {
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<label htmlFor={id} className="text-xs font-medium text-foreground">{label}</label>
			{children}
			{hint && <p className="text-xs/relaxed text-(--nv-ink-2)">{hint}</p>}
		</div>
	);
}

/** A read-only value in a row's control slot. */
export function Value({ children }: { children: ReactNode }) {
	return <span role="status" data-slot="value" className="text-xs/4.5 wrap-anywhere text-(--nv-ink-2)">{children}</span>;
}

/** A text setting saved explicitly; Save appears once the draft differs from the saved value. */
export function TextRow({ label, description, saved, onSave, field: Field = Input, control, footer, disabled, ...props }:
	& Omit<ComponentProps<typeof Input>, "value" | "onChange" | "onSubmit">
	& {
		label: string;
		description?: ReactNode;
		saved?: string;
		onSave: (value: string) => Promise<void>;
		field?: ComponentType<ComponentProps<typeof Input>>;
		/** Another way to set the value; `save` saves what it is given, and the row shows why if that fails. */
		control?: (save: (value: string) => Promise<void>, locked: boolean) => ReactNode;
		footer?: ReactNode;
	})
{
	const [draft, setDraft] = useLocalAtom<string | undefined>(() => undefined);
	const [action, setAction] = useLocalAtom<{ busy?: boolean; error?: string }>(() => ({}));
	const value = draft ?? (saved || "");
	const dirty = draft !== undefined && draft.trim() !== (saved || "");
	const locked = saved === undefined || !!disabled || !!action.busy;

	async function save(value: string) {
		setAction({ busy: true });
		try {
			await onSave(value);
			setDraft(undefined);
			setAction({});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	const form = (
		<form
			className="flex max-w-full min-w-0 gap-1.5"
			onSubmit={(event) => {
				event.preventDefault();
				void save(value.trim());
			}}
		>
			<Field
				spellCheck={false}
				aria-label={label}
				className="md:w-80"
				value={value}
				disabled={locked}
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || draft === undefined) return;
					setDraft(undefined);
				}}
				{...props}
			/>
			{dirty && <Button type="submit" disabled={locked}>{action.busy ? "Saving…" : "Save"}</Button>}
		</form>
	);

	return (
		<Row
			label={label}
			description={description}
			busy={action.busy && !dirty && "Saving…"}
			footer={(footer || action.error) && (
				<>
					{footer}
					{action.error && <Problem>{action.error}</Problem>}
				</>
			)}
		>
			{control
				? (
					<div className="flex min-w-0 flex-wrap items-center gap-2 md:justify-end">
						{form}
						{control(save, locked)}
					</div>
				)
				: form}
		</Row>
	);
}

const sources = {
	keychain: "Saved in Keychain",
	environment: "From the environment",
	missing: "Not set",
	unavailable: "Keychain access needed",
};

/** A secret Ace finds as it finds a provider key: in the environment or in Keychain. */
export function KeyRow({ id, label, subject, status, disabled, under, onSave, onRemove, onCheck }: {
	id: string;
	label: string;
	/** What the controls name, such as "Anthropic key". */
	subject: string;
	status: CredentialStatus & { rejected?: true };
	disabled: boolean;
	under?: boolean;
	onSave: (value: string) => Promise<unknown>;
	onRemove: () => Promise<unknown>;
	onCheck?: () => Promise<unknown>;
}) {
	const [value, setValue] = useLocalAtom(() => "");
	const [editing, setEditing] = useLocalAtom(() => false);
	const [confirm, setConfirm] = useLocalAtom(() => false);
	const [action, setAction] = useLocalAtom<{ busy?: string; error?: string; message?: string }>(() => ({}));
	const locked = disabled || !!action.busy;

	async function run(op: "save" | "check" | "remove") {
		setAction({ busy: op === "remove" ? "Removing…" : onCheck ? "Checking…" : "Saving…" });
		try {
			await (op === "save" ? onSave(value) : op === "check" ? onCheck!() : onRemove());
			if (op === "save") {
				setValue("");
				setEditing(false);
			}
			setConfirm(false);
			setAction({
				message: op === "check"
					? "Connection verified."
					: op === "remove"
					? "Key removed."
					: "Key saved.",
			});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	return (
		<Row
			id={`${id}-label`}
			under={under}
			label={label}
			description={`${
				status.override ? `${status.override} overrides Keychain` : sources[status.source]
			}${status.rejected ? `, but ${label} rejected it` : ""}`}
			footer={
				<>
					{editing && (
						<form
							className="flex flex-col gap-2.5"
							onSubmit={(event) => {
								event.preventDefault();
								void run("save");
							}}
						>
							<Input
								tall
								id={id}
								autoFocus
								type="password"
								autoComplete="new-password"
								spellCheck={false}
								aria-label={subject}
								value={value}
								maxLength={4096}
								disabled={locked}
								placeholder="API key"
								onChange={(event) => setValue(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Escape" || action.busy) return;
									setEditing(false);
									setValue("");
								}}
							/>
							<div className="flex gap-1.5">
								<Button type="submit" disabled={locked || !value.trim()}>
									{onCheck ? "Check and save" : "Save"}
								</Button>
								<Button
									type="button"
									variant="ghost"
									disabled={!!action.busy}
									onClick={() => {
										setEditing(false);
										setValue("");
									}}
								>
									Cancel
								</Button>
							</div>
						</form>
					)}
					{confirm && (
						<Confirm
							action="Remove key"
							busy={locked}
							onConfirm={() => void run("remove")}
							onCancel={() => setConfirm(false)}
						>
							Remove the saved {subject}?
						</Confirm>
					)}
					{status.waiting && <Status>{status.waiting}…</Status>}
					{status.error && <Problem>{status.error}</Problem>}
					{action.busy && <Status>{action.busy}</Status>}
					{action.error && <Problem>{action.error}</Problem>}
					{action.message && <Status>{action.message}</Status>}
				</>
			}
		>
			{onCheck && (status.source === "keychain" || status.source === "environment") && (
				<Button
					variant="outline"
					aria-label={`Check ${label} connection`}
					disabled={locked}
					onClick={() => void run("check")}
				>
					Check
				</Button>
			)}
			{/* A saved key would go unused while the environment overrides it. */}
			{!editing && !status.override && (
				<Button
					variant="outline"
					aria-label={`${status.stored ? "Replace" : "Add"} ${subject}`}
					disabled={locked}
					onClick={() => {
						setConfirm(false);
						setEditing(true);
					}}
				>
					{status.stored ? "Replace" : "Add key"}
				</Button>
			)}
			{status.stored && !confirm && (
				<Button
					variant="ghost"
					className="-mr-2"
					aria-label={`Remove ${subject}…`}
					disabled={locked}
					onClick={() => {
						setEditing(false);
						setConfirm(true);
					}}
				>
					Remove…
				</Button>
			)}
		</Row>
	);
}

/** An inline confirmation for a destructive action, shown in a row's footer. */
export function Confirm({ children, action, busy, onConfirm, onCancel }: {
	children: ReactNode;
	action: string;
	busy?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	return (
		<div className="flex flex-col gap-2.5 rounded-[9px] border bg-(--nv-expand) p-3 text-ui text-pretty">
			<p>{children}</p>
			<div className="flex flex-wrap gap-1.5">
				<Button className={DESTRUCTIVE_ACTION} disabled={busy} onClick={onConfirm}>{action}</Button>
				<Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
			</div>
		</div>
	);
}

export function Status({ children }: { children: ReactNode }) {
	return <p role="status" className="text-xs/4.5 text-(--nv-ink-2)">{children}</p>;
}

export function Problem({ children }: { children: ReactNode }) {
	return <p role="alert" className="text-xs/4.5 break-words text-destructive">{children}</p>;
}

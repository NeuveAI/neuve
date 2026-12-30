import { type ComponentProps, type ComponentType, type KeyboardEvent, type ReactNode } from "react";

import { Button, DESTRUCTIVE_ACTION, Input } from "@ace/ui";
import type { CredentialStatus } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

export function Link({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className="text-primary underline-offset-2 hover:underline"
		>
			{children}
		</a>
	);
}

/** Keeps Enter from submitting the form around a field or a choice, where that would test or save before the person asks. */
export function holdEnter(event: KeyboardEvent) {
	if (event.key === "Enter") event.preventDefault();
}

export function Page({ children }: { children: ReactNode }) {
	return <div className="flex flex-col gap-5">{children}</div>;
}

/** A titled card of rows separated by hairlines, with an optional control beside the title. */
export function Group({ title, action, children }: {
	title?: string;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="flex flex-col" aria-label={title}>
			{(title || action) && (
				<div className="flex min-h-7 items-center justify-between gap-2 pb-1.5">
					{title && <h3 className="text-xs font-semibold text-(--nv-ink-2)">{title}</h3>}
					{action && <div className="ml-auto">{action}</div>}
				</div>
			)}
			<div className="flex flex-col divide-y divide-border rounded-lg border border-edge bg-card *:px-3.5 empty:hidden">{children}</div>
		</section>
	);
}

/** Label and at most one line of description on the left, controls on the right. */
export function Row({ label, description, children, busy, footer, id }: {
	label: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	/** What the row does with a change just made, such as "Saving…", beside its controls until that ends. */
	busy?: string | false;
	/** Full-width content under the row: inline forms, confirmations, and action results. */
	footer?: ReactNode;
	id?: string;
}) {
	return (
		<div className="flex flex-col gap-2 py-2.5">
			<div className="flex flex-col gap-2 @md:min-h-8 @md:flex-row @md:items-center @md:justify-between @md:gap-6">
				<div className="flex min-w-0 flex-col gap-0.5">
					<div id={id} className="text-sm font-medium text-foreground">{label}</div>
					{description && (
						<div data-slot="value" className="text-xs/relaxed break-words text-pretty text-(--nv-ink-2)">
							{description}
						</div>
					)}
				</div>
				{children && (
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						{children}
						{/* Before the controls where they sit at the right end, so that they stay where they were pressed. */}
						{busy && <div className="@md:order-first"><Status>{busy}</Status></div>}
					</div>
				)}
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
	return <span role="status" data-slot="value" className="text-xs text-(--nv-ink-2)">{children}</span>;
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
			className="flex max-w-full min-w-0 gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				void save(value.trim());
			}}
		>
			<Field
				spellCheck={false}
				aria-label={label}
				className="w-64"
				value={value}
				disabled={locked}
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || draft === undefined) return;
					// Escape discards the draft before it reaches the dialog.
					event.stopPropagation();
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
					// Beside the label, extra controls wrap before they squeeze it.
					<div className="flex min-w-0 flex-wrap items-center gap-2 @md:max-w-84 @md:justify-end @min-[40rem]:max-w-none">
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
export function KeyRow({ id, label, subject, status, disabled, onSave, onRemove, onCheck }: {
	id: string;
	label: string;
	/** What the controls name, such as "Anthropic key". */
	subject: string;
	status: CredentialStatus & { rejected?: true };
	disabled: boolean;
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
			label={label}
			description={`${
				status.override ? `${status.override} overrides Keychain` : sources[status.source]
			}${status.rejected ? `, but ${label} rejected it` : ""}`}
			footer={
				<>
					{editing && (
						<form
							className="flex flex-col gap-2 @md:flex-row"
							onSubmit={(event) => {
								event.preventDefault();
								void run("save");
							}}
						>
							<Input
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
									// Escape cancels the key form before it reaches the dialog.
									event.stopPropagation();
									setEditing(false);
									setValue("");
								}}
							/>
							<div className="flex shrink-0 justify-end gap-2">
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
								<Button type="submit" disabled={locked || !value.trim()}>
									{onCheck ? "Check and save" : "Save"}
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
		<div className="flex flex-col gap-2 rounded-md border bg-muted/50 p-3 text-ui @md:flex-row @md:items-center @md:justify-between">
			<p>{children}</p>
			<div className="flex shrink-0 flex-wrap justify-end gap-2">
				<Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
				<Button className={DESTRUCTIVE_ACTION} disabled={busy} onClick={onConfirm}>{action}</Button>
			</div>
		</div>
	);
}

export function Status({ children }: { children: ReactNode }) {
	return <p role="status" className="text-xs/relaxed text-(--nv-ink-2)">{children}</p>;
}

export function Problem({ children }: { children: ReactNode }) {
	return <p role="alert" className="text-xs/relaxed break-words text-destructive">{children}</p>;
}

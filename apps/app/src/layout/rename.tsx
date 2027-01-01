import { type FormEvent, useEffect, useId, useRef } from "react";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
	Input,
} from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

type Props = {
	name: string;
	title?: string;
	label?: string;
	description?: string;
	maxLength?: number;
	pattern?: string;
	required?: boolean;
	onSave: (name: string) => void | Promise<void>;
	onCancel: () => void;
};

export function Rename(
	{
		name,
		title = "Rename tab",
		label = "Tab name",
		description,
		maxLength = 80,
		pattern,
		required,
		onSave,
		onCancel,
	}: Props,
) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useLocalAtom(() => false);
	const [error, setError] = useLocalAtom(() => "");

	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			const node = input.current;
			if (!node) return;
			node.value = name;
			node.focus();
			node.select();
		});
		return () => cancelAnimationFrame(frame);
	}, [name]);

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			await onSave(input.current?.value ?? name);
		} catch (error) {
			setError((error as Error).message);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog open onOpenChange={next => (next || busy ? undefined : onCancel())}>
			<DialogContent className="sm:max-w-80" showCloseButton={false}>
				<form className="flex flex-col gap-3.5" onSubmit={save}>
					<DialogTitle>{title}</DialogTitle>
					<div className="grid gap-1.5">
						<label htmlFor={id} className="text-xs/4 font-medium">{label}</label>
						<Input
							ref={input}
							id={id}
							tall
							defaultValue={name}
							maxLength={maxLength}
							pattern={pattern}
							required={required}
							disabled={busy}
							aria-invalid={!!error}
							// The browser blocks a malformed submit before save() could clear a refusal.
							onChange={() => setError("")}
							autoCorrect="off"
							autoCapitalize="off"
							spellCheck={false}
						/>
						{error && <p role="alert" className="text-xs/4.5 text-destructive">{error}</p>}
						<DialogDescription className={description && !error ? "text-xs/4.5 text-(--nv-ink-2)" : "sr-only"}>
							{description || "Set a custom tab name."}
						</DialogDescription>
					</div>
					<DialogFooter>
						<Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
							Cancel
						</Button>
						<Button type="submit" disabled={busy}>{busy ? "Renaming…" : "Rename"}</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

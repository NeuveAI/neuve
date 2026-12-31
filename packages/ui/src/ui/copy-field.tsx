import { type Ref, useEffect, useRef } from "react";

import { useLocalAtom } from "../hooks/use-local-atom";
import { IconCheck, IconCopy } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";

/** Copies `value`, and shows a check once it has. `onResult` says whether the browser allowed it. */
function CopyButton({ value, name, className, onResult, ref }: {
	value: string;
	name: string;
	className?: string;
	onResult?: (copied: boolean) => void;
	ref?: Ref<HTMLButtonElement>;
}) {
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [copied, setCopied] = useLocalAtom(() => false);
	useEffect(() => () => clearTimeout(timer.current), []);

	async function copy() {
		clearTimeout(timer.current);
		let done = true;
		try {
			await navigator.clipboard.writeText(value);
		} catch {
			done = false;
		}
		setCopied(done);
		onResult?.(done);
		clearTimeout(timer.current);
		if (done) timer.current = setTimeout(() => setCopied(false), 1500);
	}

	return (
		<>
			<Button
				ref={ref}
				type="button"
				variant="ghost"
				size="icon-sm"
				className={cn(copied && "bg-(--nv-raised-2)", className)}
				data-copied={copied || undefined}
				aria-label={name}
				onClick={copy}
			>
				{copied ? <IconCheck aria-hidden /> : <IconCopy aria-hidden />}
			</Button>
			<span role="status" className="sr-only">{copied && "Copied"}</span>
		</>
	);
}

/**
 * A value to take elsewhere, shown whole, with a button that copies it. When the browser refuses,
 * the value is left selected and the field says so.
 */
function CopyField({ value, shown, name = "Copy", refused, ref }: {
	value: string;
	/** Stands in for a value that is a secret or carries one, which then never reaches the page and is never selected. */
	shown?: string;
	/** The button's name, where there is more than one. */
	name?: string;
	/** What to say when the browser refuses, in place of the field's own words. */
	refused?: string;
	/** The button. */
	ref?: Ref<HTMLButtonElement>;
}) {
	const kind = /^https?:/.test(value) ? "link" : "text";
	const text = useRef<HTMLSpanElement>(null);
	const [denied, setDenied] = useLocalAtom(() => false);

	function finish(copied: boolean) {
		if (!copied && !shown && text.current) document.getSelection()?.selectAllChildren(text.current);
		setDenied(!copied);
	}

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex items-center gap-2 rounded-md border border-input bg-card py-1 pr-1 pl-3 font-mono text-xs/5 text-foreground">
				<span ref={text} translate="no" data-slot={shown ? undefined : "value"} className="min-w-0 flex-1 wrap-anywhere">{shown ?? value}</span>
				<CopyButton ref={ref} value={value} name={name} onResult={finish} />
			</div>
			{denied && (
				<p role="alert" className="text-xs/relaxed text-destructive">
					{refused ?? `Your browser didn't allow copying.${shown ? "" : ` Copy the selected ${kind} yourself.`}`}
				</p>
			)}
		</div>
	);
}

export { CopyButton, CopyField };

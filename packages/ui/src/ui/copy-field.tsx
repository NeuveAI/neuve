import { type Ref, useEffect, useRef } from "react";

import { useLocalAtom } from "../hooks/use-local-atom";
import { IconCheck, IconCopy } from "../icons";
import { Button } from "./button";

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
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [last, setLast] = useLocalAtom<"copied" | "refused" | undefined>(() => undefined);
	useEffect(() => () => clearTimeout(timer.current), []);

	async function copy() {
		clearTimeout(timer.current);
		try {
			await navigator.clipboard.writeText(value);
			setLast("copied");
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setLast(undefined), 1500);
		} catch {
			if (!shown && text.current) document.getSelection()?.selectAllChildren(text.current);
			setLast("refused");
		}
	}

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex items-center gap-2 rounded-md border border-input bg-card py-1 pr-1 pl-3 font-mono text-xs/5 text-foreground">
				<span ref={text} translate="no" data-slot={shown ? undefined : "value"} className="min-w-0 flex-1 wrap-anywhere">{shown ?? value}</span>
				<Button
					ref={ref}
					type="button"
					variant="ghost"
					size="icon-sm"
					className={last === "copied" ? "bg-(--nv-raised-2)" : undefined}
					aria-label={name}
					onClick={copy}
				>
					{last === "copied" ? <IconCheck aria-hidden /> : <IconCopy aria-hidden />}
				</Button>
				<span role="status" className="sr-only">{last === "copied" && "Copied"}</span>
			</div>
			{last === "refused" && (
				<p role="alert" className="text-xs/relaxed text-destructive">
					{refused ?? `Your browser didn't allow copying.${shown ? "" : ` Copy the selected ${kind} yourself.`}`}
				</p>
			)}
		</div>
	);
}

export { CopyField };

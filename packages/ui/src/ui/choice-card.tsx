import { type ReactNode, useId } from "react";

import { cn } from "../lib/utils";

type Choice<T extends string> = {
	value: T;
	title: ReactNode;
	/** What choosing it means. */
	detail?: ReactNode;
	/** What else to settle for this choice, in its card and outside its press area. */
	children?: ReactNode;
};

/**
 * One choice of a few that each need a sentence. They are the browser's own radio buttons: one Tab
 * stop, arrows move the choice and Space takes it. `compact` sets them as short lines, each with its dot.
 */
function ChoiceCards<T extends string>({ label, labelHidden, compact, value, choices, disabled, onValueChange }: {
	/** What is being chosen. */
	label: string;
	/** Leaves the name to screen readers, where a heading above already says it. */
	labelHidden?: boolean;
	compact?: boolean;
	value: T;
	choices: Choice<T>[];
	disabled?: boolean;
	onValueChange: (value: T) => void;
}) {
	const name = useId();
	return (
		<fieldset className={cn("flex min-w-0 flex-col", compact ? "gap-1.5" : "gap-2")}>
			<legend className={labelHidden ? "sr-only" : "mb-1.5 text-xs/4.5 font-semibold text-(--nv-ink-2)"}>{label}</legend>
			{choices.map((choice) => (
				<div
					key={choice.value}
					className={cn(
						"border bg-card outline-ring transition-[background-color,border-color,box-shadow] not-has-[>label>:disabled]:hover:bg-background has-[>label>:focus-visible]:outline-2 motion-reduce:transition-none",
						compact
							? "rounded-md outline-offset-2 has-[>label>:checked]:border-primary has-[>label>:checked]:bg-background"
							: "rounded-lg border-edge -outline-offset-1 has-[>label>:checked]:shadow-[0_0_0_1px_var(--primary)]",
					)}
				>
					<label
						className={cn(
							"flex cursor-pointer has-disabled:cursor-default touch:min-h-touch",
							compact ? "items-start gap-2.5 px-2.5 py-2 touch:py-3" : "flex-col justify-center px-3 py-2.5 forced-colors:flex-row forced-colors:justify-start forced-colors:gap-2",
						)}
					>
						<input
							type="radio"
							name={name}
							value={choice.value}
							checked={choice.value === value}
							disabled={disabled}
							onChange={() => onValueChange(choice.value)}
							// WebKit leaves the keyboard where it was when a radio or its label is pressed.
							onClick={(event) => event.currentTarget.focus()}
							// High contrast draws no shadow, so there the dot says which is chosen.
							className={compact ? "mt-0.75 size-3.5 shrink-0 accent-primary outline-none" : "outline-none not-forced-colors:sr-only"}
						/>
						<span className={cn("min-w-0 text-ui text-pretty wrap-anywhere", !compact && "flex flex-col gap-0.5")}>
							<span className={compact ? "font-medium" : "flex flex-wrap items-center gap-x-2 text-sm/5.5 font-medium"}>{choice.title}</span>
							{choice.detail && <>{compact && " "}<span className={compact ? undefined : "text-(--nv-ink-2)"}>{choice.detail}</span></>}
						</span>
					</label>
					{choice.children && <div className="-mt-0.5 px-3 pb-2.5">{choice.children}</div>}
				</div>
			))}
		</fieldset>
	);
}

export { ChoiceCards };

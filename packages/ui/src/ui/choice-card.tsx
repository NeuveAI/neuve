import { type ReactNode, useId } from "react";

type Choice<T extends string> = {
	value: T;
	title: ReactNode;
	/** What choosing it means. */
	detail?: ReactNode;
	/** What else to settle for this choice, shown under its card and outside its press area. */
	children?: ReactNode;
};

/**
 * One choice of a few that each need a sentence. They are the browser's own radio buttons: one Tab
 * stop, arrows move the choice and Space takes it.
 */
function ChoiceCards<T extends string>({ label, labelHidden, value, choices, disabled, onValueChange }: {
	/** What is being chosen. */
	label: string;
	/** Leaves the name to screen readers, where a heading above already says it. */
	labelHidden?: boolean;
	value: T;
	choices: Choice<T>[];
	disabled?: boolean;
	onValueChange: (value: T) => void;
}) {
	const name = useId();
	return (
		<fieldset className="flex min-w-0 flex-col gap-1.5">
			<legend className={labelHidden ? "sr-only" : "mb-1 text-xs font-semibold text-muted-foreground"}>{label}</legend>
			{choices.map((choice) => (
				<div key={choice.value} className="flex flex-col gap-1.5">
					<label className="flex cursor-pointer items-start gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 outline-offset-2 outline-ring transition-colors not-has-disabled:hover:bg-muted has-checked:border-primary has-checked:bg-muted has-disabled:cursor-default has-focus-visible:outline-2 touch:min-h-touch touch:py-3 motion-reduce:transition-none">
						<input
							type="radio"
							name={name}
							value={choice.value}
							checked={choice.value === value}
							disabled={disabled}
							onChange={() => onValueChange(choice.value)}
							// WebKit leaves the keyboard where it was when a radio or its label is pressed.
							onClick={(event) => event.currentTarget.focus()}
							className="mt-0.75 size-3.5 shrink-0 accent-primary outline-none"
						/>
						<span className="flex min-w-0 flex-col text-xs/4.5 wrap-anywhere">
							<span className="flex flex-wrap items-center gap-x-2 text-ui font-medium">{choice.title}</span>
							{choice.detail && <span className="text-pretty">{choice.detail}</span>}
						</span>
					</label>
					{choice.children && <div className="pl-8">{choice.children}</div>}
				</div>
			))}
		</fieldset>
	);
}

export { ChoiceCards };

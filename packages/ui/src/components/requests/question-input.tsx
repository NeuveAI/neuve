import type { ComponentPropsWithRef } from "react";

import { cn } from "../../lib/utils";

/** One answer to choose; the whole row is its target. */
export const OPTION =
	"flex cursor-pointer items-start gap-2 rounded-md px-2 py-1 hover:bg-muted has-disabled:cursor-not-allowed touch:min-h-touch touch:py-3";

/** An answer's radio button or checkbox: a ring on the card's ground until it is chosen, then the browser's own mark in ink. */
export const CHOICE =
	"mt-1 size-3.5 shrink-0 accent-primary not-checked:appearance-none not-checked:border-[1.5px] not-checked:border-input not-checked:bg-card not-checked:[[type=checkbox]]:rounded-sm not-checked:[[type=radio]]:rounded-full";

type Props = Omit<ComponentPropsWithRef<"textarea">, "onChange" | "value" | "name"> & {
	label: string;
	name: string;
	active: boolean;
	value: string;
	onActive: () => void;
	onChange: (value: string) => void;
};

/** Controlled custom answer with the same input layout as the shared legacy questionnaire. */
export function QuestionInput({
	label,
	name,
	active,
	value,
	disabled,
	className,
	onActive,
	onChange,
	...props
}: Props) {
	return (
		<div className="mt-0.5">
			<label className={cn(OPTION, "px-1.5")}>
				<input
					type="radio"
					name={name}
					checked={active}
					disabled={disabled}
					onChange={onActive}
					className={CHOICE}
				/>
				<span className="text-sm/5.5 font-medium">Write a custom answer</span>
			</label>
			<div className="mt-0.5 ml-7">
				<textarea
					rows={2}
					maxLength={4000}
					aria-label={`Custom answer for ${label}`}
					placeholder="Type another answer"
					{...props}
					disabled={disabled}
					value={value}
					onFocus={onActive}
					onChange={event => onChange(event.currentTarget.value)}
					className={cn(
						"block min-h-14 w-full resize-y rounded-md border border-input bg-card px-2.5 py-1.5 text-ui transition-colors placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:bg-transparent disabled:text-muted-foreground",
						className,
					)}
				/>
			</div>
		</div>
	);
}

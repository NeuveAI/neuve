import { type ComponentType, type FocusEvent, useLayoutEffect, useRef } from "react";

import { dropCaret } from "../lib/drop-caret";
import { pressOnce } from "../lib/press-once";
import { cn } from "../lib/utils";
import { DropdownMenuItem } from "../ui/dropdown-menu";
import { SplitButton } from "../ui/split-button";
import { Spinner } from "../ui/spinner";

type Icon = ComponentType<{ className?: string }>;

/** Something a branch or its pull request could have done next, such as merging. */
export type GitAction = {
	/** Which action it is, so that its button stays the same one while it is underway. */
	id: string;
	label: string;
	icon?: Icon;
	/** The icon's color class. */
	tone?: string;
	/** Shown after the label, such as how many commits a rebase brings in. */
	count?: string;
	title?: string;
	/** Underway: the button shows a spinner and can't be clicked again. */
	pending?: boolean;
	onClick?: () => void;
	/** Less common actions, in the button's menu. */
	menu?: Pick<GitAction, "label" | "icon" | "onClick">[];
};

/** One action as a button, split when it has a menu; callers style it for where it sits. */
export function GitActionButton({ action, variant, className, primaryClassName }: {
	action: GitAction;
	variant: "ghost" | "outline";
	className?: string;
	primaryClassName?: string;
}) {
	const { label, icon: Glyph, tone, count, title, pending, onClick, menu } = action;
	const content = (
		<>
			{pending
				? (
					<span className="grid size-4 shrink-0 place-items-center text-foreground">
						<Spinner />
					</span>
				)
				: Glyph && <Glyph className={cn("size-4 shrink-0", tone || "text-muted-foreground")} aria-hidden />}
			{/* An unavailable button's text is quieter, but this one says what is going on. */}
			<span className={cn("min-w-0 truncate", pending && "text-foreground")}>{label}</span>
			{count && !pending && (
				<span className="ml-auto shrink-0 font-medium text-muted-foreground tabular-nums">
					{count}
				</span>
			)}
		</>
	);
	return (
		<SplitButton
			type="button"
			variant={variant}
			size="sm"
			title={title}
			className={className}
			primaryClassName={primaryClassName}
			triggerClassName="text-muted-foreground"
			contentClassName="inline-[max-content]"
			data-git-action
			disabled={pending}
			focusableWhenDisabled
			onClick={onClick}
			menu={menu?.map((item) => (
				<DropdownMenuItem key={item.label} onClick={item.onClick}>
					{item.icon && <item.icon className="size-4 text-muted-foreground" aria-hidden />}
					<span>{item.label}</span>
				</DropdownMenuItem>
			))}
			menuLabel={`${label} options`}
		>
			{content}
		</SplitButton>
	);
}

/**
 * For what holds Git actions, which come and go. When one with the keyboard goes, the action underway
 * takes it, and otherwise the group's first control that asks for nothing, so that a key pressed once
 * more never asks for the next action. What stands in for a group with nothing to offer takes the same
 * props, and the keyboard itself.
 */
export function useGitKeyboard<Group extends HTMLElement>() {
	const ref = useRef<Group>(null);
	// Whether the keyboard is in the group or a menu opened from it, or was in what just went.
	const held = useRef(false);
	useLayoutEffect(() => {
		if (!held.current || document.activeElement !== document.body) return;
		dropCaret();
		const next = (selector: string) => ref.current?.querySelector<HTMLElement>(selector);
		(next("[data-git-action][aria-disabled=true]") ?? next(":is(a, button):not([data-git-action], [data-git-action] + button)") ?? ref.current)?.focus();
	});
	return {
		ref,
		// A key held on an action is still down once the action is offered again, or another control has the keyboard.
		onKeyDown: pressOnce,
		onFocus: () => void (held.current = true),
		// A window that goes to the background takes no keyboard from its controls.
		onBlur: ({ target }: FocusEvent) => void (held.current = target === document.activeElement || !target.isConnected),
	};
}

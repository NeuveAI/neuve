import {
	createSelectController,
	type ListItem,
	Select,
	SelectContent,
	SelectEmpty,
	SelectInput,
	SelectItem,
	SelectList,
	SelectTrigger,
} from "@ui-sdk/react/select";
import { ToolbarButton } from "@ui-sdk/react/toolbar";
import * as fuzzysort from "fuzzysort";
import { type ReactElement, useMemo, useRef } from "react";

import { IconChevronDownMicro, IconSearch, IconX } from "../../icons";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { CHEVRON, ChoiceItem, ChoiceMenu, menuLayer } from "../../ui/dropdown-menu";
import { keptOnLeave, motion } from "../../ui/popup";

/** A selectable model (e.g. Opus, Sonnet). */
export type Model = { id: string; name: string; vendor?: string };

/** A reasoning effort accepted by the selected model. */
export type Effort = { id: string; name: string };

type ModelPickerProps = {
	models: Model[];
	model?: string;
	/** Omitted, the model and effort show as text. */
	onModelChange?: (model: string) => void;
	/** Reasoning efforts for the selected model. Omit to show the model alone. */
	efforts?: Effort[];
	effort?: string;
	onEffortChange?: (effort: string) => void;
	/** What a choice gives the keyboard to, such as the composer's editor, instead of the button. */
	finalFocus?: () => HTMLElement | null | undefined;
	/** The composer's toolbar holds its triggers; a line's are plain buttons. */
	toolbar?: boolean;
	size?: "line";
	className?: string;
};

function text(model: Model) {
	return [model.name, model.id, model.vendor].filter(Boolean).join(" ");
}

const TRIGGER = { composer: "touch-inset-y", line: "h-6.5 px-2 text-xs text-foreground" };

/** The one model and effort picker: the composer's, and an agent's line's. */
export function ModelPicker(
	{ models, model, onModelChange, efforts, effort, onEffortChange, finalFocus, toolbar, size, className }: ModelPickerProps,
) {
	let selected = models.find(item => item.id === model) ?? models[0];
	let level = efforts?.find(item => item.id === effort);
	let trigger = TRIGGER[size ?? "composer"];
	let wrap = (button: ReactElement) => toolbar ? <ToolbarButton render={button} /> : button;
	if (!onModelChange) {
		return (
			<span className={cn("flex min-w-0 items-center gap-1 px-2 text-xs/4 font-medium text-muted-foreground", className)}>
				<span className="truncate">{selected?.name}</span>
				{level && <span className="shrink-0">· {level.name}</span>}
			</span>
		);
	}
	return (
		<span className={cn("flex min-w-0 items-center gap-0.5", className)}>
			<ModelMenu models={models} selected={selected} onChange={onModelChange} finalFocus={finalFocus} wrap={wrap} trigger={trigger} />
			{level && onEffortChange && (
				<ChoiceMenu
					className="min-inline-40"
					label="Reasoning effort"
					value={effort}
					onChoose={onEffortChange}
					finalFocus={finalFocus}
					hint="Reasoning effort"
					trigger={wrap(
						<Button
							variant="ghost"
							aria-label={`Reasoning effort: ${level.name}`}
							className={cn("shrink-0 text-muted-foreground", trigger)}
						>
							<span className="truncate">{level.name}</span>
							<IconChevronDownMicro className={CHEVRON} />
						</Button>,
					)}
				>
					{efforts?.map(entry => (
						<ChoiceItem key={entry.id} value={entry.id}>
							<span className="min-w-0 flex-1 truncate">{entry.name}</span>
						</ChoiceItem>
					))}
				</ChoiceMenu>
			)}
		</span>
	);
}

/**
 * Takes the menu's button out of a screen that has left the page. The browser can keep the last select's button,
 * and through it everything the button still stands in.
 */
function leaveScreen(button: HTMLElement | null) {
	return () => queueMicrotask(() => button?.isConnected || button?.remove());
}

function ModelMenu(
	{ models, selected, onChange, finalFocus, wrap, trigger }: {
		models: Model[];
		selected?: Model;
		onChange: (model: string) => void;
		finalFocus?: () => HTMLElement | null | undefined;
		wrap: (button: ReactElement) => ReactElement;
		trigger: string;
	},
) {
	let search = useRef<HTMLInputElement | null>(null);
	let menu = useMemo(() => createSelectController<string>(), []);
	// A pick applies once the menu has closed, which would follow a trigger that the change moves. Where
	// `finalFocus` takes the keyboard it applies just before that, so no Enter there overtakes it.
	let picked = useRef<string | undefined>(undefined);
	let tapped = useRef(false);
	let chose = useRef(false);

	function commit() {
		let next = picked.current;
		picked.current = undefined;
		if (next) onChange(next);
	}

	return (
		<Select<string>
			modal
			controller={menu}
			items={models.map(item => ({ value: item.id, label: item.name, keywords: [text(item)] }))}
			filter={(item, query) => query.trim() ? fuzzysort.single(query.trim(), item.keywords![0]!)?.score ?? 0 : 1}
			value={selected?.id ?? null}
			onOpenChange={(next, details) => {
				if (keptOnLeave(details)) return;
				tapped.current = details.source === "touch";
				chose.current = details.reason === "item-press";
				if (next) commit();
			}}
			onOpenChangeComplete={next => next || commit()}
			onValueChange={(next, { reason }) => {
				// A letter typed on the closed trigger has no menu to wait for, and leaves focus there for the next letter.
				let closed = reason === "list-navigation";
				picked.current = closed ? undefined : next ?? undefined;
				if (closed && next) onChange(next);
			}}
		>
			<SelectTrigger
				ref={leaveScreen}
				aria-label={selected && `Model: ${selected.name}`}
				render={wrap(
					<Button
						variant="ghost"
						className={cn("min-w-0 shrink text-muted-foreground", trigger)}
					/>,
				)}
			>
				<span className="truncate max-inline-[13rem]">{selected?.name}</span>
				<IconChevronDownMicro className={CHEVRON} />
			</SelectTrigger>
			<SelectContent
				container={menuLayer()}
				// A tap focuses the menu, so no on-screen keyboard appears. Left to its default, a tapped menu doesn't scroll to the selected model.
				initialFocus={() => tapped.current ? null : search.current}
				finalFocus={() => {
					if (!chose.current) return null;
					if (finalFocus) commit();
					return finalFocus?.();
				}}
				align="start"
				sideOffset={4}
				className={cn(
					"max-h-(--available-height) w-[18rem] max-w-[calc(100vw-2rem)] origin-(--transform-origin) overflow-hidden rounded-lg bg-popover p-1.5 text-popover-foreground shadow-popover outline-none [--list-height:var(--available-height)]",
					motion,
				)}
			>
				<div className="mb-1.5 flex h-8 touch:h-touch items-center rounded-md border border-input bg-card outline-ring -outline-offset-1 has-[input:focus]:border-foreground has-[input[data-ring]:focus]:outline-2">
					<IconSearch aria-hidden className="ms-2 size-3.5 shrink-0 text-muted-foreground" />
					<SelectInput
						ref={search}
						aria-label="Search models"
						placeholder="Search models"
						autoCorrect="off"
						autoCapitalize="off"
						spellCheck={false}
						// Focus the keyboard brought is ringed. The menu's modality turns to keyboard at the first letter typed.
						onFocus={({ currentTarget }) =>
							currentTarget.toggleAttribute("data-ring", !!currentTarget.closest("[data-modality=keyboard]"))}
						render={<Input className="h-full flex-1 rounded-none border-0 bg-transparent px-1.5 shadow-none outline-none" />}
					/>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Clear search"
						className="me-0.5 text-muted-foreground [input:placeholder-shown~&]:hidden"
						onClick={() => {
							menu.setQuery("");
							search.current?.focus();
						}}
					>
						<IconX className="size-3" />
					</Button>
				</div>
				<SelectEmpty className="text-center not-empty:py-4 text-xs/4 text-muted-foreground not-empty:h-56">No models found</SelectEmpty>
				<SelectList className="h-56 max-h-[calc(var(--list-height)---spacing(12.5))] touch:max-h-[calc(var(--list-height)-var(--spacing-touch)---spacing(4.5))] overflow-y-auto overscroll-contain empty:hidden">
					{({ items }) => (items as ListItem[]).map(item => (
						<SelectItem
							key={item.value}
							value={item.value}
							label={item.label}
							className="flex min-h-7.5 w-full cursor-default items-center rounded-[7px] px-2.5 text-ui outline-hidden select-none not-first:mt-px touch:min-h-touch data-highlighted:bg-(--nv-raised-2)! aria-selected:bg-foreground! aria-selected:text-background! aria-selected:data-highlighted:bg-(--nv-dock-hover)! dark:aria-selected:data-highlighted:bg-white!"
						>
							<span className="min-w-0 flex-1 truncate">{item.label}</span>
						</SelectItem>
					))}
				</SelectList>
			</SelectContent>
		</Select>
	);
}

import {
	createSelectController,
	type ListItem,
	Select,
	SelectContent,
	SelectEmpty,
	SelectInput,
	SelectItem,
	SelectItemIndicator,
	SelectList,
	SelectTrigger,
} from "@ui-sdk/react/select";
import { ToolbarButton } from "@ui-sdk/react/toolbar";
import * as fuzzysort from "fuzzysort";
import { type ReactElement, useMemo, useRef } from "react";

import { IconCheck, IconCheckMicro, IconChevronDown, IconChevronDownMicro, IconX } from "../../icons";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
	menuLayer,
} from "../../ui/dropdown-menu";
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
	/** Where a choice returns focus, such as the composer's editor. */
	onDone?: () => void;
	/** The composer's toolbar holds its triggers; a line's are plain buttons. */
	toolbar?: boolean;
	size?: "line";
	className?: string;
};

function text(model: Model) {
	return [model.name, model.id, model.vendor].filter(Boolean).join(" ");
}

const TRIGGER = { composer: "h-6 px-2", line: "h-6 px-1 text-xs" };

/** The one model and effort picker: the composer's, and an agent's line's. */
export function ModelPicker(
	{ models, model, onModelChange, efforts, effort, onEffortChange, onDone, toolbar, size, className }: ModelPickerProps,
) {
	let selected = models.find(item => item.id === model) ?? models[0];
	let level = efforts?.find(item => item.id === effort);
	let trigger = TRIGGER[size ?? "composer"];
	let wrap = (button: ReactElement) => toolbar ? <ToolbarButton render={button} /> : button;
	if (!onModelChange) {
		return (
			<span className={cn("flex min-w-0 items-center gap-1 text-muted-foreground", className)}>
				<span className="truncate">{selected?.name}</span>
				{level && <span className="shrink-0">· {level.name}</span>}
			</span>
		);
	}
	return (
		<span className={cn("flex min-w-0 items-center gap-0.5", className)}>
			<ModelMenu models={models} selected={selected} onChange={onModelChange} onDone={onDone} wrap={wrap} trigger={trigger} />
			{level && onEffortChange && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={wrap(
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Reasoning effort: ${level.name}`}
								className={cn("shrink-0 text-muted-foreground", trigger)}
							/>,
						)}
					>
						<span className="truncate">{level.name}</span>
						<IconChevronDownMicro className="size-3 transition-transform duration-150 motion-reduce:transition-none group-data-open/button:scale-y-[-1]" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start" sideOffset={6} className="min-w-36">
						<DropdownMenuGroup>
							<DropdownMenuLabel>Reasoning effort</DropdownMenuLabel>
							{efforts?.map(entry => (
								<DropdownMenuItem
									key={entry.id}
									onClick={() => {
										onEffortChange(entry.id);
										onDone?.();
									}}
								>
									<span className="min-w-0 flex-1 truncate">{entry.name}</span>
									{entry.id === effort && <IconCheckMicro className="size-3" />}
								</DropdownMenuItem>
							))}
						</DropdownMenuGroup>
					</DropdownMenuContent>
				</DropdownMenu>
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
	{ models, selected, onChange, onDone, wrap, trigger }: {
		models: Model[];
		selected?: Model;
		onChange: (model: string) => void;
		onDone?: () => void;
		wrap: (button: ReactElement) => ReactElement;
		trigger: string;
	},
) {
	let search = useRef<HTMLInputElement | null>(null);
	let menu = useMemo(() => createSelectController<string>(), []);
	// A pick applies once the menu has closed, so the trigger's label doesn't change under the closing menu.
	let picked = useRef<string | undefined>(undefined);
	let tapped = useRef(false);

	function commit() {
		let next = picked.current;
		picked.current = undefined;
		if (!next) return;
		onChange(next);
		onDone?.();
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
				render={wrap(
					<Button
						variant="ghost"
						size="sm"
						className={cn("-ml-0.5 min-w-0 shrink text-muted-foreground", trigger)}
					/>,
				)}
			>
				<span className="truncate max-inline-[13rem]">{selected?.name}</span>
				<IconChevronDown className="pointer-events-none size-3.5 text-muted-foreground" />
			</SelectTrigger>
			<SelectContent
				container={menuLayer()}
				// A tap focuses the menu, so no on-screen keyboard appears. Left to its default, a tapped menu doesn't scroll to the selected model.
				initialFocus={() => tapped.current ? null : search.current}
				align="start"
				alignOffset={2}
				sideOffset={6}
				className={cn(
					"max-h-(--available-height) w-[18rem] max-w-[calc(100vw-2rem)] origin-(--transform-origin) overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none [--list-height:var(--available-height)]",
					motion,
				)}
			>
				<div className="m-1 mb-0 flex h-7 touch:h-touch items-center rounded-md bg-muted outline-ring -outline-offset-2 has-[input[data-ring]:focus]:outline-2">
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
						render={<Input className="h-full flex-1 rounded-none border-0 bg-transparent pr-1.5 shadow-none outline-none" />}
					/>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Clear search"
						className="me-0.5 text-muted-foreground"
						onClick={() => {
							menu.setQuery("");
							search.current?.focus();
						}}
					>
						<IconX />
					</Button>
				</div>
				<SelectEmpty className="text-center not-empty:py-2 text-xs/relaxed text-muted-foreground">No models found</SelectEmpty>
				<SelectList className="no-scrollbar max-h-[min(--spacing(56),calc(var(--list-height)---spacing(9)))] touch:max-h-[min(--spacing(56),calc(var(--list-height)-var(--spacing-touch)---spacing(2)))] scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:p-0">
					{({ items }) => (items as ListItem[]).map(item => (
						<SelectItem
							key={item.value}
							value={item.value}
							label={item.label}
							className="relative flex min-h-7 w-full cursor-default items-center rounded-sm py-1 pr-7 pl-2 text-xs/relaxed outline-hidden select-none touch:min-h-touch data-selected:font-medium"
						>
							<span className="min-w-0 flex-1 truncate">{item.label}</span>
							<SelectItemIndicator className="pointer-events-none absolute right-2 flex">
								<IconCheck className="size-3.5" />
							</SelectItemIndicator>
						</SelectItem>
					))}
				</SelectList>
			</SelectContent>
		</Select>
	);
}

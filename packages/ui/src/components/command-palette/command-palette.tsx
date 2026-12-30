import { useLayoutEffect, useMemo, useRef } from "react";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@ui-sdk/react/command";
import { formatShortcut } from "@ui-sdk/react/shortcuts";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { cn } from "../../lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog";
import { menuLayer } from "../../ui/dropdown-menu";

import { filterCommandPaletteItems, firstEnabled } from "./filter";
import type { CommandPaletteItem } from "./types";

function chip(item: CommandPaletteItem) {
	if (item.kind !== "session") return item.shortcut && formatShortcut(item.shortcut);
	if (item.archived) return "Archived";
	if (item.status === "waiting") return "Waiting on you";
	if (item.status === "failed") return "A run you started failed";
	if (item.status === "mention") return "Mention";
	if (item.status === "unread") return "Unread";
	if (item.status === "busy") return "Busy";
}

/** The id of the item a search selects before the person moves to another. */
function firstMatch(items: CommandPaletteItem[], query: string) {
	let results = filterCommandPaletteItems(items, query);
	return results[firstEnabled(results)]?.item.id ?? null;
}

/** A dialog that finds an item and runs it, open for as long as it is mounted. */
export function CommandPalette({
	items,
	onOpenChange,
	onSelect,
	placeholder = "Type a command...",
	emptyLabel = "No commands found",
	title = "Command Palette",
	description = "Search commands and sessions",
}: {
	items: CommandPaletteItem[];
	onOpenChange: (open: boolean) => void;
	/** Returning false keeps the palette open and clears its search, for an item that leads to more items. */
	onSelect: (item: CommandPaletteItem) => void | false;
	placeholder?: string;
	emptyLabel?: string;
	title?: string;
	description?: string;
}) {
	let [query, setQuery] = useLocalAtom(() => "");
	/** The id of the chosen item, then of the one that stands in while it is away. */
	let [selected, setSelected] = useLocalAtom<(string | null)[]>(() => [firstMatch(items, query)]);
	let list = useRef<HTMLDivElement>(null);
	let results = useMemo(() => filterCommandPaletteItems(items, query), [items, query]);
	let usable = (id: string | null) => results.find(({ item }) => item.id === id && !item.disabled);
	let current = selected.map(usable).find(Boolean) ?? results[firstEnabled(results)];
	let currentId = current?.item.id ?? null;
	useLayoutEffect(() => {
		if (currentId && !selected.includes(currentId)) setSelected([selected[0]!, currentId]);
	}, [currentId, selected]);

	/** The same elements until the results change, so selecting an item runs none of them again. */
	let rows = useMemo(() => results.map(({ item }) => {
		let label = chip(item);
		return (
			<CommandItem
				key={item.id}
				value={item.id}
				disabled={item.disabled}
				className="grid w-full touch:min-h-touch grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm/5 text-foreground outline-none transition-[background-color,color] duration-150 ease-out data-disabled:cursor-not-allowed data-disabled:text-muted-foreground"
			>
				<span className="min-inline-size-0 truncate">
					<span className="text-muted-foreground">{item.group}:</span>{" "}
					<span>{item.label}</span>
				</span>
				{label && (
					<span
						className={cn(
							"shrink-0 rounded-sm border border-border/70 bg-background/80 px-1.5 py-0.5 text-xs/none text-muted-foreground",
							item.kind === "session"
								&& (item.status === "mention" || item.status === "waiting" || item.status === "failed")
								&& "text-person",
							item.kind === "session" && item.status === "unread"
								&& "text-accent-text",
							item.kind === "session" && item.status === "busy"
								&& "text-success",
						)}
					>
						{label}
					</span>
				)}
			</CommandItem>
		);
	}), [results]);

	/** Selects the first match by its id, so items that change afterwards leave it selected. */
	function search(value: string) {
		setQuery(value);
		setSelected([firstMatch(items, value)]);
		list.current?.scrollTo({ top: 0 });
	}

	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent
				container={menuLayer()}
				showCloseButton={false}
				className="[--dialog-top:64px] flex h-[min(34rem,var(--dialog-max))] w-[min(44rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden sm:max-w-none rounded-2xl border border-border/70 bg-popover/95 p-0 shadow-modal supports-backdrop-filter:backdrop-blur-xl"
			>
				<DialogTitle className="sr-only">{title}</DialogTitle>
				<DialogDescription className="sr-only">{description}</DialogDescription>

				<Command
					filter={false}
					autoHighlight={false}
					value={currentId}
					onValueChange={(id) => setSelected([id])}
					query={query}
					onQueryChange={(value, details) => {
						if (details.reason !== "escape-key") return search(value);
						details.cancel();
						onOpenChange(false);
					}}
					onAction={(id) => {
						if (onSelect(items.find((item) => item.id === id)!) === false) search("");
						else onOpenChange(false);
					}}
					// CommandEmpty says when nothing matches. A count of none here is a palette that has closed.
					announcement={(change) => change.type === "results" && change.count ? `${change.count} ${change.count === 1 ? "result" : "results"}` : null}
					className="flex min-h-0 flex-1 flex-col"
				>
					<CommandInput
						aria-label={title}
						placeholder={placeholder}
						autoCorrect="off"
						// A held Enter would also run what the first press led to.
						onKeyDown={(event) => event.key === "Enter" && event.repeat && event.preventDefault()}
						className="block w-full border-b border-border/70 bg-transparent px-4 py-3 text-sm text-foreground outline-none placeholder:text-muted-foreground"
					/>
					<CommandEmpty className="text-center not-empty:px-6 not-empty:py-10 text-sm text-muted-foreground">{emptyLabel}</CommandEmpty>
					<CommandList ref={list} className="grid min-h-0 flex-1 content-start gap-0.5 overflow-y-auto overscroll-contain p-2">
						{rows}
					</CommandList>
				</Command>
			</DialogContent>
		</Dialog>
	);
}

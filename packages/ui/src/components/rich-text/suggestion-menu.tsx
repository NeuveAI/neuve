import { useEffect } from "react";
import {
	type TokenInsert,
	TriggerMenu,
	TriggerMenuContent,
	TriggerMenuItem,
	TriggerMenuList,
	TriggerMenuStatus,
} from "@ui-sdk/react/trigger-menu";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { cn } from "../../lib/utils";
import type { AgentLineView } from "../../types";
import { menuLayer } from "../../ui/dropdown-menu";
import { motion } from "../../ui/popup";
import { AgentLine } from "../agents/agents";
import type { TextEditor } from "./text-editor";

type Suggestion = {
	key: string;
	label: string;
	agent?: AgentLineView;
	avatar?: string;
	/** What picking it puts in place of the typed text. */
	insert: string | TokenInsert;
};

// The editor's own rules decide what is typed and what it lists, so the menu takes both as they come.
const TRIGGERS = ["@", "&", ":"].map((char) => ({
	char,
	boundary: "anywhere" as const,
	pattern: /[\w.+-]/,
	filter: false as const,
}));

/**
 * The list of mentions, the Plan or emoji at the caret. An item the person moves to stays current
 * for as long as it is listed. The menu reads the text again once new `suggestions` are in place.
 */
function SuggestionMenu({ editor, suggestions }: { editor: TextEditor; suggestions: Suggestion[] }) {
	let [moved, setMoved] = useLocalAtom(() => false);
	useEffect(() => editor.reread(), [editor, suggestions]);
	// The item they moved to is no longer listed, so the menu picks one again.
	useEffect(() => {
		if (!moved && editor.controller.isOpen()) editor.reread();
	}, [editor, moved]);

	return (
		<TriggerMenu
			editor={editor.adapter}
			controller={editor.controller}
			triggers={TRIGGERS}
			autoHighlight={!moved}
			onHighlight={(value, { event }) => {
				editor.highlight(value);
				setMoved(!!event);
			}}
			onOpenChange={(open, details) => {
				// The menu closes for a press in a canvas's frame and for another window alike. It stays for the second.
				if (details.reason === "window-blur" && !document.hasFocus()) details.cancel();
				else if (!open) setMoved(false);
			}}
		>
			<TriggerMenuStatus className="sr-only" />
			<TriggerMenuContent
				container={menuLayer()}
				side="bottom"
				align="start"
				sideOffset={4}
				className={cn(
					"min-inline-40 origin-(--transform-origin) rounded-lg bg-popover p-1 text-popover-foreground shadow-popover outline-none",
					motion,
					suggestions.some(item => item.agent) && "w-80 max-w-(--available-width)",
				)}
			>
				<TriggerMenuList>
					{suggestions.map((item) => (
						<TriggerMenuItem
							key={item.key}
							value={item.key}
							label={item.label}
							onSelect={(_, details) => details.insert(item.insert)}
							className="flex min-h-7 touch:min-h-touch w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed text-popover-foreground outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"
						>
							{item.agent ? <AgentLine agent={item.agent} plain /> : (
								<>
									{item.avatar && (
										<img className="size-5 shrink-0 rounded-full object-cover" src={item.avatar} alt="" />
									)}
									<span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
								</>
							)}
						</TriggerMenuItem>
					))}
				</TriggerMenuList>
			</TriggerMenuContent>
		</TriggerMenu>
	);
}

export { type Suggestion, SuggestionMenu };

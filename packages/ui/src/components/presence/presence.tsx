import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { Facepile } from "../facepile/facepile";
import type { SidebarRow } from "../session-item/session-item.types";

/** Names people, saying who is away. */
export function names(people: SidebarRow["online"]): string {
	return people.map(({ name, away }) => away ? `${name} (away)` : name).join(", ");
}

/** The faces of the people here in a channel or project; the tooltip names everyone and says who is away. */
export function Presence({ members, className }: { members: SidebarRow["online"]; className?: string }) {
	if (members.length === 0) return null;
	return (
		<Tooltip>
			<TooltipTrigger render={<span role="img" aria-label={`Here: ${names(members)}`} className={cn("shrink-0 rounded-full", className)} />}>
				<Facepile
					avatars={members.map(({ id, name, avatar, away }) => ({
						src: avatar || `https://github.com/${id}.png?size=40`,
						alt: name,
						away,
					}))}
				/>
			</TooltipTrigger>
			<TooltipContent side="bottom">
				<span className="flex flex-col">
					{members.map((member) => <span key={member.id}>{names([member])}</span>)}
				</span>
			</TooltipContent>
		</Tooltip>
	);
}

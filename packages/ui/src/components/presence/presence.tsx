import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { Facepile } from "../facepile/facepile";
import type { SidebarRow } from "../session-item/session-item.types";

/** Names people, saying who is away; past `most`, how many more there are. */
export function names(people: SidebarRow["online"], most = people.length): string {
	const more = people.length - most;
	const named = people.slice(0, most).map(({ name, away }) => away ? `${name} (away)` : name).join(", ");
	return more > 0 ? `${named} and ${more} more` : named;
}

/**
 * The faces of the people here in a channel or project; the tooltip names everyone and says who is away. With `each`,
 * every face has its own name, for a place that a tooltip doesn't reach.
 */
export function Presence({ members, each, className }: { members: SidebarRow["online"]; each?: boolean; className?: string }) {
	if (members.length === 0) return null;
	return (
		<Tooltip>
			<TooltipTrigger render={<span role={each ? "group" : "img"} aria-label={each ? "Here" : `Here: ${names(members)}`} className={cn("shrink-0 rounded-full", className)} />}>
				<Facepile
					avatars={members.map(({ id, name, avatar, away }) => ({
						src: avatar ?? `https://github.com/${id}.png?size=40`,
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

import { face, initials } from "../lib/format";
import { cn } from "../lib/utils";
import { NeuveMark } from "./neuve-mark/neuve-mark";

/** Someone's face in a list: their picture, else their initials, or for an agent without a picture its mark. */
export function Face({ name, src, agent }: { name: string; src?: string; agent?: boolean }) {
	if (src) return <img src={src} alt={name} className="size-5 shrink-0 rounded-full" />;
	return (
		<span
			role="img"
			aria-label={name}
			className={cn("grid size-5 shrink-0 place-items-center rounded-full text-[9px] font-semibold", agent && "bg-foreground text-(--nv-agt)")}
			style={agent ? undefined : { background: face(name) }}
		>
			{agent ? <NeuveMark className="size-3" /> : initials(name)}
		</span>
	);
}

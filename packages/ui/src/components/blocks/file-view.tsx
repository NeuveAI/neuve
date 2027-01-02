import { useLocalAtom } from "../../hooks/use-local-atom";
import { IconFileText } from "../../icons";
import { cn } from "../../lib/utils";
import { Dialog, DialogContent, DialogTitle } from "../../ui/dialog";
import { FileView as Contents } from "../file/file-view";
import { FILE_HEIGHT } from "./constants";

function FileView({ name, text }: { name: string; text?: string }) {
	let [open, setOpen] = useLocalAtom(() => false);
	let lines = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
	let card = (
		<>
			<IconFileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
			<div className="flex min-w-0 flex-col">
				<span className="truncate text-sm/5 text-foreground">{name}</span>
				{text !== undefined && (
					<span className="truncate text-xs/4 text-muted-foreground">
						{`${lines.toLocaleString()} ${lines === 1 ? "line" : "lines"}`}
					</span>
				)}
			</div>
		</>
	);
	let className =
		"flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg border border-border bg-background ps-3 pe-3.5 text-left contain-strict";
	if (text === undefined) {
		return <div className={className} style={{ blockSize: FILE_HEIGHT }}>{card}</div>;
	}
	return (
		<>
			<button
				type="button"
				aria-label={`Open ${name}`}
				className={cn(className, "cursor-pointer transition-colors hover:bg-card")}
				style={{ blockSize: FILE_HEIGHT }}
				onClick={() => setOpen(true)}
			>
				{card}
			</button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="top-4 h-(--dialog-max) max-w-[calc(100vw-2rem)] gap-0 overflow-hidden p-0 [--dialog-top:1rem] sm:max-w-4xl">
					<DialogTitle className="sr-only">{name}</DialogTitle>
					<Contents path={name} source={text} className="[&>header]:pr-10" />
				</DialogContent>
			</Dialog>
		</>
	);
}

export { FileView };

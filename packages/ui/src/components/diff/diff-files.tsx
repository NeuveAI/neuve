import { useEffect, useMemo, useRef } from "react";
import { atom, useAtom } from "jotai";
import { Toolbar, ToolbarButton } from "@ui-sdk/react/toolbar";

import { IconCheckMicro } from "../../icons";
import { cn } from "../../lib/utils";
import { Input } from "../../ui/input";
import { basename, fileKey, kindOf, tooltip } from "./file";
import { Counts } from "./counts";
import type { DiffViewFile } from "./types";

/** The Diff's files in the order it draws them, with a field that narrows them by path. The `active` one is marked and kept in view. */
export function DiffFiles({ files, active, onChoose, className }: {
	files: DiffViewFile[];
	active: string;
	onChoose: (file: string) => void;
	className?: string;
}) {
	let [query, setQuery] = useAtom(useMemo(() => atom(""), []));
	let current = useRef<HTMLButtonElement>(null);
	useEffect(() => void current.current?.scrollIntoView({ block: "nearest" }), [active]);
	let wanted = query.trim().toLowerCase();
	return (
		<div className={cn("flex flex-col gap-2", className)}>
			<Input type="search" aria-label="Search files" placeholder="Search files" value={query} onChange={(event) => setQuery(event.target.value)} />
			<Toolbar orientation="vertical" aria-label="Files">
				<ul className="flex flex-col gap-0.5">
					{files.filter(({ file }) => file.toLowerCase().includes(wanted)).map((file) => {
						let key = fileKey(file), name = basename(file.file), folder = file.file.slice(0, -name.length);
						return (
							<li key={key}>
								<ToolbarButton
									ref={key === active ? current : undefined}
									aria-label={key}
									aria-current={key === active || undefined}
									title={tooltip(file)}
									className="grid w-full touch:min-h-touch grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-lg px-2.5 py-2 text-left font-mono text-xs/4 text-(--nv-ink-2) transition-colors duration-120 outline-offset-[-2px] hover:bg-muted aria-current:bg-(--nv-select)"
									onClick={() => onChoose(key)}
								>
									<span className={cn("truncate text-diff/[18px]", !file.viewed && "text-foreground")}>{name}</span>
									<span className="flex items-center gap-1.5">
										{file.viewed && <IconCheckMicro className="size-[13px] text-(--nv-agt)" aria-hidden />}
										{kindOf(file) ? <span className="text-foreground">{kindOf(file)}</span> : <Counts adds={file.adds} dels={file.dels} />}
									</span>
									{folder && <span className="col-span-full truncate">{folder}</span>}
								</ToolbarButton>
							</li>
						);
					})}
				</ul>
			</Toolbar>
		</div>
	);
}

import { useId } from "react";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Spinner,
} from "@ace/ui";
import { githubRepo, NOT_GITHUB, type Project } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { here } from "./desktop";
import { useFolder } from "./folder";
import { ChooseFolder, inside, PathEnd, PathInput } from "./folder-chooser";
import type { AppProject } from "./projects";

/**
 * Clones a project that isn't on this machine yet, or a GitHub repository by URL when there is no
 * project, or opens the matching checkout already at the chosen folder. Nothing is cloned until
 * the person confirms the destination.
 */
export function SetupProject({ project, opened, starting, onSetup, onClose }: {
	project?: AppProject & { repo: string };
	/** This host's projects, to say when a cloned repository already is one. */
	opened: Project[];
	starting: boolean;
	onSetup: (repo: string, path: string) => Promise<void>;
	onClose: () => void;
}) {
	const id = useId();
	const { folder } = useFolder();
	const [url, setUrl] = useLocalAtom(() => "");
	// A picked folder holds the clone; the clone's own folder still follows the repository's name.
	const [parent, setParent] = useLocalAtom<string | undefined>(() => undefined);
	// The folder follows the repository's name until the person edits it.
	const [edited, setEdited] = useLocalAtom<string | undefined>(() => undefined);
	const [busy, setBusy] = useLocalAtom(() => false);
	const [error, setError] = useLocalAtom(() => "");
	const repo = project?.repo || url.trim();
	const full = githubRepo(repo);
	const name = full?.split("/")[1];
	const existing = !project && full
		&& opened.find((value) => value.repo?.toLowerCase() === full.toLowerCase());
	// The host expands `~`, so the app never assumes where this machine's home folder is.
	const base = parent ?? folder;
	const path = edited ?? (base && name ? inside(base, name) : "");
	const ready = !!repo && !!path.trim();

	async function setup() {
		if (busy || !ready) return;
		setBusy(true);
		setError("");
		try {
			await onSetup(repo, path.trim());
		} catch (error) {
			setError((error as Error).message);
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(value) => {
				// The clone keeps running on the host, so the form stays until it reports back.
				if (!value && !busy) onClose();
			}}
		>
			<DialogContent className="sm:max-w-130">
				<DialogHeader>
					<DialogTitle>
						{project ? `Set up ${project.label} on ${here}` : "Clone from URL"}
					</DialogTitle>
					<DialogDescription>
						{project
							? `${project.label} isn’t on ${here} yet. Clone ${project.repo} from GitHub to get a copy here${
								starting ? ", then start the channel." : "."
							}`
							: `Clone a GitHub repository to ${here} and add it as a project.`}
					</DialogDescription>
				</DialogHeader>
				<form
					id={id}
					onSubmit={(event) => {
						event.preventDefault();
						void setup();
					}}
					className="flex min-w-0 flex-col gap-2.5"
				>
					{!project && (
						<div>
							<label htmlFor={`${id}-url`} className="mb-1.5 block text-xs/4 font-medium">
								Repository URL
							</label>
							<Input
								tall
								id={`${id}-url`}
								autoFocus
								value={url}
								disabled={busy}
								spellCheck={false}
								placeholder="https://github.com/owner/name"
								onChange={(event) => {
									setUrl(event.target.value);
									setError("");
								}}
							/>
							{url.trim() && !full && (
								<p className="mt-1.5 text-xs/4.5 text-muted-foreground">{NOT_GITHUB}</p>
							)}
							{existing && (
								<p className="mt-1.5 text-xs/4.5 text-muted-foreground wrap-anywhere">
									{full} is already a project at{" "}
									{existing.path}. Another copy won’t add a second project.
								</p>
							)}
						</div>
					)}
					<div>
						<label htmlFor={`${id}-path`} className="mb-1.5 block text-xs/4 font-medium">
							Folder
						</label>
						<div className="flex flex-wrap items-center gap-2">
							<PathInput
								tall
								id={`${id}-path`}
								className="min-w-48 flex-1"
								title={path}
								value={path}
								disabled={busy}
								spellCheck={false}
								placeholder={base && inside(base, "name")}
								onChange={(event) => {
									setEdited(event.target.value);
									setError("");
								}}
							/>
							<ChooseFolder
								size="lg"
								title="Choose another folder"
								start={base}
								disabled={busy}
								onChoose={(chosen) => {
									setParent(chosen);
									setEdited(undefined);
									setError("");
								}}
								onError={setError}
							>
								Choose another folder…
							</ChooseFolder>
						</div>
					</div>
					{error && (
						<p role="alert" className="mt-1 whitespace-pre-wrap text-xs/4.5 text-destructive wrap-anywhere">
							{error}
						</p>
					)}
				</form>
				<DialogFooter className="min-w-0 flex-nowrap">
					<Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form={id}
						autoFocus={!!project}
						disabled={busy || !ready}
						className="min-w-0 shrink"
					>
						{busy && <Spinner />}
						{busy ? "Setting up…" : ready ? <>Clone to <PathEnd>{path.trim()}</PathEnd></> : "Clone"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

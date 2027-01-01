import { buttonVariants, ThemeProvider } from "@ace/ui";

import { Front, NOTICE } from "./connect";
import { githubNames, signInUrl } from "./hosted";
import { linkedChannel } from "./team-link";

/** A hosted service's page for a browser without a session; an ended session comes back here. */
export function SignIn() {
	const account = githubNames ? "GitHub" : "your company account";
	const channel = linkedChannel(location.search);
	return (
		<Front>
			<div className="flex flex-col gap-2">
				<h1 className="text-xl font-medium break-words">Sign in to {location.host}</h1>
				<p className="text-sm leading-6 text-muted-foreground">
					{channel === null && "This channel link isn’t valid, so it opens no channel. "}
					{channel
						? `Sign in with ${account} to open this channel.`
						: `Sign in with ${account} to open your team’s channels.`}
				</p>
			</div>
			{new URLSearchParams(location.search).has("denied") && (
				<p role="alert" className="text-sm leading-6 text-destructive">
					That {githubNames ? "GitHub" : "company"} account isn’t a member of this team. Ask the team owner or workspace operator to add it.
				</p>
			)}
			<a
				href={signInUrl(location.search)}
				className={buttonVariants({ size: "lg", className: "h-11" })}
			>
				Continue with {account}
			</a>
		</Front>
	);
}

/** Shown while the server doesn't answer, when the page can't yet tell whose it is. */
export function Unreachable() {
	return (
		<ThemeProvider storageKey="ace-theme">
			<main className="min-h-dvh bg-background pt-[env(safe-area-inset-top)]">
				<p role="status" className={NOTICE}>Can’t reach {location.host}. Reconnecting…</p>
			</main>
		</ThemeProvider>
	);
}

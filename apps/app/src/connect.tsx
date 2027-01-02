import type { ReactNode } from "react";

import { Button, Input, ThemeProvider } from "@ace/ui";
import { IconGlobe } from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";

import { normalize, remember } from "./address";

/** A line across the top of a page that has lost its host. */
export const NOTICE = "border-b bg-(--nv-expand) px-4 py-2 text-xs/4.5";

/** The page shown before the app can load. */
export function Front({ children }: { children: ReactNode }) {
	return (
		<ThemeProvider storageKey="ace-theme">
			<main className="flex min-h-dvh items-center justify-center bg-background px-5 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
				<div className="flex w-full max-w-sm flex-col gap-5">
					<div className="grid size-10 place-items-center rounded-md border border-edge bg-muted">
						<IconGlobe className="size-5" aria-hidden />
					</div>
					{children}
				</div>
			</main>
		</ThemeProvider>
	);
}

/** The deployed web app has no host of its own; the person names theirs once. */
export function Connect({ previous }: { previous?: string }) {
	const [value, setValue] = useLocalAtom(() => previous ?? "");
	const target = normalize(value);

	return (
		<Front>
			<form
				className="flex flex-col gap-5"
				onSubmit={(event) => {
					event.preventDefault();
					if (!target) return;
					remember(target);
					location.reload();
				}}
			>
				<div className="flex flex-col gap-2">
					<h1 className="text-xl font-medium">Connect to your host</h1>
					<p className="text-sm leading-6 text-muted-foreground">
						{previous
							? `Couldn’t reach ${previous}. Check that Tailscale is on, then try again or enter another host.`
							: "Enter the address your Neuve host prints for HTTPS, such as mac.tailnet.ts.net:5140. This device must be on your tailnet."}
					</p>
				</div>
				<Input
					aria-label="Host address"
					placeholder="mac.tailnet.ts.net:5140"
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					inputMode="url"
					enterKeyHint="go"
					className="h-11 text-base/5.5"
					value={value}
					onChange={(event) => setValue(event.target.value)}
				/>
				<Button type="submit" size="lg" className="h-11 justify-start" disabled={!target}>
					{previous && target === previous ? "Try again" : "Connect"}
				</Button>
			</form>
		</Front>
	);
}

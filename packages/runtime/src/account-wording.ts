import type { AccountStatus, LimitWindow, SignInState } from "./status.ts";
import { unavailableText } from "./sign-in-command.ts";

export const accountsCopy = {
  title: "Accounts",
  loading: "Loading…",
  empty: "No accounts",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Couldn’t copy the command",
  checked: "Checked",
  resets: "resets",
  reached: "reached",
  used: "used",
  providers: {
    "claude-subscription": "Claude",
    "chatgpt-subscription": "ChatGPT",
    "anthropic-api-key": "Anthropic",
    "openai-api-key": "OpenAI",
  },
  windows: {
    "five-hour": "5-hour limit",
    weekly: "Weekly limit",
    "weekly-model": "Weekly limit",
    overage: "Extra usage",
    other: "Limit",
  },
};

export function accountLabel(account: Pick<AccountStatus, "name" | "kind">) {
  return `${accountsCopy.providers[account.kind]} · ${account.name}`;
}

export function accountDescription(
  kind: AccountStatus["kind"],
  signIn: SignInState,
): string {
  switch (signIn.state) {
    case "signed-in":
      if (signIn.sourceMatchesAccount === false)
        return signIn.credentialSource === "credential-helper"
          ? "Signed in through a credential helper, not a Claude Code login"
          : "Signed in through a credential from the environment, not a Claude Code login";
      return [
        signIn.email ? `Signed in as ${signIn.email}` : "Signed in",
        signIn.plan && signIn.plan[0]?.toUpperCase() + signIn.plan.slice(1),
      ]
        .filter(Boolean)
        .join(" · ");
    case "not-signed-in":
      return "Not signed in";
    case "credential-rejected":
      return `${accountsCopy.providers[kind]} rejected this sign-in`;
    case "runtime-unavailable":
      return unavailableText(signIn);
    case "unknown":
      return signIn.reason === "not-checked"
        ? "Not checked yet"
        : "Couldn’t check this account";
  }
}

export function limitDescription(window: LimitWindow) {
  const label =
    accountsCopy.windows[window.window] +
    (window.window === "weekly-model" && window.model
      ? ` (${window.model})`
      : "");
  if (window.status === "rejected") return `${label} ${accountsCopy.reached}`;
  return window.utilization === undefined
    ? label
    : `${label}: ${Math.round(window.utilization * 100)}% ${accountsCopy.used}`;
}

/** Keeps limit windows whose reset time is missing or falls after `now`. */
export function currentLimits(
  limits: readonly LimitWindow[],
  now = Date.now(),
) {
  return limits.filter(
    (window) =>
      window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
  );
}

/** Shows the check time when credentials were rejected or the check failed. */
export function showsCheckTime(signIn: SignInState) {
  return (
    signIn.state === "credential-rejected" ||
    (signIn.state === "unknown" && signIn.reason === "check-failed")
  );
}

export function accountHint(signIn: SignInState) {
  return "hint" in signIn ? signIn.hint : undefined;
}

/** Formats a timestamp in local time, adding the weekday when it is at least 24 hours from `now`. */
export function accountTime(value: string, now = Date.now()) {
  const date = new Date(value);
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    ...(Math.abs(date.getTime() - now) >= 86_400_000
      ? { weekday: "short" }
      : {}),
  });
}

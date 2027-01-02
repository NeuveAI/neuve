import { useSyncExternalStore } from "react";
import { CopyField } from "@ace/ui";
import { signInCommand } from "@neuve/runtime/sign-in-command";
import type { AccountStatus } from "@neuve/runtime/status";
import type { GatewayClient } from "@ace/host/gateway-client";
import { Group, Row } from "./settings-layout";
import {
  accountDescription,
  accountHint,
  accountLabel,
  accountsCopy,
  accountTime,
  currentLimits,
  limitDescription,
  showsCheckTime,
} from "@neuve/runtime/account-wording";

const email = ({ signIn }: AccountStatus) =>
  signIn.state === "signed-in" ? signIn.email : undefined;
const needsSignInAgain = ({ builtIn, signIn }: AccountStatus) =>
  signIn.state === "credential-rejected" ||
  (!builtIn && signIn.state === "not-signed-in");

/**
 * One row per sign-in. Accounts of one kind are the same sign-in reached through different
 * runtimes unless they are signed in as different people or one needs signing in again: any
 * refused account, or an added one that isn't signed in. A row shows its signed-in account, with
 * the limits whichever signed-in account reports.
 */
function signIns(accounts: readonly AccountStatus[]) {
  const groups: AccountStatus[][] = [];
  for (const account of accounts) {
    const group = groups.find(
      (members) =>
        members[0]!.kind === account.kind &&
        members.every(
          (member) =>
            !needsSignInAgain(member) &&
            !needsSignInAgain(account) &&
            (!email(member) || !email(account) || email(member) === email(account)),
        ),
    );
    if (group) group.push(account);
    else groups.push([account]);
  }
  return groups.map((members) => {
    const signedIn = members.filter((member) => member.signIn.state === "signed-in");
    const shown = signedIn[0] ?? members[0]!;
    return { ...shown, limits: (signedIn.find((member) => member.limits.length) ?? shown).limits };
  });
}

/** The real Settings group also used by the dev-only fixture page. */
export function Accounts({
  accounts,
  loading = false,
}: {
  accounts: readonly AccountStatus[] | undefined;
  loading?: boolean;
}) {
  const subscriptions =
    accounts &&
    signIns(
      accounts.filter(
        (account) =>
          account.kind === "claude-subscription" ||
          account.kind === "chatgpt-subscription",
      ),
    );
  if (!loading && !subscriptions?.length) return null;
  return (
    <Group title={accountsCopy.title}>
      {loading && accounts === undefined ? (
        <p className="text-xs/4.5 text-(--nv-ink-2)">
          {accountsCopy.loading}
        </p>
      ) : (
        subscriptions?.map((account) => {
          const hint = accountHint(account.signIn);
          const command = hint && signInCommand(hint);
          // An account's name is shown only to tell two sign-ins of one provider apart.
          const label =
            subscriptions.filter(({ kind }) => kind === account.kind).length > 1
              ? accountLabel(account)
              : accountsCopy.providers[account.kind];
          return (
            <Row
              key={`${account.kind}:${account.name}`}
              label={label}
              description={accountDescription(account.kind, account.signIn)}
              footer={
                <div className="flex min-w-0 flex-col gap-2 empty:hidden">
                  {currentLimits(account.limits).map((window, index) => {
                    return (
                      <p
                        key={index}
                        data-slot="value"
                        className={
                          window.status === "rejected"
                            ? "text-xs/4.5 break-words text-destructive"
                            : "text-xs/4.5 text-(--nv-ink-2)"
                        }
                      >
                        {limitDescription(window)}
                        {window.resetsAt && (
                          <>
                            {" "}
                            · {accountsCopy.resets}{" "}
                            <time dateTime={window.resetsAt}>
                              {accountTime(window.resetsAt)}
                            </time>
                          </>
                        )}
                      </p>
                    );
                  })}
                  {showsCheckTime(account.signIn) && (
                    <p className="text-xs/4.5 text-(--nv-ink-2)">
                      {accountsCopy.checked}{" "}
                      <time dateTime={account.checkedAt}>
                        {accountTime(account.checkedAt)}
                      </time>
                    </p>
                  )}
                  {hint?.kind === "settings" && (
                    <p className="text-xs/4.5 text-(--nv-ink-2)">
                      Add a key in Settings
                    </p>
                  )}
                  {command && (
                    <CopyField
                      word
                      value={command}
                      name={`${accountsCopy.copy} ${label}`}
                      refused={accountsCopy.copyFailed}
                    />
                  )}
                </div>
              }
            />
          );
        })
      )}
    </Group>
  );
}

export function HostAccounts({ host }: { host: GatewayClient }) {
  const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
  const open = useSyncExternalStore(
    host.subscribe,
    () => host.status === "open",
  );
  return (
    <Accounts accounts={accounts} loading={accounts === undefined && open} />
  );
}

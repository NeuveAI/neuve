import type { Worker } from "@neuve/records-core";
import { accountReadRefused, accountStoreRefusalMessage } from "@neuve/runtime";
import { signedIn, type AuthOptions } from "./openai-auth.ts";
import { Effect, type Scope } from "effect";
import type {
  AccountStore,
  RuntimeRegistryShape,
  RuntimeUnavailableReason,
} from "@neuve/runtime";
import type { AccountStatus } from "@neuve/runtime/status";
import { AccountNeedsNewerBuild } from "@neuve/runtime";
import { enforceRoute, resolveEndpointKey } from "@neuve/runtime/routing-store";
import {
  reviewRouteRef,
  requireDirectRoute,
  credentialName,
  routeAccount,
  routeCredentialVariable,
  type AnyRouteConfig,
} from "./route.ts";

/** The public sign-in owner and catalogue probe used by the auth command. */
export * as OpenAiAuth from "./openai-auth.ts";
export * as OpenAiProvider from "./openai-route.ts";

/** The OpenAI route's API base (sign-in guide: the public Responses API, never `backend-api`). */
export { OPENAI_BASE_URL } from "./provider-urls.ts";

/**
 * Whether this process has the route's credential: the key variable is set, or the OpenAI sign-in is on
 * file with plan usage allowed. No credential value is read into the answer. An invalid but present
 * Anthropic credential is admitted so the run surfaces the provider's refusal instead of being held
 * as credential-missing. The provider and count preflight refuse subscription tokens before sending.
 */
export const credentialPresent = (
  configured: AnyRouteConfig,
  auth: AuthOptions = {},
) => {
  const route = requireDirectRoute(configured);
  if (route.provider === "compatible") return route.endpoint.auth === "none";
  if (route.provider === "openai") return signedIn(auth);
  const value = process.env[routeCredentialVariable(route)];
  return value !== undefined && value.trim() !== "";
};

/** The status service owns checks; the worker scope keeps subscriptions alive between admissions. */
export interface ReadinessStatuses {
  readonly service: Pick<AccountStore.AccountStatusesShape, "read" | "check">;
  readonly scope: Scope.Scope;
}

export const claudeUnavailableReason = (
  account: string,
  reason: RuntimeUnavailableReason,
) =>
  reason === "not-installed"
    ? `Claude Code is not installed for account ${account}; install Claude Code, then run \`neuve auth status ${account} --check\``
    : `This worker doesn't have usable Claude Code for account ${account} (${reason}); the job waits for a worker that does`;

const pendingCheckReason = (account: string) =>
  `Account ${account} hasn't been checked yet; waiting for its shared account check`;

export const statusNeedsNewerBuild = (status: AccountStatus) =>
  status.signIn.state === "unknown" &&
  status.signIn.reason === "needs-newer-build"
    ? new AccountNeedsNewerBuild({ account: status.name })
    : undefined;

const statusReadiness = (status: AccountStatus) => {
  const { signIn, name } = status;
  const held = (credential: string, reason: Worker.HoldReason) => ({
    ready: false,
    credential,
    reason,
  });
  const newerBuild = statusNeedsNewerBuild(status);
  if (newerBuild !== undefined) return held(newerBuild.message, "newer-build");
  switch (signIn.state) {
    case "not-signed-in":
    case "credential-rejected":
      return held(
        `The Claude Code sign-in of account ${name} is ${signIn.state}; run \`neuve auth login ${name}\``,
        "sign-in",
      );
    case "runtime-unavailable":
      return held(pendingCheckReason(name), "runtime");
    case "unknown":
      return held(
        signIn.reason === "check-failed"
          ? `Account ${name} couldn't be checked; run \`neuve auth status ${name} --check\``
          : pendingCheckReason(name),
        signIn.reason === "check-failed"
          ? "account-unreadable"
          : "account-check",
      );
    case "signed-in":
      return {
        ready: true,
        reason: undefined,
        credential: `the Claude Code sign-in of account ${name}`,
      };
    default: {
      const exhaustive: never = signIn;
      return exhaustive;
    }
  }
};

/** Admission reads snapshots. Only the accounts service can start a shared check. */
export const routeAdmission = (
  route: AnyRouteConfig,
  runtimes: Pick<RuntimeRegistryShape, "capabilities">,
  statuses: Effect.Effect<ReadinessStatuses, AccountStore.StoreError>,
) =>
  Effect.gen(function* () {
    const credential = credentialName(route);
    try {
      enforceRoute(reviewRouteRef(route));
    } catch (error) {
      return {
        ready: false,
        reason: "route-policy" as const,
        credential:
          error instanceof Error
            ? error.message
            : "Routing policy could not be checked.",
      };
    }
    if (route.provider === "compatible") {
      const ready =
        route.endpoint.auth === "none" ||
        (yield* Effect.promise(() =>
          resolveEndpointKey(route.endpoint).then(Boolean, () => false),
        ));
      return { ready, credential, reason: "credential" as const };
    }
    const account = routeAccount(route);
    if (account !== undefined) {
      const capabilities = yield* Effect.result(
        runtimes.capabilities(account.name),
      );
      if (capabilities._tag === "Failure") {
        const error = capabilities.failure;
        if (accountReadRefused(error))
          return {
            ready: false,
            credential: error.message,
            reason:
              error instanceof AccountNeedsNewerBuild
                ? ("newer-build" as const)
                : ("account-unreadable" as const),
          };
        if (route.provider === "claude" && error._tag === "RuntimeUnavailable")
          return {
            ready: false,
            credential: claudeUnavailableReason(account.name, error.reason),
            reason: "runtime" as const,
          };
        return yield* Effect.fail(error);
      }
      if (capabilities.success.ownsLoop) {
        const read = yield* Effect.result(
          Effect.gen(function* () {
            const { service, scope } = yield* statuses;
            const snapshots = yield* service.read;
            return { service, scope, snapshots };
          }),
        );
        if (read._tag === "Failure")
          return {
            ready: false,
            reason: "account-unreadable" as const,
            credential:
              read.failure.refusal === undefined
                ? `Account ${account.name} couldn't be checked; run \`neuve auth status ${account.name} --check\``
                : accountStoreRefusalMessage(read.failure.refusal),
          };
        const { service, scope, snapshots } = read.success;
        const snapshot = snapshots.find(
          (status) => status.name === account.name,
        );
        if (
          snapshot === undefined ||
          snapshot.signIn.state === "runtime-unavailable" ||
          (snapshot.signIn.state === "unknown" &&
            snapshot.signIn.reason === "not-checked")
        ) {
          // Rechecks subscribe to the service's in-flight work, never create their own claim.
          yield* service.check(account.name).pipe(
            Effect.catch((error) => Effect.logWarning(error.message)),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          return {
            ready: false,
            credential: pendingCheckReason(account.name),
            reason: "account-check" as const,
          };
        }
        return statusReadiness(snapshot);
      }
    }
    return {
      ready: credentialPresent(route),
      credential,
      reason: "credential" as const,
    };
  });

export const routeReadiness = (...args: Parameters<typeof routeAdmission>) =>
  Effect.map(routeAdmission(...args), ({ ready, credential }) => ({
    ready,
    credential,
  }));

import type { HostedAccess, HostedPrincipal } from "@ace/host/host";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  watch,
} from "node:fs";
import { dirname, resolve } from "node:path";
import * as oidc from "openid-client";
import { z } from "zod";

const workspace = z.strictObject({
  origin: z
    .url({ protocol: /^https$/ })
    .refine((value) => new URL(value).origin === value),
  port: z.int().min(1).max(65535),
  bind: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  guestRuntime: z.literal("kvm").optional(),
});
const issuer = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !/[?#]/.test(value) &&
    !value.includes("/.well-known/") &&
    (url.href === value || url.origin === value)
  );
});
const subject = z.string().regex(/^[\x20-\x7e]{1,255}$/);
const label = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'’-]{0,79}$/u);
const settings = z.union([
  workspace.extend({
    issuer: z.never().optional(),
    members: z.array(z.int().positive()),
  }),
  workspace.extend({ issuer, members: z.record(subject, label) }),
]);
type Settings = z.infer<typeof settings>;

function membership({ members }: Settings) {
  return new Map<number | string, string | undefined>(
    Array.isArray(members)
      ? members.map((id) => [id, undefined] as const)
      : Object.entries(members),
  );
}

const account = z.object({
  id: z.int().positive(),
  login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/),
});
const loginCookie = "__Host-neuve-login";
const sessionCookie = "__Host-neuve-session";
const random = () => randomBytes(32).toString("base64url");
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const loginSeconds = 10 * 60;
const sessionSeconds = 8 * 60 * 60;

function readSettings(path: string, watched?: Stats) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = readSettingsOnce(path, watched);
    if (result !== "replaced") return result;
  }
  throw new Error("The private hosted settings file kept changing.");
}

function readSettingsOnce(path: string, watched?: Stats) {
  try {
    const parent = dirname(path);
    if (realpathSync(parent) !== parent) throw new Error();
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = fstatSync(fd);
      const current = lstatSync(path);
      // Replacing a file is safe. A replacement directory is outside the original watch.
      const directory = lstatSync(parent);
      if (
        !directory.isDirectory() ||
        (watched &&
          (directory.dev !== watched.dev || directory.ino !== watched.ino))
      )
        throw new Error();
      if (
        file.isFile() &&
        current.isFile() &&
        file.dev === current.dev &&
        file.nlink <= 1 &&
        current.nlink === 1 &&
        file.ino !== current.ino
      )
        return "replaced" as const;
      if (
        file.dev !== current.dev ||
        file.ino !== current.ino ||
        !file.isFile() ||
        file.nlink !== 1 ||
        file.mode & 0o077 ||
        (file.uid !== 0 && file.uid !== process.getuid?.()) ||
        file.size > 65536
      )
        throw new Error();
      return {
        directory,
        config: settings.parse(JSON.parse(readFileSync(fd, "utf8"))),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(
      "Provide a valid private hosted settings file owned by the service user or root.",
    );
  }
}

const cookie = (key: string, value: string, seconds: number) =>
  key +
  "=" +
  value +
  "; Path=/; Secure; HttpOnly; SameSite=" +
  (key === loginCookie ? "Lax" : "Strict") +
  "; Max-Age=" +
  seconds;
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const refuse = (status: number, reason: string) =>
  new Response(reason, { status, headers });
function redirect(location: string, ...cookies: string[]) {
  const response = new Response(null, {
    status: 303,
    headers: { ...headers, location },
  });
  for (const entry of cookies) response.headers.append("Set-Cookie", entry);
  return response;
}

type Send = (url: string, init: RequestInit) => Promise<Response>;

/** Discovery is shared by this workspace's logins. A failed discovery can be retried. */
function openIdClient(
  config: Settings & { issuer: string },
  send: Send,
  stop: AbortSignal,
) {
  let connection: Promise<oidc.Configuration> | undefined;
  async function discover() {
    const client = await oidc.discovery(
      new URL(config.issuer),
      config.clientId,
      config.clientSecret,
      oidc.ClientSecretBasic(),
      {
        timeout: 15,
        execute: [oidc.enableNonRepudiationChecks],
        [oidc.customFetch]: (url, init) =>
          send(url, {
            ...init,
            body:
              init.body instanceof Uint8Array
                ? new Uint8Array(init.body)
                : (init.body ?? null),
            redirect: "error",
            signal: init.signal ? AbortSignal.any([stop, init.signal]) : stop,
          }),
      },
    );
    const metadata = client.serverMetadata();
    if (
      metadata.issuer !== config.issuer ||
      !metadata.jwks_uri ||
      !metadata.token_endpoint ||
      !metadata.authorization_endpoint
    )
      throw new Error();
    return client;
  }
  return () =>
    (connection ??= discover().catch((error) => {
      connection = undefined;
      throw error;
    }));
}

/** GitHub's token is used only to look up the account. */
async function githubAccount(
  config: Settings,
  code: string,
  verifier: string,
  send: Send,
  signal: AbortSignal,
) {
  const init = {
    redirect: "error" as const,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  };
  const exchange = await send("https://github.com/login/oauth/access_token", {
    ...init,
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: config.origin + "/auth/callback",
      code_verifier: verifier,
    }),
  });
  if (!exchange.ok) throw new Error();
  const token = z
    .object({ access_token: z.string().min(1) })
    .parse(await exchange.json());
  const identity = await send("https://api.github.com/user", {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "Neuve",
      authorization: "Bearer " + token.access_token,
    },
  });
  if (!identity.ok) throw new Error();
  return account.parse(await identity.json());
}

/** The hosted listener gets revocable project sessions. Workers receive only the hosted mode and guest selection. */
export function hostedAccess(
  file: string,
  project: string,
  stop: AbortSignal,
  send: Send = fetch,
) {
  // macOS ships these aliases for system directories. Never resolve a user-controlled link.
  const path =
    process.platform === "darwin"
      ? resolve(file).replace(/^\/(tmp|var|etc)\//, "/private/$1/")
      : resolve(file);
  const { config, directory } = readSettings(path);
  const { origin, port } = config;
  const client = config.issuer ? openIdClient(config, send, stop) : undefined;
  const callback = origin + "/auth/callback";
  const host = new URL(origin).host;
  const key = randomBytes(32);
  const sign = (challenge: string) =>
    createHmac("sha256", key).update(challenge).digest("hex");
  const used = new Set<string>();
  const people = new Map<number | string, string>();
  const sessions = new Map<string, HostedPrincipal & { end(): void }>();
  let members = membership(config);
  const user = (id: number | string) =>
    typeof id === "number"
      ? "github-" + id
      : "oidc-" + digest(JSON.stringify([config.issuer, id]));
  let closed = false;

  function refresh() {
    if (closed) return;
    try {
      const { config: next } = readSettings(path, directory);
      if (
        next.origin !== origin ||
        next.port !== port ||
        next.bind !== config.bind ||
        next.issuer !== config.issuer ||
        next.clientId !== config.clientId ||
        next.clientSecret !== config.clientSecret ||
        next.guestRuntime !== config.guestRuntime
      )
        throw new Error();
      members = membership(next);
    } catch {
      members.clear();
    }
    for (const id of people.keys()) if (!members.has(id)) people.delete(id);
    for (const session of sessions.values())
      if (!session.valid()) session.end();
  }
  const watcher = watch(
    dirname(path),
    { persistent: false, signal: stop },
    refresh,
  );
  function close() {
    closed = true;
    watcher.close();
    members.clear();
    used.clear();
    people.clear();
    for (const session of sessions.values()) session.end();
  }
  watcher.once("error", close);
  stop.addEventListener("abort", close, { once: true });

  // Anonymous starts keep their challenge in the browser. Only completed logins need replay protection.
  async function start(channel: string | null, previous: string) {
    const verifier = random();
    const nonce = random();
    const target = channel && /^[a-f0-9]{16}$/.test(channel) ? channel : "";
    const challenge = [
      verifier,
      Date.now() + loginSeconds * 1000,
      target,
      previous,
      nonce,
    ].join(".");
    const parameters = {
      client_id: config.clientId,
      redirect_uri: callback,
      state: sign(challenge),
      code_challenge_method: "S256",
      code_challenge: digest(verifier),
    };
    const url = client
      ? oidc.buildAuthorizationUrl(await client(), {
          ...parameters,
          response_type: "code",
          scope: "openid",
          nonce,
        })
      : new URL(
          "https://github.com/login/oauth/authorize?" +
            new URLSearchParams(parameters),
        );
    return redirect(url.href, cookie(loginCookie, challenge, loginSeconds));
  }

  async function identify(
    params: URLSearchParams,
    code: string,
    verifier: string,
    nonce: string,
    state: string,
  ) {
    if (!client) {
      const { id, login } = await githubAccount(
        config,
        code,
        verifier,
        send,
        stop,
      );
      return { id, github: login };
    }
    // The pod listener is HTTP. Only the configured public HTTPS callback can redeem the code.
    const url = new URL(callback);
    url.search = params.toString();
    const tokens = await oidc.authorizationCodeGrant(await client(), url, {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || claims.iss !== config.issuer) throw new Error();
    return { id: subject.parse(claims.sub) };
  }

  return {
    origin,
    ...(client ? { login: "oidc" as const } : {}),
    port,
    bind: config.bind,
    project,
    guestRuntime: config.guestRuntime,
    people: () =>
      Object.fromEntries(
        Array.from(people, ([id, name]) => [user(id), members.get(id) ?? name]),
      ),
    async authorize(request: Request) {
      const { pathname, searchParams } = new URL(request.url);
      const from = request.headers.get("origin");
      if (
        closed ||
        stop.aborted ||
        request.headers.get("host") !== host ||
        (from !== null && from !== origin) ||
        request.headers.has("authorization") ||
        request.headers.has("sec-websocket-protocol") ||
        (request.headers.has("upgrade") && from !== origin)
      )
        return refuse(403, "Use the hosted workspace address.");
      const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
      const sessionKey = digest(cookies.get(sessionCookie) ?? "");
      const current = sessions.get(sessionKey);
      if (pathname === "/auth/logout") {
        if (request.method !== "POST" || from !== origin)
          return refuse(403, "Sign out from the workspace.");
        current?.end();
        return redirect(
          "/",
          cookie(sessionCookie, "", 0),
          cookie(loginCookie, "", 0),
        );
      }
      if (request.method !== "GET")
        return refuse(405, "Only GET is supported.");
      if (pathname === "/auth/login")
        return start(
          searchParams.get("channel"),
          current ? sessionKey : "",
        ).catch(() => refuse(503, "Sign-in is unavailable. Try again later."));
      if (pathname !== "/auth/callback")
        return current?.valid() ? current : undefined;
      const challenge = cookies.get(loginCookie) ?? "";
      const [verifier, until, channel, previous, nonce] = challenge.split(".");
      const state = searchParams.get("state") ?? "";
      const code = searchParams.get("code");
      if (
        !code ||
        !nonce ||
        searchParams.has("error") ||
        searchParams.getAll("code").length !== 1 ||
        searchParams.getAll("state").length !== 1 ||
        !verifier ||
        !/^[a-f0-9]{64}$/.test(state) ||
        !timingSafeEqual(Buffer.from(state), Buffer.from(sign(challenge))) ||
        Number(until) <= Date.now() ||
        used.has(state)
      )
        return refuse(
          400,
          "Sign-in expired. Open the workspace and try again.",
        );
      used.add(state);
      setTimeout(() => used.delete(state), loginSeconds * 1000).unref();
      const person = await identify(
        searchParams,
        code,
        verifier,
        nonce,
        state,
      ).catch(() => undefined);
      if (!person || stop.aborted || closed || Number(until) <= Date.now())
        return refuse(401, "Sign-in failed. Open the workspace and try again.");
      const { id, github } = person;
      const returnTo = channel ? "/?channel=" + channel : "/";
      // The Strict session cookie can be absent on a provider's cross-site redirect.
      if (previous) sessions.get(previous)?.end();
      current?.end();
      refresh();
      const name = members.get(id) ?? github;
      if (!members.has(id) || !name)
        return redirect(
          returnTo + (returnTo === "/" ? "?" : "&") + "denied=1",
          cookie(loginCookie, "", 0),
          cookie(sessionCookie, "", 0),
        );
      const session = random();
      const handle = digest(session);
      const expires = Date.now() + sessionSeconds * 1000;
      const controller = new AbortController();
      const end = () => {
        clearTimeout(timer);
        sessions.delete(handle);
        controller.abort();
      };
      const timer = setTimeout(end, sessionSeconds * 1000).unref();
      people.set(id, name);
      sessions.set(handle, {
        user: user(id),
        ...(github ? { github } : {}),
        revoked: controller.signal,
        end,
        valid: () =>
          !controller.signal.aborted && members.has(id) && Date.now() < expires,
      });
      return redirect(
        returnTo,
        cookie(loginCookie, "", 0),
        cookie(sessionCookie, session, sessionSeconds),
      );
    },
  } satisfies HostedAccess & {
    people(): Record<string, string>;
    guestRuntime: "kvm" | undefined;
  };
}

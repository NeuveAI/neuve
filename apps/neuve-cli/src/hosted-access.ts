import type { HostedAccess, HostedPrincipal } from "@ace/host/host";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  watch,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const settings = z.strictObject({
  origin: z
    .url({ protocol: /^https$/ })
    .refine((value) => new URL(value).origin === value),
  port: z.int().min(1).max(65535),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  members: z.array(z.int().positive()),
  guestRuntime: z.literal("kvm").optional(),
});
const account = z.object({
  id: z.int().positive(),
  login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
});
const loginCookie = "__Host-neuve-login";
const sessionCookie = "__Host-neuve-session";
const random = () => randomBytes(32).toString("base64url");
const loginSeconds = 10 * 60;
const sessionSeconds = 8 * 60 * 60;

function readSettings(path: string) {
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.mode & 0o077 ||
        (file.uid !== 0 && file.uid !== process.getuid?.()) ||
        file.size > 65536
      )
        throw new Error();
      return settings.parse(JSON.parse(readFileSync(fd, "utf8")));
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
type Login = { state: string; verifier: string; returnTo: string };

/** A single-use browser challenge yields an identity only. No GitHub token enters the workspace. */
async function identify(
  config: z.infer<typeof settings>,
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
  const path = resolve(file);
  const config = readSettings(path);
  const { origin, port } = config;
  const host = new URL(origin).host;
  const attempts = new Map<string, Login>();
  const people = new Map<number, string>();
  const sessions = new Map<
    string,
    HostedPrincipal & { id: number; end(): void }
  >();
  let members = new Set(config.members);
  const user = (id: number) => "github-" + id;

  function refresh() {
    try {
      const next = readSettings(path);
      if (
        next.origin !== origin ||
        next.port !== port ||
        next.clientId !== config.clientId ||
        next.clientSecret !== config.clientSecret ||
        next.guestRuntime !== config.guestRuntime
      )
        throw new Error();
      members = new Set(next.members);
    } catch {
      members.clear();
    }
    for (const id of people.keys()) if (!members.has(id)) people.delete(id);
    for (const session of sessions.values())
      if (!members.has(session.id)) session.end();
  }
  const watcher = watch(
    dirname(path),
    { persistent: false, signal: stop },
    refresh,
  );
  function close() {
    watcher.close();
    members.clear();
    attempts.clear();
    people.clear();
    for (const session of sessions.values()) session.end();
  }
  watcher.once("error", close);
  stop.addEventListener("abort", close, { once: true });

  function start(channel: string | null) {
    if (attempts.size >= 1024)
      return refuse(429, "Please retry sign-in later.");
    const key = random();
    const verifier = random();
    const state = random();
    const returnTo =
      channel && /^[a-f0-9]{16}$/.test(channel) ? "/?channel=" + channel : "/";
    attempts.set(key, { verifier, state, returnTo });
    setTimeout(() => attempts.delete(key), loginSeconds * 1000).unref();
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: origin + "/auth/callback",
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    return redirect(url.href, cookie(loginCookie, key, loginSeconds));
  }

  return {
    origin,
    port,
    project,
    guestRuntime: config.guestRuntime,
    people: () =>
      Object.fromEntries(
        Array.from(people, ([id, login]) => [user(id), login]),
      ),
    async authorize(request: Request) {
      const { pathname, searchParams } = new URL(request.url);
      const from = request.headers.get("origin");
      if (
        stop.aborted ||
        request.headers.get("host") !== host ||
        (from !== null && from !== origin) ||
        request.headers.has("authorization") ||
        request.headers.has("sec-websocket-protocol") ||
        (request.headers.has("upgrade") && from !== origin)
      )
        return refuse(403, "Use the hosted workspace address.");
      const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
      const current = sessions.get(cookies.get(sessionCookie) ?? "");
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
      if (pathname === "/auth/login") return start(searchParams.get("channel"));
      if (pathname !== "/auth/callback")
        return current?.valid() ? current : undefined;
      const key = cookies.get(loginCookie) ?? "";
      const attempt = attempts.get(key);
      const code = searchParams.get("code");
      if (!attempt || !code || attempt.state !== searchParams.get("state"))
        return refuse(
          400,
          "Sign-in expired. Open the workspace and try again.",
        );
      attempts.delete(key);
      const person = await identify(
        config,
        code,
        attempt.verifier,
        send,
        stop,
      ).catch(() => undefined);
      if (!person)
        return refuse(
          401,
          "GitHub sign-in failed. Open the workspace and try again.",
        );
      const { id, login } = person;
      current?.end();
      if (!members.has(id))
        return redirect(
          attempt.returnTo +
            (attempt.returnTo === "/" ? "?" : "&") +
            "denied=1",
          cookie(loginCookie, "", 0),
          cookie(sessionCookie, "", 0),
        );
      const session = random();
      const controller = new AbortController();
      const end = () => {
        clearTimeout(timer);
        sessions.delete(session);
        controller.abort();
      };
      const timer = setTimeout(end, sessionSeconds * 1000).unref();
      people.set(id, login);
      sessions.set(session, {
        id,
        user: user(id),
        github: login,
        revoked: controller.signal,
        end,
        valid: () => !controller.signal.aborted && members.has(id),
      });
      return redirect(
        attempt.returnTo,
        cookie(loginCookie, "", 0),
        cookie(sessionCookie, session, sessionSeconds),
      );
    },
  } satisfies HostedAccess & {
    people(): Record<string, string>;
    guestRuntime: "kvm" | undefined;
  };
}

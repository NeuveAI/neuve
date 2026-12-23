import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { hostedAccess } from "../src/hosted-access.ts";

const origin = "https://team.example";
const channel = "ea93bdd15d63d700";
const settings = {
  origin,
  port: 8080,
  clientId: "client",
  clientSecret: "private-value",
  members: [42],
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  setSystemTime();
  for (const close of cleanup.splice(0)) await close();
});

async function workspace(
  config: object,
  send: Parameters<typeof hostedAccess>[3],
) {
  const dir = await mkdtemp(join(tmpdir(), "neuve-team-"));
  const file = join(dir, "workspace", "team.json");
  await mkdir(dirname(file));
  const stop = new AbortController();
  cleanup.push(async () => {
    stop.abort();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const access = hostedAccess(file, "/project", stop.signal, send);
  const request = (
    path: string,
    cookie = "",
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    access.authorize(
      new Request(origin + path, {
        method,
        headers: { host: "team.example", cookie, ...headers },
      }),
    );
  async function begin(path = "/auth/login?channel=" + channel, previous = "") {
    const start = (await request(path, previous)) as Response;
    expect(start.status).toBe(303);
    const redirect = new URL(start.headers.get("location")!);
    expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
    expect(redirect.toString()).not.toContain(settings.clientSecret);
    expect(redirect.searchParams.get("redirect_uri")).toBe(
      origin + "/auth/callback",
    );
    expect(redirect.searchParams.get("client_id")).toBe(settings.clientId);
    const header = start.headers.get("set-cookie")!;
    expect(header).toContain("SameSite=Lax");
    const cookie = header.split(";")[0]!;
    return {
      cookie,
      redirect,
      path:
        "/auth/callback?code=valid-code&state=" +
        redirect.searchParams.get("state"),
    };
  }
  async function session(path: string, cookie: string) {
    const res = (await request(path, cookie)) as Response;
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?channel=" + channel);
    const header = res.headers
      .getSetCookie()
      .find((s) => s.startsWith("__Host-neuve-session="))!;
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
      expect(header).toContain(attr);
    return header.split(";")[0]!;
  }
  return { request, begin, session, access, file, stop };
}

async function setup(id = 42) {
  const account = { login: "Helper", id };
  let calls = 0;
  let challenge = "";
  const team = await workspace(settings, async (url, init) => {
    calls++;
    expect(init.redirect).toBe("error");
    if (url === "https://github.com/login/oauth/access_token") {
      const body = new URLSearchParams(String(init.body));
      expect(body.get("client_secret")).toBe(settings.clientSecret);
      expect(body.get("redirect_uri")).toBe(origin + "/auth/callback");
      expect(body.get("code")).toBe("valid-code");
      expect(
        createHash("sha256")
          .update(body.get("code_verifier")!)
          .digest("base64url"),
      ).toBe(challenge);
      return Response.json({ access_token: "temporary", token_type: "bearer" });
    }
    expect(url).toBe("https://api.github.com/user");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer temporary",
    );
    return Response.json(account);
  });
  async function begin(path?: string, previous?: string) {
    const attempt = await team.begin(path, previous);
    const { redirect } = attempt;
    expect(redirect.origin + redirect.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(redirect.searchParams.has("scope")).toBe(false);
    challenge = redirect.searchParams.get("code_challenge")!;
    return attempt;
  }
  async function login() {
    const { path, cookie } = await begin();
    return team.session(path, cookie);
  }
  return { ...team, begin, login, account, calls: () => calls };
}

const issuer = "https://id.example/realms/team";
const subject = "org/Case-Sensitive:42";
const enterprise = { ...settings, issuer, members: { [subject]: "Casey Lee" } };
const signing = generateKeyPair("RS256");

// Only the issuer transport is replaced. Discovery, signature verification, callback validation
// and the workspace session use their production paths.
async function organization(config = enterprise) {
  const { publicKey, privateKey } = await signing;
  const id = config.issuer;
  const metadata = {
    issuer: id,
    authorization_endpoint: id + "/authorize",
    token_endpoint: id + "/token",
    jwks_uri: id + "/keys",
    token_endpoint_auth_methods_supported: ["client_secret_basic"],
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
  };
  const claims: Record<string, unknown> = {
    iss: id,
    sub: subject,
    aud: settings.clientId,
    email: "not-authority@example.invalid",
    preferred_username: "not-a-github-login",
  };
  let challenge = "";
  let exchanges = 0;
  let signedBy = privateKey;
  let nonce = "";
  const team = await workspace(config, async (url, init) => {
    expect(init.redirect).toBe("error");
    if (url === id + "/.well-known/openid-configuration")
      return Response.json(metadata);
    if (url === id + "/keys")
      return Response.json({
        keys: [
          { ...(await exportJWK(publicKey)), kid: "issuer-key", alg: "RS256" },
        ],
      });
    expect(url).toBe(id + "/token");
    exchanges++;
    const auth = new Headers(init.headers).get("authorization")!;
    expect(auth.startsWith("Basic ")).toBe(true);
    expect(decodeURIComponent(atob(auth.slice(6)))).toBe(
      settings.clientId + ":" + settings.clientSecret,
    );
    const body = new URLSearchParams(String(init.body));
    expect(body.get("code")).toBe("valid-code");
    expect(body.get("redirect_uri")).toBe(origin + "/auth/callback");
    expect(
      createHash("sha256")
        .update(body.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(challenge);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iat: now,
      exp: now + 60,
      nonce,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "issuer-key" })
      .sign(signedBy);
    return Response.json({
      access_token: "temporary",
      token_type: "Bearer",
      id_token: token,
    });
  });
  async function begin() {
    const attempt = await team.begin();
    const { redirect } = attempt;
    expect(redirect.origin + redirect.pathname).toBe(id + "/authorize");
    expect(redirect.searchParams.get("scope")).toBe("openid");
    expect(redirect.searchParams.get("response_type")).toBe("code");
    nonce = redirect.searchParams.get("nonce")!;
    expect(nonce).toBeTruthy();
    challenge = redirect.searchParams.get("code_challenge")!;
    return attempt;
  }
  async function login() {
    const { path, cookie } = await begin();
    const browser = await team.session(path, cookie);
    const person = await team.request("/ws", browser);
    if (!person || person instanceof Response)
      throw new Error("Missing session");
    return { browser, person };
  }
  return {
    ...team,
    begin,
    login,
    claims,
    metadata,
    exchanges: () => exchanges,
    useWrongKey: async () => {
      signedBy = (await generateKeyPair("RS256")).privateKey;
    },
  };
}

test("the configured issuer and exact subject own one opaque actor across sessions and label changes", async () => {
  const team = await organization();
  const { browser, person } = await team.login();
  expect(team.access.login).toBe("oidc");
  expect(person.user).toMatch(/^oidc-[\w-]{43}$/);
  expect(person.github).toBeUndefined();
  expect(team.access.people()).toEqual({ [person.user]: "Casey Lee" });
  const publicValues = JSON.stringify([
    team.access,
    person,
    team.access.people(),
  ]);
  for (const value of [
    subject,
    issuer,
    settings.clientSecret,
    "temporary",
    "not-authority",
    "not-a-github-login",
  ])
    expect(publicValues).not.toContain(value);
  await team.request("/auth/logout", browser, { origin }, "POST");
  expect(person.revoked.aborted).toBe(true);
  expect(await team.request("/ws", browser)).toBeUndefined();
  const renamed = await organization({
    ...enterprise,
    members: { [subject]: "A. Nguyen" },
  });
  const again = await renamed.login();
  expect(again.person.user).toBe(person.user);
  expect(renamed.access.people()).toEqual({ [person.user]: "A. Nguyen" });
  const other = await organization({
    ...enterprise,
    issuer: "https://another.example",
  });
  expect((await other.login()).person.user).not.toBe(person.user);
  const revoked = new Promise<void>((resolve) =>
    again.person.revoked.addEventListener("abort", () => resolve(), {
      once: true,
    }),
  );
  await writeFile(
    renamed.file + ".new",
    JSON.stringify({ ...enterprise, members: {} }),
    { mode: 0o600 },
  );
  await rename(renamed.file + ".new", renamed.file);
  await revoked;
  expect(await renamed.request("/ws", again.browser)).toBeUndefined();
  expect(renamed.access.people()).toEqual({});
});

test("an unknown subject cannot join through email, display name or a differently cased subject", async () => {
  const team = await organization();
  Object.assign(team.claims, {
    sub: subject.toLowerCase(),
    email: subject,
    preferred_username: "Casey Lee",
  });
  const { path, cookie } = await team.begin();
  const result = (await team.request(path, cookie)) as Response;
  expect(result.headers.get("location")).toBe(
    "/?channel=" + channel + "&denied=1",
  );
  expect(team.access.people()).toEqual({});
  expect(
    result.headers
      .getSetCookie()
      .every((cookie) => cookie.endsWith("Max-Age=0")),
  ).toBe(true);
});

test("OpenID Connect redeems the signed browser challenge once, even across simultaneous callbacks", async () => {
  const team = await organization();
  const { path, cookie } = await team.begin();
  for (const request of [
    team.request(path),
    team.request(path + "x", cookie),
    team.request(path + "&code=other", cookie),
    team.request(path + "&state=x", cookie),
  ]) {
    expect(((await request) as Response).status).toBe(400);
  }
  expect(team.exchanges()).toBe(0);
  const results = await Promise.all([
    team.request(path, cookie),
    team.request(path, cookie),
  ]);
  expect(results.map((r) => (r as Response).status).sort()).toEqual([303, 400]);
  expect(team.exchanges()).toBe(1);
});

test.each(["iss", "aud", "nonce", "exp", "signature"] as const)(
  "OpenID Connect rejects the wrong %s",
  async (field) => {
    const team = await organization();
    if (field === "signature") await team.useWrongKey();
    else team.claims[field] = field === "exp" ? 1 : "another-value";
    const { path, cookie } = await team.begin();
    const result = (await team.request(path, cookie)) as Response;
    expect(result.status).toBe(401);
    expect(result.headers.has("Set-Cookie")).toBe(false);
    expect(await result.text()).not.toContain("another-value");
    expect(team.access.people()).toEqual({});
  },
);

test("discovery cannot substitute a different issuer, and an unavailable provider never falls back to GitHub", async () => {
  const team = await organization();
  team.metadata.issuer = "https://another.example";
  expect(((await team.request("/auth/login")) as Response).status).toBe(503);
  team.metadata.issuer = issuer;
  const { person } = await team.login();
  expect(person.valid()).toBe(true);
});

test("login binds the callback to the browser and consumes it once", async () => {
  const { request, begin, calls, access } = await setup();
  expect(access.bind).toBe("127.0.0.1");
  const { path, cookie } = await begin();
  expect(((await request(path)) as Response).status).toBe(400);
  expect(((await request(path + "wrong", cookie)) as Response).status).toBe(
    400,
  );
  expect(calls()).toBe(0);
  expect(((await request(path, cookie)) as Response).status).toBe(303);
  expect(((await request(path, cookie)) as Response).status).toBe(400);
  expect(calls()).toBe(2);
  expect(JSON.stringify(access)).not.toContain(settings.clientSecret);
});

test("anonymous sign-in starts cannot exhaust or evict another browser's challenge", async () => {
  const { request, begin, calls } = await setup();
  const attempt = await begin();
  for (let i = 0; i < 1100; i++) {
    const response = (await request("/auth/login")) as Response;
    expect(response.status).toBe(303);
  }
  const second = (await request("/auth/login")) as Response;
  expect(second.status).toBe(303);
  const changed = attempt.cookie.replace(channel, "ffffffffffffffff");
  expect(((await request(attempt.path, changed)) as Response).status).toBe(400);
  expect(calls()).toBe(0);
  expect(
    ((await request(attempt.path, attempt.cookie)) as Response).status,
  ).toBe(303);
});

test("a managed GitHub login is admitted by number and expires even after the host sleeps", async () => {
  const { request, login, begin, account, calls } = await setup();
  account.login = "alex_company";
  const browser = await login();
  const person = await request("/ws", browser);
  if (!person || person instanceof Response) throw new Error("Missing session");
  expect(person.github).toBe(account.login);
  const attempt = await begin();
  setSystemTime(Date.now() + 11 * 60 * 1000);
  expect(
    ((await request(attempt.path, attempt.cookie)) as Response).status,
  ).toBe(400);
  expect(calls()).toBe(2);
  expect(person.valid()).toBe(true);
  setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
  expect(person.valid()).toBe(false);
  expect(await request("/ws", browser)).toBeUndefined();
});

for (const id of [42, 43]) {
  test(
    "the previous socket ends after a cross-site callback even without its Strict cookie, returning as " +
      id,
    async () => {
      const { request, begin, login, account } = await setup();
      const original = await login();
      const person = await request("/ws", original);
      if (!person || person instanceof Response)
        throw new Error("Missing session");
      const { path, cookie } = await begin("/auth/login", original);
      expect(cookie).not.toContain(original.split("=")[1]!);
      expect(person.valid()).toBe(true);
      account.id = id;
      const response = (await request(path, cookie)) as Response;
      expect(response.headers.get("location")).toBe(
        id === 42 ? "/" : "/?denied=1",
      );
      expect(person.revoked.aborted).toBe(true);
      expect(await request("/ws", original)).toBeUndefined();
    },
  );
}

test("only admitted GitHub IDs can establish a session, regardless of login spelling", async () => {
  const { request, begin, access } = await setup(43);
  const { path, cookie } = await begin();
  const response = (await request(path, cookie)) as Response;
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(
    "/?channel=" + channel + "&denied=1",
  );
  expect(
    response.headers
      .getSetCookie()
      .every((value) => value.endsWith("Max-Age=0")),
  ).toBe(true);
  expect(access.people()).toEqual({});
  expect(await request("/ws", cookie)).toBeUndefined();
});

test("a session revokes open sockets on sign-out and rejects cross-site access and owner credentials", async () => {
  const { request, login, access } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie, { origin });
  if (!person || person instanceof Response) throw new Error("Missing session");
  expect(person.user).toBe("github-42");
  expect(person.github).toBe("Helper");
  expect(access.people()).toEqual({ "github-42": "Helper" });
  expect(person.valid()).toBe(true);
  for (const headers of [
    { origin: "https://other.example" },
    { host: "other.example" },
    { "sec-websocket-protocol": "ace-token.other" },
    { authorization: "Bearer other" },
  ]) {
    expect(((await request("/ws", cookie, headers)) as Response).status).toBe(
      403,
    );
  }
  expect(
    ((await request("/auth/logout", cookie, {}, "POST")) as Response).status,
  ).toBe(403);
  expect(person.valid()).toBe(true);
  expect(
    ((await request("/auth/logout", cookie, { origin }, "POST")) as Response)
      .status,
  ).toBe(303);
  expect(person.revoked.aborted).toBe(true);
  expect(person.valid()).toBe(false);
  expect(await request("/ws", cookie)).toBeUndefined();
});

test("a replacement during a membership read admits the new member and keeps the existing session", async () => {
  const { request, login, file, account } = await setup();
  const cookie = await login();
  const retained = await request("/ws", cookie);
  if (!retained || retained instanceof Response)
    throw new Error("Missing session");
  account.id = 43;
  account.login = "Newcomer";
  const next = join(dirname(dirname(file)), "next");
  await writeFile(next, JSON.stringify({ ...settings, members: [42, 43] }), {
    mode: 0o600,
  });
  const stat = fs.fstatSync;
  const swap = spyOn(fs, "fstatSync").mockImplementationOnce(((fd: number) => {
    fs.renameSync(next, file);
    return stat(fd);
  }) as typeof fs.fstatSync);
  try {
    const added = await login();
    expect(await request("/ws", added)).toMatchObject({ github: "Newcomer" });
    expect(swap).toHaveBeenCalled();
    expect(retained.revoked.aborted).toBe(false);
    expect(await request("/ws", cookie)).toBe(retained);
  } finally {
    swap.mockRestore();
  }
});

test("membership replacement ends the socket without the browser making another call", async () => {
  const { request, login, file, access } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  await writeFile(
    file + ".new",
    JSON.stringify({ ...settings, members: [43] }),
    { mode: 0o600 },
  );
  await rename(file + ".new", file);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
  expect(access.people()).toEqual({});
});

test("the public origin is exact, return links stay local and secrets must be private", async () => {
  const { file, stop, begin, request } = await setup();
  const { cookie, path } = await begin("/auth/login?channel=//bad.example");
  expect(
    ((await request(path, cookie)) as Response).headers.get("location"),
  ).toBe("/");
  const open = () => hostedAccess(file, "/project", stop.signal);
  await symlink(file, file + ".link");
  expect(() => hostedAccess(file + ".link", "/project", stop.signal)).toThrow(
    /private/,
  );
  fs.linkSync(file, file + ".hardlink");
  expect(open).toThrow(/private/);
  fs.unlinkSync(file + ".hardlink");
  if (process.getuid && process.getuid() !== 0) {
    const different = spyOn(process, "getuid").mockReturnValue(
      process.getuid() + 1,
    );
    try {
      expect(open).toThrow(/private/);
    } finally {
      different.mockRestore();
    }
  }
  await chmod(file, 0o644);
  expect(open).toThrow(/private/);
  await chmod(file, 0o600);
  for (const invalid of [
    "http://team.example",
    "https://user@team.example",
    "https://team.example/wrong",
    "https://team.example?key=private-value",
  ]) {
    await writeFile(file, JSON.stringify({ ...settings, origin: invalid }));
    expect(open).toThrow(/hosted/);
  }
});

test("settings select exactly one provider and a trusted HTTPS issuer", async () => {
  const { file, stop } = await setup();
  for (const invalid of [
    { ...settings, issuer },
    { ...settings, members: enterprise.members },
    { ...enterprise, members: { member: "<script>" } },
    ...[
      "http://id.example",
      "https://user@id.example",
      issuer + "?x=1",
      issuer + "#x",
      issuer + "/.well-known/openid-configuration",
    ].map((issuer) => ({ ...enterprise, issuer })),
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    expect(() => hostedAccess(file, "/project", stop.signal)).toThrow(
      /private/,
    );
  }
});

test("only the explicit private file is used, including when a settings parent becomes a link", async () => {
  const { file, stop, request, login, begin } = await setup();
  const dir = dirname(file);
  const personal = join(dir, "settings");
  await mkdir(personal);
  await writeFile(
    join(personal, "settings.json"),
    JSON.stringify({ model: "personal" }),
    { mode: 0o600 },
  );
  const open = (path: string) => hostedAccess(path, "/project", stop.signal);
  for (const path of [
    personal,
    join(personal, "settings.json"),
    join(personal, "team.json"),
  ]) {
    expect(() => open(path)).toThrow(/private/);
  }
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  const pending = await begin();
  await rename(dir, dir + ".old");
  await symlink(dir + ".old", dir);
  expect(() => open(file)).toThrow(/private/);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
  await rm(dir);
  await mkdir(dir);
  await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  const response = (await request(pending.path, pending.cookie)) as Response;
  expect(response.headers.get("location")).not.toBe("/?channel=" + channel);
  expect(
    response.headers
      .getSetCookie()
      .every((cookie) => cookie.endsWith("Max-Age=0")),
  ).toBe(true);
});

test("changing the origin disables existing access without a reconnect", async () => {
  const { request, login, file } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  await writeFile(
    file + ".new",
    JSON.stringify({ ...settings, origin: "https://other.example" }),
    { mode: 0o600 },
  );
  await rename(file + ".new", file);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
});

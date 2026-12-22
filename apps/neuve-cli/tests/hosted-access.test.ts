import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function setup(id = 42) {
  const account = { login: "Helper", id };
  const dir = await mkdtemp(join(tmpdir(), "neuve-team-"));
  const file = join(dir, "team.json");
  const stop = new AbortController();
  cleanup.push(async () => {
    stop.abort();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  let calls = 0;
  let challenge = "";
  const access = hostedAccess(
    file,
    "/project",
    stop.signal,
    async (url, init) => {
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
        return Response.json({
          access_token: "temporary",
          token_type: "bearer",
        });
      }
      expect(url).toBe("https://api.github.com/user");
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer temporary",
      );
      return Response.json(account);
    },
  );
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
    expect(redirect.origin + redirect.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(redirect.searchParams.has("scope")).toBe(false);
    expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
    expect(redirect.toString()).not.toContain(settings.clientSecret);
    challenge = redirect.searchParams.get("code_challenge")!;
    const header = start.headers.get("set-cookie")!;
    expect(header).toContain("SameSite=Lax");
    const cookie = header.split(";")[0]!;
    return {
      cookie,
      path:
        "/auth/callback?code=valid-code&state=" +
        redirect.searchParams.get("state"),
    };
  }
  async function login() {
    const { path, cookie } = await begin();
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
  return {
    request,
    begin,
    login,
    access,
    file,
    stop,
    account,
    calls: () => calls,
  };
}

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

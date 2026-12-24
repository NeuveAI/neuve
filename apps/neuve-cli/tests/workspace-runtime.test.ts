import "../../neuve-host/tests/fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  localStorageProfile,
  PI_TRANSITION_STORAGE_PROFILE,
  spawnEnvironment,
  type ValidatedStorage,
} from "../../../scripts/pi-storage.ts";
import { canRunContainer } from "../src/apple-container.ts";
import {
  requireWorkspaceBun,
  workspaceConfiguration,
  workspaceDirectories,
  writeWorkspaceRuntime,
} from "../src/workspace-runtime.ts";
import { configure } from "@ace/host/host-config";
import { config as native } from "@ace/host/config";
import { laneWorkspaceEnvironment } from "@ace/host/lane-workspace";
import { SOL_ROUTE } from "../../../packages/harness/src/route.ts";
import { emptyRouting, Endpoint, endpointRef } from "@neuve/runtime/routing";
import { neuveFolder } from "../../../packages/runtime/src/store/files.ts";

const inheritedWorkspace = {
  ACE_HOME: "/owner/host",
  ACE_CONFIG_HOME: "/owner/settings",
  ACE_KEYCHAIN_SERVICE: "owner-keychain",
  ACE_PORT: "4141",
  ACE_USER: "owner",
  NEUVE_HOST_CONFIG: "owner configuration",
  NEUVE_WORKSPACE_PROFILE: JSON.stringify(PI_TRANSITION_STORAGE_PROFILE),
  NEUVE_WORKSPACE_SOURCE: "/owner/source",
};

// An operator's machine may also have personal channels, accounts and pending reviews.
test("the hosted launcher opens its project before routing recovers without rearming personal work", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "neuve-service-")));
  const source = await realpath(join(import.meta.dir, "../../.."));
  const file = join(root, "hosted.json");
  const policy = join(neuveFolder(root), "routing");
  const managed = join(root, "team.json");
  try {
    const config = emptyRouting();
    const endpoint = Endpoint.parse({
      id: "team",
      baseUrl: "https://team.example/v1",
      auth: "none",
      location: "remote",
      modelId: "model",
      contextWindow: 32768,
      maxOutputTokens: 2048,
      verified: {
        at: new Date().toISOString(),
        modelId: "model",
        tools: true,
        usage: true,
        structured: true,
      },
    });
    const ref = endpointRef(endpoint);
    config.endpoints.push(endpoint);
    Object.assign(config.policy, {
      enabled: true,
      allowedModels: [ref],
      defaultModel: ref,
    });
    await mkdir(policy, { recursive: true, mode: 0o700 });
    const write = (path: string, value: unknown) =>
      writeFile(path, JSON.stringify(value), { mode: 0o600 });
    await write(managed, {});
    await write(join(policy, "policy.json"), { version: 1, managed });
    await write(file, {
      origin: "https://team.example",
      port: 9081,
      clientId: "example",
      clientSecret: "service-key",
      members: [42],
    });
    // Keep storage, the model policy and workspace configuration real. Substitute the build and OS listeners.
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        join(source, "apps/neuve-host/tests/fixtures/memory-secrets.ts"),
        "-e",
        `
      import {spyOn} from "bun:test";
      import { writeFileSync } from "node:fs";
      import {dirname, join} from "node:path";
      import * as runtime from "./src/isolate-runtime.ts";
      import * as host from "@ace/host/host";
      import * as accounts from "./src/workspace-chat-runtime.ts";
      import * as reviews from "./src/review-worker.ts";
      const spawn = Bun.spawn.bind(Bun);
      spyOn(Bun,"spawn").mockImplementation((args,opts) => spawn(args.includes("vite") ? ["mkdir","-p",join(dirname(args[args.indexOf("--config")+1]),"dist")] : args,opts));
      spyOn(runtime,"isolateState").mockReturnValue("ready");
      const personal = spyOn(accounts,"productionChatSources").mockImplementation(()=>{throw Error("personal accounts")});
      const rearm = spyOn(reviews,"rearmWaitingReviews").mockResolvedValue(undefined);
      spyOn(host,"startHost").mockImplementation(async ({config,hosted,models})=>{
        let held = false;
        try { models() } catch { held = true }
        writeFileSync(${JSON.stringify(managed)}, ${JSON.stringify(JSON.stringify(config))});
        console.log(JSON.stringify({home:config.home,project:hosted.project,held,models:models(),model:config.model,workerSecret:JSON.stringify(config).includes("service-key")}));
        process.emit("SIGTERM");
        return { close: async()=>{} };
      });
      const {runWorkspaceCli}=await import("./src/workspace-cli.ts");
      process.exitCode = await runWorkspaceCli(["--hosted",${JSON.stringify(file)},"--repo",${JSON.stringify(source)},"--source",${JSON.stringify(source)},"--profile","local"]);
      if(personal.mock.calls.length || rearm.mock.calls.length) throw Error("personal startup during hosted launch");
    `,
      ],
      {
        cwd: join(source, "apps/neuve-cli"),
        env: {
          HOME: root,
          PATH: process.env.PATH,
          USER: "service",
          TMPDIR: root,
        },
        stderr: "pipe",
        timeout: 30000,
      },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const [launch, ready] = child.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(launch).toEqual({
      home: expect.stringMatching(/\/neuve-hosted$/),
      project: source,
      held: true,
      models: { defaultModel: ref, models: [{ ...ref, efforts: [] }] },
      workerSecret: false,
    });
    expect(ready).toEqual({
      "neuve-host": "ready",
      web: "https://team.example",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 35000);

// Why: the selected Bun must avoid Vite probe hangs and match the version the checks run on.
test("workspace accepts only Bun 1.4.4 before starting Vite", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-bun-"));
  const executable = join(root, "bun");
  try {
    await writeFile(executable, "#!/bin/sh\necho '1.4.4'\n", {
      mode: 0o700,
    });
    expect(() => requireWorkspaceBun(executable)).not.toThrow();
    for (const [version, exit] of [
      ["1.4.0", 0],
      ["1.4.3", 0],
      ["1.4.5", 0],
      ["1.5.0", 0],
      ["unparseable", 0],
      ["1.4.4", 1],
      ["", 1],
    ] as const) {
      await writeFile(
        executable,
        `#!/bin/sh\necho '${version}'\nexit ${exit}\n`,
        { mode: 0o700 },
      );
      expect(() => requireWorkspaceBun(executable)).toThrow(
        `The workspace requires Bun 1.4.4. ${executable} reported ${JSON.stringify(version || "unreadable")}.`,
      );
    }
    await rm(executable);
    expect(() => requireWorkspaceBun(executable)).toThrow(
      `The workspace requires Bun 1.4.4. ${executable} reported "unreadable".`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a workspace uses its profile for host identity and honors explicit HTTPS ports", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "workspace-tls-")));
  const paths = Object.fromEntries(
    Object.keys(PI_TRANSITION_STORAGE_PROFILE.paths).map((role) => [
      role,
      join(root, role),
    ]),
  );
  const profile = {
    ...PI_TRANSITION_STORAGE_PROFILE,
    paths: {
      ...PI_TRANSITION_STORAGE_PROFILE.paths,
      state: paths.state!,
      captures: paths.captures!,
      worktrees: paths.worktrees!,
      canonicalClone: paths.canonicalClone!,
    },
  };
  await Promise.all(
    Object.values(profile.paths)
      .filter((path) => path.startsWith(root))
      .map((path) => mkdir(path, { recursive: true })),
  );
  const storage: ValidatedStorage = {
    paths: profile.paths,
    volume: { mountPoint: root, volumeUuid: "fixture", device: 0 },
    gitCommonDir: root,
    environment: {
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      BUN_TMPDIR: root,
      GOTMPDIR: root,
      BUN_INSTALL_CACHE_DIR: root,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: root,
      XDG_CACHE_HOME: root,
      GOCACHE: root,
      GOMODCACHE: root,
      npm_config_cache: root,
    },
  };
  const input = {
    storage,
    profile,
    source: root,
    user: "owner",
    route: SOL_ROUTE,
  };
  const original = { ...native };
  const names = [
    "NEUVE_HOST_CONFIG",
    "ACE_HOME",
    "ACE_CONFIG_HOME",
    "ACE_KEYCHAIN_SERVICE",
    "ACE_USER",
    "ACE_PORT",
  ];
  const environment = new Map(names.map((name) => [name, process.env[name]]));
  try {
    const dynamic = workspaceConfiguration({
      ...input,
      port: 0,
      environment: spawnEnvironment(storage, inheritedWorkspace),
    });
    expect(dynamic.webPort).toBe(0);
    const shared = workspaceDirectories(storage, true);
    expect(shared.home).not.toBe(dynamic.home);
    expect(shared.lanes).not.toBe(dynamic.lanes);
    expect(workspaceDirectories(storage)).toEqual({
      home: dynamic.home,
      lanes: dynamic.lanes,
    });
    expect(() =>
      workspaceConfiguration({
        storage,
        profile,
        source: root,
        user: "team",
        port: 0,
        environment: { PATH: "" },
        hosted: {
          guestRuntime: undefined,
        },
      }),
    ).toThrow("requires a VM runtime");
    const appUrl = "http://127.0.0.1:54321/";
    configure(dynamic);
    expect(native.webPort).toBe(0);
    await writeWorkspaceRuntime(profile, root, dynamic, appUrl);
    const lane = laneWorkspaceEnvironment(root);
    expect(lane.ACE_HOME).toBe(dynamic.home);
    expect(
      await Bun.file(join(lane.ACE_HOME, "workspace-runtime.json")).json(),
    ).toMatchObject({
      appUrl,
      settings: lane.ACE_CONFIG_HOME,
      keychain: lane.ACE_KEYCHAIN_SERVICE,
    });
    expect(lane.ACE_CONFIG_HOME).toBe(join(dynamic.home, "settings"));
    expect(lane.ACE_KEYCHAIN_SERVICE).not.toBe("ace");
    expect(lane.ACE_KEYCHAIN_SERVICE).not.toBe(
      laneWorkspaceEnvironment(join(root, "another-build"))
        .ACE_KEYCHAIN_SERVICE,
    );
    expect(dynamic.environment).toEqual({
      ...storage.environment,
      NEUVE_WORKSPACE_PROFILE: JSON.stringify(profile),
      NEUVE_WORKSPACE_SOURCE: root,
    });
    // Why: a local profile must reach project admission without an inherited volume pin.
    const local = workspaceConfiguration({
      ...input,
      storage: { ...storage, volume: undefined },
      port: 0,
      environment: {},
    });
    expect(local.volume).toBeUndefined();
    // The configured worker runs inside a project; neither its env nor its Bun preload may load.
    const entry = join(root, "apps/neuve-cli/src");
    const project = join(root, "project");
    await Promise.all([
      mkdir(entry, { recursive: true }),
      mkdir(project, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        join(entry, "workspace-worker.ts"),
        "console.log(JSON.stringify({env: process.env.NEUVE_WORKER_PROJECT_FIXTURE ?? null, args: Bun.argv.slice(2)}))",
      ),
      writeFile(join(project, ".env"), "NEUVE_WORKER_PROJECT_FIXTURE=loaded\n"),
      writeFile(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n'),
      writeFile(
        join(project, "preload.ts"),
        'throw new Error("Project preload ran")',
      ),
    ]);
    const child = Bun.spawn(dynamic.worker, {
      cwd: project,
      env: {
        ...process.env,
        HOME: root,
        TMPDIR: root,
        NEUVE_WORKER_PROJECT_FIXTURE: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exit, error }).toEqual({ exit: 0, error: "" });
    expect(JSON.parse(output)).toEqual({
      env: null,
      args: [],
    });
    const explicit = workspaceConfiguration({
      ...input,
      port: 0,
      environment: spawnEnvironment(storage, {
        ...inheritedWorkspace,
        ACE_WEB_PORT: "54443",
      }),
    });
    expect(explicit.webPort).toBe(54443);
    configure(explicit);
    expect(native.webPort).toBe(54443);
    const fixed = workspaceConfiguration({
      ...input,
      port: 4140,
      environment: {},
    });
    expect(fixed.webPort).toBeUndefined();
    configure(fixed);
    expect(native.webPort).toBe(original.webPort);
    expect(() =>
      workspaceConfiguration({
        ...input,
        port: 0,
        environment: { ACE_WEB_PORT: "70000" },
      }),
    ).toThrow();
  } finally {
    Object.assign(native, original);
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicit Ace home uses its managed receipt when present", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "workspace-receipt-")),
  );
  try {
    const source = await realpath(join(import.meta.dirname, "../../.."));
    const profile = await localStorageProfile(source, root);
    const home = join(profile.paths.state, "neuve-host");
    const lanes = join(profile.paths.worktrees, "neuve-lanes");
    const settings = join(home, "receipt-settings");
    await mkdir(home, { recursive: true });
    await mkdir(lanes, { recursive: true });
    await writeFile(
      join(home, "workspace-runtime.json"),
      JSON.stringify({
        version: 1,
        source,
        profile,
        settings,
        keychain: "receipt-keychain",
        configuration: {
          home,
          lanes,
          user: "scratch",
          port: 12345,
          worker: [process.execPath],
        },
      }),
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        fileURLToPath(
          new URL(
            "../../neuve-host/tests/fixtures/memory-secrets.ts",
            import.meta.url,
          ),
        ),
        "--eval",
        `
import { configureWorkspaceCli } from "./src/workspace-runtime.ts";
import { config } from "@ace/host/config";
const nativeHome = process.env.ACE_HOME;
const unmanaged = await configureWorkspaceCli(["ls"]);
const nativeSettings = config.settings;
process.env.ACE_HOME = ${JSON.stringify(home)};
const managed = await configureWorkspaceCli(["ls"]);
console.log(JSON.stringify({ unmanaged, nativeHome, nativeSettings, managed, home: config.home, settings: config.settings, keychain: config.keychain, user: config.user, port: config.port }));
`,
      ],
      {
        cwd: join(source, "apps/neuve-cli"),
        env: {
          ...inheritedWorkspace,
          PATH: "/usr/bin:/bin",
          ACE_HOME: join(root, "native"),
        },
        stderr: "pipe",
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      unmanaged: false,
      nativeHome: join(root, "native"),
      nativeSettings: inheritedWorkspace.ACE_CONFIG_HOME,
      managed: true,
      home,
      settings,
      keychain: "receipt-keychain",
      user: "scratch",
      port: 12345,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Why: a command with no workspace up must not start a stopped container just to run; only
// `serve`, which starts a host, does that at once, and the others leave it to the host's ask.
test("with no workspace up only serve starts Apple's container, and any other command only looks", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "workspace-container-")),
  );
  try {
    const source = await realpath(join(import.meta.dirname, "../../.."));
    const profile = await localStorageProfile(source, root);
    const bin = join(root, "bin");
    const starts = join(root, "starts");
    await mkdir(bin);
    await writeFile(starts, "");
    // Its kernel is where the command's home keeps it, so a Mac that can run it finds it stopped.
    const kernels = join(
      root,
      "Library/Application Support/com.apple.container/kernels",
    );
    await mkdir(kernels, { recursive: true });
    await writeFile(join(kernels, "default.kernel-arm64"), "");
    // A container that never answers and records each start.
    await writeFile(
      join(bin, "container"),
      `#!/bin/sh\n[ "$2" = start ] && printf x >> "${starts}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const configured = (command: string) => {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--preload",
          fileURLToPath(
            new URL(
              "../../neuve-host/tests/fixtures/memory-secrets.ts",
              import.meta.url,
            ),
          ),
          "--eval",
          `
import { readFileSync } from "node:fs";
import { configureWorkspaceCli } from "./src/workspace-runtime.ts";
import { runtimeHooks } from "@ace/host/runtime-hooks";
// The secrets fixture names a home of its own; without one the command has no workspace.
delete process.env.ACE_HOME;
await configureWorkspaceCli([${JSON.stringify(command)}]);
console.log(JSON.stringify({ asks: typeof runtimeHooks().isolates, started: readFileSync(${JSON.stringify(starts)}, "utf8").length > 0 }));
`,
        ],
        {
          cwd: join(source, "apps/neuve-cli"),
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: root,
            USER: "scratch",
            NEUVE_WORKSPACE_PROFILE: JSON.stringify(profile),
          },
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!);
    };
    expect(configured("ls")).toEqual({ asks: "function", started: false });
    expect(configured("serve")).toEqual({
      asks: "undefined",
      started: canRunContainer(),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

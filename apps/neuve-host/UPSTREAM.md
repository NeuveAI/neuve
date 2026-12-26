# Ace host upstream boundary

This package comes from `apps/host/` in [Ace fe662779](https://github.com/githubnext/ace/tree/fe66277931d2c46f12dcc250b63e1b4428a4e9ee). It keeps Ace's package name, `@ace/host`, and its original source paths. [NOTICE](NOTICE) keeps Ace's MIT license.

The boundary rules that hold today:

- Ace's request and frame types stay in `protocol.ts`. Neuve's own host requests are declared in `extension-protocol.ts` and dispatched by `gateway-extensions.ts`. `parse.ts`, our own, validates both at the gateway.
- [The browser client](src/gateway-client.ts) and [the private client](src/private-gateway-client.ts) share [request handling, watches and reconnection](src/gateway-connection.ts). The browser uses its native WebSocket. The private client's server token and `ws` decoder stay out of the browser bundle.

## Changed upstream files

`bun scripts/ace-diff.ts apps/neuve-host changed` regenerates this list; `git log -- <file>` holds the reason for each change.

- `apps/neuve-host/package.json`
- `apps/neuve-host/src/auth.ts`
- `apps/neuve-host/src/backup.ts`
- `apps/neuve-host/src/browser.ts`
- `apps/neuve-host/src/catalog.ts`
- `apps/neuve-host/src/cli.ts`
- `apps/neuve-host/src/client.ts`
- `apps/neuve-host/src/compute.ts`
- `apps/neuve-host/src/config.ts`
- `apps/neuve-host/src/desktop.ts`
- `apps/neuve-host/src/diagnostics.ts`
- `apps/neuve-host/src/directory-server.ts`
- `apps/neuve-host/src/directory.ts`
- `apps/neuve-host/src/environment.ts`
- `apps/neuve-host/src/gateway-client.ts`
- `apps/neuve-host/src/gateway.ts`
- `apps/neuve-host/src/github.ts`
- `apps/neuve-host/src/health.ts`
- `apps/neuve-host/src/helper.ts`
- `apps/neuve-host/src/images.ts`
- `apps/neuve-host/src/keys.ts`
- `apps/neuve-host/src/log.ts`
- `apps/neuve-host/src/loopback.ts`
- `apps/neuve-host/src/manage.ts`
- `apps/neuve-host/src/move.ts`
- `apps/neuve-host/src/preferences.ts`
- `apps/neuve-host/src/projects.ts`
- `apps/neuve-host/src/protocol.ts`
- `apps/neuve-host/src/seed.ts`
- `apps/neuve-host/src/settings.ts`
- `apps/neuve-host/src/shutdown.ts`
- `apps/neuve-host/src/tailnet.ts`
- `apps/neuve-host/src/team.ts`
- `apps/neuve-host/src/terminals.ts`
- `apps/neuve-host/src/web.ts`
- `apps/neuve-host/src/windows.ts`
- `apps/neuve-host/src/worker.ts`
- `apps/neuve-host/src/workspace.ts`
- `apps/neuve-host/tsconfig.json`

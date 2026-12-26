# Ace channel upstream boundary

This package comes from `packages/channel/` in [Ace fe662779](https://github.com/githubnext/ace/tree/fe66277931d2c46f12dcc250b63e1b4428a4e9ee). It keeps Ace's package name, `@ace/channel`, and its original source paths. [NOTICE](NOTICE) keeps Ace's MIT license.

Chat requests, Ace's and Neuve's plan, build and approval requests alike, are declared in `protocol.ts` and validated by `parse.ts`, our own. Neuve's review-origin and review-association requests are declared in `operations-protocol.ts` and handled by `operations.ts`.

## Changed upstream files

`bun scripts/ace-diff.ts packages/channel changed` regenerates this list; `git log -- <file>` holds the reason for each change.

- `packages/channel/package.json`
- `packages/channel/src/agents.ts`
- `packages/channel/src/captions.ts`
- `packages/channel/src/changes.ts`
- `packages/channel/src/channel.ts`
- `packages/channel/src/context.ts`
- `packages/channel/src/desktop.ts`
- `packages/channel/src/git.ts`
- `packages/channel/src/handoffs.ts`
- `packages/channel/src/images.ts`
- `packages/channel/src/index.ts`
- `packages/channel/src/lanes.ts`
- `packages/channel/src/log.ts`
- `packages/channel/src/messages.ts`
- `packages/channel/src/metadata.ts`
- `packages/channel/src/models.ts`
- `packages/channel/src/protocol.ts`
- `packages/channel/src/questions.ts`
- `packages/channel/src/room.ts`
- `packages/channel/src/seed.ts`
- `packages/channel/src/transfer.ts`
- `packages/channel/src/workspace.ts`
- `packages/channel/tsconfig.json`

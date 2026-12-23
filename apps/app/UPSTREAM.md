# Ace frontend integration

This app, `packages/ui` and `packages/split-tabs` come from [Ace fe662779](https://github.com/githubnext/ace/tree/fe66277931d2c46f12dcc250b63e1b4428a4e9ee). They keep Ace's package names (`@ace/app`, `@ace/ui`, `@ace/split-tabs`) and original source paths. [UPSTREAM-LICENSE](UPSTREAM-LICENSE), [the UI notice](../../packages/ui/NOTICE.md) and [the split-tabs notice](../../packages/split-tabs/NOTICE) keep Ace's MIT license.

The app is called Neuve, with Ace credited (decision 12.18 of the [design decisions](../../process/decisions.md)). Settings › General credits Ace. The naming rules:

- Shown strings that named Ace say Neuve, in this app, `packages/ui` and `apps/desktop/src`. Ace stays where it names upstream code, commands, Ace's download and install steps, or what macOS shows for the desktop bundle.
- The window title, manifest, favicon and home-screen icons use Neuve's mark. Ace's logo, avatar, emoji and their assets in `packages/ui` are unchanged; [its notice](../../packages/ui/NOTICE.md) says the MIT license grants no rights to Ace's name or marks.

The boundary rules that hold today:

- Colours, type, corners and focus come from Neuve's sheet, not Ace's: `packages/ui/src/styles/neuve.css` gives Ace's names Neuve's colours from [the file the review desk also imports](../neuve-web/packages/ui/src/styles/colour.css), and `packages/ui/src/shadcn.css` holds the sizes. `neuve.css` adds the colours only Ace has: its agents, its shadows, the primary button's dark hover and the text on an accent fill. The only colour `shadcn.css` draws of its own is the black of a few shadows.
- Ace's protocol types come from `@ace/channel/protocol` and `@ace/host/protocol`. Neuve's host requests come from `@ace/host/extension-protocol`. The browser's client is `@ace/host/gateway-client`; the server's token-holding client never reaches the app.
- Desktop protocol types come from `@ace/desktop/protocol`.
- Upstream's Base UI dependency patch is not applied.

## Changed upstream files

`bun scripts/ace-diff.ts <tree> changed` (and `gone` for removed files), run for `apps/app`, `packages/ui` and `packages/split-tabs`, regenerates this list; `git log -- <file>` holds the reason for each change.

- `apps/app/index.html`
- `apps/app/package.json`
- `apps/app/public/icon-180.png`
- `apps/app/public/icon-192.png`
- `apps/app/public/icon-512.png`
- `apps/app/public/manifest.webmanifest`
- `apps/app/src/address.ts`
- `apps/app/src/app.tsx`
- `apps/app/src/attention.ts`
- `apps/app/src/channel-access.tsx`
- `apps/app/src/channel.tsx`
- `apps/app/src/command-settings.tsx`
- `apps/app/src/composer.tsx`
- `apps/app/src/connect.tsx`
- `apps/app/src/conversation.tsx`
- `apps/app/src/dashboard.tsx`
- `apps/app/src/details.ts`
- `apps/app/src/directory-settings.tsx`
- `apps/app/src/git.ts`
- `apps/app/src/github-cache.ts`
- `apps/app/src/github.tsx`
- `apps/app/src/host-settings.tsx`
- `apps/app/src/layout/bar.tsx`
- `apps/app/src/layout/layout.tsx`
- `apps/app/src/layout/rename.tsx`
- `apps/app/src/layout/storage.ts`
- `apps/app/src/message-queue.tsx`
- `apps/app/src/native-settings.tsx`
- `apps/app/src/navigation.tsx`
- `apps/app/src/onboarding.tsx`
- `apps/app/src/open-project.tsx`
- `apps/app/src/palette.tsx`
- `apps/app/src/panels/live.tsx`
- `apps/app/src/panels/terminal.tsx`
- `apps/app/src/pulse.ts`
- `apps/app/src/question.tsx`
- `apps/app/src/remove-project.tsx`
- `apps/app/src/settings-layout.tsx`
- `apps/app/src/settings.tsx`
- `apps/app/src/share-project.tsx`
- `apps/app/src/styles.css`
- `apps/app/src/team-asks.tsx`
- `apps/app/src/team-setup.tsx`
- `apps/app/src/timeline.ts`
- `apps/app/src/transcript.ts`
- `apps/app/src/updates.tsx`
- `apps/app/src/usage.tsx`
- `apps/app/src/work.ts`
- `apps/app/tsconfig.json`
- `apps/app/vite.config.ts`
- `packages/ui/NOTICE.md`
- `packages/ui/package.json`
- `packages/ui/src/components/app-layout/nav-list-link.tsx`
- `packages/ui/src/components/blocks/blocks.css`
- `packages/ui/src/components/blocks/code-view.tsx`
- `packages/ui/src/components/blocks/constants.ts`
- `packages/ui/src/components/blocks/file-view.tsx`
- `packages/ui/src/components/blocks/image-view.tsx`
- `packages/ui/src/components/blocks/image.tsx`
- `packages/ui/src/components/blocks/index.ts`
- `packages/ui/src/components/blocks/parse.ts`
- `packages/ui/src/components/blocks/system-view.tsx`
- `packages/ui/src/components/blocks/system.tsx`
- `packages/ui/src/components/blocks/text.tsx`
- `packages/ui/src/components/blocks/tool-view.tsx`
- `packages/ui/src/components/blocks/tool.tsx`
- `packages/ui/src/components/chat-status/chat-status.tsx`
- `packages/ui/src/components/checks/checks.tsx`
- `packages/ui/src/components/command-palette/command-palette.tsx`
- `packages/ui/src/components/composer/attachment-list.tsx`
- `packages/ui/src/components/composer/chat-composer.tsx`
- `packages/ui/src/components/composer/composer-submit.tsx`
- `packages/ui/src/components/composer/composer-toolbar.tsx`
- `packages/ui/src/components/composer/composer.css`
- `packages/ui/src/components/composer/composer.tsx`
- `packages/ui/src/components/composer/use-attachments.ts`
- `packages/ui/src/components/diff/diff-actions.tsx`
- `packages/ui/src/components/diff/diff-view.tsx`
- `packages/ui/src/components/diff/diff.tsx`
- `packages/ui/src/components/divider.tsx`
- `packages/ui/src/components/file/file-view.tsx`
- `packages/ui/src/components/git-action.tsx`
- `packages/ui/src/components/layout/layout.tsx`
- `packages/ui/src/components/message-toolbar/message-toolbar-button.tsx`
- `packages/ui/src/components/message-toolbar/message-toolbar.tsx`
- `packages/ui/src/components/reactions/reactions.tsx`
- `packages/ui/src/components/requests/question-input.tsx`
- `packages/ui/src/components/requests/question.tsx`
- `packages/ui/src/components/rich-text/plugins.ts`
- `packages/ui/src/components/rich-text/rich-text.css`
- `packages/ui/src/components/rich-text/rich-text.tsx`
- `packages/ui/src/components/rich-text/schema.ts`
- `packages/ui/src/components/scroll-view/scroll-view.tsx`
- `packages/ui/src/components/session-details/session-details.tsx`
- `packages/ui/src/components/session-item/session-item-actions.tsx`
- `packages/ui/src/components/session-item/session-item-glyph.tsx`
- `packages/ui/src/components/session-item/session-item-loading.tsx`
- `packages/ui/src/components/session-item/session-item.tsx`
- `packages/ui/src/components/session-item/session-item.types.ts`
- `packages/ui/src/components/session-sidebar/session-sidebar.tsx`
- `packages/ui/src/components/theme.tsx`
- `packages/ui/src/components/timeline/layout.ts`
- `packages/ui/src/components/timeline/timeline.tsx`
- `packages/ui/src/components/turn-summary/turn-summary.tsx`
- `packages/ui/src/components/user-menu/user-menu.tsx`
- `packages/ui/src/hooks/use-dictation.ts`
- `packages/ui/src/icons.tsx`
- `packages/ui/src/index.ts`
- `packages/ui/src/lib/button-variants.ts`
- `packages/ui/src/lib/highlighter.ts`
- `packages/ui/src/lib/markdown.ts`
- `packages/ui/src/lib/scroll.ts`
- `packages/ui/src/lib/timeline.ts`
- `packages/ui/src/lib/tool-icon.ts`
- `packages/ui/src/lib/utils.ts`
- `packages/ui/src/shadcn.css`
- `packages/ui/src/styles/syntax.css`
- `packages/ui/src/types.ts`
- `packages/ui/src/ui/badge.tsx`
- `packages/ui/src/ui/combobox.tsx`
- `packages/ui/src/ui/context-menu.tsx`
- `packages/ui/src/ui/dialog.tsx`
- `packages/ui/src/ui/dropdown-menu.tsx`
- `packages/ui/src/ui/emoji-picker.tsx`
- `packages/ui/src/ui/field.tsx`
- `packages/ui/src/ui/input-group.tsx`
- `packages/ui/src/ui/input.tsx`
- `packages/ui/src/ui/popover.tsx`
- `packages/ui/src/ui/popup.ts`
- `packages/ui/src/ui/skeleton.tsx`
- `packages/ui/src/ui/sonner.tsx`
- `packages/ui/src/ui/switch.tsx`
- `packages/ui/src/ui/tooltip.tsx`
- `packages/ui/tsconfig.json`
- `packages/split-tabs/package.json`
- `packages/split-tabs/readme.md`
- `packages/split-tabs/tsconfig.json`

Removed from the pin:

- `packages/ui/src/components/dither.tsx`
- `packages/ui/src/components/layout/canvas-renderer.ts`
- `packages/ui/src/components/layout/layout-background.tsx`
- `packages/ui/src/components/layout/layout-canvas.tsx`
- `packages/ui/src/components/requests/approval.tsx`
- `packages/ui/src/lib/dither.ts`
- `packages/ui/src/lib/glow.ts`
- `packages/ui/src/lib/hit-area.ts`

// @ts-check
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import typescriptParser from "@typescript-eslint/parser"

/**
 * Neuve React rules, shared by the review desk's packages. Ace takes only the
 * first one, through `aceStateRules`.
 *
 * 1. useState and useReducer are banned: all state lives in jotai atoms.
 * 2. Every useEffect / useLayoutEffect needs a one-line justification comment
 *    directly above it, starting with "Effect:", that cites why React's
 *    "You Might Not Need an Effect" guidance allows it (for example,
 *    subscribing to an external system).
 * 3. Story-only code (DialKit, the story kit) never reaches product code
 *    (`neuveImportGuards`); packages/ui re-allows it in stories
 *    (`neuveStoryAllowances`).
 */

const STATE_HOOKS = new Set(["useState", "useReducer"])

/**
 * The name a property, import or export is taken by, or undefined when it is
 * worked out at run time.
 *
 * @param {any} key
 * @param {boolean} [computed]
 */
function nameOf(key, computed = false) {
  if (key.type === "Identifier" && !computed) return key.name
  if (key.type === "Literal") return String(key.value)
  if (key.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked
  return undefined
}

/**
 * Bans React's state hooks however they are reached: by name, under another
 * name, off the React object, or passed on to another file. It reports each
 * use, not each import, so a suppressed count goes up with a new use.
 *
 * @type {import("eslint").Rule.RuleModule}
 */
const noReactState = {
  meta: {
    type: "problem",
    docs: { description: "Ban React's useState and useReducer." },
    schema: [],
    messages: {
      banned:
        "Keep state in jotai atoms, not useState or useReducer. How: State, in design/neuve-web/design-system.md.",
      hidden:
        "This hides which of React's exports are used. Import them from react by name, so the ban on useState and useReducer can see them.",
    },
  },
  create(context) {
    /** @param {any} key @param {boolean} [computed] */
    const verdict = (key, computed) => {
      const name = nameOf(key, computed)
      if (name === undefined || name === "default") return "hidden"
      return STATE_HOOKS.has(name) ? "banned" : undefined
    }
    /** @param {any} node @param {"banned" | "hidden" | undefined} messageId */
    const report = (node, messageId) => {
      if (messageId) context.report({ node, messageId })
    }
    const followed = new Set()
    /**
     * Checks each use of what a declaration names, so that putting React or a
     * hook in a variable does not hide the uses that come after it.
     *
     * @param {any} declaration
     * @param {(use: any) => void} check
     * @param {any} [part] only the names inside this part of the declaration
     */
    const follow = (declaration, check, part = declaration) => {
      for (const variable of context.sourceCode.getDeclaredVariables(
        declaration
      )) {
        const names = /** @type {any[]} */ (variable.identifiers)
        if (
          followed.has(variable) ||
          names[0].range[0] < part.range[0] ||
          names[0].range[1] > part.range[1]
        )
          continue
        followed.add(variable)
        for (const { identifier } of variable.references)
          // The TypeScript parser counts JSX as a use, on the import itself.
          if (!names.includes(identifier)) check(identifier)
      }
    }
    /** @param {any} node a state hook, where it is used */
    const checkHook = (node) => {
      report(node, "banned")
      followHolder(node, checkHook)
    }
    /** @param {any} node @param {(use: any) => void} check */
    const followHolder = (node, check) => {
      const { parent } = node
      if (
        (parent.type === "VariableDeclarator" &&
          parent.id.type === "Identifier") ||
        parent.type === "TSImportEqualsDeclaration"
      )
        follow(parent, check)
    }
    /** @param {any} node @param {any} key @param {boolean} [computed] */
    const checkMember = (node, key, computed) => {
      const found = verdict(key, computed)
      if (found === "banned") checkHook(node)
      else if (found) hide(node)
    }
    /** @param {any} node what may be React, used in a way that hides which export is taken */
    const hide = (node) => {
      report(node, "hidden")
      followHolder(node, checkReactObject)
    }
    /** @param {any} node the React object, where it is used */
    const checkReactObject = (node) => {
      const { parent } = node
      if (parent.type === "MemberExpression" && parent.object === node)
        checkMember(parent, parent.property, parent.computed)
      else if (
        parent.type === "VariableDeclarator" &&
        parent.id.type === "ObjectPattern"
      )
        for (const property of parent.id.properties) {
          const found =
            property.type === "Property"
              ? verdict(property.key, property.computed)
              : "hidden"
          report(property, found)
          if (found)
            follow(
              parent,
              found === "banned" ? checkHook : checkReactObject,
              property
            )
        }
      else if (parent.type === "TSQualifiedName") {
        // A dotted name is a type, except in `import x = React.y`, which takes the value.
        if (parent.parent.type === "TSImportEqualsDeclaration")
          checkMember(parent, parent.right)
      } else if (parent.type !== "JSXMemberExpression") hide(node)
    }
    return {
      ImportDeclaration(node) {
        if (node.source.value !== "react") return
        for (const specifier of node.specifiers) {
          const name =
            specifier.type === "ImportSpecifier"
              ? nameOf(specifier.imported)
              : "default"
          if (name !== "default" && !STATE_HOOKS.has(name ?? "")) continue
          follow(specifier, name === "default" ? checkReactObject : checkHook)
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source?.value !== "react") return
        for (const specifier of node.specifiers)
          report(specifier, verdict(specifier.local))
      },
      ExportAllDeclaration(node) {
        if (node.source.value === "react") report(node, "hidden")
      },
      ImportExpression(node) {
        if (nameOf(node.source) !== "react") return
        const { parent } = /** @type {any} */ (node)
        if (parent.type === "AwaitExpression") checkReactObject(parent)
        else report(node, "hidden")
      },
      CallExpression(node) {
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          node.arguments[0] &&
          nameOf(node.arguments[0]) === "react"
        )
          checkReactObject(node)
      },
      TSExternalModuleReference(/** @type {any} */ node) {
        if (node.expression.value === "react") hide(node)
      },
    }
  },
}

/**
 * Reports each file in a package's eslint-suppressions.json that is gone:
 * ESLint keeps its entry, which a new file of that name would then use up.
 *
 * @type {import("eslint").Rule.RuleModule}
 */
const listedFilesExist = {
  meta: {
    type: "problem",
    docs: { description: "Take deleted files off the suppressions list." },
    schema: [],
    messages: {
      gone: "{{file}} is gone but still in eslint-suppressions.json. Run `bun run lint --prune-suppressions` in this package.",
    },
  },
  create(context) {
    return {
      Program(node) {
        const list = join(context.cwd, "eslint-suppressions.json")
        if (!existsSync(list)) return
        for (const file of Object.keys(JSON.parse(readFileSync(list, "utf8"))))
          if (!existsSync(join(context.cwd, file)))
            context.report({ node, messageId: "gone", data: { file } })
      },
    }
  },
}

/**
 * The state rule alone, over every script file ESLint would otherwise skip
 * too, since one could pass a hook on. A comment cannot switch it off.
 *
 * @type {import("eslint").Linter.Config}
 */
export const stateRule = {
  files: ["**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
  plugins: { "neuve-state": { rules: { "no-react-state": noReactState } } },
  linterOptions: { noInlineConfig: true },
  rules: { "neuve-state/no-react-state": "error" },
}

/**
 * All that Ace's packages lint: the state rule, and that its list is true. What they
 * still have is counted in each package's eslint-suppressions.json; after
 * removing a use, run `bun run lint --prune-suppressions` there.
 *
 * @type {import("eslint").Linter.Config[]}
 */
export const aceStateRules = [
  { ...stateRule, languageOptions: { parser: typescriptParser } },
  {
    files: ["eslint.config.js"],
    plugins: { "neuve-list": { rules: { "files-exist": listedFilesExist } } },
    rules: { "neuve-list/files-exist": "error" },
  },
]

const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect"])

/** @param {any} node */
function effectName(node) {
  const callee = node.callee
  if (callee.type === "Identifier" && EFFECT_HOOKS.has(callee.name))
    return callee.name
  if (
    callee.type === "MemberExpression" &&
    callee.property.type === "Identifier" &&
    EFFECT_HOOKS.has(callee.property.name)
  )
    return callee.property.name
  return null
}

/** @type {import("eslint").Rule.RuleModule} */
const effectJustification = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Require an `// Effect: <why>` comment above every useEffect/useLayoutEffect.",
    },
    schema: [],
    messages: {
      missing:
        '{{name}} needs a one-line `// Effect: …` comment directly above it citing why "You Might Not Need an Effect" allows it.',
    },
  },
  create(context) {
    const source = context.sourceCode
    return {
      CallExpression(node) {
        const name = effectName(node)
        if (!name) return
        /** @type {any} */
        let statement = node
        // Walk up to the enclosing statement so the comment can sit above it.
        while (
          statement.parent &&
          statement.parent.type !== "BlockStatement" &&
          statement.parent.type !== "Program"
        ) {
          statement = statement.parent
        }
        const comments = source.getCommentsBefore(statement)
        const last = comments.at(-1)
        const justified =
          last !== undefined &&
          /^\s*Effect:\s*\S/.test(last.value) &&
          last.loc !== undefined &&
          last.loc !== null &&
          statement.loc !== undefined &&
          statement.loc !== null &&
          statement.loc.start.line - last.loc.end.line <= 1
        if (!justified)
          context.report({ node, messageId: "missing", data: { name } })
      },
    }
  },
}

const DIALKIT_MESSAGE = "DialKit is for story jigs only."
const STORY_KIT_MESSAGE =
  "The story kit is for stories only; product code must not import it."

/**
 * Import guards: story-only code never reaches product code, in any package
 * that uses these rules. DialKit (motion tuning in story jigs) and the story
 * kit (packages/ui/src/neuve/story-kit, also reachable from apps through the
 * package's `./neuve/*` export) are banned in every `src` file. A package
 * with stories re-allows them for its story files with `neuveStoryAllowances`.
 *
 * Two rule keys, not one: in flat config a second `no-restricted-imports` on
 * the same files replaces the first one's options instead of adding to them.
 *
 * @type {import("eslint").Linter.Config[]}
 */
export const neuveImportGuards = [
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "dialkit", message: DIALKIT_MESSAGE }],
          patterns: [{ group: ["dialkit/*"], message: DIALKIT_MESSAGE }],
        },
      ],
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/story-kit", "**/story-kit/*"],
              message: STORY_KIT_MESSAGE,
            },
          ],
        },
      ],
    },
  },
]

/**
 * packages/ui only, after `neuveReactRules`: stories may use DialKit and the
 * story kit; the kit itself and its two story-state shims may use the kit
 * (never DialKit). Apps have no stories and allow neither.
 *
 * @type {import("eslint").Linter.Config[]}
 */
export const neuveStoryAllowances = [
  {
    files: ["src/**/*.stories.tsx"],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": "off",
    },
  },
  {
    files: ["src/neuve/story-kit/**", "src/neuve/**/story-state.tsx"],
    rules: { "@typescript-eslint/no-restricted-imports": "off" },
  },
]

/** @type {import("eslint").Linter.Config[]} */
export const neuveReactRules = [
  stateRule,
  {
    plugins: {
      neuve: { rules: { "effect-justification": effectJustification } },
    },
    rules: {
      "neuve/effect-justification": "error",
      "no-shadow": "error",
    },
  },
  ...neuveImportGuards,
]

export default neuveReactRules

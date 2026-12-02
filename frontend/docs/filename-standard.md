# Frontend filename standard — Syntara phase one

This document defines the first enforcement stage for the Syntara UI. It records
the Syntara-specific pilot. The proposed canonical cross-repository wording will
live in the ansible-ui `devel` developer documentation; this local note records
Syntara's scope and migration details. The ansible-ui stage must land before a
downstream aap-ui sync.

## Phase-one policy

New first-party source files under `frontend/packages/syntara-ui/src/` must use
lowercase kebab-case basenames. The phase-one check covers `.js`, `.jsx`, `.ts`,
and `.tsx` files, including tests, stories, and declaration files. The extension
and multi-extension suffixes remain lowercase.

Examples:

| Purpose     | Valid                           | Invalid                        |
| ----------- | ------------------------------- | ------------------------------ |
| Component   | `workflow-topology.tsx`         | `WorkflowTopology.tsx`         |
| Unit test   | `workflow-topology.test.tsx`    | `WorkflowTopology.test.tsx`    |
| Story       | `workflow-topology.stories.tsx` | `WorkflowTopology.stories.tsx` |
| Declaration | `workflow-topology.d.ts`        | `WorkflowTopology.d.ts`        |

Conventional `index.js`, `index.ts`, and `index.tsx` entrypoints use Unicorn's
built-in exemption. The Syntara gate explicitly exempts `index.jsx` as well.
File and directory names are separate: phase one checks filenames only. A new
source file under an existing legacy directory is still checked.

The first phase does not check directories, CSS/SCSS modules, images or other
assets, JSON/Markdown/YAML, configuration files outside the source tree, or
vendored output. These categories need their own measured scope and a
version-compatible filesystem check before enforcement is expanded. Generated
files are not implicitly exempted when placed under the source tree; any such
exception must be added explicitly with its generator and path documented.

## Enforcement and legacy migration

The check runs `unicorn/filename-case` on only added files within the scoped
source tree. It does not ignore legacy directories, so a new filename in one of
those directories still has to follow the policy. Existing files are left
unchanged and are not evaluated by the new-file gate.

The initial source inventory at `devel` revision `02f89486e` contained 2,070
tracked TypeScript/TSX files under the Syntara UI source tree. A first-dot
basename scan found 1,997 names that are not lowercase kebab-case before
reviewing path-specific exceptions. This is an inventory estimate, not a
lint-rule violation count. It does not include non-code files or directory
names.

The first stage performs no renames. Migrate legacy names in small, reviewable
subtree changes. Before renaming, check case-only collisions on
case-insensitive filesystems and update imports, route/path literals, and
snapshot references. Recount the remaining legacy names after each migration
batch. Once the scoped baseline reaches zero, evaluate whole-tree enforcement
and directory-name enforcement as separate follow-up changes.

## Rollout order

1. Establish the Syntara source-file gate and preserve the legacy tree.
2. Adapt the same policy to `ansible-ui` `devel` using its supported tooling;
   do not copy Syntara's ESLint configuration wholesale.
3. Synchronize the merged `devel` decision to `aap-ui` only after the upstream
   stage lands.

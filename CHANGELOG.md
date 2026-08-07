# Changelog

All notable changes to `@aictx/memory` should be documented here.

This project is pre-1.0. Minor versions may include breaking changes when they
are called out in the release notes.

## Unreleased

## 0.2.1 - 2026-08-07

Memory is now a **product graph** for AI coding agents rather than per-task
project memory. This is a breaking release.

**Breaking**

- Storage is schema v5. Older stores are hard-gated with no migration path: run
  `memory reset` then `memory init` to re-index. Existing `.memory/` content
  from 0.1.x will not carry over.
- The per-task verbs are removed: `load`, `remember`, `setup`, `suggest`,
  `audit`, `wiki`, `lens`, `handoff`, `stale`, `history`, `graph`, `export`,
  `patch`, `restore`, and `rewind`. The v1 advisory-maintenance and
  source-backed `wiki` workflows are gone with them.

**The graph**

- Five node kinds — `project`, `feature`, `decision`, `gotcha`, `question` —
  with lifecycle `stage` on features and `anchors` (repo-relative path globs)
  linking nodes to code.
- `memory init` installs guidance plus a generated **product map** into
  `AGENTS.md`/`CLAUDE.md`, starts the viewer, and prints an indexing brief the
  coding agent follows to build the initial graph.
- `memory query "<question>"` returns a token-budgeted Markdown subgraph on
  demand. There is no per-task context loading; the product map is the only
  always-on context.
- `memory save --stdin` is the single write verb, taking intent JSON
  `{task, nodes, stale, supersede, delete}`.
- `memory sync` reconciles the graph with the tree diff-wise at session end,
  reporting changed anchors, orphans, and coverage gaps.
- `memory status` summarizes one repo; `memory status --all` is the
  cross-project dashboard.
- MCP exposes `query_memory`, `save_memory`, `inspect_memory`, and
  `status_memory`.

**Fixes in this release**

- `memory save` now accepts `project` as an update-only kind. Sent without an
  `id` it resolves to the repo's single project node, so an agent can set the
  product map header — the first line every agent reads — without discovering
  the node's generated id. Creating a second project node is rejected.
- `memory init` no longer seeds the project description with v1 wording that
  contradicted the product map; the placeholder now names how to replace it.
- `ROADMAP.md` and `CONTRIBUTING.md` no longer instruct readers and agents to
  use commands removed in this release.

## 0.1.26 - 2026-05-07

- Current published npm package before the open source readiness pass.

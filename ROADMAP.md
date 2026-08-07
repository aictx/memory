# Roadmap

Memory is a local-first product graph for AI coding agents: features with their
lifecycle stage, decisions with their reasons, gotchas, and open questions,
anchored to the code paths they describe. The public roadmap is focused on
making that loop reliable before expanding into hosted or remote services.

## Current focus

- Stable graph loop: `init` (indexing brief), `query`, `save`, `sync`, and
  `status`, plus `check`, `rebuild`, `inspect`, and the local viewer.
- Anchor quality: verification against the real tree, and staleness that stays
  mechanical rather than heuristic.
- Local MCP quality for MCP-capable coding clients.
- Clear public docs and agent recipes for users and agent integrators.
- Package hygiene, CI, security policy, and release provenance.

## Near-term themes

- Improve retrieval quality without hidden cloud services.
- Keep the product map dense and useful as graphs grow, without raising its
  token cap.
- Strengthen storage validation, migrations, and recovery.
- Keep CLI and MCP contracts clear instead of mirroring every CLI command in MCP.
- Make the local viewer more useful for reviewing the graph and its relations.
- Continue dogfooding Memory in this repository.

## Not in v1

- Hosted sync or multi-tenant cloud memory.
- OAuth, billing, or cloud account management.
- Remote MCP service.
- Automatic commits or autonomous repository repair.
- Deriving the graph without an agent: `init` prints a brief, and the agent
  builds the graph. Memory itself never authors nodes.

Roadmap changes should come through issues or pull requests that explain the
user problem, interface impact, storage impact, and release risk.

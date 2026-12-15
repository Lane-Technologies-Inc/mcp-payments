# CLAUDE.md

See [AGENTS.md](./AGENTS.md) for full integration instructions for `@getonlane/mcp-payments`.

Key commands:
- `pnpm typecheck` — typechecks `src/`, `fixtures/`, `bin/`, `.github/scripts/`, `examples/`, and `templates/`
- Wire contract: owned by the dedicated proto-only package `@getonlane/mcp-payments-proto` (`buf.build/lane/mcp-payments`). Neither `@getonlane/mcp-payments` nor any server implementation shares runtime code or domain types across the proto boundary.
- `pnpm test` — runs the full Vitest suite (the transport, the public surface, the operations, the checks of the mandates that Lane prepares, the signers, mandate crypto, conformance + SDK smoke checks, the standalone examples/templates, and the `.github/scripts/` automation tests)
- `pnpm smoke` — builds/runs the combined SDK consumer smoke checks via `bin/mcp-payments-conformance.mjs --smoke`
- `pnpm build:dist` — builds publishable `dist/` artifacts (`.`, `./ap2`, `./signing`, `./providers` and `./providers/conformance`; zero `./protocol` or `./interfaces` subpaths)
- `pnpm dev` — starts the local Paid-Tool demo server

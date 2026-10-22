# Accepted patterns

Things that look wrong and are not. Keep this short — each entry is a finding
the verifier will refuse to confirm.

- **`decide()` returning `allow` on a network error.** Deliberate fail-open;
  see `conventions.md`. Report a change to it, not its existence.
- **Duplicated types between `src/endpoints/*` and `contract/aurora.json`.**
  The JSON is the gateway's shape, the TypeScript is ours. They are allowed
  to differ; the contract tests are what reconcile them.
- **`src/cli.ts` writing to stdout directly rather than through a logger.**
  It is a CLI; stdout is the interface.

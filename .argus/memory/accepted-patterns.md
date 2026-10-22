# Accepted patterns

Things that look wrong and are not. Keep this short — each entry is a finding
the verifier will refuse to confirm.

- **`decide()` returning `allow` when `failMode: "open"` AND
  `isNetworkOutage(...)` is true**, with `rule_id: "fail_open"` and
  `stale: true`. That exact combination is deliberate (TRUS-1856,
  `4c15f23`). Nothing broader is: the default is `failMode: "closed"`,
  and an Edge that answered with an HTTP error or a malformed reply
  throws `edge_refused` and blocks. See `conventions.md` for what to
  always report.
- **Duplicated types between `src/endpoints/*` and `contract/aurora.json`.**
  The JSON is the gateway's shape, the TypeScript is ours. They are allowed
  to differ; the contract tests are what reconcile them.
- **`src/cli.ts` writing to stdout directly rather than through a logger.**
  It is a CLI; stdout is the interface.

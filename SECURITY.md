# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub:
**Security → Report a vulnerability** on this repository
(https://github.com/pdxlab/trustmodel-node-sdk/security/advisories/new).

Do not open a public issue or pull request for a suspected vulnerability.

Include the affected version of `@trustmodel/sdk`, the steps to reproduce,
and the impact you expect. Do not include real API keys, customer data or
other secrets in the report.

## Supported versions

Security fixes are released for the latest published version of
`@trustmodel/sdk` on npm. Upgrade to the latest version to receive them.

## Release integrity

Releases are published only from `v*` tags on `main` through the
`release.yml` workflow, using npm trusted publishing (no stored npm token).
The `npm` environment requires approval from a second maintainer.

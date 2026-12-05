# Syntara security context

Security-team context for automated security reviews of
syntara-orchestration/syntara. The scheduled security-review task reads
this file from the devel branch, never from a pull request branch, so a
pull request cannot weaken the review of its own changes.

Edit this file through normal peer-reviewed pull requests to devel.

## _suppressions

Findings that match **all** fields of a rule below are silently dropped
before any comment is posted. Each rule requires `title_contains` and
at least one of `path_prefix` or `path_suffix`.

Test suites routinely disable TLS verification against local or mock
servers on purpose, so those findings are noise. They are suppressed
everywhere tests live in this repository:

- title_contains: SSL/TLS Certificate Verification Disabled
  path_prefix: backend/tests/
- title_contains: SSL/TLS Certificate Verification Disabled
  path_suffix: .test.ts
- title_contains: SSL/TLS Certificate Verification Disabled
  path_suffix: .test.tsx
- title_contains: SSL/TLS Certificate Verification Disabled
  path_suffix: .spec.ts

## syntara-orchestration/syntara

Free-form context for this repository. Explain here, in plain language,
why findings in specific areas are mitigated — for example, a package is
a development-only mock server, a path is never deployed, or a risk is
handled by infrastructure. The reviewer downgrades findings explained by
this context to INFORMATIONAL and cites the reason in the comment.

(No repository-specific context recorded yet.)

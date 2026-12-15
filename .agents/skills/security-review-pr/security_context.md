# Syntara security context

## _suppressions

Findings that match **all** fields of a rule below are silently dropped
before any comment is posted. Each rule requires `title_contains` and
at least one of `path_prefix` or `path_suffix`. `title_contains` matches
the canonical finding titles defined in the skill's finding-format
section.

Test suites routinely disable TLS verification against local or mock
servers on purpose, so those findings are noise. They are suppressed
everywhere tests live in this repository:

- title_contains: TLS verification disabled
  path_prefix: backend/tests/
- title_contains: TLS verification disabled
  path_suffix: .test.ts
- title_contains: TLS verification disabled
  path_suffix: .test.tsx
- title_contains: TLS verification disabled
  path_suffix: .spec.ts

## syntara-orchestration/syntara

Free-form context for this repository. Explain here, in plain language,
why findings in specific areas are mitigated — for example, a package is
a development-only mock server, a path is never deployed, or a risk is
handled by infrastructure. The reviewer downgrades findings explained by
this context to INFORMATIONAL and cites the reason in the comment.

(No repository-specific context recorded yet.)

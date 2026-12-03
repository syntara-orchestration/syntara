# Source selection and coverage

## Select sources at invocation

Use the source list supplied by the user. A source may be a pull request,
change diff, issue record, document, configured MCP tool, or configured MCP
resource. The list is open-ended: do not require a provider-specific adapter or
assume a particular server is configured.

If the user has not named sources, ask which sources to use. When a current pull
request is available, offer its metadata and diff as a useful default. A source
the user does not select is not in scope.

Inspect the current session's callable tool registry and available resources.
Match each requested source to an actual tool or resource and check its input
schema and access. A server name or a tool mentioned in documentation does not
prove that the tool, resource, or permission is available. Use only the
available session integrations or read-only local evidence the user selected.

Retrieve each source once where practical. Preserve its canonical identity,
retrieval evidence, links, and the requirements it contributed. Do not search
other projects, parents, related records, or repositories unless the user
selected them or the selected source explicitly links them and the user has
authorized following those links.

## Record retrieval honestly

Every requested source gets a record:

```json
{
  "id": "source.record",
  "kind": "issue-record",
  "identity": "Selected record 27",
  "retrievalStatus": "partial",
  "evidence": "The description was available; the history was not.",
  "requirementIds": ["requirement.behavior"],
  "links": [],
  "gap": "The requested change history could not be read."
}
```

Use `complete` only when the requested source content was retrieved. Use
`partial` when only some requested content was available, `blocked` when
access is explicitly denied, `unavailable` when the requested tool or resource
is not present, and `unknown` when the retrieval outcome cannot be determined.
Every non-complete record must carry an explicit gap. Keep the exact source
identity even when it cannot be read. Do not replace a failed source with a
guessed criterion or call the plan complete because another source was
available.

Requirements reference their `sourceIds`; source records list the requirement
IDs they contributed. Keep both directions consistent. Use a source gap entry
for every partial or unavailable source, with a reason. When a source adds no
requirements, record an empty contribution list and explain the retrieval
status.

## Assess coverage

For each retrieved requirement, record its original text, source IDs, mapped
check IDs, basis, and a coverage decision. Use `formal` only when an explicitly
selected source states the criterion. If the only source is a pull-request
diff, still produce useful regression checks for behavior visible in the
changed code, but label those requirements `inferred-from-diff`. Do not present
an inference from the implementation as formal acceptance criteria. A diff
inference cannot fill a gap left by an unavailable requested requirements
source.

A requirement may be covered by observable manual checks or an inspected
check result tied to the exact head. Use a gap decision when the available
evidence cannot support a check. Keep implementation, documentation, and setup
criteria in the coverage record even when they are checked against repository
changes instead of the UI. The rendered plan and exported report show whether
each requirement is formal or inferred from the diff.

When a source is inaccessible, list the affected unknown requirements as
blocked or unassessed. Do not create hypothetical criteria to fill the gap.
The report and rendered plan must retain source retrieval status and coverage
gaps after export.

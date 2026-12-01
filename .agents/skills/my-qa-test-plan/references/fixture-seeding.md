# Syntara fixture seeding

Use the helper only after checking the plan's fixture requirements against the
current Syntara schema. Each fixture must be synthetic, narrowly scoped,
repeatable, and safe to leave in the isolated Syn database. Do not seed the
shared Compose database or an unverified checkout.

The helper identifies the Syn instance by the real checkout path and branch,
then verifies its mode, process liveness, ports, and database identity. It
requires full mode for database fixtures. It runs a read-only database
preflight, checks the expected fixture rows, skips a seeder when the rows
already match, and reads them back after seeding. It then verifies UI and API
readiness. A port permission error is an access blocker, not evidence that a
service is stopped.

For a new reusable fixture, add a module under
`../fixtures/syntara/` with a lowercase `qa_` name and an asynchronous
`seed(connection)` function. Use the transaction supplied by the runner. Keep
the query to one `SELECT` or read-only `WITH`, scoped to the exact synthetic
fixture and safe fields.

Example command shape (replace the query with one verified against the current
schema):

```sh
python3 .agents/skills/my-qa-test-plan/scripts/seed_syntara_qa.py \
  --seeder qa_sample \
  --verify-sql "SELECT id FROM example_table WHERE fixture_name = 'qa_sample'" \
  --expect-rows 1 \
  --dry-run
```

Use `--dry-run` first. Remove it only after the checkout, branch, full-mode
instance, and verification query are confirmed. Use `--check-only` for a
readiness recheck without running seeders. Do not use broad database cleanup or
remove shared data to prepare a fixture.

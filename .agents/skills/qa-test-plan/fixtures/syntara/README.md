# Syntara QA fixtures

Keep reusable, synthetic Syntara seed modules here. Each module must define
`async def seed(connection)` and use the transaction opened by
`run_syntara_qa_fixture.py`. Seed only the records needed by named checks.
Avoid external calls, credentials, real customer data, or automatic cleanup of
shared data.

The `seed_syntara_qa.py` helper first resolves the Syn instance for the exact
checkout and branch. It checks mode, process liveness, ports, database identity,
and readiness. It runs the supplied read-only verification query before
seeding and skips the write when the expected records already exist. It then
verifies the records again and checks UI and API readiness. Use full mode for
database fixture work; mock mode has no database fixture path.

Add an example only after deriving its models and relationships from the
current Syntara schema. Document its synthetic scope and a read-only query that
checks the expected rows and safe fields. This prototype intentionally omits
issue-specific fixture examples.

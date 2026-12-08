# Sub-workflow Composition Hardening (AAP-91289)

This page records the composition behavior exercised by the AAP-91289 hardening tests. It is a test/readiness map, not a performance or scalability report; those measurements belong to AAP-92254.

## Runtime depth behavior exercised

The current implementation sets `_MAX_SUB_WORKFLOW_DEPTH` to 10. The root workflow starts at depth 0, and each started child receives the next depth. A call from depth 9 is therefore the tenth and last allowed child layer. A call from depth 10 would request depth 11 and fails with a non-retryable `SubWorkflowDepthExceeded` error before a new child execution is created.

The tests cover the allowed last layer, a request beyond the limit, and a recursive runtime chain that creates exactly ten child executions before rejecting the next call. Sequential siblings, parallel siblings, and `for_each` iterations at the boundary each receive the parent’s depth independently; they do not increase one another’s depth.

## Cycle validation behavior exercised

Sub-workflow cycle detection traverses published dependencies using the selected Subworkflow Trigger context. A direct self-reference and an indirect cycle produce validation errors. A draft can retain the validation finding, but publishing the cyclic definition is blocked. A runtime depth guard remains in place for recursive paths that reach execution without being rejected by publication validation.

Shared children and a true diamond dependency graph are valid DAGs and must not be reported as cycles. Unreachable selected-trigger branches do not contribute edges to the checked dependency graph.

## Automated coverage map

| Scenario | Test evidence |
| --- | --- |
| Direct, transitive, and modified-published-chain cycles; draft findings and publish rejection | `tests/integration/workflows/services/test_workflow_subworkflow_validation.py` — `test_direct_self_reference_is_a_cycle_finding`, `test_transitive_cycle_is_detected_through_the_selected_child_trigger` |
| Shared-child and diamond DAGs; trigger-specific reachability | Same module — `test_shared_child_workflow_does_not_create_a_cycle`, `test_diamond_dependency_graph_is_not_misclassified_as_a_cycle`, `test_cycle_check_ignores_an_unreachable_child_trigger_branch` |
| Depth boundary, recursive guard, parallel/sequential siblings, fan-out and convergence | `tests/integration/workflows/workflow_engine/services/test_sub_workflow_integration.py` — `TestSubWorkflowDepthGuard`, `TestSubWorkflowSiblingInvocations` |
| Three-level input/output propagation and lineage; nested failure with both continuation settings | Same module — `TestNestedSubWorkflowComposition` |
| Parent cancellation reaches an in-flight grandchild; grandchild cancellation propagates as a cancelled step; both continuation settings are exercised | Same module — `test_parent_cancellation_reaches_an_in_flight_grandchild`, `test_grandchild_cancellation_preserves_nested_step_and_parent_continuation_semantics` |
| One failed or cancelled parallel child does not prevent its sibling from completing; both calls converge before the downstream node | Same module — `test_parallel_child_failure_does_not_cancel_its_sibling`, `test_cancelling_one_parallel_child_leaves_its_running_sibling_intact`, `TestSubWorkflowSiblingInvocations` |
| Authorization and project-scope checks at a nested invocation boundary | Same module — `test_grandchild_authorization_is_checked_before_its_execution_is_created`, `test_grandchild_project_boundary_is_checked_before_its_execution_is_created` |
| Iteration-specific child identities and inputs in one- and two-level `for_each` loops | Same module — `TestSubWorkflowForEachLifecycle`; `tests/unit/workflows/workflow_engine/services/test_subworkflow_setup_sync.py` — nested iteration child-link cases |
| Parent/iteration identity uniqueness and lineage persistence | `tests/integration/workflows/workflow_engine/services/test_sub_workflow_child_identity.py` |

## Decision dependency

DEC-006 is listed as a prerequisite for accepting AAP-91289. The repository contains no DEC-006 record, so the depth of 10 and the validation boundaries above are documented here as the implementation behavior verified by tests; they should not be treated as Product approval until DEC-006 is confirmed.

## Validation limits

- Cross-project invocation remains unsupported; the nested project-boundary test verifies that an out-of-project grandchild is rejected before its execution is created.
- Load, throughput, fan-out capacity, and scale envelopes are not covered here.
- Embed mode and unsupported composition capabilities are outside this test scope.

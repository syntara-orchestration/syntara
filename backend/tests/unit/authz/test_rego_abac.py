"""Group 5: ABAC Conditions — label-based conditional access."""

from tests.unit.authz.conftest import allow_policy, build_opa_input, deny_policy, policies_for_role


class TestResourceLabelConditions:
    """Allow workflow:read only when team=platform."""

    def test_read_team_platform_allowed(self, opa_evaluate):
        policies = [
            allow_policy(
                "only-platform-read",
                ["workflow:read"],
                conditions={"resource_labels": {"team": "platform"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="workflow",
                resource_labels={"team": "platform"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is True

    def test_read_team_infra_denied(self, opa_evaluate):
        policies = [
            allow_policy(
                "only-platform-read",
                ["workflow:read"],
                conditions={"resource_labels": {"team": "platform"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="workflow",
                resource_labels={"team": "infra"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is False

    def test_read_no_labels_denied(self, opa_evaluate):
        policies = [
            allow_policy(
                "only-platform-read",
                ["workflow:read"],
                conditions={"resource_labels": {"team": "platform"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="workflow",
                effective_policies=policies,
            )
        )
        assert result["allow"] is False


class TestUserLabelConditions:
    """Allow workflow:delete only when user level=senior."""

    def test_senior_user_allowed(self, opa_evaluate):
        policies = [
            allow_policy(
                "senior-delete",
                ["workflow:delete"],
                conditions={"user_labels": {"level": "senior"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="delete",
                resource_type="workflow",
                user_labels={"level": "senior"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is True

    def test_junior_user_denied(self, opa_evaluate):
        policies = [
            allow_policy(
                "senior-delete",
                ["workflow:delete"],
                conditions={"user_labels": {"level": "senior"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="delete",
                resource_type="workflow",
                user_labels={"level": "junior"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is False


class TestUserLabelsNotCondition:
    """Tests for the user_labels_not condition type — deny or allow when user lacks specified labels."""

    _ALLOW_CRED = allow_policy("allow-cred-read", ["credential:read"])
    _DENY_NOT_ENGINEERING = deny_policy(
        "deny-not-engineering",
        ["credential:read"],
        conditions={"user_labels_not": {"department": "engineering"}},
    )

    def test_deny_fires_when_user_label_key_missing(self, opa_evaluate):
        """User has no labels — deny fires because they can't prove they're in engineering."""
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_ENGINEERING],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_deny_fires_when_user_label_value_differs(self, opa_evaluate):
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"department": "contractors"},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_ENGINEERING],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_allow_when_user_label_matches_excluded_value(self, opa_evaluate):
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"department": "engineering"},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_ENGINEERING],
            )
        )
        assert result["allow"] is True
        assert result["deny"] is False

    def test_deny_fires_when_all_user_keys_differ_or_missing(self, opa_evaluate):
        deny_multi = deny_policy(
            "deny-not-eng-senior",
            ["credential:read"],
            conditions={"user_labels_not": {"department": "engineering", "level": "senior"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"department": "contractors"},
                effective_policies=[self._ALLOW_CRED, deny_multi],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_allow_when_one_user_key_matches_excluded_value(self, opa_evaluate):
        deny_multi = deny_policy(
            "deny-not-eng-senior",
            ["credential:read"],
            conditions={"user_labels_not": {"department": "engineering", "level": "senior"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"department": "engineering"},
                effective_policies=[self._ALLOW_CRED, deny_multi],
            )
        )
        assert result["allow"] is True
        assert result["deny"] is False

    def test_allow_effect_with_user_labels_not_grants_when_label_absent(self, opa_evaluate):
        """Allow-effect policy with user_labels_not grants access when user lacks the label."""
        policy = allow_policy(
            "allow-non-contractor",
            ["credential:read"],
            conditions={"user_labels_not": {"role": "contractor"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"role": "engineer"},
                effective_policies=[policy],
            )
        )
        assert result["allow"] is True

    def test_allow_effect_with_user_labels_not_denies_when_label_matches(self, opa_evaluate):
        """Allow-effect policy with user_labels_not does not grant when user has the label."""
        policy = allow_policy(
            "allow-non-contractor",
            ["credential:read"],
            conditions={"user_labels_not": {"role": "contractor"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"role": "contractor"},
                effective_policies=[policy],
            )
        )
        assert result["allow"] is False

    def test_combined_user_labels_and_user_labels_not(self, opa_evaluate):
        """Policy requiring user_labels AND user_labels_not — must be ops but not intern."""
        policy = allow_policy(
            "allow-ops-non-intern",
            ["credential:read"],
            conditions={
                "user_labels": {"team": "ops"},
                "user_labels_not": {"role": "intern"},
            },
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"team": "ops", "role": "senior"},
                effective_policies=[policy],
            )
        )
        assert result["allow"] is True

        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                user_labels={"team": "ops", "role": "intern"},
                effective_policies=[policy],
            )
        )
        assert result["allow"] is False


class TestStoredConditionValueShapes:
    """A stored condition value that is not an object of strings fails closed for its statement only.

    The create and update endpoints refuse such values, but statements written
    before that check exist can still be stored, so evaluation must complete
    for every statement around them: a deny still applies and an allow never
    grants, and other policies are evaluated as usual.
    """

    def test_deny_with_non_object_user_labels_not_still_denies(self, opa_evaluate):
        policies = [
            allow_policy("allow-cred-read", ["credential:read"]),
            deny_policy("deny-non-object", ["credential:read"], conditions={"user_labels_not": "x"}),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="credential", effective_policies=policies))
        assert result["allow"] is False
        assert result["deny"] is True

    def test_deny_with_non_object_resource_labels_not_still_denies(self, opa_evaluate):
        policies = [
            allow_policy("allow-cred-read", ["credential:read"]),
            deny_policy("deny-non-object", ["credential:read"], conditions={"resource_labels_not": ["a"]}),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="credential", effective_policies=policies))
        assert result["allow"] is False
        assert result["deny"] is True

    def test_deny_with_non_string_label_values_still_denies(self, opa_evaluate):
        policies = [
            allow_policy("allow-cred-read", ["credential:read"]),
            deny_policy("deny-non-strings", ["credential:read"], conditions={"user_labels_not": {"team": ["ops"]}}),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="credential", effective_policies=policies))
        assert result["allow"] is False
        assert result["deny"] is True

    def test_allow_with_non_object_user_labels_not_never_grants(self, opa_evaluate):
        policies = [
            allow_policy("allow-non-object", ["credential:read"], conditions={"user_labels_not": "x"}),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="credential", effective_policies=policies))
        assert result["allow"] is False
        assert result["deny"] is False

    def test_other_policies_are_evaluated_around_a_non_object_condition(self, opa_evaluate):
        """A statement with an unusable condition value must not affect its neighbours."""
        policies = [
            allow_policy("allow-wf-read", ["workflow:read"]),
            allow_policy("allow-non-object", ["workflow:read"], conditions={"user_labels_not": "x"}),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="workflow", effective_policies=policies))
        assert result["allow"] is True

    def test_non_object_conditions_entry_fails_closed_per_statement(self, opa_evaluate):
        """Conditions that are not an object at all resolve per statement: deny applies, allow never grants."""
        policies = [
            {
                "name": "allow-bad",
                "effect": "allow",
                "actions": ["workflow:read"],
                "scope": "any",
                "conditions": "user_labels_not",
            },
            allow_policy("allow-wf-read", ["workflow:read"]),
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="workflow", effective_policies=policies))
        assert result["allow"] is True

        policies = [
            allow_policy("allow-cred-read", ["credential:read"]),
            {
                "name": "deny-bad",
                "effect": "deny",
                "actions": ["credential:read"],
                "scope": "any",
                "conditions": "user_labels_not",
            },
        ]
        result = opa_evaluate(build_opa_input(action="read", resource_type="credential", effective_policies=policies))
        assert result["allow"] is False
        assert result["deny"] is True


class TestGroupLabelConditions:
    """Allow execution:run only when group tier=premium."""

    def test_premium_group_allowed(self, opa_evaluate):
        policies = [
            allow_policy(
                "premium-run",
                ["execution:run"],
                conditions={"group_labels": {"tier": "premium"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="run",
                resource_type="execution",
                groups=[{"name": "premium-team", "labels": {"tier": "premium"}}],
                effective_policies=policies,
            )
        )
        assert result["allow"] is True

    def test_basic_group_denied(self, opa_evaluate):
        policies = [
            allow_policy(
                "premium-run",
                ["execution:run"],
                conditions={"group_labels": {"tier": "premium"}},
            ),
        ]
        result = opa_evaluate(
            build_opa_input(
                action="run",
                resource_type="execution",
                groups=[{"name": "basic-team", "labels": {"tier": "basic"}}],
                effective_policies=policies,
            )
        )
        assert result["allow"] is False


class TestResourceLabelsNotCondition:
    """Deny credential:read when env label is NOT production (resource_labels_not condition)."""

    _ALLOW_CRED = allow_policy("allow-cred-read", ["credential:read"])
    _DENY_NOT_PROD = deny_policy(
        "deny-not-prod",
        ["credential:read"],
        conditions={"resource_labels_not": {"env": "production"}},
    )

    def test_deny_fires_when_label_key_missing(self, opa_evaluate):
        """THE BUG: resource has no labels at all — deny must fire."""
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_PROD],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_deny_fires_when_label_value_differs(self, opa_evaluate):
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={"env": "staging"},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_PROD],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_allow_when_label_matches_excluded_value(self, opa_evaluate):
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={"env": "production"},
                effective_policies=[self._ALLOW_CRED, self._DENY_NOT_PROD],
            )
        )
        assert result["allow"] is True
        assert result["deny"] is False

    def test_deny_fires_when_all_keys_differ_or_missing(self, opa_evaluate):
        """Multi-key: env=staging (differs) and tier missing — deny fires for both."""
        deny_multi = deny_policy(
            "deny-not-prod-gold",
            ["credential:read"],
            conditions={"resource_labels_not": {"env": "production", "tier": "gold"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={"env": "staging"},
                effective_policies=[self._ALLOW_CRED, deny_multi],
            )
        )
        assert result["allow"] is False
        assert result["deny"] is True

    def test_allow_when_one_key_matches_excluded_value(self, opa_evaluate):
        """Multi-key AND semantics: env=production matches, so deny does not fire."""
        deny_multi = deny_policy(
            "deny-not-prod-gold",
            ["credential:read"],
            conditions={"resource_labels_not": {"env": "production", "tier": "gold"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={"env": "production"},
                effective_policies=[self._ALLOW_CRED, deny_multi],
            )
        )
        assert result["allow"] is True
        assert result["deny"] is False

    def test_allow_when_all_keys_match_excluded_values(self, opa_evaluate):
        """All labels match the excluded values — deny does not fire."""
        deny_multi = deny_policy(
            "deny-not-prod-gold",
            ["credential:read"],
            conditions={"resource_labels_not": {"env": "production", "tier": "gold"}},
        )
        result = opa_evaluate(
            build_opa_input(
                action="read",
                resource_type="credential",
                resource_labels={"env": "production", "tier": "gold"},
                effective_policies=[self._ALLOW_CRED, deny_multi],
            )
        )
        assert result["allow"] is True
        assert result["deny"] is False


class TestResourceLabelsNotViaDeny:
    """Allow workflow:delete via admin role + deny when status=archived."""

    _DENY_ARCHIVED = deny_policy(
        "deny-archived-delete",
        ["workflow:delete"],
        conditions={"resource_labels": {"status": "archived"}},
    )

    def test_delete_active_allowed(self, opa_evaluate):
        policies = [*policies_for_role("admin"), self._DENY_ARCHIVED]
        result = opa_evaluate(
            build_opa_input(
                action="delete",
                resource_type="workflow",
                resource_labels={"status": "active"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is True

    def test_delete_archived_denied(self, opa_evaluate):
        policies = [*policies_for_role("admin"), self._DENY_ARCHIVED]
        result = opa_evaluate(
            build_opa_input(
                action="delete",
                resource_type="workflow",
                resource_labels={"status": "archived"},
                effective_policies=policies,
            )
        )
        assert result["allow"] is False

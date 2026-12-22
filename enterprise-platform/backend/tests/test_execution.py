"""Persistence, idempotency, and recovery tests for governed execution."""

from __future__ import annotations

import hashlib
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateIndex, CreateTable

from enterprise_governance.auth import Principal
from enterprise_governance.database import (
    AgentRecord,
    AuditRecord,
    Base,
    DecisionRecord,
    ExecutionRecord,
    build_engine,
    build_session_factory,
)
from enterprise_governance.errors import APIError
from enterprise_governance.execution import (
    ExecutionState,
    GovernedActionExecutor,
    GovernanceRejected,
)


@pytest.fixture
def session():
    engine = build_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    factory = build_session_factory(engine)
    with factory() as db_session:
        db_session.add(
            AgentRecord(
                id="hr-agent",
                name="HR Agent",
                department="hr",
                description="test",
                created_by="test",
            )
        )
        db_session.commit()
        yield db_session
    engine.dispose()


def _set_policy_engine(monkeypatch, *, outcome="allow", error=None):
    class ScriptedPolicyEngine:
        def __init__(self, **kwargs):
            pass

        def load_policy(self, policy):
            pass

        def evaluate(self, agent_id, context, stage):
            assert stage == "pre_tool"
            if error is not None:
                raise error
            action = {
                "allow": "allow",
                "deny": "deny",
                "approval_required": "require_approval",
            }[outcome]
            return SimpleNamespace(
                action=action,
                allowed=outcome == "allow",
                reason="test policy decision",
                policy_name="test-policy",
                matched_rule="test-rule",
                approvers=["admin"] if outcome == "approval_required" else [],
            )

    monkeypatch.setattr(
        "enterprise_governance.governance.PolicyEngine", ScriptedPolicyEngine
    )


def _principal(
    subject="hr-workload",
    role="viewer",
    agent_ids=frozenset({"hr-agent"}),
):
    return Principal(subject=subject, role=role, agent_ids=agent_ids)


def _execute(
    session,
    operation,
    *,
    key="key-1",
    request_id="request-1",
    principal=None,
    action=None,
    context=None,
    agent_id="hr-agent",
):
    return GovernedActionExecutor().execute(
        session,
        agent_id=agent_id,
        action=action or {"type": "hr.read_employee", "attributes": {}},
        context=context or {},
        principal=principal or _principal(),
        idempotency_key=key,
        request_id=request_id,
        operation=operation,
    )


def _execution(session, key="key-1", principal="hr-workload", agent="hr-agent"):
    key_hash = hashlib.sha256(key.encode()).hexdigest()
    return session.scalar(
        select(ExecutionRecord).where(
            ExecutionRecord.principal_id == principal,
            ExecutionRecord.agent_id == agent,
            ExecutionRecord.idempotency_key_hash == key_hash,
        )
    )


def _file_database(path):
    engine = build_engine(f"sqlite:///{path}")
    Base.metadata.create_all(engine)
    factory = build_session_factory(engine)
    with factory() as session:
        session.add(
            AgentRecord(
                id="hr-agent",
                name="HR Agent",
                department="hr",
                description="test",
                created_by="test",
            )
        )
        session.commit()
    return engine, factory


def test_allow_is_persisted_before_callback_and_result_is_not_stored(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    callback_calls = []

    def operation():
        callback_calls.append("called")
        execution = _execution(session)
        assert execution.state == ExecutionState.RUNNING.value
        assert session.scalar(
            select(func.count()).select_from(DecisionRecord)
        ) == 1
        return {"sensitive": "transient result"}

    result = _execute(session, operation)

    assert result.state is ExecutionState.SUCCEEDED
    assert result.result == {"sensitive": "transient result"}
    assert result.replayed is False
    assert callback_calls == ["called"]
    record = _execution(session)
    assert record.decision_id is not None
    assert record.started_at is not None
    assert record.finished_at is not None
    assert not hasattr(record, "result")
    audit_events = set(session.scalars(
        select(AuditRecord.event_type).where(
            AuditRecord.resource_type == "governed_execution",
            AuditRecord.resource_id == record.id,
        )
    ).all())
    assert audit_events == {
        "execution.created",
        "execution.state_changed",
    }
    assert session.scalar(
        select(func.count()).select_from(AuditRecord).where(
            AuditRecord.resource_type == "governed_execution",
            AuditRecord.resource_id == record.id,
        )
    ) == 4


def test_same_key_same_payload_replays_state_without_second_callback(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    callback_calls = []
    first = _execute(session, lambda: callback_calls.append(1) or "result")
    second = _execute(
        session,
        lambda: callback_calls.append(2) or "must not run",
        request_id="request-2",
    )

    assert first.state is ExecutionState.SUCCEEDED
    assert first.result == "result"
    assert second.state is ExecutionState.SUCCEEDED
    assert second.result is None
    assert second.replayed is True
    assert callback_calls == [1]
    assert session.scalar(select(func.count()).select_from(ExecutionRecord)) == 1


def test_same_key_different_payload_is_conflict(session, monkeypatch):
    _set_policy_engine(monkeypatch)
    callback_calls = []
    _execute(session, lambda: callback_calls.append(1))

    with pytest.raises(APIError) as conflict:
        _execute(
            session,
            lambda: callback_calls.append(2),
            action={
                "type": "hr.read_employee",
                "attributes": {"employee_id": "different"},
            },
        )

    assert conflict.value.status_code == 409
    assert conflict.value.code == "idempotency_key_reused"
    assert callback_calls == [1]


def test_different_keys_and_different_principals_are_separate_scopes(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    calls = []
    first = _execute(session, lambda: calls.append("one"), key="one")
    second = _execute(session, lambda: calls.append("two"), key="two")
    other_principal = _execute(
        session,
        lambda: calls.append("other-principal"),
        principal=_principal(subject="another-workload"),
        key="one",
    )

    assert {first.state, second.state, other_principal.state} == {
        ExecutionState.SUCCEEDED
    }
    assert calls == ["one", "two", "other-principal"]
    assert session.scalar(select(func.count()).select_from(ExecutionRecord)) == 3


@pytest.mark.parametrize(
    ("outcome", "state", "status_code"),
    [
        ("deny", ExecutionState.DENIED, 403),
        ("approval_required", ExecutionState.APPROVAL_REQUIRED, 409),
    ],
)
def test_policy_rejection_is_persisted_and_never_calls_callback(
    session, monkeypatch, outcome, state, status_code
):
    _set_policy_engine(monkeypatch, outcome=outcome)
    calls = []

    with pytest.raises(GovernanceRejected) as rejected:
        _execute(session, lambda: calls.append("called"))

    assert rejected.value.status_code == status_code
    assert _execution(session).state == state.value
    assert _execution(session).decision_id is not None
    assert calls == []

    with pytest.raises(GovernanceRejected):
        _execute(session, lambda: calls.append("replayed"))
    assert calls == []


def test_policy_evaluation_failure_is_recorded_and_never_calls_callback(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch, error=RuntimeError("policy failure"))
    calls = []

    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("called"))

    assert failure.value.code == "governance_unavailable"
    assert _execution(session).state == ExecutionState.FAILED.value
    assert calls == []
    replay = _execute(session, lambda: calls.append("replayed"))
    assert replay.state is ExecutionState.FAILED
    assert calls == []


def test_real_governance_commit_failure_prevents_callback(session, monkeypatch):
    _set_policy_engine(monkeypatch)
    session.connection().exec_driver_sql(
        "CREATE TRIGGER fail_decision_insert BEFORE INSERT ON governance_decisions "
        "BEGIN SELECT RAISE(FAIL, 'injected database commit failure'); END"
    )
    session.commit()
    calls = []
    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("called"))

    assert failure.value.code == "execution_persistence_unavailable"
    session.connection().exec_driver_sql("DROP TRIGGER fail_decision_insert")
    session.commit()
    assert _execution(session).state == ExecutionState.FAILED.value
    assert session.scalar(select(func.count()).select_from(DecisionRecord)) == 0
    assert calls == []


def test_database_unavailable_before_claim_prevents_callback(session):
    engine = session.get_bind()
    engine.dispose()
    calls = []

    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("called"))

    assert failure.value.code == "execution_persistence_unavailable"
    assert calls == []


def test_commit_failure_before_claim_prevents_callback(session):
    session.connection().exec_driver_sql(
        "CREATE TRIGGER fail_execution_claim BEFORE INSERT ON governed_executions "
        "BEGIN SELECT RAISE(FAIL, 'injected claim write failure'); END"
    )
    session.commit()
    calls = []
    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("called"))

    assert failure.value.code == "execution_persistence_unavailable"
    session.connection().exec_driver_sql("DROP TRIGGER fail_execution_claim")
    session.commit()
    assert calls == []
    assert session.scalar(select(func.count()).select_from(ExecutionRecord)) == 0


def test_state_transition_persistence_failure_prevents_callback(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    session.connection().exec_driver_sql(
        "CREATE TRIGGER fail_authorization_transition "
        "BEFORE UPDATE ON governed_executions WHEN NEW.state = 'AUTHORIZED' "
        "BEGIN SELECT RAISE(FAIL, 'injected transition failure'); END"
    )
    session.commit()
    calls = []
    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("called"))

    assert failure.value.code == "execution_persistence_unavailable"
    session.connection().exec_driver_sql("DROP TRIGGER fail_authorization_transition")
    session.commit()
    assert _execution(session).state == ExecutionState.PENDING.value
    assert calls == []


def test_concurrent_workers_with_same_key_only_run_one_callback(
    tmp_path, monkeypatch
):
    _set_policy_engine(monkeypatch)
    engine, factory = _file_database(tmp_path / "concurrent.sqlite")
    callback_started = threading.Event()
    release_callback = threading.Event()
    callback_calls = []

    def first_worker():
        with factory() as session:
            return _execute(
                session,
                lambda: (
                    callback_calls.append("first"),
                    callback_started.set(),
                    release_callback.wait(timeout=5),
                    "first-result",
                )[-1],
            )

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(first_worker)
        assert callback_started.wait(timeout=5)
        with factory() as second_session:
            second = _execute(
                second_session,
                lambda: callback_calls.append("second"),
            )
        release_callback.set()
        first_result = first.result(timeout=5)

    engine.dispose()
    assert first_result.state is ExecutionState.SUCCEEDED
    assert second.state is ExecutionState.RUNNING
    assert second.replayed is True
    assert callback_calls == ["first"]


def test_callback_exception_becomes_unknown_and_is_not_replayed(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    calls = []

    with pytest.raises(APIError) as failure:
        _execute(
            session,
            lambda: (calls.append("called"), (_ for _ in ()).throw(RuntimeError()))[1],
        )

    assert failure.value.code == "execution_outcome_unknown"
    assert _execution(session).state == ExecutionState.UNKNOWN.value
    replay = _execute(session, lambda: calls.append("replayed"))
    assert replay.state is ExecutionState.UNKNOWN
    assert calls == ["called"]


def test_uncommitted_callback_session_writes_are_rolled_back(session, monkeypatch):
    _set_policy_engine(monkeypatch)

    def operation():
        session.add(
            AgentRecord(
                id="uncommitted-agent",
                name="Uncommitted Agent",
                department="hr",
                description="must not be committed by execution state persistence",
                created_by="test",
            )
        )
        return "callback returned"

    with pytest.raises(APIError) as failure:
        _execute(session, operation)

    assert failure.value.code == "execution_outcome_unknown"
    assert _execution(session).state == ExecutionState.UNKNOWN.value
    assert session.get(AgentRecord, "uncommitted-agent") is None


def test_callback_success_then_state_commit_failure_becomes_unknown_after_recovery(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    session.connection().exec_driver_sql(
        "CREATE TRIGGER fail_succeeded_transition "
        "BEFORE UPDATE ON governed_executions WHEN NEW.state = 'SUCCEEDED' "
        "BEGIN SELECT RAISE(FAIL, 'injected final state write failure'); END"
    )
    session.commit()
    calls = []
    with pytest.raises(APIError) as failure:
        _execute(session, lambda: calls.append("side-effect") or "result")

    assert failure.value.code == "execution_outcome_unconfirmed"
    assert calls == ["side-effect"]
    session.connection().exec_driver_sql("DROP TRIGGER fail_succeeded_transition")
    session.commit()
    assert _execution(session).state == ExecutionState.RUNNING.value

    recovered = GovernedActionExecutor().recover_stale(
        session, stale_before=datetime.now(timezone.utc) + timedelta(seconds=1)
    )
    assert [item.state for item in recovered] == [ExecutionState.UNKNOWN]
    replay = _execute(session, lambda: calls.append("must-not-run"))
    assert replay.state is ExecutionState.UNKNOWN
    assert calls == ["side-effect"]


def test_ambiguous_commit_after_callback_does_not_repeat_side_effect(
    tmp_path, monkeypatch
):
    _set_policy_engine(monkeypatch)
    engine, factory = _file_database(tmp_path / "ambiguous.sqlite")
    callback_calls = []
    execution_id = None

    def fail_after_durable_success(committing_session):
        nonlocal execution_id
        with engine.connect() as connection:
            succeeded = connection.scalar(
                select(ExecutionRecord.id).where(
                    ExecutionRecord.state == ExecutionState.SUCCEEDED.value
                )
            )
        if succeeded is not None:
            execution_id = succeeded
            raise SQLAlchemyError("commit acknowledgement lost after durable commit")

    event.listen(Session, "after_commit", fail_after_durable_success)
    try:
        with factory() as session:
            with pytest.raises(APIError) as failure:
                _execute(
                    session,
                    lambda: callback_calls.append("called") or "result",
                )
        assert failure.value.code == "execution_outcome_unconfirmed"
    finally:
        event.remove(Session, "after_commit", fail_after_durable_success)

    assert execution_id is not None
    assert callback_calls == ["called"]
    with factory() as retry_session:
        replay = _execute(
            retry_session,
            lambda: callback_calls.append("must-not-run"),
        )
    engine.dispose()
    assert replay.state is ExecutionState.SUCCEEDED
    assert replay.result is None
    assert callback_calls == ["called"]


def test_recovery_marks_interrupted_running_unknown_and_reconciliation_is_audited(
    session, monkeypatch
):
    _set_policy_engine(monkeypatch)
    with pytest.raises(SystemExit):
        _execute(session, lambda: (_ for _ in ()).throw(SystemExit()))

    record = _execution(session)
    assert record.state == ExecutionState.RUNNING.value
    recovered = GovernedActionExecutor().recover_stale(
        session, stale_before=datetime.now(timezone.utc) + timedelta(seconds=1)
    )
    assert recovered[0].state is ExecutionState.UNKNOWN

    with pytest.raises(APIError) as denied:
        GovernedActionExecutor().reconcile_unknown(
            session,
            execution_id=record.id,
            principal=_principal(role="viewer"),
            resolution=ExecutionState.FAILED,
            evidence="operator confirmed no side effect occurred",
        )
    assert denied.value.status_code == 403

    reconciled = GovernedActionExecutor().reconcile_unknown(
        session,
        execution_id=record.id,
        principal=_principal(subject="admin-1", role="admin"),
        resolution=ExecutionState.FAILED,
        evidence="operator confirmed no side effect occurred",
    )
    assert reconciled.state is ExecutionState.FAILED
    event_row = session.scalar(
        select(AuditRecord).where(
            AuditRecord.event_type == "execution.state_changed",
            AuditRecord.resource_id == record.id,
            AuditRecord.metadata_json["resolution"].as_string() == "FAILED",
        )
    )
    assert event_row is not None
    assert "evidence_digest" in event_row.metadata_json
    assert "operator confirmed" not in repr(event_row.metadata_json)


def test_unknown_recovery_is_never_automatically_replayed(session, monkeypatch):
    _set_policy_engine(monkeypatch)
    calls = []
    with pytest.raises(SystemExit):
        _execute(session, lambda: (calls.append("called"), (_ for _ in ()).throw(SystemExit()))[1])

    executor = GovernedActionExecutor()
    executor.recover_stale(
        session, stale_before=datetime.now(timezone.utc) + timedelta(seconds=1)
    )
    replay = _execute(session, lambda: calls.append("replayed"))

    assert replay.state is ExecutionState.UNKNOWN
    assert calls == ["called"]


def test_invalid_state_transition_is_rejected_without_database_write(session):
    executor = GovernedActionExecutor()
    with pytest.raises(APIError) as failure:
        executor._transition(
            session,
            execution_id="not-created",
            expected=ExecutionState.PENDING,
            target=ExecutionState.SUCCEEDED,
            actor="tester",
        )
    assert failure.value.code == "invalid_execution_transition"


@pytest.mark.parametrize(
    ("key", "request_id", "code"),
    [
        ("", "request-1", "invalid_idempotency_key"),
        ("key-1", "x" * 37, "invalid_execution_request_id"),
    ],
)
def test_invalid_key_or_correlation_fails_before_claim(
    session, monkeypatch, key, request_id, code
):
    _set_policy_engine(monkeypatch)
    calls = []
    with pytest.raises(APIError) as failure:
        _execute(
            session,
            lambda: calls.append("called"),
            key=key,
            request_id=request_id,
        )
    assert failure.value.code == code
    assert session.scalar(select(func.count()).select_from(ExecutionRecord)) == 0
    assert calls == []


def test_database_scope_is_agent_specific(session, monkeypatch):
    _set_policy_engine(monkeypatch)
    session.add(
        AgentRecord(
            id="finance-agent",
            name="Finance Agent",
            department="finance",
            description="test",
            created_by="test",
        )
    )
    session.commit()
    calls = []

    _execute(session, lambda: calls.append("hr"), key="same")
    finance = _execute(
        session,
        lambda: calls.append("finance"),
        key="same",
        agent_id="finance-agent",
        principal=_principal(
            agent_ids=frozenset({"hr-agent", "finance-agent"})
        ),
        action={"type": "finance.view_balance", "attributes": {}},
    )

    assert finance.state is ExecutionState.SUCCEEDED
    assert calls == ["hr", "finance"]


def test_unmapped_principal_cannot_create_an_execution_claim(session, monkeypatch):
    _set_policy_engine(monkeypatch)
    calls = []

    with pytest.raises(APIError) as denied:
        _execute(
            session,
            lambda: calls.append("called"),
            principal=_principal(agent_ids=frozenset({"finance-agent"})),
        )

    assert denied.value.status_code == 403
    assert denied.value.code == "agent_access_denied"
    assert session.scalar(select(func.count()).select_from(ExecutionRecord)) == 0
    assert calls == []


def test_execution_schema_compiles_for_postgresql_dialect():
    dialect = postgresql.dialect()
    table_sql = str(CreateTable(ExecutionRecord.__table__).compile(dialect=dialect))
    index_sql = [
        str(CreateIndex(index).compile(dialect=dialect))
        for index in ExecutionRecord.__table__.indexes
    ]

    assert "uq_execution_idempotency_scope" in table_sql
    assert "ck_governed_executions_state" in table_sql
    assert any("ix_governed_executions_state_updated" in sql for sql in index_sql)

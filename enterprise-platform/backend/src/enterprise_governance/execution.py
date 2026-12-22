# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.
"""Durable idempotency and fail-closed execution lifecycle."""

from __future__ import annotations

import hashlib
import json
import logging
import re
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import Any, Callable, Generic, TypeVar

from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from .auth import Principal, authorize_agent
from .database import (
    AgentRecord,
    ApprovalRecord,
    AuditRecord,
    DecisionRecord,
    ExecutionRecord,
    new_id,
    utcnow,
)
from .errors import APIError, GovernanceUnavailable
from .governance import GovernanceService
from .schemas import GovernanceDecisionData, GovernanceEvaluate

Result = TypeVar("Result")
logger = logging.getLogger(__name__)
_IDEMPOTENCY_KEY = re.compile(r"^[A-Za-z0-9._:-]{1,255}$")
_REQUEST_ID = re.compile(r"^[A-Za-z0-9._:-]{1,36}$")


class ExecutionState(StrEnum):
    PENDING = "PENDING"
    AUTHORIZED = "AUTHORIZED"
    RUNNING = "RUNNING"
    SUCCEEDED = "SUCCEEDED"
    FAILED = "FAILED"
    UNKNOWN = "UNKNOWN"
    DENIED = "DENIED"
    APPROVAL_REQUIRED = "APPROVAL_REQUIRED"


_ALLOWED_TRANSITIONS = {
    ExecutionState.PENDING: {
        ExecutionState.AUTHORIZED,
        ExecutionState.FAILED,
        ExecutionState.DENIED,
        ExecutionState.APPROVAL_REQUIRED,
    },
    ExecutionState.AUTHORIZED: {ExecutionState.RUNNING, ExecutionState.FAILED},
    ExecutionState.RUNNING: {ExecutionState.SUCCEEDED, ExecutionState.UNKNOWN},
    ExecutionState.UNKNOWN: {ExecutionState.SUCCEEDED, ExecutionState.FAILED},
}
_TERMINAL_STATES = {
    ExecutionState.SUCCEEDED,
    ExecutionState.FAILED,
    ExecutionState.DENIED,
    ExecutionState.APPROVAL_REQUIRED,
}


@dataclass(frozen=True)
class ExecutionOutcome(Generic[Result]):
    execution_id: str
    state: ExecutionState
    decision_id: str | None
    replayed: bool
    result: Result | None = None


class GovernanceRejected(APIError):
    """Structured rejection raised when governance does not explicitly allow."""

    def __init__(
        self, decision: GovernanceDecisionData, *, execution_id: str | None = None
    ) -> None:
        status_code = 403 if decision.outcome == "deny" else 409
        code = (
            "governance_denied"
            if decision.outcome == "deny"
            else "approval_required"
        )
        message = (
            "Governance denied the protected operation"
            if decision.outcome == "deny"
            else "The protected operation requires approval and was not executed"
        )
        details: dict[str, Any] = {
            "decision_id": decision.decision_id,
            "outcome": decision.outcome,
        }
        if execution_id is not None:
            details["execution_id"] = execution_id
        super().__init__(
            status_code,
            code,
            message,
            details,
        )
        self.decision = decision
        self.execution_id = execution_id


class GovernedActionExecutor:
    """Run a callback only after a durable, exclusive pre-tool execution claim."""

    def __init__(self) -> None:
        self._governance = GovernanceService()

    def execute(
        self,
        session: Session,
        *,
        agent_id: str,
        action: dict[str, Any],
        context: dict[str, Any],
        principal: Principal,
        idempotency_key: str,
        request_id: str,
        operation: Callable[[], Result],
        service: str | None = None,
    ) -> ExecutionOutcome[Result]:
        if session.new or session.dirty or session.deleted:
            raise APIError(
                409,
                "execution_session_not_clean",
                "Use a dedicated session with no pending writes for governed execution",
            )
        if not callable(operation):
            raise APIError(
                422,
                "invalid_execution_callback",
                "A callable protected operation is required",
            )
        if service is not None and not isinstance(service, str):
            raise APIError(
                422,
                "invalid_execution_service",
                "The service identity must be a string",
            )
        if not isinstance(idempotency_key, str) or not _IDEMPOTENCY_KEY.fullmatch(
            idempotency_key
        ):
            raise APIError(
                422,
                "invalid_idempotency_key",
                "An idempotency key of 1 to 255 permitted characters is required",
            )
        if not isinstance(request_id, str) or not _REQUEST_ID.fullmatch(request_id):
            raise APIError(
                422,
                "invalid_execution_request_id",
                "The execution correlation ID must contain 1 to 36 permitted characters",
            )

        try:
            request = GovernanceEvaluate(
                agent_id=agent_id,
                action=action,
                context=context,
                stage="pre_tool",
            )
        except ValidationError as exc:
            raise APIError(
                422,
                "invalid_governance_request",
                "The governance request is invalid",
            ) from exc

        try:
            agent = session.get(AgentRecord, request.agent_id)
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("agent lookup", None) from exc
        if agent is None or not agent.enabled:
            raise APIError(404, "agent_not_found", "Enabled agent was not found")
        authorize_agent(principal, agent.id)

        fingerprint = _payload_fingerprint(
            action=request.action.model_dump(mode="json"),
            context=request.context,
            service=service,
            department=agent.department,
            principal_role=principal.role,
        )
        key_hash = hashlib.sha256(idempotency_key.encode("utf-8")).hexdigest()
        execution, claimed = self._claim(
            session,
            principal=principal,
            agent=agent,
            action_type=request.action.type,
            key_hash=key_hash,
            fingerprint=fingerprint,
            request_id=request_id,
        )
        if not claimed:
            if execution.payload_fingerprint != fingerprint:
                raise APIError(
                    409,
                    "idempotency_key_reused",
                    "The idempotency key was already used for a different action payload",
                    {"execution_id": execution.id},
                )
            return self._replay(session, execution)

        try:
            payload = self._governance.evaluate(
                session,
                agent=agent,
                action=request.action.model_dump(mode="json"),
                context=request.context,
                stage="pre_tool",
                service=service,
                principal=principal,
                request_id=request_id,
            )
            decision = GovernanceDecisionData.model_validate(payload)
        except Exception as exc:
            decision_id = (
                exc.decision_id if isinstance(exc, GovernanceUnavailable) else None
            )
            self._mark_pre_execution_failure(
                session,
                execution,
                decision_id=decision_id,
                failure_code=_failure_code(exc),
                cause=exc,
            )
            if isinstance(exc, GovernanceUnavailable):
                raise APIError(
                    503,
                    "governance_unavailable",
                    "Governance could not produce a decision; execution was not started",
                    {"execution_id": execution.id, "decision_id": exc.decision_id},
                ) from exc
            if isinstance(exc, APIError):
                raise
            if isinstance(exc, SQLAlchemyError):
                raise self._persistence_error("governance evaluation", execution.id) from exc
            logger.error(
                "Governed execution was not started after evaluation failure (%s)",
                type(exc).__name__,
            )
            raise APIError(
                503,
                "governance_unavailable",
                "Governance could not produce a decision; execution was not started",
                {"execution_id": execution.id},
            ) from exc

        if decision.outcome != "allow":
            state = (
                ExecutionState.DENIED
                if decision.outcome == "deny"
                else ExecutionState.APPROVAL_REQUIRED
            )
            self._transition(
                session,
                execution_id=execution.id,
                expected=ExecutionState.PENDING,
                target=state,
                actor=principal.subject,
                decision_id=decision.decision_id,
            )
            raise GovernanceRejected(decision, execution_id=execution.id)

        self._transition(
            session,
            execution_id=execution.id,
            expected=ExecutionState.PENDING,
            target=ExecutionState.AUTHORIZED,
            actor=principal.subject,
            decision_id=decision.decision_id,
        )
        self._transition(
            session,
            execution_id=execution.id,
            expected=ExecutionState.AUTHORIZED,
            target=ExecutionState.RUNNING,
            actor=principal.subject,
        )

        try:
            result = operation()
        except Exception as exc:
            logger.error(
                "Governed callback raised; external outcome is unknown (%s)",
                type(exc).__name__,
            )
            self._mark_callback_unknown(
                session,
                execution_id=execution.id,
                actor=principal.subject,
                failure_code="callback_exception",
            )
            raise APIError(
                503,
                "execution_outcome_unknown",
                "The callback failed; its external side effect may have occurred",
                {"execution_id": execution.id, "state": "UNKNOWN"},
            ) from exc

        if session.new or session.dirty or session.deleted:
            self._mark_callback_unknown(
                session,
                execution_id=execution.id,
                actor=principal.subject,
                failure_code="callback_session_writes",
            )
            raise APIError(
                503,
                "execution_outcome_unknown",
                "The callback left uncommitted writes in the governance session; those writes were rolled back",
                {"execution_id": execution.id, "state": "UNKNOWN"},
            )

        try:
            self._transition(
                session,
                execution_id=execution.id,
                expected=ExecutionState.RUNNING,
                target=ExecutionState.SUCCEEDED,
                actor=principal.subject,
            )
        except APIError as exc:
            raise APIError(
                503,
                "execution_outcome_unconfirmed",
                "The callback returned, but its final state could not be confirmed; do not retry this key",
                {"execution_id": execution.id},
            ) from exc

        return ExecutionOutcome(
            execution_id=execution.id,
            state=ExecutionState.SUCCEEDED,
            decision_id=decision.decision_id,
            replayed=False,
            result=result,
        )

    def recover_stale(
        self,
        session: Session,
        *,
        stale_before: datetime,
        limit: int = 100,
    ) -> list[ExecutionOutcome[None]]:
        if (
            not isinstance(stale_before, datetime)
            or stale_before.tzinfo is None
            or stale_before.utcoffset() is None
        ):
            raise ValueError("stale_before must be timezone-aware")
        if not 1 <= limit <= 1000:
            raise ValueError("limit must be between 1 and 1000")
        try:
            stale = session.scalars(
                select(ExecutionRecord)
                .where(
                    ExecutionRecord.state.in_(
                        [
                            ExecutionState.PENDING.value,
                            ExecutionState.AUTHORIZED.value,
                            ExecutionState.RUNNING.value,
                        ]
                    ),
                    ExecutionRecord.updated_at < stale_before,
                )
                .order_by(ExecutionRecord.updated_at, ExecutionRecord.id)
                .limit(limit)
            ).all()
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("stale execution scan", None) from exc

        recovered: list[ExecutionOutcome[None]] = []
        for record in stale:
            previous = ExecutionState(record.state)
            target = (
                ExecutionState.UNKNOWN
                if previous is ExecutionState.RUNNING
                else ExecutionState.FAILED
            )
            try:
                self._transition(
                    session,
                    execution_id=record.id,
                    expected=previous,
                    target=target,
                    actor="system:execution-recovery",
                    failure_code=(
                        "worker_interrupted"
                        if target is ExecutionState.UNKNOWN
                        else "stale_before_execution"
                    ),
                )
            except APIError as exc:
                if exc.code == "execution_state_conflict":
                    continue
                raise
            recovered.append(
                ExecutionOutcome(
                    execution_id=record.id,
                    state=target,
                    decision_id=record.decision_id,
                    replayed=True,
                )
            )
        return recovered

    def reconcile_unknown(
        self,
        session: Session,
        *,
        execution_id: str,
        principal: Principal,
        resolution: ExecutionState,
        evidence: str,
    ) -> ExecutionOutcome[None]:
        if principal.role != "admin":
            raise APIError(403, "admin_required", "Administrator role is required")
        try:
            resolution = ExecutionState(resolution)
        except (TypeError, ValueError) as exc:
            raise APIError(
                422,
                "invalid_execution_resolution",
                "UNKNOWN executions can only be reconciled as SUCCEEDED or FAILED",
            ) from exc
        if resolution not in {ExecutionState.SUCCEEDED, ExecutionState.FAILED}:
            raise APIError(
                422,
                "invalid_execution_resolution",
                "UNKNOWN executions can only be reconciled as SUCCEEDED or FAILED",
            )
        if (
            not isinstance(evidence, str)
            or not evidence.strip()
            or len(evidence) > 4096
        ):
            raise APIError(
                422,
                "invalid_execution_evidence",
                "Reconciliation requires 1 to 4096 characters of evidence",
            )
        self._transition(
            session,
            execution_id=execution_id,
            expected=ExecutionState.UNKNOWN,
            target=resolution,
            actor=principal.subject,
            failure_code="operator_reconciled_failed"
            if resolution is ExecutionState.FAILED
            else None,
            audit_metadata={
                "evidence_digest": hashlib.sha256(
                    evidence.encode("utf-8")
                ).hexdigest(),
                "resolution": resolution.value,
            },
        )
        record = self._load_execution(session, execution_id)
        return ExecutionOutcome(
            execution_id=record.id,
            state=resolution,
            decision_id=record.decision_id,
            replayed=True,
        )

    def _claim(
        self,
        session: Session,
        *,
        principal: Principal,
        agent: AgentRecord,
        action_type: str,
        key_hash: str,
        fingerprint: str,
        request_id: str,
    ) -> tuple[ExecutionRecord, bool]:
        now = utcnow()
        record = ExecutionRecord(
            id=new_id(),
            principal_id=principal.subject,
            agent_id=agent.id,
            idempotency_key_hash=key_hash,
            payload_fingerprint=fingerprint,
            action_type=action_type,
            state=ExecutionState.PENDING.value,
            request_id=request_id,
            created_at=now,
            updated_at=now,
        )
        session.add(record)
        session.add(
            _execution_audit(
                record,
                actor=principal.subject,
                event_type="execution.created",
                previous_state=None,
                next_state=ExecutionState.PENDING,
                metadata={},
            )
        )
        try:
            session.commit()
            return record, True
        except IntegrityError as exc:
            self._rollback(session)
            try:
                existing = session.scalar(
                    select(ExecutionRecord).where(
                        ExecutionRecord.principal_id == principal.subject,
                        ExecutionRecord.agent_id == agent.id,
                        ExecutionRecord.idempotency_key_hash == key_hash,
                    )
                )
            except SQLAlchemyError as lookup_error:
                self._rollback(session)
                raise self._persistence_error("idempotency lookup", None) from lookup_error
            if existing is not None:
                return existing, False
            raise self._persistence_error("execution claim", None) from exc
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("execution claim", record.id) from exc

    def _replay(
        self, session: Session, execution: ExecutionRecord
    ) -> ExecutionOutcome[Result]:
        state = ExecutionState(execution.state)
        if state in {ExecutionState.DENIED, ExecutionState.APPROVAL_REQUIRED}:
            decision = self._load_decision(session, execution.decision_id)
            raise GovernanceRejected(decision, execution_id=execution.id)
        return ExecutionOutcome(
            execution_id=execution.id,
            state=state,
            decision_id=execution.decision_id,
            replayed=True,
        )

    def _mark_pre_execution_failure(
        self,
        session: Session,
        execution: ExecutionRecord,
        *,
        decision_id: str | None,
        failure_code: str,
        cause: Exception,
    ) -> None:
        if not self._rollback(session):
            raise APIError(
                503,
                "execution_state_persistence_failed",
                "Execution did not start and its failure state could not be confirmed",
                {"execution_id": execution.id},
            ) from cause
        try:
            self._transition(
                session,
                execution_id=execution.id,
                expected=ExecutionState.PENDING,
                target=ExecutionState.FAILED,
                actor=execution.principal_id,
                decision_id=decision_id,
                failure_code=failure_code,
            )
        except APIError as exc:
            raise APIError(
                503,
                "execution_state_persistence_failed",
                "Execution did not start and its failure state could not be confirmed",
                {"execution_id": execution.id},
            ) from exc
        logger.error(
            "Execution %s failed before callback (%s)",
            execution.id,
            type(cause).__name__,
        )

    def _mark_callback_unknown(
        self,
        session: Session,
        *,
        execution_id: str,
        actor: str,
        failure_code: str,
    ) -> None:
        if not self._rollback(session):
            raise APIError(
                503,
                "execution_outcome_unknown",
                "The callback outcome is unknown and could not be durably recorded; do not retry this key",
                {"execution_id": execution_id, "state": "RUNNING_OR_UNKNOWN"},
            )
        try:
            self._transition(
                session,
                execution_id=execution_id,
                expected=ExecutionState.RUNNING,
                target=ExecutionState.UNKNOWN,
                actor=actor,
                failure_code=failure_code,
            )
        except APIError as state_error:
            raise APIError(
                503,
                "execution_outcome_unknown",
                "The callback outcome is unknown and could not be durably recorded; do not retry this key",
                {"execution_id": execution_id, "state": "RUNNING_OR_UNKNOWN"},
            ) from state_error

    def _transition(
        self,
        session: Session,
        *,
        execution_id: str,
        expected: ExecutionState,
        target: ExecutionState,
        actor: str,
        decision_id: str | None = None,
        failure_code: str | None = None,
        audit_metadata: dict[str, Any] | None = None,
    ) -> None:
        if target not in _ALLOWED_TRANSITIONS.get(expected, set()):
            raise APIError(
                409,
                "invalid_execution_transition",
                f"Execution cannot transition from {expected.value} to {target.value}",
            )
        try:
            record = session.get(ExecutionRecord, execution_id)
            if record is None:
                raise APIError(
                    404, "execution_not_found", "Execution record was not found"
                )
            now = utcnow()
            values: dict[str, Any] = {
                "state": target.value,
                "updated_at": now,
            }
            if decision_id is not None:
                values["decision_id"] = decision_id
            if failure_code is not None:
                values["failure_code"] = failure_code
            if target is ExecutionState.RUNNING:
                values["started_at"] = now
            if target in _TERMINAL_STATES or target is ExecutionState.UNKNOWN:
                values["finished_at"] = now
            result = session.execute(
                update(ExecutionRecord)
                .where(
                    ExecutionRecord.id == execution_id,
                    ExecutionRecord.state == expected.value,
                )
                .values(**values)
                .execution_options(synchronize_session=False)
            )
            if result.rowcount != 1:
                self._rollback(session)
                raise APIError(
                    409,
                    "execution_state_conflict",
                    "Execution state changed concurrently; no callback was started by this transition",
                    {"execution_id": execution_id},
                )
            session.add(
                _execution_audit(
                    record,
                    actor=actor,
                    event_type="execution.state_changed",
                    previous_state=expected,
                    next_state=target,
                    metadata={
                        "decision_id": decision_id or record.decision_id,
                        "failure_code": failure_code,
                        **(audit_metadata or {}),
                    },
                )
            )
            session.commit()
            session.expire(record)
        except APIError:
            raise
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("execution state transition", execution_id) from exc

    def _load_execution(self, session: Session, execution_id: str) -> ExecutionRecord:
        try:
            record = session.get(ExecutionRecord, execution_id)
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("execution lookup", execution_id) from exc
        if record is None:
            raise APIError(404, "execution_not_found", "Execution record was not found")
        return record

    def _load_decision(
        self, session: Session, decision_id: str | None
    ) -> GovernanceDecisionData:
        if decision_id is None:
            raise APIError(
                503,
                "execution_decision_missing",
                "The stored rejection is missing its policy decision",
            )
        try:
            record = session.get(DecisionRecord, decision_id)
            approval_id = session.scalar(
                select(ApprovalRecord.id).where(
                    ApprovalRecord.decision_id == decision_id
                )
            )
        except SQLAlchemyError as exc:
            self._rollback(session)
            raise self._persistence_error("decision replay lookup", None) from exc
        if record is None:
            raise APIError(
                503,
                "execution_decision_missing",
                "The stored rejection is missing its policy decision",
            )
        return GovernanceDecisionData(
            decision_id=record.id,
            agent_id=record.agent_id,
            action_type=record.action_type,
            outcome=record.outcome,
            policy_name=record.policy_name,
            matched_rule=record.matched_rule,
            reason=record.reason,
            risk_level=record.risk_level,
            request_digest=record.request_digest,
            approval_request_id=approval_id,
            created_at=record.created_at.isoformat(),
        )

    @staticmethod
    def _rollback(session: Session) -> bool:
        try:
            session.rollback()
            return True
        except SQLAlchemyError:
            logger.exception("Could not roll back failed execution transaction")
            return False

    @staticmethod
    def _persistence_error(operation: str, execution_id: str | None) -> APIError:
        details = {"operation": operation}
        if execution_id is not None:
            details["execution_id"] = execution_id
        return APIError(
            503,
            "execution_persistence_unavailable",
            "Execution state could not be durably confirmed; do not retry this idempotency key",
            details,
        )


def _payload_fingerprint(
    *,
    action: dict[str, Any],
    context: dict[str, Any],
    service: str | None,
    department: str,
    principal_role: str,
) -> str:
    payload = {
        "action": action,
        "context": context,
        "department": department,
        "principal_role": principal_role,
        "service": service,
        "stage": "pre_tool",
    }
    encoded = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _failure_code(error: Exception) -> str:
    if isinstance(error, GovernanceUnavailable):
        return "governance_unavailable"
    if isinstance(error, SQLAlchemyError):
        return "persistence_error"
    if isinstance(error, ValidationError):
        return "invalid_governance_decision"
    return "evaluation_error"


def _execution_audit(
    record: ExecutionRecord,
    *,
    actor: str,
    event_type: str,
    previous_state: ExecutionState | None,
    next_state: ExecutionState,
    metadata: dict[str, Any],
) -> AuditRecord:
    return AuditRecord(
        event_type=event_type,
        actor=actor,
        resource_type="governed_execution",
        resource_id=record.id,
        request_id=record.request_id,
        metadata_json={
            "execution_id": record.id,
            "agent_id": record.agent_id,
            "action_type": record.action_type,
            "previous_state": (
                previous_state.value if previous_state is not None else None
            ),
            "next_state": next_state.value,
            "decision_id": record.decision_id,
            **metadata,
        },
    )

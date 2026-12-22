# Governed execution lifecycle

## Scope and host status

The Enterprise Governance REST API returns policy decisions; it does not run
agent tools. `GovernedActionExecutor` is a reusable synchronous host boundary,
not an API endpoint or an integrated agent host. The repository's Rust
MCP/OpenAI/Rig adapters use local ACS `AgentControl`; they are not connected to
this backend's principal, SQLAlchemy session, or execution records. External
agents remain unprotected by this backend until their real side-effect path
uses the interface below.

The executor requires a dedicated SQLAlchemy session with no pending writes,
an authenticated `Principal`, an explicit idempotency key, a correlation ID
of at most 36 permitted characters, and the callback that performs the
side-effect. The principal must come from the trusted authentication layer.
The callback must not be reachable through another ungoverned path.
The callback must use its own application transaction/session for database
side-effects; uncommitted ORM writes left in the governance session are rolled
back and the outcome is recorded as `UNKNOWN`.

```python
outcome = GovernedActionExecutor().execute(
    session,
    agent_id="finance-agent",
    action={"type": "finance.view_balance", "attributes": {}},
    context={"case_id": "CASE-1042"},
    principal=principal,
    idempotency_key=trusted_tool_call_id,
    request_id=request_id,
    operation=lambda: protected_tool.invoke({"case_id": "CASE-1042"}),
)
```

The method is synchronous. Async hosts must integrate it without blocking
their event loop or bypassing the boundary. The executor does not expose a
public API route and does not execute approved actions.

## Durable identity and idempotency

`governed_executions` is separate from policy decisions and audit records. A
database uniqueness constraint scopes the SHA-256 hash of the idempotency key
to `(principal subject, agent ID)`. The raw key is not stored. The record also
stores a canonical SHA-256 fingerprint of the action, business context, service,
agent department, principal role, and `pre_tool` stage; raw action arguments
and business context are not copied into the execution record.

- Same principal, agent, key, and fingerprint: return the persisted execution
  state; never start another callback. Persisted `DENIED` and
  `APPROVAL_REQUIRED` states reproduce their structured governance rejection.
- Same principal, agent, and key but a different fingerprint: return HTTP 409
  `idempotency_key_reused`.
- Different principal, agent, or key: a distinct execution scope.
- `request_id` is correlation metadata only and is never used as the key.
- Only the first successful call receives the callback's in-memory result.
  Replays return the persisted state and no result. Raw callback results are not
  persisted because they may contain sensitive data.

The unique insert is the cross-worker claim. The claim and each state change
are committed before the next phase; no in-process lock is relied on. This
provides at-most-one callback start per scoped key when all workers use the same
database and this executor. It does not provide exactly-once side effects,
durable result replay, or protection against callbacks that retry internally.

## States and legal transitions

| From | To | Meaning |
|---|---|---|
| `PENDING` | `AUTHORIZED` | A persisted policy decision explicitly allowed the action. |
| `PENDING` | `DENIED` | Policy denied the action. |
| `PENDING` | `APPROVAL_REQUIRED` | Approval is required; the action is not run. |
| `PENDING` | `FAILED` | Governance failed or the claim was stale before execution. |
| `AUTHORIZED` | `RUNNING` | The durable pre-side-effect claim succeeded. |
| `AUTHORIZED` | `FAILED` | The worker was interrupted before entering `RUNNING`. |
| `RUNNING` | `SUCCEEDED` | The callback returned and the final state commit was confirmed. |
| `RUNNING` | `UNKNOWN` | The callback raised, was interrupted, or its outcome could not be confirmed. |
| `UNKNOWN` | `SUCCEEDED` or `FAILED` | An administrator reconciled the outcome with evidence. |

The executor checks this transition graph and uses conditional database updates
against the expected prior state. Execution transition audit events are written
in the same transaction as the state update. Unknown states are never
automatically replayed.

## Transaction and failure semantics

1. Validate the request and authorize the principal for the enabled agent.
2. Insert and commit the unique `PENDING` execution claim and its audit event.
   A database failure or ambiguous claim commit prevents callback invocation.
3. Evaluate governance. The existing governance service commits its decision
   and audit record before returning.
4. Persist `AUTHORIZED`, then persist `RUNNING`. The callback is reached only
   after the `RUNNING` transaction returns successfully.
5. On callback return, persist `SUCCEEDED`; return its result in memory only.
   If this commit cannot be confirmed, return an error with the execution ID.
   The external operation may already have succeeded.

There is no transaction spanning the database and an external side effect. A
callback exception is conservatively recorded as `UNKNOWN`, since it may have
partially completed the side effect. If writing `UNKNOWN` also fails, the
record remains `RUNNING` until recovery. A process interruption after `RUNNING`
has the same uncertainty.

`recover_stale(session, stale_before=...)` is an explicit recovery operation,
not a background scheduler. It marks stale `PENDING`/`AUTHORIZED` records
`FAILED` (the callback was not entered) and stale `RUNNING` records `UNKNOWN`.
Choose the cutoff beyond the host's maximum operation duration; do not reconcile
a `RUNNING` record while its worker may still be active. Recovery does not
replay actions.

Only an administrator can use `reconcile_unknown`. It accepts a resolution and
evidence, stores the evidence digest (not the raw evidence), and audits the
transition. Reconciliation is an operator assertion, not automatic discovery
of an external side effect. A `FAILED` or `UNKNOWN` key is not retried. After
independently establishing that no side effect occurred, a host may initiate a
new intent with a new idempotency key.

## Storage, rollout, and limitations

The backend currently creates missing tables with SQLAlchemy
`Base.metadata.create_all`; it has no migration framework. This adds a new
execution table and does not alter existing tables. Deployments must ensure the
database identity can create that table before enabling host use. The execution
correlation ID is limited to 36 characters to match the existing audit model.

Tests exercise the actual SQLite persistence path, including injected failures
before and after commits. SQLite results do not establish PostgreSQL runtime or
locking behavior. No live PostgreSQL service was available for verification.
The executor is not integrated into a real application host, and no frontend
execution capability is available.

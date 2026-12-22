# Enterprise Governance Backend

This directory contains the backend API only. The separately developed frontend
integrates with the versioned REST API and its generated OpenAPI contract at
`/docs` and `/openapi.json`.

## Run locally

From this directory, install the package with its test dependencies and create a
local environment file:

```bash
python -m pip install -e ".[test]"
cp .env.example .env
```

Replace the example bearer tokens before exposing the service. Start the API
with:

```bash
uvicorn enterprise_governance.api:app --app-dir src --reload
```

The default database is SQLite for local development. Set `DATABASE_URL` to a
SQLAlchemy PostgreSQL URL, for example
`postgresql+psycopg://user:password@db-host:5432/enterprise_governance`, for
PostgreSQL deployments. The ORM uses PostgreSQL-compatible JSON, string,
boolean, and timestamp columns.

The API validates `policies/manifest.yaml` at startup against the canonical
ACS schema in `policy-engine/spec/schema/manifest.schema.json`. AGT execution
policies use the installed `agentmesh.governance.policy.Policy` contract and
are loaded from `policies/enterprise-governance.yaml` at first startup.
Evaluation and approval decisions are executed by AGT's `PolicyEngine` with a
deny-overrides conflict strategy. If evaluation fails, the request is denied
and a failed-evaluation record is persisted.

Run the backend tests with:

```bash
pytest
```

## Authentication and authorization

Protected endpoints require an `Authorization: Bearer <token>` header. Tokens
are mapped to a subject and role by the `AGT_API_TOKENS` JSON environment
setting. Each token may also declare an explicit `agent_ids` array. A missing
array grants no workload-agent access. Both `viewer` and `admin` tokens need an
explicit mapping before they can request a governance evaluation; the `admin`
role does not imply permission to impersonate every agent. Unknown identity
fields, invalid IDs, and duplicate IDs make configuration fail at startup.
`viewer` credentials can read agent and policy records and request governance
evaluations for mapped agents. `admin` credentials can create agents and
policies, validate policy documents, decide approvals, and read activity,
audit, and analytics data. Dashboard administration and workload identity are
separate permissions.

Use an identity provider to issue and rotate production credentials. The
environment token map is a deployment integration point, not an identity
provider or a production token-issuance service. Do not commit populated
`.env` files.

The backend does not validate OIDC/JWT tokens. A deployment must verify external
credentials at a trusted gateway or implement a production identity provider
integration; simply forwarding an arbitrary identity-provider token will not
authenticate it.

Browser origins are configured with the comma-separated `AGT_CORS_ORIGINS`
setting. Wildcard origins are rejected. Only `GET` and `POST` methods and the
authorization, content-type, and request-id headers are enabled by default.

## API contract

All success responses use a `data` object or array. List responses include
`meta` pagination information. Errors have this structure:

```json
{
  "error": {
    "code": "request_validation_failed",
    "message": "One or more request fields are invalid",
    "details": []
  },
  "request_id": "correlation-id"
}
```

The server returns the request correlation value in `X-Request-ID`. If a
client supplies `X-Request-ID`, the server accepts values up to 128 characters;
otherwise it generates a UUID.

The comprehensive frontend integration contract, including every endpoint,
response shape, missing endpoint, runtime limitation, and readiness gap, is in
[`docs/FRONTEND_INTEGRATION.md`](docs/FRONTEND_INTEGRATION.md).

| Method | Path | Access | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/health` | Public | API, database, AGT, and ACS manifest readiness |
| `GET` | `/api/v1/system/diagnostics` | Admin | AGT version, database dialect, schema and record counts |
| `GET` | `/api/v1/agents` | Authenticated | List registered agents |
| `POST` | `/api/v1/agents` | Admin | Register an agent |
| `GET` | `/api/v1/agents/{agent_id}` | Authenticated | Get an agent |
| `GET` | `/api/v1/policies` | Authenticated | List AGT policies |
| `POST` | `/api/v1/policies` | Admin | Validate and register an AGT policy |
| `POST` | `/api/v1/policies/validate` | Admin | Validate an AGT policy or ACS manifest |
| `GET` | `/api/v1/policies/{policy_id}` | Authenticated | Get a policy and its document |
| `POST` | `/api/v1/governance/evaluate` | Authenticated | Evaluate an action through AGT |
| `POST` | `/api/v1/services/{service_name}/evaluate` | Authenticated | Evaluate HR, Finance, or Support service actions |
| `GET` | `/api/v1/activity` | Admin | Read governance decisions |
| `GET` | `/api/v1/approvals` | Admin | List approval requests |
| `POST` | `/api/v1/approvals/{request_id}/approve` | Admin | Approve a pending request |
| `POST` | `/api/v1/approvals/{request_id}/reject` | Admin | Reject a pending request |
| `GET` | `/api/v1/audit` | Admin | Read append-only API audit records |
| `GET` | `/api/v1/analytics/overview` | Admin | Decision and workflow counts |
| `GET` | `/api/v1/analytics/risk` | Admin | Per-agent outcome-derived risk indicators |

### Governance evaluation

Example request:

```json
{
  "agent_id": "finance-agent",
  "action": {
    "type": "finance.issue_payment",
    "attributes": {
      "amount": 1250,
      "currency": "USD"
    }
  },
  "context": {
    "case_id": "CASE-1042"
  },
  "stage": "pre_tool"
}
```

`outcome` is exactly one of `allow`, `deny`, or `approval_required`. An
approval-required result creates a pending approval request and does not
execute the requested action. The decision response contains its identifier
and, when applicable, `approval_request_id`. The approval endpoints record a
single authorized decision; approval does not execute or replay the action.
The calling agent must re-evaluate and execute through its own guarded runtime.

The initial seeded policy permits a small explicit read-only action set, denies
unmatched actions and destructive operations, and requires approval for
specified Finance, HR, and Support operations. New policy documents must use
the installed AGT policy model, declare `default_action: deny`, and contain
only additional `deny` rules. This keeps policy creation monotonic so a newly
submitted policy cannot replace an existing allow or approval requirement.

### Trusted identity and context

The API looks up the requested enabled agent and checks that its ID is in the
authenticated token's `agent_ids` mapping. A missing mapping is an empty
allowlist; it never falls back to the caller's role. Unknown/disabled agents
return `404`; an existing agent outside the principal's mapping returns `403`
with `agent_access_denied`.

The request `context` is for business data only. It accepts bounded JSON values,
but its top-level keys must not include reserved governance fields:
`action`, `actor`, `agent_id`, `auth`, `department`, `identity`, `principal`,
`principal_id`, `principal_role`, `role`, `service`, `stage`, `subject`,
`agent`, `user`, `tenant`, `tenant_id`, `organization`, `organization_id`,
`permissions`, `groups`, or `capabilities`.
Attempts to provide these fields return `422`. The backend constructs those
policy facts from the authenticated principal, agent record, route, and request
stage. Other caller-provided business context remains untrusted input and must
not be used as proof of identity or authorization in policies.

### Enforcement before a protected operation

The REST evaluation endpoints return decisions; they do not execute or guard
external tools. The backend now provides a reusable synchronous
`GovernedActionExecutor` for a host that owns a SQLAlchemy session and an
authenticated `Principal`:

```python
from enterprise_governance.execution import GovernedActionExecutor

result = GovernedActionExecutor().execute(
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

The executor validates the request and decision, checks the principal-agent
mapping, and requires a caller-supplied idempotency key. It persists a unique
execution claim and `RUNNING` state before invoking the callback for an explicit
`allow`. Database uniqueness prevents concurrent workers sharing the same
principal, agent, and key from independently starting callbacks. Repeated calls
return the persisted state; raw callback results are not stored. Callback
exceptions and stale `RUNNING` records become `UNKNOWN` and are never
automatically replayed. This is at-most-once callback start per key, not
exactly-once side-effect execution. See
[`docs/EXECUTION_LIFECYCLE.md`](docs/EXECUTION_LIFECYCLE.md) for transitions,
recovery, transaction boundaries, and host requirements.

`deny` and `approval_required` remain structured rejections; approval records
still do not execute or replay actions.

No real agent/tool execution path is currently wired to this adapter. Each
external host must integrate it at the actual side-effect boundary and ensure
there is no alternate unguarded path. The adapter is synchronous; asynchronous
hosts must integrate it without bypassing the guard or blocking their event
loop.

## API integration checklist for the frontend developer

1. Use `/api/v1` as the base path and fetch `/openapi.json` for generated
   request and response types.
2. Obtain a bearer token from the deployment's identity provider; never embed
   a token in frontend source or logs.
3. Treat `deny` and `approval_required` as non-executable outcomes. Render the
   approval state using `approval_request_id` and poll or refresh
   `/api/v1/approvals` as authorized.
4. Do not treat a successful HTTP status as permission to execute an action;
   inspect the structured `data.outcome`.
5. Handle `401`, `403`, `409`, `422`, and `503` using `error.code`; preserve
   `request_id` for support and audit correlation.
6. Configure the deployed frontend origin in `AGT_CORS_ORIGINS`.
7. Use `limit` and `offset` on activity, approval, and audit lists. Risk scores
   are descriptive analytics, not governance decisions.

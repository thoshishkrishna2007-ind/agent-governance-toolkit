# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.
"""Validation and construction of server-authenticated policy context."""

from __future__ import annotations

from typing import Any

RESERVED_CONTEXT_FIELDS = frozenset(
    {
        "action",
        "agent",
        "actor",
        "agent_id",
        "auth",
        "capabilities",
        "department",
        "groups",
        "identity",
        "organization",
        "organization_id",
        "permissions",
        "principal",
        "principal_id",
        "principal_role",
        "role",
        "service",
        "stage",
        "subject",
        "tenant",
        "tenant_id",
        "user",
    }
)


def validate_business_context(context: dict[str, Any]) -> None:
    reserved = sorted(RESERVED_CONTEXT_FIELDS.intersection(context))
    if reserved:
        raise ValueError(
            "Context contains reserved governance fields: " + ", ".join(reserved)
        )


def build_trusted_context(
    business_context: dict[str, Any],
    *,
    action: dict[str, Any],
    agent_id: str,
    department: str,
    principal_id: str,
    principal_role: str,
    stage: str,
    service: str | None = None,
) -> dict[str, Any]:
    validate_business_context(business_context)
    context = dict(business_context)
    context.update(
        action=action,
        agent_id=agent_id,
        department=department,
        principal={
            "sub": principal_id,
            "role": principal_role,
        },
        principal_id=principal_id,
        principal_role=principal_role,
        stage=stage,
    )
    if service is not None:
        context["service"] = service
    return context

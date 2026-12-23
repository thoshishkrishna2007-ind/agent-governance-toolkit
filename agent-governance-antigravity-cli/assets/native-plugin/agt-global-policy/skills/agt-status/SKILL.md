---
name: agt-status
description: >-
  Show the active Agent Governance Toolkit (AGT) policy status, prompt-defense
  grade, and audit chain health. Use when the user invokes /agt-status or asks
  about AGT governance status in Antigravity.
---

Call the `agt_policy_status` MCP tool exposed by the `agt-global-policy_policy` server.

Return a concise status summary covering:
1. Policy mode, source, and loaded path
2. Prompt-defense grade and coverage
3. Audit chain entry count and integrity verification
4. Any configured policy or bundled-default errors

Do not invent values. Report only the MCP tool output, and distinguish between
policy runtime readiness and live hook enforcement.

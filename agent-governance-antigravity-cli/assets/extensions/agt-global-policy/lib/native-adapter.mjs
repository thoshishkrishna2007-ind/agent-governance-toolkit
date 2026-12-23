// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  evaluatePreToolUse,
  evaluatePromptSubmission,
  inspectToolResult,
  recordAuditEvent,
} from "./policy.mjs";

export const NATIVE_AGENT_ID = "antigravity-native";
export const NATIVE_SURFACE = "antigravity-native";

const NATIVE_TO_CANONICAL_TOOL = new Map([
  ["run_command", "run_shell_command"],
  ["edit_file", "replace"],
  ["search_web", "google_web_search"],
]);

const AGT_MCP_SERVER_NAMES = new Set([
  "agt_global_policy",
  "agt-global-policy_policy",
  "agt-global-policy_agt_global_policy",
  "policy",
]);

const AGT_MCP_TOOL_NAMES = new Set([
  "agt_policy_status",
  "agt_policy_check_text",
]);

export async function readNativeHookPayload(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {
      ok: false,
      error: "Empty stdin payload; expected a JSON object.",
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: "Hook payload must be a JSON object.",
    };
  }

  return {
    ok: true,
    payload: parsed,
  };
}

export function extractNativeSessionId(payload) {
  if (isNonEmptyString(payload?.conversationId)) {
    return payload.conversationId.trim();
  }
  if (isNonEmptyString(payload?.rootConversationId)) {
    return payload.rootConversationId.trim();
  }
  return "unknown-session";
}

export function validateCommonNativeFields(payload, expectedEventName) {
  if (!isPlainObject(payload)) {
    return "Hook payload must be a JSON object.";
  }
  if (
    payload.hookEventName !== undefined &&
    (typeof payload.hookEventName !== "string" ||
      (expectedEventName && payload.hookEventName !== expectedEventName))
  ) {
    return `Unexpected hookEventName '${String(payload.hookEventName)}'; expected '${expectedEventName}'.`;
  }
  if (payload.conversationId !== undefined && typeof payload.conversationId !== "string") {
    return "Field 'conversationId' must be a string when present.";
  }
  if (payload.rootConversationId !== undefined && typeof payload.rootConversationId !== "string") {
    return "Field 'rootConversationId' must be a string when present.";
  }
  if (payload.cwd !== undefined && typeof payload.cwd !== "string") {
    return "Field 'cwd' must be a string when present.";
  }
  if (payload.lastUserInput !== undefined && typeof payload.lastUserInput !== "string") {
    return "Field 'lastUserInput' must be a string when present.";
  }
  if (
    payload.workspacePaths !== undefined &&
    (!Array.isArray(payload.workspacePaths) ||
      payload.workspacePaths.some((entry) => typeof entry !== "string"))
  ) {
    return "Field 'workspacePaths' must be an array of strings when present.";
  }
  return null;
}

export function validateNativeToolCallPayload(payload, expectedEventName) {
  const commonError = validateCommonNativeFields(payload, expectedEventName);
  if (commonError) {
    return commonError;
  }
  if (!isPlainObject(payload.toolCall)) {
    return `Missing or invalid 'toolCall' object in ${expectedEventName} payload.`;
  }
  if (!isNonEmptyString(payload.toolCall.name)) {
    return `Missing or invalid 'toolCall.name' string in ${expectedEventName} payload.`;
  }
  if (payload.toolCall.args !== undefined && !isPlainObject(payload.toolCall.args)) {
    return `Field 'toolCall.args' must be a JSON object in ${expectedEventName} payload.`;
  }
  if (
    payload.stepIdx !== undefined &&
    (!Number.isInteger(payload.stepIdx) || payload.stepIdx < 0)
  ) {
    return `Field 'stepIdx' must be a non-negative integer in ${expectedEventName} payload.`;
  }
  if (expectedEventName === "PostToolUse") {
    if (payload.result !== undefined && typeof payload.result !== "string") {
      return "Field 'result' must be a string in PostToolUse payload.";
    }
    if (payload.error !== undefined && typeof payload.error !== "string") {
      return "Field 'error' must be a string in PostToolUse payload.";
    }
  }
  return null;
}

export function validateNativePreInvocationPayload(payload) {
  const commonError = validateCommonNativeFields(payload, "PreInvocation");
  if (commonError) {
    return commonError;
  }
  if (
    payload.invocationNum !== undefined &&
    (!Number.isInteger(payload.invocationNum) || payload.invocationNum < 0)
  ) {
    return "Field 'invocationNum' must be a non-negative integer in PreInvocation payload.";
  }
  if (
    payload.initialNumSteps !== undefined &&
    (!Number.isInteger(payload.initialNumSteps) || payload.initialNumSteps < 0)
  ) {
    return "Field 'initialNumSteps' must be a non-negative integer in PreInvocation payload.";
  }
  return null;
}

export function mapNativeToolInvocation(toolCall, policy) {
  const rawName = String(toolCall?.name ?? "").trim();
  const rawArgs = isPlainObject(toolCall?.args) ? toolCall.args : {};

  if (rawName === "call_mcp_tool") {
    const serverName = isNonEmptyString(rawArgs.ServerName) ? rawArgs.ServerName.trim() : "";
    const mcpToolName = isNonEmptyString(rawArgs.ToolName) ? rawArgs.ToolName.trim() : "";
    const mcpArgs = isPlainObject(rawArgs.Arguments) ? rawArgs.Arguments : rawArgs;

    if (AGT_MCP_SERVER_NAMES.has(serverName) && AGT_MCP_TOOL_NAMES.has(mcpToolName)) {
      return {
        nativeToolName: rawName,
        toolName: `mcp_agt_global_policy_${mcpToolName}`,
        toolArgs: mcpArgs,
      };
    }

    if (serverName && mcpToolName) {
      return {
        nativeToolName: rawName,
        toolName: `mcp_${serverName}_${mcpToolName}`,
        toolArgs: mcpArgs,
      };
    }

    return {
      nativeToolName: rawName,
      toolName: rawName,
      toolArgs: rawArgs,
    };
  }

  // Normalize eager plugin-namespaced AGT MCP tools such as
  // mcp_agt-global-policy_policy_agt_policy_status -> mcp_agt_global_policy_agt_policy_status
  for (const agtTool of AGT_MCP_TOOL_NAMES) {
    if (
      rawName === `mcp_agt-global-policy_policy_${agtTool}` ||
      rawName === `mcp_agt_global_policy_${agtTool}`
    ) {
      return {
        nativeToolName: rawName,
        toolName: `mcp_agt_global_policy_${agtTool}`,
        toolArgs: rawArgs,
      };
    }
  }

  const normalizedLower = rawName.toLowerCase();
  const mappedToolName = policyExplicitlyConfiguresTool(policy, normalizedLower)
    ? rawName
    : (NATIVE_TO_CANONICAL_TOOL.get(normalizedLower) ?? rawName);

  return {
    nativeToolName: rawName,
    toolName: mappedToolName,
    toolArgs: normalizeNativeToolArgs(normalizedLower, rawArgs),
  };
}

export async function handleNativeSessionStart(state, payloadResult) {
  if (!payloadResult.ok) {
    await safeRecordAudit(state, {
      action: "session.malformed_payload",
      decision: "deny",
      sessionId: "unknown-session",
    });
    return buildSessionStartSystemMessage(
      `AGT native SessionStart hook received malformed input (${payloadResult.error}). Fail-closed protections remain active on PreInvocation and PreToolUse.`,
    );
  }

  const validationError = validateCommonNativeFields(payloadResult.payload, "SessionStart");
  if (validationError) {
    await safeRecordAudit(state, {
      action: "session.malformed_payload",
      decision: "deny",
      sessionId: extractNativeSessionId(payloadResult.payload),
    });
    return buildSessionStartSystemMessage(
      `AGT native SessionStart hook rejected invalid payload (${validationError}). Fail-closed protections remain active on PreInvocation and PreToolUse.`,
    );
  }

  if (state.configuredPolicyError && state.policy.denyOnPolicyError) {
    await safeRecordAudit(state, {
      action: "session.policy_error",
      decision: "deny",
      sessionId: extractNativeSessionId(payloadResult.payload),
    });
    return buildSessionStartSystemMessage(
      `AGT governance could not load configured policy from ${state.configuredPolicyPath}: ${state.configuredPolicyError.message}. Fail-closed mode is active and will deny prompts and tool calls until repaired.`,
    );
  }

  return buildSessionStartSystemMessage(state.policy.additionalContext.join("\n"));
}

export async function handleNativePreInvocation(state, payloadResult) {
  if (!payloadResult.ok) {
    await safeRecordAudit(state, {
      action: "prompt.malformed_payload",
      decision: "deny",
      sessionId: "unknown-session",
    });
    return buildPreInvocationTerminate(
      `AGT PreInvocation hook failed closed: ${payloadResult.error}`,
    );
  }

  const payload = payloadResult.payload;
  const sessionId = extractNativeSessionId(payload);
  const validationError = validateNativePreInvocationPayload(payload);
  if (validationError) {
    await safeRecordAudit(state, {
      action: "prompt.malformed_payload",
      decision: "deny",
      sessionId,
    });
    return buildPreInvocationTerminate(`AGT PreInvocation hook failed closed: ${validationError}`);
  }

  if (state.configuredPolicyError && state.policy.denyOnPolicyError) {
    await safeRecordAudit(state, {
      action: "prompt.policy_error",
      decision: "deny",
      sessionId,
    });
    return buildPreInvocationTerminate(
      `AGT PreInvocation hook failed closed: policy could not be loaded from ${state.configuredPolicyPath}: ${state.configuredPolicyError.message}`,
    );
  }

  // PreInvocation fires before every model call in a turn (0, 1, 2, ...).
  // Evaluate the user prompt at turn start (invocationNum === 0 or omitted)
  // to avoid duplicate prompt audits and repeated context injections.
  const invocationNum = payload.invocationNum ?? 0;
  if (invocationNum > 0) {
    return {};
  }

  const prompt = String(payload.lastUserInput ?? "");
  const result = await evaluatePromptSubmission(
    state,
    { prompt },
    {
      agentId: NATIVE_AGENT_ID,
      sessionId,
      surface: NATIVE_SURFACE,
    },
  );

  if (result?.modifiedPrompt) {
    return buildPreInvocationTerminate(result.modifiedPrompt);
  }

  const advisoryLine = extractAdvisoryLine(result?.additionalContext);
  if (advisoryLine) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: advisoryLine,
          },
        },
      ],
    };
  }

  return {};
}

export async function handleNativePreToolUse(state, payloadResult) {
  if (!payloadResult.ok) {
    await safeRecordAudit(state, {
      action: "tool.malformed_payload",
      decision: "deny",
      sessionId: "unknown-session",
    });
    return buildPreToolDeny(`AGT PreToolUse hook failed closed: ${payloadResult.error}`);
  }

  const payload = payloadResult.payload;
  const sessionId = extractNativeSessionId(payload);
  const validationError = validateNativeToolCallPayload(payload, "PreToolUse");
  if (validationError) {
    await safeRecordAudit(state, {
      action: "tool.malformed_payload",
      decision: "deny",
      sessionId,
    });
    return buildPreToolDeny(`AGT PreToolUse hook failed closed: ${validationError}`);
  }

  const mapped = mapNativeToolInvocation(payload.toolCall, state.policy);
  const result = await evaluatePreToolUse(
    state,
    {
      cwd: payload.cwd,
      toolArgs: mapped.toolArgs,
      toolName: mapped.toolName,
    },
    {
      agentId: NATIVE_AGENT_ID,
      sessionId,
      surface: NATIVE_SURFACE,
    },
  );

  if (result?.permissionDecision === "deny") {
    return buildPreToolDeny(
      result.permissionDecisionReason || `AGT policy denied tool '${mapped.nativeToolName}'.`,
    );
  }

  if (result?.additionalContext) {
    return {
      decision: "allow",
      reason: result.additionalContext,
    };
  }

  return {
    decision: "allow",
  };
}

export async function handleNativePostToolUse(state, payloadResult) {
  if (!payloadResult.ok) {
    await safeRecordAudit(state, {
      action: "tool_output.malformed_payload",
      decision: "deny",
      sessionId: "unknown-session",
    });
    return {
      overwriteResult: `[AGT PostToolUse hook failed closed: ${payloadResult.error}]`,
    };
  }

  const payload = payloadResult.payload;
  const sessionId = extractNativeSessionId(payload);
  const validationError = validateNativeToolCallPayload(payload, "PostToolUse");
  if (validationError) {
    await safeRecordAudit(state, {
      action: "tool_output.malformed_payload",
      decision: "deny",
      sessionId,
    });
    return {
      overwriteResult: `[AGT PostToolUse hook failed closed: ${validationError}]`,
    };
  }

  const mapped = mapNativeToolInvocation(payload.toolCall, state.policy);
  const result = await inspectToolResult(
    state,
    {
      toolName: mapped.toolName,
      toolResult: {
        error: payload.error ?? "",
        result: payload.result ?? "",
      },
    },
    {
      agentId: NATIVE_AGENT_ID,
      sessionId,
      surface: NATIVE_SURFACE,
    },
  );

  if (result?.suppressOutput) {
    return {
      overwriteResult: `[${result.additionalContext ?? `AGT suppressed suspicious tool output from ${mapped.nativeToolName}.`}]`,
    };
  }

  if (result?.additionalContext && isNonEmptyString(payload.result)) {
    return {
      overwriteResult: `[${result.additionalContext}]\n\n${payload.result}`,
    };
  }

  return {};
}

export function buildPreToolDeny(reason) {
  return {
    decision: "deny",
    reason: String(reason || "Blocked by AGT governance policy."),
  };
}

export function buildPreInvocationTerminate(message) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: String(message || "Blocked by AGT governance policy."),
        },
      },
    ],
    terminationBehavior: "terminate",
  };
}

export function buildSessionStartSystemMessage(message) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: String(message || ""),
        },
      },
    ],
  };
}

function policyExplicitlyConfiguresTool(policy, normalizedToolName) {
  if (!policy?.toolPolicies) {
    return false;
  }
  const explicit = [
    ...(policy.toolPolicies.allowedTools ?? []),
    ...(policy.toolPolicies.blockedTools ?? []),
    ...(policy.toolPolicies.reviewTools ?? []),
  ].map((name) => String(name).toLowerCase());
  return explicit.includes(normalizedToolName);
}

function normalizeNativeToolArgs(normalizedToolName, rawArgs) {
  if (normalizedToolName === "run_command" && typeof rawArgs.CommandLine === "string") {
    return {
      ...rawArgs,
      command: rawArgs.CommandLine,
    };
  }
  return rawArgs;
}

function extractAdvisoryLine(additionalContext) {
  if (typeof additionalContext !== "string") {
    return null;
  }
  const lines = additionalContext
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("AGT advisory:"));
  return lines.length > 0 ? lines.join("\n") : null;
}

async function safeRecordAudit(state, entry) {
  if (!state?.auditLogger || !state?.auditPath) {
    return;
  }
  try {
    await recordAuditEvent(state, {
      ...entry,
      agentId: NATIVE_AGENT_ID,
    });
  } catch {
    // Never let audit persistence failures prevent fail-closed enforcement.
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

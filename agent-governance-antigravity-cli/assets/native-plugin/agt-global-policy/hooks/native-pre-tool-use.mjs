// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  loadHookPolicyState,
  runHookMain,
  writeHookOutput,
  writeHookStderr,
} from "../lib/hook-runtime.mjs";
import {
  buildPreToolDeny,
  handleNativePreToolUse,
  readNativeHookPayload,
} from "../lib/native-adapter.mjs";

await runHookMain(async () => {
  const payloadResult = await readNativeHookPayload();
  const state = await loadHookPolicyState(import.meta.url);
  const output = await handleNativePreToolUse(state, payloadResult);
  await writeHookOutput(output);
}, async (error) => {
  await writeHookStderr(`AGT native PreToolUse hook failed closed: ${error.message}`);
  // Native Antigravity user/workspace/plugin hooks fail open on non-zero exit codes.
  // Exit 0 with {"decision": "deny"} so tool execution is genuinely blocked.
  await writeHookOutput(
    buildPreToolDeny(`AGT PreToolUse hook failed closed: ${error.message}`),
  );
  process.exitCode = 0;
});

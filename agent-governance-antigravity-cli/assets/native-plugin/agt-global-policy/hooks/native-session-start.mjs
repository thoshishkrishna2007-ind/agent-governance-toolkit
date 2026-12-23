// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  loadHookPolicyState,
  runHookMain,
  writeHookOutput,
  writeHookStderr,
} from "../lib/hook-runtime.mjs";
import {
  buildSessionStartSystemMessage,
  handleNativeSessionStart,
  readNativeHookPayload,
} from "../lib/native-adapter.mjs";

await runHookMain(async () => {
  const payloadResult = await readNativeHookPayload();
  const state = await loadHookPolicyState(import.meta.url);
  const output = await handleNativeSessionStart(state, payloadResult);
  await writeHookOutput(output);
}, async (error) => {
  await writeHookStderr(`AGT native SessionStart hook error: ${error.message}`);
  await writeHookOutput(
    buildSessionStartSystemMessage(
      `AGT Antigravity governance could not load startup context: ${error.message}. Fail-closed protections remain active on PreInvocation and PreToolUse.`,
    ),
  );
  process.exitCode = 0;
});

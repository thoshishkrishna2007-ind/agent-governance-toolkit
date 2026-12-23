// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  loadHookPolicyState,
  runHookMain,
  writeHookOutput,
  writeHookStderr,
} from "../lib/hook-runtime.mjs";
import {
  buildPreInvocationTerminate,
  handleNativePreInvocation,
  readNativeHookPayload,
} from "../lib/native-adapter.mjs";

await runHookMain(async () => {
  const payloadResult = await readNativeHookPayload();
  const state = await loadHookPolicyState(import.meta.url);
  const output = await handleNativePreInvocation(state, payloadResult);
  await writeHookOutput(output);
}, async (error) => {
  await writeHookStderr(`AGT native PreInvocation hook failed closed: ${error.message}`);
  // Native Antigravity user/workspace/plugin hooks fail open on non-zero exit codes.
  // Exit 0 with explicit terminationBehavior: "terminate" so the turn is genuinely blocked.
  await writeHookOutput(
    buildPreInvocationTerminate(`AGT PreInvocation hook failed closed: ${error.message}`),
  );
  process.exitCode = 0;
});

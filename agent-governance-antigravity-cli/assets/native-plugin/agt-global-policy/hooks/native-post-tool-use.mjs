// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  loadHookPolicyState,
  runHookMain,
  writeHookOutput,
  writeHookStderr,
} from "../lib/hook-runtime.mjs";
import {
  handleNativePostToolUse,
  readNativeHookPayload,
} from "../lib/native-adapter.mjs";

await runHookMain(async () => {
  const payloadResult = await readNativeHookPayload();
  const state = await loadHookPolicyState(import.meta.url);
  const output = await handleNativePostToolUse(state, payloadResult);
  await writeHookOutput(output);
}, async (error) => {
  await writeHookStderr(`AGT native PostToolUse hook failed closed: ${error.message}`);
  // Native Antigravity user/workspace/plugin hooks fail open on non-zero exit codes.
  // Exit 0 with overwriteResult so uninspected tool output is redacted rather than passed through.
  await writeHookOutput({
    overwriteResult: `[AGT PostToolUse hook failed closed: ${error.message}]`,
  });
  process.exitCode = 0;
});

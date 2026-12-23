// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  diagnoseInstall,
  diagnoseNativePlugin,
  installNativePlugin,
  runCli,
  uninstallNativePlugin,
} from "../lib/cli.mjs";

const PACKAGE_ROOT = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

test("installNativePlugin installs valid Antigravity plugin and preserves unrelated user configs on install and uninstall", async () => {
  const root = await mkdtemp(join(tmpdir(), "agt-native-install-"));
  const antigravityHome = join(root, ".antigravity");
  const nativeConfigDir = join(root, "gemini-config");

  const userConfigPath = join(nativeConfigDir, "config.json");
  const userHooksPath = join(nativeConfigDir, "hooks.json");
  const userMcpPath = join(nativeConfigDir, "mcp_config.json");
  const siblingPluginManifest = join(nativeConfigDir, "plugins", "other-plugin", "plugin.json");

  await mkdir(join(nativeConfigDir, "plugins", "other-plugin"), { recursive: true });
  await writeFile(userConfigPath, '{"plugins":{"other-plugin":{"enabled":true}}}\n', "utf8");
  await writeFile(userHooksPath, '{"custom-user-hook":{"Stop":[]}}\n', "utf8");
  await writeFile(userMcpPath, '{"mcpServers":{"user-server":{"command":"echo"}}}\n', "utf8");
  await writeFile(siblingPluginManifest, '{"name":"other-plugin"}\n', "utf8");

  try {
    const result = await installNativePlugin({
      antigravityHome,
      nativeConfigDir,
      packageRoot: PACKAGE_ROOT,
    });

    assert.equal(result.scope, "global");
    assert.equal(result.pluginPath, join(nativeConfigDir, "plugins", "agt-global-policy"));
    assert.equal(existsSync(join(result.pluginPath, "plugin.json")), true);
    assert.equal(existsSync(join(result.pluginPath, "hooks.json")), true);
    assert.equal(existsSync(join(result.pluginPath, "mcp_config.json")), true);
    assert.equal(existsSync(join(result.pluginPath, "rules", "AGENTS.md")), true);
    assert.equal(existsSync(join(result.pluginPath, "skills", "agt-status", "SKILL.md")), true);
    assert.equal(existsSync(join(result.pluginPath, "skills", "agt-check", "SKILL.md")), true);

    const hooksConfig = JSON.parse(await readFile(join(result.pluginPath, "hooks.json"), "utf8"));
    assert.equal(hooksConfig["agt-global-policy"].enabled, true);
    assert.equal(hooksConfig["agt-global-policy"].PreToolUse[0].hooks[0].timeout, 30);

    const doctor = await diagnoseNativePlugin({
      antigravityHome,
      nativeConfigDir,
      packageRoot: PACKAGE_ROOT,
    });
    assert.equal(doctor.ok, true);
    assert.equal(doctor.pluginManifestValid, true);
    assert.equal(doctor.hookConfigValid, true);
    assert.equal(doctor.mcpConfigValid, true);
    assert.equal(doctor.rulesPresent, true);
    assert.equal(doctor.skillsPresent, true);
    assert.equal(doctor.vendoredRuntimeChecks["AGT SDK"], true);
    assert.equal(doctor.lifecycleStates.installed, true);
    assert.match(doctor.lifecycleStates.discovered, /verify live/i);
    assert.match(doctor.lifecycleStates.enabled, /default-enabled/i);
    assert.match(doctor.lifecycleStates.enforced, /not verified statically/i);

    // Unrelated configs must be completely untouched after install
    assert.equal(await readFile(userConfigPath, "utf8"), '{"plugins":{"other-plugin":{"enabled":true}}}\n');
    assert.equal(await readFile(userHooksPath, "utf8"), '{"custom-user-hook":{"Stop":[]}}\n');
    assert.equal(await readFile(userMcpPath, "utf8"), '{"mcpServers":{"user-server":{"command":"echo"}}}\n');
    assert.equal(await readFile(siblingPluginManifest, "utf8"), '{"name":"other-plugin"}\n');

    const uninstall = await uninstallNativePlugin({
      antigravityHome,
      nativeConfigDir,
      packageRoot: PACKAGE_ROOT,
      removePolicy: true,
    });
    assert.equal(uninstall.pluginRemoved, true);
    assert.equal(uninstall.policyRemoved, true);
    assert.equal(existsSync(result.pluginPath), false);

    // Unrelated configs must remain untouched after uninstall
    assert.equal(await readFile(userConfigPath, "utf8"), '{"plugins":{"other-plugin":{"enabled":true}}}\n');
    assert.equal(await readFile(userHooksPath, "utf8"), '{"custom-user-hook":{"Stop":[]}}\n');
    assert.equal(await readFile(userMcpPath, "utf8"), '{"mcpServers":{"user-server":{"command":"echo"}}}\n');
    assert.equal(await readFile(siblingPluginManifest, "utf8"), '{"name":"other-plugin"}\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installNativePlugin supports workspace scope and protects unmanaged plugin directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "agt-native-workspace-"));
  const antigravityHome = join(root, ".antigravity");
  const workspaceDir = join(root, "repo");
  const unmanagedPluginDir = join(workspaceDir, ".agents", "plugins", "agt-global-policy");

  await mkdir(unmanagedPluginDir, { recursive: true });
  await writeFile(join(unmanagedPluginDir, "plugin.json"), '{"name":"agt-global-policy"}\n', "utf8");

  try {
    await assert.rejects(
      () =>
        installNativePlugin({
          antigravityHome,
          packageRoot: PACKAGE_ROOT,
          workspaceDir,
        }),
      /not marked as an AGT-managed native plugin install/,
    );

    await assert.rejects(
      () =>
        uninstallNativePlugin({
          antigravityHome,
          packageRoot: PACKAGE_ROOT,
          workspaceDir,
        }),
      /not marked as an AGT-managed native plugin install/,
    );

    const installed = await installNativePlugin({
      antigravityHome,
      packageRoot: PACKAGE_ROOT,
      replaceUnmanaged: true,
      workspaceDir,
    });
    assert.equal(installed.scope, "workspace");
    assert.equal(installed.replacedUnmanaged, true);
    assert.equal(installed.pluginPath, unmanagedPluginDir);

    const doctor = await diagnoseNativePlugin({
      antigravityHome,
      packageRoot: PACKAGE_ROOT,
      workspaceDir,
    });
    assert.equal(doctor.ok, true);
    assert.equal(doctor.scope, "workspace");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runCli supports --target both so native Antigravity plugin and legacy Gemini CLI extension coexist cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "agt-native-both-"));
  const antigravityHome = join(root, ".antigravity");
  const nativeConfigDir = join(root, "gemini-config");

  const logs = [];
  const errors = [];
  const io = {
    log: (msg) => logs.push(String(msg)),
    error: (msg) => errors.push(String(msg)),
  };

  try {
    const installCode = await runCli(
      [
        "install",
        "--target",
        "both",
        "--native-config-dir",
        nativeConfigDir,
        "--antigravity-home",
        antigravityHome,
      ],
      io,
    );
    assert.equal(installCode, 0, errors.join("\n"));

    const nativeDoctor = await diagnoseNativePlugin({
      antigravityHome,
      nativeConfigDir,
      packageRoot: PACKAGE_ROOT,
    });
    const legacyDoctor = await diagnoseInstall({
      antigravityHome,
      packageRoot: PACKAGE_ROOT,
    });
    assert.equal(nativeDoctor.ok, true);
    assert.equal(legacyDoctor.ok, true);

    logs.length = 0;
    const doctorCode = await runCli(
      [
        "doctor",
        "--target",
        "both",
        "--native-config-dir",
        nativeConfigDir,
        "--antigravity-home",
        antigravityHome,
        "--json",
      ],
      io,
    );
    assert.equal(doctorCode, 0);
    const parsedDoctor = JSON.parse(logs.join("\n"));
    assert.equal(parsedDoctor.ok, true);
    assert.equal(parsedDoctor.native.ok, true);
    assert.equal(parsedDoctor.legacy.ok, true);

    // Mutually exclusive options fail cleanly
    errors.length = 0;
    const conflictCode = await runCli(
      ["install", "--native-config-dir", nativeConfigDir, "--workspace", root],
      io,
    );
    assert.equal(conflictCode, 1);
    assert.match(errors.join("\n"), /not both/i);

    const uninstallCode = await runCli(
      [
        "uninstall",
        "--target",
        "both",
        "--native-config-dir",
        nativeConfigDir,
        "--antigravity-home",
        antigravityHome,
        "--remove-policy",
      ],
      io,
    );
    assert.equal(uninstallCode, 0);
    assert.equal(existsSync(join(nativeConfigDir, "plugins", "agt-global-policy")), false);
    assert.equal(existsSync(join(antigravityHome, "extensions", "agt-global-policy")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

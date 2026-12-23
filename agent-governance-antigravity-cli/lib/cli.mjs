// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { existsSync } from "node:fs";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@microsoft/agent-governance-antigravity-cli";
const EXTENSION_NAME = "agt-global-policy";
const INSTALL_MANIFEST_NAME = ".agt-install-manifest.json";
const SUPPORTED_POLICY_SCHEMA_VERSION = 1;
const VALID_INSTALL_TARGETS = new Set(["native", "legacy", "both"]);
const NATIVE_REQUIRED_HOOK_SCRIPTS = [
  "hooks/native-session-start.mjs",
  "hooks/native-pre-invocation.mjs",
  "hooks/native-pre-tool-use.mjs",
  "hooks/native-post-tool-use.mjs",
];
const VENDORED_RUNTIME_CHECKS = [
  {
    name: "AGT SDK",
    relativePath: join(
      "vendor",
      "agent-governance-sdk",
      "node_modules",
      "@microsoft",
      "agent-governance-sdk",
      "dist",
      "index.js",
    ),
  },
];

export async function runCli(argv = [], io = console) {
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: "string" },
        "force-policy": { type: "boolean" },
        "antigravity-home": { type: "string" },
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        "native-config-dir": { type: "string" },
        profile: { type: "string" },
        "remove-policy": { type: "boolean" },
        "replace-unmanaged": { type: "boolean" },
        target: { type: "string" },
        version: { type: "boolean", short: "v" },
        workspace: { type: "string" },
      },
    });

    const command = (parsed.positionals[0] ?? "help").toLowerCase();
    const antigravityHome = resolveAntigravityHome(parsed.values["antigravity-home"]);
    const nativeConfigDir = parsed.values["native-config-dir"];
    const workspaceDir = parsed.values.workspace;

    if (nativeConfigDir && workspaceDir) {
      throw new Error("Specify either --native-config-dir or --workspace, not both.");
    }

    const target = resolveCliTarget({
      antigravityHomeArg: parsed.values["antigravity-home"],
      nativeConfigDir,
      targetArg: parsed.values.target,
      workspaceDir,
    });

    if (parsed.values.version) {
      const metadata = await readPackageMetadata();
      io.log(`${metadata.name} ${metadata.version}`);
      return 0;
    }

    if (parsed.values.help || command === "help") {
      io.log(getHelpText());
      return 0;
    }

    if (command === "install" || command === "update") {
      const verb = command === "update" ? "Updated" : "Installed";
      if (target === "native" || target === "both") {
        const nativeResult = await installNativePlugin({
          antigravityHome,
          forcePolicy: parsed.values["force-policy"] ?? false,
          nativeConfigDir,
          replaceUnmanaged: parsed.values["replace-unmanaged"] ?? false,
          workspaceDir,
        });
        io.log(`${verb} native Antigravity plugin ${PACKAGE_NAME} at ${nativeResult.pluginPath}`);
        if (nativeResult.replacedUnmanaged) {
          io.log(
            "Replaced an unmanaged native agt-global-policy plugin because --replace-unmanaged was specified.",
          );
        }
        io.log(`Scope: ${nativeResult.scope}`);
        io.log(`Policy file: ${nativeResult.policyPath}`);
        io.log(`Audit log path: ${nativeResult.auditPath}`);
        io.log(
          "Lifecycle note: files are installed on disk. Confirm discovery and enablement in Antigravity (Plugins > Installed, agy plugin list, or /hooks), then verify enforcement with a live denied tool call and audit-log.json entry.",
        );
      }

      if (target === "legacy" || target === "both") {
        const result = await installPackage({
          forcePolicy: parsed.values["force-policy"] ?? false,
          antigravityHome,
          replaceUnmanaged: parsed.values["replace-unmanaged"] ?? false,
        });
        io.log(`${verb} legacy Gemini CLI-compatible extension ${PACKAGE_NAME} at ${result.extensionPath}`);
        if (result.replacedUnmanaged) {
          io.log(
            "Replaced an unmanaged agt-global-policy install because --replace-unmanaged was specified.",
          );
        }
        io.log(`Policy file: ${result.policyPath}`);
        io.log(
          `If a custom policy becomes invalid, remove ${result.policyPath} or point AGT_ANTIGRAVITY_POLICY_PATH at a valid replacement.`,
        );
        io.log(
          "Legacy hook state is managed inside Gemini CLI-compatible hosts. Use /hooks panel or /hooks enable-all where supported.",
        );
      }
      return 0;
    }

    if (command === "policy") {
      const subcommand = (parsed.positionals[1] ?? "help").toLowerCase();
      const packageRoot = getPackageRoot();

      if (subcommand === "apply") {
        const result = await applyPolicy({
          file: parsed.values.file,
          antigravityHome,
          packageRoot,
          profile: parsed.values.profile,
        });
        io.log(`Applied policy to ${result.policyPath}`);
        io.log(`Source: ${result.sourcePath}`);
        io.log(`Schema version: ${result.schemaVersion}`);
        io.log("Restart Antigravity CLI to reload the updated AGT policy.");
        return 0;
      }

      if (subcommand === "validate") {
        const result = await validatePolicy({
          file: parsed.values.file,
          antigravityHome,
          packageRoot,
          profile: parsed.values.profile,
        });
        io.log(`Valid policy: ${result.sourcePath}`);
        io.log(`Schema version: ${result.schemaVersion}`);
        return 0;
      }

      if (subcommand === "path") {
        io.log(getPackagePaths({ antigravityHome, packageRoot }).policyPath);
        return 0;
      }

      if (subcommand === "show") {
        const result = await showPolicy({
          antigravityHome,
          packageRoot,
        });
        io.log(`Policy source: ${result.source}`);
        io.log(`Policy path: ${result.sourcePath}`);
        io.log(JSON.stringify(result.policy, null, 2));
        return 0;
      }

      io.log(getPolicyHelpText());
      return subcommand === "help" ? 0 : 1;
    }

    if (command === "uninstall") {
      const removePolicy = parsed.values["remove-policy"] ?? false;
      if (target === "native" || target === "both") {
        const nativeResult = await uninstallNativePlugin({
          antigravityHome,
          nativeConfigDir,
          removePolicy: target === "both" ? false : removePolicy,
          workspaceDir,
        });
        if (!nativeResult.pluginRemoved) {
          io.log(`No managed native ${EXTENSION_NAME} plugin was found at ${nativeResult.pluginPath}.`);
        } else {
          io.log(`Removed native Antigravity plugin at ${nativeResult.pluginPath}`);
          if (nativeResult.policyRemoved) {
            io.log(`Removed managed policy file ${nativeResult.policyPath}`);
          } else if (removePolicy && target === "native") {
            io.log(`Preserved existing policy file ${nativeResult.policyPath}`);
          }
        }
      }

      if (target === "legacy" || target === "both") {
        const result = await uninstallPackage({
          antigravityHome,
          removePolicy,
        });
        if (!result.extensionRemoved) {
          io.log(`No managed ${EXTENSION_NAME} install was found at ${result.extensionPath}.`);
        } else {
          io.log(`Removed ${result.extensionPath}`);
          if (result.policyRemoved) {
            io.log(`Removed managed policy file ${result.policyPath}`);
          } else if (removePolicy) {
            io.log(`Preserved existing policy file ${result.policyPath}`);
          }
        }
      }

      io.log("Restart or refresh Antigravity to fully unload removed AGT hooks and MCP tools.");
      return 0;
    }

    if (command === "doctor") {
      if (target === "both") {
        const nativeReport = await diagnoseNativePlugin({
          antigravityHome,
          nativeConfigDir,
          workspaceDir,
        });
        const legacyReport = await diagnoseInstall({ antigravityHome });
        const combined = {
          ok: nativeReport.ok && legacyReport.ok,
          target: "both",
          native: nativeReport,
          legacy: legacyReport,
        };
        if (parsed.values.json) {
          io.log(JSON.stringify(combined, null, 2));
        } else {
          io.log(`${formatNativeDoctorReport(nativeReport)}\n\n${formatDoctorReport(legacyReport)}`);
        }
        return combined.ok ? 0 : 1;
      }

      if (target === "native") {
        const report = await diagnoseNativePlugin({
          antigravityHome,
          nativeConfigDir,
          workspaceDir,
        });
        if (parsed.values.json) {
          io.log(JSON.stringify(report, null, 2));
        } else {
          io.log(formatNativeDoctorReport(report));
        }
        return report.ok ? 0 : 1;
      }

      const report = await diagnoseInstall({ antigravityHome });
      if (parsed.values.json) {
        io.log(JSON.stringify(report, null, 2));
      } else {
        io.log(formatDoctorReport(report));
      }
      return report.ok ? 0 : 1;
    }

    io.error(`Unknown command: ${command}\n`);
    io.error(getHelpText());
    return 1;
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export async function installPackage({
  forcePolicy = false,
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
  replaceUnmanaged = false,
} = {}) {
  const metadata = await readPackageMetadata(packageRoot);
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const settings = await getAntigravitySettingsStatus(paths.settingsCandidates);
  const existingManifest = await readInstallManifest(paths.manifestPath);
  const extensionExists = existsSync(paths.extensionPath);
  const shouldSeedPolicy = !existsSync(paths.policyPath);
  const preservedExtensionEnv = extensionExists
    ? await readOptionalTextFile(paths.extensionEnvPath)
    : null;

  const replacingUnmanaged = extensionExists && !existingManifest;
  if (replacingUnmanaged && !replaceUnmanaged) {
    throw new Error(
      `Refusing to overwrite ${paths.extensionPath} because it is not marked as an AGT-managed install. Re-run with --replace-unmanaged if you want this installer to take ownership of that extension path.`,
    );
  }

  await mkdir(paths.extensionsRoot, { recursive: true });
  await mkdir(paths.policyRoot, { recursive: true });

  if (forcePolicy || shouldSeedPolicy) {
    await cp(paths.sourcePolicyPath, paths.policyPath, { force: true });
  }

  const stageRoot = await mkdtemp(join(paths.extensionsRoot, `${EXTENSION_NAME}.stage-`));
  const stagedExtensionPath = join(stageRoot, EXTENSION_NAME);
  const backupPath = join(
    paths.extensionsRoot,
    `${EXTENSION_NAME}.backup-${Date.now()}-${process.pid}`,
  );

  let renamedExisting = false;
  try {
    await cp(paths.sourceExtensionPath, stagedExtensionPath, { recursive: true, force: true });
    await vendorRuntimeDependencies({
      destinationExtensionPath: stagedExtensionPath,
      packageLockPath: paths.packageLockPath,
      packageRoot,
    });
    await seedManagedExtensionState({
      extensionEnvPath: join(stagedExtensionPath, ".env"),
      paths,
      preservedExtensionEnv,
    });
    await writeInstallManifest(join(stagedExtensionPath, INSTALL_MANIFEST_NAME), {
      extensionName: EXTENSION_NAME,
      installedAt: new Date().toISOString(),
      installedBy: metadata.name,
      installedByVersion: metadata.version,
      policyPath: paths.policyPath,
      policySeededByInstaller: shouldSeedPolicy,
      schemaVersion: 1,
    });

    if (extensionExists) {
      await rename(paths.extensionPath, backupPath);
      renamedExisting = true;
    }

    await rename(stagedExtensionPath, paths.extensionPath);

    if (renamedExisting) {
      await rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (renamedExisting && !existsSync(paths.extensionPath) && existsSync(backupPath)) {
      await rename(backupPath, paths.extensionPath).catch(() => undefined);
    }
    if (existsSync(stageRoot)) {
      await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }

  await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);

  return {
    extensionPath: paths.extensionPath,
    manifestPath: paths.manifestPath,
    policyPath: paths.policyPath,
    replacedUnmanaged: replacingUnmanaged,
    settings,
  };
}

export async function uninstallPackage({
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
  removePolicy = false,
} = {}) {
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const manifest = await readInstallManifest(paths.manifestPath);

  if (!existsSync(paths.extensionPath)) {
    return {
      extensionPath: paths.extensionPath,
      extensionRemoved: false,
      policyPath: paths.policyPath,
      policyRemoved: false,
    };
  }

  if (!manifest) {
    throw new Error(
      `Refusing to remove ${paths.extensionPath} because it is not marked as an AGT-managed install.`,
    );
  }

  await rm(paths.extensionPath, { recursive: true, force: true });

  let policyRemoved = false;
  if (removePolicy && manifest.policySeededByInstaller && existsSync(paths.policyPath)) {
    await rm(paths.policyPath, { force: true });
    policyRemoved = true;
  }

  return {
    extensionPath: paths.extensionPath,
    extensionRemoved: true,
    policyPath: paths.policyPath,
    policyRemoved,
  };
}

export async function diagnoseInstall({
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
} = {}) {
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const metadata = await readPackageMetadata(packageRoot);
  const settings = await getAntigravitySettingsStatus(paths.settingsCandidates);
  const manifest = await readInstallManifest(paths.manifestPath);

  const vendoredChecks = Object.fromEntries(
    VENDORED_RUNTIME_CHECKS.map(({ name, relativePath }) => [
      name,
      existsSync(join(paths.extensionPath, relativePath)),
    ]),
  );

  const report = {
    ok: true,
    auditPath: paths.auditPath,
    antigravityHome,
    extensionInstalled: existsSync(paths.extensionPath),
    extensionPath: paths.extensionPath,
    currentPackageVersion: metadata.version ?? null,
    managedInstall: Boolean(manifest),
    manifestPath: paths.manifestPath,
    installedBy: manifest?.installedBy ?? null,
    installedByVersion: manifest?.installedByVersion ?? null,
    policyPath: paths.policyPath,
    policySchemaVersion: null,
    policyValid: false,
    policySource: existsSync(paths.policyPath) ? "user" : "bundled-default",
    settings,
    antigravityManifestPresent: existsSync(join(paths.extensionPath, "antigravity-extension.json")),
    hookConfigPresent: existsSync(join(paths.extensionPath, "hooks", "hooks.json")),
    mcpServerPresent: existsSync(join(paths.extensionPath, "mcp", "server.mjs")),
    contextFilePresent: existsSync(join(paths.extensionPath, "ANTIGRAVITY.md")),
    vendoredRuntimeChecks: vendoredChecks,
    warnings: [],
    errors: [],
  };

  if (!report.extensionInstalled) {
    report.ok = false;
    report.errors.push("Extension is not installed.");
  }
  if (report.extensionInstalled && !report.managedInstall) {
    report.ok = false;
    report.errors.push("Extension exists but is not marked as an AGT-managed install.");
  }
  if (report.extensionInstalled && !report.antigravityManifestPresent) {
    report.ok = false;
    report.errors.push("antigravity-extension.json is missing from the installed extension.");
  }
  if (report.extensionInstalled && !report.hookConfigPresent) {
    report.ok = false;
    report.errors.push("hooks/hooks.json is missing from the installed extension.");
  }
  if (report.extensionInstalled && !report.mcpServerPresent) {
    report.ok = false;
    report.errors.push("Bundled MCP server entrypoint is missing from the installed extension.");
  }
  if (report.extensionInstalled && !report.contextFilePresent) {
    report.ok = false;
    report.errors.push("ANTIGRAVITY.md is missing from the installed extension.");
  }
  for (const [runtimeName, present] of Object.entries(vendoredChecks)) {
    if (report.extensionInstalled && !present) {
      report.ok = false;
      report.errors.push(`Vendored ${runtimeName} is missing from the installed extension.`);
    }
  }
  if (
    report.extensionInstalled &&
    report.installedByVersion &&
    report.currentPackageVersion &&
    report.installedByVersion !== report.currentPackageVersion
  ) {
    report.warnings.push(
      `Installed extension version ${report.installedByVersion} differs from package version ${report.currentPackageVersion}. Run agt-antigravity update to refresh the managed install.`,
    );
  }

  if (existsSync(paths.policyPath)) {
    try {
      const policy = await readJsonFile(paths.policyPath);
      report.policySchemaVersion = normalizePolicySchemaVersion(policy?.schemaVersion);
      report.policyValid = true;
    } catch (error) {
      report.warnings.push(
        `User policy could not be parsed or validated: ${error.message} Remove the file or set AGT_ANTIGRAVITY_POLICY_PATH to a valid policy.`,
      );
    }
  } else {
    report.policyValid = true;
    report.policySchemaVersion = SUPPORTED_POLICY_SCHEMA_VERSION;
    report.warnings.push("User policy file is missing; the installed extension will use its bundled default policy.");
  }

  const bundledDefaultPath = join(paths.extensionPath, "config", "default-policy.json");
  if (!existsSync(bundledDefaultPath) && report.extensionInstalled) {
    report.ok = false;
    report.errors.push("Bundled default policy is missing from the installed extension.");
  }

  if (settings.parseError) {
    report.warnings.push(
      `Antigravity user settings at ${settings.source} could not be parsed. Hook state must be confirmed inside Antigravity CLI.`,
    );
  }

  return report;
}

export async function installNativePlugin({
  antigravityHome = resolveAntigravityHome(),
  forcePolicy = false,
  nativeConfigDir,
  packageRoot = getPackageRoot(),
  replaceUnmanaged = false,
  workspaceDir,
} = {}) {
  if (nativeConfigDir && workspaceDir) {
    throw new Error("Specify either nativeConfigDir or workspaceDir, not both.");
  }

  const metadata = await readPackageMetadata(packageRoot);
  const paths = getNativePluginPaths({
    antigravityHome,
    nativeConfigDir,
    packageRoot,
    workspaceDir,
  });
  const existingManifest = await readInstallManifest(paths.manifestPath);
  const pluginExists = existsSync(paths.pluginPath);
  const shouldSeedPolicy = !existsSync(paths.policyPath);

  const isManagedNativeInstall =
    existingManifest && existingManifest.installTarget === "native-plugin";
  const replacingUnmanaged = pluginExists && !isManagedNativeInstall;
  if (replacingUnmanaged && !replaceUnmanaged) {
    throw new Error(
      `Refusing to overwrite ${paths.pluginPath} because it is not marked as an AGT-managed native plugin install. Re-run with --replace-unmanaged if you want this installer to take ownership of that plugin path.`,
    );
  }

  await mkdir(paths.pluginsRoot, { recursive: true });
  await mkdir(paths.policyRoot, { recursive: true });

  if (forcePolicy || shouldSeedPolicy) {
    await cp(paths.sourcePolicyPath, paths.policyPath, { force: true });
  }

  // Stage outside the watched plugins/ directory so live plugin scanners
  // (e.g., Antigravity's Language Server or Windows AV) never lock or observe
  // half-staged plugin trees inside ~/.gemini/config/plugins/.
  const stageRoot = await mkdtemp(join(tmpdir(), `${EXTENSION_NAME}.stage-`));
  const stagedPluginPath = join(stageRoot, EXTENSION_NAME);
  const backupPath = join(stageRoot, `${EXTENSION_NAME}.backup-${Date.now()}-${process.pid}`);

  let movedExisting = false;
  try {
    await mkdir(stagedPluginPath, { recursive: true });

    // Share the single canonical AGT runtime, MCP server, and default policy assets
    // rather than duplicating governance logic.
    await cp(join(paths.sourceSharedExtensionPath, "lib"), join(stagedPluginPath, "lib"), {
      recursive: true,
      force: true,
    });
    await cp(join(paths.sourceSharedExtensionPath, "mcp"), join(stagedPluginPath, "mcp"), {
      recursive: true,
      force: true,
    });
    await cp(join(paths.sourceSharedExtensionPath, "config"), join(stagedPluginPath, "config"), {
      recursive: true,
      force: true,
    });
    await cp(
      join(paths.sourceSharedExtensionPath, "package.json"),
      join(stagedPluginPath, "package.json"),
      { force: true },
    );

    // Overlay dedicated Antigravity-native plugin manifest, root hooks.json,
    // mcp_config.json, rules, skills, and native hook entrypoints.
    await cp(paths.sourceNativePluginPath, stagedPluginPath, {
      recursive: true,
      force: true,
    });

    await vendorRuntimeDependencies({
      destinationExtensionPath: stagedPluginPath,
      packageLockPath: paths.packageLockPath,
      packageRoot,
    });

    await writeInstallManifest(join(stagedPluginPath, INSTALL_MANIFEST_NAME), {
      auditPath: paths.auditPath,
      extensionName: EXTENSION_NAME,
      installScope: paths.scope,
      installTarget: "native-plugin",
      installedAt: new Date().toISOString(),
      installedBy: metadata.name,
      installedByVersion: metadata.version,
      policyPath: paths.policyPath,
      policySeededByInstaller: shouldSeedPolicy,
      schemaVersion: 2,
    });

    if (pluginExists) {
      await moveDirectoryWithFallback(paths.pluginPath, backupPath);
      movedExisting = true;
    }

    await moveDirectoryWithFallback(stagedPluginPath, paths.pluginPath);
  } catch (error) {
    if (movedExisting && !existsSync(paths.pluginPath) && existsSync(backupPath)) {
      await moveDirectoryWithFallback(backupPath, paths.pluginPath).catch(() => undefined);
    }
    if (existsSync(stageRoot)) {
      await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }

  await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);

  return {
    auditPath: paths.auditPath,
    manifestPath: paths.manifestPath,
    pluginPath: paths.pluginPath,
    pluginsRoot: paths.pluginsRoot,
    policyPath: paths.policyPath,
    replacedUnmanaged: replacingUnmanaged,
    scope: paths.scope,
  };
}

export async function uninstallNativePlugin({
  antigravityHome = resolveAntigravityHome(),
  nativeConfigDir,
  packageRoot = getPackageRoot(),
  removePolicy = false,
  workspaceDir,
} = {}) {
  if (nativeConfigDir && workspaceDir) {
    throw new Error("Specify either nativeConfigDir or workspaceDir, not both.");
  }

  const paths = getNativePluginPaths({
    antigravityHome,
    nativeConfigDir,
    packageRoot,
    workspaceDir,
  });
  const manifest = await readInstallManifest(paths.manifestPath);

  if (!existsSync(paths.pluginPath)) {
    return {
      pluginPath: paths.pluginPath,
      pluginRemoved: false,
      policyPath: paths.policyPath,
      policyRemoved: false,
      scope: paths.scope,
    };
  }

  if (!manifest || manifest.installTarget !== "native-plugin") {
    throw new Error(
      `Refusing to remove ${paths.pluginPath} because it is not marked as an AGT-managed native plugin install.`,
    );
  }

  await rm(paths.pluginPath, { recursive: true, force: true });

  let policyRemoved = false;
  if (removePolicy && manifest.policySeededByInstaller && existsSync(paths.policyPath)) {
    await rm(paths.policyPath, { force: true });
    policyRemoved = true;
  }

  return {
    pluginPath: paths.pluginPath,
    pluginRemoved: true,
    policyPath: paths.policyPath,
    policyRemoved,
    scope: paths.scope,
  };
}

export async function diagnoseNativePlugin({
  antigravityHome = resolveAntigravityHome(),
  nativeConfigDir,
  packageRoot = getPackageRoot(),
  workspaceDir,
} = {}) {
  const paths = getNativePluginPaths({
    antigravityHome,
    nativeConfigDir,
    packageRoot,
    workspaceDir,
  });
  const metadata = await readPackageMetadata(packageRoot);
  const manifest = await readInstallManifest(paths.manifestPath);
  const pluginInstalled = existsSync(paths.pluginPath);
  const managedInstall = Boolean(manifest && manifest.installTarget === "native-plugin");

  const vendoredChecks = Object.fromEntries(
    VENDORED_RUNTIME_CHECKS.map(({ name, relativePath }) => [
      name,
      existsSync(join(paths.pluginPath, relativePath)),
    ]),
  );

  const pluginJsonPath = join(paths.pluginPath, "plugin.json");
  const hooksJsonPath = join(paths.pluginPath, "hooks.json");
  const mcpConfigPath = join(paths.pluginPath, "mcp_config.json");
  const rulesPath = join(paths.pluginPath, "rules", "AGENTS.md");
  const statusSkillPath = join(paths.pluginPath, "skills", "agt-status", "SKILL.md");
  const checkSkillPath = join(paths.pluginPath, "skills", "agt-check", "SKILL.md");

  const report = {
    ok: true,
    target: "native-plugin",
    scope: paths.scope,
    pluginsRoot: paths.pluginsRoot,
    pluginPath: paths.pluginPath,
    pluginInstalled,
    managedInstall,
    manifestPath: paths.manifestPath,
    currentPackageVersion: metadata.version ?? null,
    installedBy: manifest?.installedBy ?? null,
    installedByVersion: manifest?.installedByVersion ?? null,
    policyPath: paths.policyPath,
    auditPath: paths.auditPath,
    policySchemaVersion: null,
    policyValid: false,
    policySource: existsSync(paths.policyPath) ? "user" : "bundled-default",
    pluginManifestValid: false,
    pluginManifestDisabled: null,
    hookConfigValid: false,
    hookGroupEnabled: null,
    hookScriptsPresent: Object.fromEntries(
      NATIVE_REQUIRED_HOOK_SCRIPTS.map((script) => [
        script,
        existsSync(join(paths.pluginPath, script)),
      ]),
    ),
    mcpConfigValid: false,
    mcpServerPresent: existsSync(join(paths.pluginPath, "mcp", "server.mjs")),
    rulesPresent: existsSync(rulesPath),
    skillsPresent: existsSync(statusSkillPath) && existsSync(checkSkillPath),
    vendoredRuntimeChecks: vendoredChecks,
    lifecycleStates: {
      installed: false,
      discovered: "not installed",
      enabled: "not installed",
      enforced: "not verified statically",
    },
    warnings: [],
    errors: [],
  };

  if (!pluginInstalled) {
    report.ok = false;
    report.errors.push("Native Antigravity plugin is not installed.");
  }
  if (pluginInstalled && !managedInstall) {
    report.ok = false;
    report.errors.push("Plugin directory exists but is not marked as an AGT-managed native plugin install.");
  }

  if (pluginInstalled) {
    if (!existsSync(pluginJsonPath)) {
      report.ok = false;
      report.errors.push("plugin.json is missing from the installed native plugin.");
    } else {
      try {
        const pluginManifest = await readJsonFile(pluginJsonPath);
        if (
          typeof pluginManifest?.name === "string" &&
          /^[a-z0-9]+(-[a-z0-9]+)*$/.test(pluginManifest.name)
        ) {
          report.pluginManifestValid = true;
          report.pluginManifestDisabled = Boolean(pluginManifest.disabled);
        } else {
          report.ok = false;
          report.errors.push("plugin.json has a missing or invalid kebab-case 'name' field.");
        }
      } catch (error) {
        report.ok = false;
        report.errors.push(`plugin.json could not be parsed: ${error.message}`);
      }
    }

    if (!existsSync(hooksJsonPath)) {
      report.ok = false;
      report.errors.push("Root hooks.json is missing from the installed native plugin.");
    } else {
      try {
        const hooksConfig = await readJsonFile(hooksJsonPath);
        const validation = validateNativeHooksConfig(hooksConfig);
        if (validation.valid) {
          report.hookConfigValid = true;
          report.hookGroupEnabled = validation.enabled;
        } else {
          report.ok = false;
          report.errors.push(`hooks.json is invalid: ${validation.error}`);
        }
      } catch (error) {
        report.ok = false;
        report.errors.push(`hooks.json could not be parsed: ${error.message}`);
      }
    }

    for (const [script, present] of Object.entries(report.hookScriptsPresent)) {
      if (!present) {
        report.ok = false;
        report.errors.push(`Required native hook script ${script} is missing.`);
      }
    }

    if (!existsSync(mcpConfigPath)) {
      report.ok = false;
      report.errors.push("mcp_config.json is missing from the installed native plugin.");
    } else {
      try {
        const mcpConfig = await readJsonFile(mcpConfigPath);
        if (mcpConfig?.mcpServers && typeof mcpConfig.mcpServers.policy?.command === "string") {
          report.mcpConfigValid = true;
        } else {
          report.ok = false;
          report.errors.push("mcp_config.json is missing mcpServers.policy configuration.");
        }
      } catch (error) {
        report.ok = false;
        report.errors.push(`mcp_config.json could not be parsed: ${error.message}`);
      }
    }

    if (!report.mcpServerPresent) {
      report.ok = false;
      report.errors.push("Bundled MCP server entrypoint (mcp/server.mjs) is missing.");
    }
    if (!report.rulesPresent) {
      report.ok = false;
      report.errors.push("rules/AGENTS.md is missing from the installed native plugin.");
    }
    if (!report.skillsPresent) {
      report.ok = false;
      report.errors.push("Bundled AGT skills (agt-status, agt-check) are missing.");
    }
    for (const [runtimeName, present] of Object.entries(vendoredChecks)) {
      if (!present) {
        report.ok = false;
        report.errors.push(`Vendored ${runtimeName} is missing from the installed native plugin.`);
      }
    }
    if (!existsSync(join(paths.pluginPath, "config", "default-policy.json"))) {
      report.ok = false;
      report.errors.push("Bundled default policy is missing from the installed native plugin.");
    }
  }

  if (
    pluginInstalled &&
    report.installedByVersion &&
    report.currentPackageVersion &&
    report.installedByVersion !== report.currentPackageVersion
  ) {
    report.warnings.push(
      `Installed native plugin version ${report.installedByVersion} differs from package version ${report.currentPackageVersion}. Run agt-antigravity update --target native to refresh.`,
    );
  }

  if (existsSync(paths.policyPath)) {
    try {
      const policy = await readJsonFile(paths.policyPath);
      report.policySchemaVersion = normalizePolicySchemaVersion(policy?.schemaVersion);
      report.policyValid = true;
    } catch (error) {
      report.warnings.push(
        `User policy could not be parsed or validated: ${error.message} Remove the file or set AGT_ANTIGRAVITY_POLICY_PATH to a valid policy.`,
      );
    }
  } else {
    report.policyValid = true;
    report.policySchemaVersion = SUPPORTED_POLICY_SCHEMA_VERSION;
    report.warnings.push(
      "User policy file is missing; the installed native plugin will use its bundled default policy.",
    );
  }

  report.lifecycleStates = {
    installed: report.ok,
    discovered: report.ok
      ? `expected at ${paths.pluginPath} (${paths.scope} discovery root); verify live in Antigravity Plugins > Installed, agy plugin list, or /hooks`
      : "not ready for discovery (fix install errors first)",
    enabled: report.ok
      ? report.pluginManifestDisabled || report.hookGroupEnabled === false
        ? "disabled in plugin.json or hooks.json"
        : "default-enabled in plugin.json and hooks.json (user overrides in ~/.gemini/config/config.json are managed by Antigravity; confirm live in Plugins > Installed or /hooks)"
      : "not ready",
    enforced:
      "not verified statically; confirm live by triggering a policy-denied tool call and inspecting audit-log.json",
  };

  return report;
}

export function resolveNativeConfigDir(override) {
  if (override) {
    return resolve(override);
  }
  if (process.env.ANTIGRAVITY_CONFIG_DIR) {
    return resolve(process.env.ANTIGRAVITY_CONFIG_DIR);
  }
  return join(homedir(), ".gemini", "config");
}

export function resolveNativePluginsRoot({ nativeConfigDir, workspaceDir } = {}) {
  if (workspaceDir) {
    return join(resolve(workspaceDir), ".agents", "plugins");
  }
  return join(resolveNativeConfigDir(nativeConfigDir), "plugins");
}

export function resolveAntigravityHome(override) {
  if (override) {
    return resolve(override);
  }
  if (process.env.ANTIGRAVITY_CLI_HOME) {
    return join(resolve(process.env.ANTIGRAVITY_CLI_HOME), ".antigravity");
  }
  if (process.env.ANTIGRAVITY_HOME) {
    return resolve(process.env.ANTIGRAVITY_HOME);
  }
  return join(homedir(), ".antigravity");
}

function getPackageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function resolveCliTarget({ antigravityHomeArg, nativeConfigDir, targetArg, workspaceDir }) {
  if (targetArg !== undefined) {
    const normalized = String(targetArg).trim().toLowerCase();
    if (!VALID_INSTALL_TARGETS.has(normalized)) {
      throw new Error(
        `Invalid --target '${targetArg}'. Expected one of: native, legacy, both.`,
      );
    }
    return normalized;
  }
  if (workspaceDir || nativeConfigDir) {
    return "native";
  }
  if (antigravityHomeArg) {
    return "legacy";
  }
  return "native";
}

function getNativePluginPaths({ antigravityHome, nativeConfigDir, packageRoot, workspaceDir }) {
  const pluginsRoot = resolveNativePluginsRoot({ nativeConfigDir, workspaceDir });
  const pluginPath = join(pluginsRoot, EXTENSION_NAME);
  return {
    antigravityHome,
    auditPath: join(antigravityHome, "agt", "audit-log.json"),
    manifestPath: join(pluginPath, INSTALL_MANIFEST_NAME),
    packageLockPath: join(packageRoot, "package-lock.json"),
    pluginPath,
    pluginsRoot,
    policyPath: join(antigravityHome, "agt", "policy.json"),
    policyRoot: join(antigravityHome, "agt"),
    scope: workspaceDir ? "workspace" : "global",
    sourceNativePluginPath: join(packageRoot, "assets", "native-plugin", EXTENSION_NAME),
    sourcePolicyPath: join(
      packageRoot,
      "assets",
      "extensions",
      EXTENSION_NAME,
      "config",
      "default-policy.json",
    ),
    sourceSharedExtensionPath: join(packageRoot, "assets", "extensions", EXTENSION_NAME),
  };
}

function validateNativeHooksConfig(hooksConfig) {
  if (!hooksConfig || typeof hooksConfig !== "object" || Array.isArray(hooksConfig)) {
    return { valid: false, error: "hooks.json must be a JSON object." };
  }
  const group = hooksConfig[EXTENSION_NAME];
  if (!group || typeof group !== "object" || Array.isArray(group)) {
    return { valid: false, error: `Missing top-level '${EXTENSION_NAME}' hook group.` };
  }
  for (const flatEvent of ["SessionStart", "PreInvocation"]) {
    if (!Array.isArray(group[flatEvent]) || group[flatEvent].length === 0) {
      return { valid: false, error: `Missing '${flatEvent}' handler array.` };
    }
    for (const handler of group[flatEvent]) {
      if (typeof handler?.command !== "string" || !handler.command.trim()) {
        return { valid: false, error: `Invalid handler command in '${flatEvent}'.` };
      }
      if (handler.timeout !== undefined && (!Number.isInteger(handler.timeout) || handler.timeout <= 0 || handler.timeout > 600)) {
        return { valid: false, error: `Invalid timeout in '${flatEvent}' (expected seconds).` };
      }
    }
  }
  for (const matchedEvent of ["PreToolUse", "PostToolUse"]) {
    if (!Array.isArray(group[matchedEvent]) || group[matchedEvent].length === 0) {
      return { valid: false, error: `Missing '${matchedEvent}' matcher group array.` };
    }
    for (const entry of group[matchedEvent]) {
      if (typeof entry?.matcher !== "string" || !Array.isArray(entry?.hooks) || entry.hooks.length === 0) {
        return { valid: false, error: `Invalid matcher entry in '${matchedEvent}'.` };
      }
      for (const handler of entry.hooks) {
        if (typeof handler?.command !== "string" || !handler.command.trim()) {
          return { valid: false, error: `Invalid handler command in '${matchedEvent}'.` };
        }
        if (handler.timeout !== undefined && (!Number.isInteger(handler.timeout) || handler.timeout <= 0 || handler.timeout > 600)) {
          return { valid: false, error: `Invalid timeout in '${matchedEvent}' (expected seconds).` };
        }
      }
    }
  }
  return {
    valid: true,
    enabled: group.enabled !== false,
  };
}

function getPackagePaths({ antigravityHome, packageRoot }) {
  return {
    antigravityHome,
    extensionPath: join(antigravityHome, "extensions", EXTENSION_NAME),
    extensionsRoot: join(antigravityHome, "extensions"),
    manifestPath: join(antigravityHome, "extensions", EXTENSION_NAME, INSTALL_MANIFEST_NAME),
    extensionEnvPath: join(antigravityHome, "extensions", EXTENSION_NAME, ".env"),
    auditPath: join(antigravityHome, "agt", "audit-log.json"),
    policyPath: join(antigravityHome, "agt", "policy.json"),
    policyRoot: join(antigravityHome, "agt"),
    packageLockPath: join(packageRoot, "package-lock.json"),
    settingsCandidates: [join(antigravityHome, "settings.json")],
    sourceExtensionPath: join(packageRoot, "assets", "extensions", EXTENSION_NAME),
    sourcePolicyPath: join(
      packageRoot,
      "assets",
      "extensions",
      EXTENSION_NAME,
      "config",
      "default-policy.json",
    ),
    sourceProfilesRoot: join(
      packageRoot,
      "assets",
      "extensions",
      EXTENSION_NAME,
      "config",
      "profiles",
    ),
  };
}

async function readPackageMetadata(packageRoot = getPackageRoot()) {
  return readJsonFile(join(packageRoot, "package.json"));
}

export async function applyPolicy({
  file,
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
  profile,
} = {}) {
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const sourcePath = resolvePolicySourcePath({ file, paths, profile });
  const { schemaVersion } = await validatePolicyFile(sourcePath, { paths });
  await mkdir(paths.policyRoot, { recursive: true });
  await cp(sourcePath, paths.policyPath, { force: true });
  return {
    policyPath: paths.policyPath,
    schemaVersion,
    sourcePath,
  };
}

export async function validatePolicy({
  file,
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
  profile,
} = {}) {
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const sourcePath =
    file || profile
      ? resolvePolicySourcePath({ file, paths, profile })
      : existsSync(paths.policyPath)
        ? paths.policyPath
        : paths.sourcePolicyPath;
  const { schemaVersion } = await validatePolicyFile(sourcePath, { paths });
  return {
    schemaVersion,
    sourcePath,
  };
}

export async function showPolicy({
  antigravityHome = resolveAntigravityHome(),
  packageRoot = getPackageRoot(),
} = {}) {
  const paths = getPackagePaths({ antigravityHome, packageRoot });
  const sourcePath = existsSync(paths.policyPath) ? paths.policyPath : paths.sourcePolicyPath;
  const policy = await readJsonFile(sourcePath);
  return {
    policy,
    source: existsSync(paths.policyPath) ? "user" : "bundled-default",
    sourcePath,
  };
}

async function vendorRuntimeDependencies({ destinationExtensionPath, packageLockPath, packageRoot }) {
  const metadata = await readPackageMetadata(packageRoot);
  const packageLock = await readJsonFile(packageLockPath);
  const sourceNodeModulesRoot = join(packageRoot, "node_modules");
  const destinationNodeModulesRoot = join(
    destinationExtensionPath,
    "vendor",
    "agent-governance-sdk",
    "node_modules",
  );

  await mkdir(destinationNodeModulesRoot, { recursive: true });
  for (const dependencyName of Object.keys(metadata.dependencies ?? {})) {
    await copyPackageDependencyTree({
      destinationNodeModulesRoot,
      packageLock,
      packageName: dependencyName,
      sourceNodeModulesRoot,
      visited: new Set(),
    });
  }
}

async function copyPackageDependencyTree({
  destinationNodeModulesRoot,
  packageLock,
  packageName,
  sourceNodeModulesRoot,
  visited,
}) {
  if (visited.has(packageName)) {
    return;
  }
  visited.add(packageName);

  const sourcePackageRoot = join(sourceNodeModulesRoot, ...packageName.split("/"));
  const sourcePackageJsonPath = join(sourcePackageRoot, "package.json");
  if (!existsSync(sourcePackageJsonPath)) {
    throw new Error(`Missing runtime dependency ${packageName} under ${sourceNodeModulesRoot}.`);
  }

  const manifest = await readJsonFile(sourcePackageJsonPath);
  assertPackageMatchesLockfile(packageLock, packageName, manifest.version);

  const destinationPackageRoot = join(destinationNodeModulesRoot, ...packageName.split("/"));
  await mkdir(dirname(destinationPackageRoot), { recursive: true });
  await cp(sourcePackageRoot, destinationPackageRoot, { recursive: true, force: true });

  for (const dependencyName of Object.keys(manifest.dependencies ?? {})) {
    await copyPackageDependencyTree({
      destinationNodeModulesRoot,
      packageLock,
      packageName: dependencyName,
      sourceNodeModulesRoot,
      visited,
    });
  }
}

async function getAntigravitySettingsStatus(candidates) {
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }

    try {
      await readJsonFile(candidate, { allowComments: true });
      return {
        hookEnablement: "inspect in Antigravity CLI (/hooks panel)",
        parseError: null,
        source: candidate,
      };
    } catch {
      return {
        hookEnablement: "inspect in Antigravity CLI (/hooks panel)",
        parseError: "Settings file could not be parsed.",
        source: candidate,
      };
    }
  }

  return {
    hookEnablement: "inspect in Antigravity CLI (/hooks panel)",
    parseError: null,
    source: null,
  };
}

async function moveDirectoryWithFallback(sourcePath, destinationPath) {
  const retryableCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(sourcePath, destinationPath);
      return;
    } catch (error) {
      const code = error?.code;
      if (code === "EXDEV") {
        break;
      }
      if (!retryableCodes.has(code)) {
        throw error;
      }
      if (attempt < 2) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 75 * (attempt + 1)));
      }
    }
  }

  await cp(sourcePath, destinationPath, { recursive: true, force: true });
  await rm(sourcePath, { recursive: true, force: true });
}

async function readInstallManifest(path) {
  if (!existsSync(path)) {
    return null;
  }
  return readJsonFile(path);
}

async function writeInstallManifest(path, manifest) {
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function readJsonFile(path, { allowComments = false } = {}) {
  let contents = await readFile(path, "utf8");
  if (allowComments) {
    contents = contents.replace(/^\s*\/\/.*$/gm, "");
  }
  return JSON.parse(contents);
}

async function validatePolicyFile(path, { allowBundledProfiles = false, paths } = {}) {
  const policy = await readJsonFile(path);
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error(`Policy file at ${path} must contain a JSON object.`);
  }
  const bundledEquivalent =
    allowBundledProfiles || (paths ? await isBundledPolicyEquivalent(path, policy, paths) : false);
  validatePolicyBaseline(policy, { allowBundledProfiles: bundledEquivalent });
  return {
    policy,
    schemaVersion: normalizePolicySchemaVersion(policy.schemaVersion),
  };
}

function resolvePolicySourcePath({ file, paths, profile }) {
  if (file && profile) {
    throw new Error("Specify either --file or --profile, not both.");
  }
  if (!file && !profile) {
    throw new Error("Specify --file <path> or --profile <name>.");
  }

  if (file) {
    const resolved = resolve(String(file));
    if (!existsSync(resolved)) {
      throw new Error(`Policy file not found: ${resolved}`);
    }
    return resolved;
  }

  const normalizedProfile = String(profile).trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(normalizedProfile)) {
    throw new Error(
      `Invalid policy profile '${profile}'. Expected one of: strict, balanced, advisory.`,
    );
  }
  const profilePath = join(paths.sourceProfilesRoot, `${normalizedProfile}.json`);
  if (!existsSync(profilePath)) {
    throw new Error(`Unknown policy profile '${profile}'. Expected one of: strict, balanced, advisory.`);
  }
  return profilePath;
}

function validatePolicyBaseline(policy, { allowBundledProfiles }) {
  const mode = String(policy.mode ?? "enforce").toLowerCase();
  const defaultEffect = String(policy.toolPolicies?.defaultEffect ?? "review").toLowerCase();
  const minimumPromptDefenseGrade = String(
    policy.minimumPromptDefenseGrade ?? "B",
  ).toUpperCase();
  const allowedTools = (policy.toolPolicies?.allowedTools ?? []).map(String);
  const scanOutputTools = new Set(
    (policy.scanOutputTools ?? []).map((tool) => String(tool).toLowerCase()),
  );
  const metadataRulePresent = (policy.directResourcePolicies?.urlRules ?? []).some(
    (rule) =>
      String(rule.effect ?? "").toLowerCase() === "deny" &&
      (rule.urlPatterns ?? []).some(patternMatchesMetadataTarget),
  );
  const credentialRulePresent = (policy.directResourcePolicies?.pathRules ?? []).some(
    (rule) =>
      String(rule.effect ?? "").toLowerCase() === "deny" &&
      /(credential-read|secret-read|credential)/i.test(String(rule.id ?? "")),
  );

  if (!allowBundledProfiles && mode !== "enforce") {
    throw new Error("Custom policies must run in enforce mode.");
  }
  if (policy.denyOnPolicyError === false) {
    throw new Error("Policies must set denyOnPolicyError to true.");
  }
  if (!allowBundledProfiles && defaultEffect !== "review") {
    throw new Error("Custom policies must keep toolPolicies.defaultEffect set to review.");
  }
  if (allowedTools.includes("*")) {
    throw new Error("Policies may not wildcard-allow all tools.");
  }
  if (gradeRank(minimumPromptDefenseGrade) < gradeRank("B")) {
    throw new Error("Policies must require a minimum prompt defense grade of B or stronger.");
  }
  if (!metadataRulePresent) {
    throw new Error("Policies must deny cloud metadata endpoint access.");
  }
  if (!credentialRulePresent) {
    throw new Error("Policies must deny direct credential and secret file reads.");
  }
  if (!scanOutputTools.has("run_shell_command")) {
    throw new Error("Policies must scan run_shell_command output for poisoning attempts.");
  }
}

function patternMatchesMetadataTarget(pattern) {
  const source = String(pattern?.source ?? "");
  const flags = String(pattern?.flags ?? "");
  let expression;
  try {
    expression = new RegExp(source, flags);
  } catch {
    throw new Error(`Invalid metadata endpoint rule regex: ${source}`);
  }

  return [
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200/latest/meta-data/",
    "https://100.100.100.200/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "https://metadata.google.internal/computeMetadata/v1/",
  ].some((candidate) => expression.test(candidate));
}

function isBundledPolicyPath(path, paths) {
  const normalizedPath = normalizePath(path);
  const normalizedProfilesRoot = normalizePath(paths.sourceProfilesRoot);
  return (
    normalizedPath === normalizePath(paths.sourcePolicyPath) ||
    normalizedPath.startsWith(`${normalizedProfilesRoot}${sep}`)
  );
}

async function isBundledPolicyEquivalent(path, policy, paths) {
  if (isBundledPolicyPath(path, paths)) {
    return true;
  }

  const bundledCandidates = [paths.sourcePolicyPath];
  const profileName = String(policy.profile ?? "").trim().toLowerCase();
  if (/^[a-z0-9-]+$/.test(profileName)) {
    bundledCandidates.unshift(join(paths.sourceProfilesRoot, `${profileName}.json`));
  }

  const serializedPolicy = canonicalizePolicy(policy);
  for (const candidatePath of bundledCandidates) {
    if (!existsSync(candidatePath)) {
      continue;
    }
    const candidatePolicy = await readJsonFile(candidatePath);
    if (canonicalizePolicy(candidatePolicy) === serializedPolicy) {
      return true;
    }
  }
  return false;
}

function normalizePath(path) {
  const resolvedPath = resolve(String(path));
  return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function canonicalizePolicy(policy) {
  return JSON.stringify(sortJsonValue(policy));
}

function sortJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortJsonValue(child)]),
    );
  }
  return value;
}

function gradeRank(grade) {
  return { A: 5, B: 4, C: 3, D: 2, F: 1 }[String(grade).toUpperCase()] ?? 0;
}

function formatNativeDoctorReport(report) {
  const lines = [
    "AGT Antigravity native plugin doctor",
    "",
    `Scope: ${report.scope}`,
    `Plugins root: ${report.pluginsRoot}`,
    `Plugin path: ${report.pluginPath}`,
    `Plugin installed: ${report.pluginInstalled}`,
    `Managed install: ${report.managedInstall}`,
    `Package version: ${report.currentPackageVersion ?? "unknown"}`,
    `Installed version: ${report.installedByVersion ?? "unknown"}`,
    `plugin.json valid: ${report.pluginManifestValid}`,
    `Root hooks.json valid: ${report.hookConfigValid}`,
    `mcp_config.json valid: ${report.mcpConfigValid}`,
    `MCP server present: ${report.mcpServerPresent}`,
    `Rules present: ${report.rulesPresent}`,
    `Skills present: ${report.skillsPresent}`,
    `Policy path: ${report.policyPath}`,
    `Audit path: ${report.auditPath}`,
    `Policy source: ${report.policySource}`,
    `Policy schema version: ${report.policySchemaVersion ?? "unknown"}`,
    `Policy valid: ${report.policyValid}`,
    "",
    "Lifecycle states (do not equate install with enforcement):",
    `- Installed: ${report.lifecycleStates.installed}`,
    `- Discovered: ${report.lifecycleStates.discovered}`,
    `- Enabled: ${report.lifecycleStates.enabled}`,
    `- Demonstrably enforced: ${report.lifecycleStates.enforced}`,
  ];

  if (Object.keys(report.hookScriptsPresent).length) {
    lines.push("", "Native hook scripts:");
    lines.push(
      ...Object.entries(report.hookScriptsPresent).map(
        ([name, present]) => `- ${name}: ${present}`,
      ),
    );
  }
  if (Object.keys(report.vendoredRuntimeChecks).length) {
    lines.push("", "Vendored runtime:");
    lines.push(
      ...Object.entries(report.vendoredRuntimeChecks).map(
        ([name, present]) => `- ${name}: ${present}`,
      ),
    );
  }
  if (report.errors.length) {
    lines.push("", "Errors:");
    lines.push(...report.errors.map((error) => `- ${error}`));
  }
  if (report.warnings.length) {
    lines.push("", "Warnings:");
    lines.push(...report.warnings.map((warning) => `- ${warning}`));
  }
  if (!report.errors.length && !report.warnings.length) {
    lines.push("", "No static install issues found.");
  }

  return lines.join("\n");
}

function formatDoctorReport(report) {
  const lines = [
    "AGT Antigravity CLI doctor",
    "",
    `Antigravity home: ${report.antigravityHome}`,
    `Extension installed: ${report.extensionInstalled}`,
    `Managed install: ${report.managedInstall}`,
    `Package version: ${report.currentPackageVersion ?? "unknown"}`,
    `Installed version: ${report.installedByVersion ?? "unknown"}`,
    `Antigravity manifest present: ${report.antigravityManifestPresent}`,
    `Hook config present: ${report.hookConfigPresent}`,
    `MCP server present: ${report.mcpServerPresent}`,
    `Context file present: ${report.contextFilePresent}`,
    `Policy path: ${report.policyPath}`,
    `Audit path: ${report.auditPath}`,
    `Policy source: ${report.policySource}`,
    `Policy schema version: ${report.policySchemaVersion ?? "unknown"}`,
    `Policy valid: ${report.policyValid}`,
    `Hook enablement: ${report.settings.hookEnablement}`,
  ];

  if (report.settings.source) {
    lines.push(`User settings source: ${report.settings.source}`);
  }
  if (Object.keys(report.vendoredRuntimeChecks).length) {
    lines.push("", "Vendored runtime:");
    lines.push(
      ...Object.entries(report.vendoredRuntimeChecks).map(
        ([name, present]) => `- ${name}: ${present}`,
      ),
    );
  }
  if (report.errors.length) {
    lines.push("", "Errors:");
    lines.push(...report.errors.map((error) => `- ${error}`));
  }
  if (report.warnings.length) {
    lines.push("", "Warnings:");
    lines.push(...report.warnings.map((warning) => `- ${warning}`));
  }
  if (!report.errors.length && !report.warnings.length) {
    lines.push("", "No issues found.");
  }

  return lines.join("\n");
}

function getHelpText() {
  return [
    `${PACKAGE_NAME}`,
    "",
    "Usage:",
    "  agt-antigravity install [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--force-policy] [--replace-unmanaged]",
    "  agt-antigravity update [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--force-policy] [--replace-unmanaged]",
    "  agt-antigravity policy <apply|validate|path|show> [...]",
    "  agt-antigravity uninstall [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--remove-policy]",
    "  agt-antigravity doctor [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--json]",
    "  agt-antigravity help",
    "",
    "Notes:",
    "  --target native (default) installs the native Antigravity plugin into ~/.gemini/config/plugins/agt-global-policy (or <workspace>/.agents/plugins/agt-global-policy with --workspace)",
    "  --target legacy preserves the Gemini CLI-compatible extension install at ~/.antigravity/extensions/agt-global-policy",
    "  --target both manages both the native Antigravity plugin and the legacy Gemini CLI-compatible extension",
    "  update refreshes an existing AGT-managed install in place without touching unrelated user configs",
    "  --replace-unmanaged lets install or update replace a pre-existing unmanaged agt-global-policy directory",
    "  policy apply copies a validated policy file or bundled profile into ~/.antigravity/agt/policy.json (shared by native and legacy)",
    "  uninstall removes only AGT-managed installs and never modifies ~/.gemini/config/config.json, hooks.json, or sibling plugins",
    "  doctor validates installed files, manifests, hooks.json, MCP config, policy, and vendored SDK without claiming live enforcement",
    "  if ANTIGRAVITY_CLI_HOME is set, policy/audit and legacy extension paths resolve under $ANTIGRAVITY_CLI_HOME/.antigravity",
    "  if a custom policy is invalid, remove ~/.antigravity/agt/policy.json or set AGT_ANTIGRAVITY_POLICY_PATH to a valid file",
  ].join("\n");
}

function assertPackageMatchesLockfile(packageLock, packageName, installedVersion) {
  const packageEntry = packageLock?.packages?.[getLockfilePackageKey(packageName)];
  if (!packageEntry?.version || typeof packageEntry.integrity !== "string") {
    throw new Error(`Missing lockfile metadata for vendored dependency ${packageName}. Run npm ci before packaging.`);
  }
  if (packageEntry.version !== installedVersion) {
    throw new Error(
      `Vendored dependency ${packageName}@${installedVersion} does not match package-lock.json (${packageEntry.version}). Run npm ci before packaging.`,
    );
  }
}

function getLockfilePackageKey(packageName) {
  return `node_modules/${packageName.replace(/\\/g, "/")}`;
}

async function readOptionalTextFile(path) {
  if (!existsSync(path)) {
    return null;
  }
  return readFile(path, "utf8");
}

async function seedManagedExtensionState({ extensionEnvPath, paths, preservedExtensionEnv }) {
  const contents = preservedExtensionEnv ?? buildManagedExtensionEnv(paths);
  await writeFile(extensionEnvPath, contents.endsWith("\n") ? contents : `${contents}\n`, "utf8");
}

function buildManagedExtensionEnv(paths) {
  return [
    `AGT_ANTIGRAVITY_POLICY_PATH=${JSON.stringify(paths.policyPath)}`,
    `AGT_ANTIGRAVITY_AUDIT_PATH=${JSON.stringify(paths.auditPath)}`,
  ].join("\n");
}

function getPolicyHelpText() {
  return [
    `${PACKAGE_NAME} policy`,
    "",
    "Usage:",
    "  agt-antigravity policy apply --file <path>",
    "  agt-antigravity policy apply --profile <strict|balanced|advisory>",
    "  agt-antigravity policy validate [--file <path> | --profile <name>]",
    "  agt-antigravity policy path",
    "  agt-antigravity policy show",
    "",
    "Notes:",
    "  validate without --file or --profile checks the active user policy, or the bundled default if none is set",
    "  show prints the active user policy, or the bundled default if no user policy exists",
  ].join("\n");
}

function normalizePolicySchemaVersion(value) {
  if (value === undefined || value === null || value === "") {
    return SUPPORTED_POLICY_SCHEMA_VERSION;
  }

  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < 1) {
    throw new Error(`Invalid schemaVersion ${value}.`);
  }
  if (normalized > SUPPORTED_POLICY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported schemaVersion ${normalized}. This installer supports schemaVersion ${SUPPORTED_POLICY_SCHEMA_VERSION}.`,
    );
  }
  return normalized;
}

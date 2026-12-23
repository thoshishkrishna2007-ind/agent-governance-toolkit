<!-- Copyright (c) Microsoft Corporation.
Licensed under the MIT License. -->

# agent-governance-antigravity-cli

`@microsoft/agent-governance-antigravity-cli` installs and manages Agent Governance Toolkit (AGT) developer protection policies for Google Antigravity, supporting two distinct targets that share a single canonical policy engine and policy/audit store:

1. **Native Antigravity Plugin (`--target native`, default)** — deploys a genuine Antigravity plugin (`plugin.json`, root `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/`) into `~/.gemini/config/plugins/agt-global-policy` (global) or `<workspace>/.agents/plugins/agt-global-policy` (workspace).
2. **Legacy Gemini CLI-Compatible Extension (`--target legacy`)** — preserves the existing extension layout (`antigravity-extension.json`, `hooks/hooks.json`, `commands/agt/*.toml`) at `~/.antigravity/extensions/agt-global-policy`.

Both targets share `~/.antigravity/agt/policy.json` and `~/.antigravity/agt/audit-log.json` and evaluate all decisions through the same AGT policy engine (`lib/policy.mjs`) and vendored `@microsoft/agent-governance-sdk`.

## Native Antigravity Integration

The native plugin conforms to Google Antigravity's plugin and lifecycle-hook specifications:

- `plugin.json` — standard Antigravity plugin manifest (`https://antigravity.google/schemas/v1/plugin.json`)
- `hooks.json` (at plugin root) — registers named `agt-global-policy` handlers for `SessionStart`, `PreInvocation`, `PreToolUse`, and `PostToolUse` with timeouts in seconds and cross-platform `node ./hooks/native-*.mjs` commands
- `mcp_config.json` — registers the bundled stdio MCP server (`agt-global-policy_policy`) using `${PLUGIN_ROOT}`
- `rules/AGENTS.md` — always-on governance rules while the plugin is enabled
- `skills/agt-status/SKILL.md` and `skills/agt-check/SKILL.md` — `/agt-status` and `/agt-check` skills

### Native event & fail-closed contract

| Antigravity Event | Native Handler | AGT Governance Action | Fail-Closed Behavior (Exit `0`) |
| --- | --- | --- | --- |
| `SessionStart` | `hooks/native-session-start.mjs` | Injects guard context via `injectSteps.systemMessage` | Emits fail-closed warning `systemMessage` |
| `PreInvocation` | `hooks/native-pre-invocation.mjs` | Evaluates `lastUserInput` on `invocationNum === 0` (debounced on follow-up calls) | Emits `terminationBehavior: "terminate"` + `injectSteps.errorMessage` |
| `PreToolUse` | `hooks/native-pre-tool-use.mjs` | Maps native tools (`run_command`, `edit_file`, `search_web`, `read_file`, `write_file`, `call_mcp_tool`) into AGT policy evaluation | Emits `{"decision": "deny", "reason": "..."}` |
| `PostToolUse` | `hooks/native-post-tool-use.mjs` | Scans `result` / `error` for poisoning cues | Emits `{"overwriteResult": "[...]"}` |

Because Antigravity user, workspace, and plugin hooks fail open on non-zero exit codes or malformed JSON, all native AGT hooks catch internal, schema, policy-load, and SDK errors and exit `0` with an explicit deny, terminate, or redacted-output JSON payload.

## Install

### Global native Antigravity plugin (recommended)

```powershell
npm install -g @microsoft/agent-governance-antigravity-cli
agt-antigravity install
```

From the repository during development:

```powershell
cd agent-governance-antigravity-cli
npm install
node .\bin\agt-antigravity.mjs install
```

This installs the plugin into `~/.gemini/config/plugins/agt-global-policy` and seeds `~/.antigravity/agt/policy.json` (only if not already present). It does **not** modify `~/.gemini/config/config.json`, `~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json`, or any sibling plugins.

### Workspace-scoped native plugin

```powershell
agt-antigravity install --workspace .
```

Installs into `<workspace>/.agents/plugins/agt-global-policy`. Workspace hooks require the workspace folder to be trusted in Antigravity.

### Legacy Gemini CLI-compatible extension or both

```powershell
# Legacy extension only (~/.antigravity/extensions/agt-global-policy)
agt-antigravity install --target legacy

# Both native Antigravity plugin and legacy extension
agt-antigravity install --target both
```

If `ANTIGRAVITY_CLI_HOME` is set, policy/audit and legacy extension files resolve under `$ANTIGRAVITY_CLI_HOME/.antigravity/...`.
If `ANTIGRAVITY_CONFIG_DIR` is set (or `--native-config-dir <path>` is passed), the global native plugin installs under `<dir>/plugins/agt-global-policy`.

## Commands

```text
agt-antigravity install [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--force-policy] [--replace-unmanaged]
agt-antigravity update [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--force-policy] [--replace-unmanaged]
agt-antigravity policy <apply|validate|path|show> [...]
agt-antigravity uninstall [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--remove-policy]
agt-antigravity doctor [--target <native|legacy|both>] [--workspace <path> | --native-config-dir <path>] [--antigravity-home <path>] [--json]
```

## Installed layouts

### Native Antigravity plugin (`--target native`)

```text
~/.gemini/config/plugins/agt-global-policy/   # or <workspace>/.agents/plugins/agt-global-policy/
  plugin.json
  hooks.json
  mcp_config.json
  rules/AGENTS.md
  skills/agt-status/SKILL.md
  skills/agt-check/SKILL.md
  hooks/native-*.mjs
  lib/*.mjs
  mcp/server.mjs
  config/...
  vendor/...
  .agt-install-manifest.json
```

### Legacy Gemini CLI-compatible extension (`--target legacy`)

```text
~/.antigravity/
  agt/policy.json
  agt/audit-log.json
  extensions/agt-global-policy/
    ANTIGRAVITY.md
    antigravity-extension.json
    commands/agt/status.toml
    commands/agt/check.toml
    hooks/hooks.json
    hooks/*.mjs
    mcp/server.mjs
    vendor/...
```

## Policy management

The installer seeds `~/.antigravity/agt/policy.json` on first install without overwriting an existing user policy (unless `--force-policy` is specified):

```powershell
agt-antigravity policy validate --file .\policy.json
agt-antigravity policy apply --file .\policy.json
agt-antigravity policy apply --profile strict
agt-antigravity policy show
```

Custom policies must remain fail-closed (`denyOnPolicyError: true`), keep `mode: "enforce"` and `toolPolicies.defaultEffect: "review"`, and retain AGT baseline protections for prompt defense, secret-path reads, and cloud metadata endpoints. Even if a custom policy explicitly adds `run_command` to `allowedTools`, AGT still enforces `blockedToolCalls` shell protections (`recursive-delete`, `dangerous-bootstrap`, `secret-read`, `persistence-write`) against `run_command`.

## Verification: Installed vs. Discovered vs. Enabled vs. Enforced

Installing hook files on disk does **not** prove runtime enforcement. Verify all four states distinctly:

1. **Installed**: Run `agt-antigravity doctor` (or `agt-antigravity doctor --json`). Confirms plugin files, `plugin.json`, root `hooks.json`, `mcp_config.json`, vendored SDK, and policy syntax on disk.
2. **Discovered**: Confirm Antigravity's runtime sees the plugin:
   - **Antigravity App**: Open **Plugins > Installed** (refresh or restart if the directory was just added) and verify `Agent Governance Toolkit` (`agt-global-policy`) appears.
   - **Antigravity CLI (`agy`)**: Run `agy plugin list --json` or `/hooks` in the TUI.
3. **Enabled**: Confirm the plugin is enabled in Antigravity (**Plugins > Installed** or `agy plugin list`). User disable overrides live in `~/.gemini/config/config.json`, which AGT never edits directly.
4. **Demonstrably enforced**:
   - Trigger a permitted tool call (for example, `read_file` on `README.md`) and confirm it succeeds.
   - Trigger a denied tool call (for example, `read_file` on `.env` or `run_command` fetching `http://169.254.169.254/latest/meta-data/`) and confirm Antigravity blocks it before execution with an AGT policy reason.
   - Inspect `~/.antigravity/agt/audit-log.json` (or invoke `/agt-status`) and verify matching `allow` and `deny` entries with a valid hash chain.

## Troubleshooting

- **Plugin does not appear in Antigravity**: Confirm installation path (`~/.gemini/config/plugins/agt-global-policy` or `<workspace>/.agents/plugins/agt-global-policy`), confirm workspace trust for workspace-scoped plugins, and refresh/restart Antigravity.
- **Hooks do not block expected tool calls**: Check `agt-antigravity doctor`, verify the plugin is enabled in **Plugins > Installed** (or `/hooks` in `agy`), and confirm `node` (`>=20.19.0`) is available on `PATH`.
- **Policy load errors**: AGT fails closed when `~/.antigravity/agt/policy.json` is invalid. Run `agt-antigravity policy validate`, fix or remove the broken policy file, or point `AGT_ANTIGRAVITY_POLICY_PATH` at a valid policy.
- **Legacy Gemini CLI extension**: If you are targeting a Gemini CLI-compatible host, use `--target legacy` and inspect hooks with `/hooks panel` or `/hooks enable-all` in that host.

## Uninstall

```powershell
# Remove the native Antigravity plugin (preserves policy.json and all unrelated user configs)
agt-antigravity uninstall

# Also remove policy.json if it was seeded by the installer
agt-antigravity uninstall --remove-policy

# Remove workspace-scoped native plugin
agt-antigravity uninstall --workspace .

# Remove legacy extension or both
agt-antigravity uninstall --target legacy
agt-antigravity uninstall --target both
```

Uninstallation refuses to delete directories lacking an AGT-managed `.agt-install-manifest.json` and never touches `~/.gemini/config/config.json`, `~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json`, or sibling plugins.

# NexusCore Backend Spec: DSH Multi-Version Adapter + Cross-Harness Agent Teams

Target workspace: `c:\chang_tian_\Hermes改进\unpacked\runtime\_internal\`
Sync target: `c:\chang_tian_\Hermes改进\unpacked\installer\hermes-patch\` (and `apply_kernel_patch.py`)
Tests: `c:\chang_tian_\Hermes改进\tests\test_multi_harness.py`

> **CRITICAL RULE**: Do NOT modify user's `%APPDATA%`, `~/.dsh`, `~/.codex`, `~/.claude`, or `mihomo.yaml`. Keep every file path resolved via helpers (`get_hermes_home()`, env overrides, or monkeypatchable functions) so unit tests never touch real home folders.

---

## 1. Add `dsh` (`@deepseek-ai/dsh`) Multi-Version Harness

### 1.1 Supported Harness IDs & Slot Architecture
- Expand `HARNESS_IDS` everywhere to:
  `("hermes", "codex", "claude-code", "cc-haha", "antigravity", "dsh")`
- Check whitelist in:
  - `hermes_cli/harnesses.py`
  - `hermes_cli/web_routers/harnesses.py`
  - `hermes_cli/web_routers/coding_agents.py`
  - `tui_gateway/methods_session.py` & `tui_gateway/server.py`
  - `unpacked/installer/hermes-patch/apply_kernel_patch.py`

### 1.2 DSH Version Presets & Isolated Multi-Version Slots
Because `@deepseek-ai/dsh` `0.1.x`, `0.2.x`, and `0.3.x` have incompatible plugin contracts (`peerDependencies` vs `engines.dsh`, Node engine requirements, default CUA/tool scopes, and headless CLI flags), each managed DSH version MUST have its own isolated runtime & isolated `DSH_HOME`:
- Managed storage root: `Path(get_hermes_home()) / "tools" / "dsh"`
  - Manifest: `<root>/slots.json` (`{"activeSlotId": "...", "slots": [...]}`)
  - Each managed slot directory `<root>/slots/<slot_id>/`:
    - `runtime/` — npm prefix where `@deepseek-ai/dsh@<version>` is installed (`npm install --prefix <runtime> --no-audit --no-fund @deepseek-ai/dsh@<version>`). Entry JS: `<runtime>/node_modules/@deepseek-ai/dsh/lib/bin.js`.
    - `dsh-home/` — isolated `DSH_HOME` directory for this slot (`profiles/`, `settings.yaml`, `.credentials.yaml`, `.env`).
- Helper `_resolve_node_exe()` & `_resolve_npm_cmd()`:
  - Prefer bundled Node next to runtime `_internal`: `Path(__file__).resolve().parent.parent.parent / "node" / ("node.exe" if os.name == "nt" else "node")` (bundled Node is `v24.24.0`, which satisfies 0.1.x, 0.2.x, and 0.3.x!) and bundled `npm.cmd`, falling back to `shutil.which`.
- Recommended version presets exposed cleanly in `harnesses.py` (`DSH_VERSION_PRESETS`):
  - `0.3.0-rc.3` (id `"v0.3"`, label `"0.3.x (0.3.0-rc.3 · 最新 CUA/插件生态)"`, family `"0.3"`)
  - `0.2.2-rc.5` (id `"v0.2"`, label `"0.2.x (0.2.2-rc.5 · engines.dsh 稳定插件线)"`, family `"0.2"`)
  - `0.1.7-rc.2` (id `"v0.1"`, label `"0.1.x (0.1.7-rc.2 · 经典插件兼容线)"`, family `"0.1"`)
- Auto-discovery of external existing DSH installs (read-only unless explicitly configured):
  - Global `dsh` on PATH (`shutil.which("dsh")`) -> slot `global-dsh` (if present), using `~/.dsh` or configured `dshHome`.
  - DeepSeek Whale / DSH Desktop runtime (`DSH_RUNTIME` env, `%LOCALAPPDATA%\Programs\DeepSeek Harness`, `E:\harness`, `~/DeepSeek-Harness`): inspect `resources/runtime/primary-runtime/runtime.json` (`desktopVersion`) or `node_modules/@deepseek-ai/dsh/package.json` (`version`).
- Also allow custom local DSH registration or arbitrary valid `@deepseek-ai/dsh@<version>` install (`^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$` or `latest`/`next`/`alpha`).
- Each slot metadata dict returned to API/UI includes:
  ```json
  {
    "id": "v0.2",
    "label": "DSH 0.2.x (0.2.2-rc.5)",
    "version": "0.2.2-rc.5",
    "family": "0.2",
    "source": "managed",
    "installed": true,
    "binPath": "...",
    "nodePath": "...",
    "dshHome": "...",
    "defaultProfile": "headless",
    "profiles": [{"name": "headless", "headlessCompatible": true, "plugins": [...], "bundleCount": 2}],
    "supportsPermissionFlags": true,
    "hasCredentials": false
  }
  ```
  - Semver helper `dsh_version_tuple(version_str)` / `dsh_supports_permission_flags(version_str)`:
    - Returns `True` ONLY when `(major, minor, patch) >= (0, 2, 0)` (verified from real npm tarballs: `0.1.7-rc.2` rejects `--permission-mode`, `--approval-policy`, `--add-dir`; `0.2.2-rc.5` and `0.3.0-rc.3` support them!).
- Also support scanning profiles inside `<slot.dshHome>/profiles/*/package.json` (`dsh.profile.bundles` + `dependencies`) so users can see each version/profile's installed plugins, create a new isolated plugin profile cloned from headless (`headlessCompatible` true when `@deepseek-ai/dsh-headless` is in bundles), or install a validated npm/GitHub plugin package into a chosen `(slotId, profile)` via background install job!

### 1.3 DSH Install & Config API Routes (`web_routers/harnesses.py`)
- Extend `InstallRequest`:
  - `harnessId: str`
  - `version: Optional[str] = None` (used when `harnessId == "dsh"`)
  - `slotId: Optional[str] = None`
  - `dshHome: Optional[str] = None`
  - `label: Optional[str] = None`
- `start_install(harness_id, version=None, slot_id=None, dsh_home=None, label=None)`:
  - When `harness_id == "dsh"`: validates version/slotId against strict regex whitelist, spawns bundled `npm.cmd` (`install --prefix <slot/runtime> --no-audit --no-fund @deepseek-ai/dsh@<version>`), creates `<slot/dsh-home>`, writes `slots.json`, sets `activeSlotId` if none active yet, returns `{jobId, harnessId, slotId, status}`. Also handle `POST /api/harnesses/dsh/slots/{slot_id}/delete` (or config action) for deleting managed slots safely (only inside `tools/dsh/slots/`), and `POST /api/harnesses/dsh/plugins` (`{slotId, profile, action: "add"|"remove"|"create_profile", package, template}`) with strict regex validation (never shell-True, always argv list!).
- `GET /api/harnesses/models?harness=dsh&slot=<slot_id>&refresh=false`:
  - Resolves target slot (`slot` param -> `activeSlotId` -> first installed slot).
  - Reads `<dshHome>/settings.yaml` and `<dshHome>/profiles/<profile>/cordis.patch.yml` (using a `yaml.SafeLoader` subclass with `add_multi_constructor("!", ...)` so `!!js ...` tags in Cordis patches parse safely without raising ConstructorError!).
  - Extracts all `llm-pi-ai` providers (`providers.<slug>.displayName`, `models` list/dict `id`/`name`) AND checks `<dshHome>/.credentials.yaml` (key names only!) + `<dshHome>/.env` (`DEEPSEEK_API_KEY`) -> if DeepSeek credentials/API key present (or default fallback catalog when unconfigured), exposes `"dsh:deepseek"` (`deepseek-chat`, `deepseek-reasoner`) + `"dsh:<provider_slug>"` for each configured `llm-pi-ai` / plugin provider!
  - Always returns non-empty catalog + `slot`, `slots`, `profile`, `profiles`, `model`, `provider`.
- `read_config("dsh")` / `write_config("dsh", cfg, sync_native=...)`:
  - Never returns plaintext API keys or `.credentials.yaml` secrets (returns `hasDeepseekApiKey`, `refNames`, `providers` without secret values!).
  - Allows updating: `activeSlotId`, `slotId` overrides (`dshHome`, `profile`, `model`, `provider`, `permissionMode`, `approvalPolicy`), setting `deepseekApiKey` (written cleanly with 0600 permissions to `<dshHome>/.env` / updated atomically, omitted when blank), upserting/removing `llm-pi-ai` provider entry in `<dshHome>/settings.yaml` (backed up before atomic write, keeping other YAML sections intact!).

### 1.4 DSH Execution (`tui_gateway/harness_runner.py`: `_drive_dsh`)
- Wire `harness == "dsh"` in `run_external_turn`!
- Support `dsh_slot` and `dsh_profile` on session (plus `config.set` for `"harness_slot"` and `"harness_profile"` returning `4009` once `harness_locked` is `True`).
- Persist `harness`, `harness_locked`, `harness_slot`, `harness_profile`, `harness_session_id` inside `state.db` `model_config` (`_rewrite_session_model_config`) and expose them in `session.info`, `/api/sessions`, and `session.resume`!
- `_drive_dsh`:
  - Resolves node exe + slot entrypoint `<runtime>/node_modules/@deepseek-ai/dsh/lib/bin.js` (or `resolve_dsh_entry(slot)`).
  - Builds child env:
    - Injects `DSH_HOME=<slot.dshHome>`, `DSH_TELEMETRY_DISABLED=1`, loads `<slot.dshHome>/.env` non-destructively (does not overwrite explicit child overrides; sets `DEEPSEEK_API_KEY` if present in `.env`).
  - Builds temporary `--patch <tmp_overlay.yml>` when model/provider/effort is specified or `.credentials.yaml` exists:
    - `- id: agent-default-model` config `{provider, model, reasoningEffort?}` (when non-empty).
    - If `.credentials.yaml` exists and non-empty in headless mode, includes:
      `- id: credentials\n  disabled: false\n- id: authorization\n  disabled: false\n- id: deepseek-account\n  disabled: false`
  - Builds argv strictly adapted to DSH version (`dsh_supports_permission_flags(version)`):
    - `[node, bin_js, "--profile", profile, "--patch", overlay_path]`
    - If `harness_session_id`: `["--session-id", harness_session_id]`
    - If `dsh_supports_permission_flags(version)` (`>= 0.2.0`): optional `["--permission-mode", permission_mode]` & `["--approval-policy", approval_policy]` (NEVER pass on `0.1.x`!).
    - Appends `["--json", "-"]` and feeds `prompt` via `stdin` (UTF-8, closed immediately) so Windows batch/cmdline limits are completely bypassed!
  - Streams stdout NDJSON line by line:
    - `type == "session"`: `_remember_session(session, ev.get("sessionId"))`
    - `type == "thinking"`: `emit("thinking.delta", {"text": ...})`
    - `type == "text"`: `emit("message.delta", {"text": ...})`
    - `type == "tool_call"`: `emit("tool.call", {"call_id": ev.get("callId"), "name": ev.get("tool"), "arguments": ev.get("input")})`
    - `type == "tool_result"`: `emit("tool.result", {"call_id": ev.get("callId"), "name": ..., "status": ev.get("status"), "output": ev.get("result")})`
    - `type == "status"` with `phase == "step_end"` & `isinstance(ev.get("usage"), dict)`: accumulate `inputTokens` -> `input_tokens`, `outputTokens` -> `output_tokens`, `cacheReadTokens` -> `cache_read_input_tokens`
    - `type == "final"`: capture authoritative lossless `ev.get("text")`, `ev.get("sessionId")`, check `ev.get("reason")`
    - `type == "error"`: raise clean runtime error with `ev.get("message")`.
  - Clean up temp overlay `.yml` file in `finally:`.

---

## 2. All-Harness Session Coexistence & Cross-Harness Agent Teams

### 2.1 Session Listing & Summary Helpers
- Verify `web_server.py` (`/api/sessions` & `/api/sessions/{session_id}`) and `tui_gateway/methods_session.py` (`session.list`, `session.info`, `session.resume`) include ALL harnesses without filtering any out, and surface parsed `harness`, `harness_locked`, `harness_slot`, `harness_profile` cleanly alongside `model_config`!
- In `methods_session.py` (`session.resume`): restore `session["harness"]`, `session["harness_locked"]`, `session["harness_slot"]`, `session["harness_profile"]`, `session["harness_session_id"]` from `model_config` in `state.db`!

### 2.2 Expand Agent Teams to Support ALL Harnesses (`cc-haha`, `dsh`, `codex`, `claude-code`, `antigravity`, `hermes`)
- Update `hermes_cli/teams/validation.py`:
  - `CLI_AGENTS = ("antigravity", "cc-haha", "claude-code", "codex", "dsh")`
  - Update `cli_target(provider, model)` and `route(raw, check)`:
    - Allow `"cli:<agent>"` where `<agent>` is in `CLI_AGENTS`.
    - Accept either legacy `modelId == agent` OR an explicit selected model (`modelId` non-empty string, or `cliModel` + optional `cliProvider`, `harnessSlot`, `harnessProfile`).
    - Persist optional normalized fields `cliModel`, `cliProvider`, `harnessSlot`, `harnessProfile` on the member object when present (validated safely as bounded text/identifiers).
- Update `hermes_cli/teams/workers/cli_invoke.py` & `hermes_cli/teams/workers/gateway.py`:
  - `build(...)` and `_cli_turn(...)` support optional `model: str = ""`, `provider: str = ""`, `slot: str = ""`, `profile: str = ""`, `effort: str = ""`!
  - Resolve binaries via `harnesses.resolve_executable(...)` (for `cc-haha`: resolves real `claude-sidecar-*.exe`!), plus `harnesses.cc_haha_provider_env(...)` temp `--settings` file cleaned up in `finally`!
  - For `dsh`: resolve DSH slot + `DSH_HOME`, version-adapted flags (`>=0.2.0` permission mode vs `<0.2.0`), temp `--patch` overlay for model/provider/creds, feed prompt via `stdin` (`"-"`), parse `--json` NDJSON `final` text + real `usage` tokens!
  - For `codex`: add `-m <model>` & `-c model_reasoning_effort=<effort>` when specified!
  - For `claude-code` & `antigravity`: add `--model <model>` when specified!
  - Note on `gateway.py` line 69 & line 192: update `_cli_turn` to pass member's `cliModel`, `cliProvider`, `harnessSlot`, `harnessProfile`, `effort` into `cli_invoke.build(...)`!
- Update `hermes_cli/coding_agents.py` & `hermes_cli/web_routers/coding_agents.py`:
  - Include `cc-haha` and `dsh` in `/api/coding-agents` detection output (preserving `id`, `label`, `installed`, `loginState`, `loginDetail`, `version`, `path`, `configDir`, `installCommand`, `loginHint`, `skillName`, plus optional `slots` for `dsh`!) so Teams UI immediately shows `codex`, `claude-code`, `cc-haha`, `antigravity`, and `dsh`!

### 2.3 Main Session -> Team Coordination Interop
- In `tui_gateway/harness_runner.py`:
  - When running a non-Hermes main session (`codex`, `cc-haha`, `claude-code`, `antigravity`, `dsh`), inject non-secret coordination environment variables into the child process env (ONLY when `session.get("source") != "team"` so Team workers remain fenced by `HERMES_TEAMS_MEMBER`):
    - `HERMES_HOME`: active profile home path (`session.get("profile_home") or str(get_hermes_home())`)
    - `HERMES_TEAM_PARENT_SESSION_ID`: `session.get("session_key") or ""`
- In `hermes_cli/teams/cli.py` `prepare_payload(args)`:
  - When `args.team_action == "team.create"` and `"parentSessionId"` is not already in `data`, check `os.getenv("HERMES_TEAM_PARENT_SESSION_ID", "").strip()` and populate `data["parentSessionId"]` if valid!

---

## 3. Sync & Verification
- Mirror all edited files into `unpacked/installer/hermes-patch/` and update `unpacked/installer/hermes-patch/apply_kernel_patch.py` idempotently (including `_HARNESS_IDS`, `config.set` `harness_slot`/`harness_profile`, `session.resume`/`session.info`, `teams/` updates OR copying updated `teams` modules cleanly).
- Expand `tests/test_multi_harness.py` with offline/mocked tests covering:
  1. `dsh` in `HARNESS_IDS` & `/api/harnesses` route
  2. `dsh` version capability gating (`0.1.7-rc.2` omits `--permission-mode` / `--approval-policy`; `0.2.2-rc.5` & `0.3.0-rc.3` include them)
  3. `dsh` `settings.yaml` + `cordis.patch.yml` (with `!!js` YAML tags!) model catalog parsing & secret stripping in `read_config("dsh")`
  4. `_drive_dsh` NDJSON stream parsing (`session`, `thinking`, `text`, `tool_call`, `tool_result`, `status/step_end` usage, `final`), persistence to `state.db` (`harness_slot`, `harness_profile`, `harness_session_id`), and `session.resume` restoring `dsh` fields
  5. `config.set` for `harness_slot` / `harness_profile` before first message + `4009` rejection once locked
  6. Agent Teams `validation.route` + `cli_invoke.build` for ALL 5 CLI harnesses (`codex`, `claude-code`, `cc-haha`, `antigravity`, `dsh` with `harnessSlot`/`cliModel`), `coding_agents` including `cc-haha` and `dsh`, and `teams.cli.prepare_payload` `HERMES_TEAM_PARENT_SESSION_ID` propagation.
- Run `python -m py_compile` on all touched `.py` files and run `python tests\test_multi_harness.py` until **100% pass (0 failures)**, then write `docs/grok47-dsh-teams-report.md`!

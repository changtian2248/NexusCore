# NexusCore CLI Manual

The desktop UI is only a shell. `nexuscore` in a terminal talks to the
same server and the same data, so the budget gate, approvals and memory
enforcement exist exactly once and the two surfaces cannot disagree.

This manual only documents commands whose success path **actually runs in the
test suite** (379 of them). Commands that exist without that
evidence live in [CLI_COVERAGE.md](CLI_COVERAGE.md), with the blocker named.
`scripts/cli-docs.mjs` generates this file from the command table, so it and
`nexuscore --help` can never drift apart.

## First run

```sh
nexuscore --help
nexuscore session create --harness mock --title "first one"
nexuscore session send <session id> --wait hello
```

You do not start the server first. The CLI reads `runtime/server.json` in the
data directory: if the desktop is open it attaches to that instance, and if
nothing is running it starts one in the background, logging to
`<data dir>/runtime/cli-server.log`. Pass `--no-start` if you would rather it
failed loudly than started anything.

The data directory resolves from `--data-dir`, then `NEXUSCORE_DATA_DIR`, then
`~/.nexuscore` — the same order the desktop uses. An explicit `--server` is
never impersonated by a local server, and its token comes only from
`NEXUSCORE_AUTH_TOKEN`.

## Installed with the desktop

- **Linux .deb**: `/usr/bin/nexuscore` is the CLI; the desktop is
  `nexuscore-desktop`. For a rootless install, run
  `/opt/nexuscore/install-cli.sh`, which puts a shim in `~/.local/bin` and
  tells you the PATH line to add instead of editing your shell profile behind
  your back. An AppImage cannot install anything onto PATH, so use
  `./NexusCore.AppImage cli session list`.
- **Windows**: the installer adds `<install dir>\bin` to your user PATH. It
  deliberately does not add the install root, because `NexusCore.exe` lives
  there and PATHEXT would let it shadow the CLI forever. Terminals that are
  already open will not see the new PATH; open a new one. Uninstall removes
  exactly that segment.

The CLI runs on the bundled Node, so your machine does not need one.

## Language

Resolution order: `--lang`, `NEXUSCORE_LANG`, `LC_ALL`, `LC_MESSAGES`,
`LANG`, `LANGUAGE`, then the system locale. `zh*` gets Chinese and
everything else gets English; a third language is not guessed at.

The server follows the same language: the CLI stamps Accept-Language on
every request, so error `message` / `hint`, the capability matrix and
diagnostics come back in it. Prompts meant for models, handoff packages and
history already in the database do not follow the interface language, and
the CLI passes them through untouched. Scripts should still match on the
stable `error.code`, never on the prose.

## Scripting

`--json` is the contract; it passes the server's JSON through untouched. The
human tables mask token-shaped fields, but their shape is not a promise.

| Exit code | Meaning |
| ---: | --- |
| 0 | Success |
| 1 | Server error, or the turn you waited for failed |
| 2 | Usage: command, option or required value |
| 3 | Not authorized |
| 4 | Not found |
| 5 | Server unreachable, would not start, or the wait timed out |
| 6 | State conflict (the approval was already decided, say) |
| 7 | The server rejected the values |

Structured requests accept `--body`, `--body-file` and stdin, merged as
command defaults, then the file, then explicit options, then path arguments.
Required values are checked after the merge, so a body file can satisfy them.

Secrets never travel as command-line arguments, because those land in shell
history and the process list. Use `--secret-env NAME` or `--secret-stdin`;
credential imports let the server read the file itself.

Destructive commands ask first in an interactive terminal and require `--yes`
otherwise.

## Commands

### version

#### `nexuscore version`

CLI version, data directory, and whether the server is up.

Does not start the server. When it is down, server_version is null; that is not an error.

```sh
nexuscore version
```

```sh
nexuscore version
```


### doctor

#### `nexuscore doctor`

Check Node, the data directory, the server, and the harnesses.

Read-only. It will not start the server just to inspect it; it says so plainly, and your next real command will start one. For why an executor was not found or whether a slot fits, use install diagnostics — that one is measured by the server.

```sh
nexuscore doctor
```

```sh
nexuscore doctor
```


### commands

#### `nexuscore commands`

Every command (--json is for scripts and for checking the docs).

```sh
nexuscore commands
```

```sh
nexuscore commands --json
```


### server

#### `nexuscore server status`

Whether the server is up, on which port, for which data directory.

Exits 0 when it is up and 5 when it is not, so scripts can branch on the code alone.

```sh
nexuscore server status
```

```sh
nexuscore server status
```

#### `nexuscore server start`

Start the server (says so if one is already running; never starts a second).

You rarely need this: any command that finds no server starts one. Logs go to <data dir>/runtime/cli-server.log.

```sh
nexuscore server start
```

```sh
nexuscore server start
```

#### `nexuscore server stop`

Stop the server for this data directory.

The desktop and the CLI share one server, so stopping it disconnects an open desktop. The CLI checks the pid against server.json before signalling anything.

```sh
nexuscore server stop
```

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore server stop --yes
```


### health

#### `nexuscore health`

Server health and API version.

```sh
nexuscore health
```

```sh
nexuscore health --json
```


### runtime

#### `nexuscore runtime`

Server process details: pid, port, start time, background executor assignments.

```sh
nexuscore runtime
```

```sh
nexuscore runtime
```


### events

#### `nexuscore events`

The global event stream (tail, before_seq paging, or one session).

```sh
nexuscore events [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--after-seq <number>` |  | Only events after this sequence number |
| `--before-seq <number>` |  | Events before this seq |
| `--tail <boolean>` |  | Fetch the latest tail page |
| `--limit <number>` |  | Maximum rows to return (1..1000) |
| `--session <string>` |  | Only this session |

```sh
nexuscore events --tail true --limit 20
```


### harness

#### `nexuscore harness list`

Honest status for every harness: installed, configured, and how far verification got.

Anything that has not really run stays unverified; being installed is not proof it works. `mock` is the offline simulator, marked simulated.

```sh
nexuscore harness list
```

```sh
nexuscore harness list
```

#### `nexuscore harness models`

Models this harness can currently report.

```sh
nexuscore harness models <harness>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id (see `harness list`) |

```sh
nexuscore harness models claude-code
```

#### `nexuscore harness model-catalog`

The unified model catalog, with sources and why it may be incomplete.

```sh
nexuscore harness model-catalog <harness>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id (see `harness list`) |

```sh
nexuscore harness model-catalog codex
```

#### `nexuscore harness capabilities`

Capabilities actually probed on this machine, not the marketing list.

```sh
nexuscore harness capabilities <harness> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id (see `harness list`) |
| `--slot <string>` |  | Inspect one install slot |

```sh
nexuscore harness capabilities claude-code
```

#### `nexuscore harness permission-presets`

What each permission preset really means here, including degradations.

```sh
nexuscore harness permission-presets <harness>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id (see `harness list`) |

```sh
nexuscore harness permission-presets codex
```

#### `nexuscore harness auth-methods`

Sign-in methods this harness supports.

```sh
nexuscore harness auth-methods <harness>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id (see `harness list`) |

```sh
nexuscore harness auth-methods claude-code
```

#### `nexuscore harness model-support`

What each harness lets you configure, and where its catalog stops.

```sh
nexuscore harness model-support
```

```sh
nexuscore harness model-support --json
```


### breaker

#### `nexuscore breaker list`

Circuit breakers and pre-approved failover chains.

```sh
nexuscore breaker list
```

```sh
nexuscore breaker list
```

#### `nexuscore breaker reset`

Close a breaker by hand (you fixed the login; no need to wait out the cooldown).

```sh
nexuscore breaker reset <key>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <key> | required | A key from `breaker list` |

```sh
nexuscore breaker reset <key>
```

#### `nexuscore breaker failover-chain`

Register which instances this one may fail over to.

Empty by default: with no chain registered, NexusCore stops and waits for you instead of picking a replacement itself.

```sh
nexuscore breaker failover-chain <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--approved <csv>` | required | Approved instance ids, comma-separated |

```sh
nexuscore breaker failover-chain <instance-id> --approved <other-id>
```


### session

#### `nexuscore session list`

List sessions.

```sh
nexuscore session list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--archived <string>` |  | 1 for archived only, all for everything |
| `--project <string>` |  | One project |
| `--include-mission` |  | Include sessions that belong to missions |

```sh
nexuscore session list
```

#### `nexuscore session create`

Create a session on a harness directly (see `instance session` to use an instance).

```sh
nexuscore session create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` | required | Harness id |
| `--title <string>` |  | Title |
| `--model <string>` |  | Model id |
| `--effort <string>` |  | Reasoning effort |
| `--permission-mode <string>` |  | Permission preset (read_only/workspace/ask/full_access) or the harness's native mode |
| `--confirm-full-access` |  | Required with full access; the server refuses an unconfirmed grant |
| `--workspace <string>` |  | Workspace path |
| `--project <string>` |  | Project id (the project folder wins when given) |
| `--slot <string>` |  | Harness install slot |
| `--profile <string>` |  | Harness profile |

```sh
nexuscore session create --harness mock --title hello
```

#### `nexuscore session show`

One session, with its settings and state.

```sh
nexuscore session show <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session show <session-id>
```

#### `nexuscore session update`

Change session settings (harness, model, permissions, workspace…).

```sh
nexuscore session update <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--harness <string>` |  | Harness id |
| `--title <string>` |  | Title |
| `--model <string>` |  | Model id |
| `--effort <string>` |  | Reasoning effort |
| `--permission-mode <string>` |  | Permission preset (read_only/workspace/ask/full_access) or the harness's native mode |
| `--confirm-full-access` |  | Required with full access; the server refuses an unconfirmed grant |
| `--workspace <string>` |  | Workspace path |
| `--project <string>` |  | Project id (the project folder wins when given) |
| `--slot <string>` |  | Harness install slot |
| `--profile <string>` |  | Harness profile |

```sh
nexuscore session update <session-id> --title 'new name'
```

#### `nexuscore session send`

Send a message; --wait follows the turn and prints the reply.

Without --wait you get the turn id back at once and the turn keeps running on the server, terminal or no terminal. With --wait, a failed turn exits 1 and a timeout exits 5; neither cancels the turn.

```sh
nexuscore session send <session-id> <text...> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <text> | required | The message; remaining arguments are joined, and - reads stdin |
| `--wait` |  | Wait for the turn to finish |
| `--wait-timeout <number>` | = 1800 | Seconds to wait at most |
| `--allow-secret <csv>` |  | Allow fingerprints the secret scan stopped (comma-separated; the error gives them to you) |
| `--file <string>` |  | Attachment file, repeatable (an image or UTF-8 text, uploaded first) |
| `--attachment <csv>` |  | Existing attachment ids |
| `--confirm` |  | When your execution policy asks for confirmation (used when uploading --file attachments) |
| `--no-queue` |  | Fail if the session is busy instead of queueing (by default it queues and goes out in order) |
| `--remember-secret` |  | Remember this as a false alarm so the same string isn't stopped again |

```sh
nexuscore session send <session-id> --wait 'explain this repo'
```

#### `nexuscore session cancel`

Cancel the running turn.

```sh
nexuscore session cancel <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session cancel <session-id>
```

#### `nexuscore session events`

This session's events (messages, tool calls, usage, approvals).

```sh
nexuscore session events <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--after-seq <number>` |  | Only events after this sequence number |
| `--limit <number>` |  | Maximum rows to return (1..1000) |

```sh
nexuscore session events <session-id> --limit 50
```

#### `nexuscore session tool-audit`

Which NexusCore tools this session called (arguments redacted).

```sh
nexuscore session tool-audit <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session tool-audit <session-id>
```

#### `nexuscore session deletion-preview`

What deleting this session would take with it.

```sh
nexuscore session deletion-preview <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session deletion-preview <session-id>
```

#### `nexuscore session delete`

Delete a session, with its credentials, events and derived links.

```sh
nexuscore session delete <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--delete-derived-memories` |  | Also delete memories derived from it (by default only the source link goes) |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore session delete <session-id> --yes
```

#### `nexuscore session credential-revoke`

Revoke this session's legacy credentials and turn tool credentials.

```sh
nexuscore session credential-revoke <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session credential-revoke <session-id>
```

#### `nexuscore session instance`

The instance this session is bound to.

```sh
nexuscore session instance <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session instance <session-id>
```

#### `nexuscore session instance unbind`

Unbind the instance.

```sh
nexuscore session instance unbind <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session instance unbind <session-id>
```

#### `nexuscore session memory settings`

This session's memory mode.

```sh
nexuscore session memory settings <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session memory settings <session-id>
```

#### `nexuscore session memory settings-set`

Set the memory mode: default / no_read / read_only / disabled.

Enforced on the server, not hidden in the UI: with reading off nothing is injected or retrievable, and with generation off nothing is extracted.

```sh
nexuscore session memory settings-set <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--mode <string>` | default \| no_read \| read_only \| disabled | Memory mode |
| `--extract-enabled <boolean>` |  | Whether to extract memories automatically |
| `--private <boolean>` |  | Private session (left out of backups by default) |

```sh
nexuscore session memory settings-set <session-id> --mode disabled
```

#### `nexuscore session memory binding`

Which memory scopes this session is bound to, and why.

```sh
nexuscore session memory binding <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session memory binding <session-id>
```

#### `nexuscore session memory injection`

What memory the next turn would inject (the server refuses this too when reading is off).

```sh
nexuscore session memory injection <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--mode <string>` | default \| no_read \| read_only \| disabled | Preview the shape for this mode |

```sh
nexuscore session memory injection <session-id>
```

#### `nexuscore session memory remember`

Remember something explicitly (you said it; no model guessed it).

```sh
nexuscore session memory remember <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--title <string>` | required | Title |
| `--content <string>` | required | Content |
| `--scope <string>` |  | Scope id; defaults to the session's binding |
| `--type <string>` | user \| feedback \| project \| reference | Entry type |
| `--tags <csv>` |  | Tags, comma-separated |

```sh
nexuscore session memory remember <session-id> --title 'build' --content 'pnpm check'
```

#### `nexuscore session memory forget`

Forget one memory explicitly.

```sh
nexuscore session memory forget <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--scope <string>` | required | Scope id |
| `--entry <string>` | required | Entry id |
| `--reason <string>` |  | Why |
| `--mode <string>` | archive \| delete | archive keeps a trace; delete really deletes |

```sh
nexuscore session memory forget <session-id> --scope <scope-id> --entry <entry-id>
```


### vault

#### `nexuscore vault status`

Which credential backend is in use, and whether it is locked.

Windows uses DPAPI; Linux uses the Secret Service when it exists and falls back to a passphrase vault. The next three commands only apply to that vault.

```sh
nexuscore vault status
```

```sh
nexuscore vault status
```

#### `nexuscore vault init`

Set the passphrase for the vault.

```sh
nexuscore vault init
```

```sh
nexuscore vault init --secret-env NXC_VAULT_PASSPHRASE
```

#### `nexuscore vault unlock`

Unlock the vault.

```sh
nexuscore vault unlock
```

```sh
nexuscore vault unlock --secret-stdin
```

#### `nexuscore vault lock`

Lock the vault.

```sh
nexuscore vault lock
```

```sh
nexuscore vault lock
```


### provider

#### `nexuscore provider support`

Which providers each harness accepts, and the config fields involved.

```sh
nexuscore provider support
```

```sh
nexuscore provider support --json
```

#### `nexuscore provider list`

List providers (keys show only whether one is set, plus the last four).

```sh
nexuscore provider list
```

```sh
nexuscore provider list
```

#### `nexuscore provider create`

Create a provider.

You can include the key, but only through --secret-env or --secret-stdin. Plaintext on the command line lands in shell history, so the CLI will not take it.

```sh
nexuscore provider create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Name |
| `--protocol <string>` | required openai_compat \| anthropic_compat \| local | Protocol |
| `--base-url <string>` |  | Base URL |
| `--auth-type <string>` | api_key \| none | api_key or none |
| `--default-model <string>` |  | Default model |
| `--harness-scope <csv>` |  | Limit to these harnesses, comma-separated |
| `--models <json>` |  | Hand-written model catalog, a JSON array |

```sh
nexuscore provider create --name relay --protocol openai_compat --base-url https://example.com/v1 --secret-env RELAY_KEY
```

#### `nexuscore provider show`

One provider in full.

```sh
nexuscore provider show <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

```sh
nexuscore provider show <provider-id>
```

#### `nexuscore provider update`

Change a provider; by default the instances using it get their config regenerated at once.

```sh
nexuscore provider update <provider-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |
| `--name <string>` |  | Name |
| `--protocol <string>` | openai_compat \| anthropic_compat \| local | Protocol |
| `--base-url <string>` |  | Base URL |
| `--auth-type <string>` | api_key \| none | api_key or none |
| `--default-model <string>` |  | Default model |
| `--harness-scope <csv>` |  | Limit to these harnesses |
| `--models <json>` |  | Model catalog, a JSON array |
| `--apply-managed-config <boolean>` |  | Apply to instances immediately |

```sh
nexuscore provider update <provider-id> --default-model gpt-x
```

#### `nexuscore provider impact`

Which instances and sessions a change here would touch.

```sh
nexuscore provider impact <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

```sh
nexuscore provider impact <provider-id>
```

#### `nexuscore provider delete`

Delete a provider.

```sh
nexuscore provider delete <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore provider delete <provider-id> --yes
```

#### `nexuscore provider credential set`

Store or replace the key (write-only).

```sh
nexuscore provider credential set <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

```sh
nexuscore provider credential set <provider-id> --secret-env RELAY_KEY
```

#### `nexuscore provider credential import`

Import a key from an environment variable, an env file, or a plain file.

The server reads the file itself, so the key never passes through the CLI or your terminal.

```sh
nexuscore provider credential import <provider-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |
| `--env <string>` |  | Variable name in the server's environment |
| `--env-file <string>` |  | Path to an env file (needs --variable) |
| `--variable <string>` |  | Variable name inside the env file |
| `--raw-file <string>` |  | Path to a file holding only the key |

```sh
nexuscore provider credential import <provider-id> --raw-file ~/.config/relay.key
```

#### `nexuscore provider credential clear`

Remove the key.

```sh
nexuscore provider credential clear <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore provider credential clear <provider-id> --yes
```

#### `nexuscore provider proxy-credential set`

Store or replace proxy auth credentials (username:password or full proxy URL, write-only).

```sh
nexuscore provider proxy-credential set <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

```sh
nexuscore provider proxy-credential set <provider-id> --secret-env HTTPS_PROXY
```

#### `nexuscore provider proxy-credential import`

Import proxy auth credentials from env or file (full proxy URLs are stripped into the vault).

```sh
nexuscore provider proxy-credential import <provider-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |
| `--env <string>` |  | Variable name in the server's environment |
| `--env-file <string>` |  | Path to an env file (needs --variable) |
| `--variable <string>` |  | Variable name inside the env file |
| `--raw-file <string>` |  | Path to a file holding the proxy credential or URL |

```sh
nexuscore provider proxy-credential import <provider-id> --env HTTPS_PROXY
```

#### `nexuscore provider proxy-credential clear`

Remove the provider's proxy auth credential.

```sh
nexuscore provider proxy-credential clear <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore provider proxy-credential clear <provider-id> --yes
```

#### `nexuscore provider models fetch`

Fetch the model catalog upstream (only when you ask; hand-written entries survive).

```sh
nexuscore provider models fetch <provider-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <provider-id> | required | Provider id |

```sh
nexuscore provider models fetch <provider-id>
```

#### `nexuscore provider import cc-haha preview`

Probe cc-haha's existing providers read-only and preview them item by item (keys only as present or not).

Reads ~/.claude/cc-haha/providers.json by default. Entries it can't recognize say so; nothing gets guessed in.

```sh
nexuscore provider import cc-haha preview [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--path <string>` |  | Path to providers.json |

```sh
nexuscore provider import cc-haha preview
```

#### `nexuscore provider import cc-haha`

Import the cc-haha providers you name from the preview; keys go straight into the vault.

```sh
nexuscore provider import cc-haha [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--path <string>` |  | Path to providers.json |
| `--source-ids <csv>` |  | source_id values from the preview, comma-separated; omit for everything importable |
| `--include-keys <boolean>` |  | Bring keys along (default yes) |

```sh
nexuscore provider import cc-haha --source-ids minimax,deepseek
```


### instance

#### `nexuscore instance list`

List executor instances.

```sh
nexuscore instance list
```

```sh
nexuscore instance list
```

#### `nexuscore instance create`

Create an instance: harness × provider × defaults, with its own managed home.

```sh
nexuscore instance create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Name |
| `--harness <string>` | required | Harness id |
| `--provider <string>` | required | Provider id |
| `--slot <string>` |  | Install slot |
| `--profile <string>` |  | Profile |
| `--model <string>` |  | Default model |
| `--effort <string>` |  | Default effort |
| `--permission-preset <string>` |  | Default permission preset |
| `--quota-pool <string>` |  | Quota pool id |
| `--subscription-account <string>` |  | Subscription account id |
| `--enabled <boolean>` |  | Enabled |

```sh
nexuscore instance create --name cc-relay --harness claude-code --provider <provider-id>
```

#### `nexuscore instance show`

One instance in full.

```sh
nexuscore instance show <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance show <instance-id>
```

#### `nexuscore instance update`

Change an instance (the harness itself cannot change; clone for that).

```sh
nexuscore instance update <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--name <string>` |  | Name |
| `--provider <string>` |  | Provider id |
| `--slot <string>` |  | Install slot |
| `--profile <string>` |  | Profile |
| `--model <string>` |  | Default model |
| `--effort <string>` |  | Default effort |
| `--permission-preset <string>` |  | Default permission preset |
| `--quota-pool <string>` |  | Quota pool id |
| `--enabled <boolean>` |  | Enabled |
| `--apply-managed-config <boolean>` |  | Write managed config immediately |

```sh
nexuscore instance update <instance-id> --model gpt-x
```

#### `nexuscore instance clone`

Clone an instance (new id, new managed home, optionally a different provider).

```sh
nexuscore instance clone <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--name <string>` | required | New name |
| `--provider <string>` |  | Use this provider instead |

```sh
nexuscore instance clone <instance-id> --name cc-relay-2
```

#### `nexuscore instance delete`

Delete an instance.

```sh
nexuscore instance delete <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore instance delete <instance-id> --yes
```

#### `nexuscore instance impact`

Who a change here would touch.

```sh
nexuscore instance impact <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance impact <instance-id>
```

#### `nexuscore instance quota-pool`

Which quota pool it draws from, and what is left.

```sh
nexuscore instance quota-pool <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance quota-pool <instance-id>
```

#### `nexuscore instance capabilities`

Capabilities probed with this instance's real configuration.

```sh
nexuscore instance capabilities <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance capabilities <instance-id>
```

#### `nexuscore instance model-catalog`

Models this instance can pick from.

```sh
nexuscore instance model-catalog <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance model-catalog <instance-id>
```

#### `nexuscore instance effective-config`

The configuration that actually takes effect, and which layer set each value.

```sh
nexuscore instance effective-config <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance effective-config <instance-id>
```

#### `nexuscore instance connection-test`

Connection test in three tiers: local / auth / real_call.

real_call spends real quota. Without --confirm-real-call the server only explains the cost and runs nothing.

```sh
nexuscore instance connection-test <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--tier <string>` | required local \| auth \| real_call | Tier |
| `--confirm-real-call` |  | Yes, I know this costs money |
| `--model <string>` |  | Model for the real call |

```sh
nexuscore instance connection-test <instance-id> --tier local
```

#### `nexuscore instance native-assets`

What lives in this harness's native directories (skills, commands, config…).

```sh
nexuscore instance native-assets <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--workspace <string>` |  | Also inspect project-level assets in this workspace |

```sh
nexuscore instance native-assets <instance-id>
```

#### `nexuscore instance terminal-command`

What to type if you want this harness's native CLI in your own terminal.

```sh
nexuscore instance terminal-command <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance terminal-command <instance-id>
```

#### `nexuscore instance credential set`

Give the instance its own key (otherwise it uses the provider's).

```sh
nexuscore instance credential set <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance credential set <instance-id> --secret-env KEY
```

#### `nexuscore instance credential import`

Import an instance key from an environment variable or a file.

```sh
nexuscore instance credential import <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--env <string>` |  | Variable name in the server's environment |
| `--env-file <string>` |  | Path to an env file (needs --variable) |
| `--variable <string>` |  | Variable name inside the env file |
| `--raw-file <string>` |  | Path to a file holding only the key |

```sh
nexuscore instance credential import <instance-id> --raw-file ~/.config/key
```

#### `nexuscore instance credential clear`

Remove the instance's own key and fall back to the provider's.

```sh
nexuscore instance credential clear <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore instance credential clear <instance-id> --yes
```

#### `nexuscore instance proxy-credential set`

Store proxy auth credentials for an instance (write-only, injected into child env on run).

```sh
nexuscore instance proxy-credential set <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance proxy-credential set <instance-id> --secret-env HTTPS_PROXY
```

#### `nexuscore instance proxy-credential import`

Import instance proxy auth credentials from env or file (full URL stripped automatically).

```sh
nexuscore instance proxy-credential import <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--env <string>` |  | Variable name in the server's environment |
| `--env-file <string>` |  | Path to an env file (needs --variable) |
| `--variable <string>` |  | Variable name inside the env file |
| `--raw-file <string>` |  | Path to a file holding the proxy credential or URL |

```sh
nexuscore instance proxy-credential import <instance-id> --env HTTPS_PROXY
```

#### `nexuscore instance proxy-credential clear`

Remove the instance's proxy auth credential.

```sh
nexuscore instance proxy-credential clear <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore instance proxy-credential clear <instance-id> --yes
```

#### `nexuscore instance managed-config`

Managed config plan and drift (what changed outside NexusCore).

```sh
nexuscore instance managed-config <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance managed-config <instance-id>
```

#### `nexuscore instance managed-config apply`

Write the managed config for real.

```sh
nexuscore instance managed-config apply <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--drift-resolution <string>` | accept_external \| restore_managed \| manual_merge | What to do about external edits |

```sh
nexuscore instance managed-config apply <instance-id>
```

#### `nexuscore instance managed-config history`

Managed config history.

```sh
nexuscore instance managed-config history <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance managed-config history <instance-id>
```

#### `nexuscore instance managed-config rollback`

Roll the managed config back.

```sh
nexuscore instance managed-config rollback <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--version <number>` |  | Version to roll back to |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore instance managed-config rollback <instance-id> --yes
```

#### `nexuscore instance auth-probe`

Probe the sign-in state (zero cost; no model request).

```sh
nexuscore instance auth-probe <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance auth-probe <instance-id>
```

#### `nexuscore instance login-attempts`

Sign-in attempts for this instance.

```sh
nexuscore instance login-attempts <instance-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |

```sh
nexuscore instance login-attempts <instance-id>
```


### quota-pool

#### `nexuscore quota-pool list`

List quota pools.

```sh
nexuscore quota-pool list
```

```sh
nexuscore quota-pool list
```

#### `nexuscore quota-pool create`

Create a quota pool.

```sh
nexuscore quota-pool create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Name |
| `--note <string>` |  | Note |

```sh
nexuscore quota-pool create --name main
```

#### `nexuscore quota-pool show`

One quota pool.

```sh
nexuscore quota-pool show <pool-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pool-id> | required | Pool id |

```sh
nexuscore quota-pool show <pool-id>
```

#### `nexuscore quota-pool supply`

What the pool can supply right now (subscription windows and API balance counted separately).

```sh
nexuscore quota-pool supply <pool-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pool-id> | required | Pool id |

```sh
nexuscore quota-pool supply <pool-id>
```

#### `nexuscore quota-pool delete`

Delete a quota pool.

```sh
nexuscore quota-pool delete <pool-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pool-id> | required | Pool id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore quota-pool delete <pool-id> --yes
```


### account

#### `nexuscore account list`

List subscription accounts (only the hints you recorded; no credentials).

```sh
nexuscore account list
```

```sh
nexuscore account list
```

#### `nexuscore account create`

Record a subscription account.

```sh
nexuscore account create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Name |
| `--harness <string>` | required | Harness id |
| `--account-hint <string>` |  | Account hint (never a password) |
| `--plan <string>` |  | Plan |
| `--quota-pool <string>` |  | Quota pool id |
| `--windows <json>` |  | Quota windows, a JSON array |

```sh
nexuscore account create --name cc-max --harness claude-code
```

#### `nexuscore account update`

Change a subscription account record.

```sh
nexuscore account update <account-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <account-id> | required | Account id |
| `--name <string>` |  | Name |
| `--account-hint <string>` |  | Account hint |
| `--plan <string>` |  | Plan |
| `--quota-pool <string>` |  | Quota pool id |
| `--windows <json>` |  | Quota windows, a JSON array |

```sh
nexuscore account update <account-id> --plan max
```

#### `nexuscore account delete`

Delete the record (the official account itself is untouched).

```sh
nexuscore account delete <account-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <account-id> | required | Account id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore account delete <account-id> --yes
```


### settings

#### `nexuscore settings defaults`

Global defaults.

```sh
nexuscore settings defaults
```

```sh
nexuscore settings defaults
```

#### `nexuscore settings defaults-set`

Change global defaults.

```sh
nexuscore settings defaults-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--default-instance <string>` |  | Instance preselected for new sessions |
| `--config-history-keep <number>` |  | Managed config versions to keep (1..200) |
| `--config-history-in-backup <boolean>` |  | Include config history in backups |

```sh
nexuscore settings defaults-set --config-history-keep 30
```


### approval

#### `nexuscore approval list`

The unified approval inbox: tools, budgets, team escalations and memory rules together.

```sh
nexuscore approval list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--status <string>` | pending \| approved \| denied \| expired \| cancelled | Status |
| `--kind <string>` |  | Kind |
| `--session <string>` |  | Only this session |
| `--limit <number>` |  | Maximum rows to return (1..500) |

```sh
nexuscore approval list --status pending
```

#### `nexuscore approval show`

One approval in detail: who wants what, and where the risk is.

```sh
nexuscore approval show <approval-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <approval-id> | required | Approval id |

```sh
nexuscore approval show <approval-id>
```

#### `nexuscore approval decide`

Decide one item (the CLI fetches the action hash and version; you do not copy them).

Fetching first is not a shortcut: the action hash is the server's receipt for the exact action you saw, so if the item changed in between, the server refuses with exit code 6. Agents cannot reach the endpoint behind this command at all.

```sh
nexuscore approval decide <approval-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <approval-id> | required | Approval id |
| `--decision <string>` | required allow_once \| allow_session \| allow_modified \| deny | Decision |
| `--reason <string>` |  | Reason, kept in the audit trail |
| `--modified-input <json>` |  | Full replacement input for allow_modified, as JSON |

```sh
nexuscore approval decide <approval-id> --decision allow_once
```


### budget

#### `nexuscore budget ledger`

Global ledger summary.

Usage sources stay separate: provider-reported, estimated and simulated never merge into one number.

```sh
nexuscore budget ledger [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--from <string>` |  | Start time, ISO |
| `--to <string>` |  | End time, ISO |

```sh
nexuscore budget ledger
```

#### `nexuscore budget receipts`

Budget receipts: every reservation, settlement and release.

```sh
nexuscore budget receipts [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--status <string>` |  | Status |
| `--entry <string>` |  | Entry point (session, team, mission…) |
| `--mission <string>` |  | Mission id |
| `--team <string>` |  | Team id |
| `--session <string>` |  | Session id |
| `--limit <number>` |  | Maximum rows to return (1..500) |

```sh
nexuscore budget receipts --limit 20
```

#### `nexuscore budget global-pool-set`

Set the global budget pool.

The single budget gate lives on the server; the CLI only edits its configuration. The interactive reserve is yours — background work cannot eat it.

```sh
nexuscore budget global-pool-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--hard-limit-tokens <number>` |  | Hard limit in tokens |
| `--period <string>` | none \| daily \| weekly \| monthly | Period |
| `--interactive-reserve-tokens <number>` |  | Tokens reserved for interactive use |

```sh
nexuscore budget global-pool-set --hard-limit-tokens 5000000 --period monthly
```


### team

#### `nexuscore team list`

List teams.

```sh
nexuscore team list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--parent-session <string>` |  | Only teams opened by this session |

```sh
nexuscore team list
```

#### `nexuscore team create`

Create a team: one lead, plus as many members as you name.

Members come in as repeated --member JSON, or add them afterwards with `team member add`. --body-file also works for the whole request.

```sh
nexuscore team create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Team name |
| `--parent-session <string>` | required | Parent session id |
| `--lead-name <string>` | required | Member name |
| `--lead-harness <string>` | required | Harness id |
| `--lead-instance <string>` |  | Instance id (the provider comes through it) |
| `--lead-model <string>` |  | Model |
| `--lead-effort <string>` |  | Effort |
| `--lead-permission-mode <string>` |  | Permission preset or native mode |
| `--lead-slot <string>` |  | Install slot |
| `--lead-profile <string>` |  | Profile |
| `--lead-writable-scope <csv>` |  | Writable paths, comma-separated |
| `--lead-workspace <string>` |  | The member's own project directory; omit to inherit the team's |
| `--member <json>` |  | One member as JSON (name, harness_id…); repeatable |
| `--max-messages <number>` |  | Message cap |
| `--max-members <number>` |  | Member cap |
| `--discussion-turn-budget <number>` |  | Turns allowed per discussion stretch |
| `--workspace <string>` |  | Project directory; omit to inherit the parent session's. A team without one can only discuss |

```sh
nexuscore team create --name squad --parent-session <session-id> --lead-name lead --lead-harness mock
```

#### `nexuscore team show`

Team detail: members, tasks, state.

```sh
nexuscore team show <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team show <team-id>
```

#### `nexuscore team update`

Change team settings, or release a discussion held by its turn budget.

```sh
nexuscore team update <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--name <string>` |  | Name |
| `--max-messages <number>` |  | Message cap |
| `--max-members <number>` |  | Member cap |
| `--discussion-turn-budget <number>` |  | Discussion turn budget |
| `--broadcast-cooldown-seconds <number>` |  | Broadcast cooldown in seconds |
| `--release-discussion` |  | Reset this stretch's counter so pending deliveries continue |

```sh
nexuscore team update <team-id> --release-discussion
```

#### `nexuscore team pause`

Pause the team.

```sh
nexuscore team pause <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team pause <team-id>
```

#### `nexuscore team resume`

Resume the team.

```sh
nexuscore team resume <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team resume <team-id>
```

#### `nexuscore team archive`

Archive the team.

```sh
nexuscore team archive <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore team archive <team-id> --yes
```

#### `nexuscore team complete`

Complete the team.

```sh
nexuscore team complete <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--summary <string>` |  | Closing summary |
| `--force` |  | Close even with unfinished tasks |

```sh
nexuscore team complete <team-id> --summary done
```

#### `nexuscore team events`

Team event stream (supports tail and before_seq).

```sh
nexuscore team events <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--after-seq <number>` |  | Only events after this sequence number |
| `--before-seq <number>` |  | Events before this seq |
| `--tail <boolean>` |  | Fetch the latest tail page |
| `--limit <number>` |  | Maximum rows to return (1..1000) |

```sh
nexuscore team events <team-id> --tail true --limit 50
```

#### `nexuscore team policy`

Dispatch policy and isolation mode.

```sh
nexuscore team policy <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team policy <team-id>
```

#### `nexuscore team policy-set`

Change the dispatch policy.

```sh
nexuscore team policy-set <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | Strategy |
| `--weights <json>` |  | Weights, as JSON |
| `--default-auto-dispatch <boolean>` |  | Auto-dispatch new tasks by default |
| `--isolation-mode <string>` | auto \| worktree \| copy \| write-lock \| shared | Isolation mode |
| `--auto-merge <boolean>` |  | Merge isolations automatically |
| `--no-isolation-ack` |  | Required with shared: you know every member writes straight into the main workspace |

```sh
nexuscore team policy-set <team-id> --strategy quality
```

#### `nexuscore team budget`

Team budget status.

```sh
nexuscore team budget <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team budget <team-id>
```

#### `nexuscore team budget-set`

Change the team budget.

```sh
nexuscore team budget-set <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--hard-cap-tokens <number>` |  | Hard cap |
| `--soft-cap-tokens <number>` |  | Soft cap |
| `--unknown-reserve-tokens <number>` |  | Reserve when usage is unknown |
| `--period <string>` | none \| daily \| weekly \| monthly | Period |
| `--member-caps <json>` |  | Per-member caps as JSON (member id → tokens) |

```sh
nexuscore team budget-set <team-id> --hard-cap-tokens 1000000
```

#### `nexuscore team reservations`

The team's budget reservations.

```sh
nexuscore team reservations <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--status <string>` |  | reserved / settled / released |
| `--limit <number>` |  | Maximum rows to return (1..500) |

```sh
nexuscore team reservations <team-id>
```

#### `nexuscore team approvals`

Escalations from this team.

```sh
nexuscore team approvals <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team approvals <team-id>
```

#### `nexuscore team member add`

Add a member.

```sh
nexuscore team member add <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--name <string>` | required | Member name |
| `--harness <string>` | required | Harness id |
| `--instance <string>` |  | Instance id (the provider comes through it) |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--permission-mode <string>` |  | Permission preset or native mode |
| `--slot <string>` |  | Install slot |
| `--profile <string>` |  | Profile |
| `--writable-scope <csv>` |  | Writable paths, comma-separated |
| `--workspace <string>` |  | The member's own project directory; omit to inherit the team's |

```sh
nexuscore team member add <team-id> --name scout --harness mock
```

#### `nexuscore team member update`

Change a member's configuration.

```sh
nexuscore team member update <team-id> <member-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |
| `--name <string>` |  | Member name |
| `--harness <string>` |  | Harness id |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--permission-mode <string>` |  | Permission preset or native mode |
| `--slot <string>` |  | Install slot |
| `--profile <string>` |  | Profile |
| `--writable-scope <csv>` |  | Writable paths, comma-separated |
| `--workspace <string>` |  | The member's own project directory; omit to inherit the team's |

```sh
nexuscore team member update <team-id> <member-id> --model gpt-x
```

#### `nexuscore team member pause`

Pause a member.

```sh
nexuscore team member pause <team-id> <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |

```sh
nexuscore team member pause <team-id> <member-id>
```

#### `nexuscore team member resume`

Resume a member.

```sh
nexuscore team member resume <team-id> <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |

```sh
nexuscore team member resume <team-id> <member-id>
```

#### `nexuscore team member remove`

Remove a member.

```sh
nexuscore team member remove <team-id> <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore team member remove <team-id> <member-id> --yes
```

#### `nexuscore team member replace`

Replace a member, optionally handing the tasks over.

```sh
nexuscore team member replace <team-id> <member-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |
| `--member-name <string>` | required | Member name |
| `--member-harness <string>` | required | Harness id |
| `--member-instance <string>` |  | Instance id (the provider comes through it) |
| `--member-model <string>` |  | Model |
| `--member-effort <string>` |  | Effort |
| `--member-permission-mode <string>` |  | Permission preset or native mode |
| `--member-slot <string>` |  | Install slot |
| `--member-profile <string>` |  | Profile |
| `--member-writable-scope <csv>` |  | Writable paths, comma-separated |
| `--member-workspace <string>` |  | The member's own project directory; omit to inherit the team's |
| `--transfer-tasks <boolean>` |  | Transfer tasks to the replacement |

```sh
nexuscore team member replace <team-id> <member-id> --member-name scout2 --member-harness mock
```

#### `nexuscore team member inbox`

A member's inbox: where each delivery stands.

```sh
nexuscore team member inbox <team-id> <member-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |
| `--status <string>` |  | pending / claimed / delivered / quarantined / failed |

```sh
nexuscore team member inbox <team-id> <member-id>
```

#### `nexuscore team member inbox-repair`

Repair deliveries stuck in the inbox.

```sh
nexuscore team member inbox-repair <team-id> <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <member-id> | required | Member id |

```sh
nexuscore team member inbox-repair <team-id> <member-id>
```

#### `nexuscore team member instance`

The instance a member references.

```sh
nexuscore team member instance <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <member-id> | required | Member id |

```sh
nexuscore team member instance <member-id>
```

#### `nexuscore team member instance unbind`

Unbind a member's instance.

```sh
nexuscore team member instance unbind <member-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <member-id> | required | Member id |

```sh
nexuscore team member instance unbind <member-id>
```

#### `nexuscore team task create`

Create a task.

```sh
nexuscore team task create <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--title <string>` | required | Title |
| `--description <string>` | required | What to do |
| `--acceptance <string>` |  | Acceptance criteria |
| `--assignee <string>` |  | Assignee member id |
| `--priority <number>` |  | Priority, 0..1000 |
| `--depends-on <csv>` |  | Task ids this depends on |
| `--writable-scope <csv>` |  | Writable paths |
| `--max-attempts <number>` |  | Maximum attempts |
| `--auto-dispatch <boolean>` |  | Dispatch automatically |
| `--task-kind <string>` | work \| exploration | work / exploration (exploration takes the light gate, which is still a gate) |
| `--acceptance-checks <json>` |  | Program acceptance as a JSON array: [{kind:'command',command:'pnpm test'}] / file_exists / artifact |
| `--include-dirty-workspace` |  | Bring uncommitted changes into the isolation (off by default) |

```sh
nexuscore team task create <team-id> --title fix --description 'fix the parser' --auto-dispatch false
```

#### `nexuscore team task list`

List tasks.

```sh
nexuscore team task list <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team task list <team-id>
```

#### `nexuscore team task update`

Change a task.

```sh
nexuscore team task update <team-id> <task-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |
| `--title <string>` |  | Title |
| `--description <string>` |  | What to do |
| `--acceptance <string>` |  | Acceptance criteria |
| `--assignee <string>` |  | Assignee |
| `--priority <number>` |  | Priority |
| `--depends-on <csv>` |  | Dependencies |
| `--writable-scope <csv>` |  | Writable paths |
| `--max-attempts <number>` |  | Maximum attempts |
| `--auto-dispatch <boolean>` |  | Auto-dispatch |
| `--task-kind <string>` | work \| exploration | work / exploration (exploration takes the light gate, which is still a gate) |
| `--acceptance-checks <json>` |  | Program acceptance as a JSON array: [{kind:'command',command:'pnpm test'}] / file_exists / artifact |
| `--include-dirty-workspace` |  | Bring uncommitted changes into the isolation (off by default) |

```sh
nexuscore team task update <team-id> <task-id> --priority 10
```

#### `nexuscore team task cancel`

Cancel a task.

```sh
nexuscore team task cancel <team-id> <task-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |

```sh
nexuscore team task cancel <team-id> <task-id>
```

#### `nexuscore team task attempts`

Every attempt at this task, and how each ended.

```sh
nexuscore team task attempts <team-id> <task-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |

```sh
nexuscore team task attempts <team-id> <task-id>
```

#### `nexuscore team task reassign`

Reassign, either to someone you name or whoever the dispatcher picks.

```sh
nexuscore team task reassign <team-id> <task-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |
| `--member <string>` |  | Member id |
| `--auto` |  | Let the dispatcher choose |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | Strategy |

```sh
nexuscore team task reassign <team-id> <task-id> --auto
```

#### `nexuscore team task isolations`

The task's isolations (worktree, copy, write lock).

```sh
nexuscore team task isolations <team-id> <task-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |

```sh
nexuscore team task isolations <team-id> <task-id>
```

#### `nexuscore team task diff`

What the member changed: the real diff, plus both versions of any conflict.

```sh
nexuscore team task diff <team-id> <task-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |
| `--isolation <string>` |  | Isolation id |

```sh
nexuscore team task diff <team-id> <task-id>
```

#### `nexuscore team task acceptance`

The program acceptance ledger: real exit codes and output for every check.

```sh
nexuscore team task acceptance <team-id> <task-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |

```sh
nexuscore team task acceptance <team-id> <task-id>
```

#### `nexuscore team task handoffs`

Handoff packages for this task.

```sh
nexuscore team task handoffs <team-id> <task-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <task-id> | required | Task id |

```sh
nexuscore team task handoffs <team-id> <task-id>
```

#### `nexuscore team acceptance-commands`

Acceptance commands this project remembers (only ones you approved).

```sh
nexuscore team acceptance-commands <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team acceptance-commands <team-id>
```

#### `nexuscore team message`

Send a team message as a member (direct or broadcast).

This is the owner sending on someone's behalf. Members send their own messages through the turn tool bridge, where the server signs the identity.

```sh
nexuscore team message <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--from <string>` | required | Sending member id |
| `--kind <string>` | required dm \| broadcast | dm or broadcast |
| `--to <string>` |  | Recipient for a direct message |
| `--body-text <string>` | required | Message body |
| `--client-message-id <string>` |  | Idempotency key |
| `--in-reply-to <string>` |  | Message being replied to |

```sh
nexuscore team message <team-id> --from <lead-id> --kind broadcast --body-text 'standup in five'
```

#### `nexuscore team identity`

List NexusCore-issued team identity metadata (fingerprint and scopes only, no plaintext tokens).

```sh
nexuscore team identity <team-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |

```sh
nexuscore team identity <team-id>
```

#### `nexuscore team identity-rotate`

Rotate the self-issued team identity token for the lead or a member (plaintext shown once).

```sh
nexuscore team identity-rotate <team-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| `--member <string>` |  | Member id; omit to rotate the lead's token |

```sh
nexuscore team identity-rotate <team-id>
```

#### `nexuscore team message-verify`

Verify a team message's identity source, credential binding, and integrity digest.

```sh
nexuscore team message-verify <team-id> <message-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <team-id> | required | Team id |
| <message-id> | required | Message id |

```sh
nexuscore team message-verify <team-id> <message-id>
```


### dispatch

#### `nexuscore dispatch recommend`

Ask the dispatcher who should take this work, and why.

Unverified capabilities do not satisfy a requirement by default. You can allow them explicitly, and the warning stays attached.

```sh
nexuscore dispatch recommend [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--team <string>` | required | Team id |
| `--task <string>` |  | Task id |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | Strategy |
| `--task-kind <string>` |  | Task kind |
| `--paths <csv>` |  | Touched file paths, comma-separated (matches routing rules) |
| `--exclude <csv>` |  | Members to exclude |
| `--required-capabilities <csv>` |  | Required capabilities |
| `--allow-unverified-capabilities` |  | Count unverified capabilities (with a warning) |

```sh
nexuscore dispatch recommend --team <team-id>
```

#### `nexuscore dispatch rules`

List all editable model/harness routing rules (by priority descending).

```sh
nexuscore dispatch rules
```

```sh
nexuscore dispatch rules
```

#### `nexuscore dispatch rule-show`

Show details of one routing rule.

```sh
nexuscore dispatch rule-show <rule-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <rule-id> | required | Rule id |

```sh
nexuscore dispatch rule-show <rule-id>
```

#### `nexuscore dispatch rule-create`

Create a model/harness routing rule (by task kind or path globs).

```sh
nexuscore dispatch rule-create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Rule name |
| `--enabled <boolean>` |  | Enabled (default true) |
| `--priority <number>` |  | Priority (higher wins, default 100) |
| `--task-kind <string>` |  | Task kind (e.g. ui/backend/docs/*) |
| `--path-globs <csv>` |  | Path globs, comma-separated |
| `--target-harness <string>` |  | Target harness id |
| `--target-model <string>` |  | Target model id |
| `--target-member <string>` |  | Target member name |
| `--reason <string>` |  | Reason note |

```sh
nexuscore dispatch rule-create --name ui-to-codex --path-globs 'apps/desktop/renderer/**' --target-harness codex
```

#### `nexuscore dispatch rule-update`

Update a routing rule; takes effect immediately on the next dispatch.

```sh
nexuscore dispatch rule-update <rule-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <rule-id> | required | Rule id |
| `--name <string>` |  | Rule name |
| `--enabled <boolean>` |  | Enabled |
| `--priority <number>` |  | Priority |
| `--task-kind <string>` |  | Task kind |
| `--path-globs <csv>` |  | Path globs, comma-separated |
| `--target-harness <string>` |  | Target harness id |
| `--target-model <string>` |  | Target model id |
| `--target-member <string>` |  | Target member name |
| `--reason <string>` |  | Reason note |

```sh
nexuscore dispatch rule-update <rule-id> --enabled false
```

#### `nexuscore dispatch rule-delete`

Delete a routing rule.

```sh
nexuscore dispatch rule-delete <rule-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <rule-id> | required | Rule id |

```sh
nexuscore dispatch rule-delete <rule-id>
```

#### `nexuscore dispatch rule-match`

Preview which routing rule matches a task kind or file paths.

```sh
nexuscore dispatch rule-match [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--task-kind <string>` |  | Task kind |
| `--paths <csv>` |  | File paths, comma-separated |

```sh
nexuscore dispatch rule-match --paths apps/server/src/db.ts
```


### mission

#### `nexuscore mission list`

List missions.

```sh
nexuscore mission list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--status <string>` |  | Status |
| `--limit <number>` |  | Maximum rows to return (1..200) |

```sh
nexuscore mission list
```

#### `nexuscore mission create`

Create a mission; the CLI fills the contract fields you rarely change, and the help shows every default.

For metrics, resources and wake policy, --body-file with the whole contract is easiest. Options override the same fields in the file.

```sh
nexuscore mission create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--title <string>` | required | Title |
| `--purpose <string>` | required | Why this exists |
| `--objective <string>` | required | What success looks like |
| `--deadline <string>` |  | Deadline, ISO |
| `--review-interval <string>` |  | Review interval |
| `--scope <csv>` |  | Scope, comma-separated |
| `--non-goals <csv>` |  | Explicit non-goals |
| `--decision-authority <string>` | strict_supervision \| collaborative_delegation \| autonomous_operation \| free_evolution | Decision authority preset |
| `--behavior-tendency <string>` | faithful_executor \| independent_partner \| critical_expert \| creative_explorer | Behavior tendency |
| `--resource-strategy <string>` | frontier \| lean | frontier or lean |
| `--metrics <json>` |  | Metrics, a JSON array |
| `--wake-policy <json>` |  | Wake policy, as JSON |
| `--completion-policy <json>` |  | Completion policy, as JSON |
| `--lead <json>` |  | Lead choice as JSON |
| `--budget <json>` |  | Budget as JSON |
| `--stop-conditions <csv>` |  | Stop conditions |
| `--autonomous-decisions <csv>` |  | May decide alone |
| `--must-ask-user <csv>` |  | Must ask you |
| `--max-team-members <number>` |  | Member cap including lead |
| `--fresh-eyes-every-cycles <number>` |  | Blind review every N cycles |

```sh
nexuscore mission create --title 'keep CI green' --purpose 'stop silent breakage' --objective 'both gates green for a month'
```

#### `nexuscore mission show`

Mission detail and the current contract version.

```sh
nexuscore mission show <mission-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |

```sh
nexuscore mission show <mission-id>
```

#### `nexuscore mission contract-set`

Revise the contract (base_version guards against a stale edit).

Reading the whole contract from --body-file is safest: save `mission show --json` and edit that.

```sh
nexuscore mission contract-set <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--base-version <number>` | required | Version you are editing |
| `--contract <json>` | required | The full contract, as JSON |
| `--change-summary <string>` |  | What changed |

```sh
nexuscore mission contract-set <mission-id> --body-file contract.json
```

#### `nexuscore mission start`

Start the mission.

```sh
nexuscore mission start <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--reason <string>` |  | Reason, recorded in the mission events |

```sh
nexuscore mission start <mission-id>
```

#### `nexuscore mission pause`

Pause the mission.

```sh
nexuscore mission pause <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--reason <string>` |  | Reason, recorded in the mission events |
| `--finish-current-turn <boolean>` |  | Let running turns finish this turn first (default: cancel at once) |

```sh
nexuscore mission pause <mission-id>
```

#### `nexuscore mission resume`

Resume the mission.

```sh
nexuscore mission resume <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--reason <string>` |  | Reason, recorded in the mission events |

```sh
nexuscore mission resume <mission-id>
```

#### `nexuscore mission stop`

Stop the mission.

```sh
nexuscore mission stop <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--reason <string>` |  | Reason, recorded in the mission events |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore mission stop <mission-id> --yes
```

#### `nexuscore mission wake`

Wake it now (this spends quota, and the budget gate still applies).

```sh
nexuscore mission wake <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--reason <string>` |  | Why now |
| `--client-request-id <string>` |  | Idempotency key |

```sh
nexuscore mission wake <mission-id>
```

#### `nexuscore mission events`

Mission event stream (supports tail and before_seq).

```sh
nexuscore mission events <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--after-seq <number>` |  | Only events after this sequence number |
| `--before-seq <number>` |  | Events before this seq |
| `--tail <boolean>` |  | Fetch the latest tail page |
| `--limit <number>` |  | Maximum rows to return (1..500) |

```sh
nexuscore mission events <mission-id> --tail true --limit 50
```

#### `nexuscore mission insights`

Mission insights: cycles, tasks, budget, memory, reviews, decisions.

```sh
nexuscore mission insights <mission-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |

```sh
nexuscore mission insights <mission-id>
```

#### `nexuscore mission budget`

Mission budget.

```sh
nexuscore mission budget <mission-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |

```sh
nexuscore mission budget <mission-id>
```

#### `nexuscore mission budget-set`

Change the mission budget (daily and monthly are real periods).

```sh
nexuscore mission budget-set <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--hard-limit-tokens <number>` |  | Hard limit; 0 grants nothing |
| `--period <string>` | daily \| weekly \| monthly \| mission_total \| none | Period |

```sh
nexuscore mission budget-set <mission-id> --hard-limit-tokens 2000000 --period monthly
```

#### `nexuscore mission budget-increase`

Request more budget; it becomes a decision for you to approve.

```sh
nexuscore mission budget-increase <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--amount-tokens <number>` | required | How much |
| `--reason <string>` | required | Why |
| `--purpose <string>` |  | What it is for |
| `--expected-benefit <string>` |  | Expected benefit |
| `--evidence <string>` |  | Evidence |
| `--alternative-if-rejected <string>` |  | The alternative if you say no |

```sh
nexuscore mission budget-increase <mission-id> --amount-tokens 500000 --reason 'release week'
```

#### `nexuscore mission decisions`

This mission's entries in the decision center.

```sh
nexuscore mission decisions <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--status <string>` |  | Status |

```sh
nexuscore mission decisions <mission-id>
```

#### `nexuscore mission decision-create`

Create a decision by hand.

```sh
nexuscore mission decision-create <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--kind <string>` | required approval \| budget_increase \| contract_change \| policy_change \| release \| other | Kind |
| `--title <string>` | required | Title |
| `--background <string>` |  | Background |
| `--why-now <string>` |  | Why now |
| `--options <json>` |  | Options, a JSON array |
| `--risks <csv>` |  | Risks, comma-separated |
| `--cost-impact-tokens <number>` |  | Cost impact in tokens |

```sh
nexuscore mission decision-create <mission-id> --kind other --title 'pick a name'
```

#### `nexuscore mission decision-respond`

Respond to a decision (a budget increase can be partly approved).

```sh
nexuscore mission decision-respond <mission-id> <decision-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| <decision-id> | required | Decision id |
| `--response <string>` | required approve \| reject \| defer \| request_more_info \| modify | Response |
| `--option <string>` |  | Chosen option id |
| `--conditions <string>` |  | Conditions |
| `--approved-amount-tokens <number>` |  | Approve only this much |

```sh
nexuscore mission decision-respond <mission-id> <decision-id> --response approve
```

#### `nexuscore mission policy-evaluate`

Ask the policy engine whether an action is allowed under the current authority.

```sh
nexuscore mission policy-evaluate <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--request <json>` | required | Policy request as JSON (the CLI fills mission_id) |

```sh
nexuscore mission policy-evaluate <mission-id> --body-file action.json
```

#### `nexuscore mission fresh-eyes`

Fresh-eyes review runs.

```sh
nexuscore mission fresh-eyes <mission-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |

```sh
nexuscore mission fresh-eyes <mission-id>
```

#### `nexuscore mission fresh-eyes-run`

Run a blind review (blocked when isolation checks fail).

```sh
nexuscore mission fresh-eyes-run <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--harness <string>` |  | Harness id |
| `--instance <string>` |  | Instance id (preferred) |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--focus <string>` |  | Focus |
| `--allow-downgrade <boolean>` |  | Run anyway as an ordinary review |
| `--prepare-only <boolean>` |  | Only prepare, do not run |

```sh
nexuscore mission fresh-eyes-run <mission-id> --instance <instance-id>
```

#### `nexuscore mission fresh-eyes-findings`

Findings from one review.

```sh
nexuscore mission fresh-eyes-findings <mission-id> <run-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| <run-id> | required | Review run id |

```sh
nexuscore mission fresh-eyes-findings <mission-id> <run-id>
```

#### `nexuscore mission intake-start`

Start a contract conversation from one vision; the lead itself asks.

```sh
nexuscore mission intake-start [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--vision <string>` | required | Vision |
| `--session <string>` |  | Use an existing ordinary session as the lead |
| `--instance <string>` |  | Instance id |
| `--harness <string>` |  | Harness id |
| `--model <string>` |  | Model |
| `--workspace <string>` |  | Workspace |
| `--rehearsal <boolean>` |  | Explicit mock rehearsal |
| `--timezone <string>` |  | IANA timezone |

```sh
nexuscore mission intake-start --vision 'keep CI green long term' --instance <instance-id>
```

#### `nexuscore mission intake-list`

Contract conversations in progress.

```sh
nexuscore mission intake-list
```

```sh
nexuscore mission intake-list
```

#### `nexuscore mission intake-show`

Questions, draft, and what is missing.

```sh
nexuscore mission intake-show <intake-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <intake-id> | required | Intake id |

```sh
nexuscore mission intake-show <intake-id>
```

#### `nexuscore mission intake-answer`

Answer the questions.

```sh
nexuscore mission intake-answer <intake-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <intake-id> | required | Intake id |
| `--text <string>` | required | Answer |

```sh
nexuscore mission intake-answer <intake-id> --text 'weekly budget five million'
```

#### `nexuscore mission intake-confirm`

Confirm and create; the lead is the session you talked with.

```sh
nexuscore mission intake-confirm <intake-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <intake-id> | required | Intake id |
| `--contract <json>` |  | Edited contract JSON |
| `--budget <json>` |  | Budget JSON |
| `--lead <json>` |  | Lead override JSON |
| `--start <boolean>` |  | Start immediately |

```sh
nexuscore mission intake-confirm <intake-id> --start true
```

#### `nexuscore mission intake-abandon`

Abandon the conversation.

```sh
nexuscore mission intake-abandon <intake-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <intake-id> | required | Intake id |

```sh
nexuscore mission intake-abandon <intake-id>
```

#### `nexuscore mission feedback`

Send feedback or material; the next cycle really reads it.

```sh
nexuscore mission feedback <mission-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| `--content <string>` | required | Content |
| `--source <string>` | user \| manual | user or manual |
| `--wake <boolean>` |  | Wake a cycle too |

```sh
nexuscore mission feedback <mission-id> --content 'prioritize the redstone note' --wake true
```

#### `nexuscore mission feedback-list`

Feedback queue and consumption.

```sh
nexuscore mission feedback-list <mission-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |

```sh
nexuscore mission feedback-list <mission-id>
```


### memory

#### `nexuscore memory scope list`

Memory scopes.

```sh
nexuscore memory scope list
```

```sh
nexuscore memory scope list
```

#### `nexuscore memory scope create`

Create a scope.

```sh
nexuscore memory scope create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--kind <string>` | required user \| project \| team \| agent \| mission | Kind |
| `--owner <string>` | required | Owner identifier |
| `--name <string>` | required | Name |
| `--access-policy <string>` | owner_only \| granted | owner_only or granted |

```sh
nexuscore memory scope create --kind project --owner my-repo --name 'my repo'
```

#### `nexuscore memory scope index`

The scope index — the same thing a model would be given.

```sh
nexuscore memory scope index <scope-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| `--max-tokens <number>` |  | Index budget, 100..8000 |

```sh
nexuscore memory scope index <scope-id>
```

#### `nexuscore memory scope export`

Export a scope (save --json to a file; `memory import` reads it back).

```sh
nexuscore memory scope export <scope-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |

```sh
nexuscore memory scope export <scope-id> --json > scope.json
```

#### `nexuscore memory scope grants`

Who may read, write and forget.

```sh
nexuscore memory scope grants <scope-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |

```sh
nexuscore memory scope grants <scope-id>
```

#### `nexuscore memory scope grant`

Grant access explicitly.

```sh
nexuscore memory scope grant <scope-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| `--principal-kind <string>` | required owner \| session \| agent \| team \| mission | Principal kind |
| `--principal <string>` | required | Principal id |
| `--can-read <boolean>` |  | May read |
| `--can-write <boolean>` |  | May write |
| `--can-forget <boolean>` |  | May forget |

```sh
nexuscore memory scope grant <scope-id> --principal-kind session --principal <session-id> --can-read true
```

#### `nexuscore memory scope revoke`

Revoke an explicit share (automatic grants belong to the binder, and the server says so).

```sh
nexuscore memory scope revoke <scope-id> <principal-kind> <principal-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <principal-kind> | required | Principal kind |
| <principal-id> | required | Principal id |

```sh
nexuscore memory scope revoke <scope-id> session <session-id>
```

#### `nexuscore memory project-link`

Link a workspace to an existing project (for worktrees NexusCore cannot recognize).

```sh
nexuscore memory project-link [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--workspace <string>` | required | Workspace path |
| `--project <string>` |  | Project id |
| `--scope <string>` |  | Or a scope id directly |

```sh
nexuscore memory project-link --workspace . --scope <scope-id>
```

#### `nexuscore memory search`

Search memory (the same retrieval the models use).

```sh
nexuscore memory search [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--scope <string>` | required | Scope id |
| `--query <string>` | required | What to look for |
| `--limit <number>` |  | Maximum hits |
| `--type <string>` | user \| feedback \| project \| reference | Entry type |
| `--tag <string>` |  | Tag |

```sh
nexuscore memory search --scope <scope-id> --query build
```

#### `nexuscore memory entry add`

Write a memory entry.

```sh
nexuscore memory entry add <scope-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| `--type <string>` | required user \| feedback \| project \| reference | Type |
| `--title <string>` | required | Title |
| `--body-md <string>` | required | Body, in Markdown |
| `--summary <string>` |  | One-line summary; this is what enters the index |
| `--tags <csv>` |  | Tags |
| `--source-refs <csv>` |  | Source references |
| `--confidence <number>` |  | Confidence, 0..1 |
| `--expires-at <string>` |  | Expiry, ISO |
| `--change-reason <string>` |  | Why |
| `--confirm-previously-forgotten <boolean>` |  | True only when you personally confirm re-remembering something you deleted |

```sh
nexuscore memory entry add <scope-id> --type project --title build --body-md 'pnpm check runs everything'
```

#### `nexuscore memory entry show`

Read one entry in full.

```sh
nexuscore memory entry show <scope-id> <entry-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <entry-id> | required | Entry id |

```sh
nexuscore memory entry show <scope-id> <entry-id>
```

#### `nexuscore memory entry update`

Edit an entry (expected_revision catches someone else's edit first).

```sh
nexuscore memory entry update <scope-id> <entry-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <entry-id> | required | Entry id |
| `--expected-revision <number>` | required | Revision you read |
| `--title <string>` |  | Title |
| `--summary <string>` |  | Summary |
| `--body-md <string>` |  | Body |
| `--type <string>` | user \| feedback \| project \| reference | Type |
| `--tags <csv>` |  | Tags |
| `--confidence <number>` |  | Confidence |
| `--status <string>` | active \| archived \| superseded | active / archived / superseded |
| `--change-reason <string>` |  | Why |

```sh
nexuscore memory entry update <scope-id> <entry-id> --expected-revision 1 --summary 'better'
```

#### `nexuscore memory entry forget`

Forget an entry.

```sh
nexuscore memory entry forget <scope-id> <entry-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <entry-id> | required | Entry id |
| `--reason <string>` | required | Why |
| `--mode <string>` | archive \| delete | archive keeps a trace; delete really deletes |

```sh
nexuscore memory entry forget <scope-id> <entry-id> --reason stale
```

#### `nexuscore memory entry rollback`

Roll an entry back to an old revision (written as a new revision; history stays).

```sh
nexuscore memory entry rollback <scope-id> <entry-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <entry-id> | required | Entry id |
| `--revision <number>` | required | Revision to return to |
| `--expected-revision <number>` | required | Current revision you read |

```sh
nexuscore memory entry rollback <scope-id> <entry-id> --revision 1 --expected-revision 2
```

#### `nexuscore memory entry archive-batch`

Archive the entries you name, in a batch (recoverable, not a real delete).

The economy report only lists never-read candidates; this command decides which ones go, and skips come back with reasons.

```sh
nexuscore memory entry archive-batch [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--scope <string>` | required | Scope id |
| `--entries <csv>` | required | Entry ids, comma-separated |
| `--reason <string>` |  | Why |

```sh
nexuscore memory entry archive-batch --scope <scope-id> --entries <id>,<id> --reason unused
```

#### `nexuscore memory view-edits`

Markdown views you edited by hand (sync never overwrites them).

```sh
nexuscore memory view-edits <scope-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |

```sh
nexuscore memory view-edits <scope-id>
```

#### `nexuscore memory view-edit-resolve`

Resolve a hand edit: import writes it back, discard restores the stored version.

```sh
nexuscore memory view-edit-resolve <scope-id> <entry-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| <entry-id> | required | Entry id |
| `--action <string>` | required import \| discard | import or discard |
| `--expected-revision <number>` |  | For import, the revision you saw in the diff |

```sh
nexuscore memory view-edit-resolve <scope-id> <entry-id> --action import --expected-revision 3
```

#### `nexuscore memory economy`

Memory economy: injection per harness, cache, retrieval latency, background cost, never-read entries.

Injected tokens are per-harness calibrated estimates and say so; background cost and cache come from budget ledger receipts and are real.

```sh
nexuscore memory economy [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--since <string>` |  | Only count after this ISO time |
| `--scope <string>` |  | Only entries in this scope |

```sh
nexuscore memory economy --json
```

#### `nexuscore memory import`

Import exported entries into a scope.

Entries are an array, so --body-file is the easy way.

```sh
nexuscore memory import [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--target-scope <string>` | required | Target scope |
| `--entries <json>` | required | Entries, a JSON array |

```sh
nexuscore memory import --body-file scope.json
```

#### `nexuscore memory legacy-scan`

Scan legacy memory files read-only (sources untouched, nothing written).

```sh
nexuscore memory legacy-scan [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--paths <csv>` | required | Paths, comma-separated |

```sh
nexuscore memory legacy-scan --paths ~/.claude/projects
```

#### `nexuscore memory legacy-import`

Import legacy memory, item by item.

Each item's kind decides where it goes: rule goes to rule approval, memory to the memory store. Blocks the scan called unsure are yours to decide; they are never silently filed as memory.

```sh
nexuscore memory legacy-import [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--scope <string>` | required | Scope id |
| `--items <json>` | required | Items, a JSON array |

```sh
nexuscore memory legacy-import --body-file legacy.json
```

#### `nexuscore memory rule-proposals`

Rules the models proposed, waiting on you.

```sh
nexuscore memory rule-proposals <scope-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |

```sh
nexuscore memory rule-proposals <scope-id>
```

#### `nexuscore memory automation settings`

Automatic extraction and AutoDream settings.

```sh
nexuscore memory automation settings
```

```sh
nexuscore memory automation settings
```

#### `nexuscore memory automation settings-set`

Change automation settings.

```sh
nexuscore memory automation settings-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--extract-enabled <boolean>` |  | Automatic extraction |
| `--dream-enabled <boolean>` |  | AutoDream |
| `--dream-min-interval-hours <number>` |  | Minimum hours between dreams |
| `--dream-min-sessions <number>` |  | Sessions needed before a dream |
| `--extract-harness <string>` |  | Harness for extraction |
| `--extract-model <string>` |  | Model for extraction |
| `--dream-harness <string>` |  | Harness for dreams |
| `--dream-model <string>` |  | Model for dreams |
| `--extract-reserve-tokens <number>` |  | Extraction budget reserve |
| `--dream-reserve-tokens <number>` |  | Dream budget reserve |
| `--extract-min-chars <number>` |  | Characters needed before extracting a turn with no keywords |
| `--extract-raw-retention-hours <number>` |  | Hours to keep extraction source text; 0 clears it on completion |

```sh
nexuscore memory automation settings-set --dream-enabled false
```

#### `nexuscore memory automation jobs`

Automation jobs.

```sh
nexuscore memory automation jobs [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--kind <string>` |  | extract or dream |
| `--status <string>` |  | Status |
| `--scope <string>` |  | Scope |
| `--limit <number>` |  | Maximum rows to return (1..200) |

```sh
nexuscore memory automation jobs
```

#### `nexuscore memory dream request`

Run AutoDream by hand (spends quota, through the budget gate).

```sh
nexuscore memory dream request <scope-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| `--reason <string>` |  | Why now |

```sh
nexuscore memory dream request <scope-id>
```

#### `nexuscore memory dream list`

Dreams for this scope.

```sh
nexuscore memory dream list <scope-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <scope-id> | required | Memory scope id |
| `--limit <number>` |  | Maximum rows to return (1..100) |

```sh
nexuscore memory dream list <scope-id>
```

#### `nexuscore memory dream show`

One dream in detail.

```sh
nexuscore memory dream show <dream-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <dream-id> | required | Dream id |

```sh
nexuscore memory dream show <dream-id>
```

#### `nexuscore memory dream cancel`

Cancel a dream.

```sh
nexuscore memory dream cancel <dream-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <dream-id> | required | Dream id |

```sh
nexuscore memory dream cancel <dream-id>
```

#### `nexuscore memory takeover`

Memory takeover status for every harness (derived live; no static table to go stale).

```sh
nexuscore memory takeover
```

```sh
nexuscore memory takeover
```

#### `nexuscore memory takeover-set`

Set the takeover mode: strict or compat.

Under strict, a harness whose memory takeover is unproven does not start. Relaxing that is your call, harness by harness.

```sh
nexuscore memory takeover-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--default-mode <string>` | strict \| compat | Default mode |
| `--per-harness <json>` |  | Per-harness settings as JSON (null restores the default) |
| `--outage-policy <string>` | block \| degrade | block or degrade when memory is unavailable |

```sh
nexuscore memory takeover-set --default-mode strict
```

#### `nexuscore memory takeover-verify`

Verify takeover: zero_cost is free, model_canary runs a real turn.

```sh
nexuscore memory takeover-verify <harness> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id |
| `--kind <string>` | required zero_cost \| model_canary | zero_cost or model_canary |
| `--instance <string>` |  | Instance to run it with |
| `--slot <string>` |  | Install slot |
| `--model <string>` |  | Model |

```sh
nexuscore memory takeover-verify claude-code --kind zero_cost
```

#### `nexuscore memory takeover-rules`

What this harness's native rule files look like right now.

```sh
nexuscore memory takeover-rules <harness> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <harness> | required | Harness id |
| `--workspace <string>` |  | Workspace |
| `--slot <string>` |  | Slot |

```sh
nexuscore memory takeover-rules claude-code
```

#### `nexuscore memory injection-manifest`

Which real files injection changed (rollback depends on this).

```sh
nexuscore memory injection-manifest
```

```sh
nexuscore memory injection-manifest
```


### backup

#### `nexuscore backup list`

List backups.

```sh
nexuscore backup list
```

```sh
nexuscore backup list
```

#### `nexuscore backup create`

Create a backup; --wait follows the job to the end.

Private and memory-disabled sessions stay out by default; --include-private-sessions is the explicit opt-in. The password only travels through --secret-env or --secret-stdin.

```sh
nexuscore backup create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--preset <string>` | required settings \| standard \| full \| custom | settings / standard / full / custom |
| `--harnesses <csv>` |  | Only these harnesses; omit for everything |
| `--custom-categories <csv>` |  | Categories for custom: settings/prompts/skills/memory/plugins/secrets/app_settings/sessions/database |
| `--user-preset <string>` |  | Your preset id |
| `--include-sessions <boolean>` |  | Include sessions |
| `--include-private-sessions` |  | Include private sessions too |
| `--wait` |  | Wait for the job |

```sh
nexuscore backup create --preset standard --wait
```

#### `nexuscore backup show`

One backup's contents.

```sh
nexuscore backup show <backup-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <backup-id> | required | Backup id |

```sh
nexuscore backup show <backup-id>
```

#### `nexuscore backup export`

Write the backup file to disk.

```sh
nexuscore backup export <backup-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <backup-id> | required | Backup id |
| `--out <string>` |  | Where to write it (default: the server's filename, here) |

```sh
nexuscore backup export <backup-id> --out backup.zip
```

#### `nexuscore backup import`

Import a backup from a local path (the server reads the file itself).

```sh
nexuscore backup import [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--path <string>` | required | Path to the backup file |

```sh
nexuscore backup import --path ./backup.zip
```

#### `nexuscore backup restore-preview`

What a restore would overwrite — look first.

A package whose signature does not verify only gets an isolated preview. For an unknown signer, compare the source machine's fingerprint first, then pass --trust-signer-fingerprint.

```sh
nexuscore backup restore-preview <backup-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <backup-id> | required | Backup id |
| `--trust-signer-fingerprint <string>` |  | Signer fingerprint you compared yourself (new-machine restore) |
| `--acknowledge-unverified` |  | I understand the risk: look at an unverified package's structure only |

```sh
nexuscore backup restore-preview <backup-id>
```

#### `nexuscore backup restore`

Restore a backup.

```sh
nexuscore backup restore <backup-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <backup-id> | required | Backup id |
| `--wait` |  | Wait for the job |
| `--strategy <string>` | replace \| merge | Database strategy: replace / merge (omit to let the package decide) |
| `--trust-signer-fingerprint <string>` |  | Signer fingerprint you compared yourself (new-machine restore) |
| `--acknowledge-unverified` |  | I understand the risk (old .nxcbackup only; executable pointers all get stripped) |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore backup restore <backup-id> --yes --wait
```

#### `nexuscore backup delete`

Delete a backup.

```sh
nexuscore backup delete <backup-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <backup-id> | required | Backup id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore backup delete <backup-id> --yes
```

#### `nexuscore backup presets`

Built-in presets and yours.

```sh
nexuscore backup presets
```

```sh
nexuscore backup presets
```

#### `nexuscore backup preset-save`

Save one of your presets.

```sh
nexuscore backup preset-save [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--name <string>` | required | Name |
| `--categories <csv>` | required | Categories: settings/prompts/skills/memory/plugins/secrets/app_settings/sessions/database |
| `--id <string>` |  | Existing preset id, to edit it |

```sh
nexuscore backup preset-save --name light --categories settings,memory
```

#### `nexuscore backup preset-delete`

Delete one of your presets (built-ins stay).

```sh
nexuscore backup preset-delete <preset-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <preset-id> | required | Preset id |

```sh
nexuscore backup preset-delete <preset-id>
```

#### `nexuscore backup jobs`

Backup and restore jobs.

```sh
nexuscore backup jobs
```

```sh
nexuscore backup jobs
```

#### `nexuscore backup job`

Where one job stands.

```sh
nexuscore backup job <job-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <job-id> | required | Job id |

```sh
nexuscore backup job <job-id>
```


### install

#### `nexuscore install overview`

What is installed, what installs in one click, and the manual route when it does not.

```sh
nexuscore install overview
```

```sh
nexuscore install overview
```

#### `nexuscore install jobs`

Install jobs.

```sh
nexuscore install jobs
```

```sh
nexuscore install jobs
```

#### `nexuscore install slots`

Slots installed for a harness.

```sh
nexuscore install slots [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` | required | Harness id |

```sh
nexuscore install slots --harness claude-code
```

#### `nexuscore install diagnostics`

Environment diagnostics: bundled Node, whether each slot fits it, and how executors were found.

```sh
nexuscore install diagnostics
```

```sh
nexuscore install diagnostics
```

#### `nexuscore install rescan`

Detect executors again (after installing an official version).

```sh
nexuscore install rescan
```

```sh
nexuscore install rescan
```

#### `nexuscore install manual-path`

Register an executor path by hand, no hand-written JSON.

```sh
nexuscore install manual-path [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` | required | Harness id |
| `--path <string>` | required | Executable or install directory, whichever this harness needs |
| `--allow-external-home` |  | Explicitly allow the data directory to point back at the real user directory (refused by default) |

```sh
nexuscore install manual-path --harness hermes --path ~/.local/bin/hermes
```


### preference

#### `nexuscore preference list`

Interface preferences (theme, appearance, pins; the server owns them, so they back up).

```sh
nexuscore preference list
```

```sh
nexuscore preference list
```

#### `nexuscore preference set`

Write one interface preference; the value is JSON.

```sh
nexuscore preference set <name> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <name> | required | Preference name (theme / appearance / pinned_sessions) |
| `--value <json>` | required | JSON value |

```sh
nexuscore preference set theme --value '"dark"'
```


### onboarding

#### `nexuscore onboarding`

What first-run setup still needs.

```sh
nexuscore onboarding
```

```sh
nexuscore onboarding
```

#### `nexuscore onboarding dismiss`

Dismiss the first-run guide.

```sh
nexuscore onboarding dismiss
```

```sh
nexuscore onboarding dismiss
```


### profile

#### `nexuscore profile list`

Capability profiles: your ratings and the observed numbers, kept apart.

```sh
nexuscore profile list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` |  | Only this harness |
| `--include-observed <boolean>` |  | Include observed data |

```sh
nexuscore profile list
```

#### `nexuscore profile create`

Create a capability profile.

```sh
nexuscore profile create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` | required | Harness id |
| `--label <string>` | required | Label |
| `--model <string>` |  | Model |
| `--provider <string>` |  | Provider |
| `--effort <string>` |  | Effort |
| `--subjective <json>` | required | Subjective ratings as JSON |

```sh
nexuscore profile create --body-file profile.json
```

#### `nexuscore profile update`

Change a profile.

```sh
nexuscore profile update <profile-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <profile-id> | required | Profile id |
| `--label <string>` |  | Label |
| `--ratings <json>` |  | Ratings as JSON |
| `--strengths <csv>` |  | Strengths |
| `--weaknesses <csv>` |  | Weaknesses |
| `--best-for <csv>` |  | Best for |
| `--notes <string>` |  | Notes |
| `--flagship <boolean>` |  | Keep it as a flagship |

```sh
nexuscore profile update <profile-id> --notes 'fast'
```

#### `nexuscore profile reset`

Clear observed data, keep your ratings.

```sh
nexuscore profile reset <profile-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <profile-id> | required | Profile id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore profile reset <profile-id> --yes
```


### notification

#### `nexuscore notification list`

Notifications.

```sh
nexuscore notification list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--unread <boolean>` |  | Unread only |
| `--mission <string>` |  | Mission id |
| `--kind <string>` |  | Filter by exact kind or prefix (e.g. team. / quota.) |
| `--limit <number>` |  | Maximum rows to return (1..200) |

```sh
nexuscore notification list --unread true
```

#### `nexuscore notification read`

Mark one as read.

```sh
nexuscore notification read <notification-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <notification-id> | required | Notification id |

```sh
nexuscore notification read <notification-id>
```

#### `nexuscore notification read-all`

Mark everything read.

```sh
nexuscore notification read-all
```

```sh
nexuscore notification read-all
```


### proposal

#### `nexuscore proposal list`

Improvement proposals (proposals only; approving applies nothing automatically).

```sh
nexuscore proposal list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--status <string>` |  | Status |
| `--layer <string>` |  | skill / workflow / plugin / system |
| `--mission <string>` |  | Mission id |
| `--limit <number>` |  | Maximum rows to return (1..200) |

```sh
nexuscore proposal list
```

#### `nexuscore proposal create`

Create an improvement proposal.

```sh
nexuscore proposal create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--layer <string>` | required skill \| workflow \| plugin \| system | Layer |
| `--title <string>` | required | Title |
| `--rationale <string>` | required | Why |
| `--proposal <json>` | required | The proposal, as JSON |
| `--mission <string>` |  | Mission id |
| `--agent <string>` |  | Agent id |

```sh
nexuscore proposal create --layer workflow --title t --rationale r --proposal '{}'
```

#### `nexuscore proposal respond`

Approve or reject a proposal.

```sh
nexuscore proposal respond <proposal-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <proposal-id> | required | Proposal id |
| `--decision <string>` | required approve \| reject | approve or reject |
| `--note <string>` |  | Note |

```sh
nexuscore proposal respond <proposal-id> --decision reject
```


### agent

#### `nexuscore agent show`

A mission agent's identity and binding.

```sh
nexuscore agent show <agent-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <agent-id> | required | Agent id |

```sh
nexuscore agent show <agent-id>
```

#### `nexuscore agent binding-set`

Move an agent to another harness or model.

```sh
nexuscore agent binding-set <agent-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <agent-id> | required | Agent id |
| `--harness <string>` | required | Harness id |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--permission-mode <string>` |  | Permissions |
| `--workspace <string>` |  | Workspace |
| `--reason <string>` |  | Why |

```sh
nexuscore agent binding-set <agent-id> --harness mock
```

#### `nexuscore agent derive`

Derive an agent (permissions are not copied, and it does not start enabled).

```sh
nexuscore agent derive <agent-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <agent-id> | required | Agent id |
| `--mission <string>` | required | Mission id |
| `--name <string>` | required | Name |
| `--behavior-tendency <string>` | faithful_executor \| independent_partner \| critical_expert \| creative_explorer | Behavior tendency |
| `--memory-scope <string>` | mission \| agent \| none | mission / agent / none |
| `--inherit-entry-ids <csv>` |  | Memory entries to inherit explicitly |
| `--note <string>` |  | Note |
| `--instance <string>` |  | Instance to use on activation (inherits the lead's by default) |
| `--harness <string>` |  | Harness to use on activation |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--permission-mode <string>` |  | Permissions |

```sh
nexuscore agent derive <agent-id> --mission <mission-id> --name scout
```

#### `nexuscore agent activate`

Activate a derived agent into the team (binding optional).

```sh
nexuscore agent activate <agent-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <agent-id> | required | Agent id |
| `--instance <string>` |  | Instance id |
| `--harness <string>` |  | Harness id |
| `--model <string>` |  | Model |
| `--effort <string>` |  | Effort |
| `--permission-mode <string>` |  | Permissions |

```sh
nexuscore agent activate <agent-id> --instance <instance-id>
```


### theme

#### `nexuscore theme list`

List built-in themes and the current selection.

```sh
nexuscore theme list
```

```sh
nexuscore theme list
```

#### `nexuscore theme current`

Show the current theme or other active UI pack.

```sh
nexuscore theme current
```

```sh
nexuscore theme current
```

#### `nexuscore theme set`

Switch to a built-in theme and remember it.

```sh
nexuscore theme set <theme>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <theme> | required | Theme name, one of ember, plain or abyss |

```sh
nexuscore theme set plain
```


### ui-pack

#### `nexuscore ui-pack list`

Installed UI packs.

```sh
nexuscore ui-pack list
```

```sh
nexuscore ui-pack list
```

#### `nexuscore ui-pack active`

Which UI pack the desktop is using.

```sh
nexuscore ui-pack active
```

```sh
nexuscore ui-pack active
```

#### `nexuscore ui-pack import`

Import a UI pack from a ZIP file or a local directory.

```sh
nexuscore ui-pack import [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--zip <string>` |  | ZIP file path (the CLI uploads the bytes) |
| `--directory <string>` |  | Directory path (the server reads it) |

```sh
nexuscore ui-pack import --zip ./pack.zip
```

#### `nexuscore ui-pack activate`

Switch to this UI pack.

```sh
nexuscore ui-pack activate <pack-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pack-id> | required | Pack id |

```sh
nexuscore ui-pack activate <pack-id>
```

#### `nexuscore ui-pack reload`

Reload a UI pack.

```sh
nexuscore ui-pack reload <pack-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pack-id> | required | Pack id |

```sh
nexuscore ui-pack reload <pack-id>
```

#### `nexuscore ui-pack delete`

Delete a UI pack.

```sh
nexuscore ui-pack delete <pack-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pack-id> | required | Pack id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore ui-pack delete <pack-id> --yes
```

#### `nexuscore ui-pack capabilities`

Every capability a UI pack may ask for, with meaning and risk, plus what no capability grants.

```sh
nexuscore ui-pack capabilities
```

```sh
nexuscore ui-pack capabilities
```

#### `nexuscore ui-pack confirm-capabilities`

Confirm a pack's declared capabilities (submit the full list you reviewed; unconfirmed packs can't activate).

```sh
nexuscore ui-pack confirm-capabilities <pack-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <pack-id> | required | Pack id |
| `--capabilities <csv>` | required | Capabilities, comma-separated |

```sh
nexuscore ui-pack confirm-capabilities <pack-id> --capabilities read-sessions,storage
```


### security

#### `nexuscore security stop status`

Whether the emergency stop is engaged, and what is running right now.

```sh
nexuscore security stop status
```

```sh
nexuscore security stop status
```

#### `nexuscore security stop engage`

Engage the emergency stop: cancel every running turn, halt dispatch and wake-ups; the gate survives restarts.

```sh
nexuscore security stop engage [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--reason <string>` |  | Why you stopped it (goes into the audit) |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore security stop engage --reason 'something looks wrong' --yes
```

#### `nexuscore security stop release`

Release the emergency stop; dispatch and wake-ups resume.

```sh
nexuscore security stop release
```

```sh
nexuscore security stop release
```

#### `nexuscore security running`

Turns, tasks, cycles and background jobs running right now.

```sh
nexuscore security running
```

```sh
nexuscore security running
```

#### `nexuscore security audit`

Unified security audit: approval decisions, identity denials, policy calls, secret scans, emergency stops.

```sh
nexuscore security audit [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--limit <number>` |  | Maximum entries, 1..500 |
| `--actor <string>` |  | Filter by actor |
| `--action <string>` |  | Filter by action |
| `--result <string>` |  | Filter by result |
| `--object <string>` |  | Filter by object id |

```sh
nexuscore security audit --limit 50
```

#### `nexuscore security secret-allowlist`

Secret-scan false-alarm list (fingerprints only, never the originals).

```sh
nexuscore security secret-allowlist
```

```sh
nexuscore security secret-allowlist
```

#### `nexuscore security secret-allowlist-remove`

Remove a false alarm; the same string gets stopped again afterwards.

```sh
nexuscore security secret-allowlist-remove <fingerprint>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <fingerprint> | required | Fingerprint |

```sh
nexuscore security secret-allowlist-remove <fingerprint>
```


### instance

#### `nexuscore instance native-import-plan`

Plan a native asset import (nothing moves yet).

```sh
nexuscore instance native-import-plan <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--source <string>` | required | The native directory you name |

```sh
nexuscore instance native-import-plan <instance-id> --source ~/.claude
```

#### `nexuscore instance auth-import-plan`

Plan a sign-in import (the server never scans your home on its own).

```sh
nexuscore instance auth-import-plan <instance-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <instance-id> | required | Instance id |
| `--source <string>` | required | The native directory you name |

```sh
nexuscore instance auth-import-plan <instance-id> --source ~/.codex
```


### import-plan

#### `nexuscore import-plan confirm-native`

Confirm the native assets you picked from a plan.

```sh
nexuscore import-plan confirm-native <plan-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <plan-id> | required | Plan id |
| `--paths <csv>` | required | Relative paths |
| `--overwrite` |  | Overwrite existing files |

```sh
nexuscore import-plan confirm-native <plan-id> --paths skills/a.md
```


### mission

#### `nexuscore mission fresh-eyes-report`

Record a review report.

```sh
nexuscore mission fresh-eyes-report <mission-id> <run-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| <run-id> | required | Review run id |
| `--summary <string>` | required | Summary |
| `--findings <json>` |  | Findings, a JSON array |

```sh
nexuscore mission fresh-eyes-report <mission-id> <run-id> --summary 'looks fine'
```

#### `nexuscore mission fresh-eyes-dispose`

Dispose of one review finding.

```sh
nexuscore mission fresh-eyes-dispose <mission-id> <run-id> <finding-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <mission-id> | required | Mission id |
| <run-id> | required | Review run id |
| <finding-id> | required | Finding id |
| `--disposition <string>` | required | Disposition |
| `--reason <string>` |  | Reason |
| `--sediment-to-memory` |  | Sediment it into mission memory |
| `--confirm-previously-forgotten` |  | You personally confirm remembering it again when the memory was really deleted before |

```sh
nexuscore mission fresh-eyes-dispose <mission-id> <run-id> <finding-id> --disposition adopt
```


### wake

#### `nexuscore wake list`

All wakes (mission/session/system), with next fire, missed counts, and the honest closing-the-window warning.

```sh
nexuscore wake list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--owner-kind <string>` |  | mission/session/system |
| `--owner-id <string>` |  | Owner id |
| `--status <string>` |  | Status |

```sh
nexuscore wake list
```

#### `nexuscore wake create`

Schedule a wake: once, interval, daily, weekly, or monitor. Plain sessions need --user-request with your own words.

```sh
nexuscore wake create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--owner-kind <string>` | required mission \| session \| system | Owner kind |
| `--owner-id <string>` | required | Mission or session id |
| `--kind <string>` | required once \| interval \| daily \| weekly \| monitor | Kind |
| `--timezone <string>` |  | IANA timezone, default UTC |
| `--at <string>` |  | One-time moment, ISO |
| `--interval-seconds <number>` |  | Interval seconds |
| `--time-of-day <string>` |  | HH:MM |
| `--weekday <number>` |  | 0=Sunday..6=Saturday |
| `--monitor <json>` |  | Monitor JSON |
| `--prompt <string>` |  | What to say when it fires |
| `--reason <string>` |  | Why |
| `--catchup <string>` | once \| skip | once or skip |
| `--user-request <string>` |  | Your explicit request, in your words |

```sh
nexuscore wake create --owner-kind session --owner-id <id> --kind daily --time-of-day 09:00 --timezone Asia/Shanghai --user-request '明早九点提醒我看结果'
```

#### `nexuscore wake show`

One wake.

```sh
nexuscore wake show <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore wake show <id>
```

#### `nexuscore wake update`

Pause, resume, cancel, or edit one wake.

```sh
nexuscore wake update <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--status <string>` | active \| paused \| cancelled | Status |
| `--prompt <string>` |  | Prompt |
| `--at <string>` |  | New moment |
| `--catchup <string>` |  | Catchup |

```sh
nexuscore wake update <id> --status paused
```

#### `nexuscore wake tick`

Run one wake-scheduling pass now (it normally runs every five seconds).

```sh
nexuscore wake tick
```

```sh
nexuscore wake tick
```


### runtime

#### `nexuscore runtime presence`

Is anything running in the background, and does closing the window stop missions? Said plainly.

```sh
nexuscore runtime presence
```

```sh
nexuscore runtime presence
```

#### `nexuscore runtime desktop`

Desktop lifecycle state (hide-to-tray preference, single-instance lock, autostart toggle, active counts).

```sh
nexuscore runtime desktop
```

```sh
nexuscore runtime desktop
```

#### `nexuscore runtime desktop-set`

Update window close behavior (hide_to_tray/quit) and minimized startup preference.

```sh
nexuscore runtime desktop-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--close-behavior <string>` | hide_to_tray \| quit | Window close behavior: hide_to_tray/quit |
| `--start-minimized <boolean>` |  | Start minimized (true/false) |

```sh
nexuscore runtime desktop-set --close-behavior hide_to_tray
```

#### `nexuscore runtime autostart`

Show autostart state (off by default) and per-platform backend details.

```sh
nexuscore runtime autostart
```

```sh
nexuscore runtime autostart
```

#### `nexuscore runtime autostart-set`

Enable or disable autostart (Linux XDG autostart / macOS LaunchAgent / Windows registry).

```sh
nexuscore runtime autostart-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--enabled <boolean>` | required | Whether to enable autostart (off by default) |
| `--executable <string>` |  | Desktop executable path (auto-detected when omitted) |
| `--start-minimized <boolean>` |  | Start minimized on login (true/false) |

```sh
nexuscore runtime autostart-set --enabled false
```

#### `nexuscore runtime tray-attach`

Attach or detach the desktop tray host (for Tauri tray UI integration).

```sh
nexuscore runtime tray-attach [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--attached <boolean>` | required | Whether attached (true/false) |
| `--tray-available <boolean>` |  | Whether system tray is available (true/false) |
| `--platform <string>` |  | Host platform |
| `--version <string>` |  | Host version |
| `--pid <number>` |  | Host process PID |

```sh
nexuscore runtime tray-attach --attached false
```

#### `nexuscore runtime window-event`

Report a window lifecycle event (close_requested/hidden_to_tray/restored/quit_requested) and receive the decision.

```sh
nexuscore runtime window-event [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--event <string>` | required close_requested \| hidden_to_tray \| restored \| quit_requested | Event kind |
| `--execute <boolean>` |  | Execute quit immediately for quit_requested (true/false) |
| `--reason <string>` |  | Reason |

```sh
nexuscore runtime window-event --event close_requested
```

#### `nexuscore runtime quit`

Quit runtime cleanly (stops workers, cancels active child processes, leaves no orphans).

```sh
nexuscore runtime quit [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--reason <string>` |  | Quit reason |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore runtime quit --yes --reason owner_cli
```

#### `nexuscore runtime pause-status`

Show reversible global pause state and scope (does not cancel running turns).

```sh
nexuscore runtime pause-status
```

```sh
nexuscore runtime pause-status
```

#### `nexuscore runtime pause`

Enable reversible global pause (holds background workers and auto-drain without cancelling in-flight turns).

```sh
nexuscore runtime pause [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--reason <string>` |  | Pause reason |

```sh
nexuscore runtime pause --reason review
```

#### `nexuscore runtime resume`

Resume background scheduling and auto-drain (does not lift emergency stop).

```sh
nexuscore runtime resume
```

```sh
nexuscore runtime resume
```


### user-request

#### `nexuscore user-request record`

Record an explicit user request (session wakes bind to one).

```sh
nexuscore user-request record [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--session-id <string>` |  | Session id |
| `--text <string>` | required | Your words |

```sh
nexuscore user-request record --text '明早九点提醒我'
```


### extension

#### `nexuscore extension list`

One list for MCP, skills, plugins, and rules, including the built-in bridge and which harnesses really inject.

```sh
nexuscore extension list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--kind <string>` |  | Kind |
| `--harness <string>` |  | Harness |

```sh
nexuscore extension list
```

#### `nexuscore extension native-dirs`

Scan native skills/plugins directories across registered instances and an optional workspace (metadata only).

```sh
nexuscore extension native-dirs [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--workspace <string>` |  | Optional workspace path |

```sh
nexuscore extension native-dirs
```

#### `nexuscore extension sync-native`

Idempotently register discovered native skills/plugins into managed extensions.

```sh
nexuscore extension sync-native [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--workspace <string>` |  | Optional workspace path |

```sh
nexuscore extension sync-native
```

#### `nexuscore extension create`

Add a managed extension (your external configuration stays untouched).

```sh
nexuscore extension create [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--kind <string>` | required mcp \| skill \| plugin \| rule | Kind |
| `--name <string>` | required | Name |
| `--harness <string>` |  | Only this harness |
| `--workspace-path <string>` |  | Project-level workspace |
| `--config <json>` |  | Config JSON |
| `--content <string>` |  | Rule or skill text |
| `--priority <number>` |  | Rule priority |

```sh
nexuscore extension create --kind mcp --name fs --config '{"command":"node","args":["server.mjs"]}'
```

#### `nexuscore extension show`

One extension.

```sh
nexuscore extension show <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore extension show <id>
```

#### `nexuscore extension update`

Edit an extension; changing an MCP command needs a fresh approval.

```sh
nexuscore extension update <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--config <json>` |  | Config JSON |
| `--content <string>` |  | Text |
| `--priority <number>` |  | Priority |

```sh
nexuscore extension update <id> --priority 10
```

#### `nexuscore extension remove`

Remove a managed extension.

```sh
nexuscore extension remove <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore extension remove <id> --yes
```

#### `nexuscore extension enable`

Enable it. An MCP server runs arbitrary commands, so it waits in the approval inbox.

```sh
nexuscore extension enable <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore extension enable <id>
```

#### `nexuscore extension disable`

Disable it.

```sh
nexuscore extension disable <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore extension disable <id>
```

#### `nexuscore extension diagnose`

Really start it, do the MCP handshake, and list tools; a bad command gets a readable reason.

```sh
nexuscore extension diagnose <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore extension diagnose <id>
```


### ops

#### `nexuscore ops running`

Everything running: turns, team tasks, mission cycles, installs, with reserved tokens and elapsed time.

```sh
nexuscore ops running
```

```sh
nexuscore ops running
```

#### `nexuscore ops emergency-stop`

Emergency stop: halt dispatch and wakes, cancel every running turn, keep state for reconciliation.

```sh
nexuscore ops emergency-stop [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--reason <string>` |  | Why |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore ops emergency-stop --yes
```

#### `nexuscore ops resume`

Lift the emergency stop.

```sh
nexuscore ops resume
```

```sh
nexuscore ops resume
```

#### `nexuscore ops stop`

Stop one item from the running list.

```sh
nexuscore ops stop <kind> <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <kind> | required | Kind |
| <id> | required | Id |

```sh
nexuscore ops stop team_task <attempt-id>
```

#### `nexuscore ops digest`

The after-school digest: spend, progress, what's stuck, what waits for you, and empty cycles.

```sh
nexuscore ops digest [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--hours <number>` |  | Hours to look back |

```sh
nexuscore ops digest --hours 12
```

#### `nexuscore ops resource-budget`

Show background worker resource budget (team runtime, CT scheduler, AutoDream concurrency and polling).

```sh
nexuscore ops resource-budget
```

```sh
nexuscore ops resource-budget
```

#### `nexuscore ops resource-budget-set`

Set background worker resource budget profile and immediately sync team concurrency limits.

```sh
nexuscore ops resource-budget-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--profile <string>` | required auto \| low_spec \| balanced \| performance | Profile: auto/low_spec/balanced/performance |

```sh
nexuscore ops resource-budget-set --profile low_spec
```

#### `nexuscore ops notification-prefs`

Notification rhythm: levels and quiet hours.

```sh
nexuscore ops notification-prefs
```

```sh
nexuscore ops notification-prefs
```

#### `nexuscore ops notification-prefs-set`

Change the notification rhythm.

```sh
nexuscore ops notification-prefs-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--default-level <string>` |  | Default level |
| `--quiet-hours <json>` |  | Quiet hours JSON |
| `--levels <json>` |  | Per-kind levels |

```sh
nexuscore ops notification-prefs-set --quiet-hours '{"start":"23:00","end":"07:00","timezone":"Asia/Shanghai"}'
```


### dispatch

#### `nexuscore dispatch concurrency`

Concurrency limits, global, per harness, and per quota pool.

```sh
nexuscore dispatch concurrency
```

```sh
nexuscore dispatch concurrency
```

#### `nexuscore dispatch concurrency-set`

Change concurrency limits including per-pool defaults and overrides.

```sh
nexuscore dispatch concurrency-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--global <number>` |  | Global |
| `--per-harness <number>` |  | Per harness |
| `--per-pool-default <number>` |  | Per-pool default cap |
| `--per-pool <json>` |  | Per-pool caps JSON |

```sh
nexuscore dispatch concurrency-set --global 4 --per-harness 2 --per-pool-default 2
```


### team

#### `nexuscore team task-contract`

Give a task a structured dispatch contract.

```sh
nexuscore team task-contract <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--category <string>` |  | Category |
| `--complexity <number>` |  | Complexity |
| `--required-tools <csv>` |  | Required tools |
| `--permission <string>` |  | Permission |
| `--context-estimate-tokens <number>` |  | Context estimate |

```sh
nexuscore team task-contract <task-id> --category coding --complexity 4
```


### session

#### `nexuscore session context`

Session context usage from real receipts and catalog limit (null when unknown).

```sh
nexuscore session context <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session context <session-id>
```

#### `nexuscore session preflight`

Preflight before sending: composition estimate, pool headroom, last actual as anchor, options over threshold.

```sh
nexuscore session preflight <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--draft <string>` |  | The draft |
| `--reduce-memory` |  | Estimate with reduced memory |
| `--threshold-tokens <number>` |  | Threshold |
| `--attachment-ids <csv>` |  | Attachment ids for this message (text from the body, images as a fixed allowance) |

```sh
nexuscore session preflight <session-id> --draft '继续'
```

#### `nexuscore session preflight-accuracy`

Preflight estimates against actual usage.

```sh
nexuscore session preflight-accuracy <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session preflight-accuracy <session-id>
```


### budget

#### `nexuscore budget dashboard`

Budget dashboard by day, harness, provider, model, entry, mission, and team, with cache hit rate and burn rate.

```sh
nexuscore budget dashboard [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--days <number>` |  | Days |

```sh
nexuscore budget dashboard --days 7
```

#### `nexuscore budget waste-review`

Waste review: retries, rework, poor caching, all from receipts and drillable.

```sh
nexuscore budget waste-review [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--days <number>` |  | Days |

```sh
nexuscore budget waste-review
```

#### `nexuscore budget export`

Export the ledger as JSON, or CSV with --format csv.

```sh
nexuscore budget export [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--format <string>` |  | Format |
| `--days <number>` |  | Days |

```sh
nexuscore budget export --days 30
```


### quota

#### `nexuscore quota status`

Quota center overview: provider windows (official/manual/estimated/unknown), active cooldowns and countdowns.

```sh
nexuscore quota status
```

```sh
nexuscore quota status
```

#### `nexuscore quota windows`

List all quota windows with source labels.

```sh
nexuscore quota windows
```

```sh
nexuscore quota windows
```

#### `nexuscore quota window-set`

Manually enter or update a provider quota window.

```sh
nexuscore quota window-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--id <string>` |  | Existing window id (for updates) |
| `--provider <string>` | required | Provider id |
| `--harness <string>` |  | Harness id |
| `--account <string>` |  | Subscription account id |
| `--instance <string>` |  | Instance id |
| `--label <string>` |  | Display label |
| `--window-kind <string>` | required five_hours \| day \| week \| month \| custom | Window kind: five_hours/day/week/month/custom |
| `--custom-minutes <number>` |  | Custom window minutes |
| `--unit <string>` | required tokens \| requests \| percent \| usd \| credits | Unit: tokens/requests/percent/usd/credits |
| `--limit <number>` |  | Window limit (omit if unknown) |
| `--used <number>` |  | Used amount (tokens unit estimates from ledger when omitted) |
| `--source <string>` | official \| manual \| estimated \| unknown | Source: official/manual/estimated/unknown |
| `--source-detail <string>` |  | Source detail |
| `--resets-at <string>` |  | Reset timestamp (ISO) |

```sh
nexuscore quota window-set --provider openai-codex --harness codex --window-kind five_hours --unit percent --limit 100 --used 100 --source manual
```

#### `nexuscore quota window-delete`

Delete a recorded quota window.

```sh
nexuscore quota window-delete <window-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <window-id> | required | Quota window id |

```sh
nexuscore quota window-delete <window-id>
```

#### `nexuscore quota cooldowns`

List cooldown records and auto-resume summaries.

```sh
nexuscore quota cooldowns
```

```sh
nexuscore quota cooldowns
```

#### `nexuscore quota cooldown-start`

Mark a harness/instance as cooling down and hold affected queued tasks.

```sh
nexuscore quota cooldown-start [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` | required | Harness id |
| `--instance <string>` |  | Instance id |
| `--provider <string>` |  | Provider id |
| `--source <string>` | official \| manual \| estimated \| unknown | Source: official/manual/estimated/unknown |
| `--reason <string>` |  | Cooldown reason |
| `--until-at <string>` |  | Cooldown expiry timestamp (ISO) |
| `--duration-seconds <number>` |  | Cooldown duration in seconds |
| `--auto-resume <boolean>` |  | Auto-resume on expiry (default true) |

```sh
nexuscore quota cooldown-start --harness codex --duration-seconds 18000 --source manual --reason 'Plus 5h window'
```

#### `nexuscore quota cooldown-clear`

Clear a cooldown early and immediately resume held tasks.

```sh
nexuscore quota cooldown-clear <cooldown-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <cooldown-id> | required | Cooldown id |

```sh
nexuscore quota cooldown-clear <cooldown-id>
```

#### `nexuscore quota tick`

Check expired cooldowns now and auto-resume held tasks.

```sh
nexuscore quota tick
```

```sh
nexuscore quota tick
```


### project

#### `nexuscore project list`

The project registry, recently opened first.

```sh
nexuscore project list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--archived <string>` |  | 1 includes archived projects |

```sh
nexuscore project list
```

#### `nexuscore project add`

Register a project folder. Bad folders are refused on the spot; a non-Git folder says plainly it has no diff baseline, and nothing runs git init for you.

```sh
nexuscore project add <path> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <path> | required | Folder path |
| `--name <string>` |  | Display name |
| `--default-harness <string>` |  | Default harness |
| `--default-instance-id <string>` |  | Default instance |
| `--confirm` |  | When your execution policy asks for confirmation |

```sh
nexuscore project add ~/code/nexuscore
```

#### `nexuscore project show`

One project: Git state, sessions, teams, missions, usage, and rule files.

```sh
nexuscore project show <project-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |

```sh
nexuscore project show <project-id>
```

#### `nexuscore project update`

Rename it, set defaults or acceptance commands, or archive and restore it.

```sh
nexuscore project update <project-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |
| `--name <string>` |  | New name |
| `--default-harness <string>` |  | Default harness |
| `--acceptance-commands <json>` |  | Acceptance commands, JSON array |
| `--archived <boolean>` |  | true/false |

```sh
nexuscore project update <project-id> --archived true
```

#### `nexuscore project remove`

Unregister it. Only references come off; the folder and history stay.

```sh
nexuscore project remove <project-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore project remove <project-id> --yes
```

#### `nexuscore project files`

The read-only file tree, bounded, skipping .git and node_modules and saying when it truncates.

```sh
nexuscore project files <project-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |
| `--path <string>` |  | Subfolder |
| `--depth <number>` |  | Depth |

```sh
nexuscore project files <project-id> --depth 2
```

#### `nexuscore project git`

Git right now: branch, HEAD, and dirty files with content hashes.

```sh
nexuscore project git <project-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |

```sh
nexuscore project git <project-id>
```

#### `nexuscore project terminal`

The exact command that opens this project in a terminal; this version has no embedded one.

```sh
nexuscore project terminal <project-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <project-id> | required | Project id |

```sh
nexuscore project terminal <project-id>
```


### session

#### `nexuscore session last-selection`

What you picked last time you made a session, plus recent projects.

```sh
nexuscore session last-selection
```

```sh
nexuscore session last-selection
```


### input

#### `nexuscore input capabilities`

How each harness really takes attachments, from probes, plus the limits; none of them can steer mid-turn.

```sh
nexuscore input capabilities [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--harness <string>` |  | One harness |

```sh
nexuscore input capabilities
```


### session

#### `nexuscore session attach`

Upload one attachment and get its id back. Binaries like zip are refused with the way forward spelled out.

```sh
nexuscore session attach <session-id> <file> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <file> | required | File path (an image or UTF-8 text) |
| `--confirm` |  | When your execution policy asks for confirmation |

```sh
nexuscore session attach <session-id> ./截图.png
```

#### `nexuscore session attachments`

This session's attachments.

```sh
nexuscore session attachments <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session attachments <session-id>
```

#### `nexuscore session attachment-download`

Download an attachment body to a file.

```sh
nexuscore session attachment-download <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--out <string>` |  | Write to this file |
| `--confirm` |  | When your execution policy asks for confirmation |

```sh
nexuscore session attachment-download <id> --out 截图.png
```

#### `nexuscore session attachment-remove`

Delete one attachment, body included.

```sh
nexuscore session attachment-remove <session-id> <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <id> | required | Id |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore session attachment-remove <session-id> <id> --yes
```

#### `nexuscore session draft`

The server-side draft, still there after switching, restarting, or crashing.

```sh
nexuscore session draft <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session draft <session-id>
```

#### `nexuscore session draft-set`

Write the draft. Last edit wins across windows, and a conflict says so in the reply.

```sh
nexuscore session draft-set <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--text <string>` | required | Draft text |
| `--attachment-ids <csv>` |  | Attachment ids |
| `--base-version <number>` |  | Version you based it on |

```sh
nexuscore session draft-set <session-id> --text '没写完的话'
```

#### `nexuscore session draft-clear`

Clear the draft.

```sh
nexuscore session draft-clear <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session draft-clear <session-id>
```

#### `nexuscore session queue`

The send queue: order, state, and why anything failed.

```sh
nexuscore session queue <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session queue <session-id>
```

#### `nexuscore session queue-add`

Queue one explicitly. Anything holding a secret is refused, because the queue lives on disk.

```sh
nexuscore session queue-add <session-id> <text...> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <text> | required | What to queue |
| `--attachment-ids <csv>` |  | Attachment ids |

```sh
nexuscore session queue-add <session-id> '跑完再跑测试'
```

#### `nexuscore session queue-update`

Edit a queued message, or put a failed one back in line.

```sh
nexuscore session queue-update <session-id> <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <id> | required | Id |
| `--text <string>` |  | New text |
| `--attachment-ids <csv>` |  | Attachment ids |
| `--retry` |  | Requeue a failed one |

```sh
nexuscore session queue-update <session-id> <id> --text '改过的话'
```

#### `nexuscore session queue-remove`

Remove a queued message.

```sh
nexuscore session queue-remove <session-id> <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <id> | required | Id |

```sh
nexuscore session queue-remove <session-id> <id>
```

#### `nexuscore session queue-reorder`

Reorder the queue into the id order you give.

```sh
nexuscore session queue-reorder <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--ids <csv>` | required | Item ids |

```sh
nexuscore session queue-reorder <session-id> --ids <a>,<b>
```

#### `nexuscore session queue-drain`

Send the queue on explicitly; after a cancel it never moves on its own, and this also releases items held after a backup restore.

```sh
nexuscore session queue-drain <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session queue-drain <session-id>
```

#### `nexuscore session retry`

Retry the latest failed or cancelled turn, original input and attachments included.

```sh
nexuscore session retry <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--turn-id <string>` |  | A specific turn |

```sh
nexuscore session retry <session-id>
```

#### `nexuscore session continue`

Carry on with what wasn't finished; the reply says whether it's a native resume or a fresh turn.

```sh
nexuscore session continue <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session continue <session-id>
```

#### `nexuscore session handoff-preview`

Preview the handoff package without creating anything.

```sh
nexuscore session handoff-preview <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--note <string>` |  | A note to include |

```sh
nexuscore session handoff-preview <session-id>
```

#### `nexuscore session handoff`

Hand off to another harness on purpose: your constraints in your own words, recent replies, and artifacts, carried by the new session's first turn.

```sh
nexuscore session handoff <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--harness <string>` | required | Target harness |
| `--instance-id <string>` |  | Target instance |
| `--model <string>` |  | Model |
| `--note <string>` |  | A note |
| `--title <string>` |  | New title |

```sh
nexuscore session handoff <session-id> --harness mcode --note '接着把测试补完'
```

#### `nexuscore session handoffs`

This session's handoffs, both directions.

```sh
nexuscore session handoffs <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session handoffs <session-id>
```

#### `nexuscore session archive`

Archive it. The default list drops it; search still finds it.

```sh
nexuscore session archive <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session archive <session-id>
```

#### `nexuscore session restore`

Bring it back from the archive, history and native context included.

```sh
nexuscore session restore <session-id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |

```sh
nexuscore session restore <session-id>
```

#### `nexuscore session export`

Export a session: Markdown that reads anywhere, or JSON with turns, usage, and artifacts.

```sh
nexuscore session export <session-id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| `--format <string>` | md \| json | md/json |
| `--out <string>` |  | Write to this file |
| `--confirm` |  | When your execution policy asks for confirmation |

```sh
nexuscore session export <session-id> --format md --out 对话.md
```


### search

#### `nexuscore search`

Full-text search across sessions. Sessions with memory off never enter the index.

```sh
nexuscore search <q...> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <q> | required | What to find; Chinese works, two characters too |
| `--limit <number>` |  | Limit |

```sh
nexuscore search 红石比较器
```


### lifecycle

#### `nexuscore lifecycle show`

Disk use measured right now: database, memory, attachments, artifacts, isolation, backups.

```sh
nexuscore lifecycle show
```

```sh
nexuscore lifecycle show
```

#### `nexuscore lifecycle retention`

The retention policy. It only shapes the cleanup preview's defaults; nothing deletes itself in the background.

```sh
nexuscore lifecycle retention [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--orphan-days <number>` |  | Days before orphan attachments count as old |
| `--tmp-days <number>` |  | Days for temporary files |

```sh
nexuscore lifecycle retention --orphan-days 30
```

#### `nexuscore lifecycle cleanup-preview`

The cleanup preview: what would go, how many bytes, and what never gets touched.

```sh
nexuscore lifecycle cleanup-preview
```

```sh
nexuscore lifecycle cleanup-preview
```

#### `nexuscore lifecycle cleanup`

Clean up per the preview. Look at the preview first, then come back with categories.

```sh
nexuscore lifecycle cleanup [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--kinds <csv>` | required | Categories |
| `--confirm` | required | Confirm |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore lifecycle cleanup --kinds orphan_attachments --confirm --yes
```


### team

#### `nexuscore team delete`

Delete the team record. Session history and the usage ledger stay; a running team can't go.

```sh
nexuscore team delete <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--confirm <string>` |  | 1 when your execution policy asks for confirmation |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore team delete <id> --yes
```


### mission

#### `nexuscore mission delete`

Delete the mission record. Member sessions only lose the reference; they don't leak into ordinary chats.

```sh
nexuscore mission delete <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--confirm <string>` |  | 1 when your execution policy asks for confirmation |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore mission delete <id> --yes
```


### artifact

#### `nexuscore artifact list`

Artifacts: files and diffs per turn, with task-side isolation, conflict, and acceptance references computed live.

```sh
nexuscore artifact list [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--session-id <string>` |  | Session |
| `--project-id <string>` |  | Project |
| `--task-id <string>` |  | Task |
| `--mission-id <string>` |  | Mission |
| `--kind <string>` |  | Kind |
| `--limit <number>` |  | Limit |

```sh
nexuscore artifact list --session-id <session-id>
```

#### `nexuscore artifact show`

One artifact.

```sh
nexuscore artifact show <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore artifact show <id>
```

#### `nexuscore artifact preview`

Preview text, Markdown, diffs, or images; binaries honestly say export-only.

```sh
nexuscore artifact preview <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore artifact preview <id>
```

#### `nexuscore artifact export`

Write the artifact itself to a file.

```sh
nexuscore artifact export <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |
| `--out <string>` |  | Write to this file |
| `--confirm` |  | When your execution policy asks for confirmation |

```sh
nexuscore artifact export <id> --out 本轮.diff
```

#### `nexuscore artifact reveal`

The absolute path and the command that reveals it in your file manager.

```sh
nexuscore artifact reveal <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Id |

```sh
nexuscore artifact reveal <id>
```


### session

#### `nexuscore session baseline`

The turn's pre-run Git baseline, and which of your dirty files weren't touched.

```sh
nexuscore session baseline <session-id> <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <session-id> | required | Session id |
| <id> | required | Turn id |

```sh
nexuscore session baseline <session-id> <turn-id>
```


### db

#### `nexuscore db check`

Inspect the main and memory databases offline: version, integrity, foreign-key problems, migration snapshots. Works when the server won't start.

```sh
nexuscore db check
```

```sh
nexuscore db check
```

#### `nexuscore db snapshots`

Pre-migration snapshots (five kept per database), with the schema version at snapshot time.

```sh
nexuscore db snapshots
```

```sh
nexuscore db snapshots
```

#### `nexuscore db restore-snapshot`

Roll a database back to a migration snapshot. The current database is kept under a new name, and this refuses while the server runs.

The snapshot's integrity is checked first, and the snapshot itself stays put, so a wrong choice can be redone. This is the proper path for downgrades and corrupt databases — don't hand-edit the files.

```sh
nexuscore db restore-snapshot <snapshot> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <snapshot> | required | Snapshot file name or path |
| `--database <string>` | main \| memory | main or memory; inferred from the name by default |

Deletes or rewrites state; non-interactive use needs `--yes`.

```sh
nexuscore db restore-snapshot nexuscore.db.v18.2026-12-21T00-00-00-000Z.pre-migration.sqlite3 --yes
```


### diagnostics

#### `nexuscore diagnostics show`

Why the background isn't working, in one place: database health, crash leftovers, what's running, worker errors.

```sh
nexuscore diagnostics show [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--full <string>` |  | 1 for the full integrity check |

```sh
nexuscore diagnostics show
```

#### `nexuscore diagnostics export`

Export a redacted diagnostics bundle. Ids and health only — no session text, memory, or credentials.

```sh
nexuscore diagnostics export
```

```sh
nexuscore diagnostics export
```


### security

#### `nexuscore security execution-policy`

Execution policy: external configuration, installs, backup restores, extension enabling, cleanup, export, project registration, and attachment upload — allow, confirm, or deny each.

```sh
nexuscore security execution-policy
```

```sh
nexuscore security execution-policy
```

#### `nexuscore security execution-policy-set`

Tighten or loosen the execution policy (external config, install, restore, extension, cleanup, export, project register, attachment upload). A denied action stops automatic paths too.

```sh
nexuscore security execution-policy-set [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| `--actions <json>` | required | JSON, e.g. {"tool_install":"confirm","data_export":"confirm"} |

```sh
nexuscore security execution-policy-set --actions '{"backup_restore":"confirm","tool_install":"deny"}'
```

#### `nexuscore security sandbox`

Probe OS-level process sandbox support (Linux bubblewrap: file_view / clean_profile / network / pid).

```sh
nexuscore security sandbox
```

```sh
nexuscore security sandbox
```

#### `nexuscore security sandbox-verify`

Run kernel-level canary checks (host dataDir hidden, read-only workspace, clean_profile HOME, unshared network).

```sh
nexuscore security sandbox-verify
```

```sh
nexuscore security sandbox-verify
```


### mission

#### `nexuscore mission policy`

Mission policy: the presets, per-action overrides, and revision history.

```sh
nexuscore mission policy <id>
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Mission id |

```sh
nexuscore mission policy <id>
```

#### `nexuscore mission policy-overrides`

Tune mission policy per action. Always-approval actions can't be set to allow; the contract refuses.

```sh
nexuscore mission policy-overrides <id> [options]
```

| Option | Value | Meaning |
| --- | --- | --- |
| <id> | required | Mission id |
| `--overrides <json>` | required | JSON; null clears an entry back to the preset |

```sh
nexuscore mission policy-overrides <id> --overrides '{"memory_write":"requires_approval"}'
```

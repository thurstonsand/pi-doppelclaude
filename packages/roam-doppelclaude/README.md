# Doppelclaude

Run Claude models in [Pi Roam](https://pi.dev/roam) on your Claude subscription, through the Claude Code installed on the machine that runs Pi Roam. It shares its bridge with [`pi-doppelclaude`](https://github.com/thurstonsand/pi-doppelclaude), so sessions behave as they do in pi's TUI.

Pi Roam owns the conversation, its tools and compaction. Claude Code owns the login, the models and the quota.

## Install

Claude Code must be installed and signed in for the user that runs Pi Roam:

```sh
claude auth login
```

Then add the plugin:

```sh
pi-roam plugin install npm:roam-doppelclaude
```

Roam checks npm for updates daily and offers them on its Plugins page. Restart Roam after an update, because it keeps the bridge it loaded until the server stops.

If you installed Roam with the pi.dev installer, that command fails with "npm isn't available to this Pi", because those builds include no npm. Install the package with your own npm, then give Roam its folder:

```sh
npm install --prefix ~/.pi/roam-plugins roam-doppelclaude
pi-roam plugin install ~/.pi/roam-plugins/node_modules/roam-doppelclaude
```

Keep the folder in place. To update, run `npm install --prefix ~/.pi/roam-plugins roam-doppelclaude@latest`, then restart Roam with `pi-roam restart`.

**Claude Code** then appears among Pi's model providers, and its models in every model picker. There is nothing to sign in to.

Everyone who may use that provider spends your Claude subscription.

## Settings

Settings are optional and live in `thurstonsand.doppelclaude.json`, beside the server's `pi.json`. The file takes the `provider` and `debug` settings pi's `settings.json` holds under `doppelclaude`, which the [main README](https://github.com/thurstonsand/pi-doppelclaude#readme) describes:

```json
{
  "provider": { "pathToClaudeCodeExecutable": "/opt/claude/bin/claude" },
  "debug": { "enabled": true }
}
```

- `provider.pathToClaudeCodeExecutable` defaults to the `claude` on the server's `PATH`, then `~/.local/bin/claude`.
- `provider.systemPromptReplacements` is not needed: they replace wording only pi's own prompt has.
- `debug.logPath` defaults to `~/.local/state/pi/doppelclaude/doppelclaude.log`.

A change applies from each conversation's next request. `pi-roam config check` says whether the file is valid.

## How a session runs

Each conversation keeps one Claude Code process while its session's worker runs. When the worker stops after idling, or Pi Roam restarts, the next message starts Claude Code again from Pi Roam's history, with the context Claude's earlier thinking is bound to. A subagent's process ends with its answer.

Compaction is Pi Roam's own. Its summary runs in a separate Claude Code process, and the conversation continues from the compacted history.

The transcript shows a notice when Claude refuses a request, when its API drops earlier thinking, and when the login is about to expire.

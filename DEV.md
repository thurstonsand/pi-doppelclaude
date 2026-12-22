# DEV.md

## Setup

```sh
mise trust && mise run bootstrap
```

The mise enter hook keeps the bootstrap current (npm ci, hk git hooks). Bootstrap also deletes `node_modules/.bin/pi`: this repo's PATH puts `node_modules/.bin` first, and the devDependency copy of pi would otherwise shadow the global install, so smoke tests would exercise the wrong binary. Published packages load built JavaScript from `dist/`; repository tests build the workspaces first.

## Commands

mise is the task runner of record; the `npm run` scripts are thin aliases onto it.

```bash
mise run lint       # biome, arbitre (through hk), shellcheck, changelog, lockfile, Renovate config (also the pre-commit hook)
mise run format     # biome check --write and arbitre --fix: format and apply safe fixes
mise run build      # build core, then Pi and HTTP frontends
mise run check      # offline verification: lint + typecheck + unit tests
mise run test       # full suite: unit + integration
mise run release X.Y.Z  # cut a release from CHANGELOG.md's Unreleased entries (docs/release.md)

# Individual steps
mise run lint:biome                                 # TypeScript, JSON, and Markdown
mise run typecheck
mise run test:unit                                  # offline unit suite (tests/unit-*.ts)
node --import tsx --test tests/unit-models.ts       # single unit file
node --import tsx --test tests/int-session-new.ts   # single integration file
tests/int-smoke.sh                                  # shell-driven integration tests, run sparingly
mise run test:usage                                 # on-demand A/B subscription-usage diagnostic; hits a rate-limited endpoint, run sparingly
```

## Tests

- `unit-*.ts` run offline against mocked SDK query factories.
- `tests/fixtures/sdk-streams/` holds verbatim recorded CC message streams (scrubbed) that `unit-stream-replay.ts` replays through the real `consumeQuery`. Re-record with `node --import tsx tests/lib/record-sdk-streams.ts` on an SDK bump (costs quota), then read the fixture diff — it is the SDK's contract change. Also run `node --import tsx --test tests/int-rebuild-cache.ts` on an SDK bump: rebuilds stay warm only while they imitate how Claude Code stores and renders its context, and this fails when they stop.
- `int-*.{sh,ts}` hit the real Claude Code binary and consume real subscription quota — run deliberately. They need local Claude auth (`claude auth login`).
- `.env.test` supplies `DOPPELCLAUDE_TESTING_ALT_PROVIDER`/`DOPPELCLAUDE_TESTING_ALT_MODEL` — an authenticated non-bridge provider used by the session-resume test.
- `tests/int-rejection-smoke.ts` depends on the model misbehaving on request.
- Do not change production types to make tests easier; mock the real type instead.
- Shell tests share helpers in `tests/lib/`.
- Manual live verification of pi, Pi Roam and the HTTP frontend lives in SMOKE.md. No offline test drives the Pi Roam plugin.

## Code style

- Biome owns formatting and lint (`biome.json`): two-space indent, 100 columns, double quotes, semicolons, trailing commas.

- All Pi registration (`pi.registerProvider`, `pi.on`, …) lives in `packages/pi-doppelclaude/src/index.ts`; implementations live in sibling modules built as `create*` factories taking explicit dependencies.
- Conform at the edges: untrusted input (settings files, catalog responses, SDK payloads) is validated with TypeBox schemas once, at the boundary.

## Project structure

- **Entrypoint / composition root**: `packages/pi-doppelclaude/src/index.ts` — settings load, owner acquisition, provider registration, event wiring.
- **Bridge owner**: `packages/pi-doppelclaude/src/bridge-owner.ts` — process-scoped singleton across activations.
- **Bridge runtime**: `packages/doppelclaude/src/bridge-runtime.ts` — Pi-independent query/session/MCP state machine; the core package owns its native request/response types and SDK stream consumer.
- **Pi adapter**: `packages/pi-doppelclaude/src/pi-runtime.ts` — Pi history, settings, prompt preparation, and tool definitions into core. The Pi Roam plugin uses it too.
- **HTTP frontend**: `packages/http-doppelclaude/src/server.ts` — the verified Messages endpoint; `cli.ts` supplies `doppelclaude-serve`.
- **Roam frontend**: `packages/roam-doppelclaude/` — the Pi Roam plugin. `claude-code.ts` serves the model catalog and login state from the server, `conversations.ts` runs a bridge runtime per conversation in each session's worker, and `web.tsx` renders the settings page and notices.
- **Doppels**: `packages/doppelclaude/src/doppel.ts` — per-conversation session state, the doppel registry, and session sync planning.
- **Provider**: `packages/pi-doppelclaude/src/provider.ts` — Pi Provider composition. Core consumes SDK events.
- **Session store**: `packages/doppelclaude/src/session-store.ts` — in-memory SDK SessionStore with writer revision fencing.
- **Carried context**: `packages/doppelclaude/src/carried-context.ts` — Claude Code's context records a rebuild needs word for word, saved by each frontend (`pi-doppelclaude/src/saved-context.ts`, the HTTP `contexts/` state, `ContextDoc` in `roam-doppelclaude/conversations.ts`) so thinking survives a restart.
- **Compaction**: Pi's own. Its summary request asks for no prompt cache, which `pi-runtime.ts` runs as an ephemeral doppel beside the conversation's live query.
- **Account probe**: `packages/pi-doppelclaude/src/account-probe.ts` — auth/first-party gate.
- **System prompt**: `packages/pi-doppelclaude/src/system-prompt.ts` — all prompt-rewrite behavior stays isolated here.
- **Settings**: `packages/pi-doppelclaude/src/settings.ts` — the settings schema and env overrides. `pi-settings.ts` reads them from the `doppelclaude` block in Pi's shared settings; `roam-doppelclaude/settings.ts` from `thurstonsand.doppelclaude.json`.
- **Diagnostics**: `diag/` — one-off measurement scripts and findings.

## Debugging

- Enable with `doppelclaude.debug.enabled` in Pi settings (`debug.enabled` in Pi Roam's settings file), or ephemerally with `DOPPELCLAUDE_DEBUG=1` (`DOPPELCLAUDE_DEBUG_PATH` overrides the log path). Env beats settings.
- **Bridge log** (`~/.pi/agent/doppelclaude.log` by default, `~/.local/state/pi/doppelclaude/doppelclaude.log` in Pi Roam): sync decisions (`syncResult:doppel=...,reason=...`), session-store operations, MCP reconciliation, served-model usage, CC stderr.
- **Per-query CC CLI logs** in `cc-cli-logs/` beside the bridge log: the subprocess's own view of session loading and API requests, one file per `query()`. Writer labels `provider` vs `provider-child` distinguish root from reentrant queries.
- Quick live smoke:

```bash
mise run build
pi -ne -e ./packages/pi-doppelclaude/dist/index.js -p --model doppelclaude/haiku 'Reply with exactly: bridge-ok'
```

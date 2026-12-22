# SMOKE.md

Live checks against the real Claude Code binary. Every run consumes subscription quota; run them when a change touches the SDK, pi, or either frontend, not routinely. They need Claude auth (`claude auth login` or `CLAUDE_CODE_OAUTH_TOKEN`).

## After a pi or Agent SDK bump

1. `mise run check` — the prompt-structure canaries in `tests/unit-system-prompt.ts` fail if pi renamed a section or a docs label.
2. Re-record the SDK stream fixtures (see DEV.md) and read the diff.
3. Run the pi, Pi Roam and HTTP smokes below.

## Pi

Point pi at a scratch agent dir whose `settings.json` carries your real `doppelclaude` block (replacements included) with `debug.enabled: true`, so the run exercises your prompt rather than an empty one.

```sh
mise run build
export PI_CODING_AGENT_DIR=$PWD/.test-output/agent-smoke
pi -ne -e ./packages/pi-doppelclaude/dist/index.js -p --model doppelclaude/haiku \
  'Read CHANGELOG.md and reply with its first heading, verbatim.'
```

Pass: the reply quotes the file. In `$PI_CODING_AGENT_DIR/doppelclaude.log`:

- `tools=N` with N above zero — zero means Claude Code was handed no tools.
- a `syncResult` line with the expected path (`clean-start` on a fresh session).
- an `mcp handler: read` line — the tool call round-tripped through pi.
- no 400. A 400 billed as extra usage means pi's wording reached Anthropic; check the replacements still land.

## Pi Roam

No offline test drives the plugin, so run this after changing it, `pi-runtime.ts` or the core. Install Pi Roam (`curl -fsSL https://pi.dev/roam/install.sh | sh`) and put `{ "debug": { "enabled": true } }` in `thurstonsand.doppelclaude.json` beside the server's `pi.json`.

```sh
mise run build
pi-roam plugin check packages/roam-doppelclaude
pi-roam plugin install --yes "$PWD/packages/roam-doppelclaude"
pi-roam restart
```

After changing `packages/doppelclaude` or `packages/pi-doppelclaude`, build and restart again: Pi Roam loads both through Node, which keeps them until the server stops. `pi-roam apply` is enough for the plugin's own files.

In a session on a **Claude Code** model, with `~/.local/state/pi/doppelclaude/doppelclaude.log` open:

- a prompt that needs two or more tool calls finishes on one `clean-start`. A run that dies after its first tool means a request's end reached Claude Code as a stop.
- Stop during a long reply, then send a message: the reply continues the conversation with `path=reuse`.
- `/compact` logs an `ephemeral` doppel, and the next message logs `path=rebuild` and still knows what was said before. Pi Roam keeps the last 20,000 tokens as they are, so have the session read a large file first.
- `pi-roam restart`, then another message, logs `context=saved`.
- a subagent logs a second `host` doppel, then `closing query (subagent answered)`.

## HTTP

Start the daemon with a key file and note its base URL. In an orb, `amp orb services ensure` builds and starts it from `.amp/services.yaml` and prints a portal URL; the portal accepts the daemon key alone, so no Amp sign-in is involved.

```sh
KEY=$(cat .test-output/http-state/api-key)
curl -sS -H "x-api-key: $KEY" "$BASE/v1/models"
curl -sS -N -X POST "$BASE/v1/messages" -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"model":"haiku","max_tokens":64,"stream":true,"system":[{"type":"text","text":"Amp Thread URL: https://ampcode.com/threads/T-0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d"}],"messages":[{"role":"user","content":"Reply with exactly: http-ok"}]}'
```

Pass:

- `/v1/models` lists the served models; without the key, 401.
- an unknown top-level property returns 400 naming that property.
- the stream runs `message_start` through `message_stop` and says `http-ok`.
- a second turn that replays the first assistant message exactly, thinking block included, logs `sync: compatible` and `query_reused`. A hand-written history that drops the thinking block rebuilds; that is correct.

The marker must match `THREAD_LINE` in `server.ts`, or the request is a 400 at the edge. `amp orb service logs doppelclaude-http | rg '"requestKind"'` (or the daemon's stdout elsewhere) shows the per-request diagnostic.

## OpenCode PDF history

Configure OpenCode's `@ai-sdk/anthropic` provider and the daemon's environment heading as described in the HTTP package README. Use a scratch directory containing a one-page PDF with a unique printed code; the prompt must not reveal the code. Select the provider explicitly, use the PDF's absolute client-side path, and close stdin for noninteractive runs.

```sh
opencode run --dir "$SCRATCH" --model doppelclaude/claude-fable-5-1 --format json \
  "Use read to open $SCRATCH/report.pdf. Reply only with the verification code printed inside." </dev/null
opencode run --dir "$SCRATCH" --model doppelclaude/claude-fable-5-1 --format json --session "$SESSION_ID" \
  'Without tools, repeat the verification code from the preceding PDF.' </dev/null
```

Pass: the first run emits a completed `read` call with a PDF attachment and the exact code; the same-session followup repeats it without tools. The daemon accepts the PDF tool-result request and OpenCode's adaptive `block_binding`, rebuilds the SDK query to import the document, then logs `query_reused` on the followup. Also check a top-level PDF attachment with `opencode run --file "$SCRATCH/report.pdf"`. Source URL/file-ID variants are covered offline for forwarding; their live availability depends on upstream access.

Verified with OpenCode 1.18.33 and Fable 5.1. A separate live Messages client check covers PDF tool results, a subsequent turn retaining the PDF, and a top-level PDF attachment with Haiku 4.5.

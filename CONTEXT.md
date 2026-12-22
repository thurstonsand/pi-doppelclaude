# CONTEXT.md

## Cast

- **Pi**: The host coding agent harness. Owns the TUI, tool execution, conversation history, and context management.
- **Claude Code** / **CC**: Anthropic's coding agent, spawned as a subprocess. Owns authentication, model access, and subscription quota.
- **Agent SDK**: `@anthropic-ai/claude-agent-sdk`, the programmatic interface used to spawn and drive Claude Code `query()` processes.
- **Doppelclaude** / **the bridge**: This extension, published as `pi-doppelclaude`. Presents Claude Code to Pi as a native provider and keeps the two agents' views of the conversation reconciled.

## Provider and runtime

- **Provider**: The native `pi-ai` Provider registered as `doppelclaude`. Pi's canonical model metadata is authoritative for display and behavior; Claude Code executes the requests.
- **Bridge owner**: The process-scoped singleton Provider/runtime pair. The first activation builds and owns it; later activations borrow it, so all provider calls route through one runtime. The Roam frontend has no owner: each conversation gets a runtime of its own.

## Doppels

- **Doppel**: the Claude Code counterpart of one conversation — its session, query lifecycle, and transcript — keyed by the pi session id the caller sends, or a synthetic key when absent.
- **Host doppel**: the doppel of the pi session hosting this process, designated by `session_start`. In Pi Roam, every conversation is the host of its own runtime, subagents included.
- **Guest doppel**: a doppel keyed by any other pi session id.
- **Ephemeral doppel**: the doppel of a call that belongs to no conversation's live query — title, working vibe, or a compaction summary.

### Relationships

- One host **doppel** per pi session, for the main conversation
- guest **doppels** are other pi sessions within the same process, different from the host
- ephemeral **doppels** are invocations of Claude Code that have no pi session counterpart; e.g. `streamSimple`
- A single pi session will have exactly one host **doppel**, and any number of guest or ephemeral **doppels**

## Failure handling

- **Dead query**: a Claude Code query that expired out from under a turn, either by a control request rejected by SDK teardown, or OAuth credentials revoked by a sibling process.

## Session sync

- **Sync paths**: `reuse` (Pi's history matches the live session; send only the new tail), `rebuild` (history diverged — including a rewind to a shorter context; synthesize a complete CC transcript and atomically replace the store entry), and `clean-start` (no prior context). Each doppel plans its own.
- **Cursor**: how many of Pi's messages Claude Code has been shown.
- **Carried context**: what Claude Code writes into a transcript that the client's history lacks — the context records in the first message (environment, model, date, …) and replay turn boundaries. A rebuild renders them from its own or a sibling transcript, or, in a new process, from the copy the frontend saved. Claude's thinking is bound to them, so they are kept for the conversation's whole life.

## Models and usage

- **Model catalog**: Pi's canonical Anthropic metadata intersected with the model IDs Claude Code reports it serves, plus any **refused fallbacks**
- **Refusal fallback**: CC's safeguards decline a request and the API retries on another model, keeping that conversation on it. Pi still shows the original model, even as Claude Code uses the fallback.
- **Account probe**: A one-shot CC query for `accountInfo`/`supportedModels`.
- **First-party account**: Claude Code authentication whose Agent SDK account reports subscription auth, not an API key.

## System prompt

- **Prompt sections**: pi's system message as named parts (`preamble`, `tools`, `docs`, …). Replacements patch the section that owns the text, then pi renders the whole.

## Tool bridge

- **MCP bridge**: Pi's tools exposed to Claude Code as an in-process MCP server named `custom-tools`, so every tool call flows back through Pi. CC-native tools are disabled (`tools: []`).

## Frontends

- **Core**: the `doppelclaude` package — doppels, sync planning, session store, MCP bridge, query lifecycle, retry, refusal, usage, model catalog — speaking Messages API shapes.
- **Frontend**: a package that adapts one client to core. The **pi frontend** is the `pi-doppelclaude` provider; the **HTTP frontend** is a daemon serving `POST /v1/messages`; the **Roam frontend** is the `roam-doppelclaude` plugin, which runs the pi frontend's adapter in the worker of each session in Pi Roam, Pi's browser-based server.
- **Conversation match**: how the HTTP frontend finds a request's doppel without an `Amp Thread URL:` marker — a `derived:` key fingerprinting its system prompt and first message, which every later turn repeats. Within a key, a lane continues when its served canonical history is the request's prior history.
- **Canonical history**: a Messages API history normalized for comparison: `cache_control` dropped, tool ids replaced by position within their turn.
  _Avoid_: "session" for an Amp thread; Amp has threads, pi has sessions, Claude Code has sessions, a doppel joins one of the first two to one of the third.

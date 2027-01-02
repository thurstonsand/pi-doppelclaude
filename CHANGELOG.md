# Changelog

## [Unreleased]

## [0.18.1] - 2027-01-02

### Changed

- **HTTP: one-shot requests can take an idle conversation's slot.** Titles and other calls outside a conversation used to get a 503 whenever every runtime slot was held, even by idle conversations. They now close the longest-idle one, as a new conversation does. A request first takes a slot that is already closing, so a run of one-shots closes one conversation, not one each.
- **HTTP: requests refused for lack of a slot are recorded as `capacity`.** `errorCategory` used to call them `invalid_request`.

### Fixed

- **HTTP: conversations that arrive together no longer refuse each other.** At the runtime limit, each new request closed an idle conversation to make room, then counted the others still waiting and returned 503.
- **Claude Code's context is saved while a turn runs, not only when it ends.** A conversation evicted or restarted in the middle of a turn lost its context, or got an older copy, so its next request missed the prompt cache and Claude lost its earlier thinking.
- **Claude reads long tool results whole, up to 500,000 characters.** Claude Code replaced any text result over 50,000 characters with a 2 KB preview or an error, and a path Claude could not open. A rebuild then sent the full text and missed the prompt cache.
- **Images and failed tool calls survive a restart unchanged.** Claude Code adds a note beside every image and turns a failed result into one trimmed string, cut in the middle past 11,024 characters. A rebuild sent them as the client wrote them, so the prompt cache missed from the first one on.
- **A message sent while Claude worked is no longer repeated after a rebuild.** Claude read it twice, and the prompt cache missed from there on.

## [0.18.0] - 2026-12-29

### Breaking Changes

- `doppelclaude`, `pi-doppelclaude`, and `http-doppelclaude` now require Node.js 26.13.0 LTS or newer

### Added

- **HTTP: multiple API keys and client attribution.** `DOPPELCLAUDE_HTTP_API_KEYS` (and `DOPPELCLAUDE_HTTP_API_KEYS_FILE`) accepts a JSON array or comma/newline list of API keys alongside `DOPPELCLAUDE_HTTP_API_KEY`. Every `request_complete` record logs the matched caller key's SHA-256 hex digest as `clientKeyHash`, and startup errors redact every configured inline and file-backed key.

### Changed

- Updated the HTTP container image to Agent SDK 0.3.358 (Claude Code 2.1.358) and Anthropic's TypeScript SDK 1.25.0

## [0.17.0] - 2026-12-22

### Added

- **The Pi Roam plugin is on npm.** Install it with `pi-roam plugin install npm:roam-doppelclaude` instead of from a checkout, and remove the old folder source from Roam. Its version matches `pi-doppelclaude`.

## [0.16.0] - 2026-12-22

### Added

- **Claude models in Pi Roam** — `packages/roam-doppelclaude` is a [Pi Roam](https://pi.dev/roam) plugin that adds Claude Code as a model provider, on the same bridge as pi's TUI. It is not on npm; its README covers installing it from a checkout.

### Changed

- Upgrade to **Agent SDK 0.3.355** (Claude Code 2.1.355). With Pi 1.11.0's catalog, Doppelclaude can offer Opus 5.6 and Sonnet 5.6 when Claude Code reports access. Claude Code also fixes a fluctuating prompt hint that caused cache misses after restart.
- The HTTP container image updates its Anthropic client to `@anthropic-ai/sdk` 1.23.0 and refreshes the digest of its Node 26.15.1 base image.
- **Compaction is now pi's own.** Pi writes the summary through Doppelclaude like any other request, instead of Doppelclaude running its own copy of pi's compaction. Summaries still run in a separate Claude Code process, and `allowExtraUsage` now covers them. They still carry the read and modified file lists forward, except that a session's first compaction after upgrading drops the lists from compactions older versions made.
- **Claude Code no longer describes its own machine and date to Claude** when the prompt is pi's or an HTTP client's. Recent versions add that note after the first message, and it named the wrong machine whenever tools ran elsewhere, as they can in Pi Roam. Existing conversations keep theirs, so their cache and thinking survive. The `append` and `claude-code` prompt modes are unchanged. Needs Claude Code 2.1.353 or newer.
- **Dropped thinking is reported once.** Resuming a session no longer repeats the warning for thinking an earlier reply already reported. A compaction starts the count again.
- **HTTP: a conversation stuck in a loop is stopped.** A client whose history never matches the replies it was sent restarts Claude on every tool result, unattended and at full cost. After 15 in a row the daemon answers 400; the next message continues the conversation. The longest such run in two months of ordinary traffic was 12. Request records count it in `divergedToolTurns`.
- **HTTP: request records list every attempt.** `attempts` gives the model, stop reason, and token usage of each reply Claude Code asked for, including refused ones. `usage` still covers only the reply that was served.

### Fixed

- **HTTP: a reply rerouted after a refusal arrives intact.** When Claude refused a reply it had begun and Claude Code retried on another model, clients received the retry's text and tool input empty. The client then ran empty tool calls and sent back a history that did not match, which started a new session, a new refusal, and the same damage, without end.
- **A rerouted reply that calls no tool is no longer reported as a refusal.** The refused attempt's error outlived the retry that answered.
- **Tool calls from a refused reply are never run.** If Claude refuses after it has started a tool call, the reply now ends in an error. Before, the client could run the call, even with its input cut off.
- **Closing a session mid-turn stops Claude Code from calling the API.** It used to keep requesting replies nobody would read, for up to two seconds, whenever a rebuild replaced a session waiting on a tool call.
- **Stopping a reply that follows a tool call works when each request brings its own abort signal**, as the HTTP frontend's do. A client that disconnected there left Claude Code answering.

## [0.15.4] - 2026-12-21

### Changed

- Upgrade to **Agent SDK 0.3.353** (Claude Code 2.1.353). Claude Code preserves earlier messages in more resumed sessions, returns complete text in SDK results, and fixes empty results when a reply switches to a fallback model.
- The HTTP container image updates its Anthropic client to `@anthropic-ai/sdk` 1.22.0.

## [0.15.3] - 2026-12-18

### Changed

- Upgrade to **Agent SDK 0.3.346** (Claude Code 2.1.346). Claude Code fixes a rare stall introduced in 2.1.335, better recognizes damaged replies before a tool runs with incomplete input, and fixes some resumed sessions losing earlier messages or cached thinking behind a gateway.
- The HTTP container image updates to Node 26.15.1, which fixes CVE-2026-143945, a critical memory corruption in `JSON.parse`, and `@anthropic-ai/sdk` 1.20.0.

## [0.15.2] - 2026-12-03

### Changed

- Upgrade to **Agent SDK 0.3.335** (Claude Code 2.1.335), from 0.3.330. Claude Code now retries stalled streaming replies, reports a clearer error when a proxy cuts a compressed response short, retries without an explicit thinking-off setting when the model rejects it, and recovers a session after a tool call with malformed input. The packages now require Agent SDK 0.3.332 or newer.
- The HTTP container image updates its dependencies, including `@anthropic-ai/sdk` 1.14.0 and sharp 0.35.6, and pins its base image to Node 26.13.1.

## [0.15.1] - 2026-11-25

### Changed

- **Requires pi 1.6.1 or newer.** Doppelclaude now follows the Reasoning drops toggle under Notices in `/settings`. If you leave it unset, Doppelclaude still warns you about newly dropped thinking. Pi migrates an explicit `showCacheMissNotices` choice, so it still takes precedence.

## [0.15.0] - 2026-11-22

### Added

- **pi tells you when Claude's API drops earlier thinking** — the API can remove thinking blocks from earlier turns before Claude reads the request, for example when the conversation before them has changed since they were written, and says so with a reason. Doppelclaude used to discard that report, so Claude continued without its earlier reasoning and nobody knew. pi now shows `⚠ Claude's API dropped 2 earlier thinking blocks before this reply (prefix_binding_mismatch)` after the reply, with the API's reasons verbatim, only when the count rises above the previous reply's. The report is also kept on the message as pi's own `anthropic_input_transformations` diagnostic. If you have set pi's `showCacheMissNotices`, pi's setting decides instead: `true` shows pi's own notice for it, and `false` hides it.
- **HTTP: `message_start` carries `input_transformations`** — the API's report of what it changed in the request, such as dropped thinking, now reaches clients as the Messages API sends it.

### Fixed

- **Claude keeps its earlier thinking after you resume a session** — after `pi --session`, `--continue`, `/resume`, or any pi restart, Claude's API dropped all the thinking from before the restart (`prefix_binding_mismatch`), and the prompt cache missed from the first message on. Claude binds each thinking block to everything before it, including the context Claude Code puts in the first message: working directory, platform, model, and date. A new process had no copy of that context, so it sent a different first message. Doppelclaude now saves that context word for word in the pi session, as an entry pi never sends to the model, and uses it when it rebuilds the conversation. The HTTP daemon saves the same context per thread under its state directory, in `contexts/`, so its restarts keep thinking too. The saved context is kept for the life of the conversation, because the binding never expires. A resumed conversation therefore still sees the date it started on, as it does in Claude Code's own `--resume`.

## [0.14.22] - 2026-11-16

### Changed

- Upgrade to **Agent SDK 0.3.325** (Claude Code 2.1.325).

## [0.14.21] - 2026-11-12

### Changed

- pi-doppelclaude declares pi's packages as peer dependencies at any version (`*`) instead of `>=1.5.0`, as pi's package guidance asks. pi supplies them to every extension it loads, so the range was a floor nothing enforced.

### Fixed

- **pi keeps working after it compacts between tool calls** — when pi compacted the conversation while a tool ran, the next turn ended with an empty reply and the agent stopped until you typed "continue" ([#45](https://github.com/thurstonsand/pi-doppelclaude/issues/45)). The compaction closes Claude Code's live query, and the bridge read the tool results that query was waiting on as left over from an abort. The run now continues from the results on a fresh Claude Code session built from the compacted history. A run you abort while a tool runs still ends there.

## [0.14.20] - 2026-11-10

### Changed

- Upgrade to **Agent SDK 0.3.322** (Claude Code 2.1.322).

### Fixed

- **pi no longer warms the prompt cache through doppelclaude** — pi's cache warming replays a conversation's last request to keep its cache entry alive, by default for up to 30 minutes after every run since pi 1.5.1. Through doppelclaude each replay started a Claude Code subprocess, cut it off after one token, and made the conversation's next turn rebuild its Claude Code session, spending quota and the cache it meant to save. Doppelclaude models now give pi no cache lifetime, so `/session` shows cache warming as inactive (`cache lifetime unavailable`) for them.

## [0.14.19] - 2026-11-09

### Added

- **pi warns before your Claude Code sign-in ends** — when Claude Code reports that its stored claude.ai login ends within 10 days, the notice Claude Code's own `claude -p` gives, pi shows a warning once per session with the date and the command that renews it (`claude auth login`), instead of every turn failing once it has ended. Logins from an API key or a token in the environment report no end date and get no warning.
- **HTTP: `request_complete` records when the sign-in ends** — each `sdk_result` execution carries `credentialExpiresAt`, the end of the stored claude.ai login Claude Code used, or `null` for any other credential.

### Changed

- Upgrade to **Agent SDK 0.3.319** (Claude Code 2.1.319).

## [0.14.18] - 2026-11-02

### Added

- **pi shows what changed after an update** — pi-doppelclaude now ships this changelog, so the first time pi starts after an upgrade it shows the entries since the version you had.

### Changed

- **HTTP: images built from `main` report the release they follow** — every package.json on `main` now carries the latest release's version, so a `main-sha-*` image reports that version instead of `0.0.0`. Its `org.opencontainers.image.revision` label still names the exact commit.

### Fixed

- **Claude Code's cached rollouts remain available with telemetry disabled** — bridge subprocesses can now read cached feature flags, including the message-threads rollout that avoids resending full history on every request. Telemetry and flag fetching remain disabled; message threads still depend on the account's cached rollout.

## [0.14.17] - 2026-11-02

### Changed

- **Requires pi 1.5.0 or newer** — doppelclaude now streams tool arguments through pi 1.5.0's own incremental parser and reads key hints from pi 1.5.0's renderer options. On an older pi it refuses to load with "pi-doppelclaude requires pi 1.5.0 or newer" instead of failing partway through a turn. Hosts that must stay on pi 1.4.0 should stay on 0.14.16.
- Upgrade to **Agent SDK 0.3.316** (Claude Code 2.1.316).
- **HTTP: the container image runs on Node 26** (26.13.0 LTS), up from Node 24.

### Fixed

- **pi 1.5.0 no longer fails every request in `"pi"` and `"append"` modes** — pi 1.5.0 reworded its opening line and documentation heading, which the system prompt rewrite rejected as an unrecognised preamble. The rewrite now recognises pi 1.5.0's wording.
- **Large tool calls no longer stall pi while they stream** — the bridge parsed a tool call's whole argument text again on every streamed piece, once in the core and once more for pi, so a 300 KB `write` spent about 9 seconds of CPU blocking pi's display. The core now parses each tool call once, when it ends, and pi's live preview uses pi's own incremental parser, as pi's built-in providers have since 1.5.0. A tool call cut off mid-stream keeps the arguments it had streamed.

## [0.14.16] - 2026-11-02

### Added

- **HTTP: every structured record names its release** — `startup`, `request_complete`, and `runtime_close` carry the daemon's `version`, so cache behaviour in the telemetry can be compared release against release. Images built from `main` report `0.0.0`.

## [0.14.15] - 2026-10-27

### Changed

- Upgrade to **Agent SDK 0.3.310** (Claude Code 2.1.310).

### Fixed

- **Rebuild divergence no longer stops at tool ids** — `query_created.rebuild.divergence` skips a tool call's `id`, its result's `tool_use_id`, and the API's `caller`, which never reach the cached prompt: a live rebuild under a client's own tool ids, without `caller`, read the whole cached prefix. Amp reassigns every tool id, so the diagnostic reported that harmless difference first and hid the one that ended the cache.

## [0.14.14] - 2026-10-26

### Added

- **Extra Usage guard** — a turn Claude Code reports as billed to Extra Usage instead of your plan limits fails with a non-retryable billing error, and the query stops before Claude Code sends another request. Opt out with `doppelclaude.provider.allowExtraUsage` in pi or `DOPPELCLAUDE_ALLOW_EXTRA_USAGE=1` for the HTTP daemon. Pi's compaction summary is not guarded.
- **Pi labels doppelclaude cost as a subscription's** — the footer shows `(sub)` after the list-price cost. Login stays with `claude auth login`; pi stores no credential.
- **HTTP: incremental prompt log** — `DOPPELCLAUDE_RECORD_PROMPTS=<path>` appends each distinct prepared system prompt and tool list once per daemon process, keyed by the same `fingerprint` that `request_complete`'s `configurationFields.prompt` and `.tools` carry, so a configuration change in the telemetry can be diffed against the text that caused it. It stays off stderr and rotates like the telemetry file. Unlike `DOPPELCLAUDE_RECORD_REQUESTS`, it holds no history.
- **Rebuilds report where they stopped matching** — `query_created.rebuild.divergence` compares the rebuilt transcript with the one it replaces, request message by request message, and names the first block that renders differently (`role`, `block`, the two block types, and which fields differ), or `at: null` when one is a prefix of the other. That block is where the rebuild's cached prefix ends. Only types and field names are logged.

### Changed

- **Long tool descriptions reach Claude whole without relocation** — the bridge sets Claude Code's `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` for every subprocess instead of moving oversized descriptions into the system prompt. The binary probe, its cache file, the cap fields in the HTTP `startup` record, the `relocatedToolDescriptions` request fields, and the `toolDescriptionCap` setting are gone; a leftover `toolDescriptionCap` in settings is ignored. Needs Claude Code 2.1.280 or later, which the bundled SDK ships.

### Fixed

- **HTTP: `changedConfigurationFields` compares a runtime with its own last request** — a continued or reused runtime was compared with the thread's latest request, which in a thread with two runtimes (Amp's main thread beside its Oracle) reported their standing difference as a change on every alternation. An opened runtime still compares with the thread's latest request.
- **Claude Code's silent-turn reminder is off** — Claude Code no longer tells the model the user has not heard from it in a while; the caller owns the conversation.
- **Every Claude Code subprocess gets the same environment** — the runtime now owns the child environment and spawn policy for both frontends, so a flag can no longer reach one and miss the other. The HTTP daemon now disables Claude Code's nonessential traffic (telemetry and error reporting) as pi did, pi now disables tool search as the daemon did, and both turn off Claude Code's moving total-tokens countdown.

## [0.14.13] - 2026-10-25

### Added

- **HTTP: telemetry that survives restarts** — `DOPPELCLAUDE_LOG_FILE=<path>` also appends the daemon's structured records (`startup`, `request_complete`, `runtime_close`) to a JSONL file that rotates at 64 MiB and keeps eight older files. Records written only to stderr lasted as long as the log driver kept them: Docker's default driver deletes them with the container, and a shared journal can evict them within hours.

## [0.14.12] - 2026-10-24

### Changed

- Upgrade to **Pi 1.4.0** and **Agent SDK 0.3.308** (Claude Code 2.1.308).

### Fixed

- **Model switches no longer restart Claude Code** — switching models mid-conversation now calls `setModel` on the running query instead of closing and respawning it, as documented since the persistent query landed. Since 0.12.0 every switch paid a fresh process spawn; the next turn now starts about a second and a half sooner. Pi and the HTTP frontend both benefit.
- **HTTP: Amp subagents, the Oracle, and the thread reader work again** — Amp no longer puts the parent's `Amp Thread URL:` line in their prompts, so they arrived markerless and failed the bounded one-shot gate with `400 unkeyed requests require …`. A markerless one-shot (one text-only user message, no tools) now runs ephemerally at any size or output limit, and any other markerless request is a conversation keyed by its system prompt and first message, so a subagent's later turns continue its warm runtime. Conversations that share an opening share the key but never rebuild each other's runtime. `request_complete` gains `requestKind: "derived"`; `anonymousEligible` and `anonymousContextBytes` are gone.
- **HTTP: guidance that mentions `Amp Thread URL:` no longer fails the thread with 400** — Amp's own prompt names `<instructions>` mid-sentence, which left the wrappers unbalanced, so instruction filtering never applied to real Amp prompts and any guidance naming the label counted as a malformed or duplicate marker. Only tags standing alone on their line are wrappers now, so guidance is filtered again, and outside it only a line opening with the label is validated as a marker.

- **Rebuilds of lanes that started on tool results keep the prompt cache** — when a runtime's first request ends in tool results (after a restart, an idle expiry, or a new lane beside a busy one), Claude Code writes a `No response requested.` turn and the replay prompt between those results and the reply, and every later live request carries them. A rebuild without them read nothing past the system prompt and tools. Rebuilds now put each such boundary back where the previous transcript had it. They also see the turn in flight: transcripts are now mirrored into the session store as Claude Code writes them instead of once per turn, so a rebuild arriving mid tool loop no longer reads a transcript missing that turn's context records and boundary, which also left 0.14.11's context carrying with nothing to carry in most Amp rebuilds. On a recorded Opus Amp conversation, the own rebuild of a replay-started lane went from reading 48,770 cached tokens (system and tools) and writing 13,888 to reading 61,275 and writing 1,435. `query_created.rebuild` gains `turnBoundaries` and `skippedTurnBoundaries`.

## [0.14.11] - 2026-10-21

### Added

- **HTTP: every workaround reports when it fires** — so their frequency and effect on the cache can be tracked in production, where debug logging is off. `query_created` executions carry `rebuild` counts (where the context records came from, how many were carried, empty tool results rendered, tool ids sanitized, tool results the pairing repair wrote or dropped), the `trigger` that spawned the query, and a forced rebuild's `forcedCause`. New `compensation` executions record output-ceiling retirement, dead-query retries, interrupt outcomes, session invalidation, and unexpected exits; `sdk_api_retry` and `model_refusal` record Claude Code's own retries and refusal fallbacks; `sdk_result` carries each query's own usage. Request records count relocated tool descriptions, and a `startup` record names the tool-description cap and whether it was scanned, cached, or a fallback.

### Fixed

- **Rebuilds keep the prompt cache** — a rebuilt transcript now renders the prompt the live query sent, so a rebuild reads the cached history instead of re-caching everything after the system prompt and tools. Claude Code keeps its injected context (environment, model, date, token budget) as transcript records after the prompt it arrived with; a rebuild without them got that context injected at the new tail, which changed message 0. Rebuilds now carry those records from the conversation's previous transcript, or, for a new HTTP runtime beside a busy one, from that sibling's, and render empty tool results the way Claude Code does live. Images and results large enough for Claude Code to persist to disk still render differently, so a rebuild re-caches from the first of those.

## [0.14.10] - 2026-10-21

### Changed

- Upgrade to **Agent SDK 0.3.303** (Claude Code 2.1.303).

## [0.14.9] - 2026-10-17

### Fixed

- **HTTP: no more "another request for this conversation is active"** — a thread can now hold several warm runtimes. When Amp resends a request whose stream dropped before the daemon saw the disconnect, or runs Oracle calls (sometimes in parallel) under the parent thread's marker, the overlapping request gets its own runtime instead of a 409. Each request continues the idle runtime that last served exactly its history and settings, so switching between main and Oracle no longer rebuilds the main conversation. `request_complete` records gain `lane` (`continued`, `reused`, `opened`) and `threadRuntimes`.

## [0.14.8] - 2026-10-16

### Added

- **HTTP: Haiku alias, and every family the SDK reports** — requests can use `haiku` alongside `opus`, `fable`, and `sonnet`. Aliases are no longer a fixed list: any family the SDK catalog reports a stable model in becomes an alias at startup, resolved the same way as before, so a new family works without a bridge release.

### Changed

- Upgrade to **Pi 1.3.0**, **Agent SDK 0.3.301** (Claude Code 2.1.301), and **Anthropic SDK 0.135**.

## [0.14.7] - 2026-10-15

### Added

- **HTTP: inbound request recording** — `DOPPELCLAUDE_RECORD_REQUESTS=<path>` appends one JSON line per admitted Messages request with the prepared system prompt, tools, full request body, and the `requestId`, thread, and model fields that correlate it with `request_complete`. Off by default; it writes prompts and history to disk, so use it only for a capture. `request_complete` records remain hash-only.

## [0.14.6] - 2026-10-14

### Fixed

- **HTTP: long-prompt Amp titles no longer fail** — markerless one-shot requests are now admitted up to 32 KiB of serialized context, up from 16 KiB. A thread whose first message pushed its title request past the old cap was rejected on every retry and never got a title. Multi-message and tool-bearing requests are still refused without a marker.

## [0.14.5] - 2026-10-12

### Changed

- Upgrade to **Pi 1.1.0**, **Agent SDK 0.3.296** (Claude Code 2.1.296), and **Anthropic SDK 0.133**. Haiku 5.5 now takes its metadata from Pi's own catalog.
- **Refusal notices follow Pi's transcript padding** — the "Claude declined" entry honors the new `/settings` output padding instead of always indenting one column.

### Fixed

- **Long tool descriptions stay in the tool list** — Claude Code 2.1.295 reshaped how it sets its MCP description cap, and the probe misread it as ~1000 characters, relocating any tool description longer than that into the system prompt. The probe now reads the real 4096-character cap, and the fallback when it cannot is 4096 instead of 2048.

## [0.14.4] - 2026-10-09

### Fixed

- **HTTP: thinking-less history no longer rebuilds every turn** — Amp sends some threads (those that switched providers) with every thinking block stripped. History matching now ignores assistant thinking, so those threads reuse the live query instead of re-uploading their whole history on every tool call.

## [0.14.3] - 2026-10-09

### Changed

- Upgrade to **Agent SDK 0.3.295**, which serves **Haiku 5.5** as `claude-haiku-5-5`.

## [0.14.2] - 2026-10-06

### Changed

- Upgrade to **Pi 1.0.4**. The system-prompt rewrite and the model catalog are unchanged against Pi 1.0; no settings changes are needed.
- **HTTP frontend tracks Anthropic SDK 0.131** — response messages now carry `diagnostics: null`, matching the current Messages API shape.
- The container image's Node 24 base is refreshed.

## [0.14.1] - 2026-10-02

### Fixed

- **Survive slow answers to rejected tool calls** — when Claude Code rejects a misnamed tool call and retries with the right name before the client returns the rejection's error, the bridge no longer mistakes the retried call for a stuck handler and tears down the query. Amp, which takes seconds to answer, previously saw its turn end empty mid-task; Pi always answered first and never hit it.

## [0.14.0] - 2026-09-30

### Added

- **Provider request hooks** — Pi's `before_provider_request` handlers can rewrite the newest message or narrow tools. Changes to the model, system prompt, or delivered history fail the turn. `after_provider_response` reports API-attempt status, including retries, without headers.

### Changed

- Upgrade to **Pi 0.99.1** and **Agent SDK 0.3.285**.

### Fixed

- **Preserve OpenCode PDF history** — attached PDFs and documents returned by tools reach Claude Code intact. Supported document, search-result, URL/file-image, and redacted-thinking content survives SDK delivery.
- **Accept current Anthropic client options** — support OpenCode's adaptive-thinking binding hint, disabled/omitted thinking, `xhigh` effort, custom-tool markers, and cache hints. Unsupported controls remain explicit errors.
- **Honor Pi's output ceiling** — `maxTokens` reaches Claude Code, and payload hooks can change it through `max_tokens`.
- **Keep the requested model visible after refusal fallback** — record the served model as `responseModel`, allowing Pi to account for each model separately.

## [0.13.1] - 2026-09-27

### Fixed

- **Keep the cache across output-ceiling changes** — `max_tokens` is applied to the live query instead of rebuilding it, so Amp's compaction (summary at 16384, compacted thread at 32000) no longer forfeits the cached prompt prefix twice per compaction. A reply the model stops at the ceiling now ends there, instead of Claude Code silently asking the model to continue.

## [0.13.0] - 2026-09-27

### Added

- **Serve OpenCode alongside Amp** — the HTTP frontend keys OpenCode conversations by its `X-Session-Id` header, runs its title and compaction requests as isolated one-shots, and replaces OpenCode's environment-block heading, which upstream otherwise rejects as extra usage, with wording from `DOPPELCLAUDE_HTTP_OPENCODE_ENVIRONMENT_HEADING`.

## [0.12.4] - 2026-09-24

### Fixed

- **Serve split steers on the live query** — when Amp answers a tool call with the results in one user message and the user's mid-turn text in a second, the HTTP frontend now delivers both to the waiting query instead of rebuilding the conversation cold.

## [0.12.3] - 2026-09-23

### Fixed

- **Preserve warm tool continuations** — avoid unnecessary history rebuilds (breaks cache) when Amp omits direct-call metadata or changes JSON object-key order.

## [0.12.2] - 2026-09-23

### Changed

- Bump to pi 0.87.1
- System prompt replacement targets pi's sections, not its text. pi now publishes its system message as named sections (`preamble`, `tools`, `docs`, …), so each replacement now applies to the section that owns it and the result renders through pi's own `getSystemMessageText`.

### Fixed

- pi reworded its system prompt, so two of the three passages were no longer getting replaced. Updated wording to match the new prompt.

## [0.12.1] - 2026-09-23

### Added

- **Inspect the SDK model catalog** — authenticated `GET /v1/sdk-models` reports exact SDK model IDs, display names, current bridge alias targets, SDK version, and snapshot time.
- **Sonnet alias** — HTTP requests can use `sonnet`, resolved from the SDK catalog at startup alongside `opus` and `fable`.
- **Multi-architecture container images** — published HTTP frontend images support Linux amd64 and arm64.

### Changed

- **Opus 5.5 support** — update the Agent SDK to 0.3.280, whose `opus` alias resolves to `claude-opus-5-5`.

### Fixed

- **Instruction examples no longer break Amp thread identification** — ignore balanced `<instructions>...</instructions>` regions when finding the thread marker. Unbalanced wrappers fall back to validating the full prompt; malformed or duplicate markers still return 400.

## [0.12.0] - 2026-09-22

### Added

- **Amp HTTP frontend** — `http-doppelclaude` provides an authenticated Messages endpoint with thread-keyed warm sessions, renamed tool-ID reconciliation, restart/history recovery, idle eviction, bounded retries, streaming keepalives, and graceful shutdown. Requires Node 24 and first-party subscription authentication.

### Changed

- **Shared core** — split the repository into `doppelclaude`, `pi-doppelclaude`, and `http-doppelclaude` workspaces. Pi's published package name and configuration remain unchanged; packages now ship built JavaScript. Tool-description handling and account probing are shared without a Pi dependency in core.

### Fixed

- **Tool-description cap detection supports Claude Code 2.1.278** — recognize the generalized truncation helper in current native binaries and invalidate cached fallback results when the probe changes.

## [0.11.0] - 2026-09-11

### Added

- **`oauthTokenCommand` setting** — a command that prints a long-lived subscription token, run once at startup to populate `CLAUDE_CODE_OAUTH_TOKEN` for the Claude Code subprocesses. Allows for pulling credentials from a password manager.

## [0.10.1] - 2026-09-03

### Added

- **Use models before pi.dev reports them** — when Anthropic releases new models, they will show up in Claude Code before being present from pi.dev. In those cases, surface them as selectable, but missing some of the metadata from pi. Still fully usable.

### Fixed

- **Stop re-sending the entire conversation after compactions** — after a `/compact` or a rewind, each later turn rebuilt the transcript into a fresh Claude Code process, often paying the full cache cost again.
- **A failed tool call no longer degrades the rest of the session** — a tool handler left waiting for a result it could never get would strand the query, and every later turn in that conversation got its own throwaway Claude Code subprocess. Terminal errors now release whatever is still waiting.
- **Stop allowing tools during compaction** — explicitly set `toolChoice: "none"` for summarizer.
- **Better selection of system prompt replacement** — tune the regex to better select the part of the system prompt to replace, preventing accidental replacements elsewhere.

### Changed

- Bump to pi 0.84.3
- Improved logging of session rebuilds so that it's easier to track why

## [0.10.0] - 2026-08-16

### Fixed

- **Tool calls stream** — a `write` or `bash` call wouldn't stream in as it writes. The bridge now requests streaming so it doesn't just sit there until completion.
- **Long tool descriptions arrive whole** — Claude Code truncates every MCP tool description at 2048 characters, and pi has no such limit, so oversized descriptions were getting cut off. Migrate those descriptions (only) to the system prompt where there's no length limit.

### Added

- **`toolDescriptionCap` setting** — unset probes the Claude Code binary for its actual limit, a number pins it, `false` turns the relocation off.

## [0.9.0] - 2026-08-06

### Changed

- **Requires pi 0.84** — the model catalog now rides pi's publication contract: pi owns catalog storage, supersession fencing, and write ordering, so the bridge's own generation counter and write chain are gone. Failed fetch attempts are recorded as ordinary checks, matching pi's catalog flow.

### Added

- **Catalog refetches revalidate with ETag** — the 4-hourly pi.dev catalog fetch sends `If-None-Match` and takes the body-less 304 when nothing changed.

### Fixed

- **A logged-out Claude Code is reported as such** — instead of Pi's misleading "No API key found for doppelclaude" pointing at the unrelated `/login` flow, auth failures now name `claude auth login` and the restart/`/model` recovery paths.

## [0.8.2] - 2026-08-04

### Fixed

- **`/reload` no longer breaks the session with "Unsupported Doppelclaude model"** — after a reload, the next message could fail with `Unsupported Doppelclaude model: doppelclaude/<model>`, and stayed broken until the model was picked again from `/model`.

## [0.8.1] - 2026-08-04

A review pass over upstream [`pi-claude-bridge`](https://github.com/elidickinson/pi-claude-bridge)'s recent activity; the fixes below are ported from it.

### Fixed

- **Claude Code no longer writes auto-memory** — it was unintentionally saving its own notes to `~/.claude` during bridge turns.
- **Parallel tool calls survive session rebuilds** — when a conversation had to be rebuilt, only the first result of a parallel tool batch made it through; the rest were silently replaced with "[no tool result recorded]" stubs. All results now survive.
- **Images in tool results survive rebuilds too** — screenshots and other images returned by tools were being flattened to text and lost.
- **Rebuilds no longer tell Claude it has built-in tools** — a rebuilt conversation could name old tool calls after Claude Code's own tools (`Read`, `Bash`, ...), tempting the model to call tools that don't exist here.

### Added

- **Tests now replay real recorded Claude Code streams** — instead of hand-written imitations. Re-record on an SDK bump and the diff shows exactly what the SDK changed.
- **Diagnostic tools for inspecting Claude Code's API traffic** — a capture proxy and a request differ in `diag/`, plus a doc of confirmed findings about caching and a resume-ordering bug in CC itself.

## [0.8.0] - 2026-08-02

### Added

- **Add: doppel session model** — every provider call now runs in its own _doppel_, the Claude Code counterpart of one conversation, keyed by the pi session id it carries. This enables multiple parallel sessions to exist within the same process, important for certain extensions that trigger their own inference.
- **Add: retry-once on a dead query** — If the underlying Claude Code session errors out for any reason, try again one time to catch any potentially transient issues.

### Fixed

- **Fix: rewinds rebuild instead of degrading** — `/undo` and session-tree navigation to a shorter history now plan a proper transcript rebuild. Previously the shorter context was mistaken for an auxiliary call and the conversation fell into cache-less one-shot queries for the rest of the session.

### Changed

- **Debug: log lines name their doppel** — `syncResult`, fresh-query, and turn-completion lines carry `doppel=<kind>:<key8>` (e.g. `doppel=host:019fbf9c`, `doppel=ephemeral:4ad75ca2`), so interleaved conversations in one process are distinguishable in `~/.pi/agent/doppelclaude.log`.

---

> ## `pi-claude-bridge` is now `pi-doppelclaude`
>
> Version 0.7.0 is the first release published from this fork, under a new name and a new npm package: **`pi-doppelclaude`**.
>
> Everything below 0.7.0 was released by [Eli Dickinson](https://github.com/elidickinson) as [`pi-claude-bridge`](https://github.com/elidickinson/pi-claude-bridge), which was itself based on [`claude-agent-sdk-pi`](https://github.com/prateekmedia/claude-agent-sdk-pi) by [Prateek Sunal](https://github.com/prateekmedia). That history is preserved here in full. The two packages are independent from 0.7.0 forward.
>
> The provider ID, settings key, environment variables, and log paths all changed with the name. See the 0.7.0 entry for the migration.

---

## [0.7.0] - 2026-07-28

The fork's first release. Between 0.6.2 and here, essentially every layer was rewritten: the provider registration, the model catalog, the settings surface, the session store, and the tool dispatch path.

### Renamed

- **Rename: `pi-claude-bridge` → `pi-doppelclaude`** — new npm package, new GitHub repository, new provider identity. Nothing is aliased and nothing migrates automatically:
  - Provider ID `claude-bridge` → `doppelclaude`, so `claude-bridge/claude-opus-4-8` becomes `doppelclaude/claude-opus-4-8`. Update `/model` selections, `defaultProvider`, and `defaultModel`. Sessions pinned to the old provider will not resolve.
  - `~/.pi/agent/claude-bridge.json` and project-level `.pi/claude-bridge.json` are gone. Move their contents under a `doppelclaude` key in `~/.pi/agent/settings.json`.
  - `CLAUDE_BRIDGE_DEBUG` → `DOPPELCLAUDE_DEBUG`, `CLAUDE_BRIDGE_DEBUG_PATH` → `DOPPELCLAUDE_DEBUG_PATH`.
  - Default log path `~/.pi/agent/claude-bridge.log` → `~/.pi/agent/doppelclaude.log`.
- **Docs: README rewritten** — reorganized around the system prompt requirement, with the model catalog, cost accounting, and debugging surfaces documented against the current implementation rather than the pre-rewrite one.

### Added

- **Add: native pi Provider** — replaces the legacy `registerProvider(name, config)` shape and its fake API key, synthetic base URL markers, and partial model projection. Authentication is ambient: a closed, no-prompt Agent SDK control query validates a first-party Claude Code account, concurrent checks share one in-flight probe, and `/login doppelclaude` opens an informational dialog instead of asking for a key pi will never hold.
- **Add: bring-your-own system prompt** — Anthropic matches on pi's system prompt to detect and refuse the Agent SDK running under another harness. The identifying passages are now replaceable through `provider.systemPromptReplacements`. Every replacement is required, since a bundled fallback would just be one more fixed string to match on.
- **Add: dynamic model catalog** — the hardcoded model IDs are gone. The catalog is what Claude Code advertises intersected with what pi can describe, with bundled metadata as the floor and pi's canonical remote catalog overlaid on top. Dated snapshots normalize onto the family ID so sessions persist; mutable aliases like `sonnet` name no family and never enter the catalog. Discovery costs a Claude Code boot, so it runs once on an installation with no cached allowlist and not again.
  - One exception: when Claude refuses to answer a question and falls back to a dumber model, that model gets registered ad-hoc as it appears.
- **Add: Anthropic Agent SDK 0.3 integrity signals** — served-model accounting now diffs cumulative per-model `modelUsage` at each terminal result, so a fallback turn is priced from the model actually served while keeping the requested model as message identity. Structured rate-limit buckets, `api_retry` status, and assistant error categories map to pi warnings and 429/529 terminal errors. Where the SDK's declarations fall short, the bridge fails closed rather than reconstructing private wire contracts.
- **Add: live MCP reconciliation** — a changed pi tool set reconciles through verified `setMcpServers()` receipts on the running process instead of rotating the Claude Code session.
- **Add: persistent streaming query** — one streaming-input query stays alive across compatible top-level turns, with steering routed through a typed push queue and model-only changes applied via `setModel`. Reentrant work still uses one-shot queries.

### Changed

- **Refactor: configuration moved into pi's settings** — the dedicated `claude-bridge.json` files (global and project) are no longer read at all. Configuration is one `doppelclaude` key in global `~/.pi/agent/settings.json`.
- **Refactor: SDK-backed session store** — session state is an authoritative in-memory `SessionStore` keyed by session UUID with per-query revision fencing, replacing direct Claude Code JSONL rewriting and its path hashing, filesystem verification, and post-abort UUID rotation. Completed queries drain to natural EOF before replacement so every mirror frame flushes; first-spawn JSONL fragments are deleted after the writer provably exits, so stale sessions stop appearing in `claude --resume`.
- **Change: `models.json` overrides now apply** — 0.6.2 could not be tuned without editing `src/models.ts`, because pi did not apply `modelOverrides` to extension-registered providers. pi 0.82 does, and the composed result drives display, compaction threshold, and the Claude Code request form. Adding models, or overriding `api` or `baseUrl`, remains unsupported and hides the model.
- **Refactor: typed test suite** — Node tests and the RPC harness moved to TypeScript, and the shell/Python usage diagnostic became typed Node.
- **Bump: Claude Agent SDK 0.3.219, pi 0.82** — the minimum peer floor for `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` is now 0.82.0.

### Removed

- **Remove: AskClaude** — There are plenty of other ways to implement the subagent pattern.
- **Remove: `provider.plan` and `provider.longContextExtraUsage`** — 1M context is now decided by the composed `contextWindow` after `modelOverrides`, so a model above 200K requests Claude Code's `[1m]` form and Claude Code remains responsible for authorization.
- **Remove: `provider.strictMcpConfig` and `provider.settingSources`** — MCP isolation is unconditional, since pi is the tool-execution layer. `settingSources` is now implied by `systemPromptMode`: `"pi"` mode isolates Claude Code from its own settings files, and the other modes leave its defaults alone.

- **Change: bridged `bash` no longer gets a 120-second timeout** — 0.6.2 injected one whenever the model omitted the argument, mirroring Claude Code's own Bash tool. But pi advertises its schema to the model verbatim, and that schema says `Timeout in seconds (optional, no default timeout)`. Omitting the argument now means what it says, so a long-running command runs to completion and the model asks for a bound when it wants one.

### Fixed

- **Fix: SDK failures surfacing as successful empty turns** — SDK and MCP failures propagate as terminal pi errors, fatal MCP failures survive stream handoff, and handlers match on Claude Code's native tool-use ID rather than call position, so parallel calls cannot be misrouted.
- **Fix: compaction summary usage lost** — isolated Claude Code summaries reported synthetic zero usage, leaving compaction unaccounted for in session totals. They now share the same usage mapper as ordinary turns.

## [0.6.2] - 2026-07-06

- **Fix: Sonnet 5 and Fable 5 with 1M context** — bare model IDs (`claude-sonnet-5`, `claude-fable-5`) are 200K context. Must pass `[1m]` suffix for both, similar to Opus 4.8.
- **Fix: xhigh thinking level hidden for Sonnet 5 and Sonnet 4.6 (issue #32)** — pi-ai ships no `thinkingLevelMap` for these models, and pi's `getSupportedThinkingLevels` requires an explicit mapping to show `xhigh` in the picker. This is a workaround for <https://github.com/earendil-works/pi/issues/6371>

## [0.6.1] - 2026-07-01

- **Add: claude-fable-5 and claude-sonnet-5 models** — Anthropic's Claude Fable 5 (released 2026-06-09) and Sonnet 5 (released 2026-06-30) are now selectable via `/model`. Both force adaptive thinking. The `fable` and `sonnet` shortcuts resolve to these new models.
- **Bump: pi-ai >=0.80.3** — required for claude-fable-5 and claude-sonnet-5 model catalog entries.

## [0.6.0] - 2026-06-29

- **Fix: `/compact` hang (issue #18)** — the bridge now owns compaction for claude-bridge models, running split-turn summaries as isolated Claude Code subprocesses instead of routing them through the live provider stream. File ops (`<read-files>`/`<modified-files>`) carry forward across compactions. If compaction fails it is cancelled with a notification rather than falling back to the buggy native path.
- **Fix: subagent routing (issue #19)** — provider calls from subagents while a parent query is active now start a nested query instead of being mistaken for empty tool-result delivery.
- **Fix: session preservation across `/compact` and tree nav (issue #25)** — the main Claude Code session is no longer clobbered by shorter synthetic contexts (compact summaries) or stale post-rewrite history.
- **Add: plan-aware 1M context (issue #24)** — new `provider.plan` (default `"pro"`) and `provider.longContextExtraUsage` config. See README for which models get 1M on which plan.
- **Add: reasoning token tracking** — Claude Code `reasoning_tokens`/`thinking_tokens` are preserved on pi usage objects and in debug logs.
- **Bump: pi 0.80 APIs** — compat catalog import, `CONFIG_DIR_NAME`, compaction metadata. Claude Agent SDK 0.2.x, TypeBox 1.3, tsx 4.22.

## [0.5.0] - 2026-06-05

- **Add: claude-opus-4-8 model** — migrated pi imports/dev peers from deprecated `@mariozechner/*` packages to `@earendil-works/*` 0.78.x so the official pi-ai registry supplies Opus 4.8. The `opus` shortcut now resolves to 4.8; 4.7/4.6 remain available for explicit pinning.
- **Docs: Agent SDK quota warning** — note Anthropic's announced June 15, 2026 Agent SDK billing/quota change.
- **Tests: isolate AskClaude config** — AskClaude integration tests now use project-local test config so they are unaffected by a user's global `askClaude.enabled` setting.
- **Tests: harden shell integration tests** — use explicit alternate provider/model settings and pre-increment counters under `set -e`.

## [0.4.0] - 2026-05-04

- **Fix: Opus 4.7 + xhigh sent wrong effort to SDK** — pi-ai 0.72 ships per-model `thinkingLevelMap` overrides (e.g. `claude-opus-4-7` declares `xhigh→xhigh`, not `xhigh→max`), but our hardcoded `REASONING_TO_EFFORT` table ignored them. Effort lookup now consults `model.thinkingLevelMap` first, falls back to the table for older pi-ai or unmapped levels. Forwarded `thinkingLevelMap` through `buildModels` projection.
- **Fix: zero out model cost in `buildModels`** — per-token pricing in the footer was wrong because models inherited pi-ai's non-zero cost fields, which pi then multiplied by the huge token counts from the SDK. Now explicitly zeroed so pi's footer shows no cost.
- **Use `tools: []` instead of `disallowedTools` blocklist** — switch from blocking specific tools to explicitly passing an empty tools list, preventing any new default tools from silently leaking into bridge sessions.
- **Disable CC-side autocompact (`DISABLE_AUTO_COMPACT=1`)** — pi already owns context management and propagates its own `/compact` to CC. Letting CC autocompact too double-flushed the prompt cache and raced pi's threshold; manual `/compact` in CC is unaffected.
- **Fix: pi `/compact` no longer triggers CC autocompact-thrashing (issue #8)** — pi's compaction shrinks its messages array, but `syncSharedSession`'s REUSE check (`slice(cursor)`) silently returned `[]`, so the bridge kept `--resume`ing the pre-compact CC session JSONL. Over long sessions CC's own autocompact then refilled within 3 turns and tripped its anti-thrashing guard. Now subscribes to pi's `session_compact` event and forces the next sync down the REBUILD path so CC sees the post-compact history. Also subscribes to `session_tree` (branch nav has the same shape).
- **Refactor: split `needsRebuild` into `needsRebuild` + `forceRotate`** — only the abort case needs UUID rotation (to dodge late writes from the dying CC subprocess). Compact/tree now rebuild in place, preserving the sessionId and not leaking orphan JSONL files into `~/.claude/projects/`.
- **Block user-installed MCP servers from leaking into bridge sessions** — pass `--strict-mcp-config` unconditionally and set `ENABLE_CLAUDEAI_MCP_SERVERS=0` in the spawned CC env, suppressing both filesystem (`~/.claude.json`, `.mcp.json`) and claude.ai cloud MCP servers. Override with `provider.strictMcpConfig: false`.
- **Consolidate config** — SDK plumbing (`appendSystemPrompt`, `settingSources`, `strictMcpConfig`) moved from `~/.pi/agent/settings.json` (`claudeAgentSdkProvider` block) to a `provider` block in `~/.pi/agent/claude-bridge.json`. Old location no longer read. Drop deprecated, unsafe `maxHistoryMessages`.
- **Bump deps** — `@anthropic-ai/claude-agent-sdk` → ^0.2.126; migrate to TypeBox 1.x (new import paths per pi-mono 0.69); pi devDeps → ^0.72.1. Extract `registerTool` schemas to const with explicit `<typeof params>` generic to avoid TS2589 deep-instantiation under TypeBox 1.x.
- **Internal: move sources into `src/`** — `index.ts` and the extracted modules now live under `src/`; screenshots under `assets/`. `pi.extensions` and published `files` updated accordingly.

## [0.3.1] - 2026-04-18

- **Fix: empty thinking blocks on Opus 4.7** — Opus 4.7 silently changed default `thinking.display` from `"summarized"` to `"omitted"`, so streams emitted `thinking_start` + `signature_delta` with zero `thinking_delta` events, leaving `ThinkingBlock.thinking == ""`. Now pass `--thinking-display=summarized` via `extraArgs` whenever `effort` is set (both provider and AskClaude paths). Bump `@anthropic-ai/claude-agent-sdk` to ^0.2.111 (required for Opus 4.7 + `--thinking-display` CLI flag). See [anthropics/claude-agent-sdk-python#830](https://github.com/anthropics/claude-agent-sdk-python/pull/830).
- **Fix: `cachePct` debug metric misleading** — denominator was `input + cacheRead`, so once a conversation warmed up (tiny `input`, huge `cacheRead`) every turn rounded to 100% — even turns that rebuilt the cache from scratch. Now `cacheRead / (input + cacheRead + cacheWrite)`, so cache-rebuild turns show a low percentage.
- **Internal: extract pure modules from `index.ts`** — split `models`, `skills`, `session-verify`, `extract-tool-results`, and `query-state` into their own TS files with real unit tests (no more `.js`+`.d.ts` mirror drift). Add `typecheck` script, `typescript` + `tsx` devDeps; test scripts run via `--import tsx`.

## [0.3.0] - 2026-04-17

- **Add: claude-opus-4-7 model** — Added `claude-opus-4-7` as a selectable model. The `opus` shortcut now resolves to 4.7 by default; 4.6 remains available for explicit pinning. Bumped `@mariozechner/pi-ai` to ^0.67.6 to include official model definitions (removed fallback).
- **Refactor: QueryContext class replaces module-level state** — 12 mutable `let` variables + manual `SavedQueryState` push/pop replaced with a `QueryContext` class and context stack. Adding new per-query state is now 1 property instead of 6 edit sites. Fixes `deferredUserMessages` not being isolated across reentrant queries (subagent could consume parent's deferred steers). MCP handlers now close over captured context, abort handler captures context at the correct point after push.
- **Fix: MODELS baseUrl leak** — the MODELS array exported to pi's provider registration now projects only the fields pi needs (id/name/reasoning/input/cost/contextWindow/maxTokens), stripping pi-ai's `baseUrl`/`api`/`provider`/`headers` so they can't shadow the values `registerProvider` supplies.
- **Internal: `repairToolPairing` moved to cc-session-io 0.3.0**; convert logic extracted to `convert.js` with `convert.d.ts` types; various dead-code / type-safety cleanup.

## [0.2.0] - 2026-04-15

- **Fix: stale cursor after tool-using first turn (issue #4)** — after the first turn used tools, the session cursor pointed at the wrong message, causing Claude to re-process stale context. Now correctly advances past all tool_result blocks.
- **Fix: session resume on symlinked paths / CLAUDE_CONFIG_DIR** — cc-session-io now resolves symlinks (realpathSync + NFC) and honors `CLAUDE_CONFIG_DIR`, matching how Claude Code resolves session paths. Fixes "No conversation found" on macOS symlinked dirs. Bump cc-session-io → 0.2.0.
- **Verify-after-write for session files** — warns with diagnostic context if the written session file doesn't round-trip correctly, instead of letting Claude silently resume a corrupt session.
- **Session rebuild preserves sessionId** — provider switches no longer churn UUIDs.
- **CC CLI debug capture** — `CLAUDE_BRIDGE_DEBUG=1` now also writes Claude Code's own debug stream to `~/.pi/agent/cc-cli-logs/`, one file per query.
- **Fix: debug() logged Error objects as `{}`** — now formats with message and stack.
- **Repair orphan tool_use/tool_result pairs before import** — prevents potential API 400s when history starts mid-turn after a provider switch.

## [0.1.6] - 2026-04-10

- **Fix: steer messages during tool execution now reach Claude** — when a user sends a steer while a tool is executing, pi injects it into context alongside the tool result. The bridge previously only processed tool results in this path, silently dropping the steer. Now detected and replayed as a continuation query after the current query completes.
- **Fix: "No conversation found with session ID" in dirs with dots/underscores/spaces** — bump `cc-session-io` to 0.1.2; `projectPathToHash` now matches the CLI's sanitization (`/[^a-zA-Z0-9]/g` → `-`) instead of only replacing slashes
- **Fix: steer/followUp during tool execution no longer hangs** — `extractAllToolResults` now walks past injected user messages instead of stopping at them
- **ID-based tool result matching** — tool results are matched to MCP handlers by `toolCallId` instead of FIFO position; eliminates silent wrong-result delivery if order diverges
- Add integration tests for tool execution scenarios (normal, followUp, steer, parallel+steer, abort) with auto-restart on failure
- Add `defaultIsolated` config option for AskClaude
- Remove skill path aliasing (`.pi/` → `.claude/` round-trip); pass through real paths instead
- Rewrite skills block to reference MCP-bridged read tool (`mcp__custom-tools__read`)
- **Fix: AskClaude action summary showed raw SDK tool names** — normalize `mcp__custom-tools__*` and SDK names at creation; hide redundant `BashOutput` and recursive `AskClaude`; collapse only consecutive same-tool calls

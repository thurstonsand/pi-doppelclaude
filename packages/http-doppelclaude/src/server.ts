import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type ModelInfo, query } from "@anthropic-ai/claude-agent-sdk";
import type { MessageParam, Tool, Usage } from "@anthropic-ai/sdk/resources/messages/messages";
import {
  type BridgeExecutionObservation,
  type BridgeRuntimeDependencies,
  createBridgeRuntime,
} from "doppelclaude/bridge-runtime";
import { type CarriedContext, readCarriedContext } from "doppelclaude/carried-context";
import type {
  CoreAttempt,
  CoreResponseEvent,
  CoreResponseRecord,
} from "doppelclaude/core-response";
import { canonicalClaudeModelId } from "doppelclaude/model-id";
import type { RuntimeRequest } from "doppelclaude/runtime-request";
import sharp from "sharp";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

const THREAD_LINE =
  /^Amp Thread URL: https:\/\/ampcode\.com\/threads\/(T-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\r?$/gm;
const OPENCODE_SESSION = /^ses_[0-9A-Za-z]+$/;
// Upstream bills a request carrying OpenCode's environment block as third-party extra usage.
// Any one of its header, "Workspace root folder", and "Is directory a git repo" lines is part
// of the match. The replacement heading is user-supplied, like pi's, so it never appears in
// published source for upstream to match in turn.
const OPENCODE_ENVIRONMENT_HEADER =
  "Here is some useful information about the environment you are running in:";
const DEFAULT_BODY_LIMIT = 32_000_000;
const DEFAULT_RUNTIME_LIMIT = 32;
const DEFAULT_IDLE_TTL = 3_600_000;
const DEFAULT_REQUEST_TIMEOUT = 600_000;
const DEFAULT_SHUTDOWN_TIMEOUT = 15_000;
// Past the longest run any working conversation reached in two months of request records, 12. The
// client feeding back replies the bridge had garbled ran to 761 overnight.
const MAX_DIVERGED_TOOL_TURNS = 15;
const CacheControl = Type.Optional(
  Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
);
const TextBlock = Type.Object({
  type: Type.Literal("text"),
  text: Type.String(),
  citations: Type.Optional(Type.Union([Type.Array(Type.Unknown()), Type.Null()])),
  cache_control: CacheControl,
});
const URLSource = Type.Object({ type: Type.Literal("url"), url: Type.String() });
const FileSource = Type.Object({ type: Type.Literal("file"), file_id: Type.String() });
const ImageBlock = Type.Object({
  type: Type.Literal("image"),
  source: Type.Union([
    Type.Object({
      type: Type.Literal("base64"),
      media_type: Type.Union([
        Type.Literal("image/jpeg"),
        Type.Literal("image/png"),
        Type.Literal("image/gif"),
        Type.Literal("image/webp"),
      ]),
      data: Type.String(),
    }),
    URLSource,
    FileSource,
  ]),
  transformations: Type.Optional(
    Type.Union([
      Type.Object(
        {
          oversized_image: Type.Optional(
            Type.Union([Type.Literal("downsize"), Type.Literal("error")]),
          ),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
  ),
  cache_control: CacheControl,
});
const Citations = Type.Object({ enabled: Type.Optional(Type.Boolean()) });
const DocumentBlock = Type.Object({
  type: Type.Literal("document"),
  source: Type.Union([
    Type.Object({
      type: Type.Literal("base64"),
      media_type: Type.Literal("application/pdf"),
      data: Type.String(),
    }),
    Type.Object({
      type: Type.Literal("text"),
      media_type: Type.Literal("text/plain"),
      data: Type.String(),
    }),
    Type.Object({
      type: Type.Literal("content"),
      content: Type.Union([Type.String(), Type.Array(Type.Union([TextBlock, ImageBlock]))]),
    }),
    URLSource,
    FileSource,
  ]),
  title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  context: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  citations: Type.Optional(Type.Union([Citations, Type.Null()])),
  cache_control: CacheControl,
});
const SearchResultBlock = Type.Object({
  type: Type.Literal("search_result"),
  source: Type.String(),
  title: Type.String(),
  content: Type.Array(TextBlock),
  citations: Type.Optional(Citations),
  cache_control: CacheControl,
});
const ThinkingBlock = Type.Object({
  type: Type.Literal("thinking"),
  thinking: Type.String(),
  signature: Type.String(),
});
const RedactedThinkingBlock = Type.Object({
  type: Type.Literal("redacted_thinking"),
  data: Type.String(),
});
const ToolUseBlock = Type.Object({
  type: Type.Literal("tool_use"),
  id: Type.String(),
  name: Type.String(),
  input: Type.Record(Type.String(), Type.Unknown()),
  cache_control: CacheControl,
});
const ToolResultBlock = Type.Object({
  type: Type.Literal("tool_result"),
  tool_use_id: Type.String(),
  content: Type.Optional(
    Type.Union([
      Type.String(),
      Type.Array(Type.Union([TextBlock, ImageBlock, DocumentBlock, SearchResultBlock])),
    ]),
  ),
  is_error: Type.Optional(Type.Boolean()),
  cache_control: CacheControl,
});
const ContentBlock = Type.Union([
  TextBlock,
  ImageBlock,
  DocumentBlock,
  SearchResultBlock,
  ThinkingBlock,
  RedactedThinkingBlock,
  ToolUseBlock,
  ToolResultBlock,
]);
const Message = Type.Object({
  role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
  content: Type.Union([Type.String(), Type.Array(ContentBlock)]),
});
// Claude Code owns thinking-prefix reconciliation; clients may request its drop policy,
// but the SDK has no equivalent of the API's strict "error" policy.
const BlockBinding = Type.Optional(
  Type.Object(
    {
      prefix_mismatch_behavior: Type.Literal("drop_block"),
    },
    { additionalProperties: false },
  ),
);
const ThinkingDisplay = Type.Optional(
  Type.Union([Type.Literal("summarized"), Type.Literal("omitted"), Type.Null()]),
);
const RequestSchema = Type.Object(
  {
    model: Type.String(),
    max_tokens: Type.Integer({ minimum: 1 }),
    messages: Type.Array(Message),
    system: Type.Optional(Type.Union([Type.String(), Type.Array(TextBlock)])),
    tools: Type.Optional(
      Type.Array(
        Type.Object(
          {
            name: Type.String(),
            type: Type.Optional(Type.Union([Type.Literal("custom"), Type.Null()])),
            description: Type.Optional(Type.String()),
            input_schema: Type.Object(
              { type: Type.Literal("object") },
              { additionalProperties: true },
            ),
            // Claude Code chooses its own tool-input streaming, so this hint has nothing to steer.
            eager_input_streaming: Type.Optional(Type.Boolean()),
            cache_control: CacheControl,
          },
          { additionalProperties: false },
        ),
      ),
    ),
    stream: Type.Optional(Type.Boolean()),
    cache_control: CacheControl,
    temperature: Type.Optional(Type.Number()),
    tool_choice: Type.Optional(
      Type.Union([
        Type.Object({ type: Type.Literal("auto") }, { additionalProperties: false }),
        Type.Object({ type: Type.Literal("none") }, { additionalProperties: false }),
      ]),
    ),
    thinking: Type.Optional(
      Type.Union([
        Type.Object(
          {
            type: Type.Literal("adaptive"),
            display: ThinkingDisplay,
            block_binding: BlockBinding,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            type: Type.Literal("enabled"),
            budget_tokens: Type.Integer({ minimum: 1024 }),
            display: ThinkingDisplay,
            block_binding: BlockBinding,
          },
          { additionalProperties: false },
        ),
        Type.Object({ type: Type.Literal("disabled") }, { additionalProperties: false }),
      ]),
    ),
    output_config: Type.Optional(
      Type.Object(
        {
          effort: Type.Union([
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
            Type.Literal("xhigh"),
            Type.Literal("max"),
          ]),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
type ApiRequest = Static<typeof RequestSchema>;

function schemaError(schema: TSchema, value: unknown, path = ""): string {
  const object =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  if (Type.IsUnion(schema)) {
    const branch = schema.anyOf.find((candidate) =>
      object && typeof object.type === "string"
        ? Type.IsObject(candidate) &&
          Type.IsLiteral(candidate.properties.type) &&
          candidate.properties.type.const === object.type
        : "type" in candidate && candidate.type === (Array.isArray(value) ? "array" : typeof value),
    );
    if (branch) return schemaError(branch, value, path);
    if (object && typeof object.type === "string")
      return `schema validation failed at ${path}/type: unsupported type ${JSON.stringify(object.type.slice(0, 80))}`;
  }
  if (Type.IsObject(schema) && object) {
    for (const [key, child] of Object.entries(schema.properties)) {
      if (key in object && !Value.Check(child, object[key]))
        return (
          schemaError(
            child,
            object[key],
            `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
          ) +
          (typeof object.type === "string"
            ? `; in type ${JSON.stringify(object.type.slice(0, 80))}`
            : "")
        );
    }
  }
  if (Type.IsArray(schema) && Array.isArray(value)) {
    const index = value.findIndex((item) => !Value.Check(schema.items, item));
    if (index !== -1) return schemaError(schema.items, value[index], `${path}/${index}`);
  }
  const errors = Value.Errors(schema, value);
  // Unknown properties produce both a boolean-schema error and a useful property error.
  const error = errors.find((candidate) => candidate.keyword !== "boolean") ?? errors[0];
  const type =
    object && typeof object.type === "string"
      ? ` (type ${JSON.stringify(object.type.slice(0, 80))})`
      : "";
  return error
    ? `schema validation failed at ${path + error.instancePath || "/"}: ${error.message}${type}; params=${JSON.stringify(error.params)}`
    : "invalid request";
}

type Runtime = ReturnType<typeof createBridgeRuntime>;
interface ThreadState {
  threadId: string;
  runtime: Runtime;
  runtimeId: string;
  observationState: {
    observations: BridgeExecutionObservation[] | null;
  };
  busy: boolean;
  calls: Map<string, CallRecord>;
  pendingTool: boolean;
  expectedHistory: MessageParam[];
  /** Fingerprint of expectedHistory's canonical form, compared against each request's prior history. */
  servedHistory: string;
  requestSignature?: string;
  configurationFingerprint?: string;
  configurationFields?: Record<string, string>;
  forceRebuild: boolean;
  lastActivity: number;
  anonymous: boolean;
}
interface CallRecord {
  sdkId: string;
  name: string;
  input: unknown;
}

export interface HttpServerOptions {
  apiKey?: string;
  apiKeys?: readonly string[];
  /** Absent disables OpenCode: its requests are rejected rather than sent unrewritten. */
  openCodeEnvironmentHeading?: string;
  supportedModels: readonly ModelInfo[];
  maxBodyBytes?: number;
  maxRuntimes?: number;
  idleTtlMs?: number;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  stateDir?: string;
  /** Absent disables the inbound request record. */
  recordRequestsPath?: string;
  now?: () => number;
  retryAttempts?: number;
  retryDelay?: (attempt: number, signal: AbortSignal) => Promise<void>;
  allowExtraUsage?: boolean;
  queryFactory?: BridgeRuntimeDependencies["queryFactory"];
  createRuntime?: (threadId: string) => Runtime;
  log?: (record: Record<string, unknown>) => void;
  /** Receives each distinct system prompt and tool list once; absent records neither. */
  recordPrompts?: (record: Record<string, unknown>) => void;
}

export interface HttpEnvironmentConfig {
  apiKey: string;
  apiKeys: readonly string[];
  openCodeEnvironmentHeading: string | undefined;
  host: string;
  port: number;
  stateDir: string;
  recordRequestsPath: string | undefined;
  recordPromptsPath: string | undefined;
  logFilePath: string | undefined;
  maxRuntimes: number;
  idleTtlMs: number;
  maxBodyBytes: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  retryAttempts: number;
  allowExtraUsage: boolean;
}

export interface HttpModel {
  id: string;
  type: "model";
  display_name: string;
  created_at: null;
}

const STABLE_CLAUDE_MODEL = /^claude-([a-z][a-z0-9]*)-\d+(?:-\d+)*$/u;
const MODEL_FAMILY_ALIAS = /^[a-z][a-z0-9]*$/u;

function installedSdkVersion(): string {
  let directory = dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
  for (;;) {
    const manifest = join(directory, "package.json");
    try {
      const value = JSON.parse(readFileSync(manifest, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (value.name === "@anthropic-ai/claude-agent-sdk" && value.version) return value.version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error("could not locate Claude Agent SDK package.json");
    directory = parent;
  }
}

function snapshotModelAliases(models: readonly ModelInfo[]): Map<string, string> {
  const families = new Map<string, Set<string>>();
  for (const row of models) {
    const concrete = row.resolvedModel ?? row.value;
    const family = STABLE_CLAUDE_MODEL.exec(concrete)?.[1];
    if (family) families.set(family, (families.get(family) ?? new Set()).add(concrete));
  }

  const aliases = new Map<string, string>();
  for (const [family, candidates] of families) {
    const exact = models.find(
      (model) =>
        model.value === family &&
        model.resolvedModel !== undefined &&
        STABLE_CLAUDE_MODEL.test(model.resolvedModel),
    )?.resolvedModel;
    if (exact) aliases.set(family, exact);
    else if (candidates.size === 1) aliases.set(family, candidates.values().next().value as string);
  }
  return aliases;
}

function requestModelId(model: string, aliases: ReadonlyMap<string, string>): string | undefined {
  const parts = model.split("/");
  const bare =
    parts.length === 1
      ? parts[0]
      : parts.length === 2 && parts[0].length > 0
        ? parts[1]
        : undefined;
  if (!bare) return undefined;
  if (STABLE_CLAUDE_MODEL.test(bare)) return bare;
  if (MODEL_FAMILY_ALIAS.test(bare)) {
    const resolved = aliases.get(bare);
    if (!resolved) {
      throw new RequestError(
        `model alias ${bare} is unavailable: startup model catalog did not identify exactly one stable Claude model ID`,
      );
    }
    return resolved;
  }
  return undefined;
}

export function projectHttpModels(models: readonly ModelInfo[]): HttpModel[] {
  const projected = new Map<string, HttpModel>();
  for (const model of models) {
    for (const advertised of [model.resolvedModel, model.value]) {
      if (!advertised) continue;
      const id = canonicalClaudeModelId(advertised);
      if (!STABLE_CLAUDE_MODEL.test(id) || projected.has(id)) continue;
      projected.set(id, {
        id,
        type: "model",
        display_name: model.displayName,
        created_at: null,
      });
    }
  }
  return [...projected.values()];
}

class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly markerCount: number | null = null,
  ) {
    super(message);
  }
}
class StreamError extends Error {
  constructor(
    message: string,
    readonly retryableStatus: 429 | 529 | undefined,
    readonly emitted: boolean,
  ) {
    super(message);
  }
}
function errorResponse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(
    JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
  );
}
function systemPrompt(system: ApiRequest["system"]): string {
  return typeof system === "string" ? system : (system ?? []).map((block) => block.text).join("\n");
}
function extractThread(prompt: string): {
  threadId: string | null;
  markerCount: number;
  malformed: boolean;
} {
  const outside: string[] = [];
  let outsideStart = 0;
  let depth = 0;
  let regionStart = -1;
  let wrappersMalformed = false;
  // Amp writes each wrapper tag on its own line; its prompt also names the tag mid-sentence.
  for (const tag of prompt.matchAll(/^<\/?instructions>$/gm)) {
    const index = tag.index;
    if (tag[0] === "<instructions>") {
      if (depth === 0) regionStart = index;
      depth += 1;
    } else if (depth === 0) {
      wrappersMalformed = true;
    } else {
      depth -= 1;
      if (depth === 0) {
        const regionEnd = index + tag[0].length;
        outside.push(
          prompt.slice(outsideStart, regionStart),
          prompt.slice(regionStart, regionEnd).replace(/[^\r\n\u2028\u2029]+/gu, " "),
        );
        outsideStart = regionEnd;
      }
    }
  }
  if (depth !== 0) wrappersMalformed = true;
  outside.push(prompt.slice(outsideStart));
  const markerText = wrappersMalformed ? prompt : outside.join("");
  let threadId: string | null = null;
  let markerCount = 0;
  for (const match of markerText.matchAll(THREAD_LINE)) {
    markerCount += 1;
    if (markerCount === 1) threadId = match[1];
  }
  let labelCount = 0;
  // Only a label opening its line can be a broken marker; elsewhere it is prose.
  for (const _match of markerText.matchAll(/^[ \t]*Amp Thread URL:/gm)) labelCount += 1;
  return {
    threadId: markerCount === 1 ? threadId : null,
    markerCount,
    malformed: labelCount !== markerCount,
  };
}

function isOneShot(body: ApiRequest): boolean {
  const message = body.messages[0];
  const textOnly =
    typeof message?.content === "string"
      ? message.content.length > 0
      : Array.isArray(message?.content) &&
        message.content.length > 0 &&
        message.content.every((block) => block.type === "text") &&
        message.content.some((block) => block.type === "text" && block.text.length > 0);
  return (
    body.messages.length === 1 &&
    message?.role === "user" &&
    textOnly &&
    (body.tools === undefined || body.tools.length === 0)
  );
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function* contentBlocks(
  blocks: Static<typeof ContentBlock>[],
): Generator<Static<typeof ContentBlock>> {
  for (const block of blocks) {
    yield block;
    if (
      (block.type === "tool_result" || block.type === "search_result") &&
      Array.isArray(block.content)
    )
      yield* contentBlocks(block.content);
    if (
      block.type === "document" &&
      block.source.type === "content" &&
      Array.isArray(block.source.content)
    )
      yield* contentBlocks(block.source.content);
  }
}

async function prepareImages(messages: ApiRequest["messages"]): Promise<number> {
  // Claude Code checks encoded length, not the decoded-byte limit used by clients.
  const maxBase64Size = 5 * 1024 * 1024;
  let resized = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of contentBlocks(message.content)) {
      if (
        block.type !== "image" ||
        block.source.type !== "base64" ||
        block.source.data.length <= maxBase64Size
      )
        continue;
      if (block.transformations?.oversized_image === "error")
        throw new RequestError(
          "image exceeds Claude Code's base64 size limit and transformations.oversized_image is error",
        );
      const input = Buffer.from(block.source.data, "base64");
      for (let dimension = 2000; dimension >= 1; dimension = Math.floor(dimension / 2)) {
        const output = await sharp(input)
          .rotate()
          .resize(dimension, dimension, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: 90 })
          .toBuffer();
        const data = output.toString("base64");
        if (data.length > maxBase64Size) continue;
        block.source = { type: "base64", media_type: "image/webp", data };
        resized++;
        break;
      }
      if (block.source.data.length > maxBase64Size)
        throw new RequestError("image could not be resized to Claude Code's base64 size limit");
    }
  }
  return resized;
}

function stripBlockCaches(messages: ApiRequest["messages"]): MessageParam[] {
  const copy = structuredClone(messages);
  for (const message of copy) {
    if ("cache_control" in message) delete message.cache_control;
    if (Array.isArray(message.content))
      for (const block of contentBlocks(message.content)) {
        if ("cache_control" in block) delete block.cache_control;
      }
  }
  return copy as unknown as MessageParam[];
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) => {
    if (nested === null || typeof nested !== "object" || Array.isArray(nested)) return nested;
    return Object.fromEntries(
      Object.entries(nested as Record<string, unknown>).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  });
}

function canonicalHistory(messages: MessageParam[]): string {
  const copy = stripBlockCaches(messages as ApiRequest["messages"]) as Array<{
    role: string;
    content: unknown;
  }>;
  const ids = new Map<string, string>();
  let assistant = 0;
  for (const message of copy) {
    // Clients may send prior turns without their signed thinking (Amp does for threads that
    // switched providers); the live session keeps it, so it never counts as divergence.
    if (message.role === "assistant" && Array.isArray(message.content))
      message.content = message.content.filter((raw) => {
        const type = (raw as Record<string, unknown>).type;
        return type !== "thinking" && type !== "redacted_thinking";
      });
    if (Array.isArray(message.content)) {
      let call = 0;
      for (const raw of message.content) {
        const block = raw as Record<string, unknown>;
        if (block.type === "text") delete block.citations;
        if (block.type === "tool_result" && Array.isArray(block.content))
          for (const nested of block.content) {
            const content = nested as Record<string, unknown>;
            if (content.type === "text") delete content.citations;
          }
        if (message.role === "assistant" && block.type === "tool_use") {
          const canonical = `call:${assistant}:${call++}`;
          ids.set(String(block.id), canonical);
          block.id = canonical;
          if (
            block.caller !== null &&
            typeof block.caller === "object" &&
            !Array.isArray(block.caller) &&
            Object.keys(block.caller).length === 1 &&
            (block.caller as Record<string, unknown>).type === "direct"
          )
            delete block.caller;
        }
      }
      if (message.role === "user") {
        for (const raw of message.content) {
          const block = raw as Record<string, unknown>;
          if (block.type === "tool_result")
            block.tool_use_id = ids.get(String(block.tool_use_id)) ?? block.tool_use_id;
        }
        const results = message.content
          .filter((raw) => (raw as Record<string, unknown>).type === "tool_result")
          .sort((left, right) =>
            String((left as Record<string, unknown>).tool_use_id).localeCompare(
              String((right as Record<string, unknown>).tool_use_id),
            ),
          );
        let result = 0;
        message.content = message.content.map((raw) =>
          (raw as Record<string, unknown>).type === "tool_result" ? results[result++] : raw,
        );
      }
    }
    if (message.role === "assistant") assistant++;
  }
  return canonicalJson(copy);
}
function validateMessages(messages: ApiRequest["messages"]): void {
  if (messages.length === 0) throw new RequestError("messages must not be empty");
  for (const [index, message] of messages.entries()) {
    if (typeof message.content === "string") {
      if (!message.content) throw new RequestError(`message ${index} content must not be empty`);
      continue;
    }
    if (message.content.length === 0)
      throw new RequestError(`message ${index} content must not be empty`);
    for (const block of message.content) {
      const allowed =
        message.role === "assistant"
          ? block.type === "text" ||
            block.type === "thinking" ||
            block.type === "redacted_thinking" ||
            block.type === "tool_use"
          : block.type === "text" ||
            block.type === "image" ||
            block.type === "document" ||
            block.type === "search_result" ||
            block.type === "tool_result";
      if (!allowed) throw new RequestError(`${block.type} is invalid in a ${message.role} message`);
    }
  }
  if (messages.at(-1)?.role !== "user") throw new RequestError("last message must have role user");
}

/** A client answering a tool_use may send the results in one user message and, when the user
 *  typed while the tools ran, the steering text in a second one. The live query serves both,
 *  so the extra message continues the turn rather than diverging from it. */
function continuesWithSplitSteer(messages: MessageParam[], expected: MessageParam[]): boolean {
  if (messages.length !== expected.length + 2) return false;
  const results = messages[messages.length - 2];
  const steer = messages[messages.length - 1];
  if (results.role !== "user" || steer.role !== "user") return false;
  if (
    !Array.isArray(results.content) ||
    results.content.length === 0 ||
    !results.content.every((block) => block.type === "tool_result")
  )
    return false;
  if (Array.isArray(steer.content) && steer.content.some((block) => block.type === "tool_result"))
    return false;
  return canonicalHistory(messages.slice(0, -2)) === canonicalHistory(expected);
}

function normalizeMessages(
  messages: ApiRequest["messages"],
  priorCalls: Map<string, CallRecord>,
  toolNameToSdk: Map<string, string>,
): { messages: MessageParam[]; calls: Map<string, CallRecord> } {
  const calls = new Map<string, CallRecord>();
  const clientToSdk = new Map<string, string>();
  let assistant = 0;
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      if (message.role === "assistant") assistant++;
      continue;
    }
    let call = 0;
    for (const block of message.content)
      if (block.type === "tool_use") {
        if (clientToSdk.has(block.id)) throw new RequestError(`duplicate tool_use id: ${block.id}`);
        const position = `${assistant}:${call++}`;
        const prior = priorCalls.get(position);
        if (
          prior &&
          (prior.name !== block.name || canonicalJson(prior.input) !== canonicalJson(block.input))
        )
          throw new RequestError(`tool_use changed at assistant position ${position}`);
        const sdkId = prior?.sdkId ?? block.id;
        calls.set(position, { sdkId, name: block.name, input: block.input });
        clientToSdk.set(block.id, sdkId);
      }
    assistant++;
  }
  const seenResults = new Set<string>();
  const normalized = stripBlockCaches(messages);
  assistant = 0;
  for (const message of normalized) {
    if (!Array.isArray(message.content)) {
      if (message.role === "assistant") assistant++;
      continue;
    }
    let call = 0;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        block.id = calls.get(`${assistant}:${call++}`)?.sdkId ?? block.id;
        block.name = toolNameToSdk.get(block.name) ?? block.name;
      }
      if (block.type === "tool_result") {
        if (seenResults.has(block.tool_use_id))
          throw new RequestError(`duplicate tool_result id: ${block.tool_use_id}`);
        seenResults.add(block.tool_use_id);
        const mapped = clientToSdk.get(block.tool_use_id);
        if (!mapped) throw new RequestError(`unknown tool_result id: ${block.tool_use_id}`);
        block.tool_use_id = mapped;
      }
    }
    if (message.role === "assistant") assistant++;
  }
  const allCalls = new Set(clientToSdk.keys());
  for (const id of seenResults) allCalls.delete(id);
  if (allCalls.size)
    throw new RequestError(`missing tool_result id: ${allCalls.values().next().value}`);
  return { messages: normalized, calls };
}
async function writeOutput(response: ServerResponse, value: string): Promise<void> {
  if (response.destroyed) throw new Error("client disconnected");
  if (response.write(value)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      response.off("drain", drained);
      response.off("close", closed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error("client disconnected"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("client output stalled"));
    }, 30_000);
    timer.unref();
    response.once("drain", drained);
    response.once("close", closed);
  });
}
async function sse(response: ServerResponse, event: string, data: unknown): Promise<void> {
  await writeOutput(response, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
interface UsageRecord {
  input: number | null;
  cache_read: number | null;
  cache_creation: number | null;
  output: number | null;
}
interface AttemptRecord {
  model: string | null;
  stopReason: string | null;
  usage: UsageRecord;
}
function usageRecord(usage: Partial<Usage> | undefined): UsageRecord {
  return {
    input: usage?.input_tokens ?? null,
    cache_read: usage?.cache_read_input_tokens ?? null,
    cache_creation: usage?.cache_creation_input_tokens ?? null,
    output: usage?.output_tokens ?? null,
  };
}
function stableModel(model: string | undefined): string | null {
  return model && STABLE_CLAUDE_MODEL.test(model) ? model : null;
}
function attemptRecord({ model, stopReason, usage }: CoreAttempt): AttemptRecord {
  return { model: stableModel(model), stopReason, usage: usageRecord(usage) };
}
async function writeStream(
  response: ServerResponse,
  source: AsyncIterable<CoreResponseEvent>,
  state: ThreadState,
  assistantOrdinal: number,
  replies: AttemptRecord[],
): Promise<CoreResponseRecord> {
  let final: CoreResponseRecord | undefined;
  let stopped = false;
  let emitted = false;
  let undelivered: { error: unknown } | undefined;
  // A client may run a tool call the moment its block stops, and Claude can still refuse the reply
  // after that. The stop, and what follows it, waits for the message_delta only a good reply gets.
  const toolBlocks = new Set<number>();
  let held: CoreResponseEvent[] | undefined;
  for await (const event of source) {
    if (event.type === "terminal_error" || event.type === "response")
      replies.push(...event.response.attempts.map(attemptRecord));
    // A client that left takes no more events, but the attempts it paid for are still to come.
    if (undelivered) continue;
    if (event.type === "terminal_error") {
      throw new StreamError(event.message, event.retryableStatus, emitted);
    }
    if (event.type === "response") {
      final = event.response;
      continue;
    }
    if (event.type === "message_stop") {
      stopped = true;
      continue;
    }
    if (event.type === "api_retry") continue;
    if (event.type === "content_block_start" && event.content_block.type === "tool_use")
      toolBlocks.add(event.index);
    if (event.type === "content_block_stop" && toolBlocks.has(event.index)) held ??= [];
    if (held && event.type !== "message_delta") {
      held.push(event);
      continue;
    }
    try {
      for (const ready of [...(held ?? []), event]) await sse(response, ready.type, ready);
      held = undefined;
      emitted = true;
    } catch (error) {
      undelivered = { error };
    }
  }
  if (undelivered) throw undelivered.error;
  if (!final) throw new Error("bridge stream ended without a native response record");
  if (stopped) await sse(response, "message_stop", { type: "message_stop" });
  let ordinal = 0;
  for (const block of final.message.content)
    if (block.type === "tool_use")
      state.calls.set(`${assistantOrdinal}:${ordinal++}`, {
        sdkId: block.id,
        name: block.name,
        input: block.input,
      });
  return final;
}
async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new RequestError("request body too large", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError("request body is not valid JSON");
  }
}

function normalizeApiKeys(apiKey?: string, apiKeys?: readonly string[]): readonly string[] {
  const combined = [...(apiKey !== undefined ? [apiKey] : []), ...(apiKeys ?? [])];
  if (combined.length === 0) throw new Error("HTTP spike API key must not be blank");
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of combined) {
    if (!candidate.trim()) throw new Error("HTTP spike API key must not be blank");
    if (!seen.has(candidate)) {
      seen.add(candidate);
      result.push(candidate);
    }
  }
  return result;
}

export function createHttpServer(options: HttpServerOptions): Server {
  const acceptedKeys = normalizeApiKeys(options.apiKey, options.apiKeys);
  const keyFingerprints = acceptedKeys.map((candidate) => {
    const digest = createHash("sha256").update(candidate).digest();
    return { key: candidate, digest, hash: digest.toString("hex") };
  });
  const matchApiKey = (supplied: string | undefined): string | undefined => {
    if (!supplied) return undefined;
    const digest = createHash("sha256").update(supplied).digest();
    for (const candidate of keyFingerprints) {
      if (timingSafeEqual(candidate.digest, digest)) return candidate.hash;
    }
    return undefined;
  };
  const startupModels = options.supportedModels.map((model) => ({ ...model }));
  const catalog = projectHttpModels(startupModels);
  const modelAliases = snapshotModelAliases(startupModels);
  const stateDir = options.stateDir ?? join(homedir(), ".local/state/doppelclaude");
  if (!stateDir.trim()) throw new Error("state directory must not be blank");
  const states = new Map<string, ThreadState>();
  const closing = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  /** Per conversation, how many tool results in a row arrived on a history that did not match. */
  const divergedRuns = new Map<string, number>();
  const aborts = new Set<AbortController>();
  const now = options.now ?? Date.now;
  const catalogSnapshot = {
    sdkVersion: installedSdkVersion(),
    capturedAt: new Date(now()).toISOString(),
    models: startupModels.map((model) => ({
      value: model.value,
      resolvedModel: model.resolvedModel ?? null,
      displayName: model.displayName,
    })),
    aliases: Object.fromEntries(modelAliases),
  };
  const log =
    options.log ??
    ((record: Record<string, unknown>) => process.stderr.write(`${JSON.stringify(record)}\n`));
  const recordedPrompts = new Set<string>();
  const recordedTools = new Set<string>();
  let shuttingDown = false;
  let shutdown: Promise<Error | undefined> | undefined;
  let registryTail = Promise.resolve();
  const registry = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    const prior = registryTail;
    let release!: () => void;
    registryTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  const beginClose = (key: string, state: ThreadState, reason: string): Promise<void> => {
    log({
      event: "runtime_close",
      timestamp: new Date().toISOString(),
      threadId: state.anonymous ? null : state.threadId,
      runtimeId: state.runtimeId,
      reason,
    });
    const promise = Promise.resolve(state.runtime.clear(reason))
      .catch(() => {
        log({
          event: "runtime_close_failed",
          timestamp: new Date().toISOString(),
          threadId: state.anonymous ? null : state.threadId,
          runtimeId: state.runtimeId,
          reason,
        });
      })
      .then(() => {
        if (closing.get(key) === promise) closing.delete(key);
      });
    closing.set(key, promise);
    return promise;
  };
  // Each thread's Claude Code context, kept so a rebuild after a restart renders the prefix Claude's
  // earlier thinking is bound to. Kept for good: that binding never expires.
  const contextDir = join(stateDir, "contexts");
  const contextPath = (threadId: string) => join(contextDir, `${fingerprint(threadId)}.json`);
  const loadContext = (threadId: string): CarriedContext | null => {
    let text: string;
    try {
      text = readFileSync(contextPath(threadId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return readCarriedContext(JSON.parse(text));
  };
  const saveContext = (threadId: string, context: CarriedContext): void => {
    mkdirSync(contextDir, { recursive: true, mode: 0o700 });
    const path = contextPath(threadId);
    writeFileSync(`${path}.tmp`, JSON.stringify(context), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  };
  const makeRuntime = (threadId: string, anonymous: boolean) => {
    const observationState = {
      observations: null as BridgeExecutionObservation[] | null,
    };
    const runtime: Runtime =
      options.createRuntime?.(threadId) ??
      createBridgeRuntime({
        queryFactory: options.queryFactory ?? query,
        allowExtraUsage: options.allowExtraUsage,
        observeExecution: (observation) => observationState.observations?.push(observation),
        // A lane opened beside a busy one rebuilds the same thread; the sibling's transcript
        // shows where Claude Code put its context, so the rebuild renders the same prefix.
        ...(anonymous
          ? {}
          : {
              loadHostContext: () => loadContext(threadId),
              saveHostContext: (context) => saveContext(threadId, context),
              hostSiblingTranscript: () => {
                for (const sibling of [...states.values()].sort(
                  (left, right) => right.lastActivity - left.lastActivity,
                )) {
                  if (sibling.threadId !== threadId || sibling.runtime === runtime) continue;
                  const transcript = sibling.runtime.hostTranscript();
                  if (transcript) return transcript;
                }
                return null;
              },
            }),
      });
    if (!anonymous) void runtime.designateHost(threadId);
    return {
      threadId,
      runtime,
      runtimeId: randomUUID(),
      observationState,
      servedHistory: fingerprint(canonicalHistory([])),
    };
  };
  const waitForClose = async (promise: Promise<void>): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new RequestError("runtime capacity reached", 503)),
            options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT,
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    const startedAt = now();
    let markerCount: number | null = null;
    let safeThreadId: string | null = null;
    const diagnostic: Record<string, unknown> = {};
    let stage = "validation";
    const auth = request.headers.authorization;
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
    const supplied =
      typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"] : bearer;
    const clientKeyHash = matchApiKey(supplied);
    if (!clientKeyHash) {
      errorResponse(response, 401, "invalid API key");
      return;
    }
    diagnostic.clientKeyHash = clientKeyHash;
    if (request.url === "/v1/sdk-models" && request.method === "GET") {
      response.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(catalogSnapshot));
      return;
    }
    if (request.url === "/v1/models" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: catalog,
          has_more: false,
          first_id: catalog.at(0)?.id ?? null,
          last_id: catalog.at(-1)?.id ?? null,
        }),
      );
      return;
    }
    if (request.url !== "/v1/messages" || request.method !== "POST") {
      errorResponse(response, 404, "not found");
      return;
    }
    if (shuttingDown) {
      errorResponse(response, 503, "server is shutting down");
      return;
    }
    let state: ThreadState | undefined;
    let locked = false;
    let disconnected = false;
    let abort: AbortController | undefined;
    let reservationKey: string | undefined;
    let ownsReservation = false;
    let markDisconnected = () => {};
    let responseClosed = () => {};
    try {
      const value = await readBody(request, options.maxBodyBytes ?? DEFAULT_BODY_LIMIT);
      if (shuttingDown) throw new RequestError("server is shutting down", 503);
      if (!Value.Check(RequestSchema, value)) {
        throw new RequestError(schemaError(RequestSchema, value));
      }
      const body = value as ApiRequest;
      validateMessages(body.messages);
      if (body.stream !== true) throw new RequestError("only stream: true is supported");
      if (body.temperature !== undefined) throw new RequestError("temperature is unsupported");
      const model = requestModelId(body.model, modelAliases);
      if (!model)
        throw new RequestError("model must be a stable Claude model ID or <provider>/<model>");
      diagnostic.requestedModel = body.model.split("/").at(-1);
      diagnostic.resolvedModel = model;
      let prompt = systemPrompt(body.system);
      const openCodeSession = request.headers["x-session-id"];
      let conversationId: string | null;
      diagnostic.declaredMaxTokens = body.max_tokens;
      if (openCodeSession !== undefined) {
        if (typeof openCodeSession !== "string" || !OPENCODE_SESSION.test(openCodeSession))
          throw new RequestError("x-session-id must be a single OpenCode ses_ session ID");
        if (!options.openCodeEnvironmentHeading)
          throw new RequestError(
            "OpenCode requests require DOPPELCLAUDE_HTTP_OPENCODE_ENVIRONMENT_HEADING on the server",
          );
        // OpenCode sends title and compaction requests under the conversation's session ID;
        // they must not touch its warm runtime.
        conversationId = isOneShot(body) ? null : openCodeSession;
        diagnostic.requestKind = conversationId ? "opencode" : "opencode_one_shot";
        prompt = prompt.replace(OPENCODE_ENVIRONMENT_HEADER, options.openCodeEnvironmentHeading);
      } else {
        const extracted = extractThread(prompt);
        markerCount = extracted.markerCount;
        const oneShot = isOneShot(body);
        diagnostic.requestKind =
          extracted.markerCount > 0 ? "keyed" : oneShot ? "anonymous" : "derived";
        if (extracted.markerCount > 1)
          throw new RequestError(
            "system must contain exactly one Amp Thread URL line",
            400,
            extracted.markerCount,
          );
        if (extracted.malformed)
          throw new RequestError("system contains a malformed Amp Thread URL line", 400, 0);
        // Amp's subagents and Oracle send no marker, header, or metadata, so the conversation's
        // opening (its prompt and first message) is the only identity their later turns repeat.
        conversationId =
          extracted.threadId ??
          (oneShot
            ? null
            : `derived:${fingerprint(`${prompt}\n${canonicalHistory(body.messages.slice(0, 1) as MessageParam[])}`)}`);
      }
      const anonymous = conversationId === null;
      const threadId = conversationId ?? `anonymous:${randomUUID()}`;
      safeThreadId = conversationId;
      stage = "prepare_request";
      // Validate history references before reserving scarce process capacity. Tool names are mapped
      // again below against the runtime's prior calls.
      normalizeMessages(body.messages, new Map(), new Map());
      diagnostic.resizedImages = await prepareImages(body.messages);
      const toolNameToSdk = new Map<string, string>();
      const toolNameToClient = new Map<string, string>();
      const tools =
        body.tool_choice?.type === "none"
          ? []
          : ((body.tools ?? []).map(({ cache_control: _cache, ...tool }) =>
              structuredClone(tool),
            ) as Tool[]);
      for (const tool of tools) {
        const sdk = `mcp__custom-tools__${tool.name}`;
        toolNameToSdk.set(tool.name, sdk);
        toolNameToClient.set(sdk, tool.name);
      }
      const configuration = {
        prompt: prompt,
        tools,
        toolChoice: body.tool_choice,
        effort: body.output_config?.effort,
        thinking: body.thinking,
      };
      const signature = JSON.stringify(configuration);
      const configurationFields = Object.fromEntries(
        Object.entries({ model, ...configuration }).map(([field, value]) => [
          field,
          fingerprint(JSON.stringify({ value })),
        ]),
      );
      const configurationFingerprint = fingerprint(`${model}\n${signature}`);
      const expectedPrior = body.messages.slice(0, -1) as MessageParam[];
      stage = "acquire_runtime";
      const priorHistory = fingerprint(canonicalHistory(expectedPrior));
      // A conversation may hold several runtimes: a client that abandons a request retries while
      // the first still runs, and markerless conversations with an identical opening share a key.
      const laneKey = anonymous ? threadId : `${threadId}#${randomUUID()}`;
      reservationKey = laneKey;
      let eviction: Promise<void> | undefined;
      let previousConfiguration: { fingerprint?: string; fields?: Record<string, string> } = {};
      state = await registry(() => {
        if (shuttingDown) throw new RequestError("server is shutting down", 503);
        if (!anonymous) {
          const latest = [...states.values()]
            .filter((candidate) => candidate.threadId === threadId && candidate.configurationFields)
            .sort((left, right) => right.lastActivity - left.lastActivity)[0];
          previousConfiguration = {
            fingerprint: latest?.configurationFingerprint,
            fields: latest?.configurationFields,
          };
          const lanes = [...states.values()].filter(
            (candidate) =>
              candidate.threadId === threadId &&
              !candidate.busy &&
              (candidate.requestSignature === undefined ||
                candidate.requestSignature === signature),
          );
          const continued = lanes.find(
            (candidate) =>
              candidate.servedHistory === priorHistory ||
              (candidate.pendingTool &&
                continuesWithSplitSteer(
                  body.messages as MessageParam[],
                  candidate.expectedHistory,
                )),
          );
          // A derived key can be shared by different conversations with the same opening, so an idle
          // lane that does not continue this history may be another conversation's warm cache.
          const existing =
            continued ??
            (threadId.startsWith("derived:")
              ? undefined
              : lanes.sort((left, right) => left.lastActivity - right.lastActivity)[0]);
          if (existing) {
            diagnostic.lane = continued ? "continued" : "reused";
            // A lane's settings only change against its own last request; another lane's would
            // report the difference between the two lanes as a change.
            if (existing.configurationFields)
              previousConfiguration = {
                fingerprint: existing.configurationFingerprint,
                fields: existing.configurationFields,
              };
            existing.busy = true;
            return existing;
          }
        }
        diagnostic.lane = "opened";
        pending.add(laneKey);
        ownsReservation = true;
        if (
          states.size + closing.size + pending.size >
          (options.maxRuntimes ?? DEFAULT_RUNTIME_LIMIT)
        ) {
          if (anonymous) {
            pending.delete(laneKey);
            throw new RequestError("runtime capacity reached", 503);
          }
          const anonymousOccupancy =
            [...states.entries()].some(
              ([key, candidate]) => key.startsWith("anonymous:") || candidate.anonymous,
            ) ||
            [...closing.keys()].some((key) => key.startsWith("anonymous:")) ||
            [...pending].some((key) => key.startsWith("anonymous:"));
          if (anonymousOccupancy) {
            pending.delete(laneKey);
            throw new RequestError("runtime capacity reached", 503);
          }
          const idle = [...states.entries()]
            .filter(([, candidate]) => !candidate.busy)
            .sort((left, right) => left[1].lastActivity - right[1].lastActivity)[0];
          if (!idle) {
            pending.delete(laneKey);
            throw new RequestError("runtime capacity reached", 503);
          }
          states.delete(idle[0]);
          eviction = beginClose(idle[0], idle[1], "HTTP runtime capacity eviction");
        }
        if (eviction) return undefined;
        try {
          const created: ThreadState = {
            ...makeRuntime(threadId, anonymous),
            busy: true,
            calls: new Map(),
            pendingTool: false,
            expectedHistory: [],
            forceRebuild: false,
            lastActivity: now(),
            anonymous,
          };
          pending.delete(laneKey);
          ownsReservation = false;
          states.set(laneKey, created);
          return created;
        } catch (error) {
          pending.delete(laneKey);
          throw error;
        }
      });
      if (!state && eviction) {
        try {
          await waitForClose(eviction);
          state = await registry(() => {
            if (shuttingDown) throw new RequestError("server is shutting down", 503);
            if (
              states.size + closing.size + pending.size >
              (options.maxRuntimes ?? DEFAULT_RUNTIME_LIMIT)
            )
              throw new RequestError("runtime capacity reached", 503);
            const created: ThreadState = {
              ...makeRuntime(threadId, anonymous),
              busy: true,
              calls: new Map(),
              pendingTool: false,
              expectedHistory: [],
              forceRebuild: false,
              lastActivity: now(),
              anonymous,
            };
            pending.delete(laneKey);
            states.set(laneKey, created);
            return created;
          });
        } finally {
          pending.delete(laneKey);
        }
      }
      if (!state) throw new RequestError("runtime capacity reached", 503);
      locked = true;
      state.observationState.observations = [];
      stage = "prepare_request";
      if (options.recordRequestsPath)
        await appendFile(
          options.recordRequestsPath,
          `${JSON.stringify({
            timestamp: new Date().toISOString(),
            requestId,
            threadId: safeThreadId,
            requestKind: diagnostic.requestKind,
            requestedModel: diagnostic.requestedModel,
            resolvedModel: model,
            systemPrompt: prompt,
            tools,
            request: body,
          })}\n`,
        );
      if (options.recordPrompts) {
        const recorded = { timestamp: new Date().toISOString(), requestId, threadId: safeThreadId };
        if (!recordedPrompts.has(configurationFields.prompt)) {
          recordedPrompts.add(configurationFields.prompt);
          options.recordPrompts({
            event: "prompt",
            ...recorded,
            fingerprint: configurationFields.prompt,
            prompt,
          });
        }
        if (!recordedTools.has(configurationFields.tools)) {
          recordedTools.add(configurationFields.tools);
          options.recordPrompts({
            event: "tools",
            ...recorded,
            fingerprint: configurationFields.tools,
            tools,
          });
        }
      }
      const previousFields = previousConfiguration.fields;
      const changedConfigurationFields = previousFields
        ? Object.keys(configurationFields).filter(
            (field) => configurationFields[field] !== previousFields[field],
          )
        : null;
      const previousConfigurationFingerprint = previousConfiguration.fingerprint ?? null;
      const historyDiverged =
        priorHistory !== state.servedHistory &&
        !(
          state.pendingTool &&
          continuesWithSplitSteer(body.messages as MessageParam[], state.expectedHistory)
        );
      const signatureChanged =
        state.requestSignature !== undefined && state.requestSignature !== signature;
      const rebuild = state.forceRebuild || historyDiverged || signatureChanged;
      const forcedRebuild = state.forceRebuild;
      const last = body.messages.at(-1);
      const coldReplay =
        Array.isArray(last?.content) &&
        last.content.some((block) => block.type === "tool_result") &&
        (rebuild || !state.pendingTool);
      // A failed request says nothing about whether the client's history matches, so it neither
      // extends a run nor ends one.
      const divergedToolTurns = forcedRebuild
        ? (divergedRuns.get(threadId) ?? 0)
        : coldReplay && historyDiverged
          ? (divergedRuns.get(threadId) ?? 0) + 1
          : 0;
      const firstRequest = state.requestSignature === undefined;
      const rebuildReason = forcedRebuild
        ? "previous_request_failed"
        : signatureChanged
          ? "configuration_changed"
          : historyDiverged
            ? firstRequest
              ? "new_context"
              : "history_diverged"
            : firstRequest
              ? "first_request"
              : "compatible";
      const normalized = normalizeMessages(
        body.messages,
        rebuild ? new Map() : state.calls,
        toolNameToSdk,
      );
      Object.assign(diagnostic, {
        threadRuntimes: [...states.values()].filter((candidate) => candidate.threadId === threadId)
          .length,
        configurationFingerprint,
        previousConfigurationFingerprint,
        configurationFields,
        changedConfigurationFields,
        maxTokens: body.max_tokens,
        thinkingBudget: body.thinking?.type === "enabled" ? body.thinking.budget_tokens : null,
        promptCharacters: prompt.length,
        toolDefinitionCharacters: JSON.stringify(tools).length,
        historyCharacters: JSON.stringify(normalized.messages).length,
        messageCount: normalized.messages.length,
        historyFingerprint: fingerprint(canonicalHistory(normalized.messages)),
        historyDiverged,
        signatureChanged,
        forcedRebuild,
        sync: firstRequest ? "first" : rebuild ? "rebuild" : "compatible",
        reason: rebuildReason,
        divergedToolTurns,
      });
      if (divergedToolTurns > MAX_DIVERGED_TOOL_TURNS) {
        // The error ends the client's run; whoever continues the conversation gets a fresh allowance.
        divergedRuns.delete(threadId);
        throw new RequestError(
          `stopped after ${MAX_DIVERGED_TOOL_TURNS} tool results in a row whose history did not match the replies they answer; each one restarts Claude and spends quota. Send a message to continue.`,
        );
      }
      if (divergedToolTurns) divergedRuns.set(threadId, divergedToolTurns);
      else divergedRuns.delete(threadId);
      if (rebuild) {
        await state.runtime.markRebuild(
          state.forceRebuild
            ? "HTTP previous request failed"
            : signatureChanged
              ? "HTTP request settings changed"
              : "HTTP history diverged",
        );
      }
      state.forceRebuild = false;
      abort = new AbortController();
      aborts.add(abort);
      markDisconnected = () => {
        if (!disconnected) {
          disconnected = true;
          if (state) state.forceRebuild = true;
          abort?.abort();
        }
      };
      request.on("aborted", markDisconnected);
      responseClosed = () => {
        if (!response.writableEnded) markDisconnected();
      };
      response.on("close", responseClosed);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.flushHeaders();
      const heartbeat = setInterval(() => {
        if (!response.destroyed)
          void writeOutput(response, ": keepalive\n\n").catch(() => markDisconnected());
      }, 15_000);
      heartbeat.unref();
      const requestTimer = setTimeout(
        () => abort?.abort(new Error("request timeout")),
        options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT,
      );
      requestTimer.unref();
      const runtimeRequest: RuntimeRequest = {
        ...(anonymous ? { ephemeral: true as const } : { conversationKey: threadId }),
        retryDeadQuery: !anonymous,
        model,
        messages: normalized.messages,
        tools,
        systemPrompt: prompt,
        effort: body.output_config?.effort,
        maxTokens: body.max_tokens,
        signal: abort.signal,
        cwd: process.cwd(),
        options: {
          settingSources: [],
          thinking:
            body.thinking?.type === "enabled"
              ? { type: "enabled", budgetTokens: body.thinking.budget_tokens }
              : body.thinking
                ? { type: body.thinking.type }
                : undefined,
          extraArgs:
            body.thinking && "display" in body.thinking && body.thinking.display
              ? { "thinking-display": body.thinking.display }
              : undefined,
        },
        toolNameToSdk,
        toolNameToClient,
      };
      const assistantOrdinal = body.messages.filter(
        (message) => message.role === "assistant",
      ).length;
      state.calls = normalized.calls;
      stage = "execution";
      diagnostic.coldReplay = coldReplay;
      diagnostic.retries = 0;
      const replies: AttemptRecord[] = [];
      diagnostic.attempts = replies;
      let final: CoreResponseRecord;
      try {
        const attempts = anonymous ? 0 : (options.retryAttempts ?? 2);
        let attempt = 0;
        for (;;) {
          abort.signal.throwIfAborted();
          try {
            final = await writeStream(
              response,
              coldReplay
                ? state.runtime.replay(runtimeRequest)
                : state.runtime.turn(runtimeRequest),
              state,
              assistantOrdinal,
              replies,
            );
            break;
          } catch (error) {
            const retryable = error instanceof StreamError ? error.retryableStatus : undefined;
            if (
              (retryable !== 429 && retryable !== 529) ||
              !(error instanceof StreamError) ||
              error.emitted ||
              attempt >= attempts
            )
              throw error;
            attempt++;
            diagnostic.retries = attempt;
            abort.signal.throwIfAborted();
            await state.runtime.markRebuild(`HTTP transient ${retryable} retry`);
            abort.signal.throwIfAborted();
            const delay =
              options.retryDelay ??
              ((n: number, signal: AbortSignal) =>
                sleep(250 * 2 ** (n - 1), undefined, { signal }));
            await delay(attempt, abort.signal);
            abort.signal.throwIfAborted();
          }
        }
      } finally {
        clearInterval(heartbeat);
        clearTimeout(requestTimer);
      }
      if (disconnected || response.destroyed) {
        state.forceRebuild = true;
        throw new Error("client disconnected");
      }
      state.pendingTool = final.message.stop_reason === "tool_use";
      state.expectedHistory = [
        ...(structuredClone(body.messages) as MessageParam[]),
        { role: "assistant", content: structuredClone(final.message.content) },
      ];
      state.servedHistory = fingerprint(canonicalHistory(state.expectedHistory));
      state.requestSignature = signature;
      state.configurationFingerprint = configurationFingerprint;
      state.configurationFields = configurationFields;
      state.lastActivity = now();
      log({
        ...diagnostic,
        event: "request_complete",
        timestamp: new Date().toISOString(),
        durationMs: now() - startedAt,
        requestId,
        runtimeId: state.runtimeId,
        threadId: safeThreadId,
        markerCount,
        commandId: final.commandId,
        servedModel: stableModel(final.observedModel),
        executions: state.observationState.observations,
        usage: usageRecord(final.observedUsage),
        outcome: "success",
      });
      response.end();
    } catch (error) {
      if (markerCount === null && error instanceof RequestError) markerCount = error.markerCount;
      if (ownsReservation && reservationKey) pending.delete(reservationKey);
      if (state && locked && !(error instanceof RequestError)) state.forceRebuild = true;
      let rawDetail = error instanceof Error ? error.message : String(error);
      for (const secretKey of acceptedKeys)
        rawDetail = rawDetail.replaceAll(secretKey, "[REDACTED]");
      const detail = rawDetail
        .replaceAll(/Bearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
        .replaceAll(/x-api-key["'\s:=]+[^\s,"';}]+/giu, "x-api-key: [REDACTED]")
        .replaceAll(/[\r\n]/gu, " ")
        .slice(0, 500);
      if (!disconnected && !response.headersSent)
        errorResponse(
          response,
          error instanceof RequestError ? error.status : 500,
          error instanceof RequestError ? error.message : "bridge failure",
        );
      else if (!disconnected && !response.writableEnded) {
        try {
          await sse(response, "error", {
            type: "error",
            error: { type: "api_error", message: detail },
          });
          response.end();
        } catch {
          // The client disconnected while the error event was under backpressure.
        }
      }
      log({
        ...diagnostic,
        event: "request_complete",
        timestamp: new Date().toISOString(),
        durationMs: now() - startedAt,
        requestId,
        runtimeId: state?.runtimeId ?? null,
        threadId: safeThreadId,
        markerCount,
        stage,
        executions: locked ? state?.observationState.observations : null,
        outcome: disconnected ? "disconnect" : "error",
        httpStatus: response.headersSent ? response.statusCode : null,
        errorCategory: disconnected
          ? "client_disconnect"
          : abort?.signal.aborted
            ? "aborted"
            : error instanceof RequestError
              ? "invalid_request"
              : error instanceof StreamError
                ? "sdk_stream"
                : "bridge_failure",
        retryableStatus: error instanceof StreamError ? (error.retryableStatus ?? null) : null,
      });
    } finally {
      if (abort) aborts.delete(abort);
      request.off("aborted", markDisconnected);
      response.off("close", responseClosed);
      if (state && locked) {
        state.observationState.observations = null;
        state.busy = false;
        if (!shuttingDown) state.lastActivity = now();
        if (state.anonymous && !shuttingDown) {
          const anonymousState = state;
          let closingPromise: Promise<void> | undefined;
          await registry(() => {
            if (states.get(reservationKey) !== anonymousState) return;
            states.delete(reservationKey as string);
            closingPromise = beginClose(
              reservationKey as string,
              anonymousState,
              "HTTP anonymous request complete",
            );
          });
          await closingPromise;
        }
      }
    }
  });
  const expiry = setInterval(
    () => {
      void registry(() => {
        if (shuttingDown) return;
        const cutoff = now() - (options.idleTtlMs ?? DEFAULT_IDLE_TTL);
        for (const [key, state] of states) {
          if (state.busy || state.lastActivity > cutoff) continue;
          states.delete(key);
          beginClose(key, state, "HTTP runtime idle expiry");
        }
      });
    },
    Math.min(options.idleTtlMs ?? DEFAULT_IDLE_TTL, 30_000),
  );
  expiry.unref();
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    if (shutdown) {
      void shutdown.then((error) =>
        callback?.(
          (error as NodeJS.ErrnoException | undefined)?.code === "ERR_SERVER_NOT_RUNNING"
            ? undefined
            : error,
        ),
      );
      return server;
    }
    shuttingDown = true;
    clearInterval(expiry);
    for (const abort of aborts) abort.abort();
    const clearing = Promise.allSettled([
      ...closing.values(),
      ...[...states.entries()].map(([key, state]) =>
        beginClose(key, state, "HTTP server shutdown"),
      ),
    ]);
    let resolveShutdown!: (error: Error | undefined) => void;
    shutdown = new Promise<Error | undefined>((resolve) => {
      resolveShutdown = resolve;
    });
    let finished = false;
    let nativeError: Error | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      resolveShutdown(
        (nativeError as NodeJS.ErrnoException | undefined)?.code === "ERR_SERVER_NOT_RUNNING"
          ? undefined
          : nativeError,
      );
    };
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      finish();
    }, options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT);
    deadline.unref();
    const nativeClosed = new Promise<void>((nativeDone) => {
      close((error?: Error) => {
        nativeError = error;
        nativeDone();
      });
    });
    server.closeIdleConnections();
    void Promise.all([nativeClosed, clearing]).then(finish);
    void shutdown.then((error) => callback?.(error));
    return server;
  }) as Server["close"];
  return server;
}

async function valueOrFileFromEnvironment(
  env: NodeJS.ProcessEnv,
  name: string,
): Promise<string | undefined> {
  const file = `${name}_FILE`;
  if (env[name] !== undefined && env[file] !== undefined)
    throw new Error(`set exactly one of ${name} or ${file}`);
  const value = env[name] ?? (env[file] ? (await readFile(env[file], "utf8")).trim() : undefined);
  if (value !== undefined && !value.trim()) throw new Error(`${name} must not be blank`);
  return value;
}

export function parseApiKeyList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("DOPPELCLAUDE_HTTP_API_KEYS must be valid JSON array or delimited key list");
    }
    if (!Array.isArray(parsed) || parsed.length === 0)
      throw new Error("DOPPELCLAUDE_HTTP_API_KEYS must be a nonempty array of strings");
    const keys: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !item.trim())
        throw new Error("DOPPELCLAUDE_HTTP_API_KEYS entries must be nonempty strings");
      keys.push(item.trim());
    }
    return keys;
  }
  const keys = trimmed
    .split(/[\r\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (keys.length === 0) throw new Error("DOPPELCLAUDE_HTTP_API_KEYS must not be blank");
  return keys;
}

export async function apiKeysFromEnvironment(env = process.env): Promise<readonly string[]> {
  const single = await valueOrFileFromEnvironment(env, "DOPPELCLAUDE_HTTP_API_KEY");
  const multiRaw = await valueOrFileFromEnvironment(env, "DOPPELCLAUDE_HTTP_API_KEYS");
  const multi = multiRaw !== undefined ? parseApiKeyList(multiRaw) : [];
  const combined = [...(single !== undefined ? [single] : []), ...multi];
  if (combined.length === 0)
    throw new Error(
      "set DOPPELCLAUDE_HTTP_API_KEY, DOPPELCLAUDE_HTTP_API_KEY_FILE, DOPPELCLAUDE_HTTP_API_KEYS, or DOPPELCLAUDE_HTTP_API_KEYS_FILE",
    );
  return normalizeApiKeys(undefined, combined);
}

export async function apiKeyFromEnvironment(env = process.env): Promise<string> {
  return (await apiKeysFromEnvironment(env))[0];
}

function integerOption(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum = 1,
  maximum = 2_147_483_647,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  return value;
}

function flagOption(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error(`${name} must be "1" or "0"`);
}

/** Parse and validate daemon configuration once, before opening a socket. */
export async function httpConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HttpEnvironmentConfig> {
  const stateDir = env.DOPPELCLAUDE_STATE_DIR ?? join(homedir(), ".local/state/doppelclaude");
  if (!stateDir.trim()) throw new Error("DOPPELCLAUDE_STATE_DIR must not be blank");
  const host = env.DOPPELCLAUDE_HTTP_HOST ?? "127.0.0.1";
  if (isIP(host) === 0)
    throw new Error("DOPPELCLAUDE_HTTP_HOST must be an IPv4 or IPv6 address literal");
  const recordRequestsPath = env.DOPPELCLAUDE_RECORD_REQUESTS;
  if (recordRequestsPath !== undefined && !recordRequestsPath.trim())
    throw new Error("DOPPELCLAUDE_RECORD_REQUESTS must not be blank");
  const recordPromptsPath = env.DOPPELCLAUDE_RECORD_PROMPTS;
  if (recordPromptsPath !== undefined && !recordPromptsPath.trim())
    throw new Error("DOPPELCLAUDE_RECORD_PROMPTS must not be blank");
  const logFilePath = env.DOPPELCLAUDE_LOG_FILE;
  if (logFilePath !== undefined && !logFilePath.trim())
    throw new Error("DOPPELCLAUDE_LOG_FILE must not be blank");
  const apiKeys = await apiKeysFromEnvironment(env);
  return {
    apiKey: apiKeys[0],
    apiKeys,
    openCodeEnvironmentHeading: await valueOrFileFromEnvironment(
      env,
      "DOPPELCLAUDE_HTTP_OPENCODE_ENVIRONMENT_HEADING",
    ),
    host,
    port: integerOption(env, "PORT", 3456, 1, 65_535),
    stateDir,
    recordRequestsPath,
    recordPromptsPath,
    logFilePath,
    maxRuntimes: integerOption(env, "DOPPELCLAUDE_MAX_RUNTIMES", 32),
    idleTtlMs: integerOption(env, "DOPPELCLAUDE_IDLE_TTL_MS", 3_600_000),
    maxBodyBytes: integerOption(env, "DOPPELCLAUDE_MAX_BODY_BYTES", DEFAULT_BODY_LIMIT),
    requestTimeoutMs: integerOption(env, "DOPPELCLAUDE_REQUEST_TIMEOUT_MS", 600_000),
    shutdownTimeoutMs: integerOption(env, "DOPPELCLAUDE_SHUTDOWN_TIMEOUT_MS", 15_000),
    retryAttempts: integerOption(env, "DOPPELCLAUDE_RETRY_ATTEMPTS", 2, 0, 10),
    allowExtraUsage: flagOption(env, "DOPPELCLAUDE_ALLOW_EXTRA_USAGE"),
  };
}

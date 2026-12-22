import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import type { ModelInfo, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Message, MessageParam } from "@anthropic-ai/sdk/resources/messages/messages";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CoreResponseEvent } from "doppelclaude/core-response";
import type { RuntimeRequest } from "doppelclaude/runtime-request";
import { createHttpServer, type HttpServerOptions, projectHttpModels } from "http-doppelclaude";
import sharp from "sharp";

const KEY = "test-key";
const A = "T-11111111-1111-4111-8111-111111111111";
const B = "T-22222222-2222-4222-8222-222222222222";
const SERVED_MODEL = "claude-served-9-20990101";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function message(content: Message["content"], stop: Message["stop_reason"] = "end_turn"): Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content,
    model: "claude-haiku-4-5",
    stop_reason: stop,
    stop_sequence: null,
    container: null,
    diagnostics: null,
    stop_details: null,
    usage: {
      input_tokens: 11,
      output_tokens: 7,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 5,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  };
}
async function* native(
  content: Message["content"],
  stop: Message["stop_reason"] = "end_turn",
  modelId = SERVED_MODEL,
): AsyncIterable<CoreResponseEvent> {
  const value = { ...message(content, stop), model: modelId };
  yield { type: "message_start", message: { ...value, content: [] } };
  for (const [index, block] of content.entries()) {
    yield { type: "content_block_start", index, content_block: block };
    if (block.type === "thinking")
      yield {
        type: "content_block_delta",
        index,
        delta: { type: "signature_delta", signature: block.signature },
      };
    yield { type: "content_block_stop", index };
  }
  yield {
    type: "message_delta",
    delta: { stop_reason: stop, stop_sequence: null, container: null, stop_details: null },
    usage: value.usage,
  };
  yield { type: "message_stop" };
  yield {
    type: "response",
    response: {
      commandId: "c",
      id: "r",
      requestedModel: value.model,
      message: value,
      observedUsage: value.usage,
      observedModel: value.model,
      attempts: [],
      lifecycle: "closed",
      error: null,
    },
  };
}

function fakeRuntime(requests: RuntimeRequest[], rebuilds: string[] = []) {
  return {
    turn(request: RuntimeRequest) {
      requests.push(request);
      return native(
        [
          {
            type: "tool_use",
            id: "sdk-1",
            name: "lookup",
            input: {
              n: 1,
              options: {
                é: 1,
                "e\u0301": 2,
                order: ["first", "second"],
                exact: true,
                caller: "input-value",
              },
            },
            caller: { type: "direct" },
          },
          {
            type: "tool_use",
            id: "sdk-2",
            name: "lookup",
            input: { n: 2 },
            caller: { type: "direct" },
          },
        ] as Message["content"],
        "tool_use",
      );
    },
    replay(request: RuntimeRequest) {
      requests.push(request);
      return native(
        [
          { type: "thinking", thinking: "why", signature: "signed" },
          { type: "text", text: "done" },
        ] as Message["content"],
        "end_turn",
      );
    },
    async clear() {},
    async closePersistent() {},
    async markRebuild(reason: string) {
      rebuilds.push(reason);
    },
    async designateHost() {},
    test: {} as never,
  };
}

function body(thread: string, messages: unknown[] = [{ role: "user", content: "go" }]) {
  return {
    model: "claude-haiku-4-5",
    max_tokens: 100,
    stream: true,
    system: `x\nAmp Thread URL: https://ampcode.com/threads/${thread}`,
    tools: [
      {
        name: "lookup",
        description: "lookup",
        input_schema: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
    messages,
  };
}
async function harness(
  supportedModels: readonly ModelInfo[] = [],
  overrides: Partial<HttpServerOptions> = {},
) {
  const requests = new Map<string, RuntimeRequest[]>();
  const rebuilds = new Map<string, string[]>();
  const logs: Array<Record<string, unknown>> = [];
  const server = createHttpServer({
    apiKey: KEY,
    supportedModels,
    openCodeEnvironmentHeading: "Test environment heading:",
    log: (record) => logs.push(record),
    createRuntime(id) {
      const seen = requests.get(id) ?? [];
      const marked = rebuilds.get(id) ?? [];
      requests.set(id, seen);
      rebuilds.set(id, marked);
      return fakeRuntime(seen, marked) as never;
    },
    ...overrides,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    requests,
    rebuilds,
    logs,
    post: (value: unknown, key = KEY, headers: Record<string, string> = {}) =>
      fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key, ...headers },
        body: JSON.stringify(value),
      }),
    rawPost: (value: string) =>
      fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: value,
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("native HTTP frontend", () => {
  it("serves a frozen raw SDK catalog with normal authentication", async () => {
    const capturedAt = Date.UTC(2026, 8, 23, 12, 34, 56);
    let allocations = 0;
    const supportedModels = [
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-4-20250514",
        displayName: "Sonnet alias",
        description: "not public",
        account: { email: "not-public@example.com" },
      },
      {
        value: "claude-sonnet-5-20260901",
        displayName: "Dated Sonnet",
        description: "also not public",
      },
      {
        value: "claude-sonnet-6-20270901",
        displayName: "Another candidate",
        description: "also not public",
      },
    ] as ModelInfo[];
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels,
      now: () => capturedAt,
      createRuntime() {
        allocations++;
        throw new Error("catalog GET must not allocate a runtime");
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const call = (path: string, key?: string, method = "GET") =>
      fetch(`${base}${path}`, {
        method,
        headers: key === undefined ? {} : { "x-api-key": key },
      });
    supportedModels[0].resolvedModel = "claude-sonnet-9-20990101";
    supportedModels[1].value = "mutated";
    try {
      const response = await call("/v1/sdk-models", KEY);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const sdkVersion = JSON.parse(
        await (await import("node:fs/promises")).readFile(
          new URL("../node_modules/@anthropic-ai/claude-agent-sdk/package.json", import.meta.url),
          "utf8",
        ),
      ).version;
      assert.deepEqual(await response.json(), {
        sdkVersion,
        capturedAt: "2026-09-23T12:34:56.000Z",
        models: [
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-4-20250514",
            displayName: "Sonnet alias",
          },
          {
            value: "claude-sonnet-5-20260901",
            resolvedModel: null,
            displayName: "Dated Sonnet",
          },
          {
            value: "claude-sonnet-6-20270901",
            resolvedModel: null,
            displayName: "Another candidate",
          },
        ],
        aliases: { sonnet: "claude-sonnet-4-20250514" },
      });
      assert.equal((await call("/v1/sdk-models")).status, 401);
      assert.equal((await call("/v1/sdk-models", "wrong")).status, 401);
      assert.equal(allocations, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("projects resolved catalog models, filters aliases, and deduplicates stable IDs", () => {
    assert.deepEqual(
      projectHttpModels([
        {
          value: "opus[1m]",
          resolvedModel: "claude-opus-5[1m]",
          displayName: "Opus 5",
          description: "",
        },
        {
          value: "claude-opus-5-20260901",
          resolvedModel: "claude-opus-5",
          displayName: "Duplicate Opus",
          description: "",
        },
        {
          value: "claude-haiku-4-5",
          displayName: "Haiku 4.5",
          description: "",
        },
        { value: "sonnet", displayName: "Alias", description: "" },
      ]),
      [
        { id: "claude-opus-5", type: "model", display_name: "Opus 5", created_at: null },
        {
          id: "claude-haiku-4-5",
          type: "model",
          display_name: "Haiku 4.5",
          created_at: null,
        },
      ],
    );
  });

  it("authenticates before parsing and strictly identifies Amp threads", async () => {
    const app = await harness();
    try {
      assert.equal((await app.post("bad", "wrong")).status, 401);
      assert.equal(
        (
          await app.post({
            ...body(A),
            system: `Amp Thread URL: https://ampcode.com/threads/${A} trailing`,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await app.post({
            ...body(A),
            system: `Amp Thread URL: https://ampcode.com/threads/${A}\nAmp Thread URL: https://ampcode.com/threads/${B}`,
          })
        ).status,
        400,
      );
      assert.deepEqual(
        app.logs.map((record) => record.markerCount),
        [0, 2],
      );
      assert.ok(app.logs.every((record) => record.outcome === "error"));
    } finally {
      await app.close();
    }
  });

  it("excludes balanced instruction regions only while identifying the thread", async () => {
    const app = await harness();
    const external = `Amp Thread URL: https://ampcode.com/threads/${A}`;
    const prompts: Array<string | Array<{ type: "text"; text: string }>> = [
      `<instructions>\ncurl 'Amp Thread URL: https://ampcode.com/threads/${B}'\nAmp Thread URL: https://ampcode.com/threads/${B}\n</instructions>\n${external}`,
      `<instructions>\nfirst\n</instructions>\n<instructions>\n<instructions>\nAmp Thread URL: malformed\n</instructions>\n</instructions>\n${external}`,
      [
        { type: "text", text: "before\n<instructions>\ncurl Amp Thread URL:" },
        {
          type: "text",
          text: `https://ampcode.com/threads/${B}\n<instructions>\nnested\n</instructions>`,
        },
        { type: "text", text: `</instructions>\n${external}` },
      ],
      `Guidance appears followed by <instructions> tags.\n\n<instructions>\nAmp Thread URL: https://ampcode.com/threads/${B}\n</instructions>\n\n${external}`,
    ];
    try {
      for (const [index, system] of prompts.entries()) {
        const response = await app.post({ ...body(A), system });
        const responseText = await response.text();
        assert.equal(response.status, 200, `prompt ${index}: ${responseText}`);
      }
      assert.equal(app.requests.size, 1);
      assert.deepEqual(
        app.requests.get(A)?.map((request) => request.systemPrompt),
        prompts.map((system) =>
          typeof system === "string" ? system : system.map((block) => block.text).join("\n"),
        ),
      );
    } finally {
      await app.close();
    }
  });

  it("falls back to the full prompt for unbalanced instruction wrappers", async () => {
    const app = await harness();
    const anonymous = (system: string) => ({
      model: "claude-haiku-4-5",
      max_tokens: 100,
      stream: true,
      system,
      messages: [{ role: "user", content: "go" }],
    });
    const keyedPrompts = [
      `<instructions>\nunfinished example\nAmp Thread URL: https://ampcode.com/threads/${A}`,
      `unfinished example\n</instructions>\nAmp Thread URL: https://ampcode.com/threads/${A}`,
      `<instructions>\nwithout an \`Amp Thread URL:\` marker\nAmp Thread URL: https://ampcode.com/threads/${A}`,
    ];
    const anonymousPrompts = ["<instructions>\nexample only", "example only\n</instructions>"];
    try {
      for (const system of keyedPrompts) {
        const response = await app.post({ ...body(A), system });
        assert.equal(response.status, 200, await response.text());
      }
      for (const system of anonymousPrompts) {
        const response = await app.post(anonymous(system));
        assert.equal(response.status, 200, await response.text());
      }
      assert.deepEqual(
        app.requests.get(A)?.map((request) => request.systemPrompt),
        keyedPrompts,
      );
      const anonymousRequests = [...app.requests.entries()]
        .filter(([key]) => key.startsWith("anonymous:"))
        .flatMap(([, requests]) => requests.map((request) => request.systemPrompt));
      assert.deepEqual(anonymousRequests, anonymousPrompts);
    } finally {
      await app.close();
    }
  });

  it("validates all labels when unbalanced wrappers disable instruction filtering", async () => {
    const app = await harness();
    const invalid = [
      {
        ...body(A),
        system: `<instructions>\nAmp Thread URL: https://ampcode.com/threads/${B}\n</instructions>\nAmp Thread URL: https://ampcode.com/threads/${A}\n<instructions>\nunfinished`,
      },
      {
        ...body(A),
        system: `<instructions>\nAmp Thread URL: https://ampcode.com/threads/${B}\n</instructions>\n<instructions>\nAmp Thread URL: malformed`,
      },
      {
        ...body(A),
        system: `<instructions>\nAmp Thread URL: https://ampcode.com/threads/${B}\n</instructions>\nAmp Thread URL: malformed`,
      },
      {
        ...body(A),
        system: `<instructions>\nAmp Thread URL: malformed\n</instructions>\nAmp Thread URL: https://ampcode.com/threads/${A}\nAmp Thread URL: https://ampcode.com/threads/${B}`,
      },
      {
        ...body(A),
        system: `Amp Thread URL: https://ampcode.com/<instructions>example</instructions>threads/${A}`,
      },
    ];
    try {
      for (const [index, request] of invalid.entries()) {
        const response = await app.post(request);
        const responseText = await response.text();
        assert.equal(response.status, 400, `request ${index}: ${responseText}`);
        assert.match(responseText, /invalid_request_error/);
      }
      assert.equal(app.requests.size, 0);
    } finally {
      await app.close();
    }
  });

  it("preserves every JavaScript line boundary while excluding instruction regions", async () => {
    const app = await harness();
    try {
      for (const separator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
        const response = await app.post({
          ...body(A),
          system: `<instructions>${separator}Amp Thread URL: https://ampcode.com/threads/${B}${separator}</instructions>${separator}Amp Thread URL: https://ampcode.com/threads/${A}`,
        });
        assert.equal(response.status, 200, `separator ${JSON.stringify(separator)}`);
        await response.text();
      }
    } finally {
      await app.close();
    }
  });

  it("runs markerless one-shots ephemerally and keys markerless conversations by their opening", async () => {
    const app = await harness();
    const { system: _, ...markerless } = body(A);
    const subagent = (messages: unknown[]) => ({
      ...markerless,
      max_tokens: 128_000,
      system: "You are a subagent.",
      messages,
    });
    const oneShot = (text: string) => ({
      model: "claude-haiku-4-5",
      max_tokens: 128_000,
      stream: true,
      system: "You are Thread Reader.",
      messages: [{ role: "user", content: text }],
    });
    const turn = (opening: string) => [
      { role: "user", content: opening },
      { role: "assistant", content: [{ type: "text", text: "looking" }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ];
    try {
      for (const value of [
        oneShot("x".repeat(40_000)),
        subagent([{ role: "user", content: "task one" }]),
        subagent(turn("task one")),
        subagent([{ role: "user", content: "task two" }]),
        { ...subagent(turn("task one")), system: "You are another subagent." },
      ]) {
        const response = await app.post(value);
        assert.equal(response.status, 200);
        assert.match(await response.text(), /event: message_stop/);
      }
      for (const violation of [
        { ...oneShot("go"), system: "Amp Thread URL: malformed" },
        { ...oneShot("go"), system: "  Amp Thread URL: malformed" },
        {
          ...oneShot("go"),
          system: `Amp Thread URL: https://ampcode.com/threads/${A}\nAmp Thread URL: malformed`,
        },
        {
          ...subagent([{ role: "user", content: "go" }]),
          system: `Amp Thread URL: https://ampcode.com/threads/${A}\nAmp Thread URL: https://ampcode.com/threads/${A}`,
        },
      ]) {
        const response = await app.post(violation);
        assert.equal(response.status, 400);
        assert.match(await response.text(), /invalid_request_error/);
      }

      const derived = [...app.requests.entries()].filter(([key]) => key.startsWith("derived:"));
      assert.deepEqual(
        derived.map(([, requests]) => requests.length),
        [2, 1, 1],
      );
      assert.equal(
        [...app.requests.keys()].filter((key) => key.startsWith("anonymous:")).length,
        1,
      );
      const records = app.logs.filter((record) => record.event === "request_complete");
      assert.deepEqual(
        records.map((record) => [record.requestKind, record.outcome, record.markerCount]),
        [
          ["anonymous", "success", 0],
          ["derived", "success", 0],
          ["derived", "success", 0],
          ["derived", "success", 0],
          ["derived", "success", 0],
          ["anonymous", "error", 0],
          ["anonymous", "error", 0],
          ["keyed", "error", 1],
          ["keyed", "error", 2],
        ],
      );
      assert.equal(records[0].threadId, null);
      assert.equal(records[1].threadId, derived[0][0]);
      assert.equal(records[2].threadId, derived[0][0]);
      // The same key, but this history does not continue the idle lane: it may be another
      // conversation with the same opening, whose warm lane must not be rebuilt.
      assert.equal(records[2].lane, "opened");
      assert.notEqual(records[2].runtimeId, records[1].runtimeId);
      assert.ok(
        app.logs
          .filter((record) => record.event === "runtime_close")
          .every((record) => record.threadId === null),
      );
    } finally {
      await app.close();
    }
  });

  it("keys OpenCode sessions by header and isolates their one-shot requests", async () => {
    const app = await harness();
    const S1 = "ses_f206d765affeGZ1IwPvP3qgxl7";
    const S2 = "ses_f206d765affeGZ1IwPvP3qgxl8";
    const openCode = (session: string, value: unknown) =>
      app.post(value, KEY, { "x-session-id": session });
    const conversation = (messages: unknown[]) => ({
      ...body(A, messages),
      system:
        "You are OpenCode.\nSee docs mentioning Amp Thread URL: somewhere\nHere is some useful information about the environment you are running in:\n<env>\n</env>",
      max_tokens: 32_000,
      tools: [{ ...body(A).tools[0], eager_input_streaming: true }],
    });
    const oneShot = (text: string) => ({
      model: "claude-haiku-4-5",
      max_tokens: 32_000,
      stream: true,
      system: "You are a context summarization agent.",
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });
    try {
      assert.equal(
        (await openCode(S1, conversation([{ role: "user", content: "go" }]))).status,
        200,
      );
      assert.equal((await openCode(S1, oneShot("Generate a title"))).status, 200);
      const compaction = await openCode(S1, oneShot("x".repeat(40_000)));
      assert.equal(compaction.status, 200);
      assert.match(await compaction.text(), /event: message_stop/);
      assert.equal(
        (await openCode(S2, conversation([{ role: "user", content: "go" }]))).status,
        200,
      );
      const { tools: _, ...toolless } = conversation([
        { role: "user", content: "one" },
        { role: "assistant", content: [{ type: "text", text: "two" }] },
        { role: "user", content: "three" },
      ]);
      assert.equal((await openCode(S2, toolless)).status, 200);
      assert.equal((await openCode("abc", conversation([]))).status, 400);

      assert.equal(app.requests.get(S1)?.length, 1);
      assert.equal(
        app.requests.get(S1)?.[0]?.systemPrompt,
        "You are OpenCode.\nSee docs mentioning Amp Thread URL: somewhere\nTest environment heading:\n<env>\n</env>",
      );
      assert.equal(app.requests.get(S2)?.length, 2);
      assert.equal(app.requests.has(A), false);
      const oneShotKeys = [...app.requests.keys()].filter((key) => key.startsWith("anonymous:"));
      assert.equal(oneShotKeys.length, 2);
      assert.ok(oneShotKeys.every((key) => app.requests.get(key)?.length === 1));

      const records = app.logs.filter((record) => record.event === "request_complete");
      assert.deepEqual(
        records.map((record) => [record.requestKind ?? null, record.threadId, record.outcome]),
        [
          ["opencode", S1, "success"],
          ["opencode_one_shot", null, "success"],
          ["opencode_one_shot", null, "success"],
          ["opencode", S2, "success"],
          ["opencode", S2, "success"],
          [null, null, "error"],
        ],
      );
    } finally {
      await app.close();
    }
  });

  it("rejects OpenCode sessions without an environment heading and still serves Amp", async () => {
    const app = await harness([], { openCodeEnvironmentHeading: undefined });
    try {
      const openCode = await app.post(body(A, [{ role: "user", content: "go" }]), KEY, {
        "x-session-id": "ses_f206d765affeGZ1IwPvP3qgxl7",
      });
      assert.equal(openCode.status, 400);
      assert.match(await openCode.text(), /DOPPELCLAUDE_HTTP_OPENCODE_ENVIRONMENT_HEADING/);
      assert.equal((await app.post(body(A, [{ role: "user", content: "go" }]))).status, 200);
      assert.deepEqual([...app.requests.keys()], [A]);
    } finally {
      await app.close();
    }
  });

  it("isolates anonymous runtimes, cleans them, and never evicts a keyed warm runtime", async () => {
    const entered = [deferred(), deferred()];
    const disconnectEntered = deferred();
    const release = deferred();
    const disconnected = deferred();
    const disconnectedCleared = deferred();
    const runtimeKeys: string[] = [];
    const cleared: string[] = [];
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      maxRuntimes: 3,
      createRuntime(id) {
        runtimeKeys.push(id);
        const anonymousOrdinal = runtimeKeys.filter((key) => key.startsWith("anonymous:")).length;
        return {
          ...fakeRuntime([]),
          turn: (request: RuntimeRequest) =>
            (async function* () {
              if (id.startsWith("anonymous:")) {
                if (anonymousOrdinal <= 2) {
                  entered[anonymousOrdinal - 1].resolve();
                  await release.promise;
                } else if (anonymousOrdinal === 3) {
                  throw new Error("anonymous failure");
                } else if (anonymousOrdinal === 4) {
                  disconnectEntered.resolve();
                  await new Promise<void>((resolve) =>
                    request.signal?.addEventListener("abort", () => {
                      disconnected.resolve();
                      resolve();
                    }),
                  );
                  throw new Error("disconnected");
                }
              }
              yield* native([{ type: "text", text: id, citations: null }]);
            })(),
          async clear() {
            cleared.push(id);
            if (anonymousOrdinal === 4) disconnectedCleared.resolve();
          },
        } as never;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const post = (value: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(value),
      });
    const anonymous = {
      model: "claude-haiku-4-5",
      max_tokens: 100,
      stream: true,
      messages: [{ role: "user", content: "title" }],
    };
    try {
      const keyed = await post(body(A));
      assert.equal(keyed.status, 200);
      await keyed.text();
      const first = post(anonymous);
      await entered[0].promise;
      const second = post(anonymous);
      await entered[1].promise;
      const full = await post(anonymous);
      assert.equal(full.status, 503);
      assert.match(await full.text(), /runtime capacity reached/);
      assert.equal((await post(body(B))).status, 503);
      const retainedWhileActive = await post(body(A));
      assert.equal(retainedWhileActive.status, 200);
      await retainedWhileActive.text();
      release.resolve();
      assert.equal((await first).status, 200);
      await (await first).text();
      assert.equal((await second).status, 200);
      await (await second).text();

      const failed = await post(anonymous);
      assert.equal(failed.status, 200);
      assert.match(await failed.text(), /event: error/);

      const disconnectResponse = new Promise<import("node:http").IncomingMessage>(
        (resolve, reject) => {
          const outgoing = httpRequest(
            `http://127.0.0.1:${address.port}/v1/messages`,
            {
              method: "POST",
              headers: { "content-type": "application/json", "x-api-key": KEY },
            },
            resolve,
          );
          outgoing.on("error", reject);
          outgoing.end(JSON.stringify(anonymous));
        },
      );
      await disconnectEntered.promise;
      const streaming = await disconnectResponse;
      const socketClosed = once(streaming.socket, "close");
      streaming.socket.destroy();
      await socketClosed;
      await disconnected.promise;
      await disconnectedCleared.promise;

      const afterDisconnect = await post(anonymous);
      assert.equal(afterDisconnect.status, 200);
      await afterDisconnect.text();
      const anonymousKeys = runtimeKeys.filter((key) => key.startsWith("anonymous:"));
      assert.equal(new Set(anonymousKeys).size, 5);
      assert.ok(anonymousKeys.every((key) => cleared.includes(key)));

      const followUp = await post(body(A));
      assert.equal(followUp.status, 200);
      await followUp.text();
      assert.equal(runtimeKeys.filter((key) => key === A).length, 1);
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps anonymous cleanup charged without evicting an idle keyed runtime", async () => {
    const entered = deferred();
    const releaseTurn = deferred();
    const closeEntered = deferred();
    const releaseClose = deferred();
    const runtimeKeys: string[] = [];
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      maxRuntimes: 2,
      createRuntime(id) {
        runtimeKeys.push(id);
        return {
          ...fakeRuntime([]),
          turn: () =>
            (async function* () {
              if (id.startsWith("anonymous:")) {
                entered.resolve();
                await releaseTurn.promise;
              }
              yield* native([{ type: "text", text: "ok", citations: null }]);
            })(),
          async clear() {
            if (id.startsWith("anonymous:")) {
              closeEntered.resolve();
              await releaseClose.promise;
            }
          },
        } as never;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const post = (value: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(value),
      });
    const anonymous = {
      model: "claude-haiku-4-5",
      max_tokens: 100,
      stream: true,
      messages: [{ role: "user", content: "title" }],
    };
    try {
      await (await post(body(A))).text();
      const running = post(anonymous);
      await entered.promise;
      assert.equal((await post(body(B))).status, 503);
      releaseTurn.resolve();
      assert.equal((await running).status, 200);
      await closeEntered.promise;
      assert.equal((await post(body(B))).status, 503);
      const retained = await post(body(A));
      assert.equal(retained.status, 200);
      await retained.text();
      assert.equal(runtimeKeys.filter((key) => key === A).length, 1);
    } finally {
      releaseTurn.resolve();
      releaseClose.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("aborts and clears an active anonymous runtime during shutdown", async () => {
    const entered = deferred();
    const aborted = deferred();
    const cleared = deferred();
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      createRuntime: () =>
        ({
          ...fakeRuntime([]),
          turn: (request: RuntimeRequest) =>
            (async function* () {
              entered.resolve();
              await new Promise<void>((resolve) =>
                request.signal?.addEventListener(
                  "abort",
                  () => {
                    aborted.resolve();
                    resolve();
                  },
                  { once: true },
                ),
              );
              throw new Error("aborted");
            })(),
          async clear() {
            cleared.resolve();
          },
        }) as never,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const request = fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 100,
        stream: true,
        messages: [{ role: "user", content: "title" }],
      }),
    });
    await entered.promise;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await aborted.promise;
    await cleared.promise;
    await request;
  });

  it("reports schema paths and unsupported fields without echoing request values", async () => {
    const app = await harness();
    try {
      const privateValue = "private-value-that-must-not-be-echoed";
      const rootResponse = await app.post({ ...body(A), unsupported_root: privateValue });
      assert.equal(rootResponse.status, 400);
      const rootError = await rootResponse.text();
      assert.match(
        rootError,
        /schema validation failed at \/: must not have additional properties/,
      );
      assert.match(rootError, /additionalProperties.*unsupported_root/);
      assert.doesNotMatch(rootError, new RegExp(privateValue));

      const thinkingResponse = await app.post({
        ...body(A),
        thinking: { type: "adaptive", budget_tokens: privateValue },
      });
      assert.equal(thinkingResponse.status, 400);
      const thinkingError = await thinkingResponse.text();
      assert.match(thinkingError, /schema validation failed at \/thinking:/);
      assert.match(thinkingError, /additionalProperties.*budget_tokens/);
      assert.doesNotMatch(thinkingError, new RegExp(privateValue));
    } finally {
      await app.close();
    }
  });

  it("forwards enabled thinking budgets exactly and rejects invalid budgets", async () => {
    const app = await harness();
    try {
      const response = await app.post({
        ...body(A),
        max_tokens: 2049,
        thinking: { type: "enabled", budget_tokens: 8193, display: "summarized" },
      });
      assert.equal(response.status, 200);
      await response.text();
      const request = app.requests.get(A)?.[0];
      assert.ok(request);
      assert.deepEqual(request.options?.thinking, { type: "enabled", budgetTokens: 8193 });
      assert.deepEqual(request.options?.extraArgs, { "thinking-display": "summarized" });

      for (const thinking of [
        { type: "enabled" },
        { type: "enabled", budget_tokens: 2048.5 },
        { type: "enabled", budget_tokens: 1023 },
      ]) {
        const invalid = await app.post({ ...body(B), thinking });
        assert.equal(invalid.status, 400);
        assert.match(await invalid.text(), /schema validation failed at \/thinking/);
      }
    } finally {
      await app.close();
    }
  });

  it("accepts OpenCode binding and cache hints, disabled thinking, and omitted display", async () => {
    const app = await harness();
    try {
      for (const thinking of [
        { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        { type: "adaptive", display: null as null },
        { type: "disabled" },
        { type: "enabled", budget_tokens: 2048, display: "omitted" },
      ]) {
        const response = await app.post({
          ...body(A),
          thinking,
          output_config: { effort: "xhigh" },
          cache_control: { type: "ephemeral" },
          tools: body(A).tools.map((tool) => ({
            ...tool,
            type: "custom",
            cache_control: { type: "ephemeral", ttl: "1h" },
          })),
        });
        assert.equal(response.status, 200, await response.text());
        const sent = app.requests.get(A)?.at(-1);
        assert.equal(sent?.effort, "xhigh");
        assert.deepEqual(
          sent?.options?.thinking,
          thinking.type === "enabled"
            ? { type: "enabled", budgetTokens: 2048 }
            : { type: thinking.type },
        );
        assert.equal(sent?.tools?.[0].cache_control, undefined);
        assert.equal(sent?.tools?.[0].type, "custom");
        assert.deepEqual(
          sent?.options?.extraArgs,
          thinking.display ? { "thinking-display": "omitted" } : undefined,
        );
      }
      const strict = await app.post({
        ...body(A),
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "error" } },
      });
      assert.equal(strict.status, 400);
      assert.match(await strict.text(), /\/thinking\/block_binding\/prefix_mismatch_behavior/);
    } finally {
      await app.close();
    }
  });

  it("names the failing union block and source field without exposing its payload", async () => {
    const app = await harness();
    try {
      for (const [block, path, reason] of [
        [{ type: "audio", data: "private-payload" }, "/messages/0/content/1/type", "audio"],
        [
          { type: "document", source: { type: "base64", media_type: "application/pdf" } },
          "/messages/0/content/1/source",
          "data",
        ],
        [
          {
            type: "tool_result",
            tool_use_id: "id",
            content: [{ type: "document", source: { type: "url", url: 123 } }],
          },
          "/messages/0/content/1/content/0/source/url",
          "string",
        ],
      ] as const) {
        const response = await app.post(
          body(A, [{ role: "user", content: [{ type: "text", text: "private-payload" }, block] }]),
        );
        assert.equal(response.status, 400);
        const error = await response.text();
        assert.ok(error.includes(path), error);
        assert.ok(error.includes(reason), error);
        assert.doesNotMatch(error, /private-payload/);
      }
    } finally {
      await app.close();
    }
  });

  it("forwards document/source variants and redacted thinking without losing history", async () => {
    const app = await harness();
    const sources = [
      { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
      { type: "url", url: "https://example.com/report.pdf" },
      { type: "file", file_id: "file_report" },
      { type: "text", media_type: "text/plain", data: "report text" },
      { type: "content", content: [{ type: "text", text: "paragraph" }] },
      { type: "content", content: "paragraph" },
    ];
    const blocks = [
      ...sources.map((source) => ({
        type: "document",
        source,
        title: "Report",
        context: "Evidence",
        citations: { enabled: true },
      })),
      { type: "image", source: { type: "url", url: "https://example.com/image.png" } },
      { type: "image", source: { type: "file", file_id: "file_image" } },
      {
        type: "search_result",
        source: "https://example.com",
        title: "Result",
        content: [{ type: "text", text: "Result text" }],
        citations: { enabled: true },
      },
    ];
    const messages = [
      { role: "user", content: blocks },
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "opaque-encrypted-reasoning" },
          {
            type: "tool_use",
            id: "read_pdf",
            name: "lookup",
            input: {},
            caller: { type: "direct" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "read_pdf",
            content: [{ type: "text", text: "PDF read" }, ...blocks],
          },
        ],
      },
    ];
    try {
      const response = await app.post(body(A, messages));
      assert.equal(response.status, 200, await response.text());
      const expected = structuredClone(messages);
      Object.assign(expected[1].content[1], { name: "mcp__custom-tools__lookup" });
      assert.deepEqual(app.requests.get(A)?.[0].messages, expected);
      const followup = await app.post(
        body(A, [
          ...messages,
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "why", signature: "signed" },
              { type: "text", text: "done" },
            ],
          },
          { role: "user", content: "continue" },
        ]),
      );
      assert.equal(followup.status, 200, await followup.text());
      assert.deepEqual(app.requests.get(A)?.[1].messages.slice(0, 3), expected);
      assert.equal(app.logs[1].historyDiverged, false);
    } finally {
      await app.close();
    }
  });

  it("accepts omitted tool-result content and strips cache hints inside document content", async () => {
    const app = await harness();
    const paragraph = { type: "text", text: "Paragraph" };
    const document = {
      type: "document",
      source: {
        type: "content",
        content: [{ ...paragraph, cache_control: { type: "ephemeral" } }],
      },
      cache_control: null as null,
    };
    try {
      const response = await app.post(
        body(A, [
          { role: "user", content: [document] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "empty", name: "lookup", input: {} }],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "empty" }] },
        ]),
      );
      assert.equal(response.status, 200, await response.text());
      const sent = app.requests.get(A)?.[0].messages;
      assert.deepEqual(sent?.[0].content, [
        { type: "document", source: { type: "content", content: [paragraph] } },
      ]);
      assert.deepEqual(sent?.[2].content, [{ type: "tool_result", tool_use_id: "empty" }]);
    } finally {
      await app.close();
    }
  });

  it("sends native requests, parameters, schemas, maps, and raw SSE", async () => {
    const app = await harness();
    try {
      const schema = {
        type: "object",
        properties: { n: { type: "number", minimum: 1 } },
        required: ["n"],
        additionalProperties: false,
        custom: { untouched: true },
      };
      const response = await app.post({
        ...body(A),
        max_tokens: 128_000,
        tools: [{ name: "lookup", description: "lookup", input_schema: schema }],
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "high" },
      });
      const text = await response.text();
      assert.equal(response.status, 200);
      assert.match(text, /"stop_reason":"tool_use"/);
      assert.match(text, /"input_tokens":11/);
      const request = app.requests.get(A)?.[0];
      assert.ok(request);
      assert.deepEqual(request.messages, [{ role: "user", content: "go" }]);
      assert.deepEqual(request.tools?.[0]?.input_schema, schema);
      assert.equal(request.toolNameToSdk?.get("lookup"), "mcp__custom-tools__lookup");
      assert.equal(request.effort, "high");
      assert.equal(request.maxTokens, 128_000);
      assert.deepEqual(request.options?.settingSources, []);
      assert.deepEqual(request.options?.thinking, { type: "adaptive" });
      assert.deepEqual(request.options?.extraArgs, { "thinking-display": "summarized" });
    } finally {
      await app.close();
    }
  });

  it("continues realistic tool turns across harmless echo normalization", async () => {
    const app = await harness();
    try {
      await (await app.post(body(A))).text();
      const history = [
        { role: "user", content: "go" },
        {
          content: [
            {
              input: {
                options: {
                  "e\u0301": 2,
                  é: 1,
                  caller: "input-value",
                  exact: true,
                  order: ["first", "second"],
                },
                n: 1,
              },
              name: "lookup",
              id: "renamed-a",
              type: "tool_use",
            },
            { type: "tool_use", id: "renamed-b", name: "lookup", input: { n: 2 } },
          ],
          role: "assistant",
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "renamed-b", content: "two" },
            { type: "tool_result", tool_use_id: "renamed-a", content: "one" },
          ],
        },
      ];
      await (await app.post(body(A, history))).text();
      assert.equal(app.logs[1].sync, "compatible", JSON.stringify(app.logs[1]));
      assert.equal(app.logs[1].coldReplay, false);
      const messages = app.requests.get(A)?.[1]?.messages as MessageParam[];
      const results = messages[2].content as Array<{
        type: string;
        tool_use_id: string;
        content: string;
      }>;
      assert.deepEqual(
        results.map(({ tool_use_id, content }) => ({ tool_use_id, content })),
        [
          { tool_use_id: "sdk-2", content: "two" },
          { tool_use_id: "sdk-1", content: "one" },
        ],
      );
    } finally {
      await app.close();
    }
  });

  it("delivers normalized HTTP tool results to the same live SDK query", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const delivered: unknown[] = [];
    const closed = deferred();
    let queries = 0;
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      log: (record) => logs.push(record),
      queryFactory: ({ options }) => {
        queries++;
        const config = options?.mcpServers?.["custom-tools"] as {
          instance: { connect(transport: unknown): Promise<void> };
        };
        return {
          async *[Symbol.asyncIterator]() {
            const client = new Client({ name: "http-reuse-test", version: "1" });
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
            await Promise.all([
              config.instance.connect(serverTransport),
              client.connect(clientTransport),
            ]);
            try {
              for (const n of [1, 2]) {
                const input = { n, options: { left: "a", right: "b" } };
                const result = client.callTool({
                  name: "lookup",
                  arguments: input,
                  _meta: { "claudecode/toolUseId": `sdk-${n}` },
                });
                yield* [
                  {
                    type: "stream_event",
                    event: { type: "message_start", message: { usage: {} } },
                  },
                  {
                    type: "stream_event",
                    event: {
                      type: "content_block_start",
                      index: 0,
                      content_block: {
                        type: "tool_use",
                        id: `sdk-${n}`,
                        name: "mcp__custom-tools__lookup",
                        input: {},
                        caller: { type: "direct" },
                      },
                    },
                  },
                  {
                    type: "stream_event",
                    event: {
                      type: "content_block_delta",
                      index: 0,
                      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
                    },
                  },
                  { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
                  { type: "stream_event", event: { type: "message_stop" } },
                ] as unknown as SDKMessage[];
                delivered.push((await result).content);
              }
              yield* [
                { type: "stream_event", event: { type: "message_start", message: { usage: {} } } },
                {
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "Both results received" },
                  },
                },
                { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
                {
                  type: "stream_event",
                  event: { type: "message_delta", delta: { stop_reason: "end_turn" } },
                },
                { type: "stream_event", event: { type: "message_stop" } },
                {
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  modelUsage: {},
                  usage: {
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                  },
                },
              ] as unknown as SDKMessage[];
              await closed.promise;
            } finally {
              await client.close();
            }
          },
          initializationResult: async () => ({}),
          setMcpServers: async () => ({
            added: [] as string[],
            removed: [] as string[],
            errors: {},
          }),
          setModel: async () => {},
          interrupt: async () => ({}),
          close: () => closed.resolve(),
        } as unknown as Query;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const history: MessageParam[] = [{ role: "user", content: "go" }];
    const post = async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(body(A, history)),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return response.text();
    };
    try {
      assert.match(await post(), /"caller":\{"type":"direct"\}/);
      for (const n of [1, 2]) {
        history.push(
          {
            content: [
              {
                input: { options: { right: "b", left: "a" }, n },
                name: "lookup",
                id: `client-${n}`,
                type: "tool_use",
              },
            ],
            role: "assistant",
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `client-${n}`, content: `result ${n}` }],
          },
        );
        const output = await post();
        assert.match(output, n === 1 ? /"id":"sdk-2"/ : /Both results received/);
      }
      assert.deepEqual(delivered, [
        [{ type: "text", text: "result 1" }],
        [{ type: "text", text: "result 2" }],
      ]);
      assert.equal(queries, 1);
      const requests = logs.filter((record) => record.event === "request_complete");
      assert.deepEqual(
        requests.map((record) => record.sync),
        ["first", "compatible", "compatible"],
      );
      assert.deepEqual(
        requests.map((record) => record.coldReplay),
        [false, false, false],
      );
      const executions = requests.map(
        (record) => record.executions as Array<{ event: string; queryId: string }>,
      );
      const queryId = executions[0].find((event) => event.event === "query_created")?.queryId;
      assert.ok(queryId);
      for (const continuation of executions.slice(1)) {
        assert.equal(
          continuation.find((event) => event.event === "tool_result_continuation")?.queryId,
          queryId,
        );
      }
    } finally {
      closed.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rebuilds when semantic history values change", async () => {
    const variants = [
      {
        label: "unchanged control",
        edit: (_history: Array<Record<string, unknown>>) => {},
      },
      {
        label: "argument value",
        edit: (history: Array<Record<string, unknown>>) => {
          const assistant = history[1].content as Array<Record<string, unknown>>;
          assistant[0].input = {
            n: 9,
            options: {
              é: 1,
              "e\u0301": 2,
              order: ["first", "second"],
              exact: true,
              caller: "input-value",
            },
          };
        },
      },
      {
        label: "array order",
        edit: (history: Array<Record<string, unknown>>) => {
          const assistant = history[1].content as Array<Record<string, unknown>>;
          assistant[0].input = {
            n: 1,
            options: {
              é: 1,
              "e\u0301": 2,
              order: ["second", "first"],
              exact: true,
              caller: "input-value",
            },
          };
        },
      },
      {
        label: "input field named caller",
        edit: (history: Array<Record<string, unknown>>) => {
          const assistant = history[1].content as Array<Record<string, unknown>>;
          assistant[0].input = {
            n: 1,
            options: {
              é: 1,
              "e\u0301": 2,
              order: ["first", "second"],
              exact: true,
              caller: "edited",
            },
          };
        },
      },
      {
        label: "non-direct tool caller",
        edit: (history: Array<Record<string, unknown>>) => {
          const assistant = history[1].content as Array<Record<string, unknown>>;
          assistant[0].caller = { type: "delegate" };
        },
      },
      {
        label: "direct tool caller with an unknown field",
        edit: (history: Array<Record<string, unknown>>) => {
          const assistant = history[1].content as Array<Record<string, unknown>>;
          assistant[0].caller = { type: "direct", future: true };
        },
      },
      {
        label: "edited message",
        edit: (history: Array<Record<string, unknown>>) => {
          history[0].content = "edited";
        },
      },
    ];

    for (const [index, variant] of variants.entries()) {
      const thread = `T-${String(index + 3).repeat(8)}-1111-4111-8111-111111111111`;
      const app = await harness();
      try {
        await (await app.post(body(thread))).text();
        const history: Array<Record<string, unknown>> = [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "client-a",
                name: "lookup",
                input: {
                  n: 1,
                  options: {
                    é: 1,
                    "e\u0301": 2,
                    order: ["first", "second"],
                    exact: true,
                    caller: "input-value",
                  },
                },
              },
              { type: "tool_use", id: "client-b", name: "lookup", input: { n: 2 } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "client-a", content: "one" },
              { type: "tool_result", tool_use_id: "client-b", content: "two" },
            ],
          },
        ];
        variant.edit(history);
        await (await app.post(body(thread, history))).text();
        const unchanged = variant.label === "unchanged control";
        assert.equal(app.logs[1].sync, unchanged ? "compatible" : "rebuild", variant.label);
        assert.equal(
          app.logs[1].reason,
          unchanged ? "compatible" : "history_diverged",
          variant.label,
        );
        assert.equal(app.logs[1].outcome, "success", variant.label);
      } finally {
        await app.close();
      }
    }
  });

  it("strips cache controls and explicitly replays cold tool-result history", async () => {
    const app = await harness();
    try {
      const history = [
        { role: "user", content: "go", cache_control: { type: "ephemeral" } },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "client",
              name: "lookup",
              input: { n: 1, nested: { cache_control: "keep-input" } },
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "client",
              content: [
                {
                  type: "text",
                  text: "ok",
                  cache_control: { type: "ephemeral" },
                },
              ],
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ];
      const text = await (await app.post(body(A, history))).text();
      assert.match(text, /signature_delta/);
      const sent = JSON.stringify(app.requests.get(A)?.[0]?.messages);
      assert.match(sent, /keep-input/);
      assert.equal((sent.match(/cache_control/g) ?? []).length, 1);
    } finally {
      await app.close();
    }
  });

  it("rejects empty and role-invalid message histories", async () => {
    const app = await harness();
    try {
      for (const messages of [
        [],
        [{ role: "user", content: "" }],
        [{ role: "user", content: [] }],
        [{ role: "assistant", content: [{ type: "tool_result", tool_use_id: "x", content: "x" }] }],
        [{ role: "user", content: [{ type: "tool_use", id: "x", name: "lookup", input: {} }] }],
      ])
        assert.equal((await app.post(body(A, messages))).status, 400);
    } finally {
      await app.close();
    }
  });

  it("rejects non-object tool schemas before allocating a runtime", async () => {
    const app = await harness();
    try {
      for (const input_schema of [{ properties: {} }, { type: "array", items: {} }]) {
        const response = await app.post({
          ...body(A),
          tools: [{ name: "lookup", input_schema }],
        });
        assert.equal(response.status, 400);
      }
      assert.equal(app.requests.size, 0);
    } finally {
      await app.close();
    }
  });

  it("validates JSON, markers, model, results, and tool_choice none over HTTP", async () => {
    const app = await harness();
    try {
      assert.equal((await app.rawPost("{")).status, 400);
      assert.equal((await app.post({ ...body(A), model: "wrong" })).status, 400);
      assert.equal((await app.post({ ...body(A), model: "/claude-haiku-4-5" })).status, 400);
      assert.equal((await app.post({ ...body(A), model: "claude-haiku-latest" })).status, 400);
      assert.equal((await app.post({ ...body(A), temperature: 0 })).status, 400);
      assert.equal(
        (
          await app.post({
            ...body(A),
            system: [
              { type: "text", text: `Amp Thread URL: https://ampcode.com/threads/${A}` },
              { type: "text", text: `Amp Thread URL: https://ampcode.com/threads/${B}` },
            ],
          })
        ).status,
        400,
      );
      for (const content of [
        [{ type: "tool_result", tool_use_id: "missing", content: "x" }],
        [
          { type: "tool_result", tool_use_id: "x", content: "one" },
          { type: "tool_result", tool_use_id: "x", content: "two" },
        ],
      ]) {
        const messages = [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "x", name: "lookup", input: {} }],
          },
          { role: "user", content },
        ];
        assert.equal((await app.post(body(A, messages))).status, 400);
      }
      assert.equal(
        (
          await app.post(
            body(A, [
              { role: "user", content: "go" },
              {
                role: "assistant",
                content: [
                  { type: "tool_use", id: "x", name: "lookup", input: {} },
                  { type: "tool_use", id: "y", name: "lookup", input: {} },
                ],
              },
              {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "x", content: "one" }],
              },
            ]),
          )
        ).status,
        400,
      );
      const none = await app.post({ ...body(B), tool_choice: { type: "none" } });
      await none.text();
      assert.deepEqual(app.requests.get(B)?.[0]?.tools, []);
      assert.equal(app.requests.get(B)?.[0]?.model, "claude-haiku-4-5");
    } finally {
      await app.close();
    }
  });

  it("normalizes requester models independently", async () => {
    const app = await harness();
    try {
      const first = await app.post({ ...body(A), model: "claude-opus-4-6" });
      assert.equal(first.status, 200);
      await first.text();
      const other = await app.post({ ...body(B), model: "vendor/claude-haiku-4-5" });
      assert.equal(other.status, 200);
      await other.text();
      const switched = await app.post({ ...body(A), model: "claude-sonnet-5" });
      assert.equal(switched.status, 200);
      await switched.text();
      assert.deepEqual(
        app.requests.get(A)?.map((request) => request.model),
        ["claude-opus-4-6", "claude-sonnet-5"],
      );
      assert.deepEqual(
        app.requests.get(B)?.map((request) => request.model),
        ["claude-haiku-4-5"],
      );
      assert.ok(app.rebuilds.get(A)?.includes("HTTP history diverged"));
    } finally {
      await app.close();
    }
  });

  it("snapshots aliases with exact-row precedence, unique families, and duplicate deduplication", async () => {
    const supportedModels: ModelInfo[] = [
      {
        value: "opus",
        resolvedModel: "claude-opus-4-20250514",
        displayName: "Opus",
        description: "",
      },
      {
        value: "claude-opus-5-20260901",
        displayName: "Newer Opus",
        description: "",
      },
      {
        value: "claude-opus-6-20270901",
        displayName: "Newest Opus",
        description: "",
      },
      {
        value: "claude-fable-5-20260901",
        displayName: "Fable",
        description: "",
      },
      {
        value: "fable-preview",
        resolvedModel: "claude-fable-5-20260901",
        displayName: "Duplicate Fable",
        description: "",
      },
    ];
    const app = await harness(supportedModels);
    supportedModels[0].resolvedModel = "claude-opus-9-20991231";
    supportedModels[3].value = "claude-fable-9-20991231";
    try {
      const opus = await app.post({ ...body(A), model: "opus" });
      const opusSse = await opus.text();
      assert.equal(opus.status, 200);
      assert.match(opusSse, new RegExp(`"model":"${SERVED_MODEL}"`));

      const fable = await app.post({ ...body(B), model: "anthropic/fable" });
      const fableSse = await fable.text();
      assert.equal(fable.status, 200);
      assert.match(fableSse, new RegExp(`"model":"${SERVED_MODEL}"`));

      const explicit = await app.post({ ...body(A), model: "vendor/claude-haiku-9-20991231" });
      const explicitSse = await explicit.text();
      assert.equal(explicit.status, 200);
      assert.match(explicitSse, new RegExp(`"model":"${SERVED_MODEL}"`));
      assert.deepEqual(
        app.requests.get(A)?.map((request) => request.model),
        ["claude-opus-4-20250514", "claude-haiku-9-20991231"],
      );
      assert.deepEqual(
        app.requests.get(B)?.map((request) => request.model),
        ["claude-fable-5-20260901"],
      );
    } finally {
      await app.close();
    }
  });

  it("resolves every family the SDK catalog reports, including unlisted ones", async () => {
    const app = await harness([
      {
        value: "default",
        resolvedModel: "claude-opus-5-5",
        displayName: "Default",
        description: "",
      },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5-5",
        displayName: "Sonnet",
        description: "",
      },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "" },
      { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "" },
      { value: "claude-lyric-1", displayName: "Lyric", description: "" },
    ]);
    try {
      for (const model of ["haiku", "anthropic/haiku", "sonnet", "doppelclaude/lyric"]) {
        const response = await app.post({ ...body(A), model });
        assert.equal(response.status, 200);
        await response.text();
      }
      assert.deepEqual(
        app.requests.get(A)?.map((request) => request.model),
        ["claude-haiku-5-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-lyric-1"],
      );
      const notFamily = await app.post({ ...body(B), model: "default" });
      assert.equal(notFamily.status, 400);
      assert.match(await notFamily.text(), /model alias default is unavailable/);
      const prefixed = await app.post({ ...body(B), model: "claude-haiku" });
      assert.equal(prefixed.status, 400);
      assert.match(await prefixed.text(), /model must be a stable Claude model ID/);
    } finally {
      await app.close();
    }
  });

  it("rejects absent and ambiguous aliases without choosing the first candidate", async () => {
    const app = await harness([
      {
        value: "fable",
        resolvedModel: "fable",
        displayName: "Invalid Fable",
        description: "",
      },
      {
        value: "claude-fable-4-20250514",
        displayName: "Fable 4",
        description: "",
      },
      {
        value: "fable-preview",
        resolvedModel: "claude-fable-5-20260901",
        displayName: "Fable 5",
        description: "",
      },
    ]);
    try {
      for (const model of ["opus", "provider/fable", "provider/sonnet"]) {
        const response = await app.post({ ...body(A), model });
        assert.equal(response.status, 400);
        assert.match(
          await response.text(),
          new RegExp(`model alias ${model.split("/").at(-1)} is unavailable`),
        );
      }
      const explicit = await app.post({
        ...body(A),
        model: "provider/claude-opus-4-20250514",
      });
      assert.equal(explicit.status, 200);
      assert.match(await explicit.text(), new RegExp(`"model":"${SERVED_MODEL}"`));
      assert.equal(app.requests.get(A)?.[0]?.model, "claude-opus-4-20250514");
    } finally {
      await app.close();
    }
  });

  it("passes image payloads larger than 2 MiB intact to the runtime", async () => {
    const app = await harness();
    const image = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/jpeg",
        data: Buffer.alloc(2 * 1024 * 1024, 173).toString("base64"),
      },
    };
    const messages = [
      { role: "user", content: [{ type: "text", text: "Describe this image" }, image] },
    ];
    try {
      const response = await app.post(body(A, messages));
      assert.equal(response.status, 200);
      await response.text();
      assert.deepEqual(app.requests.get(A)?.[0].messages, messages);
      assert.doesNotMatch(JSON.stringify(app.logs), /ra2tra2t/);
    } finally {
      await app.close();
    }
  });

  it("resizes oversized attachment and tool-result images without breaking history reuse", async () => {
    const pixels = Buffer.alloc(2400 * 700 * 3);
    for (let y = 0; y < 700; y++)
      for (let x = 0; x < 2400; x++) pixels[(y * 2400 + x) * 3 + (x < 800 ? 0 : 2)] = 255;
    const png = await sharp(pixels, { raw: { width: 2400, height: 700, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
    };
    assert.ok(png.length < 5 * 1024 * 1024);
    assert.ok(image.source.data.length > 5 * 1024 * 1024);
    const boundary = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(5 * 1024 * 1024) },
    };
    const document = { type: "document", source: { type: "content", content: [image] } };
    const history = [
      { role: "user", content: [image, document] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "client", name: "lookup", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "client", content: [image, boundary] }],
      },
    ];
    const app = await harness();
    try {
      const response = await app.post(body(A, history));
      assert.equal(response.status, 200);
      await response.text();
      const sent = app.requests.get(A)?.[0].messages;
      assert.ok(sent && Array.isArray(sent[0].content));
      const prepared = sent[0].content[0];
      assert.ok(prepared.type === "image" && prepared.source.type === "base64");
      assert.deepEqual(sent[0].content[1], {
        type: "document",
        source: { type: "content", content: [prepared] },
      });
      assert.equal(prepared.source.media_type, "image/webp");
      assert.ok(prepared.source.data.length <= 5 * 1024 * 1024);
      const decoded = sharp(Buffer.from(prepared.source.data, "base64"));
      const metadata = await decoded.metadata();
      assert.equal(metadata.width, 2000);
      assert.equal(metadata.height, 583);
      const red = await decoded
        .clone()
        .extract({ left: 100, top: 100, width: 1, height: 1 })
        .raw()
        .toBuffer();
      const blue = await decoded
        .clone()
        .extract({ left: 1800, top: 100, width: 1, height: 1 })
        .raw()
        .toBuffer();
      assert.ok(red[0] > 240 && red[2] < 15);
      assert.ok(blue[2] > 240 && blue[0] < 15);
      assert.ok(Array.isArray(sent[2].content));
      const result = sent[2].content[0];
      assert.ok(result.type === "tool_result" && Array.isArray(result.content));
      assert.deepEqual(result.content, [prepared, boundary]);
      assert.ok(image.source.data.length > 5 * 1024 * 1024);
      const continued = await app.post(
        body(A, [
          ...history,
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "why", signature: "signed" },
              { type: "text", text: "done" },
            ],
          },
          { role: "user", content: "continue" },
        ]),
      );
      assert.equal(continued.status, 200);
      await continued.text();
      assert.equal(app.logs[0].resizedImages, 3);
      assert.equal(app.logs[1].resizedImages, 3);
      assert.equal(app.logs[1].historyDiverged, false);
      assert.equal(app.logs[1].sync, "compatible");
      assert.deepEqual(app.requests.get(A)?.[1].messages.slice(0, 3), sent);
      const strict = await app.post(
        body(A, [
          { role: "user", content: [{ ...image, transformations: { oversized_image: "error" } }] },
        ]),
      );
      assert.equal(strict.status, 400);
      assert.match(await strict.text(), /transformations\.oversized_image is error/);
    } finally {
      await app.close();
    }
  });

  it("enforces body and runtime capacity limits", async () => {
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      maxBodyBytes: 2_000,
      maxRuntimes: 1,
      createRuntime: () => fakeRuntime([]) as never,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const post = (value: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(value),
      });
    try {
      assert.equal((await post({ padding: "x".repeat(3_000) })).status, 413);
      // Invalid requests do not consume runtime capacity.
      assert.equal((await post({ ...body(A), stream: false })).status, 400);
      const empty = body(A, [{ role: "user", content: "" }]);
      const content = "x".repeat(2_000 - Buffer.byteLength(JSON.stringify(empty)));
      const exact = body(A, [{ role: "user", content }]);
      assert.equal(Buffer.byteLength(JSON.stringify(exact)), 2_000);
      const first = await post(exact);
      assert.equal(first.status, 200);
      await first.text();
      assert.equal((await post(body(A, [{ role: "user", content: `${content}x` }]))).status, 413);
      // Capacity pressure evicts the least-recently-used idle runtime.
      assert.equal((await post(body(B))).status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates simultaneous threads, serves an overlapping same-thread request, and rebuilds after abort", async () => {
    const entered = deferred();
    const release = deferred();
    const interrupted = deferred();
    const rebuilds = new Map<string, string[]>();
    const runtimes = new Map<string, object[]>();
    const turns = new Map<string, number>();
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      createRuntime(id) {
        const identity = {};
        runtimes.set(id, [...(runtimes.get(id) ?? []), identity]);
        const marked = rebuilds.get(id) ?? [];
        rebuilds.set(id, marked);
        return {
          ...fakeRuntime([], marked),
          turn(request: RuntimeRequest) {
            turns.set(id, (turns.get(id) ?? 0) + 1);
            if (id === A && turns.get(id) === 1) {
              request.signal?.addEventListener("abort", interrupted.resolve, { once: true });
              return (async function* () {
                yield {
                  type: "message_start",
                  message: { ...message([]), content: [] },
                } as CoreResponseEvent;
                entered.resolve();
                await release.promise;
                yield* native([{ type: "text", text: "A literal", citations: null }]);
              })();
            }
            return native([
              { type: "text", text: id === A ? "A next" : "B literal", citations: null },
            ]);
          },
        } as never;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/v1/messages`;
    const post = (value: unknown, signal?: AbortSignal) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(value),
        signal,
      });
    try {
      const firstA = new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
        const outgoing = httpRequest(
          url,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": KEY },
          },
          resolve,
        );
        outgoing.on("error", reject);
        outgoing.end(JSON.stringify(body(A)));
      });
      await entered.promise;
      const firstResponse = await firstA;
      const overlapping = await post(body(A));
      assert.equal(overlapping.status, 200);
      assert.match(await overlapping.text(), /A next/);
      assert.equal(runtimes.get(A)?.length, 2);
      const bText = await (await post(body(B))).text();
      assert.match(bText, /B literal/);
      assert.equal(runtimes.get(B)?.length, 1);
      const closed = once(firstResponse.socket, "close");
      firstResponse.socket.destroy();
      await closed;
      await interrupted.promise;
      release.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = await post(body(A));
      assert.match(await next.text(), /A next/);
      assert.equal(runtimes.get(A)?.length, 2);
      assert.ok(
        rebuilds.get(A)?.some((reason) => reason.includes("previous request failed")),
        JSON.stringify(rebuilds.get(A)),
      );
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not emit a successful terminal stop after a native stream error", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      log: (record) => logs.push(record),
      createRuntime: () =>
        ({
          ...fakeRuntime([]),
          turn: () =>
            (async function* (): AsyncIterable<CoreResponseEvent> {
              yield {
                type: "message_start",
                message: { ...message([]), content: [] },
              };
              yield { type: "message_stop" };
              yield {
                type: "terminal_error",
                reason: "error",
                message: "native boom",
                response: {
                  commandId: "c",
                  id: "r",
                  requestedModel: "claude-haiku-4-5",
                  message: message([]),
                  attempts: [],
                  lifecycle: "failed",
                  error: { reason: "error", message: "native boom" },
                },
              };
            })(),
        }) as never,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(body(A)),
      });
      const text = await response.text();
      assert.match(text, /event: error/);
      assert.match(text, /native boom/);
      assert.doesNotMatch(text, /event: message_stop/);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, "error");
      assert.equal(logs[0].stage, "execution");
      assert.equal(logs[0].httpStatus, 200);
      assert.equal(logs[0].errorCategory, "sdk_stream");
      assert.doesNotMatch(JSON.stringify(logs), /native boom|test-key/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("records what a reply used after its client disconnects", async () => {
    const app = await harness([], {
      createRuntime: () =>
        ({
          ...fakeRuntime([]),
          async *turn(request: RuntimeRequest): AsyncIterable<CoreResponseEvent> {
            const value = { ...message([]), model: "claude-opus-5" };
            yield { type: "message_start", message: value };
            await new Promise((resolve) => request.signal?.addEventListener("abort", resolve));
            yield {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "late", citations: null },
            };
            yield {
              type: "terminal_error",
              reason: "aborted",
              message: "Operation aborted",
              response: {
                commandId: "c",
                id: "r",
                requestedModel: "claude-opus-5",
                message: value,
                attempts: [{ model: "claude-opus-5", stopReason: null, usage: value.usage }],
                lifecycle: "failed",
                error: { reason: "aborted", message: "Operation aborted" },
              },
            };
          },
        }) as never,
    });
    try {
      const response = await app.post(body(A));
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      while (!app.logs.some((record) => record.event === "request_complete"))
        await new Promise((resolve) => setTimeout(resolve, 5));
      const record = app.logs.find((entry) => entry.event === "request_complete");
      assert.equal(record?.outcome, "disconnect");
      assert.deepEqual(record?.attempts, [
        {
          model: "claude-opus-5",
          stopReason: null,
          usage: { input: 11, cache_read: 5, cache_creation: 3, output: 7 },
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("forces rebuilds for edited history and opens a runtime for a changed request signature", async () => {
    const app = await harness();
    try {
      await (await app.post(body(A))).text();
      await (
        await app.post(
          body(A, [
            { role: "user", content: "edited" },
            { role: "assistant", content: [{ type: "text", text: "old" }] },
            { role: "user", content: "next" },
          ]),
        )
      ).text();
      assert.match(app.rebuilds.get(A)?.[0] ?? "", /history diverged/);
      assert.equal(app.logs.at(-1)?.lane, "reused");
      assert.equal(app.logs.at(-1)?.threadRuntimes, 1);
      const continued = body(A, [
        { role: "user", content: "edited" },
        { role: "assistant", content: [{ type: "text", text: "old" }] },
        { role: "user", content: "next" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "served-a",
              name: "lookup",
              input: {
                n: 1,
                options: {
                  é: 1,
                  "e\u0301": 2,
                  order: ["first", "second"],
                  exact: true,
                  caller: "input-value",
                },
              },
            },
            { type: "tool_use", id: "served-b", name: "lookup", input: { n: 2 } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "served-a", content: "one" },
            { type: "tool_result", tool_use_id: "served-b", content: "two" },
          ],
        },
      ]);
      // A new output ceiling is a sampling parameter, not a configuration change: Amp's
      // compaction summary lowers it, and the compacted thread raises it back.
      await (await app.post({ ...continued, max_tokens: 101 })).text();
      assert.equal(app.rebuilds.get(A)?.length, 1);
      assert.equal(app.logs.at(-1)?.reason, "compatible");
      assert.equal(app.requests.get(A)?.at(-1)?.maxTokens, 101);
      await (
        await app.post({
          ...continued,
          messages: [
            ...continued.messages,
            { role: "assistant", content: [{ type: "text", text: "done" }] },
            { role: "user", content: "once more" },
          ],
          output_config: { effort: "high" },
        })
      ).text();
      assert.ok(!app.rebuilds.get(A)?.some((reason) => reason.includes("settings changed")));
      assert.equal(app.logs.at(-1)?.lane, "opened");
      assert.equal(app.logs.at(-1)?.threadRuntimes, 2);
      assert.deepEqual(app.logs.at(-1)?.changedConfigurationFields, ["effort"]);
    } finally {
      await app.close();
    }
  });

  it("identifies changed configuration fields without logging their values", async () => {
    const cases: Array<{ field: string; update: Record<string, unknown> }> = [
      { field: "model", update: { model: "claude-opus-5" } },
      { field: "prompt", update: { system: `${body(A).system}\nprivate-prompt-change` } },
      {
        field: "tools",
        update: { tools: [{ ...body(A).tools[0], description: "private-tool-change" }] },
      },
      { field: "toolChoice", update: { tool_choice: { type: "auto" } } },
      { field: "effort", update: { output_config: { effort: "high" } } },
      { field: "thinking", update: { thinking: { type: "enabled", budget_tokens: 4000 } } },
    ];
    for (const { field, update } of cases) {
      const app = await harness();
      try {
        for (const request of [body(A), { ...body(A), ...update }, { ...body(A), ...update }]) {
          const response = await app.post(request);
          assert.equal(response.status, 200);
          await response.text();
        }
        assert.equal(app.logs[0].changedConfigurationFields, null);
        assert.deepEqual(app.logs[1].changedConfigurationFields, [field]);
        assert.deepEqual(app.logs[2].changedConfigurationFields, []);
        const hashes = app.logs[1].configurationFields as Record<string, string>;
        assert.equal(Object.keys(hashes).length, 6);
        assert.equal("maxTokens" in hashes, false);
        assert.ok(Object.values(hashes).every((hash) => /^[a-f0-9]{16}$/u.test(hash)));
        assert.doesNotMatch(JSON.stringify(app.logs), /private-prompt-change|private-tool-change/);
      } finally {
        await app.close();
      }
    }
  });

  it("keeps main and Oracle on separate warm runtimes without conflating cache reads", async () => {
    const logs: Array<Record<string, unknown>> = [];
    let spawns = 0;
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [
        { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus", description: "" },
      ],
      log: (record) => logs.push(record),
      queryFactory: ({ prompt, options }) => {
        spawns++;
        return {
          async *[Symbol.asyncIterator]() {
            for await (const _ of prompt) {
              yield* [
                { type: "system", subtype: "init", session_id: options?.resume ?? "cc-test" },
                {
                  type: "stream_event",
                  event: {
                    type: "message_start",
                    message: {
                      model: options?.model,
                      usage: {
                        input_tokens: 2,
                        cache_read_input_tokens: 17000,
                        cache_creation_input_tokens: 0,
                      },
                    },
                  },
                },
                {
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                },
                {
                  type: "stream_event",
                  event: {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "ok" },
                  },
                },
                { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
                {
                  type: "stream_event",
                  event: {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: { output_tokens: 9 },
                  },
                },
                { type: "stream_event", event: { type: "message_stop" } },
                {
                  type: "result",
                  usage: {
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                  },
                  subtype: "success",
                  result: "ok",
                  is_error: false,
                  modelUsage: {},
                  credential_expires_at: "2026-12-01T00:00:00.000Z",
                },
              ] as unknown as SDKMessage[];
            }
          },
          initializationResult: async () => ({}),
          setMcpServers: async () => ({
            added: [] as string[],
            removed: [] as string[],
            errors: {},
          }),
          setModel: async () => {},
          interrupt: async () => ({}),
          close: () => {},
        } as unknown as Query;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const main = { ...body(A), model: "doppelclaude/opus" };
    const history = [
      ...main.messages,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "private-main-followup" },
    ];
    try {
      for (const request of [
        main,
        { ...main, messages: history },
        {
          ...main,
          model: "claude-fable-5-1",
          system: `${main.system}\nprivate-oracle-instructions`,
          messages: [{ role: "user", content: "private-oracle-question" }],
        },
        {
          ...main,
          messages: [
            ...history,
            { role: "assistant", content: [{ type: "text", text: "ok" }] },
            { role: "user", content: "private-return" },
          ],
        },
      ]) {
        const response: Response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": KEY },
          body: JSON.stringify(request),
        });
        assert.equal(response.status, 200);
        assert.match(await response.text(), /ok/);
      }
      const completed = logs.filter((record) => record.event === "request_complete");
      assert.equal(completed.length, 4);
      assert.equal(spawns, 2);
      assert.deepEqual(
        completed.map((record) => record.reason),
        ["first_request", "compatible", "first_request", "compatible"],
      );
      assert.deepEqual(
        completed.map((record) => record.lane),
        ["opened", "continued", "opened", "continued"],
      );
      assert.equal(new Set(completed.map((record) => record.runtimeId)).size, 2);
      assert.equal(completed[3].runtimeId, completed[0].runtimeId);
      assert.notEqual(completed[2].runtimeId, completed[0].runtimeId);
      assert.equal(new Set(completed.map((record) => record.requestId)).size, 4);
      const executions = completed.map(
        (record) => record.executions as Array<{ event: string; queryId: string }>,
      );
      assert.deepEqual(
        executions.map((events) =>
          events.filter((event) => event.event !== "sdk_result").map((event) => event.event),
        ),
        [["query_created"], ["query_reused"], ["query_created"], ["query_reused"]],
      );
      assert.equal(executions[0][0].queryId, executions[1][0].queryId);
      assert.notEqual(executions[1][0].queryId, executions[2][0].queryId);
      assert.equal(executions[3][0].queryId, executions[0][0].queryId);
      assert.equal(completed[0].configurationFingerprint, completed[3].configurationFingerprint);
      // The Oracle's new lane reports how it differs from main; main, continuing its own lane
      // afterward, reports no change instead of the difference between the two lanes.
      assert.equal(
        completed[2].previousConfigurationFingerprint,
        completed[1].configurationFingerprint,
      );
      assert.ok((completed[2].changedConfigurationFields as string[]).length > 0);
      assert.equal(
        completed[3].previousConfigurationFingerprint,
        completed[0].configurationFingerprint,
      );
      assert.deepEqual(completed[3].changedConfigurationFields, []);
      assert.equal(completed[0].requestedModel, "opus");
      assert.equal(completed[0].resolvedModel, "claude-opus-5");
      assert.equal(completed[2].servedModel, "claude-fable-5-1");
      for (const record of completed) {
        assert.deepEqual(record.usage, {
          input: 2,
          cache_read: 17000,
          cache_creation: 0,
          output: 9,
        });
        const results = (record.executions as Array<Record<string, unknown>>).filter(
          (execution) => execution.event === "sdk_result",
        );
        assert.deepEqual(
          results.map((execution) => execution.credentialExpiresAt),
          ["2026-12-01T00:00:00.000Z"],
        );
      }
      assert.doesNotMatch(JSON.stringify(logs), /private-|test-key|\bgo\b/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.ok(
      logs.some(
        (record) => record.event === "runtime_close" && record.reason === "HTTP server shutdown",
      ),
    );
  });

  it("passes normalized models through the real core and switches a warm thread", async () => {
    const sdkModels: Array<string | undefined> = [];
    const logs: Array<Record<string, unknown>> = [];
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      log: (record) => logs.push(record),
      queryFactory: ({ options }) => {
        sdkModels.push(options?.model);
        const stream = [
          { type: "stream_event", event: { type: "message_start", message: { usage: {} } } },
          {
            type: "stream_event",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
          },
          {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "replayed" },
            },
          },
          { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
          {
            type: "stream_event",
            event: { type: "message_delta", delta: { stop_reason: "end_turn" } },
          },
          { type: "stream_event", event: { type: "message_stop" } },
          {
            type: "result",
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            subtype: "success",
            result: "replayed",
            is_error: false,
            modelUsage: {},
          },
        ] as unknown as SDKMessage[];
        return {
          async *[Symbol.asyncIterator]() {
            yield* stream;
          },
          initializationResult: async () => ({}),
          setMcpServers: async () => ({
            added: [] as string[],
            removed: [] as string[],
            errors: {},
          }),
          setModel: async () => {},
          interrupt: async () => ({}),
          close: () => {},
        } as unknown as Query;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const post = (value: unknown) =>
        fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": KEY },
          body: JSON.stringify(value),
        });
      const first = await post({
        ...body(A),
        model: "vendor/claude-haiku-4-5-20251001",
      });
      assert.match(await first.text(), /replayed/);
      const second = await post({
        ...body(A, [
          { role: "user", content: "go" },
          { role: "assistant", content: [{ type: "text", text: "replayed" }] },
          { role: "user", content: "next" },
        ]),
        model: "claude-opus-5",
      });
      assert.match(await second.text(), /replayed/);
      assert.deepEqual(sdkModels, ["claude-haiku-4-5-20251001", "claude-opus-5"]);
      const completed = logs.filter((record) => record.event === "request_complete");
      assert.equal(completed[0]?.sync, "first");
      assert.equal(completed[0]?.reason, "first_request");
      assert.equal(completed[1]?.reason, "compatible");
      assert.notEqual(
        completed[0]?.configurationFingerprint,
        completed[1]?.configurationFingerprint,
      );
      const firstUsage = completed[0]?.usage as Record<string, unknown> | undefined;
      assert.equal(firstUsage?.cache_read, null);
      assert.equal(firstUsage?.cache_creation, null);
      assert.equal(completed[0]?.servedModel, null);
      assert.match(JSON.stringify(completed), /query_created/);
      assert.doesNotMatch(JSON.stringify(completed), /\bgo\b|test-key/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not replay a dead core query for an anonymous request", async () => {
    let spawns = 0;
    const server = createHttpServer({
      apiKey: KEY,
      supportedModels: [],
      queryFactory: () => {
        spawns += 1;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error("Query closed before response received");
              },
            };
          },
          initializationResult: async () => ({}),
          setMcpServers: async () => ({
            added: [] as string[],
            removed: [] as string[],
            errors: {},
          }),
          setModel: async () => {},
          interrupt: async () => ({}),
          close: () => {},
        } as unknown as Query;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 100,
          stream: true,
          messages: [{ role: "user", content: "title" }],
        }),
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /event: error/);
      assert.equal(spawns, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

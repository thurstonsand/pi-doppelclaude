/**
 * When Claude refuses a reply, Claude Code retries it inside the same turn, so one HTTP response
 * carries several API messages. Each numbers its blocks from 0, as the API does, and the client
 * must still receive one well-formed message. The event order in `refused` and `served` was observed
 * from Claude Code 2.1.353 against a local API that refused the first model.
 *
 * Replies are read with Anthropic's own client, because what it makes of the stream is the contract.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  ContentBlockParam,
  MessageParam,
} from "@anthropic-ai/sdk/resources/messages/messages";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHttpServer } from "http-doppelclaude";

const KEY = "test-key";
const THREAD = "T-11111111-1111-4111-8111-111111111111";

type Block =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; json: string; cutOff?: boolean };

function apiMessage(
  model: string,
  blocks: Block[],
  stop: string,
  usage: { read: number; output: number },
): SDKMessage[] {
  const events: unknown[] = [
    {
      type: "message_start",
      message: {
        model,
        usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: usage.read },
      },
    },
  ];
  for (const [index, block] of blocks.entries()) {
    if (block.type === "tool_use")
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: block.id,
            name: "mcp__custom-tools__lookup",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: block.json },
        },
      );
    else if (block.type === "text")
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    else
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: block.thinking },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: "signed" },
        },
      );
    if (!(block.type === "tool_use" && block.cutOff))
      events.push({ type: "content_block_stop", index });
  }
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: usage.output },
    },
    { type: "message_stop" },
  );
  return events.map((event) => ({ type: "stream_event", event })) as unknown as SDKMessage[];
}

const refused = (blocks: Block[]) =>
  apiMessage("claude-opus-5-6", blocks, "refusal", { read: 100, output: 5 });
const served = (blocks: Block[], stop: string) =>
  apiMessage("claude-opus-5", blocks, stop, { read: 200, output: 30 });

const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  modelUsage: {},
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  },
} as unknown as SDKMessage;

/** Each query plays the script; a tool call in a served reply waits for the client's result. */
async function serve(script: SDKMessage[][]) {
  const logs: Array<Record<string, unknown>> = [];
  const queries: Array<{ closed: boolean; interrupted: boolean; orphanedCalls: number }> = [];
  const server = createHttpServer({
    apiKey: KEY,
    supportedModels: [],
    log: (record) => logs.push(record),
    queryFactory: ({ prompt, options }) => {
      const state = { closed: false, interrupted: false, orphanedCalls: 0 };
      queries.push(state);
      let end!: () => void;
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      const config = options?.mcpServers?.["custom-tools"] as {
        instance: { connect(transport: unknown): Promise<void> };
      };
      return {
        async *[Symbol.asyncIterator]() {
          const client = new Client({ name: "refusal-test", version: "1" });
          const [near, far] = InMemoryTransport.createLinkedPair();
          await Promise.all([config.instance.connect(far), client.connect(near)]);
          const drained = (async () => {
            for await (const _ of prompt);
          })();
          try {
            yield { type: "system", subtype: "init", session_id: options?.resume ?? "cc-session" };
            for (const messages of script) {
              yield* messages;
              const call = messages
                .map((message) => (message as { event?: { content_block?: ContentBlock } }).event)
                .find((event) => event?.content_block?.type === "tool_use")?.content_block;
              if (call?.type === "tool_use")
                await Promise.race([
                  ended,
                  client.callTool({
                    name: "lookup",
                    arguments: {},
                    _meta: { "claudecode/toolUseId": call.id },
                  }),
                ]);
              if (state.closed) return;
            }
            yield RESULT;
            await Promise.race([ended, drained]);
          } finally {
            await client.close();
          }
        },
        initializationResult: async () => ({}),
        setMcpServers: async () => ({ added: [] as string[], removed: [] as string[], errors: {} }),
        setModel: async () => {},
        applyFlagSettings: async () => {},
        interrupt: async () => {
          state.interrupted = true;
          return {};
        },
        close: () => {
          // Claude Code outlives a close by two seconds and spends them calling the API, unless its
          // turn was interrupted first.
          if (!state.interrupted) state.orphanedCalls++;
          state.closed = true;
          end();
        },
      } as unknown as Query;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new Anthropic({
    apiKey: KEY,
    baseURL: `http://127.0.0.1:${address.port}`,
    maxRetries: 0,
  });
  // Some clients, OpenCode among them, run a tool as soon as its block stops.
  const ran: unknown[] = [];
  return {
    logs,
    queries,
    ran,
    send: async (messages: MessageParam[]) =>
      (
        await client.messages
          .stream({
            model: "claude-opus-5-6",
            max_tokens: 100,
            system: `x\nAmp Thread URL: https://ampcode.com/threads/${THREAD}`,
            tools: [
              {
                name: "lookup",
                description: "lookup",
                input_schema: { type: "object", properties: { n: { type: "number" } } },
              },
            ],
            messages,
          })
          .on("contentBlock", (block) => {
            if (block.type === "tool_use") ran.push(block.input);
          })
          .finalMessage()
      ).content,
    requests: () => logs.filter((record) => record.event === "request_complete"),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const go: MessageParam = { role: "user", content: "go" };
const answer = (id: string): MessageParam => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
});

describe("refused replies over HTTP", () => {
  it("delivers the retry whole after a refused reply streamed blocks, and stays on its query", async () => {
    const app = await serve([
      [
        ...refused([
          { type: "thinking", thinking: "hm" },
          { type: "text", text: "Let me" },
        ]),
        ...refused([{ type: "thinking", thinking: "hm again" }]),
        ...served(
          [
            { type: "thinking", thinking: "plan" },
            { type: "text", text: "Looking it up." },
            { type: "tool_use", id: "call-1", json: '{"n":42}' },
          ],
          "tool_use",
        ),
      ],
      served([{ type: "text", text: "Found it." }], "end_turn"),
    ]);
    try {
      const content = await app.send([go]);
      assert.deepEqual(
        content.map((block) =>
          block.type === "tool_use"
            ? block.input
            : block.type === "text"
              ? block.text
              : block.type === "thinking" && block.thinking,
        ),
        ["hm", "Let me", "hm again", "plan", "Looking it up.", { n: 42 }],
      );
      assert.deepEqual(app.ran, [{ n: 42 }]);

      const next = await app.send([
        go,
        { role: "assistant", content: content as ContentBlockParam[] },
        answer("call-1"),
      ]);
      assert.deepEqual(
        next.map((block) => block.type === "text" && block.text),
        ["Found it."],
      );
      assert.equal(app.queries.length, 1);
      assert.deepEqual(
        app.requests().map((record) => record.reason),
        ["first_request", "compatible"],
      );
      assert.deepEqual(app.requests()[0].attempts, [
        {
          model: "claude-opus-5-6",
          stopReason: "refusal",
          usage: { input: 2, cache_read: 100, cache_creation: null, output: 5 },
        },
        {
          model: "claude-opus-5-6",
          stopReason: "refusal",
          usage: { input: 2, cache_read: 100, cache_creation: null, output: 5 },
        },
        {
          model: "claude-opus-5",
          stopReason: "tool_use",
          usage: { input: 2, cache_read: 200, cache_creation: null, output: 30 },
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("returns the retry's answer as a success when it calls no tool", async () => {
    const app = await serve([
      [...refused([]), ...served([{ type: "text", text: "All done." }], "end_turn")],
    ]);
    try {
      const content = await app.send([go]);
      assert.deepEqual(
        content.map((block) => block.type === "text" && block.text),
        ["All done."],
      );
      assert.equal(app.requests()[0].outcome, "success");
    } finally {
      await app.close();
    }
  });

  it("still fails a refusal nothing retried, and records what it used", async () => {
    const app = await serve([refused([{ type: "text", text: "I" }])]);
    try {
      await assert.rejects(app.send([go]), /refused to complete the request/);
      assert.equal(app.requests()[0].outcome, "error");
      assert.deepEqual(app.requests()[0].attempts, [
        {
          model: "claude-opus-5-6",
          stopReason: "refusal",
          usage: { input: 2, cache_read: 100, cache_creation: null, output: 5 },
        },
      ]);
    } finally {
      await app.close();
    }
  });

  for (const [name, json, cutOff] of [
    ["finished", '{"n":7}', false],
    ["cut off", '{"n":', true],
  ] as const)
    it(`never hands the client a ${name} tool call from a refused reply`, async () => {
      const app = await serve([
        [
          ...refused([{ type: "tool_use", id: "refused-1", json, cutOff }]),
          ...served([{ type: "text", text: "never seen" }], "end_turn"),
        ],
      ]);
      try {
        await assert.rejects(app.send([go]), /refused this reply after starting a tool call/);
        assert.deepEqual(app.ran, []);
        assert.equal(app.queries[0].closed, true);
        assert.equal(app.requests()[0].outcome, "error");
      } finally {
        await app.close();
      }
    });
});

describe("a conversation whose history never matches", () => {
  const reply = [served([{ type: "tool_use", id: "call", json: '{"n":42}' }], "tool_use")];
  /** What a client that lost the call's input sends back. */
  const mangled = (turns: number): MessageParam[] => [
    go,
    ...Array.from({ length: turns }, (_, turn): MessageParam[] => [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: `client-${turn}`, name: "lookup", input: {} }],
      },
      answer(`client-${turn}`),
    ]).flat(),
  ];

  it("is stopped after 15 mismatched tool results, then allowed to continue", async () => {
    const app = await serve(reply);
    try {
      await app.send([go]);
      for (let turn = 1; turn <= 15; turn++) await app.send(mangled(turn));
      const spawned = app.queries.length;
      await assert.rejects(app.send(mangled(16)), (error: unknown) => {
        assert.ok(error instanceof Anthropic.APIError);
        assert.equal(error.status, 400);
        assert.match(error.message, /stopped after 15 tool results in a row/);
        return true;
      });
      assert.equal(app.queries.length, spawned);
      await app.send(mangled(16));
      assert.equal(app.queries.length, spawned + 1);
      assert.equal(
        app.queries.reduce((calls, query) => calls + query.orphanedCalls, 0),
        0,
      );
    } finally {
      await app.close();
    }
  });

  it("counts only consecutive mismatches", async () => {
    const app = await serve(reply);
    try {
      for (let turn = 1; turn <= 15; turn++) await app.send(mangled(turn));
      await app.send([{ role: "user", content: "something new" }]);
      for (let turn = 1; turn <= 15; turn++) await app.send(mangled(turn));
      assert.ok(app.requests().every((record) => record.outcome === "success"));
    } finally {
      await app.close();
    }
  });
});

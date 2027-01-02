// Runs the installed Claude Code against a local stand-in for Anthropic's API and reads the request
// it sends, so an SDK upgrade that adds its own text to the caller's prompt fails here.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { MessageCreateParams, TextBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { createBridgeRuntime } from "doppelclaude/bridge-runtime";
import { createHttpServer } from "http-doppelclaude";

type Event = { type: string; [key: string]: unknown };

const REPLY: Event[] = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-6",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: "message_stop" },
];

const callReply = (id: string): Event[] => [
  { ...REPLY[0], message: { ...(REPLY[0].message as object), id: `msg_${id}` } },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id, name: "mcp__custom-tools__look", input: {} },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: "message_stop" },
];

/** What a request says, without cache breakpoints, key order, or how a lone text block is spelled. */
function said(messages: MessageCreateParams["messages"]) {
  return messages.map(({ role, content }) => ({
    role,
    blocks: (typeof content === "string" ? [{ type: "text", text: content }] : content).map(
      (block) => {
        if (block.type === "text") return (block as TextBlockParam).text;
        return block.type === "tool_result" && "tool_use_id" in block
          ? [block.tool_use_id, block.content]
          : block.type;
      },
    ),
  }));
}

describe("the request Claude Code sends", () => {
  const requests: MessageCreateParams[] = [];
  const replies: Event[][] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (new URL(request.url ?? "/", "http://localhost").pathname !== "/v1/messages") {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of replies.shift() ?? REPLY)
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  const originalEnv = { ...process.env };
  const configDir = mkdtempSync(join(tmpdir(), "doppelclaude-prompt-"));
  const exits: Promise<unknown>[] = [];
  const runtime = createBridgeRuntime({
    queryFactory: ({ prompt, options }) =>
      query({
        prompt,
        options: {
          ...options,
          spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
            const child = spawn(command, args, {
              cwd,
              env,
              signal,
              stdio: ["pipe", "pipe", "ignore"],
            });
            exits.push(once(child, "exit"));
            return child;
          },
        },
      }),
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    for (const name of Object.keys(process.env))
      if (/^(ANTHROPIC|CLAUDE)_/.test(name)) delete process.env[name];
    process.env.ANTHROPIC_API_KEY = "unused";
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  after(async () => {
    // A turn's events end before its Claude Code does, which writes to configDir until it exits.
    await Promise.all(exits);
    process.env = originalEnv;
    server.closeAllConnections();
    server.close();
    rmSync(configDir, { recursive: true, force: true });
  });

  async function requestFor(systemPrompt: Options["systemPrompt"]): Promise<MessageCreateParams> {
    requests.length = 0;
    const events = runtime.turn({
      ephemeral: true,
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: "hello" }],
      systemPrompt,
      cwd: configDir,
      options: { settingSources: [] },
    });
    for await (const event of events) assert.notEqual(event.type, "terminal_error");
    assert.equal(requests.length, 1);
    return requests[0];
  }

  it("adds only a billing header and an identity line to the caller's prompt", async () => {
    const { system, messages } = await requestFor("CALLER PROMPT");

    const [billing, ...prompt] = (system as TextBlockParam[]).map(({ text }) => text);
    assert.match(billing, /^x-anthropic-billing-header: [^\n]*$/);
    assert.deepEqual(prompt, [
      "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
      "CALLER PROMPT",
    ]);
    // Claude Code may add messages that carry settings and no text, so this compares text alone.
    const texts = messages.flatMap(({ content }) =>
      typeof content === "string"
        ? [content]
        : content.map((block) => (block.type === "text" ? block.text : block.type)),
    );
    assert.deepEqual(texts, ["hello"]);
  });

  it("repeats a conversation word for word after a daemon restart in the middle of a turn", async () => {
    requests.length = 0;
    replies.push(callReply("toolu_1"), callReply("toolu_2"), callReply("toolu_3"));
    const stateDir = join(configDir, "http-state");
    const call = (id: string) => ({
      role: "assistant",
      content: [{ type: "tool_use", id, name: "look", input: {} }],
    });
    const image = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      },
    };
    const result = (id: string, content: unknown[], is_error = false) => ({
      type: "tool_result",
      tool_use_id: id,
      content,
      is_error,
    });
    // Each of these is something Claude Code rewrites on the way to the API.
    const long = { type: "text", text: "a long result ".repeat(10_000) };
    const failure = [
      { type: "text", text: ` failed ${"x".repeat(20_000)}` },
      { type: "text", text: "!" },
    ];
    const history = [
      { role: "user", content: [{ type: "text", text: "look at this" }, image] },
      call("toolu_1"),
      // The user typed this while the first call ran.
      {
        role: "user",
        content: [result("toolu_1", [long, image]), { type: "text", text: "and hurry" }],
      },
      call("toolu_2"),
      { role: "user", content: [result("toolu_2", failure, true)] },
      call("toolu_3"),
      { role: "user", content: [result("toolu_3", [long])] },
    ];
    async function daemon(lengths: number[], settled: () => boolean) {
      const server = createHttpServer({
        apiKey: "k",
        supportedModels: [],
        stateDir,
        log: () => {},
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      for (const length of lengths) {
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "k" },
          body: JSON.stringify({
            model: "claude-opus-5-6",
            max_tokens: 1000,
            stream: true,
            system:
              "Amp Thread URL: https://ampcode.com/threads/T-11111111-1111-4111-8111-111111111111",
            tools: [{ name: "look", description: "Look.", input_schema: { type: "object" } }],
            messages: history.slice(0, length),
          }),
        });
        assert.doesNotMatch(await response.text(), /event: error/);
      }
      for (let waited = 0; waited < 300 && !settled(); waited++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Claude Code hands over its transcript shortly after it replies; a real tool takes longer.
    await daemon([1, 3, 5], () => {
      const [saved] = existsSync(join(stateDir, "contexts"))
        ? readdirSync(join(stateDir, "contexts")).filter((name) => name.endsWith(".json"))
        : [];
      return (
        saved !== undefined &&
        readFileSync(join(stateDir, "contexts", saved), "utf8").includes("queued_command")
      );
    });
    const live = requests.at(-1);
    await daemon([7], () => true);
    await daemon([7], () => true);
    const [restarted, restartedAgain] = requests.slice(3);

    assert.ok(live);
    const before = said(live.messages);
    assert.deepEqual(said(restarted.messages).slice(0, before.length), before);
    assert.deepEqual(said(restartedAgain.messages).slice(0, before.length), before);
    assert.equal(JSON.stringify(restarted.messages).split("and hurry").length - 1, 1);
  });

  it("keeps the environment in Claude Code's own prompt", async () => {
    const request = await requestFor({ type: "preset", preset: "claude_code" });

    assert.ok(JSON.stringify(request).includes(`Primary working directory: ${configDir}`));
  });
});

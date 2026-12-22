// Runs the installed Claude Code against a local stand-in for Anthropic's API and reads the request
// it sends, so an SDK upgrade that adds its own text to the caller's prompt fails here.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { MessageCreateParams, TextBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { createBridgeRuntime } from "doppelclaude/bridge-runtime";

const REPLY: { type: string; [key: string]: unknown }[] = [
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

describe("the request Claude Code sends", () => {
  const requests: MessageCreateParams[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (new URL(request.url ?? "/", "http://localhost").pathname !== "/v1/messages") {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of REPLY)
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

  it("keeps the environment in Claude Code's own prompt", async () => {
    const request = await requestFor({ type: "preset", preset: "claude_code" });

    assert.ok(JSON.stringify(request).includes(`Primary working directory: ${configDir}`));
  });
});

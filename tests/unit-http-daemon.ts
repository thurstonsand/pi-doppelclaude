import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Message } from "@anthropic-ai/sdk/resources/messages/messages";
import type { CoreResponseEvent } from "doppelclaude/core-response";
import { createHttpServer, httpConfigFromEnvironment } from "http-doppelclaude";

const key = "test-key";
const model = "claude-haiku-4-5";
const thread = "T-11111111-1111-4111-8111-111111111111";

function requestBody(messages: unknown = [{ role: "user", content: "go" }]) {
  return {
    model,
    max_tokens: 20,
    stream: true,
    system: `Amp Thread URL: https://ampcode.com/threads/${thread}`,
    messages,
  };
}

async function* successful(): AsyncIterable<CoreResponseEvent> {
  const message = {
    id: "m",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    model,
    stop_reason: "end_turn",
    stop_sequence: null,
    container: null,
    diagnostics: null,
    stop_details: null,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  } as Message;
  yield { type: "message_start", message: { ...message, content: [] } };
  yield { type: "message_stop" };
  yield {
    type: "response",
    response: {
      commandId: "c",
      id: "r",
      requestedModel: model,
      message,
      attempts: [],
      lifecycle: "closed",
      error: null,
    },
  };
}

async function openServer(options: Parameters<typeof createHttpServer>[0]) {
  const server = createHttpServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    server,
    post: (body: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify(body),
      }),
  };
}

describe("HTTP daemon lifecycle", () => {
  it("does not allocate a runtime for a malformed history", async () => {
    let allocations = 0;
    const app = await openServer({
      apiKey: key,
      supportedModels: [],
      createRuntime() {
        allocations++;
        throw new Error("must not allocate");
      },
    });
    assert.equal((await app.post(requestBody([]))).status, 400);
    assert.equal(allocations, 0);
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
  });

  it("records each admitted request's prepared prompt, tools, and history only when asked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "doppelclaude-record-"));
    const path = join(dir, "requests.jsonl");
    const logs: Record<string, unknown>[] = [];
    const app = await openServer({
      apiKey: key,
      supportedModels: [],
      recordRequestsPath: path,
      log: (record) => logs.push(record),
      createRuntime() {
        return {
          turn: successful,
          replay: successful,
          clear: async () => {},
          designateHost: async () => {},
          markRebuild: async () => {},
        } as never;
      },
    });
    try {
      const tool = {
        name: "read",
        description: "Read a file from the workspace by its absolute path.",
        input_schema: { type: "object", properties: {} },
      };
      const sent = { ...requestBody([{ role: "user", content: "secret history" }]), tools: [tool] };
      const response = await app.post({ ...sent, model: `doppelclaude/${model}` });
      await response.text();
      assert.equal(response.status, 200);
      assert.equal((await app.post(requestBody([]))).status, 400);
      const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
      assert.equal(lines.length, 1);
      const record = JSON.parse(lines[0] as string);
      const completed = logs.find((entry) => entry.event === "request_complete");
      assert.equal(record.requestId, completed?.requestId);
      assert.equal(record.threadId, thread);
      assert.equal(record.requestedModel, model);
      assert.equal(record.resolvedModel, model);
      assert.equal(record.systemPrompt, sent.system);
      assert.deepEqual(record.tools, [tool]);
      assert.deepEqual(record.request.messages, sent.messages);
      assert.deepEqual(record.request.tools, [tool]);
      assert.ok(!JSON.stringify(logs).includes("secret history"));
    } finally {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records each distinct prompt and tool list once, under the fingerprint requests log", async () => {
    const logs: Record<string, unknown>[] = [];
    const recorded: Record<string, unknown>[] = [];
    const app = await openServer({
      apiKey: key,
      supportedModels: [],
      log: (record) => logs.push(record),
      recordPrompts: (record) => recorded.push(record),
      createRuntime() {
        return {
          turn: successful,
          replay: successful,
          clear: async () => {},
          designateHost: async () => {},
          markRebuild: async () => {},
        } as never;
      },
    });
    try {
      const tool = { name: "read", description: "Read a file.", input_schema: { type: "object" } };
      const first = { ...requestBody(), tools: [tool] };
      const changed = { ...first, system: `${first.system}\nGuidance that came and went.` };
      for (const body of [first, first, changed]) await (await app.post(body)).text();

      const completed = logs.filter((entry) => entry.event === "request_complete");
      assert.equal(completed.length, 3);
      const fields = completed.map((entry) => entry.configurationFields as Record<string, string>);
      assert.deepEqual(
        recorded.map(({ event, fingerprint }) => [event, fingerprint]),
        [
          ["prompt", fields[0].prompt],
          ["tools", fields[0].tools],
          ["prompt", fields[2].prompt],
        ],
      );
      assert.notEqual(fields[2].prompt, fields[0].prompt);
      assert.equal(recorded[0].prompt, first.system);
      assert.equal(recorded[2].prompt, changed.system);
      assert.deepEqual(recorded[1].tools, [tool]);
      assert.equal(recorded[2].requestId, completed[2].requestId);
    } finally {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
    }
  });

  it("returns from shutdown deadline when runtime clear never settles", async () => {
    const app = await openServer({
      apiKey: key,
      supportedModels: [],
      shutdownTimeoutMs: 20,
      createRuntime() {
        return {
          turn: successful,
          replay: successful,
          clear: () => new Promise<void>(() => {}),
          designateHost: async () => {},
          markRebuild: async () => {},
        } as never;
      },
    });
    assert.equal((await app.post(requestBody())).status, 200);
    const started = Date.now();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    assert.ok(Date.now() - started < 250, "shutdown callback missed its deadline");
  });

  it("joins repeated close calls without closing the native server twice", async () => {
    const app = await openServer({ apiKey: key, supportedModels: [] });
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await new Promise<void>((resolve, reject) =>
      app.server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("does not keep a process alive for the default shutdown interval after a clean close", async () => {
    const source = `
      import { createHttpServer } from "./packages/http-doppelclaude/src/server.ts";
      const server = createHttpServer({ apiKey: "x", supportedModels: [], createRuntime: () => ({ clear: async () => {} }) });
      server.listen(0, "127.0.0.1", () => server.close(() => {}));
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", source],
      {
        cwd: process.cwd(),
        stdio: "pipe",
      },
    );
    const exited = once(child, "exit");
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("child remained alive after clean shutdown")), 3_000),
    );
    const [code] = await Promise.race([exited, timeout]);
    assert.equal(code, 0);
  });

  it("parses a near-limit tag-dense prompt within a constrained heap", async () => {
    const source = `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { createHttpServer } from "./packages/http-doppelclaude/src/server.ts";
      const thread = "${thread}";
      let allocations = 0;
      let seenPrompt;
      const server = createHttpServer({
        apiKey: "${key}",
        supportedModels: [],
        createRuntime() {
          allocations += 1;
          return {
            turn(request) {
              seenPrompt = request.systemPrompt;
              throw new Error("accepted");
            },
            clear: async () => {},
            designateHost: async () => {},
            markRebuild: async () => {},
          };
        },
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const post = (system) => fetch("http://127.0.0.1:" + address.port + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "${key}" },
        body: JSON.stringify({
          model: "${model}", max_tokens: 20, stream: true, system,
          messages: [{ role: "user", content: "go" }],
        }),
      });
      const count = 600_000;
      const region = "<instructions>".repeat(count) + "x".repeat(12_000_000) + "</instructions>".repeat(count);
      const marker = "Amp Thread URL: https://ampcode.com/threads/" + thread;
      const prompt = region + "\\n" + marker;
      const accepted = await post(prompt);
      await accepted.text();
      assert.equal(allocations, 1);
      assert.equal(seenPrompt, prompt);
      const rejected = await post(region + "\\n" + marker + "\\n" + marker);
      assert.equal(rejected.status, 400);
      await rejected.text();
      assert.equal(allocations, 1);
      await new Promise((resolve) => server.close(resolve));
    `;
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=256", "--import", "tsx", "--input-type=module", "-e", source],
      { cwd: process.cwd(), stdio: "pipe" },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
  });
});

describe("HTTP daemon configuration", () => {
  const base = { DOPPELCLAUDE_HTTP_API_KEY: key };

  it("defaults to a 32 MB request cap and honors explicit overrides", async () => {
    assert.equal((await httpConfigFromEnvironment(base)).maxBodyBytes, 32_000_000);
    assert.equal(
      (await httpConfigFromEnvironment({ ...base, DOPPELCLAUDE_MAX_BODY_BYTES: "3145728" }))
        .maxBodyBytes,
      3_145_728,
    );
  });

  it("accepts zero retries", async () => {
    const parsed = await httpConfigFromEnvironment({
      ...base,
      DOPPELCLAUDE_RETRY_ATTEMPTS: "0",
    });
    assert.equal(parsed.retryAttempts, 0);
    assert.equal(parsed.host, "127.0.0.1");
    assert.equal(parsed.recordRequestsPath, undefined);
    assert.equal(parsed.logFilePath, undefined);
  });

  it("accepts IPv4 and IPv6 bind address literals", async () => {
    for (const host of ["0.0.0.0", "::", "2001:db8::1"])
      assert.equal(
        (await httpConfigFromEnvironment({ ...base, DOPPELCLAUDE_HTTP_HOST: host })).host,
        host,
      );
  });

  it("reads the OpenCode environment heading from a variable or a file", async () => {
    const NAME = "DOPPELCLAUDE_HTTP_OPENCODE_ENVIRONMENT_HEADING";
    const heading = async (env: NodeJS.ProcessEnv) =>
      (await httpConfigFromEnvironment({ ...base, ...env })).openCodeEnvironmentHeading;
    assert.equal(await heading({}), undefined);
    assert.equal(await heading({ [NAME]: "Context:" }), "Context:");
    const dir = await mkdtemp(join(tmpdir(), "doppelclaude-heading-"));
    const file = join(dir, "heading");
    try {
      await writeFile(file, "Context from file:\n");
      assert.equal(await heading({ [`${NAME}_FILE`]: file }), "Context from file:");
      for (const env of [
        { [NAME]: "  " },
        { [NAME]: "Context:", [`${NAME}_FILE`]: file },
        { [`${NAME}_FILE`]: join(dir, "missing") },
      ])
        await assert.rejects(heading(env));
      await writeFile(file, " \n");
      await assert.rejects(heading({ [`${NAME}_FILE`]: file }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts multiple API keys and logs each caller's SHA-256 clientKeyHash", async () => {
    const logs: Record<string, unknown>[] = [];
    const secondKey = "second-client-key";
    const app = await openServer({
      apiKeys: [key, secondKey],
      supportedModels: [],
      log: (record) => logs.push(record),
      createRuntime() {
        return {
          turn: successful,
          replay: successful,
          clear: async () => {},
          designateHost: async () => {},
          markRebuild: async () => {},
        } as never;
      },
    });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const send = (clientKey: string) =>
      fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": clientKey },
        body: JSON.stringify(requestBody()),
      });
    try {
      assert.equal((await send("wrong-key")).status, 401);
      assert.equal((await send(key)).status, 200);
      assert.equal((await send(secondKey)).status, 200);
      const completed = logs.filter((entry) => entry.event === "request_complete");
      assert.equal(completed.length, 2);
      assert.equal(completed[0].clientKeyHash, createHash("sha256").update(key).digest("hex"));
      assert.equal(
        completed[1].clientKeyHash,
        createHash("sha256").update(secondKey).digest("hex"),
      );
      assert.ok(!JSON.stringify(logs).includes(secondKey));
    } finally {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
    }
  });

  it("parses DOPPELCLAUDE_HTTP_API_KEYS as JSON or delimited list and merges with single key", async () => {
    const jsonCfg = await httpConfigFromEnvironment({
      DOPPELCLAUDE_HTTP_API_KEYS: JSON.stringify(["k1", "k2"]),
    });
    assert.deepEqual(jsonCfg.apiKeys, ["k1", "k2"]);
    assert.equal(jsonCfg.apiKey, "k1");

    const mergedCfg = await httpConfigFromEnvironment({
      DOPPELCLAUDE_HTTP_API_KEY: "legacy",
      DOPPELCLAUDE_HTTP_API_KEYS: "amp, legacy\nanypod",
    });
    assert.deepEqual(mergedCfg.apiKeys, ["legacy", "amp", "anypod"]);

    for (const env of [
      {},
      { DOPPELCLAUDE_HTTP_API_KEYS: "[]" },
      { DOPPELCLAUDE_HTTP_API_KEYS: '["ok", ""]' },
      { DOPPELCLAUDE_HTTP_API_KEYS: "[invalid" },
      { DOPPELCLAUDE_HTTP_API_KEYS: " , \n " },
    ])
      await assert.rejects(httpConfigFromEnvironment(env));
  });

  it("rejects invalid bind addresses and out-of-range resource settings", async () => {
    for (const env of [
      { ...base, DOPPELCLAUDE_HTTP_HOST: "" },
      { ...base, DOPPELCLAUDE_HTTP_HOST: "localhost" },
      { ...base, DOPPELCLAUDE_HTTP_HOST: "127.0.0.1:3456" },
      { ...base, PORT: "65536" },
      { ...base, DOPPELCLAUDE_IDLE_TTL_MS: "2147483648" },
      { ...base, DOPPELCLAUDE_RETRY_ATTEMPTS: "11" },
      { ...base, DOPPELCLAUDE_STATE_DIR: "  " },
      { ...base, DOPPELCLAUDE_RECORD_REQUESTS: " " },
      { ...base, DOPPELCLAUDE_LOG_FILE: " " },
      { ...base, DOPPELCLAUDE_RECORD_PROMPTS: " " },
    ])
      await assert.rejects(httpConfigFromEnvironment(env));
  });
});

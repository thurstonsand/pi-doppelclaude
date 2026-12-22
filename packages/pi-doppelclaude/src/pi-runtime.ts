import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createBridgeRuntime } from "doppelclaude/bridge-runtime";
import type { CarriedContext } from "doppelclaude/carried-context";
import { debug } from "doppelclaude/debug";
import type { RefusalEntryData } from "doppelclaude/refusal-data";
import type { RuntimeRequest } from "doppelclaude/runtime-request";
import { logServedContextWindow } from "doppelclaude/sdk-result";
import { loginExpiryWarning } from "doppelclaude/sdk-signals";
import type { BridgeSessionStore } from "doppelclaude/session-store";
import { convertPiMessages, readPiTranscript } from "./convert.js";
import type { BridgeModelCatalog } from "./model-catalog.js";
import { createPiResponseRuntime } from "./pi-response.js";
import { applyPayloadHook } from "./provider-payload.js";
import type { ProviderSettings } from "./settings.js";
import { planTurn, resolveMcpTools } from "./turn-plan.js";

export interface PiBridgeRuntimeDependencies {
  providerSettings: ProviderSettings;
  queryFactory?(request: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }): Query;
  sessionStore?: BridgeSessionStore;
  modelCatalog?: BridgeModelCatalog;
}

export interface BridgeHost {
  notify(message: string, level: "info" | "warning" | "error"): void;
  appendEntry(customType: string, data: RefusalEntryData): void;
  /** The context saved on the hosting session's current branch. */
  savedContext(): CarriedContext | null;
  saveContext(context: CarriedContext): void;
}

/** Pi-only adapter. Conversion, provider settings, model metadata, and response accounting stop here. */
export function createPiBridgeRuntime(dependencies: PiBridgeRuntimeDependencies) {
  let host: BridgeHost | null = null;
  let loginExpiryWarned = false;
  const responses = createPiResponseRuntime();
  const models = new Map<string, Model<Api>>();
  const core = createBridgeRuntime({
    queryFactory: dependencies.queryFactory,
    sessionStore: dependencies.sessionStore,
    allowExtraUsage: dependencies.providerSettings.allowExtraUsage,
    notify: (message, level) => host?.notify(message, level),
    refusal: (customType, data) => host?.appendEntry(customType, data),
    loadHostContext: () => host?.savedContext() ?? null,
    saveHostContext: (context) => host?.saveContext(context),
    observeServedModel: (id) => dependencies.modelCatalog?.noteServedModel(id),
    observeCredentialExpiry: (expiresAt) => {
      if (!host || loginExpiryWarned) return;
      const warning = loginExpiryWarning(expiresAt, Date.now());
      if (!warning) return;
      loginExpiryWarned = true;
      host.notify(warning, "warning");
    },
    observeCommandUsage: (usage) => {
      const model = models.get(usage.requestedModel);
      if (model) {
        logServedContextWindow(debug, "result", usage, model.contextWindow);
        responses.observeUsage(usage, model);
      }
    },
  });

  function stream(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
    explicitReplay = false,
  ): AssistantMessageEventStream {
    models.set(model.id, model);
    const transcript = readPiTranscript(context);
    const turnTools = resolveMcpTools(transcript.tools, options?.toolChoice);
    const nativeMessages = convertPiMessages(transcript.messages, turnTools.customToolNameToSdk)
      .anthropicMessages as import("@anthropic-ai/sdk/resources/messages/messages").MessageParam[];
    // A request that asks for no cache is a one-off, whatever conversation it names: pi's compaction
    // summaries carry their conversation's session id, sometimes two at once, and must not run on
    // the live query it is about to replace.
    const conversationKey = options?.cacheRetention === "none" ? undefined : options?.sessionId;
    const plan = planTurn({
      model,
      piSystemMessage: transcript.systemMessage,
      options,
      providerSettings: dependencies.providerSettings,
      oneShot: !conversationKey,
    });
    const {
      cwd,
      model: sdkModel,
      systemPrompt,
      effort,
      mcpServers: _mcp,
      ...spawnOptions
    } = plan.queryOptions;
    const hookAbort = new AbortController();
    const request: RuntimeRequest = {
      conversationKey,
      ephemeral: !conversationKey,
      model: model.id,
      sdkModel,
      messages: nativeMessages,
      tools: turnTools.mcpTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters as { type: "object" },
      })),
      systemPrompt,
      effort,
      maxTokens: options?.maxTokens,
      signal: options?.signal
        ? AbortSignal.any([options.signal, hookAbort.signal])
        : hookAbort.signal,
      cwd: cwd ?? process.cwd(),
      options: spawnOptions,
      toolNameToSdk: turnTools.customToolNameToSdk,
      toolNameToClient: turnTools.customToolNameToPi,
    };
    const adapter = responses.adapt(model, options?.onResponse, () => hookAbort.abort());
    void (async () => {
      let sent: RuntimeRequest;
      try {
        sent = await applyPayloadHook(request, model, options?.onPayload);
      } catch (error) {
        adapter.fail(error);
        adapter.native.end();
        return;
      }
      const native = explicitReplay ? core.replay(sent) : core.turn(sent);
      for await (const event of native) adapter.native.push(event);
      adapter.native.end();
    })();
    return adapter.stream;
  }

  return {
    stream: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
      stream(model, context, options),
    replay: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
      stream(model, context, options, true),
    setHost(next: BridgeHost | null) {
      host = next;
      loginExpiryWarned = false;
    },
    clear: core.clear,
    closePersistent: core.closePersistent,
    markRebuild: core.markRebuild,
    designateHost: core.designateHost,
    test: core.test,
  };
}

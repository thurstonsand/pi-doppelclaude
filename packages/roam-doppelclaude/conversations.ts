// A session's conversations with Claude Code. Each Durable conversation gets a bridge runtime of
// its own, so each keeps a live query, and that runtime's host is the conversation in Durable.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  type Api,
  BACKGROUND_CONTEXT,
  type Context,
  type JsonValue,
  type Model,
  type Provider,
  reportError,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type AssistantMessageEventStream,
  type ConversationId,
  defineDoc,
  type Extension,
  GenerationTask,
  type HookApi,
  hook,
  lazyStream,
  type Message,
  ProviderDoc,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, topLevel } from "@earendil-works/pi-roam/v1/worker/harness";
import { type CarriedContext, readCarriedContext } from "doppelclaude/carried-context";
import { configureDebug, debug } from "doppelclaude/debug";
import { refusalHeadline } from "doppelclaude/refusal-data";
import { PROVIDER_API, PROVIDER_ID, PROVIDER_NAME, projectModel } from "pi-doppelclaude/models";
import { resolveOauthToken, runShellCommand } from "pi-doppelclaude/oauth-token";
import { type BridgeHost, createPiBridgeRuntime } from "pi-doppelclaude/pi-runtime";
import type { BridgeSettings } from "pi-doppelclaude/settings";
import { newlyDroppedThinking, thinkingDropText } from "pi-doppelclaude/thinking-drop";
import { NoticeEntry } from "./contract.ts";
import { doppelclaudePlugin } from "./plugin.ts";
import { requestSettings } from "./request-env.ts";

interface Bridge {
  runtime: ReturnType<typeof createPiBridgeRuntime>;
  /** The runtime's `stream` in Pi Roam's pi-ai types: this package may resolve another version. */
  stream: Provider["streamSimple"];
  /** The text of the settings it was made from. */
  settings: string;
}

/** Claude Code's context for a conversation, so a rebuild in another worker keeps the thinking
 *  bound to it. A fork starts from its parent's. */
const ContextDoc = defineDoc<{ context: JsonValue }>({
  kind: doppelclaudePlugin.id("context"),
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ context: null }),
  checkpointWhen: () => true,
});

interface Conversation {
  id: ConversationId;
  session: string;
  bridge?: Bridge;
  context: CarriedContext | null;
  /** Where Claude Code runs: the folder the agent works in when this machine has it. */
  cwd: string;
  /** What the last request showed Claude Code. */
  shown: readonly Message[];
}

function serverFolder(folder: string | undefined): string {
  const here = folder && statSync(folder, { throwIfNoEntry: false })?.isDirectory();
  return here ? folder : homedir();
}

/** The bridge reads the folder from the options, where pi-ai has no field for it. */
function inFolder(cwd: string): SimpleStreamOptions {
  return { cwd } as SimpleStreamOptions;
}

function createBridge(settings: string, { provider, debug: logging }: BridgeSettings): Bridge {
  configureDebug({ ...logging, diagnosticLogPath: `${logging.logPath}.diag` });
  resolveOauthToken({
    providerSettings: provider,
    env: process.env,
    runCommand: runShellCommand,
    debug,
  });
  const runtime = createPiBridgeRuntime({ providerSettings: provider });
  return { runtime, stream: runtime.stream as unknown as Bridge["stream"], settings };
}

/** Whether `messages` continue what was shown. A compaction, a reset or an edit does not. */
function continues(messages: readonly Message[], shown: readonly Message[]): boolean {
  return (
    messages.length >= shown.length &&
    shown.every((message, index) => isDeepStrictEqual(messages[index], message))
  );
}

export class ClaudeConversations {
  readonly #harness: () => OpenHarness | undefined;
  /** By the provider session id Durable sends with each of a conversation's requests. */
  readonly #conversations = new Map<string, Conversation>();
  /** Runs what belongs to no conversation's live query: summaries and other plugins' calls. */
  #oneOffs: Bridge | undefined;
  readonly provider: Provider;
  readonly hooks: Extension["hooks"];

  constructor(harness: () => OpenHarness | undefined) {
    this.#harness = harness;
    const streamSimple = (
      model: Model<Api>,
      context: TranscriptContext,
      options?: SimpleStreamOptions,
    ) =>
      lazyStream(
        model,
        () => this.#stream(projectModel(model), context, options),
        undefined,
        options?.signal,
      );
    this.provider = {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      auth: {},
      getModels: () => [],
      stream: (model, context, options) =>
        streamSimple(model, context, options as SimpleStreamOptions),
      streamSimple,
    };
    this.hooks = [
      hook(GenerationTask, {
        beforeRequest: async (_request, api, context) => {
          await this.#prepare(api, context);
          return undefined;
        },
        afterResponse: (message, api) => {
          const conversation = this.#of(api.conversationId);
          if (!conversation) return;
          const earlier = conversation.shown.filter((shown) => shown.role === "assistant");
          const dropped = newlyDroppedThinking(message, earlier);
          if (dropped) this.#notice(conversation.id, "warning", thinkingDropText(dropped));
        },
        // Nobody has to continue a subagent once it answered, so its Claude Code process goes.
        onRunEnd: async (_end, api, context) => {
          const bridge = this.#of(api.conversationId)?.bridge;
          const durable = this.#harness()?.durable;
          if (!bridge || !durable) return;
          const { conversationId } = api;
          if (await topLevel({ commit: durable.commit.bind(durable), conversationId }, context))
            return;
          await bridge.runtime.closePersistent("subagent answered");
        },
      }),
    ];
  }

  async close(): Promise<void> {
    const bridges = [...this.#conversations.values()].map(({ bridge }) => bridge);
    bridges.push(this.#oneOffs);
    this.#conversations.clear();
    this.#oneOffs = undefined;
    await Promise.all(bridges.map((bridge) => bridge?.runtime.clear("worker facet closed")));
  }

  #of(id: ConversationId): Conversation | undefined {
    return [...this.#conversations.values()].find((conversation) => conversation.id === id);
  }

  /** Reads what a conversation's next request needs from Durable, before that request is made. */
  async #prepare(api: HookApi, context: Context): Promise<void> {
    const id = api.conversationId;
    const known = this.#of(id);
    const { model } = await api.agent(context);
    const definition = model && api.models.getModel(model.provider, model.modelId);
    if (definition?.api !== PROVIDER_API) {
      await known?.bridge?.runtime.closePersistent("provider switch");
      return;
    }
    const location = await this.#harness()?.location(conversationKey(id), context);
    const cwd = serverFolder(location?.folder);
    if (known) {
      known.cwd = cwd;
      return;
    }
    const session = (await api.snapshot(ProviderDoc, id, context))?.sessionId;
    // Only a conversation from before Durable kept one: its first request runs as a one-off.
    if (session === undefined) return;
    const saved = await api.snapshot(ContextDoc, id, context);
    this.#conversations.set(session, {
      id,
      session,
      cwd,
      context: readCarriedContext(saved?.context),
      shown: [],
    });
  }

  async #stream(
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
  ): Promise<AssistantMessageEventStream> {
    const { text, settings } = requestSettings(options?.env);
    const { sessionId, ...request } = options ?? {};
    const conversation =
      sessionId !== undefined && options?.cacheRetention !== "none"
        ? this.#conversations.get(sessionId)
        : undefined;
    if (!conversation) {
      if (this.#oneOffs?.settings !== text) {
        await this.#oneOffs?.runtime.clear("settings changed");
        this.#oneOffs = createBridge(text, settings);
      }
      return this.#oneOffs.stream(model, context, { ...request, ...inFolder(homedir()) });
    }
    if (conversation.bridge?.settings !== text) {
      await conversation.bridge?.runtime.clear("settings changed");
      conversation.bridge = createBridge(text, settings);
      conversation.bridge.runtime.setHost(this.#host(conversation));
      await conversation.bridge.runtime.designateHost(conversation.session);
    } else if (!continues(context.messages, conversation.shown)) {
      await conversation.bridge.runtime.markRebuild("context changed");
    }
    conversation.shown = context.messages;
    // Durable aborts a request's signal once the request is over, while Claude Code still waits
    // for the tool it called. Only a stop during the reply may reach it.
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    if (options?.signal?.aborted) onAbort();
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    const stream = conversation.bridge.stream(model, context, {
      ...options,
      ...inFolder(conversation.cwd),
      signal: stop.signal,
    });
    void stream.result().then(() => options?.signal?.removeEventListener("abort", onAbort));
    return stream;
  }

  #host(conversation: Conversation): BridgeHost {
    const { id } = conversation;
    return {
      notify: (text, level) => this.#notice(id, level, text),
      appendEntry: (_type, data) =>
        this.#notice(id, "warning", refusalHeadline(data), [
          data.explanation,
          data.claudeMessage,
          data.requestId,
        ]),
      savedContext: () => conversation.context,
      saveContext: (context) => {
        conversation.context = context;
        this.#record("saving Claude Code's context", async (durable) => {
          await durable.commit(async (tx) => {
            const doc = await tx.doc(ContextDoc, id);
            doc.context = JSON.parse(JSON.stringify(context));
          }, BACKGROUND_CONTEXT);
        });
      },
    };
  }

  /** Adds a notice to the transcript. It lands at once, while a run is under way too. */
  #notice(
    id: ConversationId,
    level: "info" | "warning" | "error",
    text: string,
    details: (string | null)[] = [],
  ): void {
    const data = { level, text, details: details.filter((line) => line !== null && line !== "") };
    this.#record("writing a notice", async (durable) => {
      const conversation = await durable.conversation(id, BACKGROUND_CONTEXT);
      const entry = { kind: NoticeEntry.kind, data };
      await conversation?.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
    });
  }

  #record(what: string, change: (durable: OpenHarness["durable"]) => Promise<void>): void {
    const harness = this.#harness();
    if (!harness || harness.closing) return;
    change(harness.durable).catch((error) => {
      if (!harness.closing) reportError(`doppelclaude: ${what}`, error, BACKGROUND_CONTEXT);
    });
  }
}

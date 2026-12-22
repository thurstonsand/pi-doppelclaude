import { join } from "node:path";
import { type ExtensionAPI, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { configureDebug, debug, moduleInstanceId } from "doppelclaude/debug";
import { REFUSAL_CUSTOM_TYPE, type RefusalEntryData } from "doppelclaude/refusal-data";
import { createDefaultAccountProbe } from "./account-probe.js";
import { acquireBridgeOwner } from "./bridge-owner.js";
import { createBridgeModelCatalog } from "./model-catalog.js";
import { PROVIDER_ID } from "./models.js";
import { resolveOauthToken, runShellCommand } from "./oauth-token.js";
import { createPiBridgeRuntime } from "./pi-runtime.js";
import { loadBridgeSettings } from "./pi-settings.js";
import { createAnthropicAgentSdkProvider } from "./provider.js";
import { renderRefusalEntry } from "./refusal.js";
import { CONTEXT_CUSTOM_TYPE, savedContext } from "./saved-context.js";
import type { ThinkingDropEntryData } from "./thinking-drop.js";
import {
  renderThinkingDropEntry,
  THINKING_DROP_CUSTOM_TYPE,
  thinkingDropNotice,
} from "./thinking-drop-entry.js";

export default function activate(pi: ExtensionAPI): void {
  if (typeof SettingsManager.prototype.getNotices !== "function") {
    throw new Error("pi-doppelclaude requires pi 1.6.1 or newer; update pi");
  }
  const settings = loadBridgeSettings(process.cwd());
  configureDebug({
    ...settings.debug,
    diagnosticLogPath: join(getAgentDir(), "doppelclaude-diag.log"),
  });
  debug("loadSettings:", JSON.stringify(settings));
  const { provider: providerSettings } = settings;
  resolveOauthToken({
    providerSettings,
    env: process.env,
    runCommand: runShellCommand,
    debug,
  });

  const { owner, ownsLifecycle, release } = acquireBridgeOwner(() => {
    // The runtime teaches the catalog which models Claude actually serves and the provider
    // publishes them, so both sides of that exchange hold the same catalog.
    const modelCatalog = createBridgeModelCatalog();
    const runtime = createPiBridgeRuntime({
      providerSettings,
      modelCatalog,
    });
    const provider = createAnthropicAgentSdkProvider({
      stream: runtime.stream,
      accountProbe: createDefaultAccountProbe(providerSettings),
      modelCatalog,
    });
    return { runtime, provider };
  });
  const { runtime, provider } = owner;
  debug(
    `owner: ${ownsLifecycle ? "created" : "borrowing"} shared Provider/runtime (module=${moduleInstanceId})`,
  );

  pi.registerProvider(provider);
  // Pi hands outputPad to message and tool renderers but not entry renderers.
  pi.registerEntryRenderer<RefusalEntryData>(REFUSAL_CUSTOM_TYPE, (entry, options, theme) =>
    renderRefusalEntry(entry, { ...options, outputPad: pi.getSettings().outputPad ?? 1 }, theme),
  );
  pi.registerEntryRenderer<ThinkingDropEntryData>(
    THINKING_DROP_CUSTOM_TYPE,
    (entry, options, theme) =>
      renderThinkingDropEntry(
        entry,
        { ...options, outputPad: pi.getSettings().outputPad ?? 1 },
        theme,
      ),
  );
  // turn_end, not message_end: the reply is in the session by now, so the notice lands after it.
  pi.on("turn_end", (event, ctx) => {
    const notice = thinkingDropNotice(
      ctx.sessionManager.getBranch(),
      event.messageEntryId,
      pi.getSettings().notices?.reasoningDrops,
    );
    if (notice) pi.appendEntry(THINKING_DROP_CUSTOM_TYPE, notice);
  });

  if (!ownsLifecycle) return;

  pi.on("session_start", async (event, ctx) => {
    runtime.setHost({
      notify: (message, level) => ctx.ui.notify(message, level),
      appendEntry: (customType, data) => pi.appendEntry(customType, data),
      savedContext: () => savedContext(ctx.sessionManager.getBranch()),
      saveContext: (context) => pi.appendEntry(CONTEXT_CUSTOM_TYPE, context),
    });
    await runtime.designateHost(ctx.sessionManager.getSessionId());
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
      await runtime.clear(`session_start:${event.reason}`);
    }
  });
  pi.on("session_shutdown", async () => {
    await runtime.clear("session_shutdown");
    release();
  });
  pi.on("model_select", async (event) => {
    if (event.previousModel?.provider === PROVIDER_ID && event.model.provider !== PROVIDER_ID) {
      await runtime.closePersistent("provider switch");
    }
  });
  pi.on("session_compact", async (event) => {
    await runtime.markRebuild(`session_compact:${event.reason}:willRetry=${event.willRetry}`);
  });
  pi.on("session_tree", async () => {
    await runtime.markRebuild("session_tree");
  });
}

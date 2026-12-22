import { constant, defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE } from "@earendil-works/pi-roam/v1/providers";
import { ConfigFiles, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { CLAUDE_DEFINITIONS, ClaudeCode, serveClaudeCode } from "./claude-code.ts";
import { ClaudeModels } from "./contract.ts";
import { messages } from "./messages.ts";
import { reportSettings, SettingsFile } from "./settings.ts";

export default defineFacet((host, self) => {
  self.contribute(ConfigFiles, [SettingsFile]);
  self.contribute(ModelDefinitions, [CLAUDE_DEFINITIONS]);
  reportSettings(host);
  serveClaudeCode(host);
  thingServer(host, ClaudeModels, {
    implement: ({ self: object }) => {
      const claude = object.get(ClaudeCode, {});
      return {
        info: object.derive([claude.info], ([info]) => info),
        models: object.list("models", claude.rows).value,
        modelsRefreshedAt: object.derive([claude.refreshedAt], ([at]) => at),
        refreshModels: (_args, ctx) => claude.refresh({}, ctx),
        authorize: async (_args, ctx) => ({ auth: {}, env: await claude.requestEnv({}, ctx) }),
        signInAgain: async () => {
          throw invalid("args", "doppelclaude: Claude Code signs in by itself", {
            message: messages.message("ownSignIn"),
          });
        },
        // The models advertise no cache lifetimes, so Pi Roam neither shows these nor warms a cache.
        promptCache: constant(DEFAULT_PROMPT_CACHE),
        setPromptCache: async () => {
          throw invalid("args", "doppelclaude: Claude Code manages its own prompt cache", {
            message: messages.message("fixedCache"),
          });
        },
      };
    },
  });
});

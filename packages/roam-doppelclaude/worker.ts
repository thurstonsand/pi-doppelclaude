import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { SessionHarness, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ClaudeModels } from "./contract.ts";
import { ClaudeConversations } from "./conversations.ts";
import { doppelclaudePlugin } from "./plugin.ts";

export default defineFacet((host) => {
  contribute(host, doppelclaudePlugin.id("worker"), (self) => {
    const harness = self.registry(SessionHarness);
    const conversations = new ClaudeConversations(() => harness.value);
    self.open(
      async () => conversations,
      () => conversations.close(),
    );
    self.contribute(ModelProviderCode, [
      { kind: ClaudeModels.name, load: async () => conversations.provider },
    ]);
    thingHarness(self, ClaudeModels, (things) =>
      things.length === 0 ? {} : { hooks: conversations.hooks },
    );
  });
});

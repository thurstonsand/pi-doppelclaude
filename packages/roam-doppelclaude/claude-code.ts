// What Claude Code offers this Pi: whether it is signed in, the models it serves, and the settings
// its requests run with. One object, shared by whoever holds the model provider.

import {
  type Context,
  epochOf,
  type FacetHost,
  type JsonValue,
  json,
  map,
  method,
  obj,
  type PiRoamPrincipal,
  reportError,
  type Static,
  str,
  unknown,
} from "@earendil-works/pi-roam/v1";
import {
  ModelId,
  ModelProviderInfo,
  ModelsRefreshedAt,
} from "@earendil-works/pi-roam/v1/providers";
import { configFile, type ModelsStoreEntry } from "@earendil-works/pi-roam/v1/server";
import {
  CheckSchedule,
  type ModelDefinitionSource,
  ModelRows,
  modelDefinition,
  modelInfo,
  modelRows,
} from "@earendil-works/pi-roam/v1/server/providers";
import { createDefaultAccountProbe } from "doppelclaude/account-probe";
import { configureDebug, debug } from "doppelclaude/debug";
import { errorMessage } from "doppelclaude/errors";
import { createBridgeModelCatalog } from "pi-doppelclaude/model-catalog";
import { type BridgeModel, PROVIDER_ID } from "pi-doppelclaude/models";
import { resolveOauthToken, runShellCommand } from "pi-doppelclaude/oauth-token";
import { ClaudeModels } from "./contract.ts";
import { messages } from "./messages.ts";
import { doppelclaudePlugin } from "./plugin.ts";
import { settingsEnv } from "./request-env.ts";
import { SettingsFile, settingsOf } from "./settings.ts";

const REFRESH_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

export const ClaudeCode = doppelclaudePlugin.local("claude-code", {
  version: 1,
  params: {},
  members: {
    info: ModelProviderInfo,
    rows: ModelRows,
    refreshedAt: ModelsRefreshedAt,
    definition: method(obj({ model: ModelId }), unknown()),
    /** The environment a session's requests run with. */
    requestEnv: method(obj({}), map(str())),
    refresh: method(obj({})),
  },
});

export const CLAUDE_DEFINITIONS: ModelDefinitionSource = {
  kind: ClaudeModels.name,
  definition: async (_thing, model, ctx) => {
    const claude = await ctx.get(ClaudeCode, {});
    return ((await claude.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
  },
};

/** The catalog as last saved, in the one row the table has. */
const Catalogs = doppelclaudePlugin.table("catalogs", {
  version: 1,
  columns: { provider: str(), entry: json(unknown(), { version: 1 }) },
  key: ["provider"],
});

type ProviderInfo = Static<typeof ModelProviderInfo>;

interface Listing {
  models: readonly BridgeModel[];
  signedIn: boolean;
  /** Why the last check failed, while there are no models to show instead. */
  problem: string | undefined;
  refreshedAt: Static<typeof ModelsRefreshedAt>;
}

export function serveClaudeCode(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(ClaudeCode, (_params, self) => {
    const settings = self.follow(configFile(self, SettingsFile).attach);
    const catalogs = self.table(Catalogs);
    const row = { provider: PROVIDER_ID };
    const catalog = createBridgeModelCatalog();
    const schedule = new CheckSchedule();
    const listing = self.writable<Listing>({
      models: [],
      signedIn: true,
      problem: undefined,
      refreshedAt: { kind: "never" },
    });
    let ended = new AbortController().signal;
    let checking: Promise<void> | undefined;

    const stored = (context: Context) =>
      self.tx(
        async (tx) => (await tx.get(catalogs, row))?.entry as ModelsStoreEntry | undefined,
        context,
      );

    const load = async (allowNetwork: boolean, context: Context) => {
      let signedIn = listing.value.signedIn;
      const entry = await stored(context);
      const publish: Parameters<typeof catalog.refresh>[0]["publish"] = async (publication) => {
        const { persist } = publication;
        if (persist)
          await self.tx(async (tx) => {
            tx.put(catalogs, { ...row, entry: JSON.parse(JSON.stringify(persist)) });
          }, context);
        if (ended.aborted) return false;
        publication.update?.();
        return true;
      };
      await catalog.refresh(
        { stored: entry, publish, allowNetwork, force: allowNetwork, signal: ended },
        async () => {
          const { provider, debug: logging } = settingsOf(settings.value);
          configureDebug({ ...logging, diagnosticLogPath: `${logging.logPath}.diag` });
          resolveOauthToken({
            providerSettings: provider,
            env: process.env,
            runCommand: runShellCommand,
            debug,
          });
          const account = await createDefaultAccountProbe(provider.pathToClaudeCodeExecutable)(
            ended,
          );
          signedIn = account.available;
          return account.supportedModels;
        },
      );
      return signedIn;
    };

    const check = (context: Context): Promise<void> => {
      checking ??= load(true, context)
        .then(
          (signedIn) => {
            listing.set({
              models: catalog.getModels(),
              signedIn,
              problem: undefined,
              refreshedAt: { kind: "refreshed", at: epochOf(Date.now()) },
            });
            schedule.dueIn(REFRESH_MS);
          },
          (error) => {
            // The account may have answered before the catalog's metadata failed to load.
            const models = catalog.getModels();
            listing.set({ ...listing.value, models, problem: errorMessage(error) });
            schedule.dueIn(RETRY_MS);
            throw error;
          },
        )
        .finally(() => {
          checking = undefined;
        });
      return checking;
    };

    // The saved models show at once after a restart, before Claude Code is asked again.
    self.open(
      async (ctx) => {
        ended = ctx.abortSignal ?? ended;
        const entry = await stored(ctx);
        if (!entry) {
          schedule.dueAt(0);
          return;
        }
        await load(false, ctx);
        const checkedAt = entry.checkedAt ?? 0;
        listing.set({
          ...listing.value,
          models: catalog.getModels(),
          refreshedAt: checkedAt
            ? { kind: "refreshed", at: epochOf(checkedAt) }
            : { kind: "never" },
        });
        schedule.dueAt(checkedAt + REFRESH_MS);
      },
      () => {},
    );
    self.onLive((ctx) =>
      schedule.run(
        (context) =>
          check(context).catch((error) => {
            if (!ended.aborted) reportError("doppelclaude: checking Claude Code", error, context);
          }),
        ctx,
      ),
    );
    let applied: string | undefined;
    self.on(settings, ({ value }) => {
      const layers = JSON.stringify(value.layers);
      if (applied !== undefined && applied !== layers) schedule.dueAt(0);
      applied = layers;
    });

    return {
      info: self.derive(
        [listing],
        ([{ models, signedIn, problem }]): ProviderInfo => ({
          providerType: PROVIDER_ID as ProviderInfo["providerType"],
          providerName: "Claude Code",
          method: "oauth",
          status: signedIn ? "signedIn" : "signInAgain",
          catalog:
            problem === undefined || models.length > 0
              ? { kind: "listed" }
              : {
                  kind: "failed",
                  message: messages.message("unavailable"),
                  details: problem,
                },
        }),
      ),
      rows: modelRows(
        self,
        self.derive([listing], ([{ models }]) => models.map(modelInfo)),
      ),
      refreshedAt: self.derive([listing], ([{ refreshedAt }]) => refreshedAt),
      definition: async ({ model }) => {
        const found = listing.value.models.find(({ id }) => id === model);
        return found ? modelDefinition(found) : null;
      },
      requestEnv: async () => settingsEnv(settingsOf(settings.value)),
      refresh: async (_args, ctx) => {
        await check(ctx);
        return null;
      },
    };
  });
}

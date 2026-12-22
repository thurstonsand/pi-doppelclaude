import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const NONBLANK = Type.String({ minLength: 1, pattern: "\\S" });

const DOCUMENTATION_REPLACEMENT_SCHEMA = Type.Object({
  heading: NONBLANK,
  instructions: Type.Array(NONBLANK, { minItems: 1 }),
});

const SYSTEM_PROMPT_REPLACEMENTS_SCHEMA = Type.Object({
  identity: NONBLANK,
  toolNameNote: NONBLANK,
  documentation: DOCUMENTATION_REPLACEMENT_SCHEMA,
});

const PROVIDER_SETTINGS_SCHEMA = Type.Object({
  systemPromptMode: Type.Optional(
    Type.Union([Type.Literal("claude-code"), Type.Literal("pi"), Type.Literal("append")]),
  ),
  systemPromptReplacements: Type.Optional(SYSTEM_PROMPT_REPLACEMENTS_SCHEMA),
  pathToClaudeCodeExecutable: Type.Optional(Type.String()),
  oauthTokenCommand: Type.Optional(NONBLANK),
  allowExtraUsage: Type.Optional(Type.Boolean()),
});

const DEBUG_SETTINGS_SCHEMA = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  logPath: Type.Optional(Type.String({ minLength: 1 })),
});

const BRIDGE_FILE_SETTINGS_SCHEMA = Type.Object({
  provider: Type.Optional(PROVIDER_SETTINGS_SCHEMA),
  debug: Type.Optional(DEBUG_SETTINGS_SCHEMA),
});

export type SystemPromptReplacements = Static<typeof SYSTEM_PROMPT_REPLACEMENTS_SCHEMA>;
export interface ProviderSettings {
  systemPromptMode: "claude-code" | "pi" | "append";
  systemPromptReplacements?: SystemPromptReplacements;
  pathToClaudeCodeExecutable?: string;
  oauthTokenCommand?: string;
  allowExtraUsage?: boolean;
}
export type BridgeFileSettings = Static<typeof BRIDGE_FILE_SETTINGS_SCHEMA>;

export interface BridgeSettings {
  provider: ProviderSettings;
  debug: {
    enabled: boolean;
    logPath: string;
  };
}

/** Checks the `doppelclaude` settings block, whichever file it came from. */
export function parseBridgeFileSettings(value: unknown, path: string): BridgeFileSettings {
  if (value === undefined) return {};
  if (!Value.Check(BRIDGE_FILE_SETTINGS_SCHEMA, value)) {
    const error = Value.Errors(BRIDGE_FILE_SETTINGS_SCHEMA, value)[0];
    throw new Error(
      `doppelclaude: invalid settings in ${path}${error ? `: ${error.instancePath || "/"} ${error.message}` : ""}`,
    );
  }
  if (value.debug?.logPath !== undefined && !value.debug.logPath.trim()) {
    throw new Error("doppelclaude: doppelclaude.debug.logPath must not be blank");
  }
  return value;
}

function debugEnabledFromEnvironment(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error('doppelclaude: DOPPELCLAUDE_DEBUG must be "1" or "0"');
}

/** Defaults and environment overrides over a file's settings. */
export function resolveBridgeSettings(
  settings: BridgeFileSettings,
  env: NodeJS.ProcessEnv,
  defaultLogPath: string,
): BridgeSettings {
  return {
    provider: {
      ...settings.provider,
      systemPromptMode: settings.provider?.systemPromptMode ?? "pi",
    },
    debug: {
      enabled:
        debugEnabledFromEnvironment(env.DOPPELCLAUDE_DEBUG) ?? settings.debug?.enabled ?? false,
      logPath: env.DOPPELCLAUDE_DEBUG_PATH || settings.debug?.logPath || defaultLogPath,
    },
  };
}

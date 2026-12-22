import type { BridgeSettings } from "pi-doppelclaude/settings";

// The server resolves the settings and a session's worker runs the requests, so each request's auth
// carries them across, in the environment Pi Roam hands a provider's request code.
const SETTINGS_ENV = "DOPPELCLAUDE_ROAM_SETTINGS";

export function settingsEnv(settings: BridgeSettings): Record<string, string> {
  return { [SETTINGS_ENV]: JSON.stringify(settings) };
}

/** The settings `settingsEnv` wrote, with their text, which tells one version from another. */
export function requestSettings(env: Record<string, string> | undefined): {
  text: string;
  settings: BridgeSettings;
} {
  const text = env?.[SETTINGS_ENV];
  if (text === undefined) throw new Error("doppelclaude: the request carries no settings");
  return { text, settings: JSON.parse(text) as BridgeSettings };
}

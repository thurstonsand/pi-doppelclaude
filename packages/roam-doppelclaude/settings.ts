import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  contribute,
  type FacetHost,
  map,
  type PiRoamPrincipal,
  unknown,
} from "@earendil-works/pi-roam/v1";
import { type ConfigState, configFile, defineConfigFile } from "@earendil-works/pi-roam/v1/server";
import { errorMessage } from "doppelclaude/errors";
import {
  type BridgeSettings,
  parseBridgeFileSettings,
  resolveBridgeSettings,
} from "pi-doppelclaude/settings";
import { doppelclaudePlugin } from "./plugin.ts";

const FILE_NAME = "thurstonsand.doppelclaude.json";
const REPORTER = doppelclaudePlugin.id("settings");
const LOG_PATH = join(homedir(), ".local", "state", "pi", "doppelclaude", "doppelclaude.log");

/** Doppelclaude's settings: the block pi's `settings.json` holds under `doppelclaude`, in a file of
 *  its own. Pi Roam hands it over whole and the shared schema checks it. */
export const SettingsFile = defineConfigFile({
  name: FILE_NAME,
  format: "jsonc",
  schema: map(unknown()),
  display: {},
  reporters: [REPORTER],
});

export type SettingsState = ConfigState<Record<string, unknown>, Record<string, unknown>>;

function findClaude(env: NodeJS.ProcessEnv): string {
  const folders = [...(env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin")];
  for (const folder of folders.filter(Boolean)) {
    const path = join(folder, "claude");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this folder.
    }
  }
  throw new Error(
    `Claude Code is not installed where Pi Roam can find it. Install it, or set provider.pathToClaudeCodeExecutable in ${FILE_NAME}.`,
  );
}

/** The settings in effect: the device policy's file, else the Pi's, then the environment. */
export function settingsOf(state: SettingsState): BridgeSettings {
  const layer = state.layers.admin.kind === "absent" ? state.layers.pi : state.layers.admin;
  if (layer.kind === "unreadable") throw new Error(`doppelclaude: ${FILE_NAME} can't be read`);
  const file = parseBridgeFileSettings(layer.kind === "read" ? layer.value : undefined, FILE_NAME);
  const settings = resolveBridgeSettings(file, process.env, LOG_PATH);
  return {
    ...settings,
    provider: {
      ...settings.provider,
      pathToClaudeCodeExecutable:
        settings.provider.pathToClaudeCodeExecutable ?? findClaude(process.env),
    },
  };
}

/** Tells `pi-roam config check` whether each version of the file applies. */
export function reportSettings(host: FacetHost<PiRoamPrincipal>): void {
  contribute(host, REPORTER, (self) => {
    const file = configFile(self, SettingsFile);
    self.on(self.follow(file.attach), ({ value: state }) => {
      const report = (status: "applied" | "not-applied", text: string) =>
        file.report({
          generation: state.generation,
          reporter: REPORTER,
          entries: [{ at: "/", status, text }],
        });
      try {
        settingsOf(state);
        report("applied", "applies from each conversation's next request");
      } catch (error) {
        report("not-applied", errorMessage(error));
      }
    });
  });
}

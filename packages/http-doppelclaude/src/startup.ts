import { readFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import type { AccountSnapshot } from "doppelclaude/account-probe";
import { createDefaultAccountProbe } from "doppelclaude/account-probe";
import { configureDebug } from "doppelclaude/debug";
import { createRecordLog } from "./record-log.js";
import {
  createHttpServer,
  type HttpEnvironmentConfig,
  httpConfigFromEnvironment,
  parseApiKeyList,
} from "./server.js";
import { packageVersion } from "./version.js";

function readTrimmedFileSync(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const content = readFileSync(path, "utf8").trim();
    return content || undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeStartupError(error: unknown, env: NodeJS.ProcessEnv = process.env): string {
  let message = error instanceof Error ? error.message : String(error);
  const secrets = new Set<string>();
  const addSecret = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) secrets.add(trimmed);
  };
  addSecret(env.DOPPELCLAUDE_HTTP_API_KEY);
  addSecret(readTrimmedFileSync(env.DOPPELCLAUDE_HTTP_API_KEY_FILE));
  addSecret(env.CLAUDE_CODE_OAUTH_TOKEN);
  for (const rawList of [
    env.DOPPELCLAUDE_HTTP_API_KEYS,
    readTrimmedFileSync(env.DOPPELCLAUDE_HTTP_API_KEYS_FILE),
  ]) {
    if (!rawList?.trim()) continue;
    try {
      for (const key of parseApiKeyList(rawList)) addSecret(key);
    } catch {
      for (const piece of rawList.split(/[\r\n,"[\]\s]+/u)) addSecret(piece);
    }
  }
  const orderedSecrets = [...secrets].sort((a, b) => b.length - a.length);
  for (const secret of orderedSecrets) message = message.replaceAll(secret, "[REDACTED]");
  return message
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]+|Bearer\s+[^\s,;]+)/giu, "[REDACTED]")
    .replace(
      /\b(?:api[_ -]?key|oauth[_ -]?token|authorization)\s*[:=]\s*[^\s,;]+/giu,
      "$1=[REDACTED]",
    );
}

export interface HttpStartupDependencies {
  environment?: NodeJS.ProcessEnv;
  loadConfig?: (env: NodeJS.ProcessEnv) => Promise<HttpEnvironmentConfig>;
  accountProbe?: (signal?: AbortSignal) => Promise<AccountSnapshot>;
  createServer?: typeof createHttpServer;
  installSignal?: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
  exit?: (code: number) => void;
}

const STARTUP_TIMEOUT_MS = 30_000;
// Records run about 1.5 KB each, a few MB a day, so nine files hold months of telemetry.
const LOG_FILE_MAX_BYTES = 64 * 1024 * 1024;
const LOG_FILE_KEEP = 8;

/** Validate and probe everything before binding the configured socket. */
export async function runHttpDaemon(
  dependencies: HttpStartupDependencies = {},
): Promise<Server | undefined> {
  let server: Server | undefined;
  let config: HttpEnvironmentConfig | undefined;
  let shuttingDown = false;
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  const startupController = new AbortController();
  const exit = dependencies.exit ?? ((code) => process.exit(code));
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    startupController.abort(new Error("Startup cancelled by shutdown signal"));
    const timeout = config?.shutdownTimeoutMs ?? 15_000;
    shutdownTimer = setTimeout(() => exit(1), timeout + 100);
    shutdownTimer.unref();
    if (!server) {
      clearTimeout(shutdownTimer);
      exit(0);
      return;
    }
    server.close(() => {
      if (shutdownTimer) clearTimeout(shutdownTimer);
      exit(0);
    });
  };
  const install =
    dependencies.installSignal ??
    ((signal, listener) => {
      process.once(signal, listener);
      return () => process.removeListener(signal, listener);
    });
  const removeSignals = [install("SIGINT", shutdown), install("SIGTERM", shutdown)].filter(
    (remove): remove is () => void => typeof remove === "function",
  );
  let signalsRemoved = false;
  const cleanupSignals = () => {
    if (signalsRemoved) return;
    signalsRemoved = true;
    for (const remove of removeSignals) remove();
  };
  const startupTimeout = setTimeout(
    () => startupController.abort(new Error("Startup timed out after 30 seconds")),
    STARTUP_TIMEOUT_MS,
  );
  startupTimeout.unref();
  const cancelled = new Promise<never>((_resolve, reject) => {
    startupController.signal.addEventListener(
      "abort",
      () => reject(startupController.signal.reason),
      { once: true },
    );
  });
  const duringStartup = <T>(operation: Promise<T>): Promise<T> =>
    Promise.race([operation, cancelled]);

  try {
    const env = dependencies.environment ?? process.env;
    config = await duringStartup((dependencies.loadConfig ?? httpConfigFromEnvironment)(env));
    await duringStartup(mkdir(config.stateDir, { recursive: true, mode: 0o700 }));
    await duringStartup(chmod(config.stateDir, 0o700));
    await duringStartup(
      mkdir(join(config.stateDir, "diagnostics"), { recursive: true, mode: 0o700 }),
    );
    configureDebug({
      enabled: env.DOPPELCLAUDE_DEBUG === "1",
      logPath: join(config.stateDir, "doppelclaude.log"),
      diagnosticLogPath: join(config.stateDir, "diagnostics", "unexpected.jsonl"),
    });

    const account = await duringStartup(
      (dependencies.accountProbe ?? createDefaultAccountProbe())(startupController.signal),
    );
    if (!account.available)
      throw new Error("Claude Code is not authenticated with a first-party account subscription");
    const version = await duringStartup(packageVersion());
    const record = createRecordLog(config.logFilePath, LOG_FILE_MAX_BYTES, LOG_FILE_KEEP, true);
    // Every record names its release, so cache behaviour can be compared across releases.
    const log = (entry: Record<string, unknown>) => record({ ...entry, version });
    // A system prompt runs to about 100 KB, so these stay out of stderr and its journal.
    const recordPrompts = config.recordPromptsPath
      ? createRecordLog(config.recordPromptsPath, LOG_FILE_MAX_BYTES, LOG_FILE_KEEP, false)
      : undefined;
    server = (dependencies.createServer ?? createHttpServer)({
      ...config,
      supportedModels: account.supportedModels,
      log,
      recordPrompts,
    });
    await duringStartup(
      new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server = undefined;
          reject(error);
        };
        server?.once("error", onError);
        server?.listen(config?.port, config?.host, () => {
          server?.removeListener("error", onError);
          resolve();
        });
      }),
    );
    process.stderr.write(`doppelclaude HTTP server listening on ${config.host}:${config.port}\n`);
    log({ event: "startup", timestamp: new Date().toISOString() });
    server.once("close", cleanupSignals);
    return server;
  } catch (error) {
    if (shuttingDown) return undefined;
    throw error;
  } finally {
    clearTimeout(startupTimeout);
    if (!server) {
      cleanupSignals();
      if (shutdownTimer) clearTimeout(shutdownTimer);
    }
  }
}

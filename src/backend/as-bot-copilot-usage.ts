// AS Bot fork only. Upstream never has this file, so merges of official releases do not conflict on it.
// Reads the GitHub Copilot premium request quota of the built-in Copilot provider. The Copilot CLI
// answers `account.getQuota` on its headless SDK server (`--headless --stdio`), with LSP framing.
// `provider-runtime.ts` calls `readAsBotCopilotUsage` in its usage read; the rail usage card and the
// Usage page then show the monthly quota like the usage of any other provider.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Schema } from "effect";
import { type AgentCliInfo, COPILOT_ENV, cliPathEnvironment, cliSpawnTarget } from "./cli";
import type { AccountRateLimitsReadResult } from "./protocol";
import { stopProcessTree } from "./windows-process-tree";

const QUOTA_FLAGS = [
  "--headless",
  "--no-auto-update",
  "--stdio",
  "--log-level=none",
  "--sync-session=off",
  "--disable-builtin-mcps",
] as const;
/** Copilot CLI 1.0.105 answers protocol 3 and 1.0.129 answers 4; both have `account.getQuota`. */
const MIN_COPILOT_SDK_PROTOCOL_VERSION = 3;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const QUOTA_TIMEOUT_MS = 20_000;
/** One read starts a Copilot process, so a reading is kept this long. */
export const COPILOT_QUOTA_CACHE_MS = 5 * 60_000;
export const COPILOT_MONTHLY_WINDOW_MINS = 43_200;

export class AsBotCopilotUsageFailed extends Schema.TaggedError<AsBotCopilotUsageFailed>()("AsBotCopilotUsageFailed", {
  cause: Schema.Defect(),
}) {}

export interface CopilotQuotaSnapshot {
  entitlementRequests: number;
  usedRequests: number;
  remainingPercentage: number;
  resetDate: string | null;
}

export interface CopilotQuotaLaunch {
  executable: string;
  env: Readonly<Record<string, string>>;
  cwd?: string;
  timeoutMs?: number;
}

type QuotaInvoke = (launch: CopilotQuotaLaunch, signal: AbortSignal) => Promise<{ ping: unknown; quota: unknown }>;

const NO_USAGE: AccountRateLimitsReadResult = { rateLimits: null, rateLimitsByLimitId: null };

let cached: { key: string; readAt: number; result: AccountRateLimitsReadResult } | null = null;

/** Forgets the kept reading, for example after a Copilot sign-in or sign-out. */
export function forgetAsBotCopilotUsage(): void {
  cached = null;
}

/** The usage read of the built-in Copilot provider, with the environment that its agent process gets. */
export function readAsBotCopilotUsageFor(cli: AgentCliInfo, agentEnvironment?: Readonly<Record<string, string>>) {
  return readAsBotCopilotUsage({
    executable: cli.executable,
    env: { ...COPILOT_ENV, ...cliPathEnvironment(cli), ...agentEnvironment },
  });
}

export const readAsBotCopilotUsage = Effect.fn("AsBotCopilot.readUsage")(function* (
  launch: CopilotQuotaLaunch,
  invoke: QuotaInvoke = invokeCopilotQuotaRpc,
  nowMs: () => number = Date.now,
) {
  const key = JSON.stringify([launch.executable, Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b))]);
  if (cached && cached.key === key && nowMs() - cached.readAt < COPILOT_QUOTA_CACHE_MS) return cached.result;
  const answer = yield* Effect.tryPromise({
    try: (signal) => invoke(launch, signal),
    catch: (cause) => new AsBotCopilotUsageFailed({ cause }),
  });
  const snapshot = isCopilotSdkPing(answer.ping) ? parseCopilotQuotaResponse(answer.quota) : null;
  const result = snapshot ? copilotRateLimits(snapshot, nowMs()) : NO_USAGE;
  cached = { key, readAt: nowMs(), result };
  return result;
});

export function copilotRateLimits(snapshot: CopilotQuotaSnapshot, nowMs: number): AccountRateLimitsReadResult {
  const resetMs = snapshot.resetDate ? Date.parse(snapshot.resetDate) : Number.NaN;
  const resetsAt = Number.isFinite(resetMs) && resetMs > nowMs ? Math.floor(resetMs / 1_000) : nextMonthStart(nowMs);
  const usedPercent = Math.max(0, Math.min(100, Math.round(100 - snapshot.remainingPercentage)));
  return {
    rateLimits: {
      limitId: "copilot",
      primary: { usedPercent, windowDurationMins: COPILOT_MONTHLY_WINDOW_MINS, resetsAt },
      secondary: null,
    },
    rateLimitsByLimitId: null,
  };
}

function nextMonthStart(nowMs: number): number {
  const now = new Date(nowMs);
  return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1_000);
}

export function parseCopilotQuotaSnapshot(value: unknown): CopilotQuotaSnapshot | null {
  if (!isDynamicRecord(value)) return null;
  const { entitlementRequests, usedRequests, resetDate } = value;
  const overage = value.overage ?? 0;
  if (
    typeof entitlementRequests !== "number" ||
    !Number.isFinite(entitlementRequests) ||
    entitlementRequests <= 0 ||
    typeof usedRequests !== "number" ||
    !Number.isFinite(usedRequests) ||
    usedRequests < 0 ||
    typeof overage !== "number" ||
    !Number.isFinite(overage) ||
    overage < 0
  )
    return null;
  const remaining = Math.max(0, entitlementRequests - usedRequests);
  return {
    entitlementRequests,
    usedRequests,
    remainingPercentage: Math.max(0, Math.min(100, (remaining / entitlementRequests) * 100)),
    resetDate:
      typeof resetDate === "string" && resetDate.length > 0 && !Number.isNaN(Date.parse(resetDate)) ? resetDate : null,
  };
}

function parseCopilotQuotaResponse(value: unknown): CopilotQuotaSnapshot | null {
  if (!isDynamicRecord(value) || !isDynamicRecord(value.quotaSnapshots)) return null;
  return parseCopilotQuotaSnapshot(value.quotaSnapshots.premium_interactions);
}

function isCopilotSdkPing(value: unknown): boolean {
  return (
    isDynamicRecord(value) &&
    typeof value.protocolVersion === "number" &&
    value.protocolVersion >= MIN_COPILOT_SDK_PROTOCOL_VERSION
  );
}

/** Starts `copilot --headless --stdio`, sends `ping` and `account.getQuota`, and stops the process. */
export async function invokeCopilotQuotaRpc(
  launch: CopilotQuotaLaunch,
  signal: AbortSignal,
): Promise<{ ping: unknown; quota: unknown }> {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const target = cliSpawnTarget(launch.executable, [...QUOTA_FLAGS]);
  const child = spawn(target.command, target.args, {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
    cwd: launch.cwd ?? homedir(),
    env: { ...process.env, ...launch.env },
  });
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let buffer = Buffer.alloc(0);
  let ended = false;
  let stopPromise: Promise<void> | null = null;
  const stopChild = (): Promise<void> => {
    stopPromise ??= Effect.runPromise(stopProcessTree(child).pipe(Effect.catch(() => Effect.void)));
    return stopPromise;
  };
  const pending = new Map<number, { resolve: (value: DynamicRecord | null) => void; reject: (error: Error) => void }>();
  const fail = (error: Error) => {
    ended = true;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    void stopChild();
  };
  const write = (message: DynamicRecord) => {
    if (ended || child.stdin.destroyed) return;
    const body = Buffer.from(JSON.stringify(message), "utf8");
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n${body.toString("utf8")}`);
  };

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDOUT_BYTES) return fail(new Error("Copilot quota output exceeded limit."));
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const separator = buffer.indexOf("\r\n\r\n");
      if (separator < 0) return;
      const header = buffer.subarray(0, separator).toString("utf8");
      const lengthLine = header.split("\r\n").find((line) => line.toLowerCase().startsWith("content-length:"));
      const length = lengthLine ? Number.parseInt(lengthLine.slice("content-length:".length).trim(), 10) : Number.NaN;
      if (!Number.isInteger(length) || length <= 0 || length > MAX_STDOUT_BYTES)
        return fail(new Error("Copilot quota response has an invalid content length."));
      const end = separator + 4 + length;
      if (buffer.length < end) return;
      const body = buffer.subarray(separator + 4, end).toString("utf8");
      buffer = buffer.subarray(end);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return fail(new Error("Copilot quota response is not JSON."));
      }
      if (!isDynamicRecord(parsed)) return fail(new Error("Copilot quota response is not an object."));
      if (typeof parsed.method === "string") {
        // A request from the server: answer it so that the server does not wait.
        if (typeof parsed.id === "number")
          write({ jsonrpc: "2.0", id: parsed.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      if (typeof parsed.id !== "number") continue;
      const request = pending.get(parsed.id);
      if (!request) continue;
      pending.delete(parsed.id);
      if (parsed.error !== undefined) request.reject(new Error("Copilot quota request failed."));
      else request.resolve(isDynamicRecord(parsed.result) ? parsed.result : null);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR_BYTES) fail(new Error("Copilot quota diagnostics exceeded limit."));
  });
  child.on("error", () => fail(new Error("Copilot quota launch failed.")));
  child.on("exit", () => {
    if (pending.size > 0) fail(new Error("Copilot quota process stopped."));
    ended = true;
  });
  child.stdin.on("error", () => fail(new Error("Copilot quota request stream failed.")));
  const abort = () => fail(new DOMException("Aborted", "AbortError"));
  signal.addEventListener("abort", abort, { once: true });

  const request = (id: number, method: string): Promise<DynamicRecord | null> =>
    new Promise((resolve, reject) => {
      if (ended) return reject(new Error("Copilot quota process stopped."));
      pending.set(id, { resolve, reject });
      write({ jsonrpc: "2.0", id, method, params: {} });
    });

  const timeout = setTimeout(
    () => fail(new Error("Copilot quota request timed out.")),
    launch.timeoutMs ?? QUOTA_TIMEOUT_MS,
  );
  timeout.unref?.();
  try {
    const ping = await request(1, "ping");
    if (!isCopilotSdkPing(ping)) return { ping, quota: null };
    return { ping, quota: await request(2, "account.getQuota") };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    child.stdin.end();
    await stopChild();
  }
}

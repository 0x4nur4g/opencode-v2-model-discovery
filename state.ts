// Discovery state file: a disk snapshot of poll clocks/counts for `cat`-able
// observability, plus the last discovered model payloads so a restart inside a
// provider's cache TTL can repopulate the catalog without polling. The catalog
// is process-local (verified on opencode v2.0.3: no model/catalog table on disk,
// kv holds only the models.dev registry), so clocks alone cannot survive a
// restart — the models must. In-memory maps stay the source of truth; this file
// seeds clocks + models at startup and records successful cycles. Never
// credentials.
// @ts-ignore -- runtime builtin; local types keep compilation dependency-free.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
// @ts-ignore -- runtime builtin; local types keep compilation dependency-free.
import { homedir } from "node:os";
// @ts-ignore -- runtime builtin; local types keep compilation dependency-free.
import { dirname, join, resolve } from "node:path";
import { isRecord, LOG_PREFIX } from "./core.ts";
import { parseModelMetadata } from "./metadata.ts";
import type { ModelEntry } from "./metadata.ts";

export const STATE_FILE_ENV = "OPENCODE_MODELS_DISCOVERY_STATE_FILE";

export const STATE_FILE_VERSION = 2;

export const STATE_TRIGGERS = ["poll", "watch", "command"] as const;
export type StateTrigger = (typeof STATE_TRIGGERS)[number];

export interface ProviderStateEntry {
  lastSuccessAt: string; // ISO
  lastPolledAt: string; // ISO
  modelCount: number;
  cacheForSeconds: number | null;
  lastTrigger: StateTrigger;
  /** Last sanitized poll failure; absent after a successful poll. */
  lastError?: ProviderStateError;
  /** Last discovered payloads; absent/empty means nothing to rehydrate. */
  models?: ModelEntry[];
  /** Catalog row ids whose metadata this plugin merged; re-applied on restart. */
  mergedModelIds?: string[];
}

/**
 * Sanitized poll failure for the state file: a marker (`poll`, `poll-timeout`,
 * `status`, `response-parse`, `response-shape`, `pagination`,
 * `partial-catalog`) plus an HTTP status when one exists. Never carries URLs,
 * bodies, or credentials.
 */
export interface ProviderStateError {
  marker: string;
  status?: number;
  at: string; // ISO
}

export interface DiscoveryStateFile {
  version: 2;
  providers: Record<string, ProviderStateEntry>;
  lastRescanAt?: string;
}

export interface ProviderStateInput {
  lastSuccessMs?: number;
  lastPolledMs?: number;
  modelCount: number;
  cacheForSeconds: number | null;
  lastTrigger: StateTrigger;
  lastError?: ProviderStateError;
  models?: readonly ModelEntry[];
  mergedModelIds?: readonly string[];
}

function warnIgnored(reason: string): void {
  console.warn(`${LOG_PREFIX} state-file ignored (${reason}); continuing without persistence.`);
}

export function resolveStateFilePath(env: Record<string, string | undefined> = process.env): string {
  const override = env[STATE_FILE_ENV];
  if (override !== undefined && override.trim() !== "") return resolve(override.trim());
  const xdgState = env.XDG_STATE_HOME;
  const stateRoot =
    xdgState !== undefined && xdgState.trim() !== "" ? xdgState.trim() : join(homedir(), ".local", "state");
  return join(stateRoot, "opencode", "model-discovery", "state.json");
}

/**
 * Validate persisted model payloads before they can reach the catalog: ids must
 * be non-empty strings, names optional, and metadata must survive the same
 * parser the live path uses, so a hand-edited or truncated file can never inject
 * an invalid capabilities/limit/variants shape.
 */
function parseModels(value: unknown): ModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: ModelEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.trim() === "") continue;
    const name = typeof item.name === "string" && item.name !== "" ? item.name : undefined;
    const metadata = parseModelMetadata(item.metadata);
    parsed.push({
      id: item.id,
      ...(name !== undefined ? { name } : {}),
      ...(item.enrich === true ? { enrich: true as const } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

/** Tolerant parse of the merged-model id list: absent or malformed reads as none. */
function parseMergedModelIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  return ids.length > 0 ? ids : undefined;
}

/** Tolerant parse of lastError: absent or malformed reads as none. */
function parseStateError(value: unknown): ProviderStateError | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.marker !== "string" || value.marker.trim() === "") return undefined;
  if (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))) return undefined;
  const status =
    typeof value.status === "number" && Number.isInteger(value.status) ? value.status : undefined;
  return {
    marker: value.marker,
    ...(status !== undefined ? { status } : {}),
    at: value.at,
  };
}

function parseEntry(value: unknown): ProviderStateEntry | null {
  if (!isRecord(value)) return null;
  const { lastSuccessAt, lastPolledAt, modelCount, cacheForSeconds, lastTrigger } = value;
  if (typeof lastSuccessAt !== "string" || !Number.isFinite(Date.parse(lastSuccessAt))) return null;
  if (typeof lastPolledAt !== "string" || !Number.isFinite(Date.parse(lastPolledAt))) return null;
  if (typeof modelCount !== "number" || !Number.isInteger(modelCount) || modelCount < 0) return null;
  if (!(cacheForSeconds === null || (typeof cacheForSeconds === "number" && cacheForSeconds > 0))) return null;
  if (!STATE_TRIGGERS.includes(lastTrigger as StateTrigger)) return null;
  const models = parseModels(value.models);
  const mergedModelIds = parseMergedModelIds(value.mergedModelIds);
  const lastError = parseStateError(value.lastError);
  return {
    lastSuccessAt,
    lastPolledAt,
    modelCount,
    cacheForSeconds,
    lastTrigger: lastTrigger as StateTrigger,
    ...(lastError !== undefined ? { lastError } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(mergedModelIds !== undefined ? { mergedModelIds } : {}),
  };
}

export function loadStateFile(path: string): DiscoveryStateFile | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null; // ENOENT or unreadable: no state, cold start.
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnIgnored("unreadable");
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== STATE_FILE_VERSION || !isRecord(parsed.providers)) {
    warnIgnored("unsupported-shape");
    return null;
  }
  const providers: Record<string, ProviderStateEntry> = {};
  for (const [id, entry] of Object.entries(parsed.providers)) {
    const parsedEntry = parseEntry(entry);
    if (parsedEntry !== null) providers[id] = parsedEntry;
  }
  const lastRescanAt =
    typeof parsed.lastRescanAt === "string" && Number.isFinite(Date.parse(parsed.lastRescanAt))
      ? parsed.lastRescanAt
      : undefined;
  return {
    version: STATE_FILE_VERSION,
    providers,
    ...(lastRescanAt !== undefined ? { lastRescanAt } : {}),
  };
}

export function buildStateFile(
  inputs: ReadonlyMap<string, ProviderStateInput>,
  lastRescanAtMs?: number,
): DiscoveryStateFile {
  const providers: Record<string, ProviderStateEntry> = {};
  for (const [id, input] of inputs) {
    const models = input.models;
    providers[id] = {
      lastSuccessAt: new Date(input.lastSuccessMs ?? 0).toISOString(), // epoch = never succeeded
      lastPolledAt: new Date(input.lastPolledMs ?? 0).toISOString(),
      modelCount: input.modelCount,
      cacheForSeconds: input.cacheForSeconds,
      lastTrigger: input.lastTrigger,
      ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
      ...(models !== undefined && models.length > 0 ? { models: [...models] } : {}),
      ...(input.mergedModelIds !== undefined && input.mergedModelIds.length > 0
        ? { mergedModelIds: [...input.mergedModelIds] }
        : {}),
    };
  }
  const state: DiscoveryStateFile = { version: STATE_FILE_VERSION, providers };
  if (lastRescanAtMs !== undefined) state.lastRescanAt = new Date(lastRescanAtMs).toISOString();
  return state;
}

export const DEFAULT_STATE_LOCK_STALE_MS = 60_000;

export type StateLockResult =
  | { readonly status: "acquired"; readonly release: () => void }
  | { readonly status: "busy" }
  | { readonly status: "unavailable" };

export function resolveStateLockPath(statePath: string): string {
  return `${statePath}.lock`;
}

function inspectLockState(
  lockPath: string,
  now: number,
  staleMs: number,
): "active" | "stale" | "missing" {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (isRecord(parsed) && typeof parsed.at === "string") {
      const atMs = Date.parse(parsed.at);
      if (Number.isFinite(atMs)) return now - atMs >= staleMs ? "stale" : "active";
    }
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ENOENT") return "missing";
    // Empty mid-write or corrupt JSON; fall through to mtime check.
  }
  try {
    return now - statSync(lockPath).mtimeMs >= staleMs ? "stale" : "active";
  } catch (err) {
    return (err as { code?: unknown })?.code === "ENOENT" ? "missing" : "active";
  }
}

export function acquireStateLock(
  statePath: string,
  staleMs: number = DEFAULT_STATE_LOCK_STALE_MS,
  now: number = Date.now(),
): StateLockResult {
  const lockPath = resolveStateLockPath(statePath);
  const effectiveStaleMs = Math.max(1, Math.trunc(staleMs));
  const token = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 10)}`;
  const payload = `${JSON.stringify({ pid: process.pid, at: new Date(now).toISOString(), token })}\n`;
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    return { status: "unavailable" };
  }
  const tryCreate = (): "ok" | "exists" | "unavailable" => {
    try {
      writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      return "ok";
    } catch (err) {
      return (err as { code?: unknown })?.code === "EEXIST" ? "exists" : "unavailable";
    }
  };
  let attempt = tryCreate();
  if (attempt === "exists") {
    const lockState = inspectLockState(lockPath, now, effectiveStaleMs);
    if (lockState === "active") return { status: "busy" };
    if (lockState === "stale") {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Best-effort stale lock removal; retry still decides atomically.
      }
    }
    attempt = tryCreate();
    if (attempt === "exists") return { status: "busy" };
  }
  if (attempt === "unavailable") return { status: "unavailable" };
  return {
    status: "acquired",
    release: (): void => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
        if (isRecord(parsed) && parsed.token === token) rmSync(lockPath, { force: true });
      } catch {
        // Best-effort release; never throws or logs raw errors.
      }
    },
  };
}

export function writeStateFile(path: string, state: DiscoveryStateFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, path);
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup; never surface raw errors.
    }
  }
}

/** Merged-model ids recorded for a provider; absent or malformed reads as empty. */
export function mergedModelIdsFor(state: DiscoveryStateFile, providerID: string): string[] {
  const ids = state.providers[providerID]?.mergedModelIds;
  return Array.isArray(ids) ? [...ids] : [];
}

/** Pure setter: attach merged-model ids to a provider input for the next state write. */
export function withMergedModelIds(
  input: ProviderStateInput,
  modelIDs: readonly string[],
): ProviderStateInput {
  const next: ProviderStateInput = { ...input };
  if (modelIDs.length > 0) next.mergedModelIds = [...modelIDs];
  else delete next.mergedModelIds;
  return next;
}

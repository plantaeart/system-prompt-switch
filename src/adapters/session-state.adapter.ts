import * as fs from "node:fs";
import * as path from "node:path";
import { detectHost, resolveHostPaths } from "../core/paths";
import { replacePromptRefInList, resolveScope } from "../core/prompt-scope-label";
import { writeFileAtomic } from "../core/write-file-atomic";
import type { ActivePromptRef, PromptRefTarget } from "../core/types/active-prompt-ref.type";
import type { HostPlatform } from "../core/types/host-platform.type";
import { globalScopeFor } from "../core/types/prompt-scope.type";
import type { SessionPromptConfig } from "../core/types/session-prompt-config.type";
import type { SessionStatePort } from "../ports/session-state.port";

export interface SessionEntryProvider {
	getSessionId?(): string;
	getEntries?(): readonly unknown[];
}

export type AppendEntryFn = (customType: string, data?: unknown) => void;

const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 10;
const LOCK_STALE_MS = 5000;

export class SessionStateAdapter implements SessionStatePort {
	private readonly memoryCache = new Map<string, SessionPromptConfig>();
	private readonly stateFilePath: string;
	private holdingLock = false;
	private readonly host: HostPlatform;
	private cwd?: string;
	private appendEntryFn: AppendEntryFn | null = null;
	private entryProvider: SessionEntryProvider | null = null;

	constructor(customStatePath?: string) {
		this.stateFilePath = customStatePath ?? resolveHostPaths().statePath;
		this.host = detectHost();
	}

	setCwd(cwd: string): void {
		this.cwd = path.resolve(cwd);
	}

	setAppendEntryFn(fn: AppendEntryFn): void {
		this.appendEntryFn = fn;
	}

	setEntryProvider(provider: SessionEntryProvider): void {
		this.entryProvider = provider;
	}

	private readRawPersisted(): Record<string, SessionPromptConfig> {
		try {
			if (!fs.existsSync(this.stateFilePath)) return {};
			const raw = fs.readFileSync(this.stateFilePath, "utf-8");
			return JSON.parse(raw) as Record<string, SessionPromptConfig>;
		} catch {
			return {};
		}
	}

	private readAllPersisted(): Record<string, SessionPromptConfig> {
		return this.migrateLegacyScopes(this.readRawPersisted());
	}

	/** Rewrite bare "global" scopes on one config, in place. */
	private migrateConfigScopes(config: SessionPromptConfig): SessionPromptConfig {
		if (!config || typeof config !== "object") return config;

		config.scope = resolveScope(config.scope, this.host);
		if (Array.isArray(config.activePrompts)) {
			for (const ref of config.activePrompts) {
				ref.scope = resolveScope(ref.scope, this.host);
			}
		}
		return config;
	}

	/**
	 * Older sessions stored a bare "global" scope meaning "whatever host we
	 * detected". Scopes are host-explicit now, so rewrite those entries to the
	 * detected host and persist the file once, leaving no ambiguous value behind.
	 */
	private migrateLegacyScopes(
		all: Record<string, SessionPromptConfig>,
	): Record<string, SessionPromptConfig> {
		if (this.migrateInPlace(all)) {
			// Re-read under the lock so this write cannot overwrite a session another process just saved.
			this.withStateLock(() => {
				const fresh = this.readRawPersisted();
				if (this.migrateInPlace(fresh)) this.writeAllPersisted(fresh);
			});
		}
		return all;
	}

	/** Returns true when any scope changed. */
	private migrateInPlace(all: Record<string, SessionPromptConfig>): boolean {
		const before = JSON.stringify(all);
		for (const [key, config] of Object.entries(all)) {
			all[key] = this.migrateConfigScopes(config);
		}
		return JSON.stringify(all) !== before;
	}

	private writeAllPersisted(all: Record<string, SessionPromptConfig>): void {
		try {
			writeFileAtomic(this.stateFilePath, JSON.stringify(all, null, 2));
		} catch {
			// best effort persistence
		}
	}

	/**
	 * Serialise read-modify-write of sessions.json across omp processes with an
	 * atomic mkdir lock. Best effort like the rest of persistence: a lock that
	 * cannot be taken within the wait budget is skipped, and a stale one (crashed
	 * holder) is broken.
	 */
	private withStateLock<T>(fn: () => T): T {
		if (this.holdingLock) return fn(); // re-entrant: already inside the lock
		const lock = `${this.stateFilePath}.lock`;
		let held = false;
		try {
			fs.mkdirSync(path.dirname(lock), { recursive: true });
			const sleep = new Int32Array(new SharedArrayBuffer(4));
			for (let waited = 0; waited < LOCK_WAIT_MS; waited += LOCK_POLL_MS) {
				try {
					fs.mkdirSync(lock);
					held = true;
					break;
				} catch {
					try {
						if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
							// Random pause then re-check, so two breakers don't delete a lock the other just retook.
							Atomics.wait(sleep, 0, 0, 1 + Math.floor(Math.random() * LOCK_POLL_MS));
							if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
								fs.rmSync(lock, { recursive: true, force: true });
							}
							continue;
						}
					} catch {
						continue; // released between mkdir and stat: retry now
					}
					Atomics.wait(sleep, 0, 0, LOCK_POLL_MS);
				}
			}
		} catch {
			// lock unavailable: proceed unlocked
		}
		this.holdingLock = held;
		try {
			return fn();
		} finally {
			this.holdingLock = false;
			if (held) fs.rmSync(lock, { recursive: true, force: true });
		}
	}

	private readEntryProviderConfig(): SessionPromptConfig | null {
		if (!this.entryProvider?.getEntries) return null;
		try {
			const entries = this.entryProvider.getEntries();
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (
					entry &&
					typeof entry === "object" &&
					"customType" in entry &&
					entry.customType === "system-prompt-switch" &&
					"data" in entry &&
					entry.data &&
					typeof entry.data === "object"
				) {
					return this.migrateConfigScopes(entry.data as SessionPromptConfig);
				}
			}
		} catch {
			// fallback to persisted file
		}
		return null;
	}

	async getSessionConfig(sessionId: string): Promise<SessionPromptConfig | null> {
		// An id the host has not assigned yet means we cannot trust any stored
		// state. Treating it as "no config" makes the caller start fresh instead
		// of sharing one bucket across sessions.
		if (!sessionId) return null;
		const key = sessionId;

		// Always compare persisted sessions.json, in-memory cache, and Pi session
		// JSONL by monotonic updatedAt so cross-process syncs win even when two
		// processes write within the same millisecond or filesystem mtime tick.
		const cached = this.memoryCache.get(key) ?? null;
		const jsonlConfig = this.readEntryProviderConfig();
		const diskConfig = this.readAllPersisted()[key] ?? null;

		let resolved: SessionPromptConfig | null = null;
		const candidates = [cached, jsonlConfig, diskConfig].filter(
			(c): c is SessionPromptConfig => c !== null,
		);
		for (const candidate of candidates) {
			if (!resolved || (candidate.updatedAt ?? 0) > (resolved.updatedAt ?? 0)) {
				resolved = candidate;
			}
		}

		if (resolved) {
			this.memoryCache.set(key, resolved);
			return resolved;
		}

		return null;
	}

	async setSessionConfig(
		sessionId: string,
		config: SessionPromptConfig,
	): Promise<void> {
		if (!sessionId) return;
		const key = sessionId;
		this.withStateLock(() => this.setSessionConfigLocked(key, config));
	}

	private setSessionConfigLocked(key: string, config: SessionPromptConfig): void {
		const all = this.readAllPersisted();
		const prevUpdatedAt = Math.max(
			this.memoryCache.get(key)?.updatedAt ?? 0,
			all[key]?.updatedAt ?? 0,
		);
		const stamped: SessionPromptConfig = {
			...config,
			...(this.cwd && !config.cwd ? { cwd: this.cwd } : {}),
			updatedAt: config.updatedAt ?? Math.max(Date.now(), prevUpdatedAt + 1),
		};

		// Update in-memory cache
		this.memoryCache.set(key, stamped);

		// Append entry into Pi session JSONL
		if (this.appendEntryFn) {
			try {
				this.appendEntryFn("system-prompt-switch", stamped);
			} catch {
				// best effort
			}
		}

		// Persist to sessions.json indexed by sessionId
		all[key] = stamped;
		this.writeAllPersisted(all);
	}

	async syncPromptReferences(
		from: PromptRefTarget,
		to: PromptRefTarget | null,
	): Promise<void> {
		this.withStateLock(() => this.syncPromptReferencesLocked(from, to));
	}

	private syncPromptReferencesLocked(
		from: PromptRefTarget,
		to: PromptRefTarget | null,
	): void {
		const all = this.readAllPersisted();
		const now = Date.now();
		let anyChanged = false;

		for (const [sid, config] of Object.entries(all)) {
			const activeList: ActivePromptRef[] =
				config.activePrompts && config.activePrompts.length > 0
					? config.activePrompts
					: config.file
						? [
								{
									name: config.file,
									scope: config.scope ?? globalScopeFor(this.host),
								},
							]
						: [];
			if (activeList.length === 0) continue;

			const { refs, changed } = replacePromptRefInList(
				activeList,
				from,
				to,
				config.cwd,
			);
			if (!changed) continue;

			anyChanged = true;
			const updated: SessionPromptConfig = {
				...config,
				activePrompts: refs,
				file: refs[0]?.name ?? null,
				scope: refs[0]?.scope,
				updatedAt: Math.max(now, (config.updatedAt ?? 0) + 1),
			};
			all[sid] = updated;
			if (this.memoryCache.has(sid)) {
				this.memoryCache.set(sid, updated);
			}
		}

		if (anyChanged) {
			this.writeAllPersisted(all);
		}
	}
}

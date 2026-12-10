import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHostPaths } from "../core/paths";
import { replacePromptRefInList } from "../core/prompt-scope-label";
import type { ActivePromptRef, PromptRefTarget } from "../core/types/active-prompt-ref.type";
import type { DefaultPromptPort } from "../ports/default-prompt.port";

type DefaultsFile = Record<string, ActivePromptRef[] | ActivePromptRef | null>;

/** Stores one default per project (keyed by absolute cwd) in defaults.json beside the session state. */
export class DefaultPromptAdapter implements DefaultPromptPort {
	private readonly filePath: string;
	private key = "";

	constructor(customFilePath?: string) {
		this.filePath =
			customFilePath ?? path.join(path.dirname(resolveHostPaths().statePath), "defaults.json");
	}

	setCwd(cwd: string): void {
		this.key = path.resolve(cwd);
	}

	private readAll(): DefaultsFile {
		try {
			return JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as DefaultsFile;
		} catch {
			return {};
		}
	}

	async get(): Promise<ActivePromptRef[] | null | undefined> {
		const val = this.readAll()[this.key];
		if (!val) return val as null | undefined;
		return Array.isArray(val) ? val : [val];
	}

	private writeAll(all: DefaultsFile): void {
		fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
		// Temp file + rename: a crash mid-write never leaves a half-written file.
		const tmp = `${this.filePath}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(all, null, 2), "utf-8");
		fs.renameSync(tmp, this.filePath);
	}

	async set(refs: ActivePromptRef[] | ActivePromptRef | null | undefined): Promise<void> {
		try {
			const all = this.readAll();
			if (refs === undefined) {
				delete all[this.key];
			} else if (refs === null) {
				all[this.key] = null;
			} else {
				all[this.key] = Array.isArray(refs) ? refs : [refs];
			}
			this.writeAll(all);
		} catch {
			// best effort persistence, same as session state
		}
	}

	async syncPromptReferences(
		from: PromptRefTarget,
		to: PromptRefTarget | null,
	): Promise<void> {
		try {
			const all = this.readAll();
			let anyChanged = false;

			for (const [projectKey, rawVal] of Object.entries(all)) {
				if (!rawVal) continue;
				const current = Array.isArray(rawVal) ? rawVal : [rawVal];
				const { refs, changed } = replacePromptRefInList(
					current,
					from,
					to,
					projectKey,
				);
				if (!changed) continue;
				anyChanged = true;
				if (refs.length === 0) {
					delete all[projectKey];
				} else {
					all[projectKey] = refs;
				}
			}

			if (anyChanged) {
				this.writeAll(all);
			}
		} catch {
			// best effort persistence, same as set
		}
	}
}

import { replacePromptRefInList } from "../../src/core/prompt-scope-label";
import type { ActivePromptRef, PromptRefTarget } from "../../src/core/types/active-prompt-ref.type";
import type { DefaultPromptPort } from "../../src/ports/default-prompt.port";

export class MemoryDefaultPrompt implements DefaultPromptPort {
	value: ActivePromptRef[] | null | undefined;
	syncCalls: Array<{ from: PromptRefTarget; to: PromptRefTarget | null }> = [];
	localDir = "/prompts/local";
	async get(): Promise<ActivePromptRef[] | null | undefined> {
		return this.value;
	}
	async set(refs: ActivePromptRef[] | ActivePromptRef | null | undefined): Promise<void> {
		if (refs === undefined || refs === null) {
			this.value = refs;
		} else {
			// A snapshot, like the JSON file the real adapter writes: later edits to the caller's array must not leak in.
			this.value = Array.isArray(refs) ? [...refs] : [refs];
		}
	}
	async syncPromptReferences(from: PromptRefTarget, to: PromptRefTarget | null): Promise<void> {
		this.syncCalls.push({ from, to });
		if (!this.value || this.value.length === 0) return;
		const { refs, changed } = replacePromptRefInList(
			this.value,
			from,
			to,
			undefined,
			this.localDir,
		);
		if (changed) {
			this.value = refs.length > 0 ? refs : undefined;
		}
	}
	setCwd(): void {}
}

import type { ActivePromptRef, PromptRefTarget } from "../core/types/active-prompt-ref.type";

/**
 * The prompt a new session in the current project starts with.
 * `undefined` = never chosen (show the picker), `null` = chose (None).
 */
export interface DefaultPromptPort {
	get(): Promise<ActivePromptRef[] | null | undefined>;
	/** `undefined` forgets the default. */
	set(refs: ActivePromptRef[] | ActivePromptRef | null | undefined): Promise<void>;
	/** Update or remove references matching `from` across every persisted project default. */
	syncPromptReferences?(from: PromptRefTarget, to: PromptRefTarget | null): Promise<void>;
	/** Scopes the default to a project; called on every host event like StoragePort.setCwd. */
	setCwd(cwd: string): void;
}

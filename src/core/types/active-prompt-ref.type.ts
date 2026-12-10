import type { PromptScope } from "./prompt-scope.type";

export interface PromptRefTarget {
	name: string;
	scope: PromptScope;
	/** Concrete directory when needed to disambiguate local prompts across ancestors. */
	sourceDir?: string;
}

export interface ActivePromptRef {
	name: string;
	scope: PromptScope;
	/** Concrete directory when needed to disambiguate local prompts across ancestors. */
	sourceDir?: string;
	// ponytail: true when this entry was pushed by /sps-inject and must be
	// consumed (removed) after the next resolvePromptForTurn. Omitted on
	// entries that are permanent (selected via /sps-select).
	injected?: boolean;
}

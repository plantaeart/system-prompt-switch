import type { PromptScope } from "./prompt-scope.type";

export interface PromptFileInfo {
	name: string;
	path: string;
	scope: PromptScope;
	sizeChars: number;
	modifiedAt: number;
	/** Directory containing this prompt file. */
	sourceDir?: string;
	/** True when discovered in an ancestor directory rather than the current `cwd` local dir. */
	inherited?: boolean;
	/** Display label for the scope/origin (e.g. "local", "local:↑1 B", "omp", "pi"). */
	originLabel?: string;
}

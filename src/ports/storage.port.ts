import type { PromptFileInfo } from "../core/types/prompt-file-info.type";
import type { PromptScope } from "../core/types/prompt-scope.type";

export interface StoragePort {
	list(): Promise<PromptFileInfo[]>;
	read(name: string, scope?: PromptScope, sourceDir?: string): Promise<string | null>;
	write(name: string, content: string, scope?: PromptScope, sourceDir?: string): Promise<void>;
	rename?(oldName: string, newName: string, scope?: PromptScope, sourceDir?: string): Promise<boolean>;
	delete(name: string, scope?: PromptScope, sourceDir?: string): Promise<boolean>;
	/** Global dir for a host scope; defaults to the detected host's dir. */
	getGlobalDirectory(scope?: PromptScope): string;
	getLocalDirectory(): string;
	/** Current local directory followed by existing ancestor local directories (nearest first). */
	getLocalDirectories?(): string[];
	setCwd(cwd: string): void;
}

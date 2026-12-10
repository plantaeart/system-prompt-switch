import type { PromptRefTarget, SessionPromptConfig } from "../core/types";

export interface SessionStatePort {
	getSessionConfig(sessionId: string): Promise<SessionPromptConfig | null>;
	setSessionConfig(sessionId: string, config: SessionPromptConfig): Promise<void>;
	setCwd?(cwd: string): void;
	/** Update or remove references matching `from` across all persisted sessions. */
	syncPromptReferences?(from: PromptRefTarget, to: PromptRefTarget | null): Promise<void>;
}

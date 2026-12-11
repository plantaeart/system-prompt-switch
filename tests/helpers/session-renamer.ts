// Child process for session-state-lock.test.ts: renames old.md -> new.md in every stored session, repeatedly.
import { SessionStateAdapter } from "../../src/adapters/session-state.adapter";

const [statePath, rounds] = process.argv.slice(2);
const adapter = new SessionStateAdapter(statePath);
for (let i = 0; i < Number(rounds); i++) {
	await adapter.syncPromptReferences({ name: "old.md", scope: "local" } as never, { name: "new.md", scope: "local" } as never);
}

// Child process for session-state-lock.test.ts: writes N sessions into one shared state file.
import { SessionStateAdapter } from "../../src/adapters/session-state.adapter";

const [statePath, prefix, count] = process.argv.slice(2);
const adapter = new SessionStateAdapter(statePath);
for (let i = 0; i < Number(count); i++) {
	await adapter.setSessionConfig(`${prefix}-${i}`, { enabled: true, file: `${prefix}.md` } as never);
}

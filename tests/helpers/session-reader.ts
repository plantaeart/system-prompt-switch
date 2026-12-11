// Child process for session-state-lock.test.ts: exits 1 if it ever sees a torn/unparseable sessions.json.
import * as fs from "node:fs";

const [statePath, ms] = process.argv.slice(2);
const end = Date.now() + Number(ms);
while (Date.now() < end) {
	try {
		JSON.parse(fs.readFileSync(statePath, "utf-8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") process.exit(1);
	}
}

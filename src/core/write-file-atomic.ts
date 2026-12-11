import * as fs from "node:fs";
import * as path from "node:path";

/** Temp file + rename: a crash or a concurrent reader never sees a half-written file. */
export function writeFileAtomic(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content, "utf-8");
	fs.renameSync(tmp, filePath);
}

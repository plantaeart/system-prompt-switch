import * as os from "node:os";
import * as path from "node:path";
import type { HostPaths } from "./types/host-paths.type";
import { HostPlatform } from "./types/host-platform.type";

export function detectHost(
	env: Record<string, string | undefined> = process.env,
	argv: string[] = process.argv,
): HostPlatform {
	// Explicit override wins over every heuristic, so a misdetected host is
	// always recoverable without editing code.
	const forced = env.SPS_HOST?.trim().toLowerCase();
	if (forced === HostPlatform.Omp || forced === HostPlatform.Pi) {
		return forced;
	}
	if (env.OMPCODE === "1") {
		return HostPlatform.Omp;
	}
	const hasOmpInArgv = argv.some((arg) => {
		const base = path.basename(arg);
		return base === HostPlatform.Omp || base.startsWith("omp-");
	});
	if (hasOmpInArgv) {
		return HostPlatform.Omp;
	}
	return HostPlatform.Pi;
}

/** Compare two filesystem paths for equality after resolving, case-insensitively on Windows. */
export function sameFsPath(a: string, b: string): boolean {
	const normA = path.resolve(a);
	const normB = path.resolve(b);
	return process.platform === "win32"
		? normA.toLowerCase() === normB.toLowerCase()
		: normA === normB;
}

/** Return the `.agents/system-prompts-switch` directory path for a given project root. */
export function localPromptDirForProject(projectRoot: string): string {
	return path.join(path.resolve(projectRoot), ".agents", "system-prompts-switch");
}

/**
 * Resolve local prompt directories from `cwd` upward to the filesystem root
 * (nearest first: `C` -> `B` -> `A` -> ...). When `SPS_LOCAL_PROMPT_DIR` is
 * set, returns only that explicit override directory.
 */
export function resolveLocalPromptDirs(
	cwd: string = process.cwd(),
	env: Record<string, string | undefined> = process.env,
): string[] {
	const envLocalDir = env.SPS_LOCAL_PROMPT_DIR?.trim();
	if (envLocalDir && envLocalDir.length > 0) {
		return [envLocalDir];
	}

	const dirs: string[] = [];
	let current = path.resolve(cwd);
	while (true) {
		dirs.push(path.join(current, ".agents", "system-prompts-switch"));
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return dirs;
}

export function resolveHostPaths(
	cwd: string = process.cwd(),
	env: Record<string, string | undefined> = process.env,
	argv: string[] = process.argv,
): HostPaths {
	const host = detectHost(env, argv);
	const home = os.homedir();

	const envGlobalDir = env.SPS_PROMPT_DIR?.trim() || env.SYSTEM_PROMPT_DIR?.trim();
	// ponytail: both host dirs are always resolved. A shared SPS_PROMPT_DIR
	// override applies to the detected host only, so the other host keeps its
	// own real location instead of silently sharing one.
	const ompGlobalPromptDir =
		host === HostPlatform.Omp && envGlobalDir
			? envGlobalDir
			: path.join(home, ".omp", "agent", "system-prompts-switch");
	const piGlobalPromptDir =
		host === HostPlatform.Pi && envGlobalDir
			? envGlobalDir
			: path.join(home, ".pi", "agent", "system-prompts-switch");
	const globalPromptDir = host === HostPlatform.Omp ? ompGlobalPromptDir : piGlobalPromptDir;

	const envLocalDir = env.SPS_LOCAL_PROMPT_DIR?.trim();
	const localPromptDir =
		envLocalDir && envLocalDir.length > 0
			? envLocalDir
			: path.join(cwd, ".agents", "system-prompts-switch");

	const envStatePath =
		env.SPS_STATE_PATH?.trim() || env.PI_SYSTEM_PROMPT_STATE_PATH?.trim();
	const statePath =
		envStatePath && envStatePath.length > 0
			? envStatePath
			: path.join(
					home,
					host === HostPlatform.Omp ? ".omp" : ".pi",
					"agent",
					"state",
					"system-prompt-switch",
					"sessions.json",
				);

	return {
		host,
		globalPromptDir,
		ompGlobalPromptDir,
		piGlobalPromptDir,
		localPromptDir,
		statePath,
	};
}

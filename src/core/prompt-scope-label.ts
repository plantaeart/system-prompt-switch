import * as path from "node:path";
import { localPromptDirForProject, sameFsPath } from "./paths";
import type { ActivePromptRef, PromptRefTarget } from "./types/active-prompt-ref.type";
import { HostPlatform } from "./types/host-platform.type";
import {
	LegacyPromptScope,
	globalScopeFor,
	PromptScope,
} from "./types/prompt-scope.type";

/**
 * Short labels shown in the modals, the widget, and the built prompt. The keys
 * are the strings parseOption sees in an option line like "[omp] name.md".
 */
export const SCOPE_BY_LABEL = {
	local: PromptScope.Local,
	omp: PromptScope.GlobalOmp,
	pi: PromptScope.GlobalPi,
} as const satisfies Record<string, PromptScope>;

const LABEL_BY_SCOPE: Record<PromptScope, string> = {
	[PromptScope.Local]: "local",
	[PromptScope.GlobalOmp]: "omp",
	[PromptScope.GlobalPi]: "pi",
};

/**
 * Render a scope the way the UI shows it. Accepts a string because this runs at
 * the parse boundary, where the value came from stored JSON.
 */
export function formatScope(scope: PromptScope | LegacyPromptScope | string): string {
	return LABEL_BY_SCOPE[scope as PromptScope] ?? String(scope);
}

/**
 * Map a scope read from persisted JSON onto a host-explicit one. Anything that
 * is not already explicit — including the bare legacy "global" older sessions
 * wrote — resolves to the detected host.
 */
export function resolveScope(
	scope: PromptScope | LegacyPromptScope | string | undefined,
	host: HostPlatform,
): PromptScope {
	if (scope === PromptScope.GlobalOmp || scope === PromptScope.GlobalPi) {
		return scope;
	}
	if (scope === PromptScope.Local) {
		return PromptScope.Local;
	}
	return globalScopeFor(host);
}

/**
 * Format the display origin label for a local prompt directory relative to
 * the current working directory's local prompt dir (`"local"` for current,
 * `"local:↑1 B"` for parent `B`, `"local:↑2 A"` for grandparent `A`, etc.).
 */
export function formatLocalOrigin(
	sourceDir: string | undefined,
	currentLocalDir: string,
): string {
	if (!sourceDir || sameFsPath(sourceDir, currentLocalDir)) {
		return "local";
	}
	const isStandardLayout = (dir: string) =>
		path.basename(dir) === "system-prompts-switch" &&
		path.basename(path.dirname(dir)) === ".agents";
	const resolvedSource = path.resolve(sourceDir);
	const resolvedCurrent = path.resolve(currentLocalDir);
	const baseSource = isStandardLayout(resolvedSource)
		? path.dirname(path.dirname(resolvedSource))
		: resolvedSource;
	const baseCurrent = isStandardLayout(resolvedCurrent)
		? path.dirname(path.dirname(resolvedCurrent))
		: resolvedCurrent;
	const rel = path.relative(baseCurrent, baseSource).replaceAll("\\", "/");
	if (!rel || rel === ".") {
		return "local";
	}
	const parts = rel.split("/").filter(Boolean);
	if (parts.length > 0 && parts.every((part) => part === "..")) {
		const baseName = path.basename(baseSource);
		const rootName = path.parse(baseSource).root.replace(/[\\/]+$/, "") || "/";
		return `local:↑${parts.length} ${baseName || rootName}`;
	}
	return `local:${rel}`;
}

/**
 * Format the display label for any prompt reference (e.g. `"local"`,
 * `"local:↑1 B"`, `"omp"`, `"pi"`).
 */
export function formatOriginLabel(
	scope: PromptScope,
	sourceDir: string | undefined,
	currentLocalDir: string,
): string {
	if (scope === PromptScope.Local) {
		return formatLocalOrigin(sourceDir, currentLocalDir);
	}
	return formatScope(scope);
}

/**
 * Parse a bracket-prefixed option label such as `"[local:↑1 B] rules.md"` or
 * `"[omp] coder.md"`.
 */
export function parseScopedOptionLabel(option: string): {
	name: string;
	scope?: PromptScope;
	originLabel?: string;
} {
	const clean = option.replace(/\s+✓$/, "").trim();
	const match = clean.match(/^\[(local(?::[^\]]+)?|omp|pi)\]\s+(.+)$/);
	if (!match) {
		return { name: clean };
	}
	const originLabel = match[1];
	const scope =
		originLabel === "omp"
			? PromptScope.GlobalOmp
			: originLabel === "pi"
				? PromptScope.GlobalPi
				: PromptScope.Local;
	return {
		name: match[2].trim(),
		scope,
		originLabel,
	};
}

/**
 * Check whether an `ActivePromptRef` points to the same underlying file as
 * `target`, resolving omitted local `sourceDir` against `localDir` or
 * `projectCwd` when given.
 */
export function matchesPromptRef(
	ref: ActivePromptRef,
	target: PromptRefTarget,
	projectCwd?: string,
	localDir?: string,
): boolean {
	if (ref.name !== target.name || ref.scope !== target.scope) {
		return false;
	}
	if (target.scope !== PromptScope.Local) {
		return true;
	}
	if (!target.sourceDir) {
		return !ref.sourceDir;
	}
	const refDir =
		ref.sourceDir ??
		localDir ??
		(projectCwd ? localPromptDirForProject(projectCwd) : undefined);
	return refDir ? sameFsPath(refDir, target.sourceDir) : false;
}

function samePromptRef(
	a: ActivePromptRef,
	b: ActivePromptRef,
	projectCwd?: string,
	localDir?: string,
): boolean {
	if (a.name !== b.name || a.scope !== b.scope) return false;
	if (a.scope !== PromptScope.Local) return true;
	const fallbackDir =
		localDir ?? (projectCwd ? localPromptDirForProject(projectCwd) : undefined);
	const dirA = a.sourceDir ?? fallbackDir;
	const dirB = b.sourceDir ?? fallbackDir;
	if (!dirA && !dirB) return true;
	if (!dirA || !dirB) return false;
	return sameFsPath(dirA, dirB);
}

function buildUpdatedRef(
	target: PromptRefTarget,
	projectCwd?: string,
	existing?: ActivePromptRef,
	localDir?: string,
): ActivePromptRef {
	const updated: ActivePromptRef = {
		name: target.name,
		scope: target.scope,
	};
	const baseLocalDir =
		localDir ?? (projectCwd ? localPromptDirForProject(projectCwd) : undefined);
	if (
		target.scope === PromptScope.Local &&
		target.sourceDir &&
		(!baseLocalDir || !sameFsPath(target.sourceDir, baseLocalDir))
	) {
		updated.sourceDir = target.sourceDir;
	}
	if (existing?.injected) {
		updated.injected = true;
	}
	return updated;
}

/**
 * Replace or remove every occurrence of `from` in `refs`, deduplicating if `to`
 * is already present in the list.
 */
export function replacePromptRefInList(
	refs: ActivePromptRef[],
	from: PromptRefTarget,
	to: PromptRefTarget | null,
	projectCwd?: string,
	localDir?: string,
): { refs: ActivePromptRef[]; changed: boolean } {
	let changed = false;
	const next: ActivePromptRef[] = [];

	for (const ref of refs) {
		if (!matchesPromptRef(ref, from, projectCwd, localDir)) {
			if (!next.some((existing) => samePromptRef(existing, ref, projectCwd, localDir))) {
				next.push(ref);
			}
			continue;
		}
		changed = true;
		if (to === null) {
			continue;
		}
		const replacement = buildUpdatedRef(to, projectCwd, ref, localDir);
		const dupIndex = next.findIndex((existing) =>
			samePromptRef(existing, replacement, projectCwd, localDir),
		);
		if (dupIndex === -1) {
			next.push(replacement);
		} else if (!replacement.injected && next[dupIndex].injected) {
			next[dupIndex] = replacement;
		}
	}

	return { refs: next, changed };
}

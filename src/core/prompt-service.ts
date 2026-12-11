import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger";
import { detectHost, sameFsPath } from "./paths";
import { buildSystemPrompt } from "./prompt-builder";
import {
	formatLocalOrigin,
	formatOriginLabel,
	formatScope,
	parseScopedOptionLabel,
	replacePromptRefInList,
	resolveScope,
} from "./prompt-scope-label";
import type { ActivePromptRef, PromptRefTarget } from "./types/active-prompt-ref.type";
import type { HostPlatform } from "./types/host-platform.type";
import type {
	BuildPromptInput,
	CustomPromptChunk,
} from "./types/build-prompt-input.type";
import type { MergeMode } from "./types/merge-mode.type";
import type { PromptFileInfo } from "./types/prompt-file-info.type";
import { globalScopeFor, PromptScope } from "./types/prompt-scope.type";
import type { SessionPromptConfig } from "./types/session-prompt-config.type";
import type { DefaultPromptPort } from "../ports/default-prompt.port";
import type { SessionStatePort } from "../ports/session-state.port";
import type { StoragePort } from "../ports/storage.port";
import type { UIPort, MultiSelectItem, SelectPromptToEditResult } from "../ports/ui.port";

export const NONE_OPTION = "(None / Default)";
export const CREATE_NEW_OPTION = "+ Create new prompt...";
export const CREATE_NEW_OMP_OPTION = "+ Create new [omp] prompt (~/.omp/agent/...)";
export const CREATE_NEW_PI_OPTION = "+ Create new [pi] prompt (~/.pi/agent/...)";
export const CREATE_NEW_LOCAL_OPTION = "+ Create new [local] prompt (.agents/...)";

/**
 * The three scope destinations shown by every "where should this go?" picker.
 * Shared by /sps-new and /sps-move so both name a scope the same way. Exported
 * so tests pick the exact label the picker offers instead of guessing one.
 */
export const SCOPE_DESTINATIONS: ReadonlyArray<{
	label: string;
	scope: PromptScope;
}> = [
	{ label: "[omp] User home (~/.omp/agent/system-prompts-switch/)", scope: PromptScope.GlobalOmp },
	{ label: "[pi] User home (~/.pi/agent/system-prompts-switch/)", scope: PromptScope.GlobalPi },
	{ label: "[local] Current repo (.agents/system-prompts-switch/)", scope: PromptScope.Local },
];

/** Short labels shown in the modals. */
export { SCOPE_BY_LABEL, formatScope, resolveScope } from "./prompt-scope-label";

// ponytail: the agent-context chunk is loaded from a markdown template so it can
// be edited without touching code. Path is resolved relative to the source file
// so the bundle works whether the package is run from source, from a tgz, or
// from a symlinked node_modules tree.
const EXTENSION_CONTEXT_TEMPLATE_PATH = fileURLToPath(
	new URL("../../assets/templates/extension-context.md", import.meta.url),
);

function loadExtensionContextTemplate(): string {
	try {
		return fs.readFileSync(EXTENSION_CONTEXT_TEMPLATE_PATH, "utf-8");
	} catch (err) {
		logger.warn(
			"EXTENSION_CONTEXT_LOAD_FAILED",
			"Could not load extension-context template; falling back to minimal stub",
			{
				path: EXTENSION_CONTEXT_TEMPLATE_PATH,
				error: err instanceof Error ? err.message : String(err),
			},
		);
		return [
			"# System Prompt Switch",
			"",
			"- Active prompt(s): {activePrompts}",
			"- Mode: {mode}",
			"- Active prompt chunk follows.",
		].join("\n");
	}
}

function renderExtensionContext(
	template: string,
	activePrompts: ActivePromptRef[],
	mode: MergeMode,
	currentLocalDir: string,
): string {
	const activeLine =
		activePrompts.length > 0
			? activePrompts
					.map(
						(p) =>
							`[${formatOriginLabel(p.scope, p.sourceDir, currentLocalDir)}] ${p.name}`,
					)
					.join(", ")
			: "(none)";
	return template
		.replaceAll("{activePrompts}", activeLine)
		.replaceAll("{mode}", mode);
}

interface MoveDestination {
	label: string;
	scope: PromptScope;
	sourceDir?: string;
}

export interface ResolvedSessionPromptConfig extends SessionPromptConfig {
	activePrompts: ActivePromptRef[];
}

const CREATE_ACTION_SCOPE = {
	"create-local": PromptScope.Local,
	"create-omp": PromptScope.GlobalOmp,
	"create-pi": PromptScope.GlobalPi,
} as const;

export class PromptService {
	private readonly host: HostPlatform;

	constructor(
		private readonly storage: StoragePort,
		private readonly sessionState: SessionStatePort,
		private readonly ui: UIPort,
		private readonly defaultPrompt: DefaultPromptPort,
	) {
		this.host = detectHost();
	}

	async getCurrentConfig(sessionId: string): Promise<ResolvedSessionPromptConfig> {
		const existing = await this.sessionState.getSessionConfig(sessionId);
		if (existing) {
			// Scopes are already host-explicit: SessionStateAdapter migrates any
			// legacy bare "global" on read, so nothing to resolve here.
			const activePrompts: ActivePromptRef[] =
				existing.activePrompts && existing.activePrompts.length > 0
					? existing.activePrompts
					: existing.file
						? [
								{
									name: existing.file,
									scope: existing.scope ?? globalScopeFor(this.host),
								},
							]
						: [];
			return { ...existing, activePrompts };
		}
		const fallback: ResolvedSessionPromptConfig = {
			file: null,
			scope: undefined,
			activePrompts: [],
			mode: "append",
			enabled: true,
		};
		await this.sessionState.setSessionConfig(sessionId, fallback);
		return fallback;
	}

	async updateStatus(sessionId: string): Promise<void> {
		if (!this.ui.hasUI()) return;
		const config = await this.getCurrentConfig(sessionId);

		if (!config.enabled) {
			this.ui.setWidget([
				`╭─ 🎯 Active Prompt: (disabled) (${config.mode} mode) ─╮`,
			]);
			return;
		}

		// Injections last one turn, so the banner hides them; the primary (index 0) is always shown.
		const activeList = config.activePrompts.filter((p, i) => !p.injected || i === 0);
		const label =
			activeList.length > 0
				? activeList
						.map((p) => `[${this.formatRefLabel(p)}] ${p.name}`)
						.join(" + ")
				: "(none)";

		this.ui.setWidget([
			`╭─ 🎯 Active Prompt: ${label} (${config.mode} mode) ─╮`,
		]);
	}

	private formatRefLabel(ref: {
		scope: PromptScope;
		sourceDir?: string;
	}): string {
		return formatOriginLabel(
			ref.scope,
			ref.sourceDir,
			this.storage.getLocalDirectory(),
		);
	}

	private formatFileLabel(file: PromptFileInfo): string {
		return (
			file.originLabel ??
			formatOriginLabel(
				file.scope,
				file.sourceDir,
				this.storage.getLocalDirectory(),
			)
		);
	}

	private targetDirFor(scope: PromptScope, sourceDir?: string): string {
		if (scope === PromptScope.Local) {
			return sourceDir ?? this.storage.getLocalDirectory();
		}
		return this.storage.getGlobalDirectory(scope);
	}

	private toActiveRef(file: PromptFileInfo): ActivePromptRef {
		if (file.scope === PromptScope.Local && file.inherited && file.sourceDir) {
			return {
				name: file.name,
				scope: file.scope,
				sourceDir: file.sourceDir,
			};
		}
		return { name: file.name, scope: file.scope };
	}

	private toPromptTarget(file: PromptFileInfo): PromptRefTarget {
		if (file.scope === PromptScope.Local) {
			return {
				name: file.name,
				scope: file.scope,
				sourceDir: file.sourceDir ?? this.storage.getLocalDirectory(),
			};
		}
		return { name: file.name, scope: file.scope };
	}

	private isRefMatchingFile(ref: ActivePromptRef, file: PromptFileInfo): boolean {
		if (ref.name !== file.name || ref.scope !== file.scope) return false;
		if (file.scope !== PromptScope.Local) return true;
		if (ref.sourceDir && file.sourceDir) {
			return sameFsPath(ref.sourceDir, file.sourceDir);
		}
		if (ref.sourceDir) {
			return sameFsPath(ref.sourceDir, this.storage.getLocalDirectory());
		}
		return !file.inherited;
	}

	private findFileForOption(
		option: string,
		files: PromptFileInfo[],
	): PromptFileInfo | undefined {
		const parsed = this.parseOption(option);
		if (parsed.originLabel) {
			return files.find(
				(f) =>
					f.name === parsed.name &&
					this.formatFileLabel(f) === parsed.originLabel,
			);
		}
		if (parsed.scope) {
			return files.find(
				(f) => f.name === parsed.name && f.scope === parsed.scope,
			);
		}
		return files.find((f) => f.name === parsed.name);
	}

	private async syncCrossDirectoryReferences(
		from: PromptRefTarget,
		to: PromptRefTarget | null,
		sessionId?: string,
	): Promise<void> {
		const localDir = this.storage.getLocalDirectory();
		if (typeof this.sessionState.syncPromptReferences === "function") {
			await this.sessionState.syncPromptReferences(from, to);
		} else if (sessionId) {
			const config = await this.getCurrentConfig(sessionId);
			const { refs, changed } = replacePromptRefInList(
				config.activePrompts,
				from,
				to,
				undefined,
				localDir,
			);
			if (changed) {
				config.activePrompts = refs;
				config.file = refs[0]?.name ?? null;
				config.scope = refs[0]?.scope;
				await this.sessionState.setSessionConfig(sessionId, config);
			}
		}

		if (typeof this.defaultPrompt.syncPromptReferences === "function") {
			await this.defaultPrompt.syncPromptReferences(from, to);
		} else {
			const defaults = await this.defaultPrompt.get();
			if (defaults && defaults.length > 0) {
				const { refs, changed } = replacePromptRefInList(
					defaults,
					from,
					to,
					undefined,
					localDir,
				);
				if (changed) {
					await this.defaultPrompt.set(refs.length > 0 ? refs : undefined);
				}
			}
		}

		if (sessionId) {
			await this.updateStatus(sessionId);
		}
	}

	private parseOption(option: string): {
		name: string;
		scope?: PromptScope;
		originLabel?: string;
	} {
		const clean = option.replace(/\s+✓$/, "").trim();
		if (
			clean === NONE_OPTION ||
			clean === CREATE_NEW_OPTION ||
			clean === CREATE_NEW_OMP_OPTION ||
			clean === CREATE_NEW_PI_OPTION ||
			clean === CREATE_NEW_LOCAL_OPTION
		) {
			return { name: clean };
		}
		return parseScopedOptionLabel(clean);
	}

	private pickPrompt(
		config: ResolvedSessionPromptConfig,
		files: PromptFileInfo[],
	): Promise<string | undefined> {
		const isPromptActive = (file: PromptFileInfo) =>
			config.activePrompts.some((p) => this.isRefMatchingFile(p, file));

		const options: string[] = [
			"(Done)",
			config.file === null && config.activePrompts.length === 0
				? `${NONE_OPTION}  ✓`
				: NONE_OPTION,
			CREATE_NEW_OMP_OPTION,
			CREATE_NEW_PI_OPTION,
			CREATE_NEW_LOCAL_OPTION,
		];
		for (const file of files) {
			const formatted = `[${this.formatFileLabel(file)}] ${file.name}`;
			const isSelected = isPromptActive(file);
			options.push(isSelected ? `${formatted}  ✓` : formatted);
		}
		return this.ui.select("Select System Prompt(s) (Session Scoped)", options);
	}

	/** Maps a `/sps-select` argument to the picker option it stands for; warns and returns undefined when none or several match. */
	private resolveSelectArg(arg: string, files: PromptFileInfo[]): string | undefined {
		if (arg.toLowerCase() === "none") return NONE_OPTION;
		const { name, scope, originLabel } = this.parseOption(arg);
		const matches = files.filter((f) => {
			if (f.name !== name) return false;
			if (originLabel) return this.formatFileLabel(f) === originLabel;
			if (scope) return f.scope === scope;
			return true;
		});
		if (matches.length === 1) {
			return `[${this.formatFileLabel(matches[0])}] ${matches[0].name}`;
		}
		const availableLabels = Array.from(
			new Set(matches.map((m) => this.formatFileLabel(m))),
		).join("|");
		this.ui.notify(
			matches.length
				? `"${name}" exists in several scopes; use [${availableLabels}] ${name}.`
				: `No system prompt named "${arg}".`,
			"warning",
		);
		return undefined;
	}

	/** Parses `/sps-select` arguments: null = `none`, undefined = a name did not resolve (already warned). */
	private resolveSelectArgs(
		arg: string,
		files: PromptFileInfo[],
	): ActivePromptRef[] | null | undefined {
		if (arg.toLowerCase() === "none") return null;
		// Keep `[scope]` labels intact even when a label contains spaces (e.g. `[local:↑1 B]`).
		const tokens: string[] = arg.match(/\[[^\]]*\]|\S+/g) ?? [];
		const refs: ActivePromptRef[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const scoped =
				/^\[(local(?::[^\]]+)?|omp|pi)\]$/.test(tokens[i]) &&
				i + 1 < tokens.length;
			const choice = this.resolveSelectArg(
				scoped ? `${tokens[i]} ${tokens[++i]}` : tokens[i],
				files,
			);
			if (!choice) return undefined;
			if (choice === NONE_OPTION) {
				this.ui.notify('"none" cannot be combined with other names.', "warning");
				return undefined;
			}
			const matched = this.findFileForOption(choice, files);
			const ref: ActivePromptRef = matched
				? this.toActiveRef(matched)
				: (() => {
						const parsed = this.parseOption(choice);
						return {
							name: parsed.name,
							scope: resolveScope(parsed.scope, this.host),
						};
					})();
			if (!refs.some((r) => this.sameActiveRef(r, ref))) {
				refs.push(ref);
			}
		}
		return refs;
	}

	/** Argument completions for `/sps-select` and `/sps-edit`: names not typed yet; `value` replaces the whole argument text. */
	async completePromptArgs(
		prefix: string,
	): Promise<Array<{ value: string; label: string; description: string }> | null> {
		const files = await this.storage.list();
		const trailingSpace = /\s$/.test(prefix);
		const typed: string[] = prefix.match(/\[[^\]]*\]|\S+/g) ?? [];
		const partial = trailingSpace ? "" : (typed.pop() ?? "");
		const head = typed.length > 0 ? `${typed.join(" ")} ` : "";
		const items = files
			.filter((f) => f.name.startsWith(partial) && !typed.includes(f.name))
			.map((f) => {
				const label = this.formatFileLabel(f);
				const ambiguous = files.some(
					(g) => g.name === f.name && this.formatFileLabel(g) !== label,
				);
				const token = ambiguous ? `[${label}] ${f.name}` : f.name;
				return { value: `${head}${token}`, label: f.name, description: label };
			});
		return items.length > 0 ? items : null;
	}

	private buildMultiSelectItems(
		files: PromptFileInfo[],
		activePrompts: ActivePromptRef[] = [],
	): MultiSelectItem[] {
		const isPromptActive = (file: PromptFileInfo) =>
			activePrompts.some((p) => !p.injected && this.isRefMatchingFile(p, file));

		const items: MultiSelectItem[] = [
			{
				id: "__save__",
				label: "Done / Save Selection (Ctrl+S)",
				selected: false,
				isSpecial: "save",
			},
			{
				id: "__none__",
				label: "None / Clear all",
				selected: false,
				isSpecial: "none",
			},
		];

		for (const file of files) {
			const label = `[${this.formatFileLabel(file)}] ${file.name}`;
			items.push({
				id: label,
				label,
				selected: isPromptActive(file),
				name: file.name,
				scope: file.scope,
				loadContent: () => this.storage.read(file.name, file.scope, file.sourceDir),
			});
		}

		items.push(
			{
				id: "__create_local__",
				label: CREATE_NEW_LOCAL_OPTION,
				selected: false,
				isSpecial: "create-local",
			},
			{
				id: "__create_omp__",
				label: CREATE_NEW_OMP_OPTION,
				selected: false,
				isSpecial: "create-omp",
			},
			{
				id: "__create_pi__",
				label: CREATE_NEW_PI_OPTION,
				selected: false,
				isSpecial: "create-pi",
			},
		);

		return items;
	}

	/**
	 * Saves `refs` as the session's selection and the project default (empty = None), then redraws the banner.
	 * Pending injections stay in the session but never reach the default.
	 */
	private async applySelection(sessionId: string, refs: ActivePromptRef[]): Promise<void> {
		const config = await this.getCurrentConfig(sessionId);
		config.activePrompts = refs;
		config.file = refs[0]?.name ?? null;
		config.scope = refs[0]?.scope;
		config.enabled = true;
		config.decided = true;
		await this.sessionState.setSessionConfig(sessionId, config);
		const persisted = refs.filter((p) => !p.injected);
		await this.defaultPrompt.set(persisted.length > 0 ? persisted : null);
		await this.updateStatus(sessionId);
		logger.info(refs.length > 0 ? "PROMPT_SELECT" : "PROMPT_CLEAR", `Selection now has ${refs.length} prompt(s)`, {
			sessionId,
			prompts: refs,
		});
	}

	private announceSelection(refs: ActivePromptRef[]): void {
		const label = refs
			.map((p) => `[${this.formatRefLabel(p)}] "${p.name}"`)
			.join(" + ");
		this.ui.notify(
			refs.length > 0
				? `Active system prompt(s): ${label}. Takes effect on your next message.`
				: "System prompt cleared. Takes effect on your next message.",
			"info",
		);
	}

	/** applySelection + the confirmation message; returns the primary prompt's name (null when cleared). */
	private async finishSelection(sessionId: string, refs: ActivePromptRef[]): Promise<string | null> {
		await this.applySelection(sessionId, refs);
		this.announceSelection(refs);
		return refs[0]?.name ?? null;
	}

	private refsFromIds(
		ids: string[],
		files: PromptFileInfo[] = [],
	): ActivePromptRef[] {
		return ids.map((id) => {
			const matched = this.findFileForOption(id, files);
			if (matched) return this.toActiveRef(matched);
			const parsed = this.parseOption(id);
			return { name: parsed.name, scope: resolveScope(parsed.scope, this.host) };
		});
	}

	private sameActiveRef(a: ActivePromptRef, b: ActivePromptRef): boolean {
		if (a.name !== b.name || a.scope !== b.scope) return false;
		if (a.scope !== PromptScope.Local) return true;
		const dirA = a.sourceDir ?? this.storage.getLocalDirectory();
		const dirB = b.sourceDir ?? this.storage.getLocalDirectory();
		return sameFsPath(dirA, dirB);
	}

	/**
	 * `arg` selects without the picker: `none`, or one or more names, each `<name>` or
	 * `[local|local:↑1 B|omp|pi] <name>` (the picker's own labels), so a client without a terminal can switch prompts.
	 */
	async selectPrompt(sessionId: string, arg = ""): Promise<string | null | undefined> {
		if (arg.trim()) {
			const refs = this.resolveSelectArgs(arg.trim(), await this.storage.list());
			if (refs === undefined) return undefined;
			return this.finishSelection(sessionId, refs ?? []);
		}

		if (this.ui.hasUI() && typeof this.ui.multiSelect === "function") {
			const config = await this.getCurrentConfig(sessionId);
			const files = await this.storage.list();
			const items = this.buildMultiSelectItems(files, config.activePrompts);

			const result = await this.ui.multiSelect(
				"Select System Prompt(s) (Session Scoped)",
				items,
			);
			if (result !== undefined) {
				if (result.cancelled) return config.file;
				const ticked = this.refsFromIds(result.selectedIds, files);
				if (result.action) {
					return this.createNewPrompt(sessionId, CREATE_ACTION_SCOPE[result.action], ticked);
				}
				return this.finishSelection(sessionId, ticked);
			}
		}

		// No checkbox list on this host: the single-select picker toggles one prompt per pick until (Done).
		let changed = false;
		let lastHandledChoice: string | undefined;
		while (true) {
			const config = await this.getCurrentConfig(sessionId);
			const files = await this.storage.list();
			const choice = await this.pickPrompt(config, files);
			if (!choice || choice === "(Done)" || choice === lastHandledChoice) break;
			lastHandledChoice = choice;

			const cleanChoice = choice.replace(/\s+✓$/, "").trim();
			const createScope =
				cleanChoice === CREATE_NEW_OMP_OPTION || cleanChoice === CREATE_NEW_OPTION
					? PromptScope.GlobalOmp
					: cleanChoice === CREATE_NEW_PI_OPTION
						? PromptScope.GlobalPi
						: cleanChoice === CREATE_NEW_LOCAL_OPTION
							? PromptScope.Local
							: undefined;
			if (createScope) {
				return this.createNewPrompt(sessionId, createScope, config.activePrompts.filter((p) => !p.injected));
			}

			const parsed = this.parseOption(cleanChoice);
			if (parsed.name === NONE_OPTION) return this.finishSelection(sessionId, []);

			const matched = this.findFileForOption(cleanChoice, files);
			const targetRef: ActivePromptRef = matched
				? this.toActiveRef(matched)
				: {
						name: parsed.name,
						scope: resolveScope(parsed.scope, this.host),
					};
			const isActive = (p: ActivePromptRef) => this.sameActiveRef(p, targetRef);
			await this.applySelection(
				sessionId,
				config.activePrompts.some(isActive)
					? config.activePrompts.filter((p) => !isActive(p))
					: [...config.activePrompts, targetRef],
			);
			changed = true;
		}

		if (!changed) return undefined;
		const finalConfig = await this.getCurrentConfig(sessionId);
		this.announceSelection(finalConfig.activePrompts);
		return finalConfig.file;
	}

	async injectPrompt(sessionId: string): Promise<void> {
		const config = await this.getCurrentConfig(sessionId);
		const files = await this.storage.list();
		if (files.length === 0) {
			this.ui.notify("No prompts available to inject.", "warning");
			return;
		}

		const isPromptActive = (file: PromptFileInfo) =>
			config.activePrompts.some((p) => this.isRefMatchingFile(p, file));
		const isPrimary = (file: PromptFileInfo) =>
			config.activePrompts.length > 0 && this.isRefMatchingFile(config.activePrompts[0], file);

		const options: string[] = [
			"(Clear all injected prompts / Reset to Default)",
			"(Done)",
		];

		for (const file of files) {
			let tag = "";
			if (isPrimary(file)) {
				tag = " [SELECTED] ✓";
			} else if (isPromptActive(file)) {
				tag = " [INJECTED] ✓";
			}
			options.push(`[${this.formatFileLabel(file)}] ${file.name}${tag}`);
		}

		const choice = await this.ui.select(
			"Cumulative Prompt Inject (Toggle prompts to stack)",
			options,
		);
		if (!choice || choice === "(Done)") {
			return;
		}

		if (choice.startsWith("(Clear all")) {
			config.file = null;
			config.scope = undefined;
			config.activePrompts = [];
			config.decided = true;
			await this.sessionState.setSessionConfig(sessionId, config);
			await this.updateStatus(sessionId);
			logger.info("PROMPT_INJECT_CLEAR_ALL", "Cleared all injected prompts", {
				sessionId,
			});
			this.ui.notify(
				"All injected prompts cleared. Takes effect on your next message.",
				"info",
			);
			return;
		}

		const cleanChoice = choice.replace(/\s+\[(INJECTED|SELECTED)\]\s+✓$/, "");
		const matched = this.findFileForOption(cleanChoice, files);
		const parsed = this.parseOption(cleanChoice);
		const targetName = matched?.name ?? parsed.name;
		const targetScope = resolveScope(matched?.scope ?? parsed.scope, this.host);
		const targetRef: ActivePromptRef = matched
			? this.toActiveRef(matched)
			: { name: targetName, scope: targetScope };
		const targetLabel = this.formatRefLabel(targetRef);

		const existingIndex = config.activePrompts.findIndex((p) =>
			this.sameActiveRef(p, targetRef),
		);

		if (existingIndex >= 0) {
			// Toggle off
			// ponytail: refuse to toggle off the active primary; /sps-inject is for
			// stacking extras, /sps-select is for changing the primary. Toggling the
			// primary here would silently flip the user's selection to a non-primary
			// or to none, which surprised users.
			if (existingIndex === 0) {
				this.ui.notify(
					`[${targetLabel}] "${targetName}" is your active primary. Use /sps-select to change it.`,
					"info",
				);
				return;
			}
			config.activePrompts.splice(existingIndex, 1);
			await this.sessionState.setSessionConfig(sessionId, config);
			await this.updateStatus(sessionId);
			logger.info("PROMPT_INJECT_REMOVE", `Removed ${targetName}`, {
				sessionId,
				targetScope,
			});
			this.ui.notify(
				`Removed [${targetLabel}] "${targetName}". Total active: ${config.activePrompts.length}. Takes effect on your next message.`,
				"info",
			);
		} else {
			// Toggle on
			config.activePrompts.push({
				...targetRef,
				injected: true,
			});
			config.file = config.activePrompts[0].name;
			config.scope = config.activePrompts[0].scope;
			config.enabled = true;
			await this.sessionState.setSessionConfig(sessionId, config);
			await this.updateStatus(sessionId);
			logger.info("PROMPT_INJECT_ADD", `Injected ${targetName}`, {
				sessionId,
				targetScope,
				total: config.activePrompts.length,
			});
			this.ui.notify(
				`Injected [${targetLabel}] "${targetName}". Total active: ${config.activePrompts.length}. Takes effect on your next message.`,
				"info",
			);
		}
	}

	private async promptForPromptName(
		title = "Enter prompt file name (e.g. backend-dev.md):",
		placeholder?: string,
	): Promise<string | null> {
		while (true) {
			const rawName = await this.ui.input(title, placeholder);
			if (rawName === undefined) {
				return null;
			}
			const trimmed = rawName.trim();
			if (trimmed.length === 0) {
				this.ui.notify(
					"Invalid prompt name: cannot be empty.",
					"warning",
				);
				continue;
			}
			if (trimmed.startsWith(".")) {
				this.ui.notify(
					`Invalid prompt name "${trimmed}": cannot start with a dot (would create a hidden file).`,
					"warning",
				);
				continue;
			}
			if (
				// eslint-disable-next-line no-control-regex -- intentional NUL guard
				/[\s/\\\u0000]/.test(trimmed)
			) {
				this.ui.notify(
					`Invalid prompt name "${trimmed}": cannot contain whitespace, /, \\, or NUL. Use letters, digits, dashes, underscores, dots.`,
					"warning",
				);
				continue;
			}
			// ponytail: path.basename guards against relative-path tricks like
			// "..", "../foo", "a/b"; anything that survives is filename-safe.
			const basename = path.basename(trimmed);
			if (basename !== trimmed) {
				this.ui.notify(
					`Invalid prompt name "${trimmed}": resolves to "${basename}", which is not what you typed.`,
					"warning",
				);
				continue;
			}
			return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
		}
	}

	async createNewPrompt(
		sessionId?: string,
		preselectedScope?: PromptScope,
		keep: ActivePromptRef[] = [],
	): Promise<string | null> {
		const cleanName = await this.promptForPromptName();
		if (cleanName === null) {
			this.ui.notify("Prompt creation cancelled.", "info");
			return null;
		}

		// Determine target scope
		let targetScope: PromptScope = preselectedScope ?? globalScopeFor(this.host);
		if (!preselectedScope && this.ui.hasUI()) {
			const scopeChoice = await this.ui.select(
				"Choose destination for new prompt:",
				SCOPE_DESTINATIONS.map((d) => d.label),
			);
			targetScope =
				SCOPE_DESTINATIONS.find((d) => d.label === scopeChoice)?.scope ??
				PromptScope.GlobalOmp;
		}

		// Collision check within the exact target directory (so C can shadow B).
		const targetDir = this.targetDirFor(targetScope);
		const existing = await this.storage.read(
			cleanName,
			targetScope,
			targetScope === PromptScope.Local ? targetDir : undefined,
		);
		if (existing !== null) {
			this.ui.notify(
				`Prompt "${cleanName}" already exists in ${formatScope(targetScope)} scope!`,
				"error",
			);
			return null;
		}

		const initialStub = `# ${cleanName.replace(/\.md$/, "")}\n\n`;

		const updated = await this.ui.editor(`Create: [${targetScope}] ${cleanName}`, initialStub);
		if (updated === undefined || updated.trim().length === 0) {
			this.ui.notify("Prompt creation cancelled (empty or cancelled).", "info");
			return null;
		}

		await this.storage.write(
			cleanName,
			updated,
			targetScope,
			targetScope === PromptScope.Local ? targetDir : undefined,
		);

		const fullPath = path.join(targetDir, cleanName);

		logger.info("PROMPT_CREATE", `Created prompt ${cleanName}`, {
			targetScope,
			fullPath,
		});

		if (sessionId) {
			await this.applySelection(sessionId, [...keep, { name: cleanName, scope: targetScope }]);
			this.ui.notify(
				`Saved and activated [${targetScope}] "${cleanName}".\nPath: ${fullPath}`,
				"info",
			);
		} else {
			this.ui.notify(
				`Saved prompt: [${targetScope}] ${cleanName}\nPath: ${fullPath}`,
				"info",
			);
		}

		return cleanName;
	}

	async renamePrompt(
		oldName: string,
		scope: PromptScope,
		sessionId?: string,
		sourceDir?: string,
	): Promise<string | null> {
		const newCleanName = await this.promptForPromptName(
			`Rename prompt "${oldName}":`,
			oldName.replace(/\.md$/, ""),
		);
		if (newCleanName === null) {
			this.ui.notify("Prompt rename cancelled.", "info");
			return null;
		}
		if (newCleanName === oldName) {
			this.ui.notify("Prompt name unchanged.", "info");
			return oldName;
		}

		const resolvedTargetScope = resolveScope(scope, this.host);
		const resolvedSourceDir =
			resolvedTargetScope === PromptScope.Local
				? (sourceDir ?? this.storage.getLocalDirectory())
				: undefined;
		const scopeLabel = this.formatRefLabel({
			scope: resolvedTargetScope,
			sourceDir: resolvedSourceDir,
		});
		const existing = await this.storage.read(
			newCleanName,
			resolvedTargetScope,
			resolvedSourceDir,
		);
		// A case-only rename "finds" the old file on a case-insensitive filesystem; the adapter still refuses to overwrite a different one.
		if (existing !== null && newCleanName.toLowerCase() !== oldName.toLowerCase()) {
			this.ui.notify(
				`Prompt "${newCleanName}" already exists in ${scopeLabel} scope!`,
				"error",
			);
			return null;
		}

		if (typeof this.storage.rename === "function") {
			const success = await this.storage.rename(
				oldName,
				newCleanName,
				resolvedTargetScope,
				resolvedSourceDir,
			);
			if (!success) {
				this.ui.notify(`Failed to rename "${oldName}".`, "error");
				return null;
			}
		} else {
			const content = await this.storage.read(
				oldName,
				resolvedTargetScope,
				resolvedSourceDir,
			);
			if (content === null) {
				this.ui.notify(`Could not read "${oldName}" to rename.`, "error");
				return null;
			}
			await this.storage.write(
				newCleanName,
				content,
				resolvedTargetScope,
				resolvedSourceDir,
			);
			await this.storage.delete(
				oldName,
				resolvedTargetScope,
				resolvedSourceDir,
			);
		}

		const fromTarget: PromptRefTarget = {
			name: oldName,
			scope: resolvedTargetScope,
			...(resolvedSourceDir ? { sourceDir: resolvedSourceDir } : {}),
		};
		const toTarget: PromptRefTarget = {
			name: newCleanName,
			scope: resolvedTargetScope,
			...(resolvedSourceDir ? { sourceDir: resolvedSourceDir } : {}),
		};
		await this.syncCrossDirectoryReferences(fromTarget, toTarget, sessionId);

		logger.info("PROMPT_RENAME", `Renamed prompt "${oldName}" to "${newCleanName}"`, {
			scope: resolvedTargetScope,
			sourceDir: resolvedSourceDir,
			oldName,
			newName: newCleanName,
			sessionId,
		});

		this.ui.notify(
			`Renamed prompt [${scopeLabel}] "${oldName}" to "${newCleanName}".`,
			"info",
		);

		return newCleanName;
	}

	async editPrompt(sessionId: string, arg = ""): Promise<boolean> {
		const files = await this.storage.list();
		if (files.length === 0) {
			this.ui.notify("No prompt files found. Creating a new one...", "info");
			const created = await this.createNewPrompt(sessionId);
			return created !== null;
		}

		let targetFile: string | undefined;
		let targetScope: PromptScope | undefined;
		let targetSourceDir: string | undefined;

		if (arg.trim()) {
			const choice = this.resolveSelectArg(arg.trim(), files);
			if (!choice || choice === NONE_OPTION) return false;
			const matched = this.findFileForOption(choice, files);
			const parsed = this.parseOption(choice);
			targetFile = matched?.name ?? parsed.name;
			targetScope = matched?.scope ?? parsed.scope;
			targetSourceDir = matched?.sourceDir;
		} else {
			let preferredSelection: string | undefined;

			while (true) {
				const currentFiles = await this.storage.list();
				if (currentFiles.length === 0) {
					this.ui.notify("No prompt files found. Creating a new one...", "info");
					const created = await this.createNewPrompt(sessionId);
					return created !== null;
				}

				const options = currentFiles.map(
					(f) => `[${this.formatFileLabel(f)}] ${f.name}`,
				);
				let initialIndex = 0;
				if (preferredSelection) {
					const idx = options.findIndex((opt) => opt === preferredSelection);
					if (idx >= 0) initialIndex = idx;
				}

				let res: SelectPromptToEditResult | undefined;
				if (typeof this.ui.selectPromptToEdit === "function") {
					res = await this.ui.selectPromptToEdit(
						"Select prompt to edit",
						options,
						initialIndex,
					);
				}
				if (!res) {
					const rawChoice = await this.ui.select("Select prompt to edit", options);
					if (rawChoice) {
						res = { action: "edit", choice: rawChoice };
					} else {
						res = { cancelled: true };
					}
				}

				if (!res || res.cancelled || !res.choice) return false;

				const matched = this.findFileForOption(res.choice, currentFiles);
				const parsed = this.parseOption(res.choice);
				const selectedScope = resolveScope(matched?.scope ?? parsed.scope, this.host);

				if (res.action === "rename") {
					const renamed = await this.renamePrompt(
						matched?.name ?? parsed.name,
						selectedScope,
						sessionId,
						matched?.sourceDir,
					);
					if (renamed) {
						const label = this.formatRefLabel({
							scope: selectedScope,
							sourceDir: matched?.sourceDir,
						});
						preferredSelection = `[${label}] ${renamed}`;
					} else {
						preferredSelection = res.choice;
					}
					continue;
				}

				targetFile = matched?.name ?? parsed.name;
				targetScope = selectedScope;
				targetSourceDir = matched?.sourceDir;
				break;
			}
		}

		const resolvedTargetScope = resolveScope(targetScope, this.host);
		const resolvedSourceDir =
			resolvedTargetScope === PromptScope.Local
				? (targetSourceDir ?? this.storage.getLocalDirectory())
				: undefined;
		const content = await this.storage.read(
			targetFile,
			resolvedTargetScope,
			resolvedSourceDir,
		);
		if (content === null) {
			this.ui.notify(`Could not read ${targetFile}`, "error");
			return false;
		}

		const updated = await this.ui.editor(`Edit: ${targetFile}`, content);
		if (updated === undefined) {
			this.ui.notify("Edit cancelled.", "info");
			return false;
		}
		// Repeated undo in the pi editor can empty the box; never overwrite a prompt with nothing unasked.
		if (updated.trim().length === 0 && content.trim().length > 0) {
			const saveEmpty = await this.ui.confirm(
				"Save empty prompt?",
				`The editor is empty. Saving replaces the content of ${targetFile} with nothing.`,
			);
			if (!saveEmpty) {
				this.ui.notify("Edit cancelled, the file is unchanged.", "info");
				return false;
			}
		}

		const editScope = resolvedTargetScope;
		await this.storage.write(targetFile, updated, editScope, resolvedSourceDir);
		await this.updateStatus(sessionId);

		const targetDir = this.targetDirFor(editScope, resolvedSourceDir);
		const fullPath = path.join(targetDir, targetFile);

		logger.info("PROMPT_EDIT", `Edited ${targetFile}`, { fullPath });
		this.ui.notify(
			`Updated prompt "${targetFile}".\nPath: ${fullPath}`,
			"info",
		);
		return true;
	}

	async deletePrompt(sessionId: string): Promise<boolean> {
		const files = await this.storage.list();
		if (files.length === 0) {
			this.ui.notify("No prompt files to delete.", "warning");
			return false;
		}

		const choice = await this.ui.select(
			"Select prompt to delete",
			files.map((f) => `[${this.formatFileLabel(f)}] ${f.name}`),
		);
		if (!choice) return false;

		const matched = this.findFileForOption(choice, files);
		const parsed = this.parseOption(choice);
		const target = matched?.name ?? parsed.name;
		const targetScope = matched?.scope ?? parsed.scope;
		const resolvedScope = targetScope
			? resolveScope(targetScope, this.host)
			: undefined;
		const resolvedSourceDir =
			resolvedScope === PromptScope.Local
				? (matched?.sourceDir ?? this.storage.getLocalDirectory())
				: undefined;
		const originTag = matched
			? this.formatFileLabel(matched)
			: (targetScope ?? "all scopes");

		const confirmed = await this.ui.confirm(
			"Confirm Deletion",
			`Are you sure you want to permanently delete "${target}" (${originTag})?${matched ? `\n${matched.path}` : ""}`,
		);
		if (!confirmed) {
			this.ui.notify("Deletion cancelled.", "info");
			return false;
		}

		const deleted = await this.storage.delete(
			target,
			targetScope,
			resolvedSourceDir,
		);
		if (!deleted) {
			this.ui.notify(`Failed to delete "${target}".`, "error");
			return false;
		}

		if (resolvedScope) {
			await this.syncCrossDirectoryReferences(
				{
					name: target,
					scope: resolvedScope,
					...(resolvedSourceDir ? { sourceDir: resolvedSourceDir } : {}),
				},
				null,
				sessionId,
			);
		} else {
			const config = await this.getCurrentConfig(sessionId);
			config.activePrompts = config.activePrompts.filter(
				(p) => p.name !== target,
			);
			config.file = config.activePrompts[0]?.name ?? null;
			config.scope = config.activePrompts[0]?.scope;
			await this.sessionState.setSessionConfig(sessionId, config);
			await this.updateStatus(sessionId);
		}

		logger.info("PROMPT_DELETE", `Deleted ${target}`, {
			targetScope,
			sourceDir: resolvedSourceDir,
		});
		this.ui.notify(
			`Deleted "${target}". Takes effect on your next message.`,
			"info",
		);
		return true;
	}

	private buildMoveDestinations(
		sourceScope: PromptScope,
		sourceDir: string | undefined,
	): MoveDestination[] {
		const currentLocalDir = this.storage.getLocalDirectory();
		const inCurrentLocal =
			sourceScope === PromptScope.Local &&
			(!sourceDir || sameFsPath(sourceDir, currentLocalDir));

		const targets: MoveDestination[] = [];
		for (const dest of SCOPE_DESTINATIONS) {
			if (dest.scope === PromptScope.Local) {
				if (!inCurrentLocal) {
					targets.push({
						label: dest.label,
						scope: PromptScope.Local,
						sourceDir: currentLocalDir,
					});
				}
			} else if (dest.scope !== sourceScope) {
				targets.push({ label: dest.label, scope: dest.scope });
			}
		}

		const localDirs = this.storage.getLocalDirectories?.() ?? [];
		for (const dir of localDirs.slice(1)) {
			if (
				sourceScope === PromptScope.Local &&
				sourceDir &&
				sameFsPath(dir, sourceDir)
			) {
				continue;
			}
			const origin = formatLocalOrigin(dir, currentLocalDir);
			targets.push({
				label: `[${origin}] Parent directory (${dir})`,
				scope: PromptScope.Local,
				sourceDir: dir,
			});
		}

		return targets;
	}

	/**
	 * Move a prompt file from one scope (or local directory) to another. The
	 * directory it already lives in is never offered as a destination, so the
	 * picker only shows a real move. An existing file at the destination is an
	 * overwrite, and cancelling that confirm returns to the destination picker
	 * rather than abandoning the move halfway through.
	 */
	async movePrompt(sessionId: string): Promise<boolean> {
		const files = await this.storage.list();
		if (files.length === 0) {
			this.ui.notify("No prompt files to move.", "warning");
			return false;
		}

		const choice = await this.ui.select(
			"Select prompt to move",
			files.map((f) => `[${this.formatFileLabel(f)}] ${f.name}`),
		);
		if (!choice) return false;

		const matched = this.findFileForOption(choice, files);
		const parsed = this.parseOption(choice);
		const promptName = matched?.name ?? parsed.name;
		const sourceScope = resolveScope(matched?.scope ?? parsed.scope, this.host);
		const sourceDir =
			sourceScope === PromptScope.Local
				? (matched?.sourceDir ?? this.storage.getLocalDirectory())
				: undefined;
		const targets = this.buildMoveDestinations(sourceScope, sourceDir);

		while (true) {
			const targetChoice = await this.ui.select(
				`Move "${promptName}" to:`,
				targets.map((d) => d.label),
			);
			const target = targets.find((d) => d.label === targetChoice);
			if (!target) {
				this.ui.notify("Move cancelled.", "info");
				return false;
			}
			const destScope = target.scope;
			const destSourceDir =
				destScope === PromptScope.Local
					? (target.sourceDir ?? this.storage.getLocalDirectory())
					: undefined;

			const content = await this.storage.read(
				promptName,
				sourceScope,
				sourceDir,
			);
			if (content === null) {
				this.ui.notify(`Could not read "${promptName}".`, "error");
				return false;
			}

			const existing = await this.storage.read(
				promptName,
				destScope,
				destSourceDir,
			);
			const destLabel = this.formatRefLabel({
				scope: destScope,
				sourceDir: destSourceDir,
			});
			if (existing !== null) {
				const overwrite = await this.ui.confirm(
					"Confirm Overwrite",
					`"${promptName}" already exists in ${destLabel} scope. Overwrite it?`,
				);
				if (!overwrite) continue;
			}

			// Write first: a failed write must leave the source intact, never a
			// prompt deleted from both scopes.
			await this.storage.write(promptName, content, destScope, destSourceDir);
			const deleted = await this.storage.delete(
				promptName,
				sourceScope,
				sourceDir,
			);
			if (!deleted) {
				await this.storage.delete(promptName, destScope, destSourceDir);
				this.ui.notify(
					`Could not remove "${promptName}" from ${this.formatRefLabel({ scope: sourceScope, sourceDir })} scope. Move cancelled.`,
					"error",
				);
				return false;
			}

			const fromTarget: PromptRefTarget = {
				name: promptName,
				scope: sourceScope,
				...(sourceDir ? { sourceDir } : {}),
			};
			const toTarget: PromptRefTarget = {
				name: promptName,
				scope: destScope,
				...(destSourceDir ? { sourceDir: destSourceDir } : {}),
			};
			await this.syncCrossDirectoryReferences(fromTarget, toTarget, sessionId);

			const destDir = this.targetDirFor(destScope, destSourceDir);
			const sourceLabel = this.formatRefLabel({
				scope: sourceScope,
				sourceDir,
			});
			logger.info("PROMPT_MOVE", `Moved ${promptName}`, {
				sourceScope,
				sourceDir,
				destScope,
				destSourceDir,
				fullPath: path.join(destDir, promptName),
			});
			this.ui.notify(
				`Moved [${sourceLabel}] "${promptName}" to [${destLabel}].\nPath: ${path.join(destDir, promptName)}`,
				"info",
			);
			return true;
		}
	}

	async toggleMode(sessionId: string, targetMode?: MergeMode): Promise<MergeMode> {
		const config = await this.getCurrentConfig(sessionId);
		if (targetMode) {
			config.mode = targetMode;
		} else {
			config.mode = config.mode === "replace" ? "append" : "replace";
		}
		await this.sessionState.setSessionConfig(sessionId, config);
		await this.updateStatus(sessionId);
		logger.info("MODE_TOGGLE", `Mode set to ${config.mode}`, { sessionId });
		this.ui.notify(
			`Session prompt mode set to: ${config.mode}. Takes effect on your next message.`,
			"info",
		);
		return config.mode;
	}

	/** Applies the project's default to a fresh session; false when the picker must show. */
	private async applyDefault(sessionId: string): Promise<boolean> {
		const favs = await this.defaultPrompt.get();
		if (favs === undefined) return false;
		if (favs !== null && favs.length > 0) {
			const files = await this.storage.list();
			const validFavs = favs.filter((fav) =>
				files.some((f) => this.isRefMatchingFile(fav, f)),
			);
			if (validFavs.length === 0) {
				await this.defaultPrompt.set(undefined);
				this.ui.notify(
					`Default prompt(s) no longer exist; pick a new one.`,
					"warning",
				);
				return false;
			}
			await this.sessionState.setSessionConfig(sessionId, {
				file: validFavs[0].name,
				scope: validFavs[0].scope,
				activePrompts: validFavs,
				mode: "append",
				enabled: true,
				decided: true,
			});
			await this.updateStatus(sessionId);
			const label = validFavs
				.map((f) => `[${this.formatRefLabel(f)}] "${f.name}"`)
				.join(" + ");
			logger.info("DEFAULT_APPLY", `Applied default ${label}`, { sessionId });
			this.ui.notify(`Default system prompt(s) ${label} applied.`, "info");
			return true;
		}

		await this.sessionState.setSessionConfig(sessionId, {
			file: null,
			scope: undefined,
			activePrompts: [],
			mode: "append",
			enabled: true,
			decided: true,
		});
		await this.updateStatus(sessionId);
		logger.info("DEFAULT_APPLY", "Applied default none", { sessionId });
		return true;
	}

	async promptNewSessionModal(sessionId: string): Promise<void> {
		if (!this.ui.hasUI()) return;
		const existing = await this.sessionState.getSessionConfig(sessionId);
		// ponytail: only skip when the user has actually answered. Checking
		// activePrompts.length instead re-asks forever after choosing (None),
		// because "chose None" and "never asked" look identical.
		if (existing?.decided === true) {
			await this.updateStatus(sessionId);
			return;
		}
		if (await this.applyDefault(sessionId)) return;


		const files = await this.storage.list();

		if (typeof this.ui.multiSelect === "function") {
			// ponytail: never pre-tick an option on a fresh session.
			const items = this.buildMultiSelectItems(files, []);

			logger.info("MODAL_OPEN", "startup prompt modal opened", {
				sessionId,
				itemCount: items.length,
			});

			const result = await this.ui.multiSelect(
				"Select System Prompt(s) (Session Scoped)",
				items,
			);
			if (result !== undefined) {
				if (result.cancelled) {
					const config: SessionPromptConfig = {
						file: null,
						scope: undefined,
						activePrompts: [],
						mode: "append",
						enabled: true,
						decided: true,
					};
					await this.sessionState.setSessionConfig(sessionId, config);
					await this.updateStatus(sessionId);
					logger.info("MODAL_DEFAULT_NONE", "Dismissed modal -> default None", {
						sessionId,
					});
					this.ui.notify(
						"Using default system prompt (none). Takes effect on your next message.",
						"info",
					);
					return;
				}

				if (result.action) {
					await this.createNewPrompt(
						sessionId,
						CREATE_ACTION_SCOPE[result.action],
						this.refsFromIds(result.selectedIds, files),
					);
					return;
				}

				// Ticking nothing saves (None) as the project default.
				await this.finishSelection(
					sessionId,
					this.refsFromIds(result.selectedIds, files),
				);
				return;
			}
		}

		// Fallback to single select when multiSelect is not available or returned undefined
		const options: string[] = [
			NONE_OPTION,
			CREATE_NEW_OMP_OPTION,
			CREATE_NEW_PI_OPTION,
			CREATE_NEW_LOCAL_OPTION,
			...files.map((f) => `[${this.formatFileLabel(f)}] ${f.name}`),
		];

		// ponytail: one log for the whole interaction. The outcome branches below
		// already record what was chosen, so this only needs to say the dialog ran.
		logger.info("MODAL_OPEN", "startup prompt modal opened", {
			sessionId,
			optionCount: options.length,
		});

		const choice = await this.ui.select(
			"System Prompt for this Session",
			options,
		);
		if (!choice) {
			const config: SessionPromptConfig = {
				file: null,
				scope: undefined,
				activePrompts: [],
				mode: "append",
				enabled: true,
				decided: true,
			};
			await this.sessionState.setSessionConfig(sessionId, config);
			await this.updateStatus(sessionId);
			logger.info("MODAL_DEFAULT_NONE", "Dismissed modal -> default None", {
				sessionId,
			});
			this.ui.notify(
				"Using default system prompt (none). Takes effect on your next message.",
				"info",
			);
			return;
		}

		const clean = choice.replace(/\s+✓$/, "").trim();
		if (clean === CREATE_NEW_OMP_OPTION || clean === CREATE_NEW_OPTION) {
			await this.createNewPrompt(sessionId, PromptScope.GlobalOmp);
			return;
		}
		if (clean === CREATE_NEW_PI_OPTION) {
			await this.createNewPrompt(sessionId, PromptScope.GlobalPi);
			return;
		}
		if (clean === CREATE_NEW_LOCAL_OPTION) {
			await this.createNewPrompt(sessionId, PromptScope.Local);
			return;
		}

		const matched = this.findFileForOption(choice, files);
		const parsed = this.parseOption(choice);
		const file = parsed.name === NONE_OPTION ? null : (matched?.name ?? parsed.name);
		const chosenScope = resolveScope(matched?.scope ?? parsed.scope, this.host);
		const activePrompts: ActivePromptRef[] = file
			? [
					matched
						? this.toActiveRef(matched)
						: { name: file, scope: chosenScope },
				]
			: [];

		const config: SessionPromptConfig = {
			file,
			scope: activePrompts[0]?.scope ?? parsed.scope,
			activePrompts,
			mode: "append",
			enabled: true,
			decided: true,
		};

		await this.sessionState.setSessionConfig(sessionId, config);
		await this.defaultPrompt.set(activePrompts.length > 0 ? activePrompts : null);
		await this.updateStatus(sessionId);
		logger.info("MODAL_SELECT", `Modal selected ${file ?? "none"}`, {
			sessionId,
			scope: activePrompts[0]?.scope,
		});
		if (file) {
			const scopeLabel = activePrompts[0]
				? `[${this.formatRefLabel(activePrompts[0])}] `
				: "";
			this.ui.notify(
				`System prompt ${scopeLabel}"${file}" activated. Takes effect on your next message.`,
				"info",
			);
		}
	}

	async getPathsSummary(sessionId: string): Promise<string[]> {
		const config = await this.getCurrentConfig(sessionId);
		const files = await this.storage.list();
		const currentLocalDir = this.storage.getLocalDirectory();

		const lines: string[] = [
			"=== System Prompt Switch — Paths ===",
			"",
			"Active Prompt:",
		];

		const activeList = config.activePrompts;
		if (activeList.length === 0) {
			lines.push("  (None / Default)");
		} else {
			for (const p of activeList) {
				const dir = this.targetDirFor(p.scope, p.sourceDir);
				lines.push(`  • [${this.formatRefLabel(p)}] ${path.join(dir, p.name)}`);
			}
		}

		lines.push("");
		lines.push("Directories:");
		lines.push(`  Local: ${currentLocalDir}`);
		const inheritedDirs = (this.storage.getLocalDirectories?.() ?? []).slice(1);
		for (const dir of inheritedDirs) {
			lines.push(`  [${formatLocalOrigin(dir, currentLocalDir)}]: ${dir}`);
		}
		lines.push(`  OMP:   ${this.storage.getGlobalDirectory(PromptScope.GlobalOmp)}`);
		lines.push(`  PI:    ${this.storage.getGlobalDirectory(PromptScope.GlobalPi)}`);

		lines.push("");
		lines.push("All Available Prompts:");
		if (files.length === 0) {
			lines.push("  (none)");
		} else {
			const labelWidth = Math.max(...files.map((f) => this.formatFileLabel(f).length));
			for (const f of files) {
				lines.push(`  • [${this.formatFileLabel(f).padEnd(labelWidth)}] ${f.path}`);
			}
		}

		return lines;
	}

	async resolvePromptForTurn(
		sessionId: string,
		input: Omit<BuildPromptInput, "customPrompt" | "mode">,
	): Promise<string> {
		const config = await this.getCurrentConfig(sessionId);
		if (!config.enabled) {
			return input.basePrompt;
		}

		const activeList = config.activePrompts;

		// ponytail: always inject an extension-context chunk first so the agent
		// knows this extension exists, where the user's prompt files live, and
		// how to inspect/change them. The chunk is loaded from
		// assets/templates/extension-context.md and templated with the current
		// session state.
		const extensionContext: CustomPromptChunk = {
			name: "__system-prompt-switch-context__",
			scope: globalScopeFor(this.host),
			content: renderExtensionContext(
				loadExtensionContextTemplate(),
				activeList,
				config.mode,
				this.storage.getLocalDirectory(),
			),
		};

		const chunks: CustomPromptChunk[] = [extensionContext];
		for (const promptRef of activeList) {
			const content = await this.storage.read(
				promptRef.name,
				promptRef.scope,
				promptRef.sourceDir,
			);
			if (content && content.trim().length > 0) {
				chunks.push({
					name: promptRef.name,
					scope: promptRef.scope,
					originLabel: this.formatRefLabel(promptRef),
					content,
				});
			}
		}
		// ponytail: consume injected entries after one turn. Keep the primary
		// (index 0) even if it somehow carries injected: true; defensive only,
		// the inject modal refuses to toggle-off the primary.
		const beforeCount = activeList.length;
		config.activePrompts = activeList.filter(
			(ref, idx) => !ref.injected || idx === 0,
		);
		if (config.activePrompts.length !== beforeCount) {
			config.file = config.activePrompts[0]?.name ?? null;
			config.scope = config.activePrompts[0]?.scope;
			await this.sessionState.setSessionConfig(sessionId, config);
		}
		if (this.ui.hasUI()) {
			await this.updateStatus(sessionId);
		}

		logger.info(
			"PROMPT_TURN_RESOLVE",
			`Injected ${chunks.length} chunk(s) (incl. extension context) in ${config.mode} mode`,
			{
				sessionId,
				chunks: chunks.map((c) => `[${c.scope}] ${c.name}`),
			},
		);

		return buildSystemPrompt({
			...input,
			customPrompts: chunks,
			mode: config.mode,
		});
	}
}

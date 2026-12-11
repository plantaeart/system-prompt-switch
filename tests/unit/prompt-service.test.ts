import { beforeEach, describe, expect, it } from "bun:test";
import { NONE_OPTION, PromptService, SCOPE_DESTINATIONS } from "../../src/core/prompt-service";
import { formatLocalOrigin, replacePromptRefInList } from "../../src/core/prompt-scope-label";
import type { PromptRefTarget } from "../../src/core/types/active-prompt-ref.type";
import type { PromptFileInfo } from "../../src/core/types/prompt-file-info.type";
import type { SessionPromptConfig } from "../../src/core/types/session-prompt-config.type";
import type { SessionStatePort } from "../../src/ports/session-state.port";
import type { StoragePort } from "../../src/ports/storage.port";
import { detectHost } from "../../src/core/paths";
import { FixturePrompt } from "../fixtures/fixture-prompt.enum";
import {
	globalScopeFor,
	PromptScope,
} from "../../src/core/types/prompt-scope.type";
import type {
	UIPort,
	MultiSelectItem,
	MultiSelectResult,
	SelectPromptToEditResult,
} from "../../src/ports/ui.port";
import { MemoryDefaultPrompt } from "../helpers/memory-default-prompt";

/**
 * The suite must pass on whichever host the machine resolves to, so the mock
 * treats its two global maps as "the detected host's scope" and "the other
 * host's scope" rather than hard-coding omp and pi.
 */
const HOST_SCOPE = globalScopeFor(detectHost());
const OTHER_SCOPE =
	HOST_SCOPE === PromptScope.GlobalOmp ? PromptScope.GlobalPi : PromptScope.GlobalOmp;
/** The modal label for the detected host, e.g. "omp" or "pi". */
const HOST_LABEL = HOST_SCOPE === PromptScope.GlobalOmp ? "omp" : "pi";

/**
 * The exact picker option for a scope, read from the source so a rename cannot
 * silently turn a passing test into one that picks no destination at all.
 */
function destinationFor(scope: PromptScope): string {
	return SCOPE_DESTINATIONS.find((d) => d.scope === scope)!.label;
}

class MockStorage implements StoragePort {
	localFiles = new Map<string, string>();
	parentLocalFiles = new Map<string, string>();
	grandparentLocalFiles = new Map<string, string>();
	/** Backed by the detected host (omp in this repo's dev env). */
	globalFiles = new Map<string, string>();
	piFiles = new Map<string, string>();

	static readonly LOCAL_DIR = "/prompts/local";
	static readonly PARENT_DIR = "/prompts";
	static readonly GRANDPARENT_DIR = "/";
	static readonly PARENT_LABEL = formatLocalOrigin(MockStorage.PARENT_DIR, MockStorage.LOCAL_DIR);
	static readonly GRANDPARENT_LABEL = formatLocalOrigin(MockStorage.GRANDPARENT_DIR, MockStorage.LOCAL_DIR);

	get files(): Map<string, string> {
		return this.globalFiles;
	}

	private localMapFor(sourceDir?: string): Map<string, string> {
		if (sourceDir === MockStorage.PARENT_DIR) return this.parentLocalFiles;
		if (sourceDir === MockStorage.GRANDPARENT_DIR) return this.grandparentLocalFiles;
		return this.localFiles;
	}

	async list(): Promise<PromptFileInfo[]> {
		const locals = Array.from(this.localFiles.entries()).map(([name, content]) => ({
			name,
			path: `${MockStorage.LOCAL_DIR}/${name}`,
			scope: PromptScope.Local as PromptScope,
			sizeChars: content.length,
			modifiedAt: 1000,
			sourceDir: MockStorage.LOCAL_DIR,
			inherited: false,
			originLabel: "local",
		}));
		const parentLocals = Array.from(this.parentLocalFiles.entries()).map(([name, content]) => ({
			name,
			path: `${MockStorage.PARENT_DIR}/${name}`,
			scope: PromptScope.Local as PromptScope,
			sizeChars: content.length,
			modifiedAt: 1000,
			sourceDir: MockStorage.PARENT_DIR,
			inherited: true,
			originLabel: MockStorage.PARENT_LABEL,
		}));
		const grandparentLocals = Array.from(this.grandparentLocalFiles.entries()).map(([name, content]) => ({
			name,
			path: `${MockStorage.GRANDPARENT_DIR}/${name}`,
			scope: PromptScope.Local as PromptScope,
			sizeChars: content.length,
			modifiedAt: 1000,
			sourceDir: MockStorage.GRANDPARENT_DIR,
			inherited: true,
			originLabel: MockStorage.GRANDPARENT_LABEL,
		}));
		const ompGlobals = Array.from(this.globalFiles.entries()).map(
			([name, content]) => ({
				name,
				path: `/prompts/host-global/${name}`,
				scope: HOST_SCOPE,
				sizeChars: content.length,
				modifiedAt: 1000,
			}),
		);
		const piGlobals = Array.from(this.piFiles.entries()).map(
			([name, content]) => ({
				name,
				path: `/prompts/other-global/${name}`,
				scope: OTHER_SCOPE,
				sizeChars: content.length,
				modifiedAt: 1000,
			}),
		);
		return [...locals, ...parentLocals, ...grandparentLocals, ...ompGlobals, ...piGlobals];
	}

	async read(name: string, scope?: PromptScope, sourceDir?: string): Promise<string | null> {
		if (scope === PromptScope.Local) {
			if (sourceDir !== undefined) return this.localMapFor(sourceDir).get(name) ?? null;
			return (
				this.localFiles.get(name) ??
				this.parentLocalFiles.get(name) ??
				this.grandparentLocalFiles.get(name) ??
				null
			);
		}
		if (scope === OTHER_SCOPE) return this.piFiles.get(name) ?? null;
		if (scope === HOST_SCOPE) return this.globalFiles.get(name) ?? null;
		return (
			this.localFiles.get(name) ??
			this.parentLocalFiles.get(name) ??
			this.grandparentLocalFiles.get(name) ??
			this.globalFiles.get(name) ??
			this.piFiles.get(name) ??
			null
		);
	}

	async write(
		name: string,
		content: string,
		scope: PromptScope = HOST_SCOPE,
		sourceDir?: string,
	): Promise<void> {
		if (scope === PromptScope.Local) this.localMapFor(sourceDir).set(name, content);
		else if (scope === OTHER_SCOPE) this.piFiles.set(name, content);
		else this.globalFiles.set(name, content);
	}

	async delete(name: string, scope?: PromptScope, sourceDir?: string): Promise<boolean> {
		if (scope === PromptScope.Local) return this.localMapFor(sourceDir).delete(name);
		if (scope === OTHER_SCOPE) return this.piFiles.delete(name);
		if (scope === HOST_SCOPE) return this.globalFiles.delete(name);
		return (
			this.localFiles.delete(name) ||
			this.globalFiles.delete(name) ||
			this.piFiles.delete(name)
		);
	}

	async rename(oldName: string, newName: string, scope?: PromptScope, sourceDir?: string): Promise<boolean> {
		const map =
			scope === PromptScope.Local
				? this.localMapFor(sourceDir)
				: scope === OTHER_SCOPE
					? this.piFiles
					: this.globalFiles;
		if (!map.has(oldName) || map.has(newName)) return false;
		const content = map.get(oldName)!;
		map.delete(oldName);
		map.set(newName, content);
		return true;
	}

	getGlobalDirectory(scope?: PromptScope): string {
		if (scope === PromptScope.Local) return MockStorage.LOCAL_DIR;
		if (scope === OTHER_SCOPE) return "/prompts/other-global";
		return "/prompts/host-global";
	}

	getLocalDirectory(): string {
		return MockStorage.LOCAL_DIR;
	}

	getLocalDirectories(): string[] {
		const dirs = [MockStorage.LOCAL_DIR];
		if (this.parentLocalFiles.size > 0) dirs.push(MockStorage.PARENT_DIR);
		if (this.grandparentLocalFiles.size > 0) dirs.push(MockStorage.GRANDPARENT_DIR);
		return dirs;
	}

	setCwd(_cwd: string): void {}
}

class MockSessionState implements SessionStatePort {
	sessions = new Map<string, SessionPromptConfig>();
	syncCalls: Array<{ from: PromptRefTarget; to: PromptRefTarget | null }> = [];

	async getSessionConfig(sessionId: string): Promise<SessionPromptConfig | null> {
		return this.sessions.get(sessionId) ?? null;
	}

	async setSessionConfig(
		sessionId: string,
		config: SessionPromptConfig,
	): Promise<void> {
		this.sessions.set(sessionId, { ...config });
	}

	async syncPromptReferences(from: PromptRefTarget, to: PromptRefTarget | null): Promise<void> {
		this.syncCalls.push({ from, to });
		for (const [sid, config] of this.sessions.entries()) {
			const list =
				config.activePrompts && config.activePrompts.length > 0
					? config.activePrompts
					: config.file
						? [{ name: config.file, scope: config.scope ?? HOST_SCOPE }]
						: [];
			if (list.length === 0) continue;
			const { refs, changed } = replacePromptRefInList(
				list,
				from,
				to,
				undefined,
				MockStorage.LOCAL_DIR,
			);
			if (!changed) continue;
			this.sessions.set(sid, {
				...config,
				activePrompts: refs,
				file: refs[0]?.name ?? null,
				scope: refs[0]?.scope,
			});
		}
	}
}

class MockUI implements UIPort {
	selectChoice: string | undefined;
	/** Queue: one entry per expected select() call. `undefined` = user dismissed. */
	selectChoices: (string | undefined)[] = [];
	selectCalls = 0;
	offeredOptions: string[][] = [];
	inputValue: string | undefined;
	inputValues: string[] = [];
	editorValue: string | undefined;
	confirmValue = true;
	confirmValues: boolean[] = [];
	notifications: Array<{ message: string; type?: string }> = [];
	currentWidget: string[] | undefined;
	widgetHistory: Array<string[] | undefined> = [];
	hasUIValue = true;
	multiSelectResult?: MultiSelectResult;
	multiSelectCalls = 0;
	multiSelectOfferedItems: MultiSelectItem[][] = [];
	selectPromptToEditResult?: SelectPromptToEditResult;
	selectPromptToEditResults: SelectPromptToEditResult[] = [];
	selectPromptToEditCalls = 0;
	selectPromptToEditOfferedOptions: string[][] = [];

	hasUI(): boolean {
		return this.hasUIValue;
	}

	async selectPromptToEdit(
		_title: string,
		options: string[],
		_initialIndex?: number,
	): Promise<SelectPromptToEditResult | undefined> {
		if (this.selectPromptToEditResults.length > 0) {
			this.selectPromptToEditCalls++;
			this.selectPromptToEditOfferedOptions.push(options);
			return this.selectPromptToEditResults.shift();
		}
		if (this.selectPromptToEditResult !== undefined) {
			this.selectPromptToEditCalls++;
			this.selectPromptToEditOfferedOptions.push(options);
			return this.selectPromptToEditResult;
		}
		return undefined;
	}

	async multiSelect(
		_title: string,
		items: MultiSelectItem[],
	): Promise<MultiSelectResult | undefined> {
		if (this.multiSelectResult !== undefined) {
			this.multiSelectCalls++;
			this.multiSelectOfferedItems.push(items);
			return this.multiSelectResult;
		}
		return undefined;
	}
	async select(_title?: string, options?: string[]): Promise<string | undefined> {
		this.selectCalls++;
		if (options) this.offeredOptions.push(options);
		return this.selectChoices.shift() ?? this.selectChoice;
	}

	async input(): Promise<string | undefined> {
		if (this.inputValues.length > 0) {
			return this.inputValues.shift();
		}
		return this.inputValue;
	}

	async editor(): Promise<string | undefined> {
		return this.editorValue;
	}

	async confirm(): Promise<boolean> {
		return this.confirmValues.shift() ?? this.confirmValue;
	}

	notify(message: string, type?: "info" | "warning" | "error"): void {
		this.notifications.push({ message, type });
	}


	setWidget(content: string[] | undefined): void {
		this.currentWidget = content;
		this.widgetHistory.push(content);
	}
}

describe("PromptService", () => {
	let storage: MockStorage;
	let sessionState: MockSessionState;
	let ui: MockUI;
	let service: PromptService;
	let defaults: MemoryDefaultPrompt;

	beforeEach(() => {
		storage = new MockStorage();
		sessionState = new MockSessionState();
		ui = new MockUI();
		defaults = new MemoryDefaultPrompt();
		service = new PromptService(storage, sessionState, ui, defaults);
	});

	it("returns default config when session has no prior config", async () => {
		const config = await service.getCurrentConfig("sess-1");
		expect(config.file).toBeNull();
		expect(config.mode).toBe("append");
		expect(config.enabled).toBe(true);
	});

	it("clears prompt when NONE_OPTION is chosen in selectPrompt", async () => {
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.Coder,
			mode: "append",
			enabled: true,
		});
		ui.selectChoice = NONE_OPTION;

		const result = await service.selectPrompt("sess-1");
		expect(result).toBeNull();

		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.file).toBeNull();
		expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none) (append mode)");
	});

	it("selects a file when chosen in selectPrompt", async () => {
		storage.files.set(FixturePrompt.Reviewer, "You are a reviewer.");
		ui.selectChoice = `[${HOST_LABEL}] reviewer.md`;

		const result = await service.selectPrompt("sess-1");
		expect(result).toBe(FixturePrompt.Reviewer);

		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.file).toBe(FixturePrompt.Reviewer);
		expect(ui.currentWidget?.[0]).toContain(`[${HOST_LABEL}] reviewer.md (append mode)`);
	});

	it("selects a prompt named in the argument without opening the picker", async () => {
		storage.files.set(FixturePrompt.Reviewer, "You are a reviewer.");

		const result = await service.selectPrompt("sess-1", FixturePrompt.Reviewer);

		expect(result).toBe(FixturePrompt.Reviewer);
		expect(ui.selectCalls).toBe(0);
		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.activePrompts).toEqual([
			{ name: FixturePrompt.Reviewer, scope: HOST_SCOPE },
		]);
		expect(updated.decided).toBe(true);
	});

	it("uses the [scope] prefix of the argument to pick between same-named prompts", async () => {
		storage.files.set(FixturePrompt.Duplicate, "global");
		storage.localFiles.set(FixturePrompt.Duplicate, "local");

		await service.selectPrompt("sess-1", `[local] ${FixturePrompt.Duplicate}`);

		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.activePrompts).toEqual([
			{ name: FixturePrompt.Duplicate, scope: PromptScope.Local },
		]);
	});

	it("leaves the session unchanged when the argument matches several scopes", async () => {
		storage.files.set(FixturePrompt.Duplicate, "global");
		storage.localFiles.set(FixturePrompt.Duplicate, "local");

		const result = await service.selectPrompt("sess-1", FixturePrompt.Duplicate);

		expect(result).toBeUndefined();
		expect(ui.selectCalls).toBe(0);
		expect((await service.getCurrentConfig("sess-1")).activePrompts).toEqual([]);
		expect(ui.notifications.at(-1)?.type).toBe("warning");
	});

	it("leaves the session unchanged when the argument names no prompt", async () => {
		storage.files.set(FixturePrompt.Reviewer, "You are a reviewer.");
		await service.selectPrompt("sess-1", FixturePrompt.Reviewer);

		const result = await service.selectPrompt("sess-1", "missing.md");

		expect(result).toBeUndefined();
		expect((await service.getCurrentConfig("sess-1")).file).toBe(FixturePrompt.Reviewer);
		expect(ui.notifications.at(-1)?.type).toBe("warning");
	});

	it("clears the prompt when the argument is none", async () => {
		storage.files.set(FixturePrompt.Reviewer, "You are a reviewer.");
		await service.selectPrompt("sess-1", FixturePrompt.Reviewer);

		const result = await service.selectPrompt("sess-1", "none");

		expect(result).toBeNull();
		expect(ui.selectCalls).toBe(0);
		expect((await service.getCurrentConfig("sess-1")).activePrompts).toEqual([]);
	});

	it("creates a new prompt and can activate it for session", async () => {
		ui.inputValue = "security-auditor";
		ui.selectChoices = [destinationFor(HOST_SCOPE)];
		ui.editorValue = "Audit for vulnerabilities.";
		const result = await service.createNewPrompt("sess-1");
		expect(result).toBe(FixturePrompt.SecurityAuditor);
		expect(storage.files.get(FixturePrompt.SecurityAuditor)).toBe(
			"Audit for vulnerabilities.",
		);

		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.file).toBe(FixturePrompt.SecurityAuditor);
	});

	it("edits an existing prompt after selecting it from the picker", async () => {
		storage.files.set(FixturePrompt.Dev, "Original content");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.Dev,
			mode: "append",
			enabled: true,
		});
		ui.selectChoices = [`[${HOST_LABEL}] dev.md`];
		ui.editorValue = "Updated content";

		const success = await service.editPrompt("sess-1");
		expect(success).toBe(true);
		expect(storage.files.get(FixturePrompt.Dev)).toBe("Updated content");
	});

	it("edits an existing prompt specified directly via argument without opening the picker", async () => {
		storage.files.set(FixturePrompt.Dev, "Original content");
		ui.editorValue = "Argument content";

		const success = await service.editPrompt("sess-1", FixturePrompt.Dev);
		expect(success).toBe(true);
		expect(storage.files.get(FixturePrompt.Dev)).toBe("Argument content");
		expect(ui.selectCalls).toBe(0);
	});

	it("keeps the file when the editor comes back empty and the user declines to save it", async () => {
		storage.files.set(FixturePrompt.Dev, "Original content");
		ui.editorValue = "  \n";
		ui.confirmValue = false;

		const success = await service.editPrompt("sess-1", FixturePrompt.Dev);

		expect(success).toBe(false);
		expect(storage.files.get(FixturePrompt.Dev)).toBe("Original content");
	});

	it("saves an emptied prompt once the user confirms", async () => {
		storage.files.set(FixturePrompt.Dev, "Original content");
		ui.editorValue = "";
		ui.confirmValue = true;

		const success = await service.editPrompt("sess-1", FixturePrompt.Dev);

		expect(success).toBe(true);
		expect(storage.files.get(FixturePrompt.Dev)).toBe("");
	});

	it("does not ask when an already empty prompt stays empty", async () => {
		storage.files.set(FixturePrompt.Dev, "");
		ui.editorValue = "";
		ui.confirmValue = false;

		const success = await service.editPrompt("sess-1", FixturePrompt.Dev);

		expect(success).toBe(true);
	});

	it("deletes a prompt and resets current session if it was active", async () => {
		storage.files.set(FixturePrompt.Temp, "temp content");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.Temp,
			mode: "append",
			enabled: true,
		});
		ui.selectChoice = `[${HOST_LABEL}] temp.md`;
		ui.confirmValue = true;

		const success = await service.deletePrompt("sess-1");
		expect(success).toBe(true);
		expect(storage.files.has(FixturePrompt.Temp)).toBe(false);

		const updated = await service.getCurrentConfig("sess-1");
		expect(updated.file).toBeNull();
		expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none) (append mode)");
	});

	it("toggles mode between append and replace", async () => {
		const m1 = await service.toggleMode("sess-1");
		expect(m1).toBe("replace");

		const m2 = await service.toggleMode("sess-1");
		expect(m2).toBe("append");

		const m3 = await service.toggleMode("sess-1", "replace");
		expect(m3).toBe("replace");
	});

	it("resolves prompt for turn with custom content", async () => {
		storage.files.set(FixturePrompt.Pirate, "Speak like a pirate captain.");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.Pirate,
			mode: "append",
			enabled: true,
		});

		const result = await service.resolvePromptForTurn("sess-1", {
			basePrompt: "Base prompt",
		});
		expect(result).toContain("Base prompt");
		expect(result).toContain("System Prompt Switch (extension context)");
		expect(result).toContain(`### [${HOST_LABEL}] pirate.md`);
		expect(result).toContain("Speak like a pirate captain.");
	});

	it("cumulatively injects multiple prompts", async () => {
		storage.files.set(FixturePrompt.Prompt1, "Prompt 1 content");
		storage.files.set(FixturePrompt.Prompt2, "Prompt 2 content");

		// Inject first prompt
		ui.selectChoices = [`[${HOST_LABEL}] prompt1.md`];
		await service.injectPrompt("sess-1");

		let config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts.length).toBe(1);

		// Inject second prompt
		ui.selectChoices = [`[${HOST_LABEL}] prompt2.md`];
		await service.injectPrompt("sess-1");

		config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts.length).toBe(2);
		expect(ui.currentWidget?.[0]).toContain(
			`Active Prompt: [${HOST_LABEL}] prompt1.md (append mode)`,
		);

		// Resolves turn with both prompts combined
		const result = await service.resolvePromptForTurn("sess-1", {
			basePrompt: "Base instructions",
		});
		expect(result).toContain("Prompt 1 content");
		expect(result).toContain("Prompt 2 content");
	});

	it("keeps primary stable when injecting a same-named prompt from another scope", async () => {
		storage.globalFiles.set(FixturePrompt.B, "Global B");
		storage.localFiles.set(FixturePrompt.B, "Local B");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.B,
			scope: PromptScope.Local,
			activePrompts: [{ name: FixturePrompt.B, scope: PromptScope.Local }],
			mode: "append",
			enabled: true,
		});

		ui.selectChoices = [`[${HOST_LABEL}] b.md`];
		await service.injectPrompt("sess-1");

		const config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.B, scope: PromptScope.Local },
			{ name: FixturePrompt.B, scope: HOST_SCOPE, injected: true },
		]);
		expect(config.file).toBe(FixturePrompt.B);
		expect(config.scope).toBe(PromptScope.Local);
	});

	it("does not toggle off the primary in inject modal", async () => {
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.B,
			scope: PromptScope.Local,
			activePrompts: [{ name: FixturePrompt.B, scope: PromptScope.Local }],
			mode: "append",
			enabled: true,
		});
		storage.localFiles.set(FixturePrompt.B, "Local B");

		ui.selectChoices = ["[local] b.md [SELECTED] ✓"];
		await service.injectPrompt("sess-1");

		const config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.B, scope: PromptScope.Local },
		]);
		expect(config.file).toBe(FixturePrompt.B);
		expect(config.scope).toBe(PromptScope.Local);
		expect(
			ui.notifications.some((n) =>
				n.message.toLowerCase().includes("primary"),
			),
		).toBe(true);
	});

	it("toggles off a non-primary injection without touching the primary", async () => {
		storage.globalFiles.set(FixturePrompt.A, "A");
		storage.localFiles.set(FixturePrompt.B, "Local B");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.B,
			scope: PromptScope.Local,
			activePrompts: [
				{ name: FixturePrompt.B, scope: PromptScope.Local },
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
			],
			mode: "append",
			enabled: true,
		});

		ui.selectChoices = [`[${HOST_LABEL}] a.md [INJECTED] ✓`];
		await service.injectPrompt("sess-1");

		const config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.B, scope: PromptScope.Local },
		]);
		expect(config.file).toBe(FixturePrompt.B);
		expect(config.scope).toBe(PromptScope.Local);
	});

	it("does not change primary when injecting on a stack that already has one", async () => {
		storage.globalFiles.set(FixturePrompt.A, "A");
		storage.localFiles.set(FixturePrompt.B, "Local B");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.B,
			scope: PromptScope.Local,
			activePrompts: [{ name: FixturePrompt.B, scope: PromptScope.Local }],
			mode: "append",
			enabled: true,
		});

		ui.selectChoices = [`[${HOST_LABEL}] a.md`];
		await service.injectPrompt("sess-1");

		const config = await service.getCurrentConfig("sess-1");
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.B, scope: PromptScope.Local },
			{ name: FixturePrompt.A, scope: HOST_SCOPE, injected: true },
		]);
		expect(config.file).toBe(FixturePrompt.B);
		expect(config.scope).toBe(PromptScope.Local);
	});

	it("marks entries pushed by injectPrompt with injected: true", async () => {
		storage.files.set(FixturePrompt.A, "A primary");
		storage.files.set(FixturePrompt.B, "B extra");
		await sessionState.setSessionConfig("sess-1", {
			file: FixturePrompt.A,
			scope: HOST_SCOPE,
			activePrompts: [{ name: FixturePrompt.A, scope: HOST_SCOPE }],
			mode: "append",
			enabled: true,
		});

		ui.selectChoices = [`[${HOST_LABEL}] b.md`];
		await service.injectPrompt("sess-1");

		const config = await service.getCurrentConfig("sess-1");
		const ref = config.activePrompts.find(
			(p) => p.name === FixturePrompt.B && p.scope === HOST_SCOPE,
		);
		expect(ref?.injected).toBe(true);
	});

	it("does not mark the primary as injected when selectPrompt sets it", async () => {
		storage.files.set(FixturePrompt.A, "A");
		ui.selectChoice = `[${HOST_LABEL}] a.md`;

		await service.selectPrompt("sess-sel");

		const config = await service.getCurrentConfig("sess-sel");
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.A, scope: HOST_SCOPE },
		]);
		expect(config.activePrompts[0].injected).toBeUndefined();
	});

	it("resolvePromptForTurn strips injected entries and keeps the primary", async () => {
		storage.files.set(FixturePrompt.B, "B content");
		storage.files.set(FixturePrompt.C, "C content");
		await sessionState.setSessionConfig("sess-resolve", {
			file: FixturePrompt.B,
			scope: HOST_SCOPE,
			activePrompts: [
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
				{ name: FixturePrompt.C, scope: HOST_SCOPE, injected: true },
			],
			mode: "append",
			enabled: true,
		});

		const result = await service.resolvePromptForTurn("sess-resolve", {
			basePrompt: "Base",
		});
		expect(result).toContain("B content");
		expect(result).toContain("C content");

		const config = await service.getCurrentConfig("sess-resolve");
		expect(config.activePrompts).toEqual([{ name: FixturePrompt.B, scope: HOST_SCOPE }]);

		const nextResult = await service.resolvePromptForTurn("sess-resolve", {
			basePrompt: "Base",
		});
		expect(nextResult).toContain("B content");
		expect(nextResult).not.toContain("C content");
	});

	it("widget shows only the primary even when an injection is pending", async () => {
		storage.files.set(FixturePrompt.B, "B content");
		storage.files.set(FixturePrompt.C, "C content");
		await sessionState.setSessionConfig("sess-widget", {
			file: FixturePrompt.B,
			scope: HOST_SCOPE,
			activePrompts: [
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
				{ name: FixturePrompt.C, scope: HOST_SCOPE, injected: true },
			],
			mode: "append",
			enabled: true,
		});

		await service.updateStatus("sess-widget");

		expect(ui.currentWidget?.[0]).toContain(`Active Prompt: [${HOST_LABEL}] b.md (append mode)`);
		expect(ui.currentWidget?.[0]).not.toContain(FixturePrompt.C);
	});

	it("widget lists every selected (non-injected) prompt joined by +", async () => {
		await sessionState.setSessionConfig("sess-widget-multi", {
			file: FixturePrompt.B,
			scope: HOST_SCOPE,
			activePrompts: [
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
				{ name: FixturePrompt.C, scope: HOST_SCOPE },
			],
			mode: "append",
			enabled: true,
		});

		await service.updateStatus("sess-widget-multi");

		expect(ui.currentWidget?.[0]).toContain(
			`Active Prompt: [${HOST_LABEL}] b.md + [${HOST_LABEL}] c.md (append mode)`,
		);
	});

	it("resolvePromptForTurn injects an extension-context block even when no user prompt is active", async () => {
		await sessionState.setSessionConfig("sess-ctx-empty", {
			file: null,
			scope: undefined,
			activePrompts: [],
			mode: "append",
			enabled: true,
		});

		const result = await service.resolvePromptForTurn("sess-ctx-empty", {
			basePrompt: "Base prompt.",
		});

		expect(result).toContain("Base prompt.");
		expect(result).toContain("System Prompt Switch");
		expect(result).toContain("~/.omp/agent/system-prompts-switch");
	});

	it("resolvePromptForTurn lists active prompts in the extension-context block", async () => {
		storage.files.set(FixturePrompt.Beh, "BEH content");
		await sessionState.setSessionConfig("sess-ctx-active", {
			file: FixturePrompt.Beh,
			scope: HOST_SCOPE,
			activePrompts: [{ name: FixturePrompt.Beh, scope: HOST_SCOPE }],
			mode: "append",
			enabled: true,
		});

		const result = await service.resolvePromptForTurn("sess-ctx-active", {
			basePrompt: "Base prompt.",
		});

		expect(result).toContain("Base prompt.");
		expect(result).toContain("System Prompt Switch");
		expect(result).toContain(`[${HOST_LABEL}] beh.md`);
		expect(result).toContain("BEH content");
	});

	it("pre-ticks nothing in the startup modal on a fresh session", async () => {
		storage.files.set(FixturePrompt.Beh, "BEH content");
		ui.selectChoices = [];

		await service.promptNewSessionModal("sess-fresh-modal");

		const offered = ui.offeredOptions.at(-1) ?? [];
		// No entry may arrive pre-selected: the user has not chosen yet, and a
		// tick on (None / Default) made the modal answer itself.
		expect(offered.length).toBeGreaterThan(0);
		expect(offered.some((o) => o.includes("✓"))).toBe(false);
	});

	it("defaults to None and clears widget when startup modal is dismissed", async () => {
		ui.selectChoice = undefined; // user pressed Esc or cancelled
		await service.promptNewSessionModal("sess-dismiss");

		const config = await service.getCurrentConfig("sess-dismiss");
		expect(config.file).toBeNull();
		expect(config.activePrompts.length).toBe(0);
		expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none) (append mode)");
	});

	// --- Bug 1: resuming a session where the user already chose (None) must not re-ask ---

	it("BUG 1: does not re-open the modal when the session already decided (None)", async () => {
		await sessionState.setSessionConfig("sess-decided-none", {
			file: null,
			scope: undefined,
			activePrompts: [],
			mode: "append",
			enabled: true,
			decided: true,
		});

		await service.promptNewSessionModal("sess-decided-none");

		expect(ui.selectCalls).toBe(0);
		expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none) (append mode)");
	});

	it("BUG 1: records decided=true after the modal is dismissed", async () => {
		ui.selectChoices = [];
		await service.promptNewSessionModal("sess-dismiss-marks");

		const config = await service.getCurrentConfig("sess-dismiss-marks");
		expect(config.decided).toBe(true);
		expect(ui.selectCalls).toBe(1);

		// A later resume must stay silent.
		await service.promptNewSessionModal("sess-dismiss-marks");
		expect(ui.selectCalls).toBe(1);
	});

	it("BUG 1: records decided=true after picking a prompt from the modal", async () => {
		storage.files.set(FixturePrompt.Beh, "BEH content");
		ui.selectChoices = [`[${HOST_LABEL}] beh.md`];

		await service.promptNewSessionModal("sess-dismiss-pick");

		const config = await service.getCurrentConfig("sess-dismiss-pick");
		expect(config.decided).toBe(true);
		expect(config.activePrompts).toEqual([
			{ name: FixturePrompt.Beh, scope: HOST_SCOPE },
		]);
	});

	it("BUG 1: does not re-open the modal when a decided session has a prompt selected", async () => {
		storage.files.set(FixturePrompt.Beh, "BEH content");
		await sessionState.setSessionConfig("sess-decided-prompt", {
			file: FixturePrompt.Beh,
			scope: HOST_SCOPE,
			activePrompts: [{ name: FixturePrompt.Beh, scope: HOST_SCOPE }],
			mode: "append",
			enabled: true,
			decided: true,
		});

		await service.promptNewSessionModal("sess-decided-prompt");

		expect(ui.selectCalls).toBe(0);
		expect(ui.currentWidget?.[0]).toContain(
			`Active Prompt: [${HOST_LABEL}] beh.md (append mode)`,
		);
	});

	it("allows creating a local prompt with the same name as an existing global prompt", async () => {
		storage.globalFiles.set(FixturePrompt.Guideline, "Global guidelines");

		ui.inputValue = "guidelines";
		ui.selectChoices = ["1. Built-in terminal editor"];
		ui.editorValue = "Local specific guidelines";

		const result = await service.createNewPrompt("sess-col-1", PromptScope.Local);
		expect(result).toBe(FixturePrompt.Guideline);
		expect(storage.localFiles.get(FixturePrompt.Guideline)).toBe("Local specific guidelines");
		expect(storage.globalFiles.get(FixturePrompt.Guideline)).toBe("Global guidelines");
	});

	it("rejects creating a local prompt when same name exists in local scope", async () => {
		storage.localFiles.set(FixturePrompt.Duplicate, "Existing local content");

		ui.inputValue = "duplicate";
		const result = await service.createNewPrompt("sess-col-2", PromptScope.Local);
		expect(result).toBeNull();
		const lastNotification = ui.notifications[ui.notifications.length - 1];
		expect(lastNotification.message).toContain("already exists in local scope");
	});

	it("rejects creating a global prompt when same name exists in global scope", async () => {
		storage.globalFiles.set(FixturePrompt.Duplicate, "Existing global content");

		ui.inputValue = "duplicate";
		const result = await service.createNewPrompt("sess-col-3", HOST_SCOPE);
		expect(result).toBeNull();
		const lastNotification = ui.notifications[ui.notifications.length - 1];
		expect(lastNotification.message).toContain(`already exists in ${HOST_LABEL} scope`);
	});

	it("accepts a hyphenated name and auto-appends .md", async () => {
		ui.inputValue = "Backend-Dev";
		ui.selectChoices = ["1. Built-in terminal editor"];
		ui.editorValue = "body";

		const result = await service.createNewPrompt("sess-name-1", HOST_SCOPE);
		expect(result).toBe(FixturePrompt.BackendDev);
		expect(storage.globalFiles.get(FixturePrompt.BackendDev)).toBe("body");
	});

	it("rejects a name containing whitespace, then accepts a valid retry", async () => {
		ui.inputValues = ["Test test", "Backend-Dev"];
		ui.selectChoices = ["1. Built-in terminal editor"];
		ui.editorValue = "body";

		const result = await service.createNewPrompt("sess-name-1b", HOST_SCOPE);
		expect(result).toBe(FixturePrompt.BackendDev);
		expect(storage.globalFiles.get(FixturePrompt.BackendDev)).toBe("body");
		expect(storage.globalFiles.has("Test test.md")).toBe(false);

		const errorNotice = ui.notifications.find((n) =>
			n.message.toLowerCase().includes("whitespace"),
		);
		expect(errorNotice).toBeDefined();
	});

	it("rejects a name containing a slash, then accepts a valid retry", async () => {
		ui.inputValues = ["foo/bar", "ok-name"];
		ui.selectChoices = ["1. Built-in terminal editor"];
		ui.editorValue = "body";

		const result = await service.createNewPrompt("sess-name-2", HOST_SCOPE);
		expect(result).toBe(FixturePrompt.OkName);
		expect(storage.globalFiles.get(FixturePrompt.OkName)).toBe("body");

		const errorNotice = ui.notifications.find((n) =>
			n.message.toLowerCase().includes("invalid"),
		);
		expect(errorNotice).toBeDefined();
	});

	it("rejects an empty name, then accepts a valid retry", async () => {
		ui.inputValues = ["   ", "valid"];
		ui.selectChoices = ["1. Built-in terminal editor"];
		ui.editorValue = "body";

		const result = await service.createNewPrompt("sess-name-3", HOST_SCOPE);
		expect(result).toBe(FixturePrompt.Valid);
		expect(storage.globalFiles.get(FixturePrompt.Valid)).toBe("body");

		const errorNotice = ui.notifications.find((n) =>
			n.message.toLowerCase().includes("empty"),
		);
		expect(errorNotice).toBeDefined();
	});

	it("returns formatted paths summary including active prompt and directories", async () => {
		storage.localFiles.set(FixturePrompt.LocalPrompt, "local");
		storage.globalFiles.set(FixturePrompt.HostPrompt, "global");

		await sessionState.setSessionConfig("sess-paths", {
			file: FixturePrompt.LocalPrompt,
			scope: PromptScope.Local,
			activePrompts: [{ name: FixturePrompt.LocalPrompt, scope: PromptScope.Local }],
			mode: "append",
			enabled: true,
		});

		const summary = await service.getPathsSummary("sess-paths");
		const text = summary.join("\n");
		expect(text).toContain("=== System Prompt Switch — Paths ===");
		expect(text).toContain("Active Prompt:");
		expect(text).toContain("[local] /prompts/local/local-prompt.md");
		expect(text).toContain("Directories:");
		expect(text).toContain("Local: /prompts/local");
		expect(text).toContain(
			`OMP:   ${HOST_SCOPE === PromptScope.GlobalOmp ? "/prompts/host-global" : "/prompts/other-global"}`,
		);
		expect(text).toContain(
			`PI:    ${HOST_SCOPE === PromptScope.GlobalPi ? "/prompts/host-global" : "/prompts/other-global"}`,
		);
		expect(text).toContain("All Available Prompts:");
		expect(text).toContain("/prompts/local/local-prompt.md");
		expect(text).toContain("/prompts/host-global/global-prompt.md");
	});

	it("moves a prompt to another scope and keeps it out of the source scope", async () => {
		storage.localFiles.set(FixturePrompt.Beh, "Backend dev rules.");

		ui.selectChoices = ["[local] beh.md", destinationFor(HOST_SCOPE)];
		await service.movePrompt("sess-move-1");

		expect(storage.localFiles.has(FixturePrompt.Beh)).toBe(false);
		const moved =
			storage.globalFiles.get(FixturePrompt.Beh) ??
			storage.piFiles.get(FixturePrompt.Beh);
		expect(moved).toBe("Backend dev rules.");
	});

	it("does not offer the prompt's current scope as a destination", async () => {
		storage.localFiles.set(FixturePrompt.Old, "Old content");

		ui.selectChoices = ["[local] old.md", destinationFor(HOST_SCOPE)];
		await service.movePrompt("sess-move-2");

		const destinationOptions = ui.offeredOptions[ui.offeredOptions.length - 1];
		expect(destinationOptions).toHaveLength(2);
		expect(destinationOptions.join("\n")).not.toContain("[local]");
	});

	it("asks before overwriting and returns to the destination picker on cancel", async () => {
		storage.localFiles.set(FixturePrompt.Duplicate, "Local content");
		storage.globalFiles.set(FixturePrompt.Duplicate, "Global content");

		ui.selectChoices = [
			"[local] duplicate.md",
			destinationFor(HOST_SCOPE),
			undefined,
		];
		ui.confirmValues = [false];

		await service.movePrompt("sess-move-3");

		// Cancelling the overwrite must re-ask for a location, not abort.
		expect(ui.selectCalls).toBe(3);
		// Both files survive the cancelled attempt.
		expect(storage.localFiles.get(FixturePrompt.Duplicate)).toBe("Local content");
		expect(storage.globalFiles.get(FixturePrompt.Duplicate)).toBe("Global content");
	});

	it("overwrites the destination file once the overwrite is confirmed", async () => {
		storage.localFiles.set(FixturePrompt.Duplicate, "Local content");
		storage.globalFiles.set(FixturePrompt.Duplicate, "Global content");

		ui.selectChoices = ["[local] duplicate.md", destinationFor(HOST_SCOPE)];
		ui.confirmValues = [true];

		await service.movePrompt("sess-move-4");

		expect(storage.localFiles.has(FixturePrompt.Duplicate)).toBe(false);
		expect(
			storage.globalFiles.get(FixturePrompt.Duplicate) ??
				storage.piFiles.get(FixturePrompt.Duplicate),
		).toBe("Local content");
	});

	it("keeps the moved prompt active in the session with its new scope", async () => {
		storage.localFiles.set(FixturePrompt.Beh, "Backend dev rules.");
		await sessionState.setSessionConfig("sess-move-5", {
			file: FixturePrompt.Beh,
			scope: PromptScope.Local,
			activePrompts: [{ name: FixturePrompt.Beh, scope: PromptScope.Local }],
			mode: "append",
			enabled: true,
		});

		const destination = storage.globalFiles;
		ui.selectChoices = ["[local] beh.md", destinationFor(HOST_SCOPE)];
		await service.movePrompt("sess-move-5");

		expect(destination.has(FixturePrompt.Beh)).toBe(true);
		const updated = await service.getCurrentConfig("sess-move-5");
		expect(updated.file).toBe(FixturePrompt.Beh);
		expect(updated.activePrompts).toHaveLength(1);
		expect(updated.activePrompts[0].scope).toBe(HOST_SCOPE);
	});

	it("does not duplicate the moved prompt when the destination scope is already active", async () => {
		storage.localFiles.set(FixturePrompt.A, "A local");
		storage.globalFiles.set(FixturePrompt.B, "B global");
		await sessionState.setSessionConfig("sess-move-6", {
			file: FixturePrompt.B,
			scope: HOST_SCOPE,
			activePrompts: [
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
				{ name: FixturePrompt.A, scope: PromptScope.Local },
			],
			mode: "append",
			enabled: true,
		});

		ui.selectChoices = ["[local] a.md", destinationFor(HOST_SCOPE)];
		await service.movePrompt("sess-move-6");

		const updated = await service.getCurrentConfig("sess-move-6");
		expect(
			updated.activePrompts.filter((p) => p.name === FixturePrompt.A),
		).toHaveLength(1);
		expect(updated.activePrompts[0].scope).toBe(HOST_SCOPE);
	});

	it("aborts the move when the destination picker is dismissed", async () => {
		storage.localFiles.set(FixturePrompt.C, "C local");

		ui.selectChoices = ["[local] c.md", undefined];
		await service.movePrompt("sess-move-7");

		expect(storage.localFiles.get(FixturePrompt.C)).toBe("C local");
	});

	it("does not open a picker when no prompts exist to move", async () => {
		await service.movePrompt("sess-move-8");
		expect(ui.selectCalls).toBe(0);
		expect(
			ui.notifications[ui.notifications.length - 1].message,
		).toContain("No prompt files");
	});

	describe("default prompt", () => {
		const BEH = `[${HOST_LABEL}] beh.md`;

		/** A second session in the same project, sharing the persisted default. */
		const newSession = (id: string) => service.promptNewSessionModal(id);

		beforeEach(() => {
			storage.files.set(FixturePrompt.Beh, "BEH content");
		});

		it("applies the picker choice silently to the next session", async () => {
			ui.selectChoices = [BEH];
			await newSession("s1");
			expect(ui.selectCalls).toBe(1);

			await newSession("s2");
			expect(ui.selectCalls).toBe(1);
			const config = await service.getCurrentConfig("s2");
			expect(config.decided).toBe(true);
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.Beh, scope: HOST_SCOPE }]);
		});

		it("lets the latest /sps-select win", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.Beh);
			await service.selectPrompt("s1", FixturePrompt.A);

			await newSession("s2");
			expect(ui.selectCalls).toBe(0);
			expect((await service.getCurrentConfig("s2")).file).toBe(FixturePrompt.A);
		});

		it("starts silently with no prompt once (None) was chosen", async () => {
			await service.selectPrompt("s1", FixturePrompt.Beh);
			await service.selectPrompt("s1", "none");

			await newSession("s2");
			expect(ui.selectCalls).toBe(0);
			const config = await service.getCurrentConfig("s2");
			expect(config.decided).toBe(true);
			expect(config.activePrompts).toEqual([]);
		});

		it("records a freshly created prompt as the default", async () => {
			ui.inputValue = "fresh";
			ui.selectChoices = ["1. Built-in terminal editor"];
			ui.editorValue = "Fresh content";
			await service.createNewPrompt("s1", PromptScope.Local);

			expect(defaults.value).toEqual([{ name: "fresh.md", scope: PromptScope.Local }]);
		});

		it("records (None) picked in the modal as the default", async () => {
			ui.selectChoices = [NONE_OPTION];
			await newSession("s1");
			expect(defaults.value).toBeNull();

			await newSession("s2");
			expect(ui.selectCalls).toBe(1);
		});

		it("leaves the default alone when injecting", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.Beh);

			ui.selectChoices = [`[${HOST_LABEL}] a.md`];
			await service.injectPrompt("s1");

			expect(defaults.value).toEqual([{ name: FixturePrompt.Beh, scope: HOST_SCOPE }]);
		});

		it("supports interactive multi-selection in selectPrompt and persists all", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");

			// Simulate user selecting A, then B, then (Done)
			ui.selectChoices = [
				`[${HOST_LABEL}] a.md`,
				`[${HOST_LABEL}] b.md`,
				"(Done)",
			];
			await service.selectPrompt("s1");

			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
			expect(defaults.value).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);

			// A new session in this project restores both prompts
			await newSession("s2");
			expect(ui.selectCalls).toBe(3); // unchanged since s1: s2 applies the saved default without opening the picker
			const s2Config = await service.getCurrentConfig("s2");
			expect(s2Config.activePrompts).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
		});

		it("keeps asking after a dismissed picker", async () => {
			ui.selectChoice = undefined;
			await newSession("s1");
			await newSession("s2");
			expect(ui.selectCalls).toBe(2);
		});

		it("clears a default whose file is gone and shows the picker", async () => {
			await service.selectPrompt("s1", FixturePrompt.Beh);
			storage.files.delete(FixturePrompt.Beh);

			ui.selectChoice = undefined;
			await newSession("s2");
			expect(ui.selectCalls).toBe(1);
			expect(defaults.value).toBeUndefined();
			expect(ui.notifications.some((n) => n.type === "warning")).toBe(true);
		});
	});

	describe("multiSelect custom component (Ctrl+S & continuous toggle)", () => {
		it("applies multiple selected prompts via multiSelect and saves them to default", async () => {
			storage.files.set(FixturePrompt.A, "Content A");
			storage.files.set(FixturePrompt.B, "Content B");

			ui.multiSelectResult = {
				selectedIds: [`[${HOST_LABEL}] a.md`, `[${HOST_LABEL}] b.md`],
			};

			await service.selectPrompt("sess-custom-ms-1");

			expect(ui.multiSelectCalls).toBe(1);
			const offered = ui.multiSelectOfferedItems[0];
			expect(offered.some((item) => item.label.includes("Ctrl+S"))).toBe(true);

			const config = await service.getCurrentConfig("sess-custom-ms-1");
			expect(config.activePrompts).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
			expect(defaults.value).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
		});

		it("does nothing when multiSelect is cancelled (Escape)", async () => {
			storage.files.set(FixturePrompt.A, "Content A");
			await service.selectPrompt("sess-custom-ms-2", FixturePrompt.A);

			ui.multiSelectResult = {
				cancelled: true,
				selectedIds: [],
			};

			await service.selectPrompt("sess-custom-ms-2");

			const config = await service.getCurrentConfig("sess-custom-ms-2");
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.A, scope: HOST_SCOPE }]);
		});

		it("clears all prompts when multiSelect returns empty selectedIds", async () => {
			storage.files.set(FixturePrompt.A, "Content A");
			await service.selectPrompt("sess-custom-ms-3", FixturePrompt.A);

			ui.multiSelectResult = {
				selectedIds: [],
			};

			await service.selectPrompt("sess-custom-ms-3");

			const config = await service.getCurrentConfig("sess-custom-ms-3");
			expect(config.activePrompts).toEqual([]);
			expect(defaults.value).toBeNull();
		});

		it("triggers create prompt when special action is chosen in multiSelect", async () => {
			ui.inputValue = "custom-from-ms";
			ui.selectChoices = ["1. Built-in terminal editor"];
			ui.editorValue = "Custom prompt content";

			ui.multiSelectResult = {
				action: "create-local",
				selectedIds: [],
			};

			await service.selectPrompt("sess-custom-ms-4");

			expect(storage.localFiles.has("custom-from-ms.md")).toBe(true);
		});
	});

	describe("startup modal in multiSelect mode", () => {
		it("opens multiSelect in promptNewSessionModal with no pre-ticked items", async () => {
			storage.files.set(FixturePrompt.A, "Content A");
			storage.files.set(FixturePrompt.B, "Content B");

			ui.multiSelectResult = {
				selectedIds: [`[${HOST_LABEL}] a.md`],
			};

			await service.promptNewSessionModal("sess-modal-ms-1");

			expect(ui.multiSelectCalls).toBe(1);
			const offered = ui.multiSelectOfferedItems[0];
			expect(offered.some((item) => item.label.includes("Ctrl+S"))).toBe(true);
			expect(offered.some((item) => item.label.includes("None / Clear all"))).toBe(true);
			// No items should be pre-ticked on a fresh startup modal
			expect(offered.some((item) => item.selected)).toBe(false);
		});

		it("applies multiple selected prompts from startup modal and saves them as project default", async () => {
			storage.files.set(FixturePrompt.A, "Content A");
			storage.files.set(FixturePrompt.B, "Content B");

			ui.multiSelectResult = {
				selectedIds: [`[${HOST_LABEL}] a.md`, `[${HOST_LABEL}] b.md`],
			};

			await service.promptNewSessionModal("sess-modal-ms-2");

			const config = await service.getCurrentConfig("sess-modal-ms-2");
			expect(config.decided).toBe(true);
			expect(config.activePrompts).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
			expect(defaults.value).toEqual([
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			]);
		});

		it("defaults to None and sets no default when startup modal multiSelect is cancelled (Escape)", async () => {
			storage.files.set(FixturePrompt.A, "Content A");

			ui.multiSelectResult = {
				cancelled: true,
				selectedIds: [],
			};

			await service.promptNewSessionModal("sess-modal-ms-3");

			const config = await service.getCurrentConfig("sess-modal-ms-3");
			expect(config.file).toBeNull();
			expect(config.activePrompts).toEqual([]);
			expect(config.decided).toBe(true);
			expect(defaults.value).toBeUndefined();
		});

		it("clears prompt and sets default to null when startup modal multiSelect returns empty selection", async () => {
			storage.files.set(FixturePrompt.A, "Content A");

			ui.multiSelectResult = {
				selectedIds: [],
			};

			await service.promptNewSessionModal("sess-modal-ms-4");

			const config = await service.getCurrentConfig("sess-modal-ms-4");
			expect(config.file).toBeNull();
			expect(config.activePrompts).toEqual([]);
			expect(config.decided).toBe(true);
			expect(defaults.value).toBeNull();
		});

		it("triggers create prompt when special action is chosen in startup modal multiSelect", async () => {
			ui.inputValue = "startup-created";
			ui.selectChoices = ["1. Built-in terminal editor"];
			ui.editorValue = "Created from startup modal";

			ui.multiSelectResult = {
				action: "create-local",
				selectedIds: [],
			};

			await service.promptNewSessionModal("sess-modal-ms-5");

			expect(storage.localFiles.has("startup-created.md")).toBe(true);
			const config = await service.getCurrentConfig("sess-modal-ms-5");
			expect(config.file).toBe("startup-created.md");
			expect(config.scope).toBe(PromptScope.Local);
			expect(config.decided).toBe(true);
		});
	});

	describe("editPrompt with Ctrl+N rename support", () => {
		it("renames a prompt via selectPromptToEdit Ctrl+N and continues to edit the renamed file", async () => {
			storage.files.set(FixturePrompt.Dev, "Old content");
			ui.inputValues = ["new-dev"];
			ui.editorValue = "New content for renamed prompt";

			ui.selectPromptToEditResults = [
				{ action: "rename", choice: `[${HOST_LABEL}] ${FixturePrompt.Dev}` },
				{ action: "edit", choice: `[${HOST_LABEL}] new-dev.md` },
			];

			const ok = await service.editPrompt("sess-rename-1");
			expect(ok).toBe(true);
			expect(storage.files.has(FixturePrompt.Dev)).toBe(false);
			expect(storage.files.get("new-dev.md")).toBe("New content for renamed prompt");
		});

		it("updates activePrompts and defaultPrompt when active prompt is renamed", async () => {
			storage.files.set(FixturePrompt.Dev, "Dev content");
			await sessionState.setSessionConfig("sess-rename-active", {
				file: FixturePrompt.Dev,
				scope: HOST_SCOPE,
				activePrompts: [{ name: FixturePrompt.Dev, scope: HOST_SCOPE }],
				mode: "append",
				enabled: true,
				decided: true,
			});
			await defaults.set([{ name: FixturePrompt.Dev, scope: HOST_SCOPE }]);

			ui.inputValues = ["renamed-active"];
			ui.selectPromptToEditResults = [
				{ action: "rename", choice: `[${HOST_LABEL}] ${FixturePrompt.Dev}` },
				{ cancelled: true },
			];

			await service.editPrompt("sess-rename-active");

			const config = await service.getCurrentConfig("sess-rename-active");
			expect(config.file).toBe("renamed-active.md");
			expect(config.activePrompts).toEqual([
				{ name: "renamed-active.md", scope: HOST_SCOPE },
			]);
			expect(defaults.value).toEqual([
				{ name: "renamed-active.md", scope: HOST_SCOPE },
			]);
		});

		it("rejects rename when target prompt name already exists", async () => {
			storage.files.set(FixturePrompt.Dev, "Dev content");
			storage.files.set(FixturePrompt.Beh, "Beh content");

			ui.inputValues = [FixturePrompt.Beh.replace(/\.md$/, "")];
			ui.selectPromptToEditResults = [
				{ action: "rename", choice: `[${HOST_LABEL}] ${FixturePrompt.Dev}` },
				{ cancelled: true },
			];

			await service.editPrompt("sess-rename-conflict");

			expect(storage.files.has(FixturePrompt.Dev)).toBe(true);
			expect(storage.files.has(FixturePrompt.Beh)).toBe(true);
			expect(ui.notifications.some((n) => n.type === "error" && n.message.includes("already exists"))).toBe(true);
		});

		it("cancels rename when input is dismissed (Escape)", async () => {
			storage.files.set(FixturePrompt.Dev, "Dev content");

			ui.inputValue = undefined; // user cancelled input
			ui.selectPromptToEditResults = [
				{ action: "rename", choice: `[${HOST_LABEL}] ${FixturePrompt.Dev}` },
				{ cancelled: true },
			];

			await service.editPrompt("sess-rename-cancel");

			expect(storage.files.has(FixturePrompt.Dev)).toBe(true);
			expect(ui.notifications.some((n) => n.message.includes("cancelled"))).toBe(true);
		});
	});

	describe("/sps-select with several names and argument completion", () => {
		it("activates every name given and saves them all as the default", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");

			await service.selectPrompt("s1", `${FixturePrompt.A} ${FixturePrompt.B}`);

			const config = await service.getCurrentConfig("s1");
			const expected = [
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
			];
			expect(config.activePrompts).toEqual(expected);
			expect(defaults.value).toEqual(expected);
		});

		it("accepts a [scope] prefix before any of the names", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");

			await service.selectPrompt("s1", `[${HOST_LABEL}] ${FixturePrompt.A} ${FixturePrompt.B}`);

			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts.map((p) => p.name)).toEqual([FixturePrompt.A, FixturePrompt.B]);
		});

		it("changes nothing when one of several names does not exist", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");
			await service.selectPrompt("s1", FixturePrompt.A);

			await service.selectPrompt("s1", `${FixturePrompt.B} nope.md`);

			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.A, scope: HOST_SCOPE }]);
			expect(ui.notifications.at(-1)?.type).toBe("warning");
		});

		it("completes prompt names and skips the ones already typed", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");

			const all = await service.completePromptArgs("");
			expect(all?.map((i) => i.value)).toEqual([FixturePrompt.A, FixturePrompt.B]);

			const rest = await service.completePromptArgs(`${FixturePrompt.A} `);
			expect(rest?.map((i) => i.value)).toEqual([`${FixturePrompt.A} ${FixturePrompt.B}`]);

			const partial = await service.completePromptArgs(`${FixturePrompt.A} b`);
			expect(partial?.map((i) => i.value)).toEqual([`${FixturePrompt.A} ${FixturePrompt.B}`]);

			expect(await service.completePromptArgs("zzz")).toBeNull();
		});
	});

	describe("/sps-select picker fallback", () => {
		it("dismissing the picker changes nothing and stays silent", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.A);
			const notificationsBefore = ui.notifications.length;
			ui.selectChoices = [];
			ui.selectChoice = undefined;

			const result = await service.selectPrompt("s1");

			expect(result).toBeUndefined();
			expect(ui.notifications.length).toBe(notificationsBefore);
			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.A, scope: HOST_SCOPE }]);
		});

		it("choosing (Done) straight away changes nothing and stays silent", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.A);
			const notificationsBefore = ui.notifications.length;
			ui.selectChoices = ["(Done)"];

			await service.selectPrompt("s1");

			expect(ui.notifications.length).toBe(notificationsBefore);
		});
	});

	describe("choosing no prompt", () => {
		it("startup modal: ticking nothing leaves an empty selection, not a disabled extension", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			ui.multiSelectResult = { selectedIds: [] };

			await service.promptNewSessionModal("s-none");

			const config = await service.getCurrentConfig("s-none");
			expect(config.enabled).toBe(true);
			expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none)");
		});

		it("/sps-select list: ticking nothing leaves an empty selection, not a disabled extension", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.A);
			ui.multiSelectResult = { selectedIds: [] };

			await service.selectPrompt("s1");

			const config = await service.getCurrentConfig("s1");
			expect(config.enabled).toBe(true);
			expect(ui.currentWidget?.[0]).toContain("Active Prompt: (none)");
		});

		it("/sps-select fallback: untoggling the last prompt leaves an empty selection, not a disabled extension", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.A);
			ui.selectChoices = [`[${HOST_LABEL}] a.md`, "(Done)"];

			await service.selectPrompt("s1");

			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts).toEqual([]);
			expect(config.enabled).toBe(true);
		});
	});

	describe("creating a prompt from the checkbox list", () => {
		const newPromptInputs = () => {
			ui.inputValue = "gamma";
			ui.selectChoices = ["1. Built-in terminal editor"];
			ui.editorValue = "Gamma content";
		};
		const gamma = { name: "gamma.md", scope: PromptScope.Local };

		it("/sps-select keeps the prompts already ticked and adds the new one", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			storage.files.set(FixturePrompt.B, "B content");
			newPromptInputs();
			ui.multiSelectResult = {
				action: "create-local",
				selectedIds: [`[${HOST_LABEL}] a.md`, `[${HOST_LABEL}] b.md`],
			};

			await service.selectPrompt("s1");

			const expected = [
				{ name: FixturePrompt.A, scope: HOST_SCOPE },
				{ name: FixturePrompt.B, scope: HOST_SCOPE },
				gamma,
			];
			expect((await service.getCurrentConfig("s1")).activePrompts).toEqual(expected);
			expect(defaults.value).toEqual(expected);
		});

		it("startup modal keeps the prompts already ticked and adds the new one", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			newPromptInputs();
			ui.multiSelectResult = { action: "create-local", selectedIds: [`[${HOST_LABEL}] a.md`] };

			await service.promptNewSessionModal("s-new");

			const config = await service.getCurrentConfig("s-new");
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.A, scope: HOST_SCOPE }, gamma]);
		});

		it("cancelling the name prompt leaves the selection as it was", async () => {
			storage.files.set(FixturePrompt.A, "A content");
			await service.selectPrompt("s1", FixturePrompt.A);
			ui.inputValue = undefined;
			ui.multiSelectResult = { action: "create-local", selectedIds: [] };

			await service.selectPrompt("s1");

			const config = await service.getCurrentConfig("s1");
			expect(config.activePrompts).toEqual([{ name: FixturePrompt.A, scope: HOST_SCOPE }]);
		});
	});

	describe("multiSelect item loadContent", () => {
		it("supplies loadContent callback on non-special multiSelect items", async () => {
			storage.files.set(FixturePrompt.Dev, "Dev content preview test");
			ui.multiSelectResult = { selectedIds: [] };

			await service.selectPrompt("sess-load-test");

			const offered = ui.multiSelectOfferedItems[0];
			const devItem = offered.find((it) => it.name === FixturePrompt.Dev);
			expect(devItem).toBeDefined();
			expect(typeof devItem?.loadContent).toBe("function");
			const content = await devItem?.loadContent?.();
			expect(content).toBe("Dev content preview test");
		});
	});

	describe("ancestor directory inheritance and cross-directory sync", () => {
		it("presents inherited A/B/C prompts in startup modal without pre-ticking them and activates chosen ones", async () => {
			storage.localFiles.set(FixturePrompt.Duplicate, "From C");
			storage.parentLocalFiles.set(FixturePrompt.Duplicate, "From B");
			storage.grandparentLocalFiles.set(FixturePrompt.GrandparentRules, "From A");

			ui.multiSelectResult = {
				selectedIds: [
					`[local] ${FixturePrompt.Duplicate}`,
					`[${MockStorage.PARENT_LABEL}] ${FixturePrompt.Duplicate}`,
					`[${MockStorage.GRANDPARENT_LABEL}] ${FixturePrompt.GrandparentRules}`,
				],
			};

			await service.promptNewSessionModal("sess-abc");

			const offered = ui.multiSelectOfferedItems[0];
			const promptItems = offered.filter((it) => !it.isSpecial);
			expect(promptItems.map((it) => it.label)).toEqual([
				`[local] ${FixturePrompt.Duplicate}`,
				`[${MockStorage.PARENT_LABEL}] ${FixturePrompt.Duplicate}`,
				`[${MockStorage.GRANDPARENT_LABEL}] ${FixturePrompt.GrandparentRules}`,
			]);
			expect(promptItems.every((it) => it.selected === false)).toBe(true);

			const built = await service.resolvePromptForTurn("sess-abc", { basePrompt: "Base" });
			expect(built).toContain("From C");
			expect(built).toContain("From B");
			expect(built).toContain("From A");
			expect(built).toContain(`### [local] ${FixturePrompt.Duplicate}`);
			expect(built).toContain(`### [${MockStorage.PARENT_LABEL}] ${FixturePrompt.Duplicate}`);
			expect(built).toContain(`### [${MockStorage.GRANDPARENT_LABEL}] ${FixturePrompt.GrandparentRules}`);
		});

		it("supports selecting ancestor prompts by [local:↑N dir] argument tokens and completions", async () => {
			storage.localFiles.set(FixturePrompt.Duplicate, "From C");
			storage.parentLocalFiles.set(FixturePrompt.Duplicate, "From B");
			storage.grandparentLocalFiles.set(FixturePrompt.GrandparentRules, "From A");

			const completions = await service.completePromptArgs(`[${MockStorage.PARENT_LABEL}] `);
			expect(completions?.some((c) => c.value.includes(FixturePrompt.GrandparentRules))).toBe(true);

			await service.selectPrompt(
				"sess-arg-ancestor",
				`[${MockStorage.PARENT_LABEL}] ${FixturePrompt.Duplicate} [${MockStorage.GRANDPARENT_LABEL}] ${FixturePrompt.GrandparentRules}`,
			);
			const built = await service.resolvePromptForTurn("sess-arg-ancestor", { basePrompt: "Base" });
			expect(built).toContain("From B");
			expect(built).toContain("From A");
			expect(built).not.toContain("From C");
		});

		it("allows creating a same-named local prompt in C even when B already defines it", async () => {
			storage.parentLocalFiles.set(FixturePrompt.ParentShared, "From B");
			ui.inputValue = FixturePrompt.ParentShared;
			ui.editorValue = "From C";

			const created = await service.createNewPrompt("sess-create-c", PromptScope.Local);

			expect(created).toBe(FixturePrompt.ParentShared);
			expect(storage.localFiles.get(FixturePrompt.ParentShared)).toBe("From C");
			expect(storage.parentLocalFiles.get(FixturePrompt.ParentShared)).toBe("From B");
		});

		it("supports editing, renaming, deleting, and moving inherited parent prompts and syncs references", async () => {
			storage.parentLocalFiles.set(FixturePrompt.ParentShared, "Parent v1");
			ui.selectPromptToEditResults = [
				{ action: "edit", choice: `[${MockStorage.PARENT_LABEL}] ${FixturePrompt.ParentShared}` },
			];
			ui.editorValue = "Parent v2";

			expect(await service.editPrompt("sess-edit")).toBe(true);
			expect(storage.parentLocalFiles.get(FixturePrompt.ParentShared)).toBe("Parent v2");
			expect(storage.localFiles.has(FixturePrompt.ParentShared)).toBe(false);

			// Rename inherited prompt via Ctrl+N -> Edit
			ui.selectPromptToEditResults = [
				{ action: "rename", choice: `[${MockStorage.PARENT_LABEL}] ${FixturePrompt.ParentShared}` },
				{ action: "edit", choice: `[${MockStorage.PARENT_LABEL}] ${FixturePrompt.New}` },
			];
			ui.inputValue = FixturePrompt.New;
			ui.editorValue = "Parent v3";

			expect(await service.editPrompt("sess-rename")).toBe(true);
			expect(storage.parentLocalFiles.has(FixturePrompt.ParentShared)).toBe(false);
			expect(storage.parentLocalFiles.get(FixturePrompt.New)).toBe("Parent v3");
			expect(sessionState.syncCalls.some((c) => c.from.name === FixturePrompt.ParentShared && c.to?.name === FixturePrompt.New)).toBe(true);
			expect(defaults.syncCalls.some((c) => c.from.name === FixturePrompt.ParentShared && c.to?.name === FixturePrompt.New)).toBe(true);

			// Move inherited prompt to current local dir C
			ui.selectChoices = [
				`[${MockStorage.PARENT_LABEL}] ${FixturePrompt.New}`,
				destinationFor(PromptScope.Local),
			];
			expect(await service.movePrompt("sess-move")).toBe(true);
			expect(storage.parentLocalFiles.has(FixturePrompt.New)).toBe(false);
			expect(storage.localFiles.get(FixturePrompt.New)).toBe("Parent v3");
			expect(
				sessionState.syncCalls.some(
					(c) =>
						c.from.name === FixturePrompt.New &&
						c.from.sourceDir === MockStorage.PARENT_DIR &&
						c.to?.sourceDir === MockStorage.LOCAL_DIR,
				),
			).toBe(true);
			expect(
				defaults.syncCalls.some(
					(c) =>
						c.from.name === FixturePrompt.New &&
						c.from.sourceDir === MockStorage.PARENT_DIR &&
						c.to?.sourceDir === MockStorage.LOCAL_DIR,
				),
			).toBe(true);

			// Delete remaining inherited prompt
			storage.grandparentLocalFiles.set(FixturePrompt.GrandparentRules, "From A");
			ui.selectChoice = `[${MockStorage.GRANDPARENT_LABEL}] ${FixturePrompt.GrandparentRules}`;
			ui.confirmValue = true;
			expect(await service.deletePrompt("sess-del")).toBe(true);
			expect(storage.grandparentLocalFiles.has(FixturePrompt.GrandparentRules)).toBe(false);
			expect(
				defaults.syncCalls.some(
					(c) =>
						c.from.name === FixturePrompt.GrandparentRules &&
						c.from.sourceDir === MockStorage.GRANDPARENT_DIR &&
						c.to === null,
				),
			).toBe(true);
		});

		it("supports moving a current local prompt up to an existing parent directory", async () => {
			storage.localFiles.set(FixturePrompt.A, "Local A");
			storage.parentLocalFiles.set(FixturePrompt.B, "Existing B");
			ui.selectChoices = [
				`[local] ${FixturePrompt.A}`,
				`[${MockStorage.PARENT_LABEL}] Parent directory (${MockStorage.PARENT_DIR})`,
			];

			expect(await service.movePrompt("sess-move-up")).toBe(true);
			expect(storage.localFiles.has(FixturePrompt.A)).toBe(false);
			expect(storage.parentLocalFiles.get(FixturePrompt.A)).toBe("Local A");
		});
	});
});

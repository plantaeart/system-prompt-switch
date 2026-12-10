import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { FsStorageAdapter } from "./adapters/fs-storage.adapter";
import { DefaultPromptAdapter } from "./adapters/default-prompt.adapter";
import { type EditorComponentFactory, PiUIAdapter } from "./adapters/pi-ui.adapter";
import { SessionStateAdapter } from "./adapters/session-state.adapter";
import { resolveHostPaths } from "./core/paths";
import { formatOriginLabel } from "./core/prompt-scope-label";
import { PromptService, formatScope, resolveScope } from "./core/prompt-service";
import { logger } from "./core/logger";
import type { ActivePromptRef } from "./core/types/active-prompt-ref.type";
import { PromptScope } from "./core/types/prompt-scope.type";
import {
	EXTENSION_COMMAND_CATALOG,
	ExtensionCommand,
} from "./core/types/extension-command.type";
import { ExtensionEventType } from "./core/types/extension-event-type.type";
import { SKIPPED_SESSION_REASONS } from "./core/types/session-start-reason.type";
import type { MergeMode } from "./core/types/merge-mode.type";

type OmpSetting = { get(scope: unknown): unknown };

type OmpSettingsRegistry = {
	lookup(id: string): OmpSetting | undefined;
	register(definition: { id: string; type: "boolean"; default: boolean }): OmpSetting;
};

function hasOmpSettings(pi: ExtensionAPI): pi is ExtensionAPI & { pi: { settings: unknown } } {
	return "pi" in pi && typeof pi.pi === "object" && pi.pi !== null && "settings" in pi.pi;
}

function promptOnStartupFromPiConfig(): boolean {
	try {
		const config: unknown = JSON.parse(
			fs.readFileSync(path.join(getAgentDir(), "extensions", "system-prompt-switch.json"), "utf-8"),
		);
		if (
			config &&
			typeof config === "object" &&
			"promptOnStartup" in config &&
			typeof config.promptOnStartup === "boolean"
		) {
			return config.promptOnStartup;
		}
	} catch {
		// Missing or malformed optional configuration keeps the default.
	}
	return true;
}

async function promptOnStartupFromConfig(pi: ExtensionAPI): Promise<boolean> {
	if (!hasOmpSettings(pi)) return promptOnStartupFromPiConfig();
	try {
		const settings = pi.pi.settings;
		const registry = (await import(
			// @ts-expect-error -- OMP resolves this legacy package subpath at runtime.
			"@earendil-works/pi-coding-agent/config/registry"
		)) as OmpSettingsRegistry;
		const setting =
			registry.lookup("systemPromptSwitch.promptOnStartup") ??
			registry.register({
				id: "systemPromptSwitch.promptOnStartup",
				type: "boolean",
				default: true,
			});
		return setting.get(settings) === true;
	} catch {
		// The host's Settings are not initialised outside a session (for example
		// while `omp plugin install` loads this extension), so keep the default.
		return true;
	}
}

/** The whole extension; each host entry (`extensions/index.ts` for OMP, `extensions/pi.ts` for Pi) passes its editor. */
export function systemPromptSwitchExtension(pi: ExtensionAPI, editorComponent: EditorComponentFactory): void {
	const storage = new FsStorageAdapter();
	const sessionState = new SessionStateAdapter();
	const uiAdapter = new PiUIAdapter({ editorComponent });
	const defaultAdapter = new DefaultPromptAdapter();
	const service = new PromptService(storage, sessionState, uiAdapter, defaultAdapter);

	// Wire session entry persistence into Pi session JSONL
	sessionState.setAppendEntryFn((customType, data) => {
		pi.appendEntry(customType, data);
	});

	function bindHost(ctx: ExtensionContext): string {
		uiAdapter.setHost(ctx);
		storage.setCwd(ctx.cwd);
		defaultAdapter.setCwd(ctx.cwd);
		sessionState.setCwd(ctx.cwd);
		sessionState.setEntryProvider(ctx.sessionManager);
		// ponytail: never invent an id. Collapsing an empty session id onto a shared
		// "default" key made one session's decision leak into the next. An empty id
		// is passed through so session state reads nothing. Logged once, by
		// SESSION_START, rather than on every command.
		return ctx.sessionManager.getSessionId() ?? "";
	}

	// --- Commands ---

	pi.registerCommand(ExtensionCommand.SELECT, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.SELECT].description,
		getArgumentCompletions: (prefix: string) => service.completePromptArgs(prefix),
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.selectPrompt(sessionId, args);
		},
	});

	pi.registerCommand(ExtensionCommand.INJECT, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.INJECT].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.injectPrompt(sessionId);
		},
	});


	pi.registerCommand(ExtensionCommand.NEW, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.NEW].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.createNewPrompt(sessionId);
		},
	});

	pi.registerCommand(ExtensionCommand.EDIT, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.EDIT].description,
		getArgumentCompletions: (prefix: string) => service.completePromptArgs(prefix),
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.editPrompt(sessionId, args);
		},
	});

	pi.registerCommand(ExtensionCommand.DELETE, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.DELETE].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.deletePrompt(sessionId);
		},
	});

	pi.registerCommand(ExtensionCommand.MOVE, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.MOVE].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			await service.movePrompt(sessionId);
		},
	});

	pi.registerCommand(ExtensionCommand.MODE, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.MODE].description,
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			const clean = args.trim().toLowerCase();
			if (clean === "append" || clean === "replace") {
				await service.toggleMode(sessionId, clean as MergeMode);
			} else if (clean === "" || clean === "toggle") {
				await service.toggleMode(sessionId);
			} else {
				ctx.ui.notify(
					`Usage: ${EXTENSION_COMMAND_CATALOG[ExtensionCommand.MODE].usage}`,
					"error",
				);
			}
		},
	});

	pi.registerCommand(ExtensionCommand.INFO, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.INFO].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			const config = await service.getCurrentConfig(sessionId);
			const files = await storage.list();
			const paths = resolveHostPaths(ctx.cwd);

			const activeList: ActivePromptRef[] =
				config.activePrompts && config.activePrompts.length > 0
					? config.activePrompts
					: config.file
						? [
								{
									name: config.file,
									scope: resolveScope(config.scope, paths.host),
								},
							]
						: [];

			let activeSize = 0;
			for (const p of activeList) {
				const content = await storage.read(p.name, p.scope, p.sourceDir);
				activeSize += content?.length ?? 0;
			}

			const localDir = storage.getLocalDirectory();
			const promptFileLabel =
				activeList.length > 0
					? activeList
							.map((p) => `[${formatOriginLabel(p.scope, p.sourceDir, localDir)}] ${p.name}`)
							.join(" + ")
					: "(None / Default)";
			const lines = [
				"--- System Prompt Switch ---",
				`Host:             ${paths.host.toUpperCase()}`,
				`Session ID:       ${sessionId}`,
				`Prompt File:      ${promptFileLabel}`,
				`Mode:             ${config.mode}`,
				`Enabled:          ${config.enabled}`,
				`Prompt Size:      ${activeSize} chars`,
				`OMP Directory:    ${storage.getGlobalDirectory(PromptScope.GlobalOmp)}`,
				`PI Directory:     ${storage.getGlobalDirectory(PromptScope.GlobalPi)}`,
				`Local Directory:  ${localDir}`,
				`Available:        ${files.length > 0 ? files.map((f) => `[${f.originLabel ?? formatScope(f.scope)}] ${f.name}`).join(", ") : "(none)"}`,
			];

			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
	pi.registerCommand(ExtensionCommand.PATH, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.PATH].description,
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = bindHost(ctx);
			const lines = await service.getPathsSummary(sessionId);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand(ExtensionCommand.LOGS, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.LOGS].description,
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			bindHost(ctx);
			const lines = parseInt(args.trim(), 10) || 20;
			const recent = logger.getRecent(lines);
			const output = [
				"=== System Prompt Switch Logs ===",
				`Log file: ${logger.getLogPath()}`,
				`Live tail: tail -f "${logger.getLogPath()}"`,
				"---------------------------------",
				...recent,
			];
			ctx.ui.notify(output.join("\n"), "info");
		},
	});

	// --- Lifecycle Hooks ---

	pi.on(ExtensionEventType.SessionStart, async (event: SessionStartEvent, ctx: ExtensionContext) => {
		const sessionId = bindHost(ctx);

		// ponytail: decide by the reasons that SUPPRESS the prompt, never by
		// matching one that shows it. Anything else - including an absent reason -
		// is a session we should ask about.
		// SPS_START_PICKER=0: a client (e.g. a chat UI over ACP) picks the prompt with
		// /sps-select itself; over ACP the picker would not block the first message.
		// promptOnStartup=false: the user opted out in the Pi/OMP config.
		const skipped =
			!(await promptOnStartupFromConfig(pi)) ||
			SKIPPED_SESSION_REASONS.has(event.reason as string) ||
			process.env.SPS_START_PICKER?.trim() === "0";
		logger.info("SESSION_START", "session_start event received", {
			// reason is optional: a plain launch has been observed sending none, so
			// never rely on it being populated.
			reason: event.reason ?? "(none)",
			sessionId,
			hasUI: ctx.hasUI,
			decision: skipped ? "refresh only" : "ask for prompt",
		});

		if (skipped) {
			void service.updateStatus(sessionId);
			return;
		}
		// Detach modal from event watchdog so user dialogs have unlimited time.
		void service.promptNewSessionModal(sessionId);
	});

	pi.on(ExtensionEventType.SessionShutdown, (_event, ctx: ExtensionContext) => {
		logger.info("SESSION_SHUTDOWN", "session_shutdown event received");
		if (ctx.hasUI) {
			uiAdapter.setHost(ctx);
			uiAdapter.setWidget(undefined);
		}
	});

	// --- System Prompt Injection ---

	pi.on(
		ExtensionEventType.BeforeAgentStart,
		async (
			event: BeforeAgentStartEvent,
			ctx: ExtensionContext,
		): Promise<BeforeAgentStartEventResult | void> => {
			const sessionId = bindHost(ctx);
			const opts = event.systemPromptOptions;

			const resolvedPrompt = await service.resolvePromptForTurn(sessionId, {
				basePrompt: event.systemPrompt,
				tools: (opts?.toolSnippets as Record<string, string>) ?? {},
				appendSystemPrompt: opts?.appendSystemPrompt,
				contextFiles: opts?.contextFiles as Array<{ path: string; content: string }>,
				skills: opts?.skills as Array<{
					name: string;
					description: string;
					filePath: string;
					disableModelInvocation?: boolean;
				}>,
				cwd: opts?.cwd ?? ctx.cwd,
			});

			if (resolvedPrompt !== event.systemPrompt) {
				return { systemPrompt: resolvedPrompt };
			}
		},
	);
}

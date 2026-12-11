import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "bun:test";
import { detectHost, resolveHostPaths, resolveLocalPromptDirs, sameFsPath } from "../../src/core/paths";
import { formatLocalOrigin, parseScopedOptionLabel } from "../../src/core/prompt-scope-label";
import { HostPlatform } from "../../src/core/types/host-platform.type";
import { PromptScope } from "../../src/core/types/prompt-scope.type";

describe("paths", () => {
	it("detects omp host when OMPCODE=1", () => {
		expect(detectHost({ OMPCODE: "1" }, ["node"])).toBe(HostPlatform.Omp);
	});

	it("detects omp host when argv includes omp binary", () => {
		expect(detectHost({}, ["/usr/local/bin/omp", "run"])).toBe(HostPlatform.Omp);
	});

	it("defaults to pi host when neither OMPCODE nor omp argv is set", () => {
		expect(detectHost({}, ["node", "pi.js"])).toBe(HostPlatform.Pi);
	});

	it("resolves omp directories to .omp/agent/", () => {
		const paths = resolveHostPaths("/test/project", { OMPCODE: "1" }, []);
		const home = os.homedir();

		expect(paths.host).toBe(HostPlatform.Omp);
		expect(paths.globalPromptDir).toBe(
			path.join(home, ".omp", "agent", "system-prompts-switch"),
		);
		expect(paths.localPromptDir).toBe(
			path.join("/test/project", ".agents", "system-prompts-switch"),
		);
		expect(paths.statePath).toBe(
			path.join(
				home,
				".omp",
				"agent",
				"state",
				"system-prompt-switch",
				"sessions.json",
			),
		);
	});

	it("resolves pi directories to .pi/agent/", () => {
		const paths = resolveHostPaths("/test/project", {}, []);
		const home = os.homedir();

		expect(paths.host).toBe(HostPlatform.Pi);
		expect(paths.globalPromptDir).toBe(
			path.join(home, ".pi", "agent", "system-prompts-switch"),
		);
		expect(paths.localPromptDir).toBe(
			path.join("/test/project", ".agents", "system-prompts-switch"),
		);
		expect(paths.statePath).toBe(
			path.join(
				home,
				".pi",
				"agent",
				"state",
				"system-prompt-switch",
				"sessions.json",
			),
		);
	});

	it("respects environment variable overrides", () => {
		const paths = resolveHostPaths("/test/project", {
			SPS_PROMPT_DIR: "/custom/global/prompts",
			SPS_LOCAL_PROMPT_DIR: "/custom/local/prompts",
			SPS_STATE_PATH: "/custom/state/sessions.json",
		});

		expect(paths.globalPromptDir).toBe("/custom/global/prompts");
		expect(paths.localPromptDir).toBe("/custom/local/prompts");
		expect(paths.statePath).toBe("/custom/state/sessions.json");
	});

	// --- Bug 2: both global dirs are always resolved, plus an explicit host override ---

	it("resolves BOTH global dirs regardless of the detected host", () => {
		const home = os.homedir();
		for (const env of [{ OMPCODE: "1" }, {}]) {
			const paths = resolveHostPaths("/test/project", env, []);
			expect(paths.ompGlobalPromptDir).toBe(
				path.join(home, ".omp", "agent", "system-prompts-switch"),
			);
			expect(paths.piGlobalPromptDir).toBe(
				path.join(home, ".pi", "agent", "system-prompts-switch"),
			);
		}
	});

	it("SPS_HOST forces the detected host and wins over OMPCODE", () => {
		expect(detectHost({ SPS_HOST: "pi", OMPCODE: "1" }, [])).toBe(HostPlatform.Pi);
		expect(detectHost({ SPS_HOST: "omp" }, [])).toBe(HostPlatform.Omp);
	});

	it("ignores a bogus SPS_HOST value", () => {
		expect(detectHost({ SPS_HOST: "nonsense", OMPCODE: "1" }, [])).toBe(HostPlatform.Omp);
	});

	it("resolves local prompt directories from cwd up to filesystem root (C -> B -> A)", () => {
		const root = path.parse(path.resolve("/")).root;
		const cwd = path.join(root, "workspace-a", "group-b", "project-c");
		const dirs = resolveLocalPromptDirs(cwd, {});

		expect(dirs[0]).toBe(path.join(cwd, ".agents", "system-prompts-switch"));
		expect(dirs[1]).toBe(
			path.join(root, "workspace-a", "group-b", ".agents", "system-prompts-switch"),
		);
		expect(dirs[2]).toBe(path.join(root, "workspace-a", ".agents", "system-prompts-switch"));
		expect(dirs[dirs.length - 1]).toBe(path.join(root, ".agents", "system-prompts-switch"));
	});

	it("returns only the override directory when SPS_LOCAL_PROMPT_DIR is set", () => {
		const dirs = resolveLocalPromptDirs("/workspace-a/group-b/project-c", {
			SPS_LOCAL_PROMPT_DIR: "/override/local",
		});
		expect(dirs).toEqual(["/override/local"]);
	});

	it("compares filesystem paths reliably across trailing slashes", () => {
		const base = path.resolve("/workspace-a/group-b");
		expect(sameFsPath(base, `${base}${path.sep}`)).toBe(true);
		expect(sameFsPath(base, path.resolve("/workspace-a/other"))).toBe(false);
	});

	it("formats ancestor local origins as local:↑N <dirName> and parses them back", () => {
		const root = path.parse(path.resolve("/")).root;
		const localA = path.join(root, "A", ".agents", "system-prompts-switch");
		const localB = path.join(root, "A", "B", ".agents", "system-prompts-switch");
		const localC = path.join(root, "A", "B", "C", ".agents", "system-prompts-switch");
		const localRoot = path.join(root, ".agents", "system-prompts-switch");

		expect(formatLocalOrigin(localC, localC)).toBe("local");
		expect(formatLocalOrigin(localB, localC)).toBe("local:↑1 B");
		expect(formatLocalOrigin(localA, localC)).toBe("local:↑2 A");

		const expectedRootName = root.replace(/[\\/]+$/, "") || "/";
		expect(formatLocalOrigin(localRoot, localC)).toBe(`local:↑3 ${expectedRootName}`);

		expect(parseScopedOptionLabel("[local:↑1 B] rules.md")).toEqual({
			name: "rules.md",
			scope: PromptScope.Local,
			originLabel: "local:↑1 B",
		});
		expect(parseScopedOptionLabel("[local:↑2 A] rules.md")).toEqual({
			name: "rules.md",
			scope: PromptScope.Local,
			originLabel: "local:↑2 A",
		});
	});
});

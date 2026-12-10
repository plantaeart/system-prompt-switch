import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DefaultPromptAdapter } from "../../src/adapters/default-prompt.adapter";
import { PromptScope } from "../../src/core/types/prompt-scope.type";

describe("DefaultPromptAdapter", () => {
	let dir: string;
	let file: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "sps-default-"));
		file = path.join(dir, "defaults.json");
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	function adapterFor(cwd: string): DefaultPromptAdapter {
		const a = new DefaultPromptAdapter(file);
		a.setCwd(cwd);
		return a;
	}

	it("keeps never-chosen, chose-None and a prompt distinct, across instances", async () => {
		const a = adapterFor("/proj/a");
		expect(await a.get()).toBeUndefined();

		await a.set([{ name: "x.md", scope: PromptScope.Local }]);
		expect(await adapterFor("/proj/a").get()).toEqual([{ name: "x.md", scope: PromptScope.Local }]);

		await a.set([
			{ name: "x.md", scope: PromptScope.Local },
			{ name: "y.md", scope: PromptScope.GlobalPi },
		]);
		expect(await adapterFor("/proj/a").get()).toEqual([
			{ name: "x.md", scope: PromptScope.Local },
			{ name: "y.md", scope: PromptScope.GlobalPi },
		]);

		await a.set(null);
		expect(await adapterFor("/proj/a").get()).toBeNull();
	});

	it("forgets a default set to undefined, leaving other projects intact", async () => {
		await adapterFor("/proj/a").set({ name: "x.md", scope: PromptScope.Local });
		await adapterFor("/proj/b").set(null);
		await adapterFor("/proj/a").set(undefined);

		expect(await adapterFor("/proj/a").get()).toBeUndefined();
		expect(await adapterFor("/proj/b").get()).toBeNull();
	});

	it("scopes the default per project", async () => {
		await adapterFor("/proj/a").set({ name: "x.md", scope: PromptScope.Local });
		expect(await adapterFor("/proj/b").get()).toBeUndefined();
	});

	it("reads a corrupt file as never-chosen", async () => {
		fs.writeFileSync(file, "{not json");
		expect(await adapterFor("/proj/a").get()).toBeUndefined();
	});

	it("syncs renamed and moved global prompt references across all projects", async () => {
		await adapterFor("/proj/one").set([
			{ name: "shared.md", scope: PromptScope.GlobalPi },
			{ name: "keep.md", scope: PromptScope.GlobalOmp },
		]);
		await adapterFor("/proj/two").set([
			{ name: "shared.md", scope: PromptScope.GlobalPi },
		]);

		const two = adapterFor("/proj/two");
		await two.syncPromptReferences(
			{ name: "shared.md", scope: PromptScope.GlobalPi },
			{ name: "renamed.md", scope: PromptScope.GlobalOmp },
		);

		expect(await adapterFor("/proj/one").get()).toEqual([
			{ name: "renamed.md", scope: PromptScope.GlobalOmp },
			{ name: "keep.md", scope: PromptScope.GlobalOmp },
		]);
		expect(await adapterFor("/proj/two").get()).toEqual([
			{ name: "renamed.md", scope: PromptScope.GlobalOmp },
		]);
	});

	it("syncs inherited local prompt references only for projects pointing to that sourceDir", async () => {
		const parentLocalDir = path.join(dir, "A", "B", ".agents", "system-prompts-switch");
		const otherLocalDir = path.join(dir, "X", ".agents", "system-prompts-switch");
		const projB = path.join(dir, "A", "B");
		const projC1 = path.join(dir, "A", "B", "C1");
		const projC2 = path.join(dir, "A", "B", "C2");
		const projX = path.join(dir, "X");

		await adapterFor(projB).set([{ name: "base.md", scope: PromptScope.Local }]);
		await adapterFor(projC1).set([{ name: "base.md", scope: PromptScope.Local, sourceDir: parentLocalDir }]);
		await adapterFor(projC2).set([{ name: "base.md", scope: PromptScope.Local, sourceDir: parentLocalDir }]);
		await adapterFor(projX).set([{ name: "base.md", scope: PromptScope.Local }]);

		await adapterFor(projC2).syncPromptReferences(
			{ name: "base.md", scope: PromptScope.Local, sourceDir: parentLocalDir },
			{ name: "core.md", scope: PromptScope.Local, sourceDir: parentLocalDir },
		);

		expect(await adapterFor(projB).get()).toEqual([{ name: "core.md", scope: PromptScope.Local }]);
		expect(await adapterFor(projC1).get()).toEqual([
			{ name: "core.md", scope: PromptScope.Local, sourceDir: parentLocalDir },
		]);
		expect(await adapterFor(projC2).get()).toEqual([
			{ name: "core.md", scope: PromptScope.Local, sourceDir: parentLocalDir },
		]);
		// Unrelated sibling project with its own local base.md must stay untouched
		expect(await adapterFor(projX).get()).toEqual([{ name: "base.md", scope: PromptScope.Local }]);
		expect(otherLocalDir).not.toBe(parentLocalDir);
	});

	it("removes deleted prompt references across projects and clears empty defaults", async () => {
		await adapterFor("/proj/one").set([{ name: "gone.md", scope: PromptScope.GlobalPi }]);
		await adapterFor("/proj/two").set([
			{ name: "gone.md", scope: PromptScope.GlobalPi },
			{ name: "stay.md", scope: PromptScope.GlobalPi },
		]);

		await adapterFor("/proj/two").syncPromptReferences(
			{ name: "gone.md", scope: PromptScope.GlobalPi },
			null,
		);

		expect(await adapterFor("/proj/one").get()).toBeUndefined();
		expect(await adapterFor("/proj/two").get()).toEqual([
			{ name: "stay.md", scope: PromptScope.GlobalPi },
		]);
	});
});

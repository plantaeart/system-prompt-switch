import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SessionStateAdapter } from "../../src/adapters/session-state.adapter";

describe("sessions.json concurrent writers", () => {
	let dir: string;
	let statePath: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "sps-lock-"));
		statePath = path.join(dir, "sessions.json");
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("keeps every session when several processes write at once", async () => {
		const writer = path.resolve(import.meta.dir, "../helpers/session-writer.ts");
		const procs = ["p0", "p1", "p2", "p3", "p4", "p5"].map((prefix) =>
			Bun.spawn([process.execPath, writer, statePath, prefix, "10"], { stdout: "ignore", stderr: "ignore" }),
		);
		await Promise.all(procs.map((p) => p.exited));

		const keys = Object.keys(JSON.parse(fs.readFileSync(statePath, "utf-8")));
		expect(keys).toHaveLength(60);
	});

	it("leaves no lock or temp file behind", async () => {
		await new SessionStateAdapter(statePath).setSessionConfig("s1", { enabled: true } as never);
		expect(fs.readdirSync(dir)).toEqual(["sessions.json"]);
	});

	it("breaks a stale lock left by a crashed process", async () => {
		const lock = `${statePath}.lock`;
		fs.mkdirSync(lock);
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(lock, old, old);

		await new SessionStateAdapter(statePath).setSessionConfig("s1", { enabled: true } as never);

		expect(Object.keys(JSON.parse(fs.readFileSync(statePath, "utf-8")))).toEqual(["s1"]);
	});

	it("keeps writers' sessions and applies a rename when both run at once", async () => {
		const seed: Record<string, unknown> = {};
		for (let i = 0; i < 10; i++) {
			seed[`seed-${i}`] = { enabled: true, file: "old.md", scope: "local", activePrompts: [{ name: "old.md", scope: "local" }], updatedAt: 1 };
		}
		fs.writeFileSync(statePath, JSON.stringify(seed));

		const h = (f: string) => path.resolve(import.meta.dir, "../helpers", f);
		const procs = [
			Bun.spawn([process.execPath, h("session-renamer.ts"), statePath, "5"], { stdout: "ignore", stderr: "ignore" }),
			...["w0", "w1", "w2", "w3"].map((prefix) =>
				Bun.spawn([process.execPath, h("session-writer.ts"), statePath, prefix, "10"], { stdout: "ignore", stderr: "ignore" }),
			),
		];
		await Promise.all(procs.map((p) => p.exited));

		const all = JSON.parse(fs.readFileSync(statePath, "utf-8")) as Record<string, { activePrompts?: { name: string }[] }>;
		expect(Object.keys(all)).toHaveLength(10 + 40);
		for (let i = 0; i < 10; i++) {
			expect(all[`seed-${i}`].activePrompts?.map((r) => r.name)).toEqual(["new.md"]);
		}
	});

	it("never exposes a half-written file to a reader", async () => {
		const h = (f: string) => path.resolve(import.meta.dir, "../helpers", f);
		fs.writeFileSync(statePath, "{}");
		const reader = Bun.spawn([process.execPath, h("session-reader.ts"), statePath, "1500"], { stdout: "ignore", stderr: "ignore" });
		const writers = ["a", "b"].map((prefix) =>
			Bun.spawn([process.execPath, h("session-writer.ts"), statePath, prefix, "60"], { stdout: "ignore", stderr: "ignore" }),
		);
		await Promise.all(writers.map((p) => p.exited));

		expect(await reader.exited).toBe(0);
	});

	it("proceeds unlocked after the wait budget when a fresh lock is never released", async () => {
		fs.mkdirSync(`${statePath}.lock`); // fresh mtime: not stale

		await new SessionStateAdapter(statePath).setSessionConfig("s1", { enabled: true } as never);

		expect(Object.keys(JSON.parse(fs.readFileSync(statePath, "utf-8")))).toEqual(["s1"]);
		expect(fs.existsSync(`${statePath}.lock`)).toBe(true); // someone else's lock is left alone
	}, 10_000);
});

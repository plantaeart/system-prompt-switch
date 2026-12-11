import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveHostPaths, resolveLocalPromptDirs, sameFsPath } from "../core/paths";
import { formatLocalOrigin } from "../core/prompt-scope-label";
import { HostPlatform } from "../core/types/host-platform.type";
import type { PromptFileInfo } from "../core/types/prompt-file-info.type";
import { globalScopeFor, PromptScope } from "../core/types/prompt-scope.type";
import type { StoragePort } from "../ports/storage.port";

export interface FsStorageOptions {
	globalDir?: string;
	ompGlobalDir?: string;
	piGlobalDir?: string;
	localDir?: string;
	localDirs?: string[];
	cwd?: string;
}

export class FsStorageAdapter implements StoragePort {
	private ompGlobalDir: string;
	private piGlobalDir: string;
	private detectedHost: HostPlatform;
	private localDir: string;
	private localDirs: string[];

	constructor(options?: FsStorageOptions) {
		const resolved = resolveHostPaths(options?.cwd);
		this.detectedHost = resolved.host;
		if (options?.localDirs && options.localDirs.length > 0) {
			this.localDirs = [...options.localDirs];
		} else if (options?.localDir !== undefined && options?.cwd === undefined) {
			this.localDirs = [options.localDir];
		} else {
			this.localDirs = resolveLocalPromptDirs(options?.cwd);
		}
		this.localDir = this.localDirs[0];

		// ponytail: a caller that scopes any directory must never leave the other
		// host resolving to the real ~/.omp or ~/.pi prompt dir — that is how test
		// prompts reached a user's library. Unset hosts get a private temp dir.
		const unset = (host: HostPlatform) =>
			fs.mkdtempSync(path.join(os.tmpdir(), `sps-unset-${host}-`));

		const scoped =
			options?.ompGlobalDir !== undefined ||
			options?.piGlobalDir !== undefined ||
			options?.globalDir !== undefined ||
			options?.localDir !== undefined ||
			options?.localDirs !== undefined;

		// Legacy `globalDir` maps onto the detected host only, so the other host
		// stays empty and list() cannot report the same file twice.
		this.ompGlobalDir =
			options?.ompGlobalDir ??
			(options?.globalDir !== undefined && resolved.host === HostPlatform.Omp
				? options.globalDir
				: scoped
					? unset(HostPlatform.Omp)
					: resolved.ompGlobalPromptDir);

		this.piGlobalDir =
			options?.piGlobalDir ??
			(options?.globalDir !== undefined && resolved.host === HostPlatform.Pi
				? options.globalDir
				: scoped
					? unset(HostPlatform.Pi)
					: resolved.piGlobalPromptDir);
	}

	setCwd(cwd: string): void {
		this.localDirs = resolveLocalPromptDirs(cwd);
		this.localDir = this.localDirs[0];
	}

	getGlobalDirectory(scope?: PromptScope): string {
		if (scope === PromptScope.GlobalOmp) return this.ompGlobalDir;
		if (scope === PromptScope.GlobalPi) return this.piGlobalDir;
		return globalScopeFor(this.detectedHost) === PromptScope.GlobalOmp
			? this.ompGlobalDir
			: this.piGlobalDir;
	}

	getLocalDirectory(): string {
		return this.localDir;
	}

	getLocalDirectories(): string[] {
		const seen = new Set<string>();
		const result: string[] = [];
		for (let i = 0; i < this.localDirs.length; i++) {
			const dir = this.localDirs[i];
			if (i > 0 && !this.isExistingDirectory(dir)) continue;
			const key = this.realPathKey(dir);
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(dir);
		}
		return result;
	}

	private isExistingDirectory(dirPath: string): boolean {
		try {
			return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
		} catch {
			return false;
		}
	}

	private realPathKey(dirPath: string): string {
		try {
			const resolved = fs.existsSync(dirPath)
				? fs.realpathSync(dirPath)
				: path.resolve(dirPath);
			return process.platform === "win32" ? resolved.toLowerCase() : resolved;
		} catch {
			const resolved = path.resolve(dirPath);
			return process.platform === "win32" ? resolved.toLowerCase() : resolved;
		}
	}

	private ensureDir(dirPath: string): void {
		if (!fs.existsSync(dirPath)) {
			fs.mkdirSync(dirPath, { recursive: true });
		}
	}

	private migrateLegacyPromptsIfNeeded(): void {
		try {
			const targetDir = this.getGlobalDirectory();
			this.ensureDir(targetDir);
			const current = fs
				.readdirSync(targetDir)
				.filter((f) => f.endsWith(".md"));
			if (current.length > 0) {
				return;
			}

			const legacyDir = path.join(
				os.homedir(),
				".pi",
				"agent",
				"system-prompts",
			);
			if (!fs.existsSync(legacyDir)) {
				return;
			}

			const legacyFiles = fs
				.readdirSync(legacyDir)
				.filter((f) => f.endsWith(".md"));
			for (const file of legacyFiles) {
				const src = path.join(legacyDir, file);
				const dest = path.join(targetDir, file);
				if (!fs.existsSync(dest)) {
					fs.copyFileSync(src, dest);
				}
			}
		} catch {
			// best-effort migration
		}
	}

	private readDirFiles(
		dirPath: string,
		scope: PromptScope,
		extra?: { sourceDir?: string; inherited?: boolean; originLabel?: string },
	): PromptFileInfo[] {
		if (!fs.existsSync(dirPath)) return [];
		try {
			const entries = fs.readdirSync(dirPath, { withFileTypes: true });
			const files: PromptFileInfo[] = [];

			for (const entry of entries) {
				if (entry.name.endsWith(".md")) {
					const fullPath = path.join(dirPath, entry.name);
					try {
						const stat = fs.statSync(fullPath);
						if (!stat.isFile()) continue;
						files.push({
							name: entry.name,
							path: fullPath,
							scope,
							sizeChars: stat.size,
							modifiedAt: stat.mtimeMs,
							...(extra),
						});
					} catch {
						// ignore unreadable file
					}
				}
			}

			return files.sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return [];
		}
	}

	async list(): Promise<PromptFileInfo[]> {
		this.migrateLegacyPromptsIfNeeded();

		const seenLocalDirs = new Set<string>();
		if (this.isExistingDirectory(this.ompGlobalDir)) {
			seenLocalDirs.add(this.realPathKey(this.ompGlobalDir));
		}
		if (this.isExistingDirectory(this.piGlobalDir)) {
			seenLocalDirs.add(this.realPathKey(this.piGlobalDir));
		}

		const localFiles: PromptFileInfo[] = [];
		for (const dir of this.localDirs) {
			if (!this.isExistingDirectory(dir)) continue;
			const key = this.realPathKey(dir);
			if (seenLocalDirs.has(key)) continue;
			seenLocalDirs.add(key);

			const inherited = !sameFsPath(dir, this.localDir);
			const originLabel = formatLocalOrigin(dir, this.localDir);
			localFiles.push(
				...this.readDirFiles(dir, PromptScope.Local, {
					sourceDir: dir,
					inherited,
					originLabel,
				}),
			);
		}

		return [
			...localFiles,
			...this.readDirFiles(this.ompGlobalDir, PromptScope.GlobalOmp, {
				originLabel: "omp",
			}),
			...this.readDirFiles(this.piGlobalDir, PromptScope.GlobalPi, {
				originLabel: "pi",
			}),
		];
	}

	async read(name: string, scope?: PromptScope, sourceDir?: string): Promise<string | null> {
		const cleanName = path.basename(name);

		if (sourceDir && (scope === PromptScope.Local || scope === undefined)) {
			return this.readFileFrom(path.join(sourceDir, cleanName));
		}
		if (scope === PromptScope.Local) {
			for (const dir of this.localDirs) {
				const content = this.readFileFrom(path.join(dir, cleanName));
				if (content !== null) return content;
			}
			return null;
		}
		if (scope === PromptScope.GlobalOmp || scope === PromptScope.GlobalPi) {
			return this.readFileFrom(path.join(this.getGlobalDirectory(scope), cleanName));
		}

		// No scope: local (nearest-first), then the detected host, then the other host.
		for (const dir of this.localDirs) {
			const localContent = this.readFileFrom(path.join(dir, cleanName));
			if (localContent !== null) return localContent;
		}

		return this.readFileFrom(
			path.join(this.getGlobalDirectory(), cleanName),
		);
	}

	private readFileFrom(filePath: string): string | null {
		try {
			if (!fs.existsSync(filePath)) return null;
			return fs.readFileSync(filePath, "utf-8");
		} catch {
			return null;
		}
	}

	private resolveTargetDir(scope: PromptScope, sourceDir?: string): string {
		if (scope === PromptScope.Local) {
			return sourceDir ?? this.localDir;
		}
		return this.getGlobalDirectory(scope);
	}

	async write(
		name: string,
		content: string,
		scope: PromptScope = PromptScope.GlobalOmp,
		sourceDir?: string,
	): Promise<void> {
		const targetDir = this.resolveTargetDir(scope, sourceDir);
		this.ensureDir(targetDir);
		const fullPath = path.join(targetDir, path.basename(name));
		fs.writeFileSync(fullPath, content, "utf-8");
	}

	async rename(
		oldName: string,
		newName: string,
		scope: PromptScope = PromptScope.GlobalOmp,
		sourceDir?: string,
	): Promise<boolean> {
		const cleanOld = path.basename(oldName);
		const cleanNew = path.basename(newName);
		const targetDir = this.resolveTargetDir(scope, sourceDir);
		const oldPath = path.join(targetDir, cleanOld);
		const newPath = path.join(targetDir, cleanNew);
		try {
			if (!fs.existsSync(oldPath)) return false;
			// Only a case-only rename may land on an existing name, and only when it is the same file
			// (case-insensitive filesystem). Another file is never overwritten; ids alone are not trusted (FAT/network report 0).
			const sameFile =
				cleanOld.toLowerCase() === cleanNew.toLowerCase() &&
				fs.existsSync(newPath) &&
				fs.statSync(newPath).ino === fs.statSync(oldPath).ino;
			if (fs.existsSync(newPath) && !sameFile) return false;
			fs.renameSync(oldPath, newPath);
			return true;
		} catch {
			return false;
		}
	}

	async delete(name: string, scope?: PromptScope, sourceDir?: string): Promise<boolean> {
		const cleanName = path.basename(name);

		if (scope === PromptScope.Local) {
			return this.unlinkFile(path.join(sourceDir ?? this.localDir, cleanName));
		}
		if (scope === PromptScope.GlobalOmp || scope === PromptScope.GlobalPi) {
			return this.unlinkFile(path.join(this.getGlobalDirectory(scope), cleanName));
		}

		// No scope: local, then the detected host, then the other host.
		if (this.unlinkFile(path.join(this.localDir, cleanName))) return true;
		if (this.unlinkFile(path.join(this.getGlobalDirectory(), cleanName))) {
			return true;
		}
		return this.unlinkFile(
			path.join(
				this.getGlobalDirectory(
					globalScopeFor(this.detectedHost) === PromptScope.GlobalOmp
					? PromptScope.GlobalPi
					: PromptScope.GlobalOmp,
				),
				cleanName,
			),
		);
	}

	private unlinkFile(filePath: string): boolean {
		try {
			if (!fs.existsSync(filePath)) return false;
			fs.unlinkSync(filePath);
			return true;
		} catch {
			return false;
		}
	}
}

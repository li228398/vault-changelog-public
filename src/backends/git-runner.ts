// GitRunner：桌面端 git 命令执行与仓库定位。
// 仅在 FileSystemAdapter（桌面/Electron）可用；移动端无 child_process。
// 通过 builtin-modules（esbuild external）在运行时拿到 child_process / path。

import { App, FileSystemAdapter } from "obsidian";
import { swallow } from '../core/swallow'

export interface GitExecResult {
	stdout: string;
	stderr: string;
	code: number;
}

// 延迟 require，避免移动端打包/加载期报错
function nodeChildProcess(): typeof import("child_process") {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return require("child_process");
}
function nodePath(): typeof import("path") {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return require("path");
}

export class GitRunner {
	private basePath: string | null;
	private repoRoot: string | null = null; // "" 表示已探测且不是仓库
	/** 仓库根到 vault 根的相对前缀（POSIX，带尾斜杠）；vault 即仓库根时为空串。 */
	private prefix = "";

	constructor(app: App) {
		const adapter = app.vault.adapter;
		this.basePath =
			adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
	}

	/** 桌面端且存在真实文件系统路径。 */
	get isAvailable(): boolean {
		return this.basePath !== null;
	}

	get vaultPath(): string | null {
		return this.basePath;
	}

	/** vault 相对仓库根的前缀（POSIX，带尾斜杠或空串）。 */
	get repoPrefix(): string {
		return this.prefix;
	}

	/** 执行 git 命令；cwd 默认仓库根（回退 vault 根）。 */
	async exec(args: string[], cwd?: string): Promise<GitExecResult> {
		if (!this.basePath) throw new Error("Git 仅在桌面端可用");
		const cp = nodeChildProcess();
		const workDir = cwd ?? this.repoRoot ?? this.basePath;
		return new Promise<GitExecResult>((resolve, reject) => {
			cp.execFile(
				"git",
				args,
				{
					cwd: workDir,
					maxBuffer: 128 * 1024 * 1024,
					windowsHide: true,
					encoding: "utf8",
				},
				(err, stdout, stderr) => {
					const anyErr = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
					if (anyErr && anyErr.code === "ENOENT") {
						reject(new Error("未找到 git 可执行文件"));
						return;
					}
					const code =
						anyErr && typeof anyErr.code === "number" ? anyErr.code : anyErr ? 1 : 0;
					resolve({
						stdout: (stdout as string) ?? "",
						stderr: (stderr as string) ?? "",
						code,
					});
				},
			);
		});
	}

	/** 定位仓库根（支持 vault 为仓库子目录），并计算前缀。返回是否为有效仓库。 */
	async resolveRepo(): Promise<boolean> {
		if (this.repoRoot !== null) return this.repoRoot !== "";
		if (!this.basePath) {
			this.repoRoot = "";
			return false;
		}
		try {
			const r = await this.exec(["rev-parse", "--show-toplevel"], this.basePath);
			if (r.code === 0 && r.stdout.trim()) {
				const path = nodePath();
				this.repoRoot = r.stdout.trim();
				const rel = path
					.relative(this.repoRoot, this.basePath)
					.split(path.sep)
					.join("/");
				this.prefix = rel && rel !== "." ? rel.replace(/\/?$/, "/") : "";
				return true;
			}
		} catch (e) {
		  // git 不存在或不是仓库
		  swallow('backends/git-runner:silent', e)
		}
		this.repoRoot = "";
		return false;
	}

	/** 仓库相对路径 → vault 相对路径；不在 vault 内则返回 null。 */
	toVaultPath(repoPath: string): string | null {
		const p = repoPath.replace(/\\/g, "/");
		if (!this.prefix) return p;
		if (p === this.prefix.slice(0, -1)) return null;
		if (!p.startsWith(this.prefix)) return null;
		return p.slice(this.prefix.length);
	}

	/** vault 相对路径 → 仓库相对路径。 */
	toRepoPath(vaultPath: string): string {
		return this.prefix + vaultPath.replace(/\\/g, "/");
	}

	/** 限定到 vault 子目录的 pathspec（供 log/status/add 使用）。 */
	get scopePathspec(): string {
		return this.prefix ? this.prefix.replace(/\/$/, "") : ".";
	}
}

// 后端自动探测：依据设置策略 + 运行环境决定实际生效的后端类型。
// 具体后端实现（SnapshotBackend / GitBackend）在 Phase 2 / Phase 3 落地，
// 此处仅负责「判断该用哪个」，不涉及数据取数。

import { App, FileSystemAdapter, normalizePath } from "obsidian";
import type { BackendType } from "../models";
import type { BackendStrategy } from "../settings";

/**
 * 检测 vault 根（或祖先目录）是否存在 .git 仓库。
 * 仅桌面端 FileSystemAdapter 能访问真实文件系统；移动端恒为 false。
 * Phase 3：向上逐层查找祖先 .git，支持「vault 是 git 仓库子目录」的情形。
 */
export async function detectGitAvailable(app: App): Promise<boolean> {
	const adapter = app.vault.adapter;
	// 移动端（非 FileSystemAdapter）没有真实 .git 概念，直接快照模式
	if (
		typeof (
			adapter as unknown as { getBasePath?: () => string }
		).getBasePath !== "function"
	) {
		return false;
	}
	try {
		if (await adapter.exists(".git")) return true;
		// 向上逐层查找祖先目录的 .git
		const base = (adapter as FileSystemAdapter).getBasePath();
		let cur = base;
		const { dirname } = await import("path");
		let parent = dirname(cur);
		while (parent && parent !== cur) {
			const rel = normalizePath(parent);
			if (await adapter.exists(rel + "/.git")) return true;
			cur = parent;
			parent = dirname(cur);
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * 依据策略 + 环境能力解析实际生效的后端类型。
 * - auto：桌面且有 git 用 git，否则快照
 * - git：有 git 用 git，否则降级快照（由调用方提示）
 * - snapshot：始终快照
 */
export function resolveBackendType(
	strategy: BackendStrategy,
	gitAvailable: boolean,
	isDesktop: boolean,
): BackendType {
	const canUseGit = isDesktop && gitAvailable;
	if (strategy === "git") return canUseGit ? "git" : "snapshot";
	if (strategy === "snapshot") return "snapshot";
	return canUseGit ? "git" : "snapshot";
}

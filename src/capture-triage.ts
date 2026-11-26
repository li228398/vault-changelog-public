/**
 * 捕获箱 · 分流建议（P2）：预览「这条笔记按现有分类规则会落到哪」，并支持单条归档。
 *
 * 这里**不重新实现**任何分类逻辑 —— 建议由 `core/auto-classify.buildClassifyPlan` 算出，
 * 归档走 `commands/auto-organize` 的 `buildOrganizePlan + applyOrganize`（同一条 pipeline），
 * 因此与「整理台」的行为完全一致，并自动继承 audit-log / chronicle 与整批撤销能力。
 *
 * ⚠️ 关键约束（已在 UI 上做成提示）：箱内文件实际位于 收件箱/<YYYY>/xxx.md（比根深一层），
 * 而 `inScope` 在 `recurse=false` 时要求 `dirnameOf(path) === scope`，
 * 故作用域为捕获箱的规则**必须勾选「含子文件夹」**，否则全部文件都会被判 out-of-scope。
 */

import { App, TFile, normalizePath } from "obsidian";
import { pickCaptureName } from "./capture-inbox";
import { buildClassifyPlan, type ClassifyRule } from "./core/auto-classify";
import { DEFAULT_NUMBERING_CONFIG, type NumberingConfig } from "./core/auto-number";
import {
	applyOrganize,
	buildOrganizePlan,
	collectProps,
	collectTags,
} from "./commands/auto-organize";
import type VaultChangelog from "./main";

export interface CaptureSuggestion {
	from: string;
	to: string;
	ruleId: string;
	ruleName: string;
}

/** 库内现有路径/文件夹索引（一次采集，多处复用，避免逐文件全库扫描）。 */
export interface ExistingIndex {
	paths: string[];
	folders: string[];
}

export function collectExistingIndex(app: App): ExistingIndex {
	const paths: string[] = [];
	const folders: string[] = [];
	for (const af of app.vault.getAllLoadedFiles()) {
		const p = normalizePath(af.path);
		if (!p || p === "/") continue;
		paths.push(p);
		// TFolder 判定靠路径自身无法区分，交给 (af as any).children 兜底
		if ((af as unknown as { children?: unknown[] })?.children !== undefined) folders.push(p);
	}
	return { paths, folders };
}

/** 读取启用的分类规则，并对残缺的 autoOrganize 配置做兜底。 */
export function captureRules(plugin: VaultChangelog): ClassifyRule[] {
	const ao = (plugin.settings as { autoOrganize?: { rules?: unknown } }).autoOrganize;
	const rules = Array.isArray(ao?.rules) ? (ao.rules as ClassifyRule[]) : [];
	return rules.filter((r) => r && r.enabled === true);
}

/**
 * 作用域落到捕获箱、但**未勾选「含子文件夹」**的规则 —— 这类规则对箱内的
 * `<root>/<YYYY>/xxx.md` 永远判不了 out-of-scope，属于配置陷阱，需要在 UI 上提醒。
 */
export function misconfiguredBoxRules(rules: ClassifyRule[], root: string): ClassifyRule[] {
	const r0 = normalizePath(root).replace(/^\/+|\/+$/g, "");
	if (!r0) return [];
	return rules.filter(
		(r) =>
			r.scopes.length > 0 &&
			!r.recurse &&
			r.scopes.some((s) => {
				const s0 = normalizePath(s).replace(/^\/+|\/+$/g, "");
				return s0 === r0 || s0.startsWith(r0 + "/");
			}),
	);
}

function toCandidate(app: App, file: TFile) {
	return {
		path: normalizePath(file.path),
		isFile: true,
		tags: collectTags(app, file),
		props: collectProps(app, file),
	};
}

/**
 * 批量算出建议落点（纯读操作）。
 * 只把「实际会有移动」的条目放进结果；未命中 / 目标已存在等一律不出现（避免误导）。
 */
export function suggestForFiles(
	app: App,
	files: TFile[],
	rules: ClassifyRule[],
	excludedTags: string[],
	idx: ExistingIndex,
): Map<string, CaptureSuggestion> {
	const out = new Map<string, CaptureSuggestion>();
	if (files.length === 0 || rules.length === 0) return out;
	const plan = buildClassifyPlan({
		rules,
		candidates: files.map((f) => toCandidate(app, f)),
		existingPaths: idx.paths,
		existingFolders: idx.folders,
		opts: { excludedTags, maxMoves: Math.max(1, files.length) },
	});
	for (const m of plan.moves) {
		out.set(m.path, { from: m.path, to: m.to, ruleId: m.ruleId, ruleName: m.ruleName });
	}
	return out;
}

export interface ArchiveResult {
	ok: boolean;
	detail: string;
}

/**
 * 按建议归档单条（真正写操作）。走 organize 的标准 pipeline，自动继承：
 * 目标不存在时可按需创建、绝不覆盖、失败不中断、写入 audit-log 与编年史。
 */
export async function archiveFile(
	app: App,
	file: TFile,
	s: CaptureSuggestion,
	opts: {
		rules: ClassifyRule[];
		excludedTags: string[];
		maxMoves: number;
		numberingConfig?: NumberingConfig;
	},
	idx: ExistingIndex,
): Promise<ArchiveResult> {
	const plan = buildOrganizePlan({
		candidates: [toCandidate(app, file)],
		existingPaths: idx.paths,
		existingFolders: idx.folders,
		opts: {
			classify: true,
			// 箱内分流只做移动，编号交给用户显式在整理台处理
			numbering: "none",
			rules: opts.rules,
			numberingConfig: opts.numberingConfig ?? { ...DEFAULT_NUMBERING_CONFIG },
			maxMoves: opts.maxMoves,
			excludedTags: opts.excludedTags,
		},
	});
	if (plan.steps.length === 0) {
		return { ok: false, detail: "没有可执行的移动步骤" };
	}
	const rec = await applyOrganize(app, plan, `收件箱归档：${file.basename}`);
	return {
		ok: rec.failed.length === 0,
		detail:
			rec.failed.length === 0
				? `已归档 → ${s.to}`
				: `失败 ${rec.failed.length} 步：${rec.failed[0]?.error ?? "未知原因"}`,
	};
}

/**
 * 整箱一键分流：把所有「有建议」的条目一次性算完、一次执行，
 * 因而只产生**一条**撤销记录（而不是每篇一条），出错可整体回滚。
 */
export async function archiveFiles(
	app: App,
	files: TFile[],
	opts: {
		rules: ClassifyRule[];
		excludedTags: string[];
		maxMoves: number;
		numberingConfig?: NumberingConfig;
	},
	idx: ExistingIndex,
): Promise<ArchiveResult> {
	if (files.length === 0) return { ok: false, detail: "没有可归档的条目" };
	const plan = buildOrganizePlan({
		candidates: files.map((f) => toCandidate(app, f)),
		existingPaths: idx.paths,
		existingFolders: idx.folders,
		opts: {
			classify: true,
			numbering: "none",
			rules: opts.rules,
			numberingConfig: opts.numberingConfig ?? { ...DEFAULT_NUMBERING_CONFIG },
			maxMoves: opts.maxMoves,
			excludedTags: opts.excludedTags,
		},
	});
	if (plan.steps.length === 0) return { ok: false, detail: "没有可执行的移动步骤" };
	const rec = await applyOrganize(app, plan, `收件箱一键分流（${files.length} 篇）`);
	return {
		ok: rec.failed.length === 0,
		detail:
			`成功 ${rec.applied.length} 篇` +
			(rec.failed.length > 0
				? `，失败 ${rec.failed.length} 篇：${rec.failed[0]?.error ?? "未知原因"}`
				: ""),
	};
}

/** 手动「送到…」：不看规则，直接把文件移到用户选的文件夹。绝不覆盖，重名自动加序号。 */
export async function moveToFolder(
	app: App,
	file: TFile,
	folder: string,
): Promise<ArchiveResult> {
	const dir = normalizePath((folder ?? "").trim()).replace(/^\/+|\/+$/g, "");
	if (!dir) return { ok: false, detail: "目标文件夹为空" };
	if (!(await app.vault.adapter.exists(dir))) {
		try {
			await app.vault.createFolder(dir);
		} catch (e) {
			return { ok: false, detail: `目标文件夹创建失败：${String(e)}` };
		}
	}
	const stem = (file.basename ?? "").trim() || String(Date.now());
	const existing = new Set(
		app.vault
			.getFiles()
			.filter((f) => normalizePath(f.parent?.path ?? "/") === dir)
			.map((f) => f.name),
	);
	const to = `${dir}/${pickCaptureName({ stem, policy: "seq", hhmm: "", existing })}`;
	if (to === normalizePath(file.path)) return { ok: false, detail: "已经在该文件夹下了" };
	try {
		await app.fileManager.renameFile(file, to);
		return { ok: true, detail: `已移动到 ${dir}` };
	} catch (e) {
		return { ok: false, detail: String(e) };
	}
}

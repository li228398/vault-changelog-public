// 笔记重构（大纲视图）的「多段大纲」执行核心：从 note-refactor.ts 抽出的可复用逻辑。
// 旧的单光标模态（NoteRefactorModal）继续工作；本文件承载「勾选多个标题 / 按等级批量」的
// 拆分与移动，供大纲模态调用。所有 frontmatter 写入、事件落账、收件箱目录解析均复用现有实现，
// 保证与旧模态语义一致（来源 / 合并自 / 拆分至 / 移动至 + 审计 + 回收站安全）。
import { App, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { ChangelogEvent, ChangelogEventType } from "../events";
import { auditLog } from "../core/audit-log";
import { captureYearFolder, ensureCaptureSettings } from "../capture-inbox";
import { logWarn } from "../core/log";
import {
	collectSubtree,
	collectLevelSections,
	applyRemovalsWithTrace,
	stripFrontmatter,
	upsertFrontmatter,
	inheritableFrontMatterYaml,
	sanitizeName,
	basenameOf,
	ensureUniquePath,
} from "./note-refactor";
import { swallow } from '../core/swallow'

/** 大纲视图里「范围模式」的两档区间语义（按等级批量由 byLevelRanges 单独处理）。 */
export type OutlineRangeMode = "subtree" | "headingBelow";

/** 用户勾选的一个标题（行号基于 lines 数组，0-based）。 */
export interface OutlineSelection {
	startLine: number;
	level: number;
	text: string;
}

/** 一次待执行的范围（已去重嵌套）：标题、起止行、原文。 */
export interface SectionRange {
	title: string;
	start: number;
	end: number;
	text: string;
}

/** 把多个区间从原文移除后，丢弃被其它区间完全包含的子区间（避免父标题子树重复删除子标题）。 */
function dedupeRanges(ranges: SectionRange[]): SectionRange[] {
	const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
	const out: SectionRange[] = [];
	for (const r of sorted) {
		const contained = out.some(
			(o) => r.start >= o.start && r.end <= o.end && !(r.start === o.start && r.end === o.end),
		);
		if (!contained) out.push(r);
	}
	return out;
}

/** 由勾选集合 + 范围模式，算出去重后的实际行区间列表。 */
export function computeOutlineRanges(
	lines: string[],
	selections: OutlineSelection[],
	mode: OutlineRangeMode,
): SectionRange[] {
	const raw: SectionRange[] = selections.map((s) => {
		const range =
			mode === "headingBelow"
				? { start: s.startLine, end: lines.length }
				: collectSubtree(lines, s.startLine, s.level);
		return { ...range, title: s.text, text: lines.slice(range.start, range.end).join("\n") };
	});
	return dedupeRanges(raw);
}

/** 按大纲等级批量拆分：返回该层级全部标题的子树区间。 */
export function byLevelRanges(lines: string[], level: number): SectionRange[] {
	return collectLevelSections(lines, level).map((s) => ({
		title: s.title,
		start: s.start,
		end: s.end,
		text: s.text,
	}));
}

/** 预览用的精简信息（行号转 1-based、字符数）。 */
export function previewItems(ranges: SectionRange[]): { title: string; from: number; to: number; chars: number }[] {
	return ranges.map((r) => ({
		title: r.title,
		from: r.start + 1,
		to: r.end,
		chars: r.text.length,
	}));
}

async function resolveSplitDir(plugin: VaultChangelog, file: TFile): Promise<string> {
	const fallback = file.parent?.path ?? "";
	try {
		const cfg = ensureCaptureSettings(plugin.settings);
		if (!cfg.splitToCapture) return fallback;
		const folder = captureYearFolder(cfg.root, new Date());
		if (!(await plugin.app.vault.adapter.exists(folder))) {
			await plugin.app.vault.createFolder(folder);
		}
		return folder;
	} catch (e) {
		logWarn("[笔记重构] 收件箱目录不可用，回落到源目录", String(e));
		return fallback;
	}
}

/** 同步版目录文案（预览是在同步函数里画的，不能 await）。 */
export function previewSplitDirLabel(plugin: VaultChangelog, file: TFile): string {
	try {
		const cfg = ensureCaptureSettings(plugin.settings);
		if (cfg.splitToCapture) return captureYearFolder(cfg.root, new Date());
	} catch (e) {
	  /* 落回默认文案 */
	  swallow('commands/note-refactor-core:silent', e)
	}
	return file.parent?.path || "仓库根";
}

/** 落一条编年史事件（拆分 / 移动 / 分流共用；导出后供摘录自动分流复用，避免各写一份）。 */
export async function recordRefactorEvent(
	plugin: VaultChangelog,
	type: ChangelogEventType,
	paths: string[],
	note: string,
): Promise<void> {
	try {
		const ev: ChangelogEvent = {
			id:
				(crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ??
				`ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			type,
			date: new Date().toISOString().slice(0, 10),
			paths,
			note,
			createdAt: Date.now(),
			source: "manual",
			status: "confirmed",
		};
		await plugin.events.add(ev);
	} catch (e) {
		console.error("[笔记重构] 记录事件失败", e);
	}
}

/**
 * 把勾选的多个大纲区间拆分为各自独立的新文件（沿用收件箱目录策略）。
 * 返回是否成功执行。执行前请用 computeOutlineRanges + previewItems 弹预览确认。
 */
export async function executeOutlineSplit(
	plugin: VaultChangelog,
	file: TFile,
	lines: string[],
	ranges: SectionRange[],
): Promise<boolean> {
	const sourcePath = file.path;
	if (ranges.length === 0) {
		new Notice("没有可拆分的内容");
		return false;
	}
	const dir = await resolveSplitDir(plugin, file);
	const inh = inheritableFrontMatterYaml(lines.join("\n"));
	const removals: { start: number; end: number; trace: string }[] = [];
	const newPaths: string[] = [];
	try {
		for (const r of ranges) {
			const name = sanitizeName(r.title) || `拆分_行${r.start + 1}`;
			const newPath = await ensureUniquePath(plugin.app, dir, name);
			let newContent = stripFrontmatter(r.text);
			if (inh) newContent = `---\n${inh}\n---\n\n${newContent}`;
			newContent = upsertFrontmatter(newContent, "来源", sourcePath);
			await plugin.app.vault.create(newPath, newContent);
			newPaths.push(newPath);
			removals.push({ start: r.start, end: r.end, trace: `> 本段已拆分至 [[${basenameOf(newPath)}]]` });
		}
		let newSource = applyRemovalsWithTrace(lines, removals);
		newSource = upsertFrontmatter(newSource, "拆分至", newPaths.join("; "), true);
		await plugin.app.vault.modify(file, newSource);
		await recordRefactorEvent(plugin, "split", [sourcePath, ...newPaths], `按大纲拆分 ${ranges.length} 篇`);
		auditLog.record({
			op: "refactor",
			files: [sourcePath, ...newPaths],
			ok: true,
			detail: `按大纲拆分：${sourcePath} → ${ranges.length} 篇`,
		});
		new Notice(`已拆分到 ${newPaths.length} 个文件` + (inh ? "（已继承源标签/状态）" : ""));
		return true;
	} catch (e) {
		new Notice("拆分失败：" + String(e));
		auditLog.record({ op: "refactor", files: [sourcePath, ...newPaths], ok: false, detail: `拆分失败：${String(e)}` });
		return false;
	}
}

/**
 * 把勾选的多个大纲区间追加到目标笔记末尾（目标记「合并自」、源记「移动至」+ wikilink 痕迹）。
 * 返回是否成功执行。
 */
export async function executeOutlineMove(
	plugin: VaultChangelog,
	file: TFile,
	lines: string[],
	ranges: SectionRange[],
	target: TFile,
): Promise<boolean> {
	const sourcePath = file.path;
	if (target.path === sourcePath) {
		new Notice("不能移动到自身");
		return false;
	}
	if (ranges.length === 0) {
		new Notice("没有可移动的内容");
		return false;
	}
	const block = ranges
		.map((r) => stripFrontmatter(r.text))
		.join("\n\n")
		.trim();
	if (!block) {
		new Notice("没有可移动的内容");
		return false;
	}
	try {
		const targetContent = await plugin.app.vault.read(target);
		const merged = targetContent.replace(/\s*$/, "") + "\n\n" + block;
		const newTarget = upsertFrontmatter(merged, "合并自", sourcePath, true);
		const removals = ranges.map((r) => ({
			start: r.start,
			end: r.end,
			trace: `> 本段已移动至 [[${target.basename}]]`,
		}));
		let newSource = applyRemovalsWithTrace(lines, removals);
		newSource = upsertFrontmatter(newSource, "移动至", target.path, true);
		await plugin.app.vault.modify(target, newTarget);
		await plugin.app.vault.modify(file, newSource);
		await recordRefactorEvent(
			plugin,
			"reorg",
			[sourcePath, target.path],
			`移动 ${ranges.length} 段：${file.basename} → ${target.basename}`,
		);
		auditLog.record({
			op: "refactor",
			files: [sourcePath, target.path],
			ok: true,
			detail: `移动：${sourcePath} → ${target.path}`,
		});
		new Notice(`已移动 ${ranges.length} 段到 ${target.path}`);
		return true;
	} catch (e) {
		new Notice("移动失败：" + String(e));
		auditLog.record({ op: "refactor", files: [sourcePath, target.path], ok: false, detail: `移动失败：${String(e)}` });
		return false;
	}
}

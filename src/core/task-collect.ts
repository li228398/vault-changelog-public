// 任务取数（首页 / 任务中心共用）
//
// 背景：原来四类聚合（待办 / 阅读逾期 / 收件箱待分流 / 阅读计划临期）写在
// `TaskCenterView.collect()` 里，是私有方法。首页二期要接「今日行动」，
// 若复制一份就是两套扫描逻辑，数字迟早对不上，所以先抽到这里。
//
// 说明：`scanTodos` / `scanDoneTodos` 暂时仍从 task-center-view 复用（同一份实现），
// 后续把它们搬进本文件时只需改 import，不影响调用方。
import type { App } from "obsidian";
import type VaultChangelog from "../main";
import { ContentCache } from "./search-scan";
import { getReadingDates, getReadingStatus, isOverdue } from "../reading-status";
import { collectCaptureItems, ensureCaptureSettings, normCaptureRoot } from "../capture-inbox";
import { computePlanStats } from "../reading-plan";
import type { ReadingPlan } from "../settings";
import { readingLineFromMarks } from "../commands/mark-progress";
import { extractBlock, DEFAULT_INLINE_DATE_KEYS } from "./block-extract";

import { swallow } from "./swallow";
import { scanDoneTodos, scanTodos, type TaskItem } from "../views/task-center-view";

export type { TaskItem };

/** 正文缓存（读盘是唯一瓶颈；按 mtime 失效）。与任务中心共用同一档容量。 */
const cache = new ContentCache(60_000_000);

const DONE_PER_FILE_LIMIT = 20;

/** 本地日期 key（与任务中心同口径：本地时区，不带时间）。 */
function todayKey(): string {
	const d = new Date();
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 聚合四类待办。口径与任务中心 `collect()` 完全一致：
 *   ① 笔记里的 `- [ ]` 待办（可含已完成，按设置收）
 *   ② 在读且逾期的笔记
 *   ③ 收件箱待分流
 *   ④ 阅读计划临期 / 逾期
 * 取不到的来源跳过（不伪造 0）；异常 swallow 留痕。
 */
export async function collectTaskItems(app: App, plugin: VaultChangelog): Promise<TaskItem[]> {
	const out: TaskItem[] = [];
	const keys = plugin.settings.taskCenterInlineDateProps ?? DEFAULT_INLINE_DATE_KEYS;
	const showDone = plugin.settings.taskCenterShowDone !== false;
	const rawLimit = plugin.settings.taskCenterDonePerFile;
	const donePerFile =
		typeof rawLimit === "number" && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : DONE_PER_FILE_LIMIT;
	const files = app.vault.getMarkdownFiles();

	for (const f of files) {
		let text: string | null = null;
		try {
			text = cache.get(f.path, f.stat.mtime);
			if (text === null) {
				text = await app.vault.cachedRead(f);
				cache.set(f.path, f.stat.mtime, text);
			}
		} catch {
			text = null;
		}
		if (text !== null) {
			out.push(...scanTodos(text, f, keys));
			if (showDone) out.push(...scanDoneTodos(text, f, keys, donePerFile));
		}

		const fm = app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
		if (!fm) continue;
		if (getReadingStatus(app, f) === "在读") {
			const plan = getReadingDates(fm).plan;
			const overdue = isOverdue(plan);
			const readLine = text !== null ? readingLineFromMarks(text) : -1;
			const blk = readLine >= 0 && text !== null ? extractBlock(text, readLine) : undefined;
			out.push({
				kind: "reading",
				key: `read#${f.path}`,
				title: f.basename,
				sub: `阅读${overdue ? "逾期" : "进行中"} · 计划日期 ${plan ?? "—"}`,
				due: plan,
				dueSource: "plan",
				overdue,
				file: f,
				line: readLine >= 0 ? readLine : undefined,
				block: blk?.block,
				heading: blk?.heading,
			});
		}
	}

	try {
		const cfg = ensureCaptureSettings(plugin.settings);
		const root = normCaptureRoot(cfg.root);
		for (const it of collectCaptureItems(app, root)) {
			out.push({
				kind: "capture",
				key: `capture#${it.file.path}`,
				title: it.file.basename,
				sub: `待分流 · ${it.file.path}`,
				file: it.file,
			});
		}
	} catch (e) {
		swallow("core/task-collect:capture", e);
	}

	try {
		const today = todayKey();
		for (const p of (plugin.settings.readingPlans ?? []) as ReadingPlan[]) {
			const stats = computePlanStats(p, p.recordedRead, today);
			if (!stats.valid) continue;
			if (!(stats.overdue || stats.remainDays <= 7)) continue;
			out.push({
				kind: "plan",
				key: `plan#${p.id}`,
				title: p.name,
				sub: stats.overdue ? `计划已逾期 · 还差 ${stats.remain} 本` : `还剩 ${stats.remainDays} 天 · 还差 ${stats.remain} 本`,
				overdue: !!stats.overdue,
				due: p.deadline,
			});
		}
	} catch (e) {
		swallow("core/task-collect:plan", e);
	}

	return out;
}

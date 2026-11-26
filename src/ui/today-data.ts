/**
 * 「今天」总入口 · 取数层（2026-11-18 初版 / 2026-11-20 补体征）
 *
 * 只把**现成公开函数**拼起来，零新数据源、零写盘（除路标缓存照抄工作台既有逻辑）：
 *   - 待办 / 阅读逾期：scanTodos + getReadingStatus / getReadingDates / isOverdue（与任务中心同口径）
 *   - 收件箱待分流：collectCaptureItems（只取未处理，中转站里的不算欠账）
 *   - 阅读计划临期：computePlanStats
 *   - 今日变动：changeSource.getFileChanges({month, day})
 *   - 三插件联动：loadStarBlocks / loadHeadingBookmarks / loadWaypointsCached
 *   - 今日体温：changeSource.getStreak / reading-session 今日表 / 昨日净字
 * 收敛/排序/判断交给 core/today-aggregate.ts 纯逻辑。
 */
import { TFile } from "obsidian";
import { ContentCache } from "../core/search-scan";
import { DEFAULT_INLINE_DATE_KEYS } from "../core/block-extract";
import { scanTodos } from "../views/task-center-view";
import { getReadingStatus, getReadingDates, isOverdue } from "../reading-status";
import { computePlanStats } from "../reading-plan";
import { ensureCaptureSettings, normCaptureRoot, collectCaptureItems } from "../capture-inbox";
import { getReadingSessionService } from "../core/reading-session";
import {
	loadStarBlocks,
	loadHeadingBookmarks,
	loadWaypointsCached,
	loadWaypointCache,
	saveWaypointCache,
	type LinkReadAdapter,
} from "../core/plugin-links";
import { swallow } from "../core/swallow";
import type { TodayInput, TodayTaskInput, TodayLinkInput, TodayChangeInput, TodayVitals } from "../core/today-aggregate";

/** 复用任务中心的正文缓存口径（按 mtime 失效）。 */
const cache = new ContentCache(60_000_000);

const PLUGIN_IDS = {
	highlight: "obsidian-highlight-blocks",
	outline: "heading-duplicate-detector",
};

/** 给「今天」面板用的取数接口（plugin 即 VaultChangelog 实例，宽类型便于测试注入）。 */
export interface TodayPlugin {
	app: any;
	settings: any;
	changeSource: any;
	dayKey(d: Date): string;
	/** 打开插件视图（阅读计划 / 收件箱等无正文的落点）。 */
	activateView?(type: string, sidebar?: "left" | "right"): Promise<void>;
}

const day = (s: string | undefined): string => (typeof s === "string" ? s.slice(0, 10) : "");

/** 取某天的净字数合计（失败返回 undefined，面板就不显示对比）。 */
async function netWordsOf(plugin: TodayPlugin, dayKey: string): Promise<number | undefined> {
	try {
		if (!plugin.changeSource) return undefined;
		const list = await plugin.changeSource.getFileChanges({ month: dayKey.slice(0, 7), day: dayKey });
		if (!Array.isArray(list)) return undefined;
		return list.reduce((s: number, c: any) => s + (Number(c?.netWords) || 0), 0);
	} catch (e) {
		swallow("today-data:prev-net", e);
		return undefined;
	}
}

/** 「近来」窗口：14 天（与 core 的 RECENT_DAYS 同口径）。 */
const RECENT_WINDOW_DAYS = 14;

/** 相对某个日期偏移若干天后的 dayKey。 */
function dayKeyOffset(plugin: TodayPlugin, base: string, delta: number): string {
	const d = new Date(`${base}T00:00:00`);
	d.setDate(d.getDate() + delta);
	return plugin.dayKey(d);
}

/**
 * 取「近来」所需的逐日净字（近 28 天：当前 14 天 + 前 14 天对比基线）。
 *
 * 按月整取再按天聚合：两次 `getFileChanges({month})` 换 28 次单日查询，
 * 且与仪表盘图表同一条后端路径（有 monthCache）。失败返回 undefined，渲染层整层隐藏。
 */
async function loadRecentSeries(
	plugin: TodayPlugin,
	today: string,
): Promise<{ recent: TodayInput["recent"]; prevNetTotal: number } | undefined> {
	try {
		if (!plugin.changeSource?.getFileChanges) return undefined;
		const span = RECENT_WINDOW_DAYS * 2;
		const keys: string[] = [];
		for (let i = 0; i < span; i++) keys.push(dayKeyOffset(plugin, today, -(span - 1) + i));
		const keySet = new Set(keys);
		const months = Array.from(new Set(keys.map((k) => k.slice(0, 7))));

		const byDay = new Map<string, { net: number; changes: number }>();
		for (const month of months) {
			const list = await plugin.changeSource.getFileChanges({ month });
			for (const c of (list ?? []) as any[]) {
				const k = String(c?.timestamp ?? "").slice(0, 10);
				if (!keySet.has(k)) continue;
				const cur = byDay.get(k) ?? { net: 0, changes: 0 };
				cur.net += Number(c?.netWords) || 0;
				cur.changes += 1;
				byDay.set(k, cur);
			}
		}

		const all = keys.map((k) => ({
			day: k,
			netWords: byDay.get(k)?.net ?? 0,
			changes: byDay.get(k)?.changes ?? 0,
		}));
		const prevNetTotal = all
			.slice(0, RECENT_WINDOW_DAYS)
			.reduce((s, d) => s + d.netWords, 0);
		return { recent: all.slice(-RECENT_WINDOW_DAYS), prevNetTotal };
	} catch (e) {
		swallow("today-data:recent", e);
		return undefined;
	}
}

/** 取今天的全部原始信号。任一来源失败都不拖垮其它来源。 */
export async function loadTodayInput(plugin: TodayPlugin): Promise<TodayInput> {
	const app = plugin.app;
	const today = plugin.dayKey(new Date());
	const keys = plugin.settings?.taskCenterInlineDateProps ?? DEFAULT_INLINE_DATE_KEYS;
	const tasks: TodayTaskInput[] = [];
	let doneToday = 0;

	// ①② 正文待办 + 阅读逾期（与任务中心同口径，只读不写）
	const files = app.vault.getMarkdownFiles() as TFile[];
	for (const f of files) {
		let text: string | null = null;
		try {
			text = cache.get(f.path, f.stat.mtime);
			if (text === null) {
				const read = (await app.vault.cachedRead(f)) as string | null;
				text = read ?? "";
				cache.set(f.path, f.stat.mtime, text);
			}
		} catch (e) {
			swallow("today-data:read", e);
			text = null;
		}
		if (text !== null) {
			for (const t of scanTodos(text, f, keys)) {
				tasks.push({
					key: t.key,
					kind: t.kind,
					path: f.path,
					title: t.title,
					sub: t.sub,
					due: t.due,
					overdue: t.overdue,
					line: t.line,
				});
			}
		}
		const fm = app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
		if (!fm) continue;
		const dates = getReadingDates(fm);
		if (day(dates.done) === day(today)) doneToday++;
		if (getReadingStatus(app, f) === "在读") {
			const plan = dates.plan;
			const overdue = isOverdue(plan);
			tasks.push({
				key: `read#${f.path}`,
				kind: "reading",
				path: f.path,
				title: f.basename,
				sub: `阅读${overdue ? "逾期" : "进行中"} · 计划 ${plan ?? "—"}`,
				due: plan,
				overdue,
			});
		}
	}

	// ③ 收件箱待分流（只算未处理的；中转站里的已经归过位，不该再算欠账）
	try {
		const cfg = ensureCaptureSettings(plugin.settings);
		const root = normCaptureRoot(cfg.root);
		for (const it of collectCaptureItems(app, root)) {
			if (it.processed) continue;
			tasks.push({
				key: `capture#${it.file.path}`,
				kind: "capture",
				path: it.file.path,
				title: it.file.basename,
				sub: `待分流 · ${it.file.path}`,
			});
		}
	} catch (e) {
		swallow("today-data:capture", e);
	}

	// ④ 阅读计划临期 / 逾期
	try {
		for (const p of (plugin.settings?.readingPlans ?? []) as any[]) {
			const stats = computePlanStats(p, p.recordedRead, today);
			if (!stats.valid || !(stats.overdue || stats.remainDays <= 7)) continue;
			tasks.push({
				key: `plan#${p.id}`,
				kind: "plan",
				path: "",
				title: p.name,
				sub: stats.overdue ? `已逾期 · 还差 ${stats.remain} 本` : `还剩 ${stats.remainDays} 天 · 还差 ${stats.remain} 本`,
				due: p.deadline,
				overdue: !!stats.overdue,
				remain: stats.remain,
				remainDays: stats.remainDays,
			});
		}
	} catch (e) {
		swallow("today-data:plan", e);
	}

	// 今日变动
	const changes: TodayChangeInput[] = [];
	try {
		if (plugin.changeSource) {
			const month = today.slice(0, 7);
			const dayChanges = await plugin.changeSource.getFileChanges({ month, day: today });
			for (const c of dayChanges ?? []) {
				changes.push({ path: c.path, status: c.status, netWords: c.netWords });
			}
		}
	} catch (e) {
		swallow("today-data:changes", e);
	}

	// ⑤ 今日体温：阅读时长 + 连续写作天数 + 昨日对比
	const vitals: Partial<TodayVitals> = { doneToday };
	try {
		const table = getReadingSessionService()?.getTodayTable(today) ?? {};
		let secs = 0;
		let notes = 0;
		for (const e of Object.values(table)) {
			secs += e.secs ?? 0;
			if ((e.secs ?? 0) > 0) notes++;
		}
		vitals.readingSecs = Math.floor(secs);
		vitals.readingNotes = notes;
	} catch (e) {
		swallow("today-data:reading", e);
	}
	try {
		const streak = plugin.changeSource?.getStreak ? await plugin.changeSource.getStreak() : undefined;
		if (streak) {
			vitals.streak = streak.current ?? 0;
			vitals.best = streak.best ?? 0;
		}
	} catch (e) {
		swallow("today-data:streak", e);
	}
	{
		const y = new Date(`${today}T00:00:00`);
		y.setDate(y.getDate() - 1);
		const prev = plugin.dayKey(y);
		vitals.prevNetWords = await netWordsOf(plugin, prev);
	}

	// 三插件联动（星标 / 收藏 / 路标）——只读，路标缓存照抄工作台口径
	const links: TodayLinkInput[] = [];
	const adapter = app.vault.adapter as LinkReadAdapter;
	const configDir = app.vault.configDir || ".obsidian";
	const manifests = (app as any).plugins?.manifests as Record<string, { dir?: string }> | undefined;
	void PLUGIN_IDS; // 保留插件 id 常量供后续扩展；当前 loader 用 pluginDir 内部默认 id
	try {
		links.push(
			...(await loadStarBlocks(adapter, configDir, manifests)).map<TodayLinkInput>((h) => ({
				path: h.path, line: h.line, title: h.title, subtitle: h.subtitle, kind: "star",
			})),
		);
	} catch (e) {
		swallow("today-data:star", e);
	}
	try {
		links.push(
			...(await loadHeadingBookmarks(adapter, configDir, manifests)).map<TodayLinkInput>((h) => ({
				path: h.path, line: h.line, title: h.title, subtitle: h.subtitle, kind: "bookmark",
			})),
		);
	} catch (e) {
		swallow("today-data:bookmark", e);
	}
	try {
		const cacheFile = await loadWaypointCache(adapter as never);
		const r = await loadWaypointsCached(
			files.map((f) => ({ path: f.path, mtime: f.stat.mtime })),
			async (path) => {
				try {
					return await app.vault.adapter.read(path);
				} catch (e) {
					swallow("today-data:waypoint-read", e);
					return null;
				}
			},
			cacheFile,
		);
		await saveWaypointCache(adapter as never, r.cache);
		links.push(
			...r.items.map<TodayLinkInput>((h) => ({
				path: h.path, line: h.line, title: h.title, subtitle: h.subtitle, kind: "waypoint",
			})),
		);
	} catch (e) {
		swallow("today-data:waypoint", e);
	}

	// ⑥ 近来：14 天走势 + 前两周对比 + 全库坐标（失败则整层隐藏）
	const recentData = await loadRecentSeries(plugin, today);
	let staleNotes = 0;
	try {
		const stale = await plugin.changeSource?.getStaleNotes?.(365);
		staleNotes = Array.isArray(stale?.notes) ? stale.notes.length : 0;
	} catch (e) {
		swallow("today-data:stale", e);
	}

	return {
		today,
		hour: new Date().getHours(),
		tasks,
		changes,
		links,
		vitals,
		recent: recentData?.recent,
		prevNetTotal: recentData?.prevNetTotal,
		vaultNotes: files.length,
		staleNotes,
	};
}

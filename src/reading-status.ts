import { TFile, Notice, type App } from "obsidian";
import { chronicle } from "./core/chronicle";
import { swallow } from './core/swallow'

/**
 * 阅读状态三态：未读（默认）/ 在读 / 已读。
 *
 * 唯一授权写入用户笔记 frontmatter 的插件字段（用户 2026-08-10 明确授权）。
 * 原因：卸载插件后状态仍可保留/恢复。
 * 硬约束：仅读写 `阅读状态` 这一个约定字段，绝不触碰其它已有字段
 *（评分 / 笔记状态 / 整理次数 / #归档 等）。
 */
export type ReadingStatus = "未读" | "在读" | "已读";

export const READING_STATUS_FIELD = "阅读状态";
export const READING_STATUSES: ReadingStatus[] = ["未读", "在读", "已读"];

/** 读取笔记的阅读状态。无字段时按「未读」静默返回，不写盘、不报错。 */
export function getReadingStatus(app: App, file: TFile): ReadingStatus {
	const cache = app.metadataCache.getFileCache(file);
	const fm = cache?.frontmatter;
	const raw = fm?.[READING_STATUS_FIELD];
	return raw === "在读" || raw === "已读" ? raw : "未读";
}

/**
 * 读取笔记的标签（来自 frontmatter `tags` + 正文 inline `#tag`）。
 * 只读不改，供书架视图标签筛选与书卡展示使用。
 */
export function getNoteTags(app: App, file: TFile): string[] {
	const cache = app.metadataCache.getFileCache(file);
	const tags = new Set<string>();
	const fmTags = cache?.frontmatter?.tags;
	if (Array.isArray(fmTags)) fmTags.forEach((t) => t && tags.add(String(t).replace(/^#/, "")));
	else if (typeof fmTags === "string" && fmTags)
		fmTags.split(/[,\s]+/).forEach((t) => t && tags.add(t.replace(/^#/, "")));
	(cache?.tags ?? []).forEach((t) => t.tag && tags.add(t.tag.replace(/^#/, "")));
	return Array.from(tags).sort();
}

/**
 * 估算笔记字数（不读正文，用 frontmatter 缓存的 `words` 或文件字节数近似）。
 * 只读不改，供书卡展示。
 */
export function getNoteWordCount(app: App, file: TFile): number {
	const cache = app.metadataCache.getFileCache(file);
	const fmWords = cache?.frontmatter?.words;
	if (typeof fmWords === "number" && fmWords > 0) return fmWords;
	// 中文字数按字符、英文按词；用 stat.size 粗估（中文≈2字节/字，英文≈6字节/词）
	const size = file.stat.size;
	return Math.max(1, Math.round(size / 3));
}

/** 今天日期，格式 YYYY-MM-DD。 */
function todayStr(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 给 YYYY-MM-DD 日期加 n 天，返回 YYYY-MM-DD。 */
function addDays(dateStr: string, n: number): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
	const base = m
		? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
		: new Date();
	base.setDate(base.getDate() + n);
	const p = (x: number) => String(x).padStart(2, "0");
	return `${base.getFullYear()}-${p(base.getMonth() + 1)}-${p(base.getDate())}`;
}

/** 阅读状态扩展字段（插件维护，frontmatter 约定字段）。 */
export const READING_START_FIELD = "开始日期";
export const READING_PLAN_FIELD = "计划日期";
export const READING_DONE_FIELD = "已读日期";
export const READING_PRIORITY_FIELD = "阅读优先级";
/** 进入在读的精确时间（新增字段）：`YYYY-MM-DD HH:mm`，驱动时间轴时分排序。 */
export const READING_ADDED_FIELD = "添加时间";
export const READING_PRIORITIES = ["优先", "普通"] as const;
export type ReadingPriority = (typeof READING_PRIORITIES)[number];

/**
 * 缺「计划日期」时自动补的默认周期（天）：开始日期 / 已读日期 + N 天作为默认结束日期。
 * 由设置项「默认在读周期」驱动，启动时由 main.ts 注入；用模块级变量避免改动所有调用点签名。
 */
let defaultReadingPlanDays = 30;
/** 设置默认计划周期天数（来自设置项）。非正整数时回退为 30。 */
export function setDefaultReadingPlanDays(n: number): void {
	defaultReadingPlanDays = Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

/** 当前本地时间，格式 YYYY-MM-DD HH:mm（用于写入「添加时间」）。 */
function nowDateTime(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 读取「添加时间」。缺字段时回退到 `开始日期 00:00`，保证旧数据也能在日历显示。
 * 解析失败返回 ""（调用方按"无时间戳"处理）。
 */
export function getAddedAt(fm: Record<string, unknown>): string {
	const raw = fm[READING_ADDED_FIELD];
	if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(raw.trim())) {
		return raw.trim();
	}
	const start = fm[READING_START_FIELD];
	if (typeof start === "string" && /^\d{4}-\d{2}-\d{2}$/.test(start.trim())) {
		return `${start.trim()} 00:00`;
	}
	return "";
}

/** 阅读状态体系下由插件维护的全部 frontmatter 字段（批量撤销/回滚时一并还原）。 */
export const READING_MANAGED_FIELDS: readonly string[] = [
	READING_STATUS_FIELD,
	READING_START_FIELD,
	READING_PLAN_FIELD,
	READING_DONE_FIELD,
	READING_PRIORITY_FIELD,
	READING_ADDED_FIELD,
	"阅读进度",
];

/**
 * 把「阅读状态」及其派生日期字段写入 frontmatter（纯函数、无 IO）。
 *
 * 供 `setReadingStatus` 与「编辑笔记属性」/「批量属性」等**所有入口**共用——
 * 只写「阅读状态」而不维护日期，会让读书日历因缺 `开始日期`/`添加时间`/`已读日期`
 * 而看不到这篇笔记（2026-09-12 用户实测踩坑）。
 */
export function applyReadingStatusFields(
	fm: Record<string, unknown>,
	status: ReadingStatus,
): void {
	if (status === "未读") {
		// 未读为默认态：删除状态字段，但保留日期历史。
		// 同时清理「添加时间」（不再在读，时间轴无需展示）。
		delete fm[READING_STATUS_FIELD];
		delete fm[READING_ADDED_FIELD];
		return;
	}
	fm[READING_STATUS_FIELD] = status;
	if (status === "在读") {
		if (!fm[READING_START_FIELD]) fm[READING_START_FIELD] = todayStr();
		if (!fm[READING_PRIORITY_FIELD]) fm[READING_PRIORITY_FIELD] = "普通";
		// 首次进入在读才记「添加时间」，重新借阅不刷新（保留最初添加时刻）。
		if (!fm[READING_ADDED_FIELD]) fm[READING_ADDED_FIELD] = nowDateTime();
		// 重新借阅（已读→在读，或 未读 来自曾经的 已读）：清掉残留的「已读日期」，
		// 避免一篇「在读」笔记挂着上一轮的完成日，造成 frontmatter 语义混乱
		// 与「借阅历史时间线」误读。状态迁移本身已由 chronicle 不可变记录，无需靠此字段留痕。
		delete fm[READING_DONE_FIELD];
	} else if (status === "已读") {
		// 仅首次进入已读补「已读日期」；重标已读（或 在读→已读→在读→已读）保留原始完成日，
		// 避免「我上周读完、今天才标记」被强制改到今天，污染「每月已读/阅读节奏/连续习惯」等历史统计。
		if (!fm[READING_DONE_FIELD]) fm[READING_DONE_FIELD] = todayStr();
		if (typeof fm["阅读进度"] !== "number" || fm["阅读进度"] < 100) {
			fm["阅读进度"] = 100;
		}
	}
	// 缺计划日期时补一个默认计划（基于开始日期，无则基于已读日期 + 默认周期 30 天）。
	// 保证「效率分 / 阅读节奏 / 标签×效率分」等依赖 开始+计划 的模块有数据可算。
	if (!fm[READING_PLAN_FIELD]) {
		const base = (fm[READING_START_FIELD] as string) || (fm[READING_DONE_FIELD] as string);
		fm[READING_PLAN_FIELD] = base
			? addDays(base, defaultReadingPlanDays)
			: addDays(todayStr(), defaultReadingPlanDays);
	}
}

/**
 * 安全写入阅读状态。使用 Obsidian 官方 `processFrontMatter` API，
 * 只改写约定字段，保留笔记其它 frontmatter 与正文不变。
 * 写入后书卡原地刷新由调用方负责。
 *
 * 自动维护日期字段（见 applyReadingStatusFields）：
 *  - 进入「在读」：写 `开始日期`（首次）+ 默认 `阅读优先级` + `添加时间`。
 *  - 进入「已读」：写 `已读日期`，进度补满 100。
 *  - 重置「未读」：仅删除 `阅读状态`/`添加时间`，保留三个日期（历史可追溯）。
 *
 * 加固（用户 2026-10-11 担忧「写入错误/失效」）：
 *  - **幂等重试**：`applyReadingStatusFields` 对「已存在字段」一律用 `if (!x)` 守卫，重跑结果一致，
 *    故对同一文件重复 `processFrontMatter` 安全。文件被占用 / 锁竞争多为一过性，退避后重试通常即落盘。
 *  - **失败显式提示**：`notifyOnFail !== false`（默认）时，重试耗尽仍失败会弹 Notice 告知原因，
 *    不再静默丢失状态；随后仍抛错，让调用方决定是否跳过刷新，避免「UI 看着变了但 frontmatter 没动」。
 *  - **批量友好**：`notifyOnFail: false` 时交给调用方汇总（批量只读一个总结）。
 */
export async function setReadingStatus(
	app: App,
	file: TFile,
	status: ReadingStatus,
	opts: { retries?: number; notifyOnFail?: boolean } = {},
): Promise<void> {
	// 先取旧状态：编年史要记「从哪到哪」的迁移，而 processFrontMatter 写完后旧值就没了。
	// 取不到（缓存未就绪等）时退化为「未读」并继续，绝不影响状态写入这个主流程。
	let prev: ReadingStatus = "未读";
	try {
		prev = getReadingStatus(app, file);
	} catch (e) {
	  /* ignore */
	  swallow('reading-status:silent', e)
	}

	const maxRetries = Math.max(0, opts.retries ?? 3);
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			await app.fileManager.processFrontMatter(file, (fm) => {
				applyReadingStatusFields(fm as Record<string, unknown>, status);
			});
			// 阅读轨迹没有落盘台账（借阅台账是渲染时现读 frontmatter 派生的），
			// 用户手改日期会让"历史"跟着变。编年史记下真实迁移，落盘即不可变（只在成功时记一次）。
			if (prev !== status) chronicle.readingSet(file.path, status, prev);
			return;
		} catch (e) {
			lastErr = e;
			if (attempt < maxRetries) {
				// 短暂退避（文件占用/锁竞争多为一过性）后重试，避免偶发失败静默丢失状态
				await new Promise((r) => setTimeout(r, 200));
				continue;
			}
		}
	}

	// 重试耗尽仍失败（文件被占用/只读/已被外部同步工具改动/已删除）：显式提示 + 抛出。
	if (opts.notifyOnFail !== false) {
		try {
			new Notice(
				`⚠️ 阅读状态写入失败：「${file.basename}」\n可能文件被占用/只读，或被同步工具（iCloud/OneDrive/Syncthing）在 Obsidian 外改动。状态未变更。`,
				9000,
			);
		} catch (e) {
		  /* 通知也失败则忽略 */
		  swallow('reading-status:silent', e)
		}
	}
	throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 读取开始/计划/已读日期（只读，缺则空）。 */
export function getReadingDates(fm: Record<string, unknown>): {
	start?: string;
	plan?: string;
	done?: string;
	priority?: ReadingPriority;
} {
	const p = fm[READING_PRIORITY_FIELD];
	return {
		start: typeof fm[READING_START_FIELD] === "string" ? (fm[READING_START_FIELD] as string) : undefined,
		plan: typeof fm[READING_PLAN_FIELD] === "string" ? (fm[READING_PLAN_FIELD] as string) : undefined,
		done: typeof fm[READING_DONE_FIELD] === "string" ? (fm[READING_DONE_FIELD] as string) : undefined,
		priority: p === "优先" || p === "普通" ? (p as ReadingPriority) : undefined,
	};
}

/**
 * 派生「是否超期」：在读 且 今天 > 计划日期（且计划日期非空）。
 * 纯派生，不存储。
 */
export function isOverdue(plan?: string): boolean {
	if (!plan) return false;
	const today = todayStr();
	return today > plan;
}

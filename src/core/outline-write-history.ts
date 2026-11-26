/**
 * 「真实写作日」还原（2026-10-23）。
 *
 * 背景：大纲条目的 `date` 长期只能取「收录那一刻」或「文件 mtime」，于是
 *   · 关着软件写了几天再打开 → 全堆到打开那天；
 *   · 同步工具把 mtime 刷成同步时刻 → 日期失真。
 * 我（AI）2026-10-22 甚至下过结论说"没有真实写作时间" —— 那只对 `events.json` 成立。
 *
 * **快照系统里其实一直存着逐天证据**：`files/f*.json` 的版本链里每个版本自带
 * `timestamp`（插件录制时刻，不受同步刷 mtime 影响）与 `blob`（gzip 原文快照）。
 * 相邻两个版本对比就能知道「哪天新出现了哪一节 / 哪一节的正文变了」。
 *
 * 实测（用户测试库 2026-10-23）：`monthIndex` 覆盖 883 个 path、334 个跨 ≥2 天；
 * 样例 `1.4朋克.md` 有 6 个版本（09-13 +20 行 / 09-22 / 09-25 / 09-30 / 10-01），时间戳精确到毫秒。
 *
 * 边界（必须诚实）：
 *   · 连续多天不打开 Obsidian → 那几天没有版本，谁也变不出来（只能退回 mtime）；
 *   · 老 blob 会被保留策略回收（`hasContent=false` / 内容为空）→ 该版本跳过；
 *   · 只看到「当天最后保存的状态」，当天加了又删的小节看不见。
 *
 * 只做**只读推断**，不写任何文件。
 */
import { dateKey } from "../utils/date";
import { parseSections } from "./outline-capture";

/** 快照后端的最小契约（真实实现是 SnapshotBackend；单测给假实现）。 */
export interface SnapshotHistoryLike {
	/** 版本链，**倒序（最新在前）**；内容被回收的版本 hasContent=false。 */
	getFileHistory(path: string): Promise<
		Array<{
			ref: string;
			timestamp: number | string;
			hasContent?: boolean;
			words?: number;
			addedLines?: number;
			netWords?: number;
		}>
	>;
	/** 由 ref 取该版本的全文（已自动解压）。 */
	getFileContent(ref: string, path: string): Promise<string>;
}

/** 某文件的一个「有内容的版本」，按天归并后升序。 */
export interface WriteDay {
	date: string;
	ref: string;
	timestamp: number;
	addedLines?: number;
	netWords?: number;
}

export class OutlineWriteHistory {
	/** 版本链缓存（一次扫描一份，绝不在循环里反复读索引）。 */
	private dayCache = new Map<string, WriteDay[]>();
	/** 内容缓存 `path|ref → 正文`：同一天多个条目共享一次解压。 */
	private contentCache = new Map<string, string>();

	constructor(
		private backend: SnapshotHistoryLike | null,
		/** 收录层级上限，与大纲收录保持一致（默认 H1–H3） */
		private maxLevel = 3,
	) {}

	/** 有没有可用的快照后端（UI 据此决定要不要出现入口）。 */
	get available(): boolean {
		return this.backend !== null;
	}

	/**
	 * 某文件的版本链：**升序（早 → 晚）、只留有内容的**。
	 * 同一天多次保存会有多条（后端是每次保存录一版），`firstWriteDates` 取"第一次出现的那条"，
	 * 所以同一天有多版也不影响日期判定。
	 */
	async daysOf(path: string): Promise<WriteDay[]> {
		const hit = this.dayCache.get(path);
		if (hit) return hit;
		if (!this.backend) return [];
		let list: Awaited<ReturnType<SnapshotHistoryLike["getFileHistory"]>> = [];
		try {
			list = await this.backend.getFileHistory(path);
		} catch {
			return [];
		}
		// 后端异常返回（非数组 / null）时**不能炸渲染**：时间轴与补录都走这里，
		// 一炸整个视图白屏（2026-10-23 用户实测 TypeError: e is not iterable）。
		if (!Array.isArray(list)) {
			this.dayCache.set(path, []);
			return [];
		}
		// 后端给的是倒序（最新在前）→ 翻正；内容被回收的版本不能用来推断
		const days: WriteDay[] = [...list]
			.reverse()
			.filter((v) => v && v.ref && v.hasContent !== false)
			.map((v) => ({
				date: dateKey(new Date(v.timestamp)),
				ref: v.ref,
				timestamp: new Date(v.timestamp).getTime(),
				addedLines: v.addedLines,
				netWords: v.netWords,
			}))
			.filter((d) => Number.isFinite(d.timestamp));
		this.dayCache.set(path, days);
		return days;
	}

	/** 某版本的正文；被回收（空串）返回 null。 */
	private async textAt(path: string, ref: string): Promise<string | null> {
		const key = `${path}|${ref}`;
		const hit = this.contentCache.get(key);
		if (hit !== undefined) return hit || null;
		if (!this.backend) return null;
		let text = "";
		try {
			text = (await this.backend.getFileContent(ref, path)) ?? "";
		} catch {
			text = "";
		}
		this.contentCache.set(key, text);
		return text || null;
	}

	/**
	 * 一批标题各自**第一次出现**在哪天（扫一遍版本链，找到即停）。
	 * 找不到（没快照 / 内容被回收）就不出现在结果里 —— 调用方据此区分「不用改」与「没证据」。
	 */
	async firstWriteDates(path: string, titles: string[]): Promise<Map<string, string>> {
		const want = new Set(titles.map((t) => (t ?? "").trim()).filter(Boolean));
		const out = new Map<string, string>();
		if (!this.backend || want.size === 0) return out;
		const days = await this.daysOf(path);
		for (const d of days) {
			if (want.size === 0) break;
			const text = await this.textAt(path, d.ref);
			if (!text) continue; // 内容被回收 → 这一天当作没证据
			for (const sec of parseSections(text, this.maxLevel)) {
				if (want.delete(sec.title)) out.set(sec.title, d.date);
			}
		}
		return out;
	}

	/** 某文件"有快照证据"的天数（给 UI 一个"这文件有多少历史"的量感）。 */
	async dayCount(path: string): Promise<number> {
		return (await this.daysOf(path)).length;
	}
}

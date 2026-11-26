/**
 * 「大纲收录」处理历史（2026-10-15，用户要求：同意或拒绝都要留痕）。
 *
 * 目的（用户原话）：弹窗提醒我有新增大纲时，我同意或拒绝过的都该留个记录 ——
 * 这样同一个候选不会反复弹我；我也能回头看"我拒绝过什么"。
 *
 * ⚠️ **这份历史只描述「我做过的处理决定」，绝不触碰任何大纲条目本身**：
 *   - 写入只写 `outline-capture-history.json` 这一个文件；
 *   - 它不搬移、不改写、不删除 events.json 里的条目，也不碰任何笔记正文；
 *   - 上限 200 条，超出**直接丢最旧的记录**（不另存归档文件 —— 用户明确不要归档，
 *     他要的是"最近这些处理痕迹"，不是把数据搬来搬去）。
 *
 * 撤销语义（两条路，都不会被动执行）：
 *   - 撤销「拒绝」：只是把这条历史删掉 → 该候选下次会重新出现在弹窗里；
 *   - 撤销「接受」：删除这条历史（并可级联删掉当时写入的那条条目，id 已记在 eventId），
 *     删除动作由调用方在用户二次确认后执行。
 */
import { DataAdapter, normalizePath } from "obsidian";
import { swallow } from './/swallow'

/** 处理决定：收下了 / 拒了（不收录）。 */
export type CaptureDecision = "accepted" | "rejected";

export interface CaptureHistoryItem {
	file: string;
	title: string;
	decision: CaptureDecision;
	/** 处理时间（ms，Date.now()） */
	at: number;
	/** 接受时写入的条目 id：撤销接受时用它精确删除对应条目；拒绝时无 */
	eventId?: string;
}

/** 保留的处理记录条数：超出丢最旧（纯历史滚动，不归档） */
export const CAPTURE_HISTORY_LIMIT = 200;

const FILE_NAME = "outline-capture-history.json";

export class CaptureHistoryStore {
	constructor(
		private adapter: DataAdapter,
		private storageDir: string,
	) {}

	private get path(): string {
		return normalizePath(`${this.storageDir}/${FILE_NAME}`);
	}

	async load(): Promise<CaptureHistoryItem[]> {
		try {
			if (!(await this.adapter.exists(this.path))) return [];
			const arr = JSON.parse(await this.adapter.read(this.path)) as CaptureHistoryItem[];
			if (!Array.isArray(arr)) return [];
			return arr.filter(
				(e) => e && typeof e.file === "string" && typeof e.title === "string" &&
					(e.decision === "accepted" || e.decision === "rejected"),
			);
		} catch {
			return [];
		}
	}

	/** 追加若干处理记录，并把总量裁到最近 CAPTURE_HISTORY_LIMIT 条（丢最旧）。 */
	async record(items: CaptureHistoryItem[]): Promise<void> {
		if (items.length === 0) return;
		try {
			const all = await this.load();
			all.push(...items);
			// 丢最旧（按处理时间），不动任何大纲条目 —— 只裁这份历史
			const kept = all.length > CAPTURE_HISTORY_LIMIT
				? all.slice(all.length - CAPTURE_HISTORY_LIMIT)
				: all;
			await this.adapter.write(this.path, JSON.stringify(kept, null, 2));
		} catch (e) {
		  /* 历史是锦上添花：写不进去也不该影响收录流程本身 */
		  swallow('core/outline-capture-history:silent', e)
		}
	}

	/** 移除一条处理记录（撤销）：命中「文件 + 标题 + 决定 + 时间」那一条，返回被移除的记录。 */
	async revoke(item: CaptureHistoryItem): Promise<CaptureHistoryItem | null> {
		try {
			const all = await this.load();
			const i = all.findIndex(
				(e) => e.file === item.file && e.title === item.title && e.decision === item.decision && e.at === item.at,
			);
			if (i < 0) return null;
			const [removed] = all.splice(i, 1);
			await this.adapter.write(this.path, JSON.stringify(all, null, 2));
			return removed;
		} catch {
			return null;
		}
	}
}

/** 历史键：文件 + 标题（决定与时间不参与，因为"处理过"这件事本身就是键） */
export function historyKey(file: string, title: string): string {
	return `${file}\u0000${title.trim()}`;
}

/** 已经把哪些「文件 + 标题」处理过（不论接受还是拒绝）。 */
export function handledKeys(items: CaptureHistoryItem[]): Set<string> {
	const s = new Set<string>();
	for (const it of items) s.add(historyKey(it.file, it.title));
	return s;
}

/**
 * 从候选里剔掉「已经处理过」的标题（收过 或 拒过都算）。
 * 这就是"不再重复弹我"的实现点。
 */
export function filterByHistory<T extends { filePath: string; headings: Array<{ title: string }> }>(
	cands: T[],
	handled: Set<string>,
): T[] {
	const out: T[] = [];
	for (const c of cands) {
		const heads = c.headings.filter((h) => !handled.has(historyKey(c.filePath, h.title)));
		if (heads.length === 0) continue;
		out.push({ ...c, headings: heads });
	}
	return out;
}

/**
 * 「大纲收录」的文件基线（2026-10-22 v2）。
 *
 * 要解决的问题：把电脑端库整份拷到新设备（或换机同步）后，每个 md 都会被触发一次 modify，
 * 而新设备的事件表是空的 → 旧文件里的**全部既有标题**被当成「今天新增」整批收录。
 * 实测：测试库 22 号那 25 条全是这么来的（四个文件创建日分别是 09-15 / 09-15 / 10-21 / 10-08）。
 *
 * 基线做法：**第一次见到某个文件时只登记「它现在有哪些区块」，不产生任何条目**；
 * 之后每次改动只收「基线里没有的区块」，收完把当前区块集合回写。于是：
 *   - 整库拷贝 / 换机同步 → 旧文件全部落成基线，一条都不灌；
 *   - 之后在老笔记里真新增一节 → 新标题 = 新指纹，照收；
 *   - **在老标题下续写一大段** → 同一标题的指纹变了，也照收（只要当天还没有这条）。
 *
 * v2 起存的是**区块指纹**（`core/outline-capture.ts` 的 `CaptureSection.hash`），不是标题原文：
 *   · 体积：7 位 base36 vs 标题原文，约省 40–50%；
 *   · 能力：只有指纹才能看出"这一节的正文变了"（只存标题就永远发现不了续写）。
 * 刻意**不复用处理历史**（上限 200 条，1300 个文件的库一冲就掉）。
 */
import { DataAdapter, normalizePath } from "obsidian";
import { swallow } from './/swallow'

const FILE_NAME = "outline-capture-baseline.json";
const VERSION = 2;

/** 一个文件的基线：登记时的 mtime + 当时的区块指纹集合。 */
export interface BaselineEntry {
	mtime: number;
	/** 区块指纹（标题 + 规范化正文的 hash），有序、与文档内出现顺序一致 */
	blocks: string[];
}

/** 基线的最小契约：真实实现是 CaptureBaselineStore，单测用 memoryBaseline。 */
export interface BaselineLike {
	get(filePath: string): Promise<BaselineEntry | null>;
	set(filePath: string, entry: BaselineEntry): Promise<void>;
	prune(alive: Set<string>): Promise<void>;
	/** 文件改名：把基线的键从旧路径搬到新路径（否则新路径会被当"首次见到"，白丢一次增量）。 */
	rename?(oldPath: string, newPath: string): Promise<void>;
}

/** 内存基线：单测用；也让"没注入实现"时行为可控（不会退化成"永远首次"）。 */
export function memoryBaseline(seed: Record<string, string[]> = {}): BaselineLike {
	const map = new Map<string, BaselineEntry>();
	for (const [p, blocks] of Object.entries(seed)) map.set(p, { mtime: 0, blocks: [...blocks] });
	return {
		get: async (p) => {
			const hit = map.get(p);
			return hit ? { mtime: hit.mtime, blocks: [...hit.blocks] } : null;
		},
		set: async (p, entry) => {
			map.set(p, { mtime: entry.mtime, blocks: [...entry.blocks] });
		},
		prune: async (alive) => {
			for (const p of [...map.keys()]) if (!alive.has(p)) map.delete(p);
		},
		rename: async (oldPath, newPath) => {
			const hit = map.get(oldPath);
			if (!hit) return;
			map.delete(oldPath);
			map.set(newPath, hit);
		},
	};
}

interface BaselinePayload {
	version: number;
	files: Record<string, BaselineEntry>;
}

export class CaptureBaselineStore {
	/** 懒加载：第一次用到才读盘（不装/不用这个功能时零成本）。 */
	private cache: Record<string, BaselineEntry> | null = null;

	constructor(
		private adapter: DataAdapter,
		private storageDir: string,
	) {}

	private get path(): string {
		return normalizePath(`${this.storageDir}/${FILE_NAME}`);
	}

	private async ensure(): Promise<Record<string, BaselineEntry>> {
		if (this.cache) return this.cache;
		const clean: Record<string, BaselineEntry> = {};
		try {
			if (!(await this.adapter.exists(this.path))) {
				this.cache = clean;
				return clean;
			}
			const raw = JSON.parse(await this.adapter.read(this.path)) as BaselinePayload;
			// 版本不符（含 v1 的"标题数组"格式）一律当空基线：宁可全部按"首次见到"重新登记一次，
			// 也不要拿旧格式硬解释出错误的增量（重新登记只是少收一轮，不会灌库）。
			if (!raw || typeof raw !== "object" || raw.version !== VERSION) {
				this.cache = clean;
				return clean;
			}
			const files = raw.files && typeof raw.files === "object" ? raw.files : {};
			for (const [k, v] of Object.entries(files)) {
				if (typeof k !== "string" || !k || !v || typeof v !== "object") continue;
				const blocks = Array.isArray(v.blocks) ? v.blocks.filter((b) => typeof b === "string" && b) : [];
				const mtime = typeof v.mtime === "number" && Number.isFinite(v.mtime) ? v.mtime : 0;
				clean[k] = { mtime, blocks };
			}
		} catch {
			this.cache = {};
			return this.cache;
		}
		this.cache = clean;
		return this.cache;
	}

	/** 取某文件的基线；没见过返回 null（= 需要先登记，不产生条目）。 */
	async get(filePath: string): Promise<BaselineEntry | null> {
		const files = await this.ensure();
		const hit = files[filePath];
		return hit ? { mtime: hit.mtime, blocks: [...hit.blocks] } : null;
	}

	/** 登记 / 更新某文件的基线（只写内存 + 落盘，绝不产生任何大纲条目）。 */
	async set(filePath: string, entry: BaselineEntry): Promise<void> {
		const files = await this.ensure();
		files[filePath] = { mtime: entry.mtime, blocks: [...entry.blocks] };
		await this.flush(files);
	}

	/** 文件改名：键跟着搬（调用方保证 newPath 之前没有基线）。 */
	async rename(oldPath: string, newPath: string): Promise<void> {
		if (oldPath === newPath) return;
		const files = await this.ensure();
		const hit = files[oldPath];
		if (!hit) return;
		delete files[oldPath];
		files[newPath] = hit;
		await this.flush(files);
	}

	/** 清掉已经不存在的路径（改名/删除会留下死键，只增不减会慢慢变大）。 */
	async prune(alive: Set<string>): Promise<void> {
		const files = await this.ensure();
		let changed = false;
		for (const p of Object.keys(files)) {
			if (!alive.has(p)) {
				delete files[p];
				changed = true;
			}
		}
		if (changed) await this.flush(files);
	}

	/** 当前登记了多少文件（自检/日志用）。 */
	async size(): Promise<number> {
		return Object.keys(await this.ensure()).length;
	}

	/** 单个文件的基线大概占多少字节（体积自检用）。 */
	async sizeBytes(): Promise<number> {
		try {
			const st = await this.adapter.stat(this.path);
			return st && typeof st.size === "number" ? st.size : 0;
		} catch {
			return 0;
		}
	}

	private async flush(files: Record<string, BaselineEntry>): Promise<void> {
		try {
			const payload: BaselinePayload = { version: VERSION, files };
			await this.adapter.write(this.path, JSON.stringify(payload));
		} catch (e) {
		  /* 基线写不进去也不能影响收录本身：最坏情况是下次又按"首次见到"跳过一次 */
		  swallow('core/capture-baseline:silent', e)
		}
	}
}

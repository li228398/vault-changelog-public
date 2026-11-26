import type { App } from "obsidian";
import { dateKey } from "../utils/date";
import { swallow } from './/swallow'

/**
 * 使用轨迹采集器（P0）—— 记录"文件被打开"的次数与时间，供"痕迹显示 / 工作轨迹"使用。
 *
 * 设计要点：
 *  - **纯本地**：落盘 `.repo-dashboard/usage.json`，不入云。
 *  - **去抖落盘**：`record()` 只改内存 + 起 5s 定时器，避免频繁 IO。
 *  - **同文件节流**：30s 内重复打开（切来切去）不计第二次。
 *  - **保留策略**：按日明细只留最近 90 天；总次数与最后打开时间长期保留。
 *  - 只读不改用户笔记；随删除/改名同步（`remove` / `rename`）。
 */

const USAGE_PATH = ".repo-dashboard/usage.json";
/** 按日明细保留天数。 */
export const RETAIN_DAYS = 90;
/** 落盘去抖窗口（ms）。 */
const SAVE_DEBOUNCE_MS = 5000;
/** 同一文件在该窗口内重复打开不计（ms）。 */
const DEDUP_MS = 30_000;

export interface UsageEntry {
	/** 累计打开次数（30s 去重后） */
	count: number;
	/** 最近一次打开（毫秒时间戳） */
	lastOpen: number;
	/** 按日打开次数（"YYYY-MM-DD" → n），仅保留最近 RETAIN_DAYS 天 */
	days: Record<string, number>;
}

export class UsageTracker {
	private entries = new Map<string, UsageEntry>();
	private enabled = true;
	private dirty = false;
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	/**
	 * 数据版本号：**实质变更**（次数 / 按日明细 / 删除 / 改名）时自增。
	 * 供视图判断"用量数据变没变" —— 否则依赖它的分区（今日读过 / 工作轨迹）
	 * 只能靠时间兜底刷新，用户读完笔记回来要等好一会儿才看到变化。
	 * 30s 去重分支只推进 lastOpen、不改计数，故不自增（避免切来切去反复触发重建）。
	 */
	private version = 0;

	constructor(private app: App) {}

	/** 数据版本（每次实质变更 +1）。 */
	get dataVersion(): number {
		return this.version;
	}

	setEnabled(value: boolean): void {
		this.enabled = value;
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	/** 从磁盘载入并按保留策略裁剪。 */
	async load(): Promise<void> {
		try {
			const raw = await this.app.vault.adapter.read(USAGE_PATH);
			const obj = JSON.parse(raw) as Record<string, UsageEntry>;
			for (const [p, e] of Object.entries(obj)) {
				if (!e || typeof e.count !== "number") continue;
				this.entries.set(p, {
					count: e.count,
					lastOpen: typeof e.lastOpen === "number" ? e.lastOpen : 0,
					days: e.days && typeof e.days === "object" ? e.days : {},
				});
			}
			this.prune();
		} catch (e) {
		  /* 无缓存：从空开始 */
		  swallow('core/usage-tracker:silent', e)
		}
	}

	/** 记一次打开。`now` 可注入便于测试。 */
	record(path: string, now = Date.now()): void {
		if (!this.enabled || !path) return;
		let e = this.entries.get(path);
		if (e) {
			const delta = now - e.lastOpen;
			// 30s 内的重复打开（切来切去）不计次。
			// ⚠️ 只在 0 ≤ delta < DEDUP_MS 时去重：若 now 早于 lastOpen（时钟回拨/注入过去时间），
			// 不能当成"重复"，否则会漏记。lastOpen 只前进不回退。
			if (delta >= 0 && delta < DEDUP_MS) {
				e.lastOpen = Math.max(e.lastOpen, now);
				return;
			}
		}
		if (!e) {
			e = { count: 0, lastOpen: 0, days: {} };
			this.entries.set(path, e);
		}
		e.count += 1;
		e.lastOpen = Math.max(e.lastOpen, now);
		const key = dateKey(new Date(now));
		e.days[key] = (e.days[key] ?? 0) + 1;
		this.version++;
		this.markDirty();
	}

	get(path: string): UsageEntry | null {
		return this.entries.get(path) ?? null;
	}

	/** 累计打开次数。 */
	count(path: string): number {
		return this.entries.get(path)?.count ?? 0;
	}

	/** 最后打开时间（毫秒；从未打开为 0）。 */
	lastOpen(path: string): number {
		return this.entries.get(path)?.lastOpen ?? 0;
	}

	/** 某天打开次数。 */
	dayCount(path: string, day: string): number {
		return this.entries.get(path)?.days[day] ?? 0;
	}

	/** 今天打开次数。 */
	todayCount(path: string, now = Date.now()): number {
		return this.dayCount(path, dateKey(new Date(now)));
	}

	/** 最近 days 天（含今天）的打开次数合计。 */
	recentCount(path: string, days: number, now = Date.now()): number {
		const e = this.entries.get(path);
		if (!e) return 0;
		let sum = 0;
		for (let i = 0; i < days; i++) {
			const k = dateKey(new Date(now - i * 86_400_000));
			sum += e.days[k] ?? 0;
		}
		return sum;
	}

	/** 打开次数降序排行。 */
	ranking(): Array<{ path: string; entry: UsageEntry }> {
		return [...this.entries.entries()]
			.map(([path, entry]) => ({ path, entry }))
			.sort((a, b) => b.entry.count - a.entry.count);
	}

	/** 仅保留最近 RETAIN_DAYS 天的按日明细（总次数/最后打开不动）。 */
	prune(now = Date.now()): void {
		const cutoff = dateKey(new Date(now - RETAIN_DAYS * 86_400_000));
		for (const e of this.entries.values()) {
			for (const k of Object.keys(e.days)) if (k < cutoff) delete e.days[k];
		}
	}

	remove(path: string): void {
		if (this.entries.delete(path)) {
			this.version++;
			this.markDirty();
		}
	}

	rename(oldPath: string, newPath: string): void {
		const e = this.entries.get(oldPath);
		if (!e) return;
		this.entries.delete(oldPath);
		this.entries.set(newPath, e);
		this.version++;
		this.markDirty();
	}

	private markDirty(): void {
		this.dirty = true;
		if (this.saveTimer !== null) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.flush();
		}, SAVE_DEBOUNCE_MS);
	}

	/** 立即落盘（去抖窗口内也可强制，退出时调用）。 */
	async flush(): Promise<void> {
		if (!this.dirty) return;
		this.dirty = false;
		const obj: Record<string, UsageEntry> = {};
		for (const [p, e] of this.entries) obj[p] = e;
		try {
			await this.app.vault.adapter.write(USAGE_PATH, JSON.stringify(obj));
		} catch {
			/* 写失败不致命：下次 record 会再次标脏 */
			this.dirty = true;
		}
	}

	/** 仅供测试：清空内存态。 */
	clear(): void {
		this.entries.clear();
		this.dirty = false;
	}
}

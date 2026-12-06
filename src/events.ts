import { DataAdapter, normalizePath } from "obsidian";
import { writeTextAtomic } from "./core/atomic-write";
import { logWarn } from "./core/log";
import { swallow } from "./core/swallow";

// 合并 / 拆分 / 重组 事件模型与存储（看板「重组 · 合并 · 拆分」卡 + 文件徽章共用）。
// 事件与快照后端无关，存于插件数据目录（与快照仓库同目录 events.json），
// 桌面 / 移动端均可用。手动标记由用户创建；自动疑似（Step3）也落在此结构，靠 status 区分。

export type ChangelogEventType = "merge" | "split" | "reorg" | "custom";

export interface ChangelogEvent {
	id: string;
	/**
	 * 导入日（2026-10-23，仅"整篇文件进库"时写）：文件进入这个库的那天。
	 * 与 `date`（大纲自己的创建时间）是两个维度：一篇 2024 年的老文章今天导入，
	 * date=2024、importDate=今天 —— 视图可切换口径，两个问题各看各的。
	 */
	importDate?: string;
	type: ChangelogEventType;
	/** 关联日期 YYYY-MM-DD（手动标记的业务日期，不一定是创建日） */
	date: string;
	/** 涉及的 vault 内文件相对路径 */
	paths: string[];
	note?: string;
	createdAt: number;
	/** 来源：手动标记 / 自动疑似 */
	source: "manual" | "auto" | "backfill";
	/** 仅自动疑似用：待确认 / 已确认 / 已忽略 */
	status?: "pending" | "confirmed" | "ignored";
	/**
	 * 大纲条目的标题层级（1–6，对应 H1–H6）。
	 * 只有「大纲收录」写进来的条目才有；手动新建 / 合并 / 拆分等事件没有此字段。
	 * 可选：老数据没有也能正常读，视图据此决定显不显示 Hn 徽标。
	 */
	level?: number;
}

export const EVENT_META: Record<ChangelogEventType, { icon: string; label: string }> = {
	merge: { icon: "🔀", label: "合并" },
	split: { icon: "✂️", label: "拆分" },
	reorg: { icon: "🧩", label: "重组" },
	custom: { icon: "🏷️", label: "标记" },
};

export class EventsStore {
	private adapter: DataAdapter;
	private dir: string;
	private path: string;
	private maxEvents: number;

	// 视图打磨（2026-10-15）：内存缓存 —— 「时间跨文档大纲」每次切日期都要 load()，
	// 原来每次都 stat + read + JSON.parse 整个 events.json，切日期时可见数秒白屏。
	// 指纹 = mtime+size：文件被外部改动也会失效，命中则直接返回数组副本。
	private cache: ChangelogEvent[] | null = null;
	private cacheStamp = "";

	constructor(adapter: DataAdapter, storageDir: string, maxEvents = 0) {
		this.adapter = adapter;
		// 强制相对 vault 根（跨端安全）：剥离盘符/绝对根前缀。
		const base = normalizePath(
			(storageDir || "")
				.replace(/^[a-zA-Z]:[\\/]+/, "")
				.replace(/^[\\/]+/, "")
				.replace(/[\\/]+$/, "") || ".repo-dashboard",
		);
		this.dir = base;
		this.path = normalizePath(`${base}/events.json`);
		this.maxEvents = maxEvents;
	}

	async ensureDir(): Promise<void> {
		if (!(await this.adapter.exists(this.dir))) {
			await this.adapter.mkdir(this.dir);
		}
	}

	/** 事件存储占用字节数（events.json），供缓存统计并入总量（痛点12）。 */
	async sizeBytes(): Promise<number> {
		try {
			const st = await this.adapter.stat(this.path);
			return st && typeof st.size === "number" ? st.size : 0;
		} catch {
			return 0;
		}
	}

	private async stamp(): Promise<string> {
		try {
			const st = await this.adapter.stat(this.path);
			return st ? `${st.mtime}:${st.size}` : "none";
		} catch {
			return "none";
		}
	}

	async load(): Promise<ChangelogEvent[]> {
		try {
			const stamp = await this.stamp();
			if (this.cache && stamp === this.cacheStamp) return this.cache.slice();
			if (!(await this.adapter.exists(this.path))) {
				this.cache = [];
				this.cacheStamp = stamp;
				return [];
			}
			const raw = await this.adapter.read(this.path);
			const arr = JSON.parse(raw) as ChangelogEvent[];
			const list = Array.isArray(arr) ? arr : [];
			this.cache = list;
			this.cacheStamp = stamp;
			return list.slice();
		} catch (e) {
			// 2026-12-06（B-3）：读坏了不能只返回 []——调用方 add() 会拿「空 + 1 条」写回去，
			// 半截文件里还能救的事件就此被覆盖。这里先把坏文件改名留证，再按空处理。
			await this.quarantine(e);
			return [];
		}
	}

	/** 把读不动的 events.json 改名留证（同步盘 rename 失败则保留原文件，仅记日志）。 */
	private async quarantine(reason: unknown): Promise<void> {
		try {
			if (!(await this.adapter.exists(this.path))) return;
			const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
			await this.adapter.rename(this.path, `${this.path}.corrupt-${ts}`);
			logWarn(
				"事件文件损坏，已留证并从空历史启动",
				`留证：${this.path}.corrupt-${ts}；原因：${
					reason instanceof Error ? reason.message : String(reason)
				}`,
			);
		} catch (e) {
			swallow("events:quarantine", e);
		}
	}

	private async persist(events: ChangelogEvent[]): Promise<void> {
		await this.ensureDir();
		// 原子写（2026-12-06，B-3）：原来直接 write，写到一半断掉会留下半截 JSON，
		// 下次 load 的 JSON.parse 抛错 → catch 返回 [] → 下一次 add 用「空 + 1 条」覆盖，
		// 整份事件历史就此蒸发。改走 tmp → rename，并带读回 parse 校验。
		await writeTextAtomic(this.adapter, this.path, JSON.stringify(events, null, 2), {
			verify: "json",
		});
		// 写后同步缓存：下次 load 命中缓存，且用写后指纹校准
		this.cache = events.slice();
		this.cacheStamp = await this.stamp();
	}

	async add(ev: ChangelogEvent): Promise<void> {
		const all = await this.load();
		all.push(ev);
		// 容量上限：超出时裁剪最旧记录。但**保护已确认/手动事件**——已确认（含 #8 重组闭环）
		// 与用户手动标记的事件不应被容量裁剪悄悄清掉，否则闭环"确认后保留"被破坏。
		// 仅裁「自动疑似且未确认」（pending/ignored）中最旧的。
		if (this.maxEvents > 0 && all.length > this.maxEvents) {
			const isProtected = (e: ChangelogEvent) =>
				e.status === "confirmed" || e.source === "manual";
			const protectedCount = all.filter(isProtected).length;
			const deletable = all.filter((e) => !isProtected(e));
			if (deletable.length > this.maxEvents - protectedCount) {
				deletable.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
				const toDrop = deletable.length - (this.maxEvents - protectedCount);
				const dropIds = new Set(deletable.slice(0, toDrop).map((e) => e.id));
				all.splice(
					0,
					all.length,
					...all.filter((e) => !dropIds.has(e.id)),
				);
			}
		}
		await this.persist(all);
	}

	async remove(id: string): Promise<void> {
		const all = await this.load();
		await this.persist(all.filter((e) => e.id !== id));
	}

	async update(id: string, patch: Partial<ChangelogEvent>): Promise<void> {
		const all = await this.load();
		const i = all.findIndex((e) => e.id === id);
		if (i >= 0) {
			all[i] = { ...all[i], ...patch };
			await this.persist(all);
		}
	}

	/** S4：一次写盘批量更新条目（层级同步，保留 date / createdAt 等其它字段）。 */
	async updateMany(patches: Array<{ id: string; patch: Partial<ChangelogEvent> }>): Promise<number> {
		if (!patches.length) return 0;
		const all = await this.load();
		let n = 0;
		for (const p of patches) {
			const i = all.findIndex((e) => e.id === p.id);
			if (i >= 0) {
				all[i] = { ...all[i], ...p.patch };
				n++;
			}
		}
		if (n) await this.persist(all);
		return n;
	}

	/**
	 * 文件改名：把条目里指向旧路径的引用换成新路径（2026-10-22）。
	 *
	 * 不迁移的后果：同名文件改名后，时间轴里那条还指着旧路径 → 「↗」打不开、看起来像丢了。
	 * 只改 `paths` 里的字符串，不动 note / date / createdAt（条目的"那天写了什么"不变）。
	 * 返回被改动的条目数（0 时**不写盘**，避免每次改名都重写整份 events.json）。
	 */
	async renamePath(oldPath: string, newPath: string): Promise<number> {
		if (!oldPath || !newPath || oldPath === newPath) return 0;
		const all = await this.load();
		let hit = 0;
		for (const e of all) {
			if (!e.paths || e.paths.length === 0) continue;
			let changed = false;
			for (let i = 0; i < e.paths.length; i++) {
				if (e.paths[i] === oldPath) {
					e.paths[i] = newPath;
					changed = true;
				}
			}
			if (changed) hit++;
		}
		if (hit > 0) await this.persist(all);
		return hit;
	}
}

/** 由事件列表构建「路径 → 最新事件类型」映射，供文件行渲染徽章。 */
export function buildPathEventMap(
	events: ChangelogEvent[],
): Map<string, ChangelogEventType> {
	const m = new Map<string, ChangelogEventType>();
	const sorted = [...events].sort(
		(a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
	);
	for (const ev of sorted) {
		if (ev.status === "ignored") continue;
		for (const p of ev.paths) {
			if (!m.has(p)) m.set(p, ev.type);
		}
	}
	return m;
}

/** 生成一个事件徽章元素（🔀 合并 / ✂️ 拆分 / 🧩 重组 / 🏷️ 标记）。 */
export function eventBadge(type: ChangelogEventType): HTMLElement {
	const el = document.createElement("span");
	el.className = `vc-event-badge vc-event-${type}`;
	el.textContent = `${EVENT_META[type].icon} ${EVENT_META[type].label}`;
	el.title = `${EVENT_META[type].label}（手动标记 / 自动疑似）`;
	return el;
}

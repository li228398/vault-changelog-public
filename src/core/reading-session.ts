// 阅读会话采集（阅读详情"阶段二"）：把「阅读状态」从**日期级**事实升级为**时长级**事实。
//
// 机制对齐社区插件 read-progress（微信读书式计时器）：
//   1. 只在「真在读」时计时：窗口失焦 / 标签页隐藏 / 有模态打开 / 当前非 Markdown 笔记 → 暂停。
//   2. 空闲封顶：连续无输入（键盘 / 鼠标 / 滚动 / 触摸）超过 N 分钟即停止累计，防挂机虚增。
//   3. 阈值防抖：< MIN_SESSION_MS 的误点 / 闪切不计；单会话 > MAX_SESSION_MS 判为异常钳制。
//   4. 心跳落盘：每 HEARTBEAT_MS 把「已达阈值的进行中时长」flush（不计会话数），防崩溃丢数据。
//   5. 独立存储：`.repo-dashboard/reading-sessions/YYYY-MM-DD.json`，
//      **绝不写笔记 frontmatter**——否则高频改写会让全库 mtime 变动，触发 Obsidian 重建索引。
//   6. 保留窗口：默认 180 天，超期日文件自动裁剪（防膨胀）。
//
// 纯函数（mergeSession / addPartialSecs / sumTables / fmtDuration）零 Obsidian 依赖，可单测。

import { App, MarkdownView, normalizePath } from "obsidian";
import { swallow } from './/swallow'

/** 最小有效会话（低于此视为误点/闪切，不计时长也不计次数）。 */
export const MIN_SESSION_MS = 5000;
/** 空闲封顶默认值：连续无输入超过此时长即停止累计。 */
export const DEFAULT_IDLE_CAP_MS = 5 * 60 * 1000;
/** 单会话上限：超过判为异常长连（挂机/卡死），丢弃。 */
export const MAX_SESSION_MS = 2 * 60 * 60 * 1000;
/** 心跳落盘周期。 */
export const HEARTBEAT_MS = 20 * 1000;
/** 默认保留天数（防膨胀）。 */
export const DEFAULT_RETENTION_DAYS = 180;

/** 单篇在某天的阅读聚合。 */
export interface DayReadingEntry {
	/** 当天累计有效阅读秒数。 */
	secs: number;
	/** 当天会话次数（≥ MIN_SESSION_MS 的完整会话才 +1）。 */
	sessions: number;
	/** 当天最后一次有效阅读的结束时间戳（ms）。 */
	lastTs: number;
}

/** 某天的阅读聚合表：笔记路径 → 聚合。 */
export type DayReadingTable = Record<string, DayReadingEntry>;

/** 跨天聚合后的单篇统计。 */
export interface NoteReadingStats {
	secs: number;
	sessions: number;
	lastTs: number;
}

/** 本地日期串 YYYY-MM-DD。 */
export function toLocalDateStr(ts: number): string {
	const d = new Date(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 结算一个**完整会话**：累加秒数并 **+1 会话**（纯函数）。
 * @param secs 本会话已累计、尚未落表的秒数（增量）
 */
export function mergeSession(
	table: DayReadingTable,
	path: string,
	secs: number,
	endTs: number,
): DayReadingTable {
	if (secs <= 0) return table;
	const prev = table[path];
	const next: DayReadingEntry = prev
		? { secs: prev.secs + secs, sessions: prev.sessions + 1, lastTs: Math.max(prev.lastTs, endTs) }
		: { secs, sessions: 1, lastTs: endTs };
	return { ...table, [path]: next };
}

/**
 * 心跳落盘：只累加秒数、**不 +1 会话**（纯函数）。
 * 用于把「进行中会话已达阈值部分」提前落盘防崩溃丢数据，但不虚增会话次数。
 */
export function addPartialSecs(
	table: DayReadingTable,
	path: string,
	secs: number,
	endTs: number,
): DayReadingTable {
	if (secs <= 0) return table;
	const prev = table[path];
	const next: DayReadingEntry = prev
		? { secs: prev.secs + secs, sessions: prev.sessions, lastTs: Math.max(prev.lastTs, endTs) }
		: { secs, sessions: 0, lastTs: endTs };
	return { ...table, [path]: next };
}

/** 把多天表按路径合并成总量（纯函数）。 */
export function sumTables(tables: DayReadingTable[]): Record<string, NoteReadingStats> {
	const out: Record<string, NoteReadingStats> = {};
	for (const t of tables) {
		for (const [p, e] of Object.entries(t)) {
			const cur = out[p] ?? { secs: 0, sessions: 0, lastTs: 0 };
			cur.secs += e.secs;
			cur.sessions += e.sessions;
			cur.lastTs = Math.max(cur.lastTs, e.lastTs);
			out[p] = cur;
		}
	}
	return out;
}

/** 秒 → 友好时长串：`18 秒` / `5 分` / `1 小时 12 分`。 */
export function fmtDuration(secs: number): string {
	const s = Math.max(0, Math.floor(secs));
	if (s < 60) return `${s} 秒`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} 分`;
	const h = Math.floor(m / 60);
	const rem = m % 60;
	return rem > 0 ? `${h} 小时 ${rem} 分` : `${h} 小时`;
}

/** 把 JSON 内容守卫成 DayReadingTable（坏档过滤，不整体丢弃）。 */
export function guardDayTable(raw: unknown): DayReadingTable {
	if (!raw || typeof raw !== "object") return {};
	const out: DayReadingTable = {};
	for (const [p, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!p || !v || typeof v !== "object") continue;
		const e = v as Partial<DayReadingEntry>;
		const secs = typeof e.secs === "number" && Number.isFinite(e.secs) && e.secs > 0 ? e.secs : 0;
		const sessions =
			typeof e.sessions === "number" && Number.isFinite(e.sessions) && e.sessions >= 0
				? e.sessions
				: 0;
		const lastTs = typeof e.lastTs === "number" && Number.isFinite(e.lastTs) ? e.lastTs : 0;
		if (secs <= 0) continue;
		out[p] = { secs, sessions, lastTs };
	}
	return out;
}

interface ReadingSessionOpts {
	enabled?: boolean;
	idleCapMs?: number;
	retentionDays?: number;
}

/**
 * 阅读会话服务（模块级单例，随插件 onload 初始化）。
 * 只在内存中累计「已结算」的当日表，心跳/结算时 flush 到日文件。
 */
export class ReadingSessionService {
	private app: App;
	private adapter: any = null;
	private baseDir = "";
	private enabled = true;
	private idleCapMs = DEFAULT_IDLE_CAP_MS;
	private retentionDays = DEFAULT_RETENTION_DAYS;

	private tickTimer: number | null = null;
	private flushTimer: number | null = null;
	private events: Array<() => void> = [];

	/** 当前进行中的会话。 */
	private current: { path: string; accruedMs: number; flushedMs: number; lastTick: number } | null =
		null;
	private focused = true;
	private hidden = false;
	private lastActivity = 0;

	private dayKey = "";
	private dayTable: DayReadingTable = {};
	private flushing = false;
	private statsCache: Record<string, NoteReadingStats> | null = null;

	constructor(app: App) {
		this.app = app;
	}

	init(adapter: any, storageDir: string): void {
		this.adapter = adapter;
		this.baseDir = normalizePath(`${storageDir || ".repo-dashboard"}/reading-sessions`);
		this.dayKey = toLocalDateStr(Date.now());
		this.dayTable = {};
		this.statsCache = null;
		this.current = null;
		void this.ensureDir();
		void this.loadDay(this.dayKey);
	}

	configure(opts: ReadingSessionOpts): void {
		if (typeof opts.enabled === "boolean") this.enabled = opts.enabled;
		if (typeof opts.idleCapMs === "number" && opts.idleCapMs > 0) this.idleCapMs = opts.idleCapMs;
		if (typeof opts.retentionDays === "number" && opts.retentionDays > 0) {
			this.retentionDays = Math.floor(opts.retentionDays);
		}
		if (!this.enabled) this.settle(); // 关闭时立刻结算，避免残留
	}

	start(): void {
		if (this.tickTimer != null) return;
		// 输入活动 → 刷新「上次活动」时间（用于空闲封顶）
		const onActivity = () => {
			this.lastActivity = Date.now();
		};
		const acts = ["keydown", "mousemove", "mousedown", "wheel", "touchstart", "scroll"] as const;
		for (const a of acts) {
			document.addEventListener(a, onActivity, { passive: true });
			this.events.push(() => document.removeEventListener(a, onActivity));
		}
		const onBlur = () => {
			this.focused = false;
		};
		const onFocus = () => {
			this.focused = true;
			this.lastActivity = Date.now();
		};
		const onVis = () => {
			this.hidden = document.hidden;
			if (!this.hidden) this.lastActivity = Date.now();
		};
		window.addEventListener("blur", onBlur);
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVis);
		this.events.push(() => window.removeEventListener("blur", onBlur));
		this.events.push(() => window.removeEventListener("focus", onFocus));
		this.events.push(() => document.removeEventListener("visibilitychange", onVis));

		this.focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
		this.hidden = document.hidden;
		this.lastActivity = Date.now();

		this.tickTimer = window.setInterval(() => this.tick(), 1000);
		this.flushTimer = window.setInterval(() => void this.heartbeatFlush(), HEARTBEAT_MS);
	}

	stop(): void {
		if (this.tickTimer != null) {
			window.clearInterval(this.tickTimer);
			this.tickTimer = null;
		}
		if (this.flushTimer != null) {
			window.clearInterval(this.flushTimer);
			this.flushTimer = null;
		}
		this.events.forEach((off) => off());
		this.events = [];
		this.settle();
		void this.flush();
	}

	/** 是否存在打开的模态（read-progress：模态开启即暂停）。 */
	private modalOpen(): boolean {
		try {
			return !!document.querySelector(".modal-container");
		} catch {
			return false;
		}
	}

	/** 当前活动笔记路径；非 Markdown（含本插件视图）返回 null。 */
	private activeNotePath(): string | null {
		try {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			return view?.file?.path ?? null;
		} catch {
			return null;
		}
	}

	/** 当前是否应累计（聚焦 / 可见 / 无模态 / 有活动笔记 / 未空闲超时）。 */
	private shouldAccrue(now: number): boolean {
		if (!this.enabled) return false;
		if (!this.focused || this.hidden) return false;
		if (this.modalOpen()) return false;
		if (now - this.lastActivity > this.idleCapMs) return false;
		return this.activeNotePath() !== null;
	}

	private tick(): void {
		const now = Date.now();
		const path = this.shouldAccrue(now) ? this.activeNotePath() : null;
		if (path) {
			if (this.current && this.current.path === path) {
				this.current.accruedMs += now - this.current.lastTick;
				this.current.lastTick = now;
			} else {
				this.settle(now);
				this.current = { path, accruedMs: 0, flushedMs: 0, lastTick: now };
			}
		} else {
			this.settle(now);
		}
		// 跨天切换
		const dk = toLocalDateStr(now);
		if (dk !== this.dayKey) {
			void this.rotateDay(dk);
		}
	}

	/** 结算进行中会话：≥阈值则 +1 会话（增量秒数），否则丢弃。 */
	private settle(now: number = Date.now()): void {
		const cur = this.current;
		if (!cur) return;
		this.current = null;
		if (cur.accruedMs < MIN_SESSION_MS) return; // 误点/闪切
		if (cur.accruedMs > MAX_SESSION_MS) return; // 异常长连
		const deltaMs = cur.accruedMs - cur.flushedMs;
		const secs = Math.floor(deltaMs / 1000);
		if (secs <= 0) return;
		this.dayTable = mergeSession(this.dayTable, cur.path, secs, now);
		this.statsCache = null;
	}

	/** 心跳：把进行中「已达阈值」部分按增量落盘（不计会话数），并 flush 已结算表。 */
	private async heartbeatFlush(): Promise<void> {
		const cur = this.current;
		if (cur && cur.accruedMs >= MIN_SESSION_MS && cur.accruedMs <= MAX_SESSION_MS) {
			const deltaMs = cur.accruedMs - cur.flushedMs;
			const secs = Math.floor(deltaMs / 1000);
			if (secs > 0) {
				this.dayTable = addPartialSecs(this.dayTable, cur.path, secs, Date.now());
				cur.flushedMs += secs * 1000;
				this.statsCache = null;
			}
		}
		await this.flush();
	}

	private async rotateDay(nextKey: string): Promise<void> {
		this.settle();
		await this.flush();
		this.dayKey = nextKey;
		this.dayTable = {};
		this.statsCache = null;
		await this.loadDay(nextKey);
	}

	// ── 存储 ──
	private async ensureDir(): Promise<void> {
		if (!this.adapter || !this.baseDir) return;
		try {
			if (!(await this.adapter.exists(this.baseDir))) {
				await this.adapter.mkdir(this.baseDir);
			}
		} catch (e) {
		  /* 并发创建/已存在：忽略 */
		  swallow('core/reading-session:silent', e)
		}
	}

	private dayPath(dayKey: string): string {
		return normalizePath(`${this.baseDir}/${dayKey}.json`);
	}

	private async loadDay(dayKey: string): Promise<void> {
		if (!this.adapter) return;
		try {
			const fp = this.dayPath(dayKey);
			if (!(await this.adapter.exists(fp))) return;
			const raw = await this.adapter.read(fp);
			this.dayTable = guardDayTable(JSON.parse(raw));
		} catch {
			this.dayTable = {};
		}
	}

	private async flush(): Promise<void> {
		if (!this.adapter || this.flushing || !this.baseDir) return;
		this.flushing = true;
		try {
			await this.ensureDir();
			await this.adapter.write(this.dayPath(this.dayKey), JSON.stringify(this.dayTable, null, 0));
			await this.pruneRetention();
		} catch (e) {
			console.warn("[reading-session] flush 失败:", e);
		} finally {
			this.flushing = false;
		}
	}

	private async pruneRetention(): Promise<void> {
		if (!this.adapter) return;
		try {
			const cutoff = Date.now() - this.retentionDays * 86400000;
			const listed = await this.adapter.list(this.baseDir);
			for (const name of listed.files as string[]) {
				const base = name.split("/").pop()?.split("\\").pop() ?? name;
				const m = /^(\d{4})-(\d{2})-(\d{2})\.json$/.exec(base);
				if (!m) continue;
				const ts = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00`).getTime();
				if (ts > 0 && ts < cutoff) {
					await this.adapter.remove(name).catch(() => {});
				}
			}
		} catch (e) {
		  /* 裁剪失败不影响主流程 */
		  swallow('core/reading-session:silent', e)
		}
	}

	// ── 查询 API ──
	/** 读取保留窗口内全部日文件并按路径合并（带内存缓存）。 */
	async getAllNoteStats(): Promise<Record<string, NoteReadingStats>> {
		if (this.statsCache) return this.statsCache;
		if (!this.adapter) return {};
		const tables: DayReadingTable[] = [];
		try {
			if (await this.adapter.exists(this.baseDir)) {
				const listed = await this.adapter.list(this.baseDir);
				for (const name of listed.files as string[]) {
					const base = name.split("/").pop()?.split("\\").pop() ?? name;
					if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(base)) continue;
					try {
						const raw = await this.adapter.read(name);
						tables.push(guardDayTable(JSON.parse(raw)));
					} catch (e) {
					  /* 单档损坏跳过 */
					  swallow('core/reading-session:silent', e)
					}
				}
			}
		} catch (e) {
		  /* 目录不可读时不阻塞 */
		  swallow('core/reading-session:silent', e)
		}
		// 叠加内存中尚未落盘的当日表
		tables.push(this.dayTable);
		const merged = sumTables(tables);
		this.statsCache = merged;
		return merged;
	}

	/** 单篇统计（无记录返回全 0）。 */
	async getNoteStats(path: string): Promise<NoteReadingStats> {
		const all = await this.getAllNoteStats();
		return all[path] ?? { secs: 0, sessions: 0, lastTs: 0 };
	}

	/**
	 * 今日阅读表快照（"今天"面板用）。
	 *
	 * 直接返回内存里的当日表：含已结算会话 + 心跳已落盘的部分秒数，
	 * 不读盘、不触发 flush，因此可以随便调。跨天尚未轮转时返回空表，
	 * 避免把昨天的数据记到今天头上。
	 */
	getTodayTable(dayKey = toLocalDateStr(Date.now())): DayReadingTable {
		if (this.dayKey !== dayKey) return {};
		return { ...this.dayTable };
	}
}

let _svc: ReadingSessionService | null = null;

/** 初始化单例（main onload 调用）。 */
export function initReadingSessionService(app: App, adapter: any, storageDir: string): ReadingSessionService {
	if (_svc) _svc.stop();
	_svc = new ReadingSessionService(app);
	_svc.init(adapter, storageDir);
	return _svc;
}

/** 取单例（未初始化返回 null）。 */
export function getReadingSessionService(): ReadingSessionService | null {
	return _svc;
}

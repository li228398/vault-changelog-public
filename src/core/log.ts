// 错误日志核心（纯逻辑，无任何 Obsidian / DOM / UI 依赖）。
//
// 背景：日志能力原先定义在 `ui/error-log-panel.ts`，而该文件 import 了
// `ui/modal-shell`（依赖 window/document）。数据层（backends/snapshot-store 等）
// 为了用 logWarn 也去 import 它，形成「数据层依赖 UI 层」的倒退：
// 一旦在 node 环境的单测里调用 logWarn，就会因 window 未定义而抛 ReferenceError
// （基线验证：snapshot-store / snapshot-store-sharding 两个套件共 5 例失败）。
//
// 现在把「日志存储 + 便捷函数」下沉到本模块，与 UI 面板解耦：
//  - 数据层从 `../core/log` 导入，不再牵连 modal-shell；
//  - `ui/error-log-panel.ts` 对本模块做 re-export，既有 import 点无需改动。

/** 单条错误日志条目 */
export interface ErrorLogEntry {
	id: string;
	/** 本地化时间文本（展示用）。 */
	timestamp: string;
	/** 毫秒时间戳（日期范围筛选 / 排序用）；旧日志无此字段，回退解析 timestamp。 */
	ts?: number;
	level: "error" | "warn" | "info";
	message: string;
	detail?: string;
	screenshot?: string; // base64 data URL
}

/**
 * 持久化钩子：本模块**刻意不 import obsidian**（数据层的单测在 node 环境跑，
 * 一旦牵连 window/document 就会全线失败），所以文件读写由 main.ts 注入。
 */
export interface ErrorLogPersistHooks {
	load: () => Promise<ErrorLogEntry[]>;
	save: (entries: ErrorLogEntry[]) => Promise<void>;
}

/** 写盘防抖（错误常常是成串来的，合并成一次写）。 */
const PERSIST_DEBOUNCE_MS = 800;
/** 持久化时 detail 的截断上限：日志是"看一眼就够"的东西，不必把整份堆栈缓存留到磁盘。 */
const PERSIST_DETAIL_MAX = 2000;

/** 全局错误日志管理器（单例） */
export class ErrorLogManager {
	private static instance: ErrorLogManager;
	private entries: ErrorLogEntry[] = [];
	private maxEntries = 200;
	private listeners: (() => void)[] = [];
	// ── 持久化（2026-10-16 新增）──
	// 背景：此前日志只在内存里，**重启即清空**，用户根本没法回看"上次出了什么问题"。
	private persistHooks: ErrorLogPersistHooks | null = null;
	private persistTimer: ReturnType<typeof setTimeout> | null = null;
	private persisting = false;
	private persistDirty = false;

	static getInstance(): ErrorLogManager {
		if (!ErrorLogManager.instance) {
			ErrorLogManager.instance = new ErrorLogManager();
		}
		return ErrorLogManager.instance;
	}

	add(level: ErrorLogEntry["level"], message: string, detail?: string): void {
		const entry: ErrorLogEntry = {
			id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			timestamp: new Date().toLocaleString("zh-CN", { hour12: false }),
			ts: Date.now(),
			level,
			message,
			detail,
		};
		this.entries.unshift(entry); // 最新的在前
		if (this.entries.length > maxEntriesSafe(this)) {
			this.entries = this.entries.slice(0, this.maxEntries);
		}
		this.syncGlobalCount();
		this.notify();
		this.schedulePersist();
	}

	private syncGlobalCount(): void {
		// node / SSR 环境（如 jest testEnvironment=node）没有 window，
		// 原实现直接写 `window.__vcErrorLogCount` 会抛 ReferenceError，
		// 使「调用 logWarn 的数据层单测」全线失败。此处加环境守卫。
		if (typeof window === "undefined") return;
		(window as unknown as Record<string, unknown>).__vcErrorLogCount = this.entries.length;
	}

	getAll(): ErrorLogEntry[] { return [...this.entries]; }
	getCount(): number { return this.entries.length; }
	clear(): void { this.entries = []; this.syncGlobalCount(); this.notify(); this.schedulePersist(); }

	// ── 持久化 ──

	/** 注入文件读写钩子（由 main.ts 提供）。传 null 即关闭持久化（单测里保持纯内存）。 */
	setPersistHooks(hooks: ErrorLogPersistHooks | null): void {
		this.persistHooks = hooks;
	}

	/**
	 * 载入磁盘上的历史日志。
	 * **合并而不是覆盖**：load 是异步的，期间插件可能已经记了几条（启动早期报错），
	 * 直接覆盖会把它们抹掉。
	 */
	async loadPersisted(): Promise<void> {
		if (!this.persistHooks) return;
		try {
			const saved = await this.persistHooks.load();
			if (!Array.isArray(saved) || saved.length === 0) return;
			this.entries = saved.concat(this.entries).slice(0, this.maxEntries);
			this.syncGlobalCount();
			this.notify();
		} catch (e) {
			// 读盘失败保持内存现状：日志读不出来不该影响插件。
			// 这里只走原生 console —— 调 swallow/logWarn 会绕回日志服务自身（自我递归）
			console.debug('[Vault] 日志读盘失败，保持内存现状:', e)
		}
	}

	private schedulePersist(): void {
		if (!this.persistHooks) return;
		if (this.persistTimer !== null) clearTimeout(this.persistTimer);
		this.persistTimer = setTimeout(() => {
			this.persistTimer = null;
			void this.flush();
		}, PERSIST_DEBOUNCE_MS);
	}

	/** 立即写盘（卸载时调用，避免丢掉本次会话最后几条）。串行执行，不并发写同一文件。 */
	async flush(): Promise<void> {
		if (!this.persistHooks) return;
		if (this.persistTimer !== null) {
			clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		if (this.persisting) {
			// 已有一次写在途：标记待补写，等它结束后再写一轮
			this.persistDirty = true;
			return;
		}
		this.persisting = true;
		try {
			const snapshot = this.entries.map((e) => ({
				...e,
				detail: e.detail && e.detail.length > PERSIST_DETAIL_MAX
					? `${e.detail.slice(0, PERSIST_DETAIL_MAX)}…（已截断）`
					: e.detail,
			}));
			await this.persistHooks.save(snapshot);
		} catch (e) {
			// 写盘失败不影响运行；绝不能因为记日志而抛异常。
			// 同上：只走原生 console，避免调用日志服务自己
			console.debug('[Vault] 日志写盘失败:', e)
		} finally {
			this.persisting = false;
			if (this.persistDirty) {
				this.persistDirty = false;
				void this.flush();
			}
		}
	}

	onChange(fn: () => void): () => void {
		this.listeners.push(fn);
		return () => {
			this.listeners = this.listeners.filter(l => l !== fn);
		};
	}

	/** 通知所有订阅者重新渲染（供内部及面板调用）。 */
	notify(): void {
		for (const l of this.listeners) l();
	}
}

/** maxEntries 可能被外部调整，取值的稳健封装。 */
function maxEntriesSafe(m: ErrorLogManager): number {
	const v = (m as unknown as { maxEntries?: number }).maxEntries;
	return typeof v === "number" && v > 0 ? v : 200;
}

/** 便捷全局函数：从插件任何地方记录日志 */
export function logError(message: string, detail?: string): void {
	ErrorLogManager.getInstance().add("error", message, detail);
}
export function logWarn(message: string, detail?: string): void {
	ErrorLogManager.getInstance().add("warn", message, detail);
}
export function logInfo(message: string, detail?: string): void {
	ErrorLogManager.getInstance().add("info", message, detail);
}

// ---- 终端调试开关 ----
// main.ts 会旁路劫持 console；本开关决定是否把原始输出回显到终端。
let DEBUG = false;

/** 开启/关闭终端调试输出（调试期临时打开，默认关闭以免刷屏）。 */
export function setDebug(enabled: boolean): void {
	DEBUG = enabled;
}

/** 是否处于调试模式。 */
export function getDebug(): boolean {
	return DEBUG;
}

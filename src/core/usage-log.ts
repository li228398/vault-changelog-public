/**
 * 入口使用频次（更好的仓库 2.0 · 2026-11-17）
 *
 * schema 唯一权威：`插件源码整合/.codebuddy/memory/三插件方案-跨插件一致性约定.md` §一
 *   { version: 1, entries: [{ key: "view:xxx", kind: "view", at: ISO }] }
 *   - 独立文件 usage-log.json（插件数据目录），不塞 data.json，也不混进旧的 usage.json
 *     （后者是「笔记被打开」轨迹，schema 不同，混用会毁掉旧数据）
 *   - key 前缀只允许 view: / cmd:，只记入口 id + 时间戳，**不采集任何内容**
 *   - 近 12 周按月分桶裁剪
 *
 * 刻意不在设置页加分区（与「设置项只减不增」冲突）：用命令「查看使用频次」开 Modal。
 */
import { withFileWriteLock } from "./fileLock";
import { swallow } from "./swallow";

export const USAGE_LOG_VERSION = 1;
export const USAGE_KEEP_WEEKS = 12;
export const USAGE_RANK_WEEKS = 4;
export const USAGE_RANK_LIMIT = 10;
export const USAGE_LOG_FILE = "usage-log.json";

export type UsageKind = "view" | "cmd";

export interface UsageEntry {
	key: string;
	kind: UsageKind;
	at: string;
}

export interface UsageLog {
	version: number;
	entries: UsageEntry[];
}

export interface UsageRank {
	key: string;
	kind: UsageKind;
	count: number;
	lastAt: string;
}

export function emptyUsageLog(): UsageLog {
	return { version: USAGE_LOG_VERSION, entries: [] };
}

export function makeKey(kind: UsageKind, id: string): string {
	return `${kind}:${String(id || "").trim()}`;
}

/** 非法条目一律丢弃：宁可少算一次，也不能让脏数据污染「从没点过」的判断。 */
export function normalizeEntry(raw: unknown): UsageEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const key = String(r.key ?? "").trim();
	const kind = String(r.kind ?? "").trim();
	if (kind !== "view" && kind !== "cmd") return null;
	if (!key.startsWith(kind + ":") || key.length <= kind.length + 1) return null;
	const at = String(r.at ?? "").trim();
	if (!at || Number.isNaN(Date.parse(at))) return null;
	return { key, kind: kind as UsageKind, at };
}

export function normalizeUsageLog(raw: unknown): UsageLog {
	const entries: UsageEntry[] = [];
	const seen = new Set<string>();
	const list = (raw as { entries?: unknown })?.entries;
	if (Array.isArray(list)) {
		for (const item of list) {
			const e = normalizeEntry(item);
			if (!e) continue;
			const sig = `${e.key}|${e.at}`;
			if (seen.has(sig)) continue;
			seen.add(sig);
			entries.push(e);
		}
	}
	return { version: USAGE_LOG_VERSION, entries };
}

/** 近 12 周按月分桶裁剪：保留 at 所在月份 >= 截止月份，并丢掉明显未来的时间戳。 */
export function pruneUsageLog(
	log: UsageLog,
	nowMs: number = Date.now(),
	weeks: number = USAGE_KEEP_WEEKS,
): UsageLog {
	const cutoffMonth = new Date(nowMs - weeks * 7 * 86400000).toISOString().slice(0, 7);
	return {
		version: USAGE_LOG_VERSION,
		entries: log.entries.filter(
			(e) => e.at.slice(0, 7) >= cutoffMonth && Date.parse(e.at) <= nowMs + 86400000,
		),
	};
}

/** 近 N 周排行：次数降序，最近使用降序，key 兜底保证输出稳定。 */
export function rankUsage(
	log: UsageLog,
	weeks: number = USAGE_RANK_WEEKS,
	nowMs: number = Date.now(),
	limit: number = USAGE_RANK_LIMIT,
): UsageRank[] {
	const cutoff = nowMs - weeks * 7 * 86400000;
	const m = new Map<string, UsageRank>();
	for (const e of log.entries) {
		const ts = Date.parse(e.at);
		if (!Number.isFinite(ts) || ts < cutoff || ts > nowMs + 86400000) continue;
		const cur = m.get(e.key);
		if (cur) {
			cur.count++;
			if (e.at > cur.lastAt) cur.lastAt = e.at;
		} else {
			m.set(e.key, { key: e.key, kind: e.kind, count: 1, lastAt: e.at });
		}
	}
	return Array.from(m.values())
		.sort(
			(a, b) =>
				b.count - a.count ||
				(a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0) ||
				a.key.localeCompare(b.key),
		)
		.slice(0, limit);
}

/** 从未点过的入口：入参用 makeKey 生成的全量目录键。 */
export function unusedEntries(log: UsageLog, allKeys: string[]): string[] {
	const used = new Set(log.entries.map((e) => e.key));
	return Array.from(new Set(allKeys.filter((k) => k && !used.has(k))));
}

// ============================== Obsidian IO ==============================

/** manifest.dir 是绝对路径，adapter 可直接读写；缺失时才回落到 configDir 拼装。 */
export function usageLogPath(plugin: any): string {
	const dir = plugin?.manifest?.dir
		?? `${plugin?.app?.vault?.configDir ?? ".obsidian"}/plugins/${plugin?.manifest?.id ?? "vault-changelog"}`;
	return `${dir}/${USAGE_LOG_FILE}`;
}

export async function loadUsageLog(plugin: any): Promise<UsageLog> {
	try {
		const adapter = plugin?.app?.vault?.adapter;
		const path = usageLogPath(plugin);
		if (
			!adapter ||
			typeof adapter.exists !== "function" ||
			typeof adapter.read !== "function" ||
			!(await adapter.exists(path))
		) {
			return emptyUsageLog();
		}
		return normalizeUsageLog(JSON.parse(await adapter.read(path)));
	} catch (e) {
		swallow("usage-log:load", e);
		return emptyUsageLog();
	}
}

/**
 * 记录一次入口使用。可 fire-and-forget：内部吞错，绝不影响命令/视图本身。
 * read-modify-write 必须整段持锁，否则同帧多次点击会互相覆盖。
 */
export async function recordUsage(
	plugin: any,
	kind: UsageKind,
	id: string,
	nowMs: number = Date.now(),
): Promise<void> {
	const key = makeKey(kind, id);
	if (!key || key.endsWith(":")) return;
	const path = usageLogPath(plugin);
	try {
		await withFileWriteLock(path, async () => {
			const adapter = plugin?.app?.vault?.adapter;
			if (!adapter || typeof adapter.write !== "function") return;
			const cur = await loadUsageLog(plugin);
			const at = new Date(nowMs).toISOString();
			const next = pruneUsageLog(
				{ version: USAGE_LOG_VERSION, entries: [...cur.entries, { key, kind, at }] },
				nowMs,
			);
			await adapter.write(path, JSON.stringify(next));
		});
	} catch (e) {
		swallow("usage-log:record", e);
	}
}

type AnyFn = ((...args: any[]) => any) | undefined;

/**
 * 给 addCommand 的 spec 套一层埋点（不改 106 处调用点）。
 * checkCallback / editorCheckCallback 在命令面板渲染时会被以 checking=true 调用，
 * 那种调用不算「用过」，必须只在 checking=false（用户真执行）时记一次。
 */
export function trackCommandSpec<T extends Record<string, any>>(
	plugin: any,
	spec: T,
	record: (plugin: any, kind: UsageKind, id: string) => void = (p, k, i) => {
		void recordUsage(p, k, i);
	},
): T {
	const id = String(spec?.id ?? "").trim();
	if (!id) return spec;
	const wrap = (fn: AnyFn, isCheck: boolean): AnyFn => {
		if (!fn) return fn;
		return (...args: any[]) => {
			if (!isCheck || args[0] !== true) record(plugin, "cmd", id);
			return fn(...args);
		};
	};
	return {
		...spec,
		callback: wrap(spec.callback as AnyFn, false),
		checkCallback: wrap(spec.checkCallback as AnyFn, true),
		editorCallback: wrap(spec.editorCallback as AnyFn, false),
		editorCheckCallback: wrap(spec.editorCheckCallback as AnyFn, true),
	};
}

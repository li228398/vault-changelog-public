// 阅读明细 · 显式计时器（2026-11-18）
//
// 与 core/reading-session.ts 的分工：
//   - reading-session.ts = 后台**自动采集**，心跳落盘到独立 JSON，服务「阅读概况」统计，**绝不写 frontmatter**。
//   - 本模块 = 用户**显式控制**的计时器（开始/暂停/停止），只在「停止」时写**一条**结构化明细到
//     frontmatter 属性「阅读明细」，频率极低（一次会话一条），不会造成 mtime 风暴。
//
// 防呆（用户明确要求）：忘记暂停导致异常时长 → 空闲自动暂停（空闲段不计）、窗口隐藏/睡眠自动暂停、
// 单次封顶、低于阈值不记录。计时会话绑定「开始那刻的文档」，中途切文档不会记错文件。
//
// 全部为纯函数 + 纯状态机，零 Obsidian 依赖，可单测。

/** frontmatter 属性名（与项目既有中文字段风格一致：阅读状态 / 阅读进度 / 开始日期）。 */
export const READING_LOG_FIELD = "阅读明细";
/** 低于此秒数不写明细（防误点 / 闪开）。 */
export const MIN_LOG_SECS = 5;
/** 空闲自动暂停阈值：连续无输入超过此时长即暂停。 */
export const DEFAULT_TIMER_IDLE_MS = 5 * 60 * 1000;
/** 单次会话封顶：超过此时长强制暂停（防忘关产生离谱时长）。 */
export const DEFAULT_TIMER_MAX_MS = 2 * 60 * 60 * 1000;

export type TimerStatus = "idle" | "running" | "paused";

/** 计时器状态（放视图实例上，DOM 重建不丢）。 */
export interface ReadingTimerState {
	status: TimerStatus;
	/** 计时绑定的文档路径（开始那刻锁定）。 */
	path: string;
	/** 会话开始时刻（ms），用于生成明细日期。 */
	startMs: number;
	/** 已结算秒数（不含当前 running 段）。 */
	accumSecs: number;
	/** 当前 running 段起点（ms）。 */
	segmentStartMs: number;
	/** 最后一次用户输入时刻（ms），空闲检测用。 */
	lastActivityMs: number;
}

/** 一条阅读明细（写入 frontmatter 的结构）。 */
export interface ReadingLogEntry {
	/** 开始时刻 YYYY-MM-DD HH:mm。 */
	日期: string;
	/** 进度快照 0–100。 */
	进度: number;
	/** 本次有效时长（整秒）。 */
	时长秒: number;
}

/** 自动暂停判定结果。 */
export interface AutoPauseVerdict {
	pause: boolean;
	reason: string;
	/** true=把本次段截到「最后操作时刻」（空闲/睡眠段不计）；false=截到当前时刻。 */
	capAtLastActivity: boolean;
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** 初始（空闲）状态。 */
export function newTimerState(): ReadingTimerState {
	return { status: "idle", path: "", startMs: 0, accumSecs: 0, segmentStartMs: 0, lastActivityMs: 0 };
}

/** 当前累计时长（秒，可含小数）。running 时加上当前段。 */
export function elapsedSecs(st: ReadingTimerState, nowMs: number): number {
	if (st.status !== "running") return st.accumSecs;
	return st.accumSecs + Math.max(0, (nowMs - st.segmentStartMs) / 1000);
}

/** 实时时钟格式 HH:MM:SS（>=100 小时也能显示）。 */
export function formatClock(secs: number): string {
	const s = Math.max(0, Math.floor(secs));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return `${p2(h)}:${p2(m)}:${p2(s % 60)}`;
}

/** 明细里的时长文案：不足 1 分显示秒，否则「X分Y秒」。 */
export function formatEntryDuration(secs: number): string {
	const s = Math.max(0, Math.floor(secs));
	if (s < 60) return `${s} 秒`;
	return `${Math.floor(s / 60)} 分 ${p2(s % 60)} 秒`;
}

/** 开始时刻 → 明细日期串。 */
export function formatEntryDate(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 开始计时：锁定文档，从零起算。 */
export function startTimer(st: ReadingTimerState, path: string, nowMs: number): ReadingTimerState {
	return {
		status: "running",
		path,
		startMs: nowMs,
		accumSecs: 0,
		segmentStartMs: nowMs,
		lastActivityMs: nowMs,
	};
}

/**
 * 暂停并结算当前段。
 * @param capAtLastActivity true 时把段尾截到「最后操作时刻」——空闲/睡眠那段时间不计入。
 */
export function pauseTimer(st: ReadingTimerState, nowMs: number, capAtLastActivity = false): ReadingTimerState {
	if (st.status !== "running") return st;
	const end = capAtLastActivity ? Math.min(nowMs, st.lastActivityMs) : nowMs;
	const add = Math.max(0, (end - st.segmentStartMs) / 1000);
	return { ...st, status: "paused", accumSecs: st.accumSecs + add, segmentStartMs: 0 };
}

/** 继续计时：开新段。 */
export function resumeTimer(st: ReadingTimerState, nowMs: number): ReadingTimerState {
	if (st.status !== "paused") return st;
	return { ...st, status: "running", segmentStartMs: nowMs, lastActivityMs: nowMs };
}

/** 记录一次用户输入（刷新空闲检测锚点）。 */
export function noteActivity(st: ReadingTimerState, nowMs: number): ReadingTimerState {
	if (st.status !== "running") return st;
	return { ...st, lastActivityMs: nowMs };
}

/**
 * 停止并返回结算结果（状态重置为空闲）。
 * 返回 path/startMs 供调用方在 reset 前写入明细。
 */
export function stopTimer(
	st: ReadingTimerState,
	nowMs: number,
): { state: ReadingTimerState; secs: number; path: string; startMs: number } {
	const settled = pauseTimer(st, nowMs, false);
	return {
		state: newTimerState(),
		secs: Math.round(settled.accumSecs),
		path: settled.path,
		startMs: settled.startMs,
	};
}

/** 每秒检查是否需要自动暂停（空闲 / 单次封顶）。 */
export function autoPauseCheck(
	st: ReadingTimerState,
	nowMs: number,
	opts: { idleCapMs?: number; maxMs?: number } = {},
): AutoPauseVerdict | null {
	if (st.status !== "running") return null;
	const idleCap = opts.idleCapMs ?? DEFAULT_TIMER_IDLE_MS;
	const maxMs = opts.maxMs ?? DEFAULT_TIMER_MAX_MS;
	if (nowMs - st.segmentStartMs >= maxMs) {
		return { pause: true, reason: "单次超过 2 小时，已自动暂停（防止忘记暂停产生异常时长）", capAtLastActivity: false };
	}
	if (nowMs - st.lastActivityMs >= idleCap) {
		return { pause: true, reason: "检测到长时间无操作，已自动暂停（空闲时间不计入）", capAtLastActivity: true };
	}
	return null;
}

/** 明细日期格式 YYYY-MM-DD HH:mm（允许用户手改，坏格式逐条丢）。 */
const ENTRY_DATE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

/** 把 frontmatter 原始值守卫成明细数组（坏字段逐条丢，不整体作废）。 */
export function parseReadingLog(raw: unknown): ReadingLogEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: ReadingLogEntry[] = [];
	for (const it of raw) {
		if (!it || typeof it !== "object") continue;
		const o = it as Record<string, unknown>;
		if (typeof o["日期"] !== "string" || !ENTRY_DATE_RE.test(o["日期"])) continue;
		const secs =
			typeof o["时长秒"] === "number" && Number.isFinite(o["时长秒"]) && o["时长秒"] > 0
				? Math.round(o["时长秒"])
				: 0;
		if (secs <= 0) continue;
		const rawProgress = typeof o["进度"] === "number" && Number.isFinite(o["进度"]) ? o["进度"] : 0;
		out.push({ 日期: o["日期"], 进度: Math.min(100, Math.max(0, rawProgress)), 时长秒: secs });
	}
	return out;
}

/** 追加一条明细，超过上限丢弃最旧（防属性膨胀）。 */
export function appendReadingLog(entries: ReadingLogEntry[], entry: ReadingLogEntry, max = 200): ReadingLogEntry[] {
	return [...entries, entry].slice(-Math.max(1, max));
}

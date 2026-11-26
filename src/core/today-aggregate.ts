/**
 * 「今天」总入口 · 聚合纯逻辑（2026-11-18 初版 / 2026-11-20 增灵魂层）
 *
 * 用户诉求："三插件功能太多记不住、找不到指挥中心，需要画龙点睛、赋予灵魂"。
 * 2026-11-20 反馈："太简单了"——初版只是把信号分成四段清单，本质是个筛选器，
 * 不回答「此刻该干什么」，也不显示"今天已经发生了什么"。
 *
 * 因此本文件在四段清单之上补三层，缺一层就不像"灵魂"：
 *   ① 封面 cover  —— 今天是谁：日期 / 星期 / 时段 / 一句有人味的开场；
 *   ② 今日一题 focus —— 一个**判断**而非清单：如果今天只做一件事，做哪件 + 为什么是它；
 *   ③ 节奏 vitals —— 今天的体温：今日净字 / 今日阅读 / 连续写作天数（含与昨天对比）。
 *
 * 铁律（与项目既有口径一致）：
 *   - 不另造数据源：所有数字来自既有 changeSource / reading-session / 设置的窄投影；
 *   - 逾期优先、今日次之，与任务中心 due>其它 口径一致；
 *   - 判断必须可解释：focus.reason 要能说出"为什么是它"，否则就是又一个随手排序；
 *   - 纯函数：不读时钟、不碰 IO，hour / vitals 由取数层注入，可单测。
 */

export type TodayTaskKind = "todo" | "reading" | "capture" | "plan";
export type TodayLinkKind = "star" | "bookmark" | "waypoint";

/** 一天里的时段，决定问候语与语气（深夜不该催人干活）。 */
export type TodaySlot = "morning" | "afternoon" | "evening" | "night";

/** 一条待办类信号（来自 TaskItem 的窄投影）。 */
export interface TodayTaskInput {
	key: string;
	kind: TodayTaskKind;
	path: string;
	title: string;
	sub?: string;
	due?: string;
	overdue?: boolean;
	line?: number;
	/** 阅读计划：还差几本。 */
	remain?: number;
	/** 阅读计划：还剩几天（可为负）。 */
	remainDays?: number;
}

/** 一处变动（来自 FileChange 的窄投影）。 */
export interface TodayChangeInput {
	path: string;
	status: string;
	netWords?: number;
}

/** 一条跨插件联动（来自 PluginLinkItem 的窄投影）。 */
export interface TodayLinkInput {
	path: string;
	line: number;
	title: string;
	subtitle: string;
	kind: TodayLinkKind;
}

/** 今天的体温（取数层算好，纯逻辑层只负责兜底与拼句）。 */
export interface TodayVitals {
	/** 今日净字数（changes 求和；纯逻辑层自己也能算）。 */
	netWords: number;
	/** 今日改动文件数。 */
	changedFiles: number;
	/** 今日有效阅读秒数（0 = 未开启阅读会话或今天没读）。 */
	readingSecs: number;
	/** 今日读过的笔记篇数。 */
	readingNotes: number;
	/** 今日读完的笔记数。 */
	doneToday: number;
	/** 连续写作天数（0 = 未知/无数据，UI 应隐藏而不是显示 0 天）。 */
	streak: number;
	/** 历史最长连续天数。 */
	best: number;
	/** 昨日净字数；undefined = 没有昨天数据，不显示对比。 */
	prevNetWords?: number;
}

/** 某一天的净字数与变动处数（「近来」走势用）。 */
export interface TodayDayNet {
	/** YYYY-MM-DD */
	day: string;
	netWords: number;
	/** 当天变动处数（0 = 那天没动）。 */
	changes: number;
}

/** 原始输入（取数层产出）。 */
export interface TodayInput {
	tasks: TodayTaskInput[];
	changes: TodayChangeInput[];
	links: TodayLinkInput[];
	/** 今天 YYYY-MM-DD（用于判定 due===today）。 */
	today: string;
	/** 本地小时 0-23，决定问候与语气；缺省 9（上午）。 */
	hour?: number;
	/** 取数层补充的体征；缺省按 changes 现算，阅读/连续为 0（UI 自动隐藏）。 */
	vitals?: Partial<TodayVitals>;
	/** 近 28 天逐日净字（旧→新，含今天）；用于「近来」走势与前后对比。 */
	recent?: TodayDayNet[];
	/** 前 14 天净字合计（对比基线）；缺省 0 = 不显示百分比。 */
	prevNetTotal?: number;
	/** 全库 Markdown 篇数。 */
	vaultNotes?: number;
	/** 一年没动过的笔记数（陈旧池）。 */
	staleNotes?: number;
}

export type TodayEntryKind = TodayTaskKind | "change" | TodayLinkKind;

/** 收敛后的一条。 */
export interface TodayEntry {
	key: string;
	kind: TodayEntryKind;
	title: string;
	sub: string;
	path: string;
	line: number;
	/** 要紧标记：逾期 / 今日到期。 */
	urgent: boolean;
	/** 右侧小徽标文案（如 "逾期" "改动 +120" "星标"）。 */
	badge: string;
}

export interface TodaySection {
	id: "urgent" | "changes" | "links" | "later";
	label: string;
	icon: string;
	entries: TodayEntry[];
}

/** 今日一题的来源类型（决定理由措辞与落地方式）。 */
export type TodayFocusKind = "overdue" | "due" | "plan" | "capture" | "writing";

/** 今日一题：一个判断 + 判断依据 + 下一步。 */
export interface TodayFocus {
	entry: TodayEntry;
	kind: TodayFocusKind;
	/** 为什么是它（写给用户看的依据，必须具体）。 */
	reason: string;
	/** 主按钮文案。 */
	cta: string;
	/** 没有 path 可跳时，落到哪个视图（由渲染层调 activateView）。 */
	viewType?: string;
}

/** 封面：今天是谁。 */
export interface TodayCover {
	/** "11 月 20 日" */
	date: string;
	/** "星期五" */
	weekday: string;
	slot: TodaySlot;
	/** "晚上好" */
	greeting: string;
	/** 一句有人味的开场（不是数字罗列，数字在 vitals 里）。 */
	line: string;
}

/**
 * 「近来」：今天的第五层，把视角从"此刻"拉远到"这两周 + 整个库"。
 *
 * 为什么需要这一层：前四层（封面/一题/体温/清单）全是"今天"的，
 * 只能回答"我今天怎么样"，回答不了"我在一个什么样的库里、最近在往哪走"。
 * 这一层用一条 14 天走势 + 两行坐标补上纵深。
 */
export interface TodayRecent {
	/** 近 14 天逐日净字（旧→新，含今天）。 */
	days: TodayDayNet[];
	/** 近 14 天净字合计。 */
	total: number;
	/** 前 14 天净字合计（对比基线）。 */
	prevTotal: number;
	/** 近 14 天里有变动的天数。 */
	activeDays: number;
	/** 相对前 14 天的变化百分比；基线为 0 时 null（不显示）。 */
	deltaPct: number | null;
	/** 全库 Markdown 篇数；0 = 未知（UI 隐藏该数字）。 */
	noteCount: number;
	/** 一年没动过的笔记数。 */
	staleCount: number;
	/** 一句人话总结。 */
	line: string;
	/** 右侧小字（全库坐标）。 */
	sub: string;
}

export interface TodayResult {
	sections: TodaySection[];
	counts: { urgent: number; dueToday: number; changes: number; links: number };
	/** 封面（日期/时段/开场白）。 */
	cover: TodayCover;
	/** 今日一题（无值得做的事时为 null）。 */
	focus: TodayFocus | null;
	/** 候选队列：首个即今日一题，其余供「换一件」轮换。 */
	focusCandidates: TodayFocus[];
	/** 今天的体温。 */
	vitals: TodayVitals;
	/** 近来：14 天走势 + 全库坐标（取数失败时 null，UI 整层隐藏）。 */
	recent: TodayRecent | null;
	/** 是否真的什么都没有。 */
	empty: boolean;
}

export interface TodayCaps {
	perSection: number;
}

const DEFAULT_CAPS: TodayCaps = { perSection: 8 };

/** 视图类型常量（避免渲染层 import 大模块造成循环依赖）。 */
const BOOKSHELF_VIEW_TYPE = "vault-changelog-bookshelf";
const CAPTURE_INBOX_VIEW_TYPE = "vault-changelog-capture-inbox";

/** 日期只需 YYYY-MM-DD 前缀即可比较（容忍带时间）。 */
function day(s: string | undefined): string {
	return typeof s === "string" ? s.slice(0, 10) : "";
}

/** 两个 YYYY-MM-DD 相差天数（b - a）；任一非法返回 NaN。 */
export function dayDiff(a: string, b: string): number {
	const da = day(a);
	const db = day(b);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(da) || !/^\d{4}-\d{2}-\d{2}$/.test(db)) return NaN;
	const ta = new Date(`${da}T00:00:00`).getTime();
	const tb = new Date(`${db}T00:00:00`).getTime();
	if (!Number.isFinite(ta) || !Number.isFinite(tb)) return NaN;
	return Math.round((tb - ta) / 86_400_000);
}

/** 时段：5-11 早上 / 11-18 下午 / 18-23 晚上 / 其余 深夜。 */
export function slotOf(hour: number): TodaySlot {
	const h = Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.floor(hour))) : 9;
	if (h >= 5 && h < 11) return "morning";
	if (h >= 11 && h < 18) return "afternoon";
	if (h >= 18 && h < 23) return "evening";
	return "night";
}

const GREETING: Record<TodaySlot, string> = {
	morning: "早上好",
	afternoon: "下午好",
	evening: "晚上好",
	night: "夜深了",
};

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

/** "2026-11-20" → "11 月 20 日" / "星期五"；非法输入原样返回、星期留空。 */
export function coverDate(today: string): { date: string; weekday: string } {
	const d = day(today);
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
	if (!m) return { date: d || "今天", weekday: "" };
	const date = `${Number(m[2])} 月 ${Number(m[3])} 日`;
	const wd = new Date(`${d}T00:00:00`).getDay();
	return { date, weekday: Number.isFinite(wd) ? WEEKDAYS[wd] : "" };
}

/** 一条待办是否"要紧"：逾期或今天到期。 */
export function isUrgentTask(t: TodayTaskInput, today: string): boolean {
	return t.overdue === true || day(t.due) === day(today);
}

/** 待办排序：要紧在前（逾期又排在今日到期前），其次有日期的，再次按标题。 */
export function rankTasks(tasks: TodayTaskInput[], today: string): TodayTaskInput[] {
	const score = (t: TodayTaskInput): number => {
		if (t.overdue) return 0;
		if (day(t.due) === day(today)) return 1;
		if (day(t.due)) return 2;
		return 3;
	};
	return tasks.slice().sort((a, b) => score(a) - score(b) || (a.title || "").localeCompare(b.title || "", "zh"));
}

/** 变动排序：净字数绝对值大的在前（更能说明"今天动了什么"）。 */
export function rankChanges(changes: TodayChangeInput[]): TodayChangeInput[] {
	return changes
		.slice()
		.sort((a, b) => Math.abs(b.netWords ?? 0) - Math.abs(a.netWords ?? 0) || a.path.localeCompare(b.path, "zh"));
}

/** 按 key 去重（保留首次出现；取数层已排好优先级时首次即最优）。 */
export function dedupeBy<T>(items: T[], keyOf: (x: T) => string): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const it of items) {
		const k = keyOf(it);
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(it);
	}
	return out;
}

const TASK_KIND_LABEL: Record<TodayTaskKind, string> = {
	todo: "待办",
	reading: "阅读",
	capture: "待分流",
	plan: "计划",
};

const LINK_KIND_LABEL: Record<TodayLinkKind, string> = {
	star: "星标",
	bookmark: "收藏",
	waypoint: "路标",
};

const CHANGE_STATUS_LABEL: Record<string, string> = {
	added: "新增",
	modified: "修改",
	deleted: "删除",
	renamed: "改名",
};

function taskBadge(t: TodayTaskInput): string {
	if (t.overdue) return "逾期";
	if (day(t.due)) return "今天到期";
	if (t.kind === "todo") return TASK_KIND_LABEL.todo;
	if (t.kind === "plan") return "计划";
	return TASK_KIND_LABEL[t.kind];
}

function toEntry(t: TodayTaskInput, today: string): TodayEntry {
	return {
		key: `task:${t.key}`,
		kind: t.kind,
		title: t.title,
		sub: t.sub ?? (t.path ? t.path.split("/").pop() ?? t.path : ""),
		path: t.path,
		line: typeof t.line === "number" ? t.line : -1,
		urgent: isUrgentTask(t, today),
		badge: taskBadge(t),
	};
}

/** 逾期天数文案：有日期说天数，没日期说"一直挂着"。 */
function overdueReason(t: TodayTaskInput, today: string): string {
	const n = dayDiff(day(t.due), today);
	if (Number.isFinite(n) && n > 0) return `已逾期 ${n} 天，是压得最久的一件`;
	return "一直挂着没动，今天收掉它";
}

function planReason(t: TodayTaskInput): string {
	const remain = typeof t.remain === "number" ? t.remain : null;
	const days = typeof t.remainDays === "number" ? t.remainDays : null;
	if (days !== null && days < 0) return `计划已经超期 ${Math.abs(days)} 天${remain !== null ? `，还差 ${remain} 本` : ""}`;
	if (days !== null && remain !== null) return `只剩 ${days} 天，还差 ${remain} 本`;
	if (days !== null) return `只剩 ${days} 天`;
	return "阅读计划在催";
}

/**
 * 挑出「今日一题」候选队列（首个即今日一题）。
 *
 * 优先级可解释，且每一级的理由都能说给用户听：
 *   ① 逾期待办（越早到期越靠前）——它已经欠着了；
 *   ② 今天到期——今天不做就变成①；
 *   ③ 阅读计划临期——有终点线的事；
 *   ④ 收件箱待分流——堆着会越来越不想动；
 *   ⑤ 今日已有改动——今天已经在写了，趁热收尾（没有待办时才推）。
 * 都没有就返回空数组：今天没有一题，也是答案。
 */
export function pickFocus(
	tasks: TodayTaskInput[],
	changes: TodayChangeInput[],
	today: string,
): TodayFocus[] {
	const out: TodayFocus[] = [];
	const push = (f: TodayFocus) => {
		if (out.some((x) => x.entry.key === f.entry.key)) return;
		out.push(f);
	};

	const overdue = tasks
		.filter((t) => t.overdue === true)
		.sort((a, b) => {
			const da = day(a.due);
			const db = day(b.due);
			if (da && db) return da.localeCompare(db);
			if (da) return -1;
			if (db) return 1;
			return (a.title || "").localeCompare(b.title || "", "zh");
		});
	for (const t of overdue) {
		push({
			entry: toEntry(t, today),
			kind: "overdue",
			reason: t.kind === "plan" ? planReason(t) : overdueReason(t, today),
			cta: "现在去做",
			viewType: t.path ? undefined : t.kind === "plan" ? BOOKSHELF_VIEW_TYPE : undefined,
		});
	}

	const dueToday = tasks.filter((t) => t.overdue !== true && day(t.due) === day(today));
	for (const t of dueToday) {
		push({
			entry: toEntry(t, today),
			kind: "due",
			reason: t.kind === "plan" ? planReason(t) : "今天到期，做完就没有欠账",
			cta: "现在去做",
			viewType: t.path ? undefined : t.kind === "plan" ? BOOKSHELF_VIEW_TYPE : undefined,
		});
	}

	const plans = tasks.filter(
		(t) => t.kind === "plan" && t.overdue !== true && day(t.due) !== day(today),
	);
	for (const t of plans) {
		push({
			entry: toEntry(t, today),
			kind: "plan",
			reason: planReason(t),
			cta: "看计划",
			viewType: BOOKSHELF_VIEW_TYPE,
		});
	}

	const captures = tasks.filter((t) => t.kind === "capture");
	if (captures.length) {
		const n = captures.length;
		push({
			entry: toEntry(captures[0], today),
			kind: "capture",
			reason: n > 1 ? `收件箱还有 ${n} 篇没归位，先动三篇就轻了` : "收件箱有一篇等着归位",
			cta: "去归位",
			viewType: CAPTURE_INBOX_VIEW_TYPE,
		});
	}

	const top = rankChanges(changes)[0];
	if (top) {
		const w = top.netWords ?? 0;
		push({
			entry: {
				key: `change:${top.path}`,
				kind: "change",
				title: top.path.split("/").pop() || top.path,
				sub: top.path,
				path: top.path,
				line: -1,
				urgent: false,
				badge: `${CHANGE_STATUS_LABEL[top.status] ?? top.status}${w ? ` ${w > 0 ? "+" : ""}${w}` : ""}`,
			},
			kind: "writing",
			reason:
				w > 0
					? `今天已经写了 ${w} 字，这篇动得最多，趁热收个尾`
					: `今天动过这篇，趁热把它收干净`,
			cta: "继续写",
		});
	}

	return out;
}

/** 开场白：按时段 + 今天的状态说一句话（不罗列数字，数字交给 vitals）。 */
export function buildLine(
	slot: TodaySlot,
	focus: TodayFocus | null,
	counts: { urgent: number; dueToday: number; changes: number; links: number },
	vitals: TodayVitals,
	taskKinds: { plan: number; capture: number },
): string {
	const overdue = counts.urgent - counts.dueToday;
	const night = slot === "night";

	if (overdue > 0) {
		if (night) return `夜深了。还有 ${overdue} 件过期的事，挑最老的一件做完就睡。`;
		return `有 ${overdue} 件已经过期了。先挑最老的那件，其余的等它。`;
	}
	if (counts.dueToday > 0) {
		if (night) return `今天还有 ${counts.dueToday} 件到期。能收一件是一件。`;
		return `今天有 ${counts.dueToday} 件到期，做完就松了。`;
	}
	if (taskKinds.plan > 0) return "阅读计划在催，今天读几页就够。";
	if (taskKinds.capture > 0) {
		return `收件箱攒了 ${taskKinds.capture} 篇，先归位三篇就好。`;
	}
	if (vitals.netWords > 0) {
		if (night) return `今天写了 ${vitals.netWords} 字。可以收工了。`;
		return `今天已经写了 ${vitals.netWords} 字。要么继续，要么收工，都算数。`;
	}
	if (vitals.streak > 0) {
		return `今天还没动笔。连续 ${vitals.streak} 天，别断在今天。`;
	}
	if (night) return "夜深了。今天到这儿也算完整。";
	return focus ? "今天就做这一件。" : "今天空着。空着也是一种安排。";
}

function buildCover(input: TodayInput, focus: TodayFocus | null, counts: TodayResult["counts"], vitals: TodayVitals, kinds: { plan: number; capture: number }): TodayCover {
	const slot = slotOf(typeof input.hour === "number" ? input.hour : 9);
	const { date, weekday } = coverDate(input.today);
	return {
		date,
		weekday,
		slot,
		greeting: GREETING[slot],
		line: buildLine(slot, focus, counts, vitals, kinds),
	};
}

/** 千分位（纯逻辑层不引 UI 工具）。 */
function fmtNum(n: number): string {
	const v = Math.round(Math.abs(n));
	return v >= 1000 ? v.toLocaleString("zh-CN") : String(v);
}

/** 「近来」窗口：14 天。 */
export const RECENT_DAYS = 14;

/**
 * 造第五层「近来」：14 天走势 + 前后对比 + 全库坐标。
 *
 * 取数失败（input.recent 为空）时返回 null，渲染层整层不出现——
 * 宁可少一层，也不要摆一条全 0 的假走势。
 */
export function buildRecent(input: TodayInput, days = RECENT_DAYS): TodayRecent | null {
	const series = input.recent ?? [];
	if (!series.length) return null;
	const win = series.slice(-days);
	const total = win.reduce((s, d) => s + (d.netWords || 0), 0);
	const prevTotal = Math.max(0, input.prevNetTotal ?? 0);
	const activeDays = win.filter((d) => (d.changes || 0) > 0).length;
	const deltaPct = prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 100) : null;

	let line: string;
	if (total > 0) {
		const head = `近两周写了 ${fmtNum(total)} 字`;
		if (deltaPct === null) line = `${head}。`;
		else if (deltaPct >= 5) line = `${head}，比前两周多 ${deltaPct}%。`;
		else if (deltaPct <= -5) line = `${head}，比前两周少 ${-deltaPct}%。`;
		else line = `${head}，和前两周差不多。`;
	} else {
		line = "近两周没有明显改动。";
	}

	const parts: string[] = [`${activeDays}/${days} 天有改动`];
	const noteCount = Math.max(0, input.vaultNotes ?? 0);
	if (noteCount > 0) parts.push(`全库 ${fmtNum(noteCount)} 篇`);
	const staleCount = Math.max(0, input.staleNotes ?? 0);
	if (staleCount > 0) parts.push(`${fmtNum(staleCount)} 篇一年没动`);

	return {
		days: win,
		total,
		prevTotal,
		activeDays,
		deltaPct,
		noteCount,
		staleCount,
		line,
		sub: parts.join(" · "),
	};
}

/**
 * 聚合主函数：原始信号 → 封面 + 今日一题 + 体温 + 四段清单。
 * 纯函数：同样的输入必得同样的输出，不改入参。
 */
export function aggregateToday(input: TodayInput, caps: TodayCaps = DEFAULT_CAPS): TodayResult {
	const limit = Math.max(1, caps.perSection || DEFAULT_CAPS.perSection);
	const today = input.today;
	const tasks = dedupeBy(input.tasks ?? [], (t) => t.key || `${t.kind}#${t.path}#${t.title}`);
	const ranked = rankTasks(tasks, today);

	const changesAll = dedupeBy(rankChanges(input.changes ?? []), (c) => c.path);
	const changes = changesAll.slice(0, limit);
	const links = dedupeBy(input.links ?? [], (l) => `${l.kind}:${l.path}:${l.line}`).slice(0, limit);

	// ① 今日一题（首个即焦点）
	const focusCandidates = pickFocus(ranked, input.changes ?? [], today);
	const focus = focusCandidates[0] ?? null;
	const focusKey = focus?.entry.key;

	// ② 体温
	const netWords = changesAll.reduce((s, c) => s + (c.netWords ?? 0), 0);
	const v = input.vitals ?? {};
	const vitals: TodayVitals = {
		netWords,
		changedFiles: changesAll.length,
		readingSecs: Math.max(0, v.readingSecs ?? 0),
		readingNotes: Math.max(0, v.readingNotes ?? 0),
		doneToday: Math.max(0, v.doneToday ?? 0),
		streak: Math.max(0, v.streak ?? 0),
		best: Math.max(0, v.best ?? 0),
		prevNetWords: typeof v.prevNetWords === "number" ? v.prevNetWords : undefined,
	};

	// ③ 四段清单（焦点那条从清单里剔除，避免同一件事说两遍）
	const urgentAll = ranked.filter((t) => isUrgentTask(t, today));
	const urgentTasks = urgentAll
		.map((t) => toEntry(t, today))
		.filter((e) => e.key !== focusKey)
		.slice(0, limit);
	const laterTasks = ranked
		.filter((t) => !isUrgentTask(t, today))
		.map((t) => toEntry(t, today))
		.filter((e) => e.key !== focusKey)
		.slice(0, limit);
	const changeEntries = changes
		.map<TodayEntry>((c) => {
			const w = c.netWords ?? 0;
			return {
				key: `change:${c.path}`,
				kind: "change",
				title: c.path.split("/").pop() || c.path,
				sub: c.path,
				path: c.path,
				line: -1,
				urgent: false,
				badge: `${CHANGE_STATUS_LABEL[c.status] ?? c.status}${w ? ` ${w > 0 ? "+" : ""}${w}` : ""}`,
			};
		})
		.filter((e) => e.key !== focusKey);
	const linkEntries = links.map<TodayEntry>((l) => ({
		key: `link:${l.kind}:${l.path}:${l.line}`,
		kind: l.kind,
		title: l.title,
		sub: l.subtitle,
		path: l.path,
		line: typeof l.line === "number" ? l.line : -1,
		urgent: false,
		badge: LINK_KIND_LABEL[l.kind],
	}));

	const dueToday = ranked.filter((t) => t.overdue !== true && day(t.due) === day(today)).length;
	const counts = {
		urgent: urgentAll.length,
		dueToday,
		changes: changesAll.length,
		links: (input.links ?? []).length,
	};
	const kinds = {
		plan: ranked.filter((t) => t.kind === "plan").length,
		capture: ranked.filter((t) => t.kind === "capture").length,
	};

	const sections: TodaySection[] = [];
	if (urgentTasks.length)
		sections.push({ id: "urgent", label: "要紧 · 先做这些", icon: "flame", entries: urgentTasks });
	if (changeEntries.length)
		sections.push({ id: "changes", label: "今天动过", icon: "activity", entries: changeEntries });
	if (linkEntries.length)
		sections.push({ id: "links", label: "你在意的三插件收藏", icon: "star", entries: linkEntries });
	if (laterTasks.length)
		sections.push({ id: "later", label: "其它待办", icon: "list-checks", entries: laterTasks });

	return {
		sections,
		counts,
		cover: buildCover(input, focus, counts, vitals, kinds),
		focus,
		focusCandidates,
		vitals,
		recent: buildRecent(input),
		empty: sections.length === 0 && !focus,
	};
}

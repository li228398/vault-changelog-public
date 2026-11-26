/**
 * 卡片工作台 · 数据模型（P1 地基，纯函数、可测）。
 *
 * 设计（对应设计研究 v2 §3.3）：
 *  - 一切皆 **Source**：一个 Scope 决定"取哪些笔记"（全库/文件夹/标签/属性/工作轨迹…）。
 *  - 一切皆 **CardItem**：右侧卡片流永远是同一批卡片的视图变换（排序/分组）。
 *  - 范围与排序/分组彻底解耦 → 新增一个来源只需加一个 `matchesSource` 分支。
 *
 * 本模块**不碰 DOM / 不读盘**，只做数组变换，便于单测。
 */

/** 取数范围。 */
export type SourceKind = "all" | "folder" | "tag" | "property" | "usage" | "reading" | "task" | "recent";

/** 顶层文件夹前缀匹配：空值=不限；否则该文件夹本身或其子孙。 */
function folderPrefixMatch(folder: string, v?: string): boolean {
	if (!v) return true;
	return folder === v || folder.startsWith(v + "/");
}

/** 按顶层文件夹归组（分区叶子用，按篇数降序）。 */
export function topFolderGroups(items: CardItem[]): Array<{ label: string; value: string; count: number }> {
	const m = new Map<string, number>();
	for (const it of items) {
		const top = it.folder ? it.folder.split("/")[0] : "";
		m.set(top, (m.get(top) ?? 0) + 1);
	}
	return [...m.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([value, count]) => ({ label: value || "库根", value, count }));
}

import type { ReadingStatus } from "../reading-status";

/**
 * 「在读」按开始日期分组的纯函数（**固定三层：年 → 月 → 日**）。
 *
 * 为什么不用「自适应」（全部集中在同一年时省掉年层）：用户 2026-10-13 截图反馈，
 * 自适应在数据集中在同一年时会把层级拍平（月和日混在一列），「展开显得很乱」；
 * 要的是高亮块缓存目录那种 `2026 / 06 / 12` 的年年月月日日树。故固定三层。
 * 没有「开始日期」的（旧数据）归到「未标日期」。
 */
export function readingDateBuckets(
	items: CardItem[],
): Array<{ key: string; label: string; items: CardItem[] }> {
	const byDate = new Map<string, CardItem[]>();
	for (const it of items) {
		const k = it.startDate || "__none__";
		const arr = byDate.get(k);
		if (arr) arr.push(it);
		else byDate.set(k, [it]);
	}
	const dated = [...byDate.entries()].filter(([k]) => k !== "__none__");
	const undated = byDate.get("__none__") ?? [];

	const byDay = new Map<string, CardItem[]>();
	const byMonth = new Map<string, CardItem[]>();
	const byYear = new Map<string, CardItem[]>();
	for (const [k, list] of dated) {
		const y = k.slice(0, 4);
		const m = k.slice(0, 7);
		(byYear.get(y) ?? byYear.set(y, []).get(y)!).push(...list);
		(byMonth.get(m) ?? byMonth.set(m, []).get(m)!).push(...list);
		(byDay.get(k) ?? byDay.set(k, []).get(k)!).push(...list);
	}
	const out: Array<{ key: string; label: string; items: CardItem[] }> = [];
	const push = (key: string, label: string, list: CardItem[]) => {
		if (list.length > 0) out.push({ key, label, items: list });
	};
	const desc = <T,>(m: Map<string, T>) => [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
	for (const [y, list] of desc(byYear)) {
		push(`y:${y}`, `${y}年`, list);
		for (const [m, mlist] of desc(byMonth).filter(([mk]) => mk.startsWith(y))) {
			push(`m:${m}`, `${Number(m.slice(5, 7))}月`, mlist);
			for (const [dk, dlist] of desc(byDay).filter(([d]) => d.startsWith(m))) {
				push(`d:${dk}`, `${Number(dk.slice(8, 10))}日`, dlist);
			}
		}
	}
	if (undated.length > 0) push("__none__", "未标日期", undated);
	return out;
}

/**
 * 「文件」分区按创建时间分成年 / 月 / 日三层（VC-12）。
 * 与 readingDateBuckets 分开：那边读 startDate frontmatter，这里读文件系统 ctime，
 * 没有创建时间才回退 mtime。只做分组，不额外读盘、不造逐文件净变动数据。
 */
export function fileDateBuckets(
	items: CardItem[],
): Array<{ key: string; label: string; items: CardItem[] }> {
	const byDate = new Map<string, CardItem[]>();
	const undated: CardItem[] = [];
	const p = (n: number): string => String(n).padStart(2, "0");
	for (const it of items) {
		const ts = it.ctime || it.mtime || 0;
		if (!ts || !Number.isFinite(ts)) {
			undated.push(it);
			continue;
		}
		const d = new Date(ts);
		const k = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
		const arr = byDate.get(k);
		if (arr) arr.push(it);
		else byDate.set(k, [it]);
	}
	const byDay = new Map<string, CardItem[]>();
	const byMonth = new Map<string, CardItem[]>();
	const byYear = new Map<string, CardItem[]>();
	for (const [k, list] of byDate) {
		const y = k.slice(0, 4);
		const m = k.slice(0, 7);
		(byYear.get(y) ?? byYear.set(y, []).get(y)!).push(...list);
		(byMonth.get(m) ?? byMonth.set(m, []).get(m)!).push(...list);
		(byDay.get(k) ?? byDay.set(k, []).get(k)!).push(...list);
	}
	const out: Array<{ key: string; label: string; items: CardItem[] }> = [];
	const push = (key: string, label: string, list: CardItem[]) => {
		if (list.length > 0) out.push({ key, label, items: list });
	};
	const desc = <T,>(m: Map<string, T>) => [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
	for (const [y, list] of desc(byYear)) {
		push(`y:${y}`, `${y}年`, list);
		for (const [m, mlist] of desc(byMonth).filter(([mk]) => mk.startsWith(y))) {
			push(`m:${m}`, `${Number(m.slice(5, 7))}月`, mlist);
			for (const [dk, dlist] of desc(byDay).filter(([d]) => d.startsWith(m))) {
				push(`d:${dk}`, `${Number(dk.slice(8, 10))}日`, dlist);
			}
		}
	}
	if (undated.length > 0) push("__none__", "未标日期", undated);
	return out;
}

export interface CardSource {
	kind: SourceKind;
	/** folder=路径；tag=标签名；property="名=值"（缺值=按名存在）；usage=today|recent|frequent|idle|any */
	value?: string;
	/** folder=含子文件夹；tag=含子标签 */
	includeSubs?: boolean;
}

export type SortField = "mtime" | "ctime" | "name" | "refs" | "usage";
export type SortDir = "asc" | "desc";
export type GroupDim =
	| "none"
	| "folder"
	| "tag"
	| "read"
	| "incomplete"
	| "task"
	/** 字数档（2026-11-05）：3 千 / 1 万 / 2 万 / 5 万 / 10 万 五个阈值 */
	| "words"
	/** 创建日期（2026-11-05）：近 30 天按天分组，更早合并一组 */
	| "ctime"
	| "source";

/** 卡片视图的一条记录（由 FileRecord + 标签 + 未完成 + 用量组装而成）。 */
export interface CardItem {
	path: string;
	title: string;
	/** 父文件夹路径，库根为 "" */
	folder: string;
	mtime: number;
	ctime: number;
	/** 正文真字数（导航文件夹行的「字数」字段；此前只在局部变量里用于算未完成，未入 item） */
	words: number;
	/**
	 * 阅读状态三态。`read` 是它的派生（`=== "已读"`）——**不能只用布尔**：
	 * 布尔下「未读 / 在读 / 未设置」三者无法区分，而「在读」分区正需要它。
	 */
	readingStatus: ReadingStatus;
	/** 已读？保留布尔是为兼容既有排序/分组/测试，等价于 readingStatus === "已读」。 */
	read: boolean;
	/** 「开始日期」frontmatter（YYYY-MM-DD），无则空串。驱动「在读」分区的年月日分组。 */
	startDate: string;
	/** 「计划日期」frontmatter（YYYY-MM-DD），无则空串。 */
	planDate: string;
	/** 是否超期：在读 且 今天 > 计划日期（纯派生，见 reading-status.isOverdue）。 */
	overdue: boolean;
	/** 未完成进度百分比 0..100；-1 = 不参与该口径（被排除 / 已达标） */
	incompletePct: number;
	/** 任务：总项数 / 未勾选数（无任务为 0） */
	taskTotal: number;
	taskOpen: number;
	tags: string[];
	/** 被引次数（反链数） */
	refs: number;
	/** 属性名 → 值列表（frontmatter，已规范化为字符串数组） */
	props: Record<string, string[]>;
	/** 用量：累计 / 最近打开 / 今日 */
	usageCount: number;
	usageLast: number;
	usageToday: number;
	/**
	 * 三插件联动条目专用：文件内 0 基行号（-1 = 不知道）。
	 * 普通卡片没有该字段；打开时用它把光标落到具体行（见 card-workspace-view.openCard）。
	 */
	line?: number;
	/** 三插件联动条目专用：摘要（不读盘，直接用对方数据里的文本）。 */
	excerpt?: string;
	/** 三插件联动条目专用：来源（star/bookmark/waypoint），卡片上显示来源徽标。 */
	linkKind?: "star" | "bookmark" | "waypoint";
}

export interface CardGroup {
	key: string;
	items: CardItem[];
}

/** 用量判定阈值（与文件树痕迹口径保持一致）。 */
export const USAGE_FREQ_MIN = 10;
export const USAGE_IDLE_DAYS = 30;
export const USAGE_RECENT_DAYS = 7;
/** 「本周新建」窗口：最近 7 天内创建的笔记（与「近 7 天读过」互补：读 vs 写）。 */
export const USAGE_CREATED_DAYS = 7;

/**
 * 归一化「文件夹路径」为库内相对路径：库根统一成 `""`。
 *
 * 坑（2026-10-12）：Obsidian 里**库根 TFolder 的 `path` 是 `"/"`，不是空串**，
 * 所以 `f.parent?.path ?? ""` 拿到的可能是 `"/"`。若直接拿去建文件夹树，
 * `"/".split("/")` → `["", ""]` → 会造出**标签为空**的假节点，
 * 导航栏顶部因此出现一片空白；而且那两个隐形行语义还是错的：
 * `""` 被 `matchesSource` 判为「库根=全部」，`"/"` 只匹配库根那几篇。
 * 同类约定见 `capture-triage.ts` 的 `if (!p || p === "/") continue`。
 */
export function normFolderPath(p: string): string {
	return p
		.split("/")
		.filter(Boolean)
		.join("/");
}

const DAY = 86_400_000;

/**
 * 「折叠全部」时要**保留不折**的 key：当前选中项的祖先链 + 它所在的分区。
 *
 * 为什么需要：折叠全部时若把选中项一起折进去，用户就看不到自己在哪，
 * 会以为视图坏了（参考插件也踩过，专门有「因 X 隐藏，请先恢复父项」的提示）。
 */
export function collapseKeepKeys(active: CardSource): Set<string> {
	const keep = new Set<string>();
	if (active.kind === "folder" || active.kind === "tag") {
		const parts = (active.value ?? "").split("/");
		for (let i = 1; i < parts.length; i++) {
			keep.add(`${active.kind}:${parts.slice(0, i).join("/")}`);
		}
		keep.add(active.kind); // 所在分区不能折
	}
	if (active.kind === "property") {
		// 属性树只有一层（属性名 → 值）：保留分区 + 该属性名节点。
		keep.add("property");
		const v = active.value ?? "";
		const name = v.includes("=") ? v.slice(0, v.indexOf("=")) : v;
		if (name) keep.add(`property:${name}`);
	}
	if (active.kind === "reading") {
		// 在读的年/月桶也能折（键 `reading:<桶key>`）：保留分区 + 选中桶的祖先链，
		// 否则「折叠全部」会把用户当前选中的那一天一起折进去。
		keep.add("reading");
		const v = active.value ?? "";
		if (v.startsWith("m:")) keep.add(`reading:y:${v.slice(2, 6)}`);
		else if (v.startsWith("d:")) {
			keep.add(`reading:y:${v.slice(2, 6)}`);
			keep.add(`reading:m:${v.slice(2, 9)}`);
		}
	}
	return keep;
}

/** 从标签/属性值里去掉前导 `#` 并 trim。 */
function normTag(t: string): string {
	return String(t).replace(/^#/, "").trim();
}

/**
 * 带某标签的笔记路径（`includeSubs` = 连子标签一起）。
 *
 * 精确口径是**完全相等**；含子孙只认 `tag/` 前缀 —— 不能写成 `startsWith(tag)`，
 * 否则 `#项目` 会误抓 `#项目二期`。标签两边都先归一（去 `#`），
 * 因为 frontmatter 里可能带 `#`、正文内联的一定带。
 */
export function itemPathsForTag(items: CardItem[], tag: string, includeSubs: boolean): string[] {
	const want = normTag(tag);
	if (!want) return [];
	const prefix = want + "/";
	const out: string[] = [];
	for (const it of items) {
		const hit = it.tags.some((t) => {
			const n = normTag(t);
			return n === want || (includeSubs && n.startsWith(prefix));
		});
		if (hit) out.push(it.path);
	}
	return out;
}

/**
 * 「已选内容」涉及的导航祖先键（文件夹链 / 标签链 + 所属分区键）。
 *
 * 用途：选中几篇笔记后，把这些键从折叠集合里删掉 → 导航自动展开到它们所在的位置，
 * 用户不用自己一层层点开去找 ✓N 在哪。键格式与折叠键一致：`folder:a/b`、`tag:x/y`，
 * 外加分区键 `folder` / `tag`（分区本身不展开，子节点展开了也看不见）。
 */
export function selectionNavKeys(items: CardItem[], selected: Set<string>): string[] {
	const keys = new Set<string>();
	for (const it of items) {
		if (!selected.has(it.path)) continue;
		const parts = (it.folder || "").split("/").filter(Boolean);
		for (let i = 1; i <= parts.length; i++) keys.add(`folder:${parts.slice(0, i).join("/")}`);
		for (const t of it.tags) {
			const tp = String(t).replace(/^#/, "").split("/").filter(Boolean);
			for (let i = 1; i <= tp.length; i++) keys.add(`tag:${tp.slice(0, i).join("/")}`);
		}
	}
	if (keys.size === 0) return [];
	for (const k of [...keys]) keys.add(k.startsWith("folder:") ? "folder" : "tag");
	return [...keys];
}

/**
 * 标签子树的篇数：父标签 = 自身 + 所有子孙（同一篇里重复/父子标签**只算一次**）。
 *
 * 为什么需要：导航里的标签父节点原来只显示「直接命中」的篇数，
 * 于是 `#项目` 下面全是 `#项目/xxx` 时父节点显示 0，用户读成"空的"。
 * 文件夹那边早就是子树口径，这里把标签对齐。
 */
export function tagSubtreeCounts(items: CardItem[]): Map<string, number> {
	const m = new Map<string, number>();
	for (const it of items) {
		const seen = new Set<string>();
		for (const raw of it.tags) {
			const t = normTag(raw);
			if (!t) continue;
			const parts = t.split("/");
			for (let i = 1; i <= parts.length; i++) {
				const p = parts.slice(0, i).join("/");
				if (seen.has(p)) continue;
				seen.add(p);
				m.set(p, (m.get(p) ?? 0) + 1);
			}
		}
	}
	return m;
}

/** 带「某属性 = 某值」的笔记路径（列表属性只要含该元素就算）。 */
export function itemPathsForPropValue(items: CardItem[], name: string, value: string): string[] {
	const key = String(name ?? "").trim();
	if (!key) return [];
	const want = String(value ?? "");
	const out: string[] = [];
	for (const it of items) {
		const vs = it.props[key];
		if (vs && vs.includes(want)) out.push(it.path);
	}
	return out;
}

/**
 * 属性值的展示顺序。
 *
 * 全数字（评分 1/2/3/10）→ **按数值升序**：按篇数排会得到 3、1、2 这种"乱的"，
 * 而用户看评分就是当刻度看的（2026-10-23 用户明确要求「评分展示 1 2 3」）。
 * 其余情况保守：篇数降序 → 名称降序（与原行为一致）。
 */
export function sortPropValues(entries: Array<[string, number]>): Array<[string, number]> {
	const allNumeric =
		entries.length > 0 &&
		entries.every(([v]) => v.trim() !== "" && Number.isFinite(Number(v)));
	if (allNumeric) return [...entries].sort((a, b) => Number(a[0]) - Number(b[0]));
	return [...entries].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"));
}

/** 带某属性的笔记路径（值为空数组视为没有该属性）。 */
export function itemPathsForProp(items: CardItem[], name: string): string[] {
	const key = String(name ?? "").trim();
	if (!key) return [];
	const out: string[] = [];
	for (const it of items) {
		const vs = it.props[key];
		if (vs && vs.length > 0) out.push(it.path);
	}
	return out;
}

/** 某条卡片是否落在给定范围内。`now` 用于用量口径判定（可注入便于测试）。 */
export function matchesSource(item: CardItem, src: CardSource, now = Date.now()): boolean {
	switch (src.kind) {
		case "all":
			return true;
		case "folder": {
			const v = src.value ?? "";
			if (v === "") return true; // 库根=全部
			return src.includeSubs
				? item.folder === v || item.folder.startsWith(v + "/")
				: item.folder === v;
		}
		case "tag": {
			const v = normTag(src.value ?? "");
			if (!v) return true;
			return item.tags.some((t) => t === v || (src.includeSubs && t.startsWith(v + "/")));
		}
		case "property": {
			const raw = src.value ?? "";
			if (!raw) return true;
			const eq = raw.indexOf("=");
			const name = (eq < 0 ? raw : raw.slice(0, eq)).trim();
			const val = eq < 0 ? "" : raw.slice(eq + 1).trim();
			const vs = item.props[name];
			if (!vs || vs.length === 0) return false;
			return val === "" ? true : vs.some((x) => x === val);
		}
		case "usage": {
			switch (src.value) {
				case "today":
					return item.usageToday > 0;
				case "recent":
					return item.usageLast > 0 && now - item.usageLast <= USAGE_RECENT_DAYS * DAY;
				case "frequent":
					return item.usageCount >= USAGE_FREQ_MIN;
				case "idle":
					return item.usageCount > 0 && now - item.usageLast >= USAGE_IDLE_DAYS * DAY;
				case "created-week":
					return item.ctime > 0 && now - item.ctime <= USAGE_CREATED_DAYS * DAY;
				default:
					return item.usageCount > 0;
			}
		}
		case "reading": {
			// 在读（三态）。value：空=全部在读；"overdue"=超期；
			// 其余是 readingDateBuckets 产生的日期桶 key（y:/m:/d: 前缀或裸 YYYY-MM-DD）。
			if (item.readingStatus !== "在读") return false;
			const v = src.value ?? "";
			if (v === "" || v === "all") return true;
			if (v === "overdue") return item.overdue;
			if (!item.startDate) return false;
			if (v.startsWith("y:")) return item.startDate.startsWith(v.slice(2));
			if (v.startsWith("m:")) return item.startDate.startsWith(v.slice(2));
			if (v.startsWith("d:")) return item.startDate === v.slice(2);
			return item.startDate === v;
		}
		case "task":
			// 有未完成任务的笔记；value=顶层文件夹（空=不限）
			return item.taskOpen > 0 && folderPrefixMatch(item.folder, src.value);
		case "recent":
			// 最近编辑（看写），与「工作轨迹」的最近读过（看读）互补
			return item.mtime > 0 && now - item.mtime <= USAGE_RECENT_DAYS * DAY && folderPrefixMatch(item.folder, src.value);
	}
}

/** 过滤出落在范围内的卡片。 */
export function filterBySource(items: CardItem[], src: CardSource, now = Date.now()): CardItem[] {
	return items.filter((it) => matchesSource(it, src, now));
}

/** 排序（不改原数组）。`name` 走中文 localeCompare；其余按数值。 */
export function sortCards(items: CardItem[], field: SortField, dir: SortDir = "desc"): CardItem[] {
	const mul = dir === "asc" ? 1 : -1;
	const num = (it: CardItem): number => {
		switch (field) {
			case "ctime":
				return it.ctime;
			case "refs":
				return it.refs;
			case "usage":
				return it.usageCount;
			case "mtime":
			default:
				return it.mtime;
		}
	};
	return [...items].sort((a, b) => {
		if (field === "name") return a.title.localeCompare(b.title, "zh") * mul;
		const d = num(a) - num(b);
		// 同值时用路径稳定兜底，避免渲染顺序抖动
		return d !== 0 ? d * mul : a.path.localeCompare(b.path, "zh");
	});
}

/**
 * 字数档（2026-11-05 用户要求）：3 千 / 1 万 / 2 万 / 5 万 / 10 万 五个阈值 → 六档。
 * 口径是「下限含、上限不含」：正好 3000 字落「3 千 – 1 万」，不会两档都算或都不算。
 */
export const WORD_BANDS: Array<{ label: string; min: number }> = [
	{ label: "3 千字内", min: 0 },
	{ label: "3 千 – 1 万", min: 3000 },
	{ label: "1 万 – 2 万", min: 10000 },
	{ label: "2 万 – 5 万", min: 20000 },
	{ label: "5 万 – 10 万", min: 50000 },
	{ label: "10 万字以上", min: 100000 },
];

/** 字数 → 档位标签（档位是闭区间左端判定，超出最后一档归「10 万字以上」）。 */
export function wordBandLabel(words: number): string {
	let label = WORD_BANDS[0].label;
	for (const b of WORD_BANDS) if (words >= b.min) label = b.label;
	return label;
}

/** 创建时间 → 日期分组键：近 30 天按天；更早合并；没有创建时间单独一档。 */
export function createdDayKey(ts: number, now = Date.now()): string {
	if (!ts) return "未知";
	if (now - ts > 30 * 24 * 3600 * 1000) return "更早（30 天前）";
	const d = new Date(ts);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 分组（不改原数组；组按首次出现顺序）。 */
/**
 * 分组。`dim === "source"`（「按来源」）是**已选清单专用**：键由调用方给的
 * `sourceOf` 现算（每张卡「在哪选的」，只上溯一级），core 不认识"已选"概念，
 * 所以必须外部注入——这样 core 仍是纯函数、可单测。
 */
export function groupCards(
	items: CardItem[],
	dim: GroupDim,
	sourceOf?: (it: CardItem) => string,
): CardGroup[] {
	if (dim === "none") return [{ key: "", items }];
	const map = new Map<string, CardItem[]>();
	for (const it of items) {
		const key = dim === "source" ? sourceOf?.(it) ?? groupKey(it, "source") : groupKey(it, dim);
		const arr = map.get(key);
		if (arr) arr.push(it);
		else map.set(key, [it]);
	}
	const groups = [...map.entries()].map(([key, groupItems]) => ({ key, items: groupItems }));
	// 「按来源」：篇数多的组在前，同量按名称——先看到"主要从哪摘的"
	if (dim === "source") {
		groups.sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key, "zh"));
	} else if (dim === "words") {
		// 字数档必须按阈值从小到大，不能按首次出现（否则"10 万字以上"可能排最前）
		const idx = (k: string): number => WORD_BANDS.findIndex((b) => b.label === k);
		groups.sort((a, b) => idx(a.key) - idx(b.key));
	} else if (dim === "ctime") {
		// 日期新 → 旧；「更早」垫底、「未知」最后
		const rank = (k: string): number => (k === "未知" ? 0 : k === "更早（30 天前）" ? 1 : 2);
		groups.sort((a, b) => rank(b.key) - rank(a.key) || b.key.localeCompare(a.key));
	}
	return groups;
}

function groupKey(it: CardItem, dim: GroupDim): string {
	switch (dim) {
		case "folder":
			return it.folder || "库根";
		case "tag":
			return it.tags[0] ?? "无标签";
		case "read":
			return it.read ? "已读" : "未读";
		case "incomplete":
			if (it.incompletePct < 0) return "不参与";
			return it.incompletePct >= 100 ? "已完成" : "未完成";
		case "task":
			if (it.taskTotal === 0) return "无任务";
			return it.taskOpen === 0 ? "全部完成" : "有未完成";
		case "words":
			return wordBandLabel(it.words);
		case "ctime":
			return createdDayKey(it.ctime);
		case "source":
			// 实际键由 sourceOf 注入；这里只在没注入时兜底（按父文件夹一级）
			return it.folder ? it.folder.split("/")[0] : "库根";
		default:
			return "全部";
	}
}

import { swallow } from './/swallow'

/**
 * 三插件联动（**只读**）——从另外两个插件的数据文件里取数，汇成统一的「联动条目」，
 * 供卡片工作台的「三插件联动」分区使用。
 *
 * 三个来源：
 *  1. **星标高亮块**（高亮块插件 `obsidian-highlight-blocks`）：
 *     星标在 `dynamic-data.json` 的 `blocks[id].isStar`；块本体（路径/行号/标题/正文）
 *     在 `block-store/f_*.json` 分片（旧版单文件 `blocks-cache.json`）。两处合起来才完整。
 *  2. **收藏大纲**（大纲插件 `heading-duplicate-detector`）：`heading-bookmarks.json`
 *     的 `root.children` 树（bookmark 节点带 filePath/level/line；group 是分组）。
 *  3. **阅读路标**（大纲插件）：**没有独立数据文件**，权威源是笔记正文里的标记行
 *     （可见 `> 🧭 10-10 14:32 自己的话` / 隐藏 `%%hw:2026-10-10 14:32 自己的话%%`），
 *     所以只能扫正文——行格式在此**复刻**自大纲插件 `reading-waypoint.ts`
 *     （两个插件是独立 git 仓库，不能 import 对方源码；改格式时两边同步）。
 *
 * 安全铁律：本模块**只读**对方文件，绝不触发对方的写盘（不调用对方任何 API），
 * 也不在对方目录留任何东西。
 */

/** 联动条目来源。 */
export type PluginLinkKind = "star" | "bookmark" | "waypoint";

/**
 * 让出主线程一拍。批量读盘（几百个分片 / 全库正文）时必须定期调用：
 * 密集的 await 链长时间不返回事件循环，会把 UI 拖到"假死"
 * （用户 2026-10-14：打开工作台像死机）。用全局 setTimeout（Obsidian 与
 * node 测试环境都有），不依赖 window。
 */
function yieldToUi(): Promise<void> {
	return new Promise((r) => setTimeout(r, 0));
}

/** 一条联动条目（统一成可入卡片流的形态）。 */
export interface PluginLinkItem {
	/** 文件路径（库内相对路径）。 */
	path: string;
	/** 0 基行号；-1 = 不知道（打开时落文件首行）。 */
	line: number;
	/** 显示标题。 */
	title: string;
	/** 副标题（所属插件 + 原始信息，如分组名）。 */
	subtitle: string;
	/** 摘要（高亮块正文 / 收藏备注 / 路标自己的话）。 */
	excerpt: string;
	kind: PluginLinkKind;
}

/** 来源展示名（卡片徽标 / 分区行共用）。 */
export const PLUGIN_LINK_LABEL: Record<PluginLinkKind, string> = {
	star: "星标高亮块",
	bookmark: "收藏大纲",
	waypoint: "阅读路标",
};

export const HIGHLIGHT_PLUGIN_ID = "obsidian-highlight-blocks";
export const OUTLINE_PLUGIN_ID = "heading-duplicate-detector";

/** VC-R8：统一的「插件已启用」判定（唯一权威）。
 * 用 plugins[id]（活跃实例）而非 manifests[id]（仅安装）——「已装未启用」必须当未启用来处理，
 * 否则中枢显示「去安装」、卡片工作台却显示「点我加载」，同一插件两种说法。 */
export function isPluginEnabled(app: any, id: string): boolean {
	return !!(app as any)?.plugins?.plugins?.[id];
}

/** 取插件私有目录：优先 `app.plugins.manifests[id].dir`（移动端/自定义配置目录下也准），退回默认路径。 */
export function pluginDir(
	app: {
		vault: { configDir: string };
		plugins?: { manifests?: Record<string, { dir?: string }> };
	},
	id: string,
): string {
	const dir = app.plugins?.manifests?.[id]?.dir;
	if (dir) return dir.replace(/\/+$/, "");
	return `${app.vault.configDir || ".obsidian"}/plugins/${id}`;
}

// ── 阅读路标：正文行解析（复刻自大纲插件 reading-waypoint.ts，纯函数可单测） ──

const VISIBLE_PREFIX = "> 🧭";
const HIDDEN_PREFIX = "%%hw:";
const HIDDEN_SUFFIX = "%%";

/** `MM-DD HH:mm` 或 `YYYY-MM-DD HH:mm`（秒可选），后面可跟「自己的话」。 */
const STAMP_AND_TEXT_RE =
	/^(\d{4}-\d{2}-\d{2}|\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?(?:\s+([\s\S]*))?$/;

function parseStamp(datePart: string, hm: string, sec: string | undefined, fallbackYear: number): number | null {
	let y: number;
	let mo: number;
	let d: number;
	if (/^\d{4}-/.test(datePart)) {
		const p = datePart.split("-");
		y = Number(p[0]);
		mo = Number(p[1]);
		d = Number(p[2]);
	} else {
		const p = datePart.split("-");
		y = fallbackYear;
		mo = Number(p[0]);
		d = Number(p[1]);
	}
	const [hh, mm] = hm.split(":").map(Number);
	if (![y, mo, d, hh, mm].every(Number.isFinite)) return null;
	const v = new Date(y, mo - 1, d, hh, mm, sec ? Number(sec) : 0, 0).getTime();
	return Number.isFinite(v) ? v : null;
}

/** 解析一行路标；不是路标行返回 null。 */
export function parseWaypointLine(
	line: string,
	fallbackYear: number = new Date().getFullYear(),
): { ts: number | null; text: string } | null {
	const s = line.trim();
	if (s.startsWith(HIDDEN_PREFIX) && s.endsWith(HIDDEN_SUFFIX)) {
		const inner = s.slice(HIDDEN_PREFIX.length, s.length - HIDDEN_SUFFIX.length).trim();
		return splitStampAndText(inner, fallbackYear);
	}
	if (s.startsWith(VISIBLE_PREFIX)) {
		return splitStampAndText(s.slice(VISIBLE_PREFIX.length).trim(), fallbackYear);
	}
	return null;
}

function splitStampAndText(rest: string, fallbackYear: number): { ts: number | null; text: string } {
	const m = STAMP_AND_TEXT_RE.exec(rest);
	if (!m) return { ts: null, text: rest.trim() };
	return { ts: parseStamp(m[1], m[2], m[3], fallbackYear), text: (m[4] ?? "").trim() };
}

/** 扫描一个文件的全部路标（按行号升序）。 */
export function scanWaypoints(
	lines: string[],
	filePath: string,
	fallbackYear: number = new Date().getFullYear(),
): Array<{ filePath: string; line: number; ts: number | null; text: string }> {
	const out: Array<{ filePath: string; line: number; ts: number | null; text: string }> = [];
	for (let i = 0; i < lines.length; i++) {
		const parsed = parseWaypointLine(lines[i], fallbackYear);
		if (!parsed) continue;
		out.push({ filePath, line: i, ts: parsed.ts, text: parsed.text });
	}
	return out;
}

// ── 数据结构（只取本模块要用的字段，宽松类型防对方加字段/缺字段） ──

/** 高亮块动态元数据（dynamic-data.json）里的星标过滤入参。 */
export interface StarBlockFilter {
	blocks?: Record<string, { isStar?: boolean; isFavorite?: boolean } | undefined>;
}

/** dynamic-data.json 里 `isStar === true` 的块 id 集合（纯函数）。 */
export function starBlockIds(dynamic: StarBlockFilter): string[] {
	const out: string[] = [];
	for (const [id, meta] of Object.entries(dynamic.blocks ?? {})) {
		if (meta && meta.isStar === true) out.push(id);
	}
	return out;
}

/** 大纲收藏库节点（heading-bookmarks.json）。 */
export interface HeadingBookmarkNode {
	id?: string;
	type?: string;
	filePath?: string;
	title?: string;
	displayName?: string;
	level?: number;
	line?: number;
	note?: string;
	children?: HeadingBookmarkNode[];
}

/** 把收藏树摊平（纯函数）：group 递归，bookmark 收条目；group 名作为副标题前缀。 */
export function flattenBookmarks(
	root: HeadingBookmarkNode | null | undefined,
	parentPath: string[] = [],
): PluginLinkItem[] {
	const out: PluginLinkItem[] = [];
	const walk = (nodes: HeadingBookmarkNode[] | undefined, trail: string[]): void => {
		for (const n of nodes ?? []) {
			if (n.type === "group") {
				walk(n.children, [...trail, n.title ?? "分组"]);
				continue;
			}
			if (!n.filePath) continue; // 没有路径就打不开，跳过
			out.push({
				path: n.filePath,
				line: typeof n.line === "number" ? n.line : -1,
				title: n.displayName || n.title || n.filePath.split("/").pop() || n.filePath,
				subtitle: trail.length ? `收藏于 ${trail.join(" / ")}` : "收藏",
				excerpt: n.note ?? "",
				kind: "bookmark",
			});
		}
	};
	if (root) walk(root.children ?? [], parentPath);
	return out;
}

// ── IO 装载 ──

/** 最小 adapter 面（便于测试注入假实现）。 */
export interface LinkReadAdapter {
	read(path: string): Promise<string>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	exists(path: string): Promise<boolean>;
}

async function readJson<T>(adapter: LinkReadAdapter, path: string): Promise<T | null> {
	try {
		const raw = await adapter.read(path);
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

/** 高亮块插件目录里的块详情表（id → 块）。新版在 block-store/ 分片，旧版单文件 blocks-cache.json。 */
async function loadBlockDetails(
	adapter: LinkReadAdapter,
	dir: string,
): Promise<Map<string, { filePath?: string; lineNumber?: number; title?: string; content?: string }>> {
	const out = new Map<string, { filePath?: string; lineNumber?: number; title?: string; content?: string }>();
	// 旧版单文件
	const legacy = await readJson<{ blocks?: Record<string, Record<string, unknown>> }>(
		adapter,
		`${dir}/blocks-cache.json`,
	);
	for (const [id, b] of Object.entries(legacy?.blocks ?? {})) {
		out.set(id, {
			filePath: typeof b.filePath === "string" ? b.filePath : undefined,
			lineNumber: typeof b.lineNumber === "number" ? b.lineNumber : undefined,
			title: typeof b.title === "string" ? b.title : undefined,
			content: typeof b.content === "string" ? b.content : undefined,
		});
	}
	// 新版分片目录（与旧版合并：同名 id 以新版为准）
	try {
		const listed = await adapter.list(`${dir}/block-store`);
		const files = (listed.files ?? []).filter((f) => f.endsWith(".json"));
		let n = 0;
		for (const f of files) {
			// 批量读盘要让位：大库（几百个分片）在移动端串行读会长时间占满 IO，
			// 表现就是「打开视图像死机」（用户 2026-10-14）。
			if (++n % 20 === 0) await yieldToUi();
			const shard = await readJson<{ blocks?: Record<string, Record<string, unknown>> }>(adapter, f);
			for (const [id, b] of Object.entries(shard?.blocks ?? {})) {
				out.set(id, {
					filePath: typeof b.filePath === "string" ? b.filePath : undefined,
					lineNumber: typeof b.lineNumber === "number" ? b.lineNumber : undefined,
					title: typeof b.title === "string" ? b.title : undefined,
					content: typeof b.content === "string" ? b.content : undefined,
				});
			}
		}
	} catch (e) {
	  /* 没有分片目录（旧版）就算了 */
	  swallow('core/plugin-links:silent', e)
	}
	return out;
}

/** 星标高亮块（dynamic-data.json 的 isStar + block-store 的块详情）。 */
export async function loadStarBlocks(
	adapter: LinkReadAdapter,
	configDir: string,
	manifests?: Record<string, { dir?: string }>,
): Promise<PluginLinkItem[]> {
	const dir = pluginDir({ vault: { configDir }, plugins: { manifests } }, HIGHLIGHT_PLUGIN_ID);
	const dynamic = await readJson<StarBlockFilter>(adapter, `${dir}/dynamic-data.json`);
	const ids = starBlockIds(dynamic ?? {});
	if (ids.length === 0) return [];
	const details = await loadBlockDetails(adapter, dir);
	const out: PluginLinkItem[] = [];
	for (const id of ids) {
		const b = details.get(id);
		if (!b?.filePath) continue; // 定位不到文件就打不开，跳过
		out.push({
			path: b.filePath,
			line: typeof b.lineNumber === "number" ? b.lineNumber : -1,
			title: b.title || firstLine(b.content) || "星标高亮块",
			subtitle: "星标高亮块",
			excerpt: firstLines(b.content, 3),
			kind: "star",
		});
	}
	return out;
}

function firstLine(s: string | undefined): string {
	if (!s) return "";
	return s.split(/\r?\n/).map((x) => x.trim()).find((x) => x.length > 0) ?? "";
}

function firstLines(s: string | undefined, n: number): string {
	if (!s) return "";
	return s
		.split(/\r?\n/)
		.map((x) => x.trim())
		.filter((x) => x.length > 0)
		.slice(0, n)
		.join(" ");
}

/** 收藏大纲（heading-bookmarks.json 的 root 树）。 */
export async function loadHeadingBookmarks(
	adapter: LinkReadAdapter,
	configDir: string,
	manifests?: Record<string, { dir?: string }>,
): Promise<PluginLinkItem[]> {
	const dir = pluginDir({ vault: { configDir }, plugins: { manifests } }, OUTLINE_PLUGIN_ID);
	const data = await readJson<{ root?: HeadingBookmarkNode }>(adapter, `${dir}/heading-bookmarks.json`);
	return flattenBookmarks(data?.root ?? null);
}

/** 路标缓存落盘形态（按文件 mtime 增量：重启后只扫变过的文件，不再每次全库读正文）。 */
export interface WaypointCacheFile {
	m: number;
	w: Array<{ line: number; ts: number | null; text: string }>;
}
export interface WaypointCache {
	version: 1;
	files: Record<string, WaypointCacheFile>;
}

export const WAYPOINT_CACHE_PATH = ".repo-dashboard/waypoint-cache.json";

/** 路标落盘缓存的 IO 面（vault.adapter 的子集，便于测试注入）。 */
export interface WaypointCacheIo {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	mkdir(path: string): Promise<void | unknown>;
}

export async function loadWaypointCache(io: WaypointCacheIo): Promise<WaypointCache | null> {
	try {
		if (!(await io.exists(WAYPOINT_CACHE_PATH))) return null;
		const data = JSON.parse(await io.read(WAYPOINT_CACHE_PATH)) as WaypointCache;
		if (!data || data.version !== 1 || !data.files) return null;
		return data;
	} catch {
		return null;
	}
}

export async function saveWaypointCache(io: WaypointCacheIo, cache: WaypointCache): Promise<void> {
	try {
		await io.mkdir(".repo-dashboard").catch(() => undefined);
		await io.write(WAYPOINT_CACHE_PATH, JSON.stringify(cache));
	} catch (e) {
	  /* 落盘失败不影响本次结果，下次重扫 */
	  swallow('core/plugin-links:silent', e)
	}
}

function toWaypointItems(path: string, w: WaypointCacheFile["w"]): PluginLinkItem[] {
	return w.map((r) => ({
		path,
		line: r.line,
		title: r.text || "（只有时间戳的路标）",
		subtitle: r.ts !== null ? `路标 · ${stampShort(r.ts)}` : "阅读路标",
		excerpt: r.text,
		kind: "waypoint" as const,
	}));
}

/**
 * 全库扫阅读路标（**mtime 增量**）：
 * 缓存里 mtime 没变的文件直接用上次结果 —— 全量首扫之后，日常点开基本零读盘。
 * 用户 2026-10-14：每次点开都要扫一遍太慢，「不能快速看到实际上和插件联动无关」。
 */
export async function loadWaypointsCached(
	files: Array<{ path: string; mtime: number }>,
	readFile: (path: string) => Promise<string | null>,
	cache: WaypointCache | null,
	fallbackYear: number = new Date().getFullYear(),
): Promise<{ items: PluginLinkItem[]; cache: WaypointCache }> {
	const c: WaypointCache = { version: 1, files: cache?.files ?? {} };
	const out: PluginLinkItem[] = [];
	let scanned = 0;
	for (const f of files) {
		const hit = c.files[f.path];
		if (hit && hit.m === f.mtime) {
			out.push(...toWaypointItems(f.path, hit.w));
			continue;
		}
		const content = await readFile(f.path);
		if (content === null) continue;
		// 每扫 20 篇让出主线程一拍：首次全库扫（无缓存时）要读几百篇正文，
		// 不让位会把 UI 拖到假死（用户 2026-10-14）。
		if (++scanned % 20 === 0) await yieldToUi();
		const wps = scanWaypoints(content.split(/\r?\n/), f.path, fallbackYear);
		const rec: WaypointCacheFile = {
			m: f.mtime,
			w: wps.map((w) => ({ line: w.line, ts: w.ts, text: w.text })),
		};
		c.files[f.path] = rec;
		out.push(...toWaypointItems(f.path, rec.w));
	}
	// 有时间的新的在前；无时间的排最后（与大纲插件 sortByTimeDesc 同口径）
	out.sort((a, b) => {
		const ta = a.subtitle.startsWith("路标 · ") ? 1 : 0;
		const tb = b.subtitle.startsWith("路标 · ") ? 1 : 0;
		if (ta !== tb) return tb - ta;
		return a.title.localeCompare(b.title, "zh");
	});
	return { items: out, cache: c };
}

/** 时间戳显示：同年省略年份（复刻自大纲插件 stampShort）。 */
function stampShort(ts: number, now: number = Date.now()): string {
	const d = new Date(ts);
	const n = new Date(now);
	const pad = (x: number) => String(x).padStart(2, "0");
	const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	return d.getFullYear() === n.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}

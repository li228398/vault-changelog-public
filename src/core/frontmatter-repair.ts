// Frontmatter 体检与修复。
//
// 事故形态（真实样本，库里上千篇都是这个形状）：
//   ---
//   {}
//   创建: 四月 22日 2024, 10:37:52 上午，星期一
//   更新: 七月 31日 2024, 11:37:08 晚上，星期三
//   ---
//
// 两个毛病：
//   ① `{}` —— js-yaml 对空对象 `dump({})` 的输出。YAML 一个文档只能有一个根节点，
//      `{}` 后面再跟 `创建:` 就是**非法 YAML**；只剩 `{}` 时更糟：原来的创建/更新直接没了。
//   ② 值是 moment(zh-cn) 的本地化长格式。Obsidian 的日期属性只认
//      `YYYY-MM-DD` / `YYYY-MM-DD[T]HH:mm`，本地化字符串会被当普通文本。
//
// 后果：metadataCache.frontmatter 解析失败/字段读不到 → 阅读状态、阅读进度、计划日期
// 等「书架」数据整体看起来丢了。所以修复 = 还原日期值 + 删掉多余根节点行。
//
// 本模块是纯函数，不依赖 Obsidian，便于单测。

import type { App, TFile } from "obsidian";

/** 规范化后的日期书写格式。 */
export type FmDateFormat = "datetime" | "date" | "iso";

const MONTHS: Record<string, number> = {
	一月: 1, 二月: 2, 三月: 3, 四月: 4, 五月: 5, 六月: 6,
	七月: 7, 八月: 8, 九月: 9, 十月: 10, 十一月: 11, 十二月: 12,
};

/**
 * 本地化长日期 → 毫秒时间戳；不是这种形状则返回 null。
 *
 * 形如 `四月 22日 2024, 10:37:52 上午，星期一`（moment zh-cn 的 `MMMM Do YYYY, h:mm:ss a dddd`）。
 * 星期与秒都可缺省，中英文逗号都接受。
 */
export function parseLocalizedDateMs(v: string): number | null {
	const s = String(v ?? "").trim();
	const m = s.match(
		/^(十二|十一|十|九|八|七|六|五|四|三|二|一)月\s*(\d{1,2})日\s*(\d{4})\s*[，,]\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(凌晨|早上|上午|中午|下午|晚上|夜里)\s*(?:[，,]\s*星期([一二三四五六日天]))?$/,
	);
	if (!m) return null;
	const month = MONTHS[m[1] + "月"];
	const day = Number(m[2]);
	const year = Number(m[3]);
	let hour = Number(m[4]);
	const min = Number(m[5]);
	const sec = m[6] ? Number(m[6]) : 0;
	const part = m[7];
	if (part === "下午" || part === "晚上" || part === "夜里") {
		if (hour < 12) hour += 12;
	} else if (part === "中午") {
		if (hour < 12) hour = 12;
	} else if (hour === 12) {
		// 凌晨 / 早上 / 上午 的 12 点 = 0 点
		hour = 0;
	}
	if (!month || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return null;
	const d = new Date(year, month - 1, day, hour, min, sec);
	return Number.isNaN(d.getTime()) ? null : d.getTime();
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** 按指定格式书写时间戳（本地时区）。 */
export function formatStamp(ms: number, fmt: FmDateFormat = "datetime"): string {
	const d = new Date(ms);
	const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
	if (fmt === "date") return date;
	const time = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
	return fmt === "iso" ? `${date}T${time}` : `${date} ${time}`;
}

/** 整篇文本开头的 frontmatter 块：头（`---` 行）、体、尾（`---` 行及换行）。 */
const FM_RE = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;

/** 只有 `{}` 或 `{ }` 的行 —— js-yaml 空对象的根节点残留。 */
const EMPTY_ROOT_RE = /^\{\s*\}$/;
/** 顶层 `键: 值`（不匹配缩进行 / 注释行 / 序列项）。 */
const KV_RE = /^([^\s:#][^:]*):[ \t]*(\S.*)$/;

export interface FmDateFix {
	key: string;
	from: string;
	to: string;
}

export interface FmFix {
	/** 重写后的整篇文本（changed=false 时与原文一致）。 */
	next: string;
	changed: boolean;
	/** 删掉的 `{}` 根节点行数（>0 说明原本是非法 YAML）。 */
	droppedEmptyRoot: number;
	/** 被规范化的日期键值。 */
	dates: FmDateFix[];
}

/**
 * 修复一篇笔记的 frontmatter（纯函数）：
 *   · 删掉单独的 `{}` 根节点行；
 *   · 把本地化长日期值改写成可解析格式；
 *   · 若块内已无任何键（原本只剩 `{}`），整块删掉而不是留一个空的 `---/---`。
 * 其它行（含缩进、数组、注释）原样保留，顺序不变。
 */
export function repairFrontmatterText(raw: string, fmt: FmDateFormat = "datetime"): FmFix {
	const text = String(raw ?? "");
	const m = text.match(FM_RE);
	if (!m) return { next: text, changed: false, droppedEmptyRoot: 0, dates: [] };
	const head = m[1];
	const body = m[2];
	const tail = m[3];
	const nl = body.includes("\r\n") ? "\r\n" : "\n";
	const kept: string[] = [];
	const dates: FmDateFix[] = [];
	let dropped = 0;
	for (const line of body.split(/\r?\n/)) {
		if (EMPTY_ROOT_RE.test(line.trim())) {
			dropped++;
			continue;
		}
		const kv = line.match(KV_RE);
		if (kv) {
			const ms = parseLocalizedDateMs(kv[2]);
			if (ms !== null) {
				const to = formatStamp(ms, fmt);
				dates.push({ key: kv[1].trim(), from: kv[2].trim(), to });
				kept.push(`${kv[1]}: ${to}`);
				continue;
			}
		}
		kept.push(line);
	}
	if (!dropped && !dates.length) return { next: text, changed: false, droppedEmptyRoot: 0, dates: [] };
	// frontmatter 之后的**整篇正文**必须原样接回去（漏掉它就是删正文）
	const rest = text.slice(head.length + body.length + tail.length);
	const hasContent = kept.some((l) => l.trim() !== "");
	if (!hasContent) {
		// 整块只剩空壳 → 直接去掉，避免留下无意义的空属性块
		return { next: rest, changed: true, droppedEmptyRoot: dropped, dates };
	}
	return { next: `${head}${kept.join(nl)}${tail}${rest}`, changed: true, droppedEmptyRoot: dropped, dates };
}

export interface FmScanItem {
	path: string;
	droppedEmptyRoot: number;
	dates: FmDateFix[];
	/** 修复前 / 后的 frontmatter 原文（仅块内，存备份用）。 */
	before: string;
	after: string;
}

/** 取 frontmatter 块的原文（没有则空串），供备份对照。 */
export function frontmatterBlock(raw: string): string {
	const m = String(raw ?? "").match(FM_RE);
	return m ? m[0] : "";
}

/**
 * 扫描全库，返回需要修复的笔记。只读，不改任何文件。
 * 并发 24 批量读，避免上千篇时卡住。
 */
export async function scanFrontmatterIssues(
	app: App,
	fmt: FmDateFormat = "datetime",
	onProgress?: (done: number, total: number) => void,
	files?: TFile[],
): Promise<FmScanItem[]> {
	const list = files && files.length ? files : app.vault.getMarkdownFiles();
	const out: FmScanItem[] = [];
	const BATCH = 24;
	for (let i = 0; i < list.length; i += BATCH) {
		const slice = list.slice(i, i + BATCH);
		const raws = await Promise.all(
			slice.map((f) => app.vault.cachedRead(f).catch(() => "")),
		);
		slice.forEach((f, k) => {
			const raw = raws[k] ?? "";
			const fix = repairFrontmatterText(raw, fmt);
			if (!fix.changed) return;
			out.push({
				path: f.path,
				droppedEmptyRoot: fix.droppedEmptyRoot,
				dates: fix.dates,
				before: frontmatterBlock(raw),
				after: frontmatterBlock(fix.next),
			});
		});
		onProgress?.(Math.min(i + BATCH, list.length), list.length);
	}
	return out;
}

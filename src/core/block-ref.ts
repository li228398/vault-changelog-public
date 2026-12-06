// 行内块引用（inline block reference）的**纯逻辑**：解析高亮块 callout、
// 建立锚点索引、按查询词匹配。与 core/completion.ts 同构 —— 刻意不 import obsidian，
// 全部是可单测的纯函数；IO 与 UI 在 ui/block-ref-inline.ts。
//
// 数据来源说明：只**只读解析 markdown**，不读、不写 obsidian-highlight-blocks 的 data.json。
// 两插件保持各自独立（参见 ui/underline-view.ts 顶部关于「文档级 vs 全库级」的声明），
// 本插件只消费 callout 这一既有格式，不参与高亮块的写入与生命周期。

export interface BlockRefInfo {
	/** 锚点 id（高亮块为 `hl-<sec>-<base36>`，全库唯一） */
	anchor: string;
	/** 源文件路径（vault 相对路径） */
	file: string;
	/** 锚点所在行（1-based，用于「第 N 行」提示与跳转定位） */
	line: number;
	/** 主题（callout 的 `[!highlight-xxx]` 后缀），无则空串 */
	theme: string;
	/** 正文（callout 内除锚点行与纯标签行外的全部文字，可多行） */
	body: string;
	/** 标签（callout 末尾的 `#tag` 行） */
	tags: string[];
	/**
	 * 锚点来源：`highlight`=高亮块 callout；`generic`=普通段落结尾 `^id`。
	 * 用途：只有普通段落能「就地改正文」（callout 需保留 `>` 结构，交由跳转处理）。
	 */
	kind: "highlight" | "generic";
	/** 源文件 mtime，用于缓存失效判断 */
	mtime: number;
}

/** callout 首行：`> [!highlight]` 或 `> [!highlight-主题名]` */
const CALLOUT_HEAD_RE = /^>\s*\[!highlight(?:-([^\]]*))?\]\s*$/;
/**
 * 锚点行：`^hl-xxxx` / `^sb-xxxx`。
 * ⚠️ **不能带 `^>` 前缀约束**：高亮块解析时先 `replace(/^>\s?/, "")` 剥掉了 `>`，
 *    这里再要求行首是 `>` 就永远匹配不上（2026-10-09 实测 `exec` 返回 null →
 *    行内块引用一直显示"失效"，且无测试覆盖）。本正则面向**剥离后的文本**。
 */
const ANCHOR_LINE_RE = /^\^([A-Za-z0-9_-]+)\s*$/;
/** 段尾锚点：`正文内容 ^sb-xxxx`（锚点在段落最后，前面还有正文） */
const ANCHOR_END_RE = /(?:^|\s)\^([A-Za-z0-9_-]+)\s*$/;
/**
 * 引用出现：`[[路径#^锚点]]` / `![[路径#^锚点]]`（`!` 可选）。
 *
 * 为什么两种写法都认（2026-10-12）：
 *  · `@` 插入改用**不带 `!`** 的链接（抄 a-outline）——阅读模式下 Obsidian 对
 *    `[[…#^id]]` 只渲染成普通链接，即使我们没接管也不会撑成块级嵌入；
 *  · 早先「引用化（同步块）」写入的是 `![[…]]`，存量笔记里两种写法并存，必须都识别。
 * 锚点**必填**（`[[普通链接]]` 不该被当成块引用处理）。
 */
export const BLOCK_REF_RE = /!?\[\[([^\]|#]*)#\^([A-Za-z0-9_-]+)\]\]/g;
/** 纯标签行：整行只有 #tag 序列（元数据，不该显示进正文） */
const PURE_TAG_LINE_RE = /^\s*(#[^\s#]+)(\s+#[^\s#]+)*\s*$/;

/**
 * 解析一篇 md 里的全部高亮块。
 *
 * 块结构（由 obsidian-highlight-blocks 的 blockToCallout 写入）：
 * ```
 * > [!highlight-夹地]
 * > 标题（可缺省）
 * > 正文第一行
 * > 正文第二行
 * > #标签1 #标签2
 * > ^hl-l3k9a-7f2x1
 * ```
 * 遇到空行或非 `>` 开头的行即认为该 callout 结束。
 */
export function parseHighlightBlocks(content: string, file: string, mtime = 0): BlockRefInfo[] {
	const lines = content.split("\n");
	const out: BlockRefInfo[] = [];
	for (let i = 0; i < lines.length; i++) {
		const head = CALLOUT_HEAD_RE.exec(lines[i]);
		if (!head) continue;
		const theme = (head[1] ?? "").trim();

		const bodyLines: string[] = [];
		const tags: string[] = [];
		let anchor = "";
		let anchorLine = i + 1;

		for (let j = i + 1; j < lines.length; j++) {
			const ln = lines[j];
			// 出了 callout（空行 / 普通正文行）
			if (!ln.startsWith(">")) break;
			const inner = ln.replace(/^>\s?/, "");
			const a = ANCHOR_LINE_RE.exec(inner);
			if (a) {
				anchor = a[1];
				anchorLine = j + 1;
				break;
			}
			if (PURE_TAG_LINE_RE.test(inner)) {
				// 用 exec 而非 matchAll：matchAll 返回 IterableIterator，
				// 在本仓库的 target/lib 配置下会报「无 Symbol.iterator」
				const tagRe = /#([^\s#]+)/g;
				let tm: RegExpExecArray | null;
				while ((tm = tagRe.exec(inner)) !== null) tags.push(tm[1]);
				continue;
			}
			bodyLines.push(inner);
		}

		// 没有锚点的 callout 不是高亮块（可能是用户手写的 highlight callout），跳过
		if (!anchor) continue;
		out.push({
			anchor,
			file,
			line: anchorLine,
			theme,
			body: bodyLines.join("\n").trim(),
			tags,
			kind: "highlight",
			mtime,
		});

		// 跳过已消费的正文，避免嵌套 callout 被重复解析
		i = Math.max(i, anchorLine - 1);
	}
	return out;
}

/**
 * 解析**通用块锚点**：任意段落结尾写了 `^id`（不要求是高亮块 callout）。
 *
 * 为什么要有它（v5 第 2 步）：「引用化」要把重复片段换成 `![[基准#^锚点]]`，
 * 而基准常常只是**普通段落**，并没有高亮块锚点 —— 只认 callout 的话引用会全部显示"失效"。
 * 有了它，引用化时就能**顺便给基准补一个锚点**（Q6=②，与 a-outline 的 `@` 行为一致）。
 */
export function parseGenericAnchors(content: string, file: string, mtime = 0): BlockRefInfo[] {
	const out: BlockRefInfo[] = [];
	if (!content) return out;
	const lines = content.split("\n");
	// 按空行切段（这里不需要 offset，只需要行范围）
	const paras: { from: number; to: number }[] = [];
	let start = 0;
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].trim()) {
			if (i > start) paras.push({ from: start, to: i });
			start = i + 1;
		}
	}
	if (lines.length > start) paras.push({ from: start, to: lines.length });

	for (const p of paras) {
		const last = lines[p.to - 1] ?? "";
		const m = ANCHOR_END_RE.exec(last);
		if (!m) continue;
		const anchor = m[1];
		const tail = last.replace(ANCHOR_END_RE, "").trim();
		const body = [...lines.slice(p.from, p.to - 1), tail].join("\n").trim();
		out.push({ anchor, file, line: p.to, theme: "", body, tags: [], kind: "generic", mtime });
	}
	return out;
}

/** 一段文字结尾是否已有锚点；返回锚点 id（没有则 null）。 */
export function anchorAtEndOf(text: string): string | null {
	const m = ANCHOR_END_RE.exec(text.trimEnd());
	return m ? m[1] : null;
}

// ───────────────────── 反向索引：谁引用了这个锚点（第 4 步双向）─────────────────────

/** 一处「引用出现」：某文件里写了 `![[…#^锚点]]`。 */
export interface BlockRefUse {
	anchor: string;
	/** 引用所在文件（vault 相对路径） */
	path: string;
	/** 引用所在行（1 起） */
	line: number;
}

/**
 * 扫描一篇正文里全部块引用出现（`![[…#^锚点]]`），返回锚点 + 行号。
 * 用于**反向索引**：某个基准块被哪些地方引用（既支撑「被 N 处引用」角标，也支撑删除预警）。
 */
export function extractBlockRefs(content: string, file: string): BlockRefUse[] {
	const out: BlockRefUse[] = [];
	if (!content) return out;
	// 单独一个字面量正则，避免与全局 BLOCK_REF_RE 共享 lastIndex（并发扫描会互相踩）
	const re = /!?\[\[([^\]|#]*)#\^([A-Za-z0-9_-]+)\]\]/g;
	let m: RegExpExecArray | null;
	let line = 1;
	let scanned = 0;
	while ((m = re.exec(content)) !== null) {
		for (let i = scanned; i < m.index; i++) if (content[i] === "\n") line++;
		scanned = m.index;
		out.push({ anchor: m[2], path: file, line });
	}
	return out;
}

/** 取某普通段落锚点所在段落的正文（不含锚点）；没有或不是普通段落则 null。 */
export function readGenericBody(content: string, file: string, anchor: string): string | null {
	for (const info of parseGenericAnchors(content, file)) {
		if (info.anchor === anchor) return info.body;
	}
	return null;
}

/** 段落里是否含 callout / 引用块（`>` 开头）—— 这类结构不支持整段就地改正文。 */
function paraHasQuote(lines: string[]): boolean {
	return lines.some((l) => /^\s*>/.test(l));
}

/**
 * 把某普通段落锚点所在**段落**的正文整体替换为 newBody（段尾锚点保留）。
 *
 * 安全契约（宁可不改，不可改错）：只在「锚点位于一个普通段落末尾」时执行；
 * 锚点找不到 / 不在段末 / 段落含 callout（`>`）→ 返回 `null`，调用方据此放弃写入。
 */
export function replaceBlockBody(content: string, anchor: string, newBody: string): string | null {
	const lines = content.split("\n");
	let ai = -1;
	for (let i = 0; i < lines.length; i++) {
		const m = ANCHOR_END_RE.exec(lines[i]);
		if (m && m[1] === anchor) {
			ai = i;
			break;
		}
	}
	if (ai < 0) return null;
	// 锚点必须在段末（下一行是空行或文件结尾），否则结构不符预期
	if (ai + 1 < lines.length && lines[ai + 1].trim() !== "") return null;
	// 段落起点：向上直到空行
	let s = ai;
	while (s - 1 >= 0 && lines[s - 1].trim() !== "") s--;
	if (paraHasQuote(lines.slice(s, ai + 1))) return null;

	const body = newBody.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
	const bodyLines = body.length ? body.split("\n") : [""];
	const last = bodyLines[bodyLines.length - 1].replace(/[ \t]+$/, "");
	bodyLines[bodyLines.length - 1] = last ? `${last} ^${anchor}` : `^${anchor}`;
	return [...lines.slice(0, s), ...bodyLines, ...lines.slice(ai + 1)].join("\n");
}

/**
 * 取某高亮块 callout 的正文（不含 `[!highlight]` 头 / 标签行 / 锚点行）。
 * callout 结构见 parseHighlightBlocks 注释；只认 `> ` 开头的连续行。
 * 锚点找不到 / callout 头不匹配 → 返回 null（不猜）。
 */
export function readHighlightBody(content: string, anchor: string): string | null {
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!CALLOUT_HEAD_RE.test(lines[i])) continue;
		const body: string[] = [];
		for (let j = i + 1; j < lines.length; j++) {
			const ln = lines[j];
			if (!ln.startsWith(">")) break;
			const inner = ln.replace(/^>\s?/, "");
			if (ANCHOR_LINE_RE.test(inner)) {
				if (inner.slice(1).trim() === anchor) return body.join("\n").trim();
				break;
			}
			if (PURE_TAG_LINE_RE.test(inner)) continue;
			body.push(inner);
		}
	}
	return null;
}

/**
 * 把某高亮块 callout 的正文整体替换为 newBody，保留头 / 标签行 / 锚点行原样。
 * 安全契约（宁可不改，不可改错）：
 *   · 必须先找到 CALLOUT_HEAD_RE 开头、锚点行 `> ^anchor` 结尾的完整 callout；
 *   · 遇到嵌套 callout（`> [!`）即放弃；正文行统一加回 `> ` 前缀，不破坏渲染。
 */
export function replaceHighlightBody(content: string, anchor: string, newBody: string): string | null {
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!CALLOUT_HEAD_RE.test(lines[i])) continue;
		let anchorIdx = -1;
		for (let j = i + 1; j < lines.length; j++) {
			const ln = lines[j];
			if (!ln.startsWith(">")) break;
			const inner = ln.replace(/^>\s?/, "");
			if (ANCHOR_LINE_RE.test(inner)) {
				if (inner.slice(1).trim() === anchor) anchorIdx = j;
				break;
			}
			if (/^>\s*\[!/.test(ln)) return null; // 嵌套 callout：结构超预期，放弃
		}
		if (anchorIdx < 0) continue;
		// 标签行原样保留，其余视为正文（将被替换）
		const tail: string[] = [];
		for (let j = i + 1; j < anchorIdx; j++) {
			const inner = lines[j].replace(/^>\s?/, "");
			if (PURE_TAG_LINE_RE.test(inner)) tail.push(lines[j]);
		}
		// 每行去掉首尾空白再加 `> `：否则用户粘贴带缩进的文本会变成 `>   文字`，
		// callout 渲染多一层缩进（单测「多行正文 + 尾随空白被压平」锁死）
		const body = newBody.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
		const bodyLines = body.length ? body.split("\n").map((l) => `> ${l.trim()}`) : [];
		return [...lines.slice(0, i + 1), ...bodyLines, ...tail, ...lines.slice(anchorIdx)].join("\n");
	}
	return null;
}

/**
 * 锚点索引：anchor → BlockRefInfo。
 *
 * 用 anchor 单键而非 `路径#锚点`，因为高亮块 id 形如 `hl-<unix秒>-<base36>`，
 * 全库唯一 —— 这样引用里写文件名、还是写完整路径、还是省略路径，都能命中同一条。
 */
export class BlockRefIndex {
	private map = new Map<string, BlockRefInfo>();

	/** 该文件上次解析时的 mtime，用于判断缓存是否过期 */
	private fileMtimes = new Map<string, number>();

	/** 反向索引：锚点 → 引用它的地方（谁写了 `![[…#^锚点]]`）。 */
	private refsByAnchor = new Map<string, BlockRefUse[]>();
	/** 每个文件引用了哪些锚点（换新内容时先摘掉它贡献的旧条目）。 */
	private refsByFile = new Map<string, BlockRefUse[]>();

	get size(): number {
		return this.map.size;
	}

	/** 用一篇文档的内容替换该文件的全部条目（增量更新，不动其它文件） */
	setFile(path: string, mtime: number, content: string): void {
		// 先清掉该文件的旧条目，避免块被删除后索引里还留着
		for (const [k, v] of this.map) {
			if (v.file === path) this.map.delete(k);
		}
		this.clearRefsOf(path);
		// ① 高亮块锚点（优先）：它带主题 / 标签等语义
		for (const info of parseHighlightBlocks(content, path, mtime)) {
			this.map.set(info.anchor, info);
		}
		// ② 通用块锚点：`^id` 结尾的普通段落（引用化会给基准补这类锚点）
		for (const info of parseGenericAnchors(content, path, mtime)) {
			if (!this.map.has(info.anchor)) this.map.set(info.anchor, info);
		}
		// ③ 反向：本文件引用了哪些锚点
		const uses = extractBlockRefs(content, path);
		this.refsByFile.set(path, uses);
		for (const u of uses) {
			const arr = this.refsByAnchor.get(u.anchor);
			if (arr) arr.push(u);
			else this.refsByAnchor.set(u.anchor, [u]);
		}
		this.fileMtimes.set(path, mtime);
	}

	/** 摘掉某文件贡献的全部反向条目（它引用的锚点少一条来自该文件的记录）。 */
	private clearRefsOf(path: string): void {
		const old = this.refsByFile.get(path);
		if (!old) return;
		for (const u of old) {
			const arr = this.refsByAnchor.get(u.anchor);
			if (!arr) continue;
			const next = arr.filter((x) => x.path !== path);
			if (next.length) this.refsByAnchor.set(u.anchor, next);
			else this.refsByAnchor.delete(u.anchor);
		}
		this.refsByFile.delete(path);
	}

	/** 该文件是否已按当前 mtime 解析过 */
	isFresh(path: string, mtime: number): boolean {
		return this.fileMtimes.get(path) === mtime;
	}

	get(anchor: string): BlockRefInfo | undefined {
		return this.map.get(anchor);
	}

	/** 全部引用该锚点的地方（反向索引）。 */
	refsOf(anchor: string): BlockRefUse[] {
		return this.refsByAnchor.get(anchor) ?? [];
	}

	/** 该锚点被引用几处。 */
	refCount(anchor: string): number {
		return this.refsByAnchor.get(anchor)?.length ?? 0;
	}

	/** 全库条目（补全候选用） */
	all(): BlockRefInfo[] {
		return [...this.map.values()];
	}

	/** 全库所有「引用出现」（跨文件摊平）。断链检测与总引用数用。 */
	allUses(): BlockRefUse[] {
		const out: BlockRefUse[] = [];
		for (const uses of this.refsByFile.values()) out.push(...uses);
		return out;
	}

	/** 失效引用：引用了索引里不存在的锚点（基准被删 / 改名 / 移动）。 */
	orphanUses(): BlockRefUse[] {
		return this.allUses().filter((u) => !this.map.has(u.anchor));
	}

	/** 源文件被删除时清掉它的条目 */
	removeFile(path: string): void {
		for (const [k, v] of this.map) {
			if (v.file === path) this.map.delete(k);
		}
		this.clearRefsOf(path);
		this.fileMtimes.delete(path);
	}
}

/** 候选检索文本：正文 + 主题 + 标签 */
function haystack(info: BlockRefInfo): string {
	return `${info.body} ${info.theme} ${info.tags.join(" ")}`.toLowerCase();
}

/** 摘要：用于候选列表与 tooltip */
export function blockSummary(info: BlockRefInfo, max = 40): string {
	const flat = info.body.replace(/\s+/g, " ").trim();
	return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/**
 * 按查询词匹配块。空查询时按「最近修改」倒序给一份清单（像命令面板那样先给可选项）。
 *
 * 匹配策略刻意简单：子串命中优先，其次按 bigram 覆盖率给部分分。
 * 不复用 core/completion.ts 的 tokenize —— 那是为「词」设计的，
 * 而这里匹配的是整段正文，语义完全不同。
 */
export function matchBlockRefs(
	items: BlockRefInfo[],
	query: string,
	limit: number,
): BlockRefInfo[] {
	const q = query.trim().toLowerCase();
	const scored: { info: BlockRefInfo; score: number }[] = [];
	for (const info of items) {
		const hay = haystack(info);
		let score: number;
		if (!q) {
			// 无查询：新的优先
			score = info.mtime;
		} else {
			const direct = hay.indexOf(q);
			if (direct >= 0) {
				// 命中位置越靠前、命中长度占比越高，分数越高
				score = 1 - Math.min(direct / Math.max(hay.length, 1), 0.9) * 0.3;
			} else {
				// bigram 覆盖率（中文友好，无需分词）
				const grams = bigrams(q);
				if (!grams.length) continue;
				let hit = 0;
				for (const g of grams) if (hay.includes(g)) hit++;
				score = (hit / grams.length) * 0.75;
				if (score <= 0) continue;
			}
		}
		scored.push({ info, score });
	}
	scored.sort((a, b) => b.score - a.score || b.info.mtime - a.info.mtime);
	return scored.slice(0, limit).map((s) => s.info);
}

/** 提取 2-gram 集合（英文数字按 2 字符一组，CJK 同理） */
function bigrams(s: string): string[] {
	const out: string[] = [];
	for (let i = 0; i + 2 <= s.length; i++) out.push(s.slice(i, i + 2));
	if (!out.length && s.length) out.push(s);
	return out;
}

/**
 * 空查询（只打了 `@`）时的候选：**被引用次数多**的块优先，其次最近改动。
 * 抄 a-outline：一按 @ 就先给"你可能想引用它"的那几个，比单纯按修改时间更贴合意图。
 */
export function hotBlockRefs(
	items: BlockRefInfo[],
	refCount: (anchor: string) => number,
	limit: number,
): BlockRefInfo[] {
	const scored = items.map((info) => ({ info, count: refCount(info.anchor) || 0 }));
	scored.sort((a, b) => b.count - a.count || b.info.mtime - a.info.mtime);
	return scored.slice(0, Math.max(1, limit)).map((s) => s.info);
}

/**
 * 插入正文用的引用文本（**不带 `!`**）。
 *
 * @param linkpath 必须是 `metadataCache.fileToLinktext()` 的结果 —— 它按 Obsidian 的
 *   「相对路径 / 最短路径」设置生成，且**同名文件会自动带上区分用的路径**。
 *   自己拼 basename 会在「库里有两篇同名笔记」时引错笔记（2026-10-12 修正）。
 */
export function blockRefText(linkpath: string, anchor: string): string {
	return `[[${linkpath}#^${anchor}]]`;
}

/** 拿不到 fileToLinktext 时的退化写法（如纯函数单测）：只取文件名。 */
export function fallbackLinkpath(file: string): string {
	return file.split("/").pop() ?? file;
}

// 笔记重构（拆分 / 移动 / 合并），统一入口：
//  - 拆分（生成新文件）：
//      ① 按大纲等级拆分：选 H1–H6，整篇按该层级切分为多篇，原段落替换为指向新文件的链接
//         （某级标题会包含其下所有更低级标题，直到下一个同级或更高级标题，H1/H2… 同理）
//      ② 仅拆分当前大纲：当前标题子树（到下一个同级标题为止）→ 新文件
//      ③ 拆分当前大纲及以下内容：从当前标题行到文末的全部内容 → 新文件
//  - 移动（追加到其它文件）：
//      ④ 仅移动当前大纲：当前标题子树 → 其它文件
//      ⑤ 移动当前大纲及以下内容：从当前标题行到文末的全部内容 → 其它文件
//  - 合并（删除原文件）：
//      ⑥ 合并整篇 → 其它文件
// 记录（均不触碰用户私有字段，只新增以下新属性，方便插件统计 / 监控）：
//  - 新文件 / 接收方写「来源」或「合并自」（来路）
//  - 源笔记（被拆分 / 移动的一方）写「拆分至」/「移动至」（去向），便于反向追踪
// 源处同时保留一行 wikilink 痕迹。
// 入口：命令面板「更好的仓库：笔记重构」（仅 Markdown 编辑器激活时可用）。
import { App, Modal, Notice, MarkdownView, MarkdownFileInfo, SuggestModal, TFile, normalizePath, Editor, parseYaml } from "obsidian";
import type VaultChangelog from "../main";
import { injectVcFeatureStyles } from "../ui/components";
import { NoteRefactorOutlineModal } from "./note-refactor-outline-modal";
import { ModalShell } from "../ui/modal-shell";
import { ChangelogEvent, ChangelogEventType } from "../events";
import { auditLog } from "../core/audit-log";
import { captureYearFolder, ensureCaptureSettings } from "../capture-inbox";
import { logWarn } from "../core/log";
// ⚠️ 五个纯函数已搬进 `core/outline-sections.ts`（为的是让「摘录自动分流」的核心逻辑
//    能脱离 obsidian 依赖进单测）。这里 import 进来继续供本文件内部使用，同时 re-export
//    出去，**保证既有调用点（含 note-refactor-core.ts）零改动**。
import {
	collectSubtree,
	collectLevelSections,
	applyRemovalsWithTrace,
	stripFrontmatter,
	sanitizeName,
} from "../core/outline-sections";
import { swallow } from '../core/swallow'
export { collectSubtree, collectLevelSections, applyRemovalsWithTrace, stripFrontmatter, sanitizeName };

/** 命令启动时捕获的上下文（避免弹窗期间编辑器状态变化导致不一致）。 */
interface RefactorContext {
	file: TFile;
	content: string;
	cursorLine: number;
}

type BlockMode = "subtree" | "headingBelow";

/** 在 lines 中，从 cursorLine 向上找到最近的一个标题（含光标所在行），返回其层级 / 起始行 / 文本。 */
export function findCurrentHeading(
	lines: string[],
	cursorLine: number,
): { level: number; startLine: number; text: string } | null {
	for (let i = cursorLine; i >= 0; i--) {
		const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
		if (m) return { level: m[1].length, startLine: i, text: m[2].trim() };
	}
	return null;
}

/** 生成 YAML 安全的单行标量（JSON 双引号字符串在 YAML 中合法）。 */
function yamlScalar(v: string): string {
	return JSON.stringify(v);
}

/**
 * 在笔记内容里写入 / 追加一个 frontmatter 属性。
 * append=true 时若已存在同名属性则把新值用「; 」拼接（用于多次拆分 / 移动来源累计）。
 * 不触碰任何用户私有字段（只新增 来源 / 合并自 / 拆分至 / 移动至 这类新属性）。
 */
export function upsertFrontmatter(content: string, key: string, value: string, append = false): string {
	// 前导 BOM 会让 /^---/ 失配 → 被误判成「没有 frontmatter」→ 在已有 frontmatter 之上
	// 再叠一块，产生重复 / 损坏的 YAML。先剥离 BOM，最后原样补回。
	const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
	const src = bom ? content.slice(1) : content;
	const fmMatch = src.match(/^---\n([\s\S]*?)\n---\n?/);
	const lines = fmMatch ? fmMatch[1].split("\n") : [];
	// 无 frontmatter 时整段原文即为正文
	const rest = fmMatch ? src.slice(fmMatch[0].length) : src;
	const idx = lines.findIndex((l) => l.startsWith(key + ":") || l.startsWith(key + " "));
	const newVal = yamlScalar(value);
	if (idx >= 0) {
		if (append) {
			const cur = lines[idx].replace(/^[^:]*:\s*/, "").replace(/^["']|["']$/g, "");
			if (cur && cur !== value) lines[idx] = `${key}: ${yamlScalar(cur + "; " + value)}`;
			else if (!cur) lines[idx] = `${key}: ${newVal}`;
		} else {
			lines[idx] = `${key}: ${newVal}`;
		}
	} else {
		lines.push(`${key}: ${newVal}`);
	}
	const fm = lines.join("\n");
	if (fmMatch) return `${bom}---\n${fm}\n---\n${rest}`;
	return `${bom}---\n${fm}\n---\n\n${rest}`;
}

/** 拆分 / 合并时允许从源笔记继承到新文件 / 目标文件的「安全」frontmatter 键。
 *  仅含共享型元数据（标签、别名、阅读状态相关），绝不包含用户私有字段
 *  （笔记状态 / 整理次数 / #归档 / [归档时间::]）与重组追踪字段（来源 / 合并自 / 拆分至 / 移动至）。 */
const SAFE_INHERIT_KEYS = [
	"tags", "aliases",
	"评分", "阅读进度", "阅读状态", "开始日期", "计划日期", "已读日期", "阅读优先级",
];

/** 把 YAML 数组 / 标量规整为字符串数组（用于 tags / aliases 并集）。 */
function asStrArray(v: unknown): string[] {
	if (Array.isArray(v)) return v.map((x) => String(x));
	if (typeof v === "string") return v.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
	if (v === undefined || v === null) return [];
	return [String(v)];
}

/** 从笔记原文解析 frontmatter 为对象（用 Obsidian 的 parseYaml，兼容块列表 / 行内列表）。无则 undefined。 */
export function parseFrontMatter(content: string): Record<string, any> | undefined {
	const m = content.match(/^---\n([\s\S]*?)\n---\n?/);
	if (!m) return undefined;
	try {
		return (parseYaml(m[1]) as Record<string, any>) ?? {};
	} catch {
		return undefined;
	}
}

/** 为「新拆分文件」生成应继承的 frontmatter YAML 片段（不含 --- 包裹）。无则空串。 */
export function inheritableFrontMatterYaml(sourceContent: string): string {
	const fm = parseFrontMatter(sourceContent);
	if (!fm) return "";
	const lines: string[] = [];
	const tags = asStrArray(fm.tags);
	if (tags.length) lines.push(`tags: [${tags.map(yamlScalar).join(", ")}]`);
	const aliases = asStrArray(fm.aliases);
	if (aliases.length) lines.push(`aliases: [${aliases.map(yamlScalar).join(", ")}]`);
	for (const k of ["评分", "阅读进度", "阅读状态", "开始日期", "计划日期", "已读日期", "阅读优先级"]) {
		const v = fm[k];
		if (v === undefined || v === null || v === "") continue;
		lines.push(`${k}: ${yamlScalar(String(v))}`);
	}
	return lines.join("\n");
}

/** 在原 frontmatter 中插入 / 覆盖一个原始 YAML 行（值原样写入，不做 JSON 转义，用于数组）。 */
function setRawFrontmatter(content: string, key: string, rawValue: string): string {
	const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
	let lines: string[];
	let rest: string;
	if (fmMatch) {
		lines = fmMatch[1].split("\n");
		rest = content.slice(fmMatch[0].length);
	} else {
		lines = [];
		rest = content;
	}
	const idx = lines.findIndex((l) => l.startsWith(key + ":") || l.startsWith(key + " "));
	if (idx >= 0) lines[idx] = `${key}: ${rawValue}`;
	else lines.push(`${key}: ${rawValue}`);
	const fm = lines.join("\n");
	if (fmMatch) return `---\n${fm}\n---\n${rest}`;
	return `---\n${fm}\n---\n\n${rest}`;
}

/**
 * 把源笔记的安全元数据并入目标笔记 frontmatter（tags 取并集，其余安全键仅在目标缺失时补齐）。
 * 目标原有的其它 frontmatter 字段全部保留，绝不删除 / 覆盖。返回合并后的目标完整内容。
 */
export function mergeSourceMetaIntoTarget(targetContent: string, sourceFm: Record<string, any> | undefined): string {
	if (!sourceFm) return targetContent;
	const tFm = parseFrontMatter(targetContent) ?? {};
	let out = targetContent;
	const targetTags = asStrArray(tFm.tags);
	const sourceTags = asStrArray(sourceFm.tags);
	if (sourceTags.length) {
		const unionTags = [...new Set([...targetTags, ...sourceTags])];
		out = setRawFrontmatter(out, "tags", `[${unionTags.map(yamlScalar).join(", ")}]`);
	}
	const targetAliases = asStrArray(tFm.aliases);
	const sourceAliases = asStrArray(sourceFm.aliases);
	if (sourceAliases.length && targetAliases.length === 0) {
		out = setRawFrontmatter(out, "aliases", `[${sourceAliases.map(yamlScalar).join(", ")}]`);
	}
	for (const k of ["评分", "阅读进度", "阅读状态", "开始日期", "计划日期", "已读日期", "阅读优先级"]) {
		const t = tFm[k];
		const s = sourceFm[k];
		if ((t === undefined || t === null || t === "") && s !== undefined && s !== null && s !== "") {
			out = setRawFrontmatter(out, k, yamlScalar(String(s)));
		}
	}
	return out;
}

/** 在指定目录下生成不重名的 .md 路径。 */
export async function ensureUniquePath(app: App, dir: string, name: string): Promise<string> {
	let base = name;
	let i = 2;
	for (;;) {
		const p = normalizePath(dir ? `${dir}/${base}.md` : `${base}.md`);
		if (!(await app.vault.adapter.exists(p))) return p;
		base = `${name} ${i++}`;
	}
}

/** 取路径末段（文件名，去扩展名），用于 wikilink 与提示。 */
export function basenameOf(p: string): string {
	return p.replace(/\.md$/i, "").split("/").pop() ?? p;
}

/** 目标笔记选择器（命令面板风格建议列表）。 */
export class FileSuggestModal extends SuggestModal<TFile> {
	constructor(
		app: App,
		private exclude: string,
		private onPick: (f: TFile) => void,
	) {
		super(app);
		this.setPlaceholder("选择目标笔记（输入可过滤）…");
	}
	getSuggestions(query: string): TFile[] {
		const q = query.toLowerCase();
		return this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path !== this.exclude && f.path.toLowerCase().includes(q))
			.slice(0, 50);
	}
	renderSuggestion(f: TFile, el: HTMLElement): void {
		el.setText(f.path);
	}
	onChooseSuggestion(f: TFile): void {
		this.onPick(f);
	}
}

export class NoteRefactorModal extends ModalShell {
	private lines: string[];
	private heading: { level: number; startLine: number; text: string } | null;

	constructor(
		private plugin: VaultChangelog,
		private ctx: RefactorContext,
	) {
		super(plugin.app);
		this.lines = ctx.content.split("\n");
		this.heading = findCurrentHeading(this.lines, ctx.cursorLine);
	}

	onOpen(): void {
		injectVcFeatureStyles();
		this.contentEl.addClass("vc-sm");
		// P8（2026-12-05）：收进外壳 —— 标题进壳头，出口（打开大纲视图 / 关闭）进底栏。
		const body = this.buildShell("笔记重构 · 按当前位置拆分 / 移动 / 合并", "split", { size: "lg" });
		const contentEl = body;

		const info = contentEl.createDiv({ cls: "vc-sm-info" });
		const headingText = this.heading
			? `H${this.heading.level}「${this.heading.text}」`
			: "（光标不在任何标题下，仅「按大纲等级拆分」可用）";
		info.createSpan({ cls: "vc-sm-info-path", text: this.ctx.file.path });
		info.createSpan({ text: `第 ${this.ctx.cursorLine + 1} 行` });
		info.createSpan({ text: `当前标题：${headingText}` });

		// P8（2026-12-05）：入口从正文顶部挪到底栏，正文直接从「大纲速览」开始。

		// 📑 大纲速览（2026-10-23 用户反馈"看不见大纲"）：有标题就列标题 + 每节字数，
		// 没有标题就给正文预览与总字数 —— 重构前先能判断"拆开会得到什么"。
		const outlineWrap = contentEl.createDiv({ cls: "vc-sm-outline-wrap" });
		void this.fillOutline(outlineWrap);

		// ── 拆分 ───────────────────────────────────────────────
		// 每个动作标注"这一刀大约多少字"：移动/拆分前最需要的就是量级判断（用户 2026-10-23）
		const whole = this.countChars(0, this.lines.length);
		const subRange = this.heading
			? collectSubtree(this.lines, this.heading.startLine, this.heading.level)
			: null;
		const subChars = subRange ? this.countChars(subRange.start, subRange.end) : 0;
		const belowChars = this.heading ? this.countChars(this.heading.startLine, this.lines.length) : 0;
		const size = (n: number): string => (n > 0 ? `（约 ${n} 字）` : "");

		this.addSection(contentEl, "拆分（生成新文件）");
		const splitOps = contentEl.createDiv({ cls: "vc-sm-ops" });
		this.addOp(
			splitOps,
			"按大纲等级拆分（H1–H6）",
			`把整篇按所选标题层级切分为多篇独立笔记${size(whole)}；原段落替换为指向新文件的链接，新文件记录「来源」、原笔记记录「拆分至」。所选层级的标题会包含其下所有更低级标题。`,
			() => this.screenSplitByLevel(),
		);
		this.addOp(
			splitOps,
			"仅拆分当前大纲",
			this.heading
				? `把 ${headingText} 及其子大纲（到下一个同级标题为止）${size(subChars)}拆成独立笔记，记录「来源」/「拆分至」。`
				: "需将光标置于某个标题下。",
			this.heading ? () => this.screenSplit("subtree") : undefined,
		);
		this.addOp(
			splitOps,
			"拆分当前大纲及以下内容",
			this.heading
				? `从 ${headingText} 所在行到文末的全部内容（含之后所有标题）${size(belowChars)}拆成独立笔记，记录「来源」/「拆分至」。`
				: "需将光标置于某个标题下。",
			this.heading ? () => this.screenSplit("headingBelow") : undefined,
		);

		// ── 移动 ───────────────────────────────────────────────
		this.addSection(contentEl, "移动（追加到其它文件）");
		const moveOps = contentEl.createDiv({ cls: "vc-sm-ops" });
		this.addOp(
			moveOps,
			"仅移动当前大纲",
			this.heading
				? `把 ${headingText} 子树（到下一个同级标题为止）${size(subChars)}追加到另一篇笔记末尾，目标记录「合并自」、原笔记记录「移动至」。`
				: "需将光标置于某个标题下。",
			this.heading
				? () => new FileSuggestModal(this.app, this.ctx.file.path, (t) => this.doMove("subtree", t)).open()
				: undefined,
		);
		this.addOp(
			moveOps,
			"移动当前大纲及以下内容",
			this.heading
				? `从 ${headingText} 所在行到文末的全部内容${size(belowChars)}追加到另一篇笔记末尾，目标记录「合并自」、原笔记记录「移动至」。`
				: "需将光标置于某个标题下。",
			this.heading
				? () => new FileSuggestModal(this.app, this.ctx.file.path, (t) => this.doMove("headingBelow", t)).open()
				: undefined,
		);

		// ── 合并 ───────────────────────────────────────────────
		this.addSection(contentEl, "合并（删除原文件）");
		const mergeOps = contentEl.createDiv({ cls: "vc-sm-ops" });
		this.addOp(
			mergeOps,
			"合并整篇 → 其它文件",
			`把当前整篇笔记内容${size(whole)}追加到另一篇笔记末尾，并删除原文件；目标记录「合并自」。`,
			() => new FileSuggestModal(this.app, this.ctx.file.path, (t) => this.showMergeConfirm(t)).open(),
		);

		// P8：底栏出口
		const spacer = this.footEl.createDiv({ cls: "vc-shell-foot-spacer" });
		spacer.style.setProperty("flex", "1");
		const jumpBtn = this.footEl.createEl("button", { cls: "vc-sm-jump-outline", text: "打开大纲视图（可勾选多个标题）" });
		jumpBtn.addEventListener("click", () => {
			this.close();
			new NoteRefactorOutlineModal(this.plugin, this.ctx.file).open();
		});
		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.addEventListener("click", () => this.close());
	}

	/** 粗略字数（非空白字符数）——只用于给用户一个量级判断。 */
	private countChars(start: number, end: number): number {
		const text = this.lines.slice(start, Math.max(end, start)).join("\n");
		return (text.match(/[^\s]/g) ?? []).length;
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-sm");
	}

	/** 把一次显式重构操作记入事件流（看板「重组·合并·拆分」卡 + 文件徽章据此监控）。
	 *  失败仅打日志，不影响已完成的笔记改动。 */
	/**
	 * 确认执行前，从实时编辑器 / 磁盘重新读取源文件最新内容，避免用「打开弹窗时的快照」整篇覆盖、
	 * 从而吞掉弹窗期间发生的编辑或外部改动。
	 * 优先取当前激活且为同一文件的编辑器缓冲（含未保存编辑），否则回退读盘；读取失败则保留原快照。
	 */
	private async refreshLive(): Promise<void> {
		try {
			let content: string | null = null;
			const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
			if (view && view.file && view.file.path === this.ctx.file.path && view.editor) {
				content = view.editor.getValue();
			}
			if (content === null) {
				content = await this.app.vault.read(this.ctx.file);
			}
			if (typeof content === "string") {
				this.lines = content.split("\n");
				// 标题锚点随实时内容重新推导（光标行不变），保证拆分/移动区间落在最新文本上。
				this.heading = findCurrentHeading(this.lines, this.ctx.cursorLine);
			}
		} catch (e) {
		  // 读取失败：回退到打开时的快照，避免崩溃（最坏情况仍是旧行为）。
		  swallow('commands/note-refactor:silent', e)
		}
	}

	private async recordEvent(type: ChangelogEventType, paths: string[], note: string): Promise<void> {
		try {
			const ev: ChangelogEvent = {
				id:
					(crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ??
					`ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
				type,
				date: new Date().toISOString().slice(0, 10),
				paths,
				note,
				createdAt: Date.now(),
				source: "manual",
				status: "confirmed",
			};
			await this.plugin.events.add(ev);
		} catch (e) {
			console.error("[笔记重构] 记录事件失败", e);
		}
	}

	/**
	 * 填「大纲速览」区块。
	 *  - 有标题：按层级缩进列出标题，右侧带**每节字数**（该标题行到下一个标题之间）；
	 *  - 无标题：显示正文前几行 + 总字数，并说明此时只能用「按大纲等级拆分」/整篇合并移动。
	 * 读盘失败不阻塞弹窗其余部分（最坏情况只剩标题列表）。
	 */
	private async fillOutline(wrap: HTMLElement): Promise<void> {
		const hs = this.app.metadataCache.getFileCache(this.ctx.file)?.headings ?? [];
		let content = "";
		try {
			content = await this.app.vault.cachedRead(this.ctx.file);
		} catch (e) {
		  /* 读不到就只按标题渲染 */
		  swallow('commands/note-refactor:silent', e)
		}
		const lines = content.split("\n");
		const countChars = (s: string): number => (s.match(/[^\s]/g) ?? []).length;
		if (hs.length > 0) {
			wrap.createDiv({ cls: "vc-sm-section", text: "📑 大纲速览（每节字数）" });
			const list = wrap.createDiv({ cls: "vc-sm-outline" });
			for (let i = 0; i < hs.length; i++) {
				const start = hs[i].position.start.line;
				const end = i + 1 < hs.length ? hs[i + 1].position.start.line : lines.length;
				const seg = lines.slice(start, Math.max(end, start + 1)).join("\n");
				const row = list.createDiv({ cls: "vc-sm-outline-row" });
				row.style.paddingInlineStart = `${Math.max(0, hs[i].level - 1) * 12}px`;
				row.createSpan({
					cls: "vc-sm-outline-text",
					text: `${"· ".repeat(Math.max(0, hs[i].level - 1))}H${hs[i].level} ${hs[i].heading}`,
				});
				row.createSpan({ cls: "vc-sm-outline-words", text: `${countChars(seg)} 字` });
			}
			wrap.createDiv({
				cls: "vc-sm-hint",
				text: `共 ${hs.length} 个标题 · 全文 ${countChars(content)} 字 · 当前光标 ${this.ctx.cursorLine + 1} 行`,
			});
			return;
		}
		wrap.createDiv({ cls: "vc-sm-section", text: "📑 正文速览（此笔记没有标题）" });
		const box = wrap.createDiv({ cls: "vc-sm-body-preview" });
		for (const l of lines.slice(0, 8)) box.createDiv({ cls: "vc-sm-body-line", text: l.length > 0 ? l : " " });
		wrap.createDiv({
			cls: "vc-sm-hint",
			text: `全文 ${countChars(content)} 字 · ${lines.length} 行。没有标题时只能用「按大纲等级拆分」或整篇合并 / 移动。`,
		});
	}

	private addSection(root: HTMLElement, title: string): void {
		root.createDiv({ cls: "vc-sm-section", text: title });
	}

	private addOp(root: HTMLElement, title: string, desc: string, onClick?: () => void): void {
		const btn = root.createEl("button", { cls: "vc-sm-op" });
		btn.createSpan({ cls: "vc-sm-op-title", text: title });
		btn.createSpan({ cls: "vc-sm-op-desc", text: desc });
		if (!onClick) {
			btn.disabled = true;
			btn.addClass("is-disabled");
		} else {
			btn.addEventListener("click", onClick);
		}
	}

	/** 计算待搬移的文本块（已剥离可能混入的源 frontmatter）。 */
	private computeBlock(mode: BlockMode): { text: string; start: number; end: number } | null {
		if (!this.heading) return null;
		if (mode === "subtree") {
			const { start, end } = collectSubtree(this.lines, this.heading.startLine, this.heading.level);
			return { text: stripFrontmatter(this.lines.slice(start, end).join("\n")), start, end };
		}
		// headingBelow：从当前大纲行到文末（含之后所有标题）
		const start = this.heading.startLine;
		const end = this.lines.length;
		return { text: stripFrontmatter(this.lines.slice(start, end).join("\n")), start, end };
	}

	/** 源笔记移除 [start,end) 区间后，并在原处插入可选的 wikilink 痕迹。 */
	private remainingSource(start: number, end: number, trace: string | null): string {
		const before = this.lines.slice(0, start);
		const after = this.lines.slice(end);
		const mid = trace ? [trace] : [];
		return [...before, ...mid, ...after]
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.replace(/^\n+|\n+$/g, "");
	}

	private suggestName(mode: BlockMode): string {
		if (this.heading) return sanitizeName(this.heading.text);
		return sanitizeName("拆分自_" + this.ctx.file.basename);
	}

	private buildPreview(block: { text: string } | null): HTMLElement {
		const pre = document.createElement("div");
		pre.className = "vc-sm-preview";
		if (!block || !block.text.trim()) {
			pre.textContent = "（无可拆分内容）";
			return pre;
		}
		const lines = block.text.split("\n");
		const head = lines.slice(0, 6).join("\n");
		const tail = lines.length > 6 ? `\n…（共 ${lines.length} 行）` : "";
		pre.textContent = head + tail;
		return pre;
	}

	private backButton(): HTMLButtonElement {
		const b = document.createElement("button");
		b.textContent = "← 返回";
		b.className = "vc-sm-back";
		b.addEventListener("click", () => this.onOpen());
		return b;
	}

	/** 单段拆分配置屏：预览 + 文件名输入 + 确认。 */
	private screenSplit(mode: BlockMode): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-sm");
		const label = mode === "subtree" ? "仅拆分当前大纲" : "拆分当前大纲及以下内容";
		contentEl.createEl("h3", { text: `✂️ ${label}` });
		const block = this.computeBlock(mode);
		contentEl.appendChild(this.buildPreview(block));

		const row = contentEl.createDiv({ cls: "vc-sm-row" });
		row.createSpan({ text: "新文件名：" });
		const input = row.createEl("input", { type: "text", value: this.suggestName(mode) });
		input.addClass("vc-sm-input");
		input.addEventListener("keydown", (e) => {
			if ((e as KeyboardEvent).key === "Enter") ok.click();
		});

		const actions = contentEl.createDiv({ cls: "vc-sm-actions" });
		actions.appendChild(this.backButton());
		const ok = actions.createEl("button", { cls: "mod-cta", text: "创建并拆分" });
		ok.addEventListener("click", async () => {
			await this.performSplit(mode, input.value.trim());
		});
	}

	/**
	 * 拆分新文件的落点。
	 * 开启「拆分入箱」时落到收件箱年份目录，否则沿用源笔记所在目录（旧行为）。
	 * 任何异常都回落到原有行为，绝不让拆分因为收件箱不可用而失败。
	 */
	private async resolveSplitDir(): Promise<string> {
		const fallback = this.ctx.file.parent?.path ?? "";
		try {
			const cfg = ensureCaptureSettings(this.plugin.settings);
			if (!cfg.splitToCapture) return fallback;
			const folder = captureYearFolder(cfg.root, new Date());
			const app = this.plugin.app;
			if (!(await app.vault.adapter.exists(folder))) {
				await app.vault.createFolder(folder);
			}
			return folder;
		} catch (e) {
			logWarn("[笔记重构] 收件箱目录不可用，回落到源目录", String(e));
			return fallback;
		}
	}

	/**
	 * 预览用的目标位置文案（同步版本，逻辑须与 resolveSplitDir 保持一致）。
	 * 之所以单独一份：预览是在同步函数里画的，没法 await。
	 */
	private previewDirLabel(): string {
		try {
			const cfg = ensureCaptureSettings(this.plugin.settings);
			if (cfg.splitToCapture) return captureYearFolder(cfg.root, new Date());
		} catch (e) {
		  /* 落回默认文案 */
		  swallow('commands/note-refactor:silent', e)
		}
		return this.ctx.file.parent?.path || "仓库根";
	}

	private async performSplit(mode: BlockMode, rawName: string): Promise<void> {
		await this.refreshLive();
		const block = this.computeBlock(mode);
		if (!block || !block.text.trim()) {
			new Notice("没有可拆分的内容");
			return;
		}
		const name = sanitizeName(rawName || this.suggestName(mode));
		const dir = await this.resolveSplitDir();
		const newPath = await ensureUniquePath(this.app, dir, name);
		const sourcePath = this.ctx.file.path;
		const sourceContent = this.lines.join("\n");
		const inh = inheritableFrontMatterYaml(sourceContent);
		let newContent = block.text;
		if (inh) newContent = `---\n${inh}\n---\n\n${newContent}`;
		newContent = upsertFrontmatter(newContent, "来源", sourcePath);
		const trace = `> 本段已拆分至 [[${basenameOf(newPath)}]]`;
		let newSource = this.remainingSource(block.start, block.end, trace);
		newSource = upsertFrontmatter(newSource, "拆分至", newPath, true);
		try {
			await this.app.vault.create(newPath, newContent);
			await this.app.vault.modify(this.ctx.file, newSource);
			await this.recordEvent("split", [sourcePath, newPath], `拆分：${this.ctx.file.basename} → ${basenameOf(newPath)}`);
			auditLog.record({
				op: "refactor",
				files: [sourcePath, newPath],
				ok: true,
				detail: `拆分：${sourcePath} → ${newPath}`,
			});
			new Notice(`已拆分到 ${newPath}` + (inh ? "（已继承源标签/状态）" : ""));
			this.close();
		} catch (e) {
			new Notice("拆分失败：" + String(e));
		}
	}

	/** 按大纲等级拆分：选层级 → 预览 → 确认。 */
	private screenSplitByLevel(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-sm");
		contentEl.createEl("h3", { text: "✂️ 按大纲等级拆分" });
		const hint = contentEl.createDiv({ cls: "vc-sm-hint" });
		hint.textContent =
			"把整篇按所选标题层级切分为多篇独立笔记。原笔记中每段会被替换为一行指向新文件的链接；每个新文件记录「来源」，原笔记记录「拆分至」。所选层级的标题会包含其下所有更低级标题，直到下一个同级或更高级标题。";
		const levels = contentEl.createDiv({ cls: "vc-sm-levels" });
		const preview = contentEl.createDiv({ cls: "vc-sm-preview" });
		preview.createSpan({ text: "（请选择要拆分的标题层级）" });
		const actions = contentEl.createDiv({ cls: "vc-sm-actions" });
		actions.appendChild(this.backButton());
		const ok = actions.createEl("button", { cls: "mod-cta", text: "拆分" });
		ok.disabled = true;

		let chosen: { level: number; sections: ReturnType<typeof collectLevelSections> } | null = null;

		const refreshPreview = (): void => {
			preview.empty();
			if (!chosen) {
				preview.createSpan({ text: "（请选择要拆分的标题层级）" });
				ok.disabled = true;
				return;
			}
			if (chosen.sections.length === 0) {
				preview.createSpan({ text: `该笔记没有 H${chosen.level} 标题。` });
				ok.disabled = true;
				return;
			}
			ok.disabled = false;
			const count = preview.createDiv();
			count.createSpan({
				cls: "vc-sm-count",
				text: `将拆分为 ${chosen.sections.length} 个文件（位于 ${this.previewDirLabel()}）：`,
			});
			const list = count.createDiv();
			list.style.margin = "6px 0 0";
			list.style.display = "flex";
			list.style.flexDirection = "column";
			list.style.gap = "2px";
			for (const s of chosen.sections.slice(0, 12)) {
				list.createSpan({ cls: "vc-sm-hint", text: `· ${s.title}` });
			}
			if (chosen.sections.length > 12) {
				list.createSpan({ cls: "vc-sm-hint", text: `…等共 ${chosen.sections.length} 篇` });
			}
		};

		for (let L = 1; L <= 6; L++) {
			const btn = levels.createEl("button", { cls: "vc-sm-level", text: `H${L}` });
			btn.addEventListener("click", () => {
				chosen = { level: L, sections: collectLevelSections(this.lines, L) };
				levels.findAll(".vc-sm-level").forEach((b) => b.removeClass("is-active"));
				btn.addClass("is-active");
				refreshPreview();
			});
		}

		ok.addEventListener("click", async () => {
			if (chosen) {
				// 放到异步回调里解析：本屏幕是同步函数，不能在布置 UI 时 await
				await this.performSplitByLevel(chosen.level, await this.resolveSplitDir());
			}
		});
	}

	private async performSplitByLevel(level: number, dir: string): Promise<void> {
		await this.refreshLive();
		const sourcePath = this.ctx.file.path;
		const inh = inheritableFrontMatterYaml(this.lines.join("\n"));
		// 基于「确认时的实时内容」重新计算分节，而非打开弹窗时的快照。
		const sections = collectLevelSections(this.lines, level);
		if (sections.length === 0) {
			new Notice(`笔记重构：未找到 H${level} 标题，已取消。`);
			return;
		}
		const removals: { start: number; end: number; trace: string }[] = [];
		const newPaths: string[] = [];
		try {
			for (const s of sections) {
				const name = sanitizeName(s.title) || `拆分_H${level}`;
				const newPath = await ensureUniquePath(this.app, dir, name);
				let newContent = stripFrontmatter(s.text);
				if (inh) newContent = `---\n${inh}\n---\n\n${newContent}`;
				newContent = upsertFrontmatter(newContent, "来源", sourcePath);
				await this.app.vault.create(newPath, newContent);
				newPaths.push(newPath);
				removals.push({ start: s.start, end: s.end, trace: `> 本段已拆分至 [[${basenameOf(newPath)}]]` });
			}
			let newSource = applyRemovalsWithTrace(this.lines, removals);
			newSource = upsertFrontmatter(newSource, "拆分至", newPaths.join("; "), true);
			await this.app.vault.modify(this.ctx.file, newSource);
			await this.recordEvent("split", [sourcePath, ...newPaths], `按 H${level} 拆分 ${sections.length} 篇`);
			auditLog.record({
				op: "refactor",
				files: [sourcePath, ...newPaths],
				ok: true,
				detail: `按 H${level} 拆分：${sourcePath} → ${sections.length} 篇`,
			});
			new Notice(`已按大纲拆分为 ${sections.length} 个文件` + (inh ? "（已继承源标签/状态）" : ""));
			this.close();
		} catch (e) {
			new Notice("拆分失败：" + String(e));
		}
	}

	private async doMove(mode: BlockMode, target: TFile): Promise<void> {
		await this.refreshLive();
		const block = this.computeBlock(mode);
		if (!block || !block.text.trim()) {
			new Notice("没有可移动的内容");
			return;
		}
		if (target.path === this.ctx.file.path) {
			new Notice("不能移动到自身");
			return;
		}
		const sourcePath = this.ctx.file.path;
		const targetContent = await this.app.vault.read(target);
		const merged = targetContent.replace(/\s*$/, "") + "\n\n" + block.text;
		const newTarget = upsertFrontmatter(merged, "合并自", sourcePath, true);
		const trace = `> 本段已移动至 [[${target.basename}]]`;
		let newSource = this.remainingSource(block.start, block.end, trace);
		newSource = upsertFrontmatter(newSource, "移动至", target.path, true);
		try {
			await this.app.vault.modify(target, newTarget);
			await this.app.vault.modify(this.ctx.file, newSource);
			await this.recordEvent("reorg", [sourcePath, target.path], `移动：${this.ctx.file.basename} → ${target.basename}`);
			auditLog.record({
				op: "refactor",
				files: [sourcePath, target.path],
				ok: true,
				detail: `移动：${sourcePath} → ${target.path}`,
			});
			new Notice(`已移动到 ${target.path}`);
			this.close();
		} catch (e) {
			new Notice("移动失败：" + String(e));
		}
	}

	private showMergeConfirm(target: TFile): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-sm");
		contentEl.createEl("h3", { text: "确认合并并删除原文件？" });
		const warn = contentEl.createDiv({ cls: "vc-sm-warn" });
		warn.createSpan({
			text: `将把整篇「${this.ctx.file.path}」追加到「${target.path}」末尾，然后把原文件移入 Obsidian 回收站（可恢复，不会硬删除）。目标笔记会记录「合并自」属性。`,
		});
		const actions = contentEl.createDiv({ cls: "vc-sm-actions" });
		const cancel = actions.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.onOpen());
		const ok = actions.createEl("button", { cls: "mod-warning", text: "确认合并" });
		ok.addEventListener("click", async () => {
			await this.doMergeWhole(target);
		});
	}

	private async doMergeWhole(target: TFile): Promise<void> {
		if (target.path === this.ctx.file.path) {
			new Notice("不能合并到自己");
			return;
		}
		await this.refreshLive();
		const sourcePath = this.ctx.file.path;
		const sourceContent = stripFrontmatter(this.lines.join("\n"));
		const targetContent = await this.app.vault.read(target);
		// 合并前先把源笔记的安全元数据并入目标（tags 并集、目标缺失的安全键补齐），避免源 frontmatter 被直接丢弃。
		const sourceFm = parseFrontMatter(this.lines.join("\n"));
		const mergedTarget = mergeSourceMetaIntoTarget(targetContent, sourceFm);
		const merged = mergedTarget.replace(/\s*$/, "") + "\n\n" + sourceContent;
		const newTarget = upsertFrontmatter(merged, "合并自", sourcePath, true);
		const inherited = !!inheritableFrontMatterYaml(this.lines.join("\n"));
		let wroteTarget = false;
		try {
			await this.app.vault.modify(target, newTarget);
			wroteTarget = true;
			// 安全铁律：显式 useTrash=true，保证原文件进回收站可恢复，绝不硬删除用户笔记。
			await this.app.vault.delete(this.ctx.file, true);
			await this.recordEvent("merge", [sourcePath, target.path], `合并：${this.ctx.file.basename} → ${target.basename}`);
			auditLog.record({
				op: "refactor",
				files: [sourcePath, target.path],
				ok: true,
				detail: `合并：${sourcePath} → ${target.path}（原文件已移入回收站）`,
			});
			new Notice(`已合并到 ${target.path}，原文件已移入回收站（可恢复）` + (inherited ? "（已合并源标签/状态到目标）" : ""));
			this.close();
		} catch (e) {
			// 如实告知：内容可能已追加到目标笔记，只差删除原文件这一步失败，
			// 不能笼统报「合并失败」，否则用户会以为内容没写进去而重复操作。
			// 半成功也要留痕：内容已写入目标、只是删源失败，审计里必须看得出「已写入」
			auditLog.record({
				op: "refactor",
				files: [sourcePath, target.path],
				ok: false,
				detail: wroteTarget
					? `合并半完成：内容已写入 ${target.path}，但删除原文件失败（${String(e)}）`
					: `合并失败：${String(e)}`,
			});
			new Notice(
				wroteTarget
					? `内容已写入「${target.path}」，但删除原文件失败，请手动处理「${sourcePath}」。${String(e)}`
					: "合并失败：" + String(e),
			);
		}
	}
}

/** 注册笔记重构命令（仅在 Markdown 编辑器激活时可用）。命令 id 保持不变以保留用户热键。 */
export function registerNoteRefactorCommands(plugin: VaultChangelog): void {
	plugin.addCommand({
		id: "split-merge-note",
		// 命名统一（2026-10-23）：与「笔记重构 · 大纲选择」配对，
		// 说明这个入口是**按光标当前位置**给动作，避免两个都叫"笔记重构"分不清。
		name: "更好的仓库：笔记重构（按当前位置）",
		editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
			const file = view.file;
			if (!file) {
				new Notice("请先打开一个笔记");
				return;
			}
			const cursorLine = editor.getCursor().line;
			const content = editor.getValue();
			new NoteRefactorModal(plugin, { file, content, cursorLine }).open();
		},
	});
}
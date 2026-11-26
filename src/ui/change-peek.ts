/**
 * 「点变更行 → 看这段改了什么」小面板（2026-10-07）。
 *
 * 为什么需要它：内联 diff 只把行染成绿色 / 琥珀色，用户跳过去**只能看到"这里有改动"，
 * 看不到改了什么内容** —— 染色解决不了这个信息缺口。
 *
 * 设计约束（用户拍板）：
 *   · **默认关闭**，走设置开关 editorDiffTapPeek。不打开 = 完全回到原来的行为（只染色）。
 *   · **移动端用底部小卡片，不是模态** —— 模态一关上下文就没了，这里要"看一眼继续读"。
 *   · 面板只读：**不写文件、不改文档**。
 *
 * 「改前」怎么来的：在基线全文（core/stable-baseline 的 StableBaseline.content）里
 * 找与当前行最相近的行。这是**近似匹配**而非完整 diff 算法 —— 对"改了几个字"够用，
 * 也免得引入 diff 依赖。匹配不上就诚实显示"新增"。
 */
import { Notice, Platform } from "obsidian";
import { diffWords } from "../backends/diff";

/** 参与「改前」匹配的最大行数（再多就只显示新增，避免长段落卡住）。 */
const MATCH_MAX_LINES = 30;
/** 相似度阈值：低于它就不认为"改前是这一行"，按新增处理。 */
const MATCH_THRESHOLD = 0.26;
/** 行号锚定窗口（± 行）：先在点击位置附近找旧行，避免同款短行匹配到文档别处。 */
const MATCH_WINDOW = 12;

export interface PeekInfo {
	/** 变更类型 */
	kind: "新增 / 修改" | "修改（行内小改动）" | "移动 / 复制（与基线重复）";
	/** 基线说明（日期 · 版本号），没有则为空串 */
	baseline: string;
	/** 当前这几行的文本 */
	now: string;
	/** 匹配到的改前行（可能为空 = 纯新增） */
	before: string;
	/** 行区间（1 起，含） */
	startLine: number;
	endLine: number;
}

/**
 * 两段文本的相似度：基于 diff 引擎（`diffWords`）的词/字级改动比例，
 * 与行内 diff 用同一套口径（V6 2026-10-14：原自研"最长公共子串"与 diff.ts 形成两套"改前"判定，
 * 着色口径可能不一致；现统一到 diff 引擎，消除双口径）。返回 1 - 改动字符数/较长串长度。
 */
function similarity(a: string, b: string): number {
	if (!a && !b) return 1;
	if (!a || !b) return 0;
	const dw = diffWords(a, b);
	// 只统计非空白字符：tokenize 会把 CJK 整段替换成空格再单独切出来，
	// 两行长度不同时这些「空格 token」会被算成一删一增（实测让中文短行相似度直接变负）。
	let changed = 0;
	let total = 0;
	for (const p of dw) {
		const len = p.text.replace(/\s/g, "").length;
		total += len;
		if (p.type !== "eq") changed += len;
	}
	if (total === 0) return a === b ? 1 : 0;
	return 1 - changed / total;
}

/**
 * 在基线全文里为每一行找最相近的旧行。
 * 只取前 MATCH_MAX_LINES 行，且先按长度粗筛，避免 O(n×m) 在大文档上卡住。
 */
export function findBefore(
	baselineContent: string,
	nowLines: string[],
	hintLine?: number,
): string {
	const base = baselineContent.split("\n");
	if (!base.length || !nowLines.length) return "";
	const take = nowLines.slice(0, MATCH_MAX_LINES);
	const out: (string | null)[] = [];
	for (let i = 0; i < take.length; i++) {
		const t = take[i].trim();
		if (!t) {
			out.push("");
			continue;
		}
		// 位置锚定：以当前行号为先在附近窗口找；窗口没命中再全文兜底（应对整块搬移）。
		const at = hintLine ? hintLine + i : 0;
		const windowed: string[] =
			at > 0
				? base.slice(Math.max(0, at - 1 - MATCH_WINDOW), Math.min(base.length, at + MATCH_WINDOW))
				: base;
		let bestScore = 0;
		let bestLine = "";
		const scan = (pool: string[]): void => {
			for (const b of pool) {
				const bt = b.trim();
				if (!bt) continue;
				// 粗筛放宽：短行加 `~~` / `<u>` 后长度差会变大，原 0.6 太严。
				if (Math.abs(bt.length - t.length) > Math.max(12, t.length * 0.8)) continue;
				const score = similarity(t, bt);
				if (score > bestScore) {
					bestScore = score;
					bestLine = b;
				}
			}
		};
		scan(windowed);
		if (bestScore < MATCH_THRESHOLD && windowed !== base) scan(base);
		out.push(bestScore >= MATCH_THRESHOLD ? bestLine : null);
	}
	// 全部匹配不上 = 真·新增，返回空串（保持既有语义）；
	// 部分匹配上时保留 `……` 占位，让「改前 / 改后」逐行对齐，不再看起来像整段新内容。
	if (!out.some((x) => x !== null)) return "";
	return out.map((x) => (x === null ? "……" : x)).join("\n");
}

/**
 * 小卡片。刻意**不是 Modal**：模态会抢焦点并遮住正文，而这里的诉求是"看一眼，接着读"。
 * 桌面浮在右下，移动端贴底（手指够得着）。
 */
export class ChangePeekPanel {
	private el: HTMLElement | null = null;

	/** 打开（重复调用先关旧的 —— 同一时刻只允许一个）。 */
	open(parent: HTMLElement, info: PeekInfo): void {
		this.close();
		const card = parent.createDiv({
			cls: "vc-chpeek" + (Platform.isMobile ? " is-mobile" : ""),
		});
		card.setAttribute("role", "dialog");
		card.setAttribute("aria-label", "这段改了什么");
		this.el = card;

		const head = card.createDiv({ cls: "vc-chpeek-head" });
		head.createSpan({ cls: "vc-chpeek-kind", text: info.kind });
		const where =
			info.startLine === info.endLine
				? `第 ${info.startLine} 行`
				: `第 ${info.startLine}–${info.endLine} 行`;
		head.createSpan({ cls: "vc-chpeek-where", text: where });
		const close = head.createEl("button", { cls: "vc-chpeek-x", text: "✕" });
		close.title = "关闭";
		close.addEventListener("click", () => this.close());

		if (info.baseline) {
			card.createDiv({ cls: "vc-chpeek-base", text: info.baseline });
			card.createDiv({
				cls: "vc-chpeek-note",
				text: "对比的是最近一个非今日版本，不是上一次保存；当天改动都跟这一版比。",
			});
		}
		if (info.before) {
			card.createDiv({ cls: "vc-chpeek-label", text: "改前" });
			card.createDiv({ cls: "vc-chpeek-old", text: info.before });
		}
		card.createDiv({ cls: "vc-chpeek-label", text: info.before ? "改后" : "这段内容" });
		card.createDiv({ cls: "vc-chpeek-new", text: info.now });

		const foot = card.createDiv({ cls: "vc-chpeek-foot" });
		const copy = foot.createEl("button", { cls: "vc-chpeek-btn", text: "复制这段" });
		copy.addEventListener("click", () => {
			void navigator.clipboard?.writeText(info.now);
			new Notice("已复制这段内容");
		});
		// 卡片本身不拦截滚动：只有按钮吃事件，其余点按穿透给编辑器
		card.addEventListener("mousedown", (e) => e.stopPropagation());
	}

	close(): void {
		this.el?.remove();
		this.el = null;
	}

	get opened(): boolean {
		return !!this.el;
	}
}

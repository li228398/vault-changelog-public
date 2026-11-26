// 「仅差异」视图：暂存区行内预览 与 日历当日面板 共用的一份渲染器。
//
// 为什么单独一份：
//   此前暂存区视图（staging-view）与双栏弹窗（export-staging-modal）各有一份 renderDiff，
//   而日历当日面板还没有。再复制一份就是第三份，配色/折叠行为迟早各走各的。
//
// 规则（2026-10-21 用户拍板）：
//   ① **只显示差异**，相同内容折叠成一行「⋯ 相同内容 N 行」，不铺全文；
//   ② 默认只渲染前 N 个变更行（默认 40），超出给「展开全部」——新增文件整篇都是 + 行，
//      不折叠的话一屏全被它占满，比"看全文"还难受；
//   ③ 无基线（新增文件）时差异天然是整篇 + 行，用 note 说明"这是新增内容"，不再用原文样式。

import { diffLinesStructured } from "../backends/diff";

export interface DiffLiteOptions {
	/** 初始最多渲染多少个变更行（+/- 合计）。默认 40。 */
	limit?: number;
	/** 没有差异时的提示。 */
	sameText?: string;
	/** 差异块上方的说明（如"该文件此前未导出过，以下为新增内容"）。 */
	note?: string;
}

type Entry =
	| { kind: "del" | "add"; text: string }
	| { kind: "gap"; n: number };

/** 单次比对的硬上限：超大文件的全量 LCS 会 O(n²) 卡主线程。 */
const MAX_COMPARE_LINES = 1200;

function linesOf(s: string): string[] {
	if (!s) return [];
	return s.replace(/\r\n/g, "\n").split("\n");
}

function buildEntries(oldText: string, newText: string): { entries: Entry[]; truncated: boolean } {
	let a = linesOf(oldText);
	let b = linesOf(newText);
	let truncated = false;
	if (a.length > MAX_COMPARE_LINES || b.length > MAX_COMPARE_LINES) {
		a = a.slice(0, MAX_COMPARE_LINES);
		b = b.slice(0, MAX_COMPARE_LINES);
		truncated = true;
	}

	const hunks = diffLinesStructured(a.join("\n"), b.join("\n"));
	const entries: Entry[] = [];
	let gap = 0;
	let seenChange = false;

	for (const h of hunks) {
		if (h.type === "equal") {
			gap += linesOf(h.old ?? "").length;
			continue;
		}
		// 第一个 change 之前、以及两个 change 之间的相同内容，折成一行占位；
		// 末尾的相同内容不再提示（"以下 N 行相同"没有信息量）。
		if (gap > 0) entries.push({ kind: "gap", n: gap });
		gap = 0;
		seenChange = true;
		const dels = linesOf(h.old ?? "");
		const adds = linesOf(h.new ?? "");
		for (const t of dels) entries.push({ kind: "del", text: t });
		for (const t of adds) entries.push({ kind: "add", text: t });
	}

	if (!seenChange) return { entries: [], truncated };
	return { entries, truncated };
}

/**
 * 全文视图：用户主动切到「全文」时才用。
 * 默认仍是差异——全文只作为可切换的备选，不作为默认展示。
 */
export function renderPlainText(host: HTMLElement, text: string, note?: string): void {
	host.empty();
	if (note) host.createDiv({ cls: "vc-diff-note", text: note });
	if (!text) {
		host.createDiv({ cls: "vc-diff-empty", text: "内容为空。" });
		return;
	}
	const wrap = host.createDiv({ cls: "vc-diff-full" });
	wrap.textContent = text.slice(0, 20000) + (text.length > 20000 ? "\n…（内容过长，已截断）" : "");
}

/**
 * 把两段文本的差异渲染进 host（先清空 host）。
 * @returns 变更行总数（不含占位行）
 */
export function renderDiffLite(
	host: HTMLElement,
	oldText: string | null | undefined,
	newText: string,
	opts: DiffLiteOptions = {},
): number {
	host.empty();
	const limit = opts.limit ?? 40;
	const { entries, truncated } = buildEntries(oldText ?? "", newText ?? "");

	if (opts.note) {
		host.createDiv({ cls: "vc-diff-note", text: opts.note });
	}
	if (truncated) {
		host.createDiv({
			cls: "vc-diff-note",
			text: `文件较大，仅比对前 ${MAX_COMPARE_LINES} 行。`,
		});
	}

	if (!entries.length) {
		host.createDiv({ cls: "vc-diff-empty", text: opts.sameText ?? "与基线内容一致，没有可显示的差异。" });
		return 0;
	}

	const total = entries.filter((e) => e.kind !== "gap").length;
	const wrap = host.createDiv({ cls: "vc-diff" });
	const draw = (max: number) => {
		wrap.empty();
		let used = 0;
		let stopped = false;
		for (const e of entries) {
			if (stopped) break;
			if (e.kind === "gap") {
				// 占位行不占"变更行"配额，但被截断后不再显示（避免出现"还有 3 行相同"的尾注）
				wrap.createDiv({ cls: "vc-diff-gap", text: `⋯ 相同内容 ${e.n} 行` });
				continue;
			}
			if (used >= max) {
				stopped = true;
				break;
			}
			used++;
			const isAdd = e.kind === "add";
			const row = wrap.createDiv({ cls: "vc-diff-line " + (isAdd ? "is-add" : "is-del") });
			row.textContent = (isAdd ? "+ " : "- ") + (e.text === "" ? " " : e.text);
		}
		if (stopped) {
			const btn = wrap.createEl("button", {
				cls: "vc-diff-more",
				text: `展开全部 ${total} 行（还有 ${total - max} 行）`,
			});
			btn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				draw(Number.MAX_SAFE_INTEGER);
			});
		}
	};
	draw(limit);
	return total;
}

// 「重复片段对照」模态：把「凭什么说这两处重复」摊开给用户看。
// ------------------------------------------------------------------
// 为什么需要它：
//   判重发生在**归一化空间**（忽略标点 / 空白 / 全半角 / 大小写），所以两处「原文」未必逐字相同。
//   用户看到两处同色高亮，会自然发问「它们真的一样吗 / 哪里不一样」——本模态就是回答这个：
//     · 相同（真正构成重复）的部分：同色淡底
//     · 被归一化**忽略**的差异（多出的标点 / 空格 / 全半角 / 大小写）：虚线下划线标出
//     · 同为有效字符却不相同（正常不会出现）：红底 —— 出现即说明这两处并非完全重复
// 无输入框、无确认按钮：纯查看，任意关闭，不产生任何副作用。
import { App } from "obsidian";
import { alignByNormalize, type AlignKind, type DupGroup } from "../core/doc-dup";
import { ModalShell } from "./modal-shell";

export interface DocDupCompareModalOptions {
	/** 每处出现的短标签（如 `L1·257`），与 group.occurrences 顺序一一对应 */
	labels: string[];
	/** 点「跳到该处」时回调（由视图负责跳转，模态不碰编辑器） */
	onJump?: (index: number) => void;
}

/** 归一化对齐结果 → 单侧 DOM 片段。 */
interface Run {
	cls: string;
	text: string;
}

function clsFor(kind: AlignKind): string {
	if (kind === "same") return "vc-dcmp-same";
	if (kind === "diff") return "vc-dcmp-diff";
	return "vc-dcmp-ignored";
}

/** 相邻同类片段合并，避免一个字符一个 span（175 字会产生上百个节点）。 */
function pushRun(list: Run[], cls: string, text: string): void {
	const last = list[list.length - 1];
	if (last && last.cls === cls) last.text += text;
	else list.push({ cls, text });
}

function renderRuns(box: HTMLElement, runs: Run[]): void {
	if (!runs.length) {
		box.createSpan({ cls: "vc-dcmp-ignored", text: "（空）" });
		return;
	}
	for (const r of runs) box.createSpan({ cls: r.cls, text: r.text });
}

/**
 * 渲染「结论 + 图例 + 左右并排」到给定容器。
 * 独立导出（不依赖 Modal），便于在 jsdom 里直接做渲染契约测试。
 */
export function renderCompareBody(
	box: HTMLElement,
	left: { label: string; text: string },
	right: { label: string; text: string },
): void {
	box.empty();
	const align = alignByNormalize(left.text, right.text);

	// ── 结论：先说清楚"为什么算重复" ──
	const verdict = box.createDiv({ cls: "vc-dcmp-verdict" });
	verdict.createSpan({
		cls: `vc-dcmp-mark ${align.normalizedEqual ? "is-same" : "is-diff"}`,
		text: align.normalizedEqual ? "归一化后完全一致" : "归一化后并不完全一致",
	});
	const detail = align.normalizedEqual
		? `忽略标点 / 空白 / 全半角 / 大小写后逐字相同；共忽略 ${align.ignoredLeft + align.ignoredRight} 字（左 ${align.ignoredLeft} / 右 ${align.ignoredRight}）。`
		: `有 ${align.differences} 处有效字符不同 —— 这不该出现在同一组里，请把这条贡献回问题反馈。`;
	verdict.createSpan({ cls: "vc-dcmp-verdict-sub", text: detail });

	// ── 图例 ──
	// 图例的类名刻意用 is-* 前缀，不要与正文里的 vc-dcmp-same / vc-dcmp-ignored 撞（否则 querySelector 会串）
	const legend = box.createDiv({ cls: "vc-dcmp-legend" });
	const chip = (state: string, text: string, tip: string) => {
		const span = legend.createSpan({ cls: `vc-dcmp-legend-item ${state}`, text });
		span.setAttribute("title", tip);
	};
	chip("is-same", "相同", "归一化后逐字相同，即构成「重复」的部分");
	chip("is-ignored", "被忽略", "被归一化丢掉的标点 / 空格 / 全半角 / 大小写差异，判重时按规则忽略");

	// ── 左右并排 ──
	const grid = box.createDiv({ cls: "vc-dcmp-grid" });
	const cols = [left, right].map((side) => {
		const col = grid.createDiv({ cls: "vc-dcmp-col" });
		col.createDiv({ cls: "vc-dcmp-colhead", text: side.label });
		return col.createDiv({ cls: "vc-dcmp-text" });
	});

	const runsL: Run[] = [];
	const runsR: Run[] = [];
	for (const p of align.pieces) {
		if (p.left) pushRun(runsL, clsFor(p.kind), p.left);
		if (p.right) pushRun(runsR, clsFor(p.kind), p.right);
	}
	renderRuns(cols[0], runsL);
	renderRuns(cols[1], runsR);
}

export class DocDupCompareModal extends ModalShell {
	private rightIndex: number;

	constructor(
		app: App,
		private group: DupGroup,
		private opts: DocDupCompareModalOptions,
	) {
		super(app);
		this.rightIndex = 1;
	}

	onOpen(): void {
		const body = this.buildShell("重复片段对照", "copy");
		this.modalEl.addClass("vc-dcmp-modal");
		this.renderInto(body);
	}

	private labelOf(i: number): string {
		return this.opts.labels[i] ?? `第 ${i + 1} 处`;
	}

	private renderInto(body: HTMLElement): void {
		body.empty();
		const n = this.group.occurrences.length;
		if (n < 2) {
			body.createDiv({ cls: "vc-dcmp-verdict-sub", text: "这一组只有一处出现，无需对照。" });
			return;
		}
		// 出现位置多于两处时，左固定第 1 处，右侧给一个分段选择器挑"跟哪一处比"
		if (n > 2) {
			const picker = body.createDiv({ cls: "vc-dcmp-picker" });
			picker.createSpan({ cls: "vc-dcmp-picker-label", text: `左侧固定 ${this.labelOf(0)}，对照：` });
			for (let i = 1; i < n; i++) {
				const btn = picker.createEl("button", { cls: "vc-dcmp-pick", text: this.labelOf(i) });
				if (i === this.rightIndex) btn.addClass("is-active");
				btn.addEventListener("click", () => {
					this.rightIndex = i;
					this.renderInto(body);
				});
			}
		}

		const left = this.group.occurrences[0];
		const right = this.group.occurrences[Math.min(this.rightIndex, n - 1)];
		const wrap = body.createDiv({ cls: "vc-dcmp-wrap" });
		renderCompareBody(
			wrap,
			{ label: this.labelOf(0), text: left.raw },
			{ label: this.labelOf(this.rightIndex), text: right.raw },
		);

		// 底部：双向跳转 + 关闭
		const jumpL = this.footEl.createEl("button", { text: `跳到 ${this.labelOf(0)}` });
		jumpL.addEventListener("click", () => this.opts.onJump?.(0));
		const jumpR = this.footEl.createEl("button", { text: `跳到 ${this.labelOf(this.rightIndex)}` });
		jumpR.addEventListener("click", () => this.opts.onJump?.(this.rightIndex));
		const close = this.footEl.createEl("button", { cls: "mod-cta", text: "关闭" });
		close.addEventListener("click", () => this.close());
	}
}

/**
 * 整理台：自动分类 + 顺位编号的操作界面。
 *
 * 信息架构（R12）：标题栏 + 反色动作子卡 + 预览明细 + 底部操作栏。
 * 交互：先选动作 → 看预览 → 确认 → 执行 → 可整批撤销。全程 dry-run 优先。
 *
 * 样式遵循 R10 / R13：视觉属性内联 !important 兜底；布局属性内联但**不带** important，
 * 以免阻断 7.2 移动端 @media 覆写。动作卡用 flex-wrap 自动在窄屏改为纵向。
 */

import { App, Notice, TFolder } from "obsidian";
import { ModalShell, buildShellCard, markShellCardSelected } from "./modal-shell";
import { confirmAction } from "./confirm";
import type VaultChangelogPlugin from "../main";
import {
	collectCandidates,
	buildOrganizePlan,
	applyOrganize,
	undoOrganize,
	discoverTopLevelNumberingRoots,
	type OrganizePlan,
	type OrganizeRecord,
	type OrganizeStep,
	type NumberingMode,
} from "../commands/auto-organize";
import type { ClassifyCandidate } from "../core/auto-classify";
import { describeMatch } from "../core/auto-classify";
import { normPath, isUnderRoot, basenameOf } from "../core/auto-number";

type ActionKey = "classify" | "refix" | "assign";

interface ActionDef {
	key: ActionKey;
	title: string;
	icon: string;
	desc: string;
	/** 执行时的编号模式；classify 用 assign（移动后给未编号的按新父目录发号） */
	numbering: NumberingMode;
	doClassify: boolean;
}

const ACTIONS: ActionDef[] = [
	{
		key: "classify",
		title: "自动分类",
		icon: "folder-input",
		desc: "按规则把笔记移到目标文件夹；未编号的草稿 / PDF 完全不受影响。",
		numbering: "assign",
		doClassify: true,
	},
	{
		key: "refix",
		title: "重算编号",
		icon: "list-ordered",
		desc: "校正已有编号：把错位/外来的编号重新挂到当前父目录下。未编号文件不动。",
		numbering: "refix",
		doClassify: false,
	},
	{
		key: "assign",
		title: "分配编号",
		icon: "plus-circle",
		desc: "只给「还没有编号」的笔记顺位发号（最大编号 + 1）。已编号的一律不动。",
		numbering: "assign",
		doClassify: false,
	},
];

export class AutoOrganizeModal extends ModalShell {
	private plugin: VaultChangelogPlugin;
	private app2: App;

	private loading = true;
	private cands: ClassifyCandidate[] = [];
	private existingPaths: string[] = [];
	private existingFolders: string[] = [];

	private action: ActionKey = "classify";
	private plan: OrganizePlan | null = null;
	private planError = "";
	/** 执行结果摘要；非空时显示结果页而非预览 */
	private resultText = "";
	private busy = false;
	/** 限定作用范围：仅在该文件夹子树内整理/编号（右键菜单入口）。为空 = 全库。 */
	private scopeRoot?: string;

	constructor(plugin: VaultChangelogPlugin, scopeRoot?: string) {
		super(plugin.app);
		this.plugin = plugin;
		this.app2 = plugin.app;
		this.scopeRoot = scopeRoot ? normPath(scopeRoot) : undefined;
	}

	onOpen(): void {
		const title = this.scopeRoot
			? `整理台：${basenameOf(this.scopeRoot)}`
			: "整理台：自动分类 / 顺位编号";
		this.buildShell(title, "folder-tree");
		this.render();
		void this.loadData();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	// ─────────────────────────── 数据 ───────────────────────────

	private async loadData(): Promise<void> {
		try {
			const s = this.plugin.settings;
			const all = this.app2.vault.getAllLoadedFiles();
			this.existingPaths = all.map((f) => f.path);
			this.existingFolders = all.filter((f) => f instanceof TFolder).map((f) => f.path);
			this.cands = collectCandidates(this.app2, {
				trackExtensions: s.trackExtensions,
				ignoreFolders: s.ignoreFolders,
			});
			if (this.scopeRoot) {
				const r = this.scopeRoot;
				this.cands = this.cands.filter((c) => c.path === r || isUnderRoot(r, c.path));
			}
		} catch (e) {
			this.planError = "扫描库失败：" + (e instanceof Error ? e.message : String(e));
		} finally {
			this.loading = false;
			this.recompute();
		}
	}

	private get cfg() {
		return this.plugin.settings.autoOrganize;
	}

	/** 计算当前动作的预览计划（纯 dry-run，不改动任何文件）。 */
	private recompute(): void {
		this.plan = null;
		this.planError = "";
		if (this.loading) return void this.render();

		const cfg = this.cfg;
		const hasRules = (cfg.rules ?? []).some((r) => r.enabled);
		// 整库操作时自动发现编号根（任何以数字开头的顶层文件夹），无需用户手动配置。
		const roots = this.scopeRoot
			? [this.scopeRoot]
			: [...(cfg.numbering.roots ?? []), ...discoverTopLevelNumberingRoots(this.plugin.app, cfg.numbering)];
		const hasRoots = roots.length > 0;

		// 当前选中动作不可用时，自动回退到第一个可用动作（避免一打开就满屏报错）
		let def = ACTIONS.find((a) => a.key === this.action)!;
		if (def.doClassify ? !hasRules : !hasRoots) {
			const fb = ACTIONS.find((a) => (a.doClassify ? hasRules : hasRoots));
			if (fb) {
				def = fb;
				this.action = fb.key;
			}
		}
		if (def.doClassify && !hasRules) {
			this.planError = "还没有启用任何分类规则。请到「设置 → 整理与编号」里添加规则。";
			return void this.render();
		}
		if (!def.doClassify && !hasRoots) {
			this.planError = this.scopeRoot
				? "该文件夹下没有可编号的内容。"
				: "还没有可用的编号根：库根下没有以数字开头的顶层文件夹，也未手动配置编号根。请到「设置 → 整理与编号」里添加，或把顶层文件夹改成数字开头。";
			return void this.render();
		}

		this.plan = buildOrganizePlan({
			candidates: this.cands,
			existingPaths: this.existingPaths,
			existingFolders: this.existingFolders,
			opts: {
				classify: def.doClassify,
				numbering: def.numbering,
				rules: cfg.rules ?? [],
				numberingConfig: { ...cfg.numbering, roots },
				maxMoves: cfg.maxMoves || 200,
				excludedTags: this.plugin.settings.excludedTags ?? [],
			},
		});
		this.render();
	}

	// ─────────────────────────── 渲染 ───────────────────────────

	private render(): void {
		const body = this.bodyEl;
		body.empty();
		this.footEl.empty();

		if (this.loading) {
			const load = body.createDiv();
			load.textContent = "正在扫描库…";
			load.style.setProperty("padding", "24px 12px");
			load.style.setProperty("text-align", "center", "important");
			load.style.setProperty("font-size", "13px", "important");
			load.style.setProperty("opacity", "0.7", "important");
			this.renderFootEmpty();
			return;
		}

		if (this.resultText) {
			this.renderResult(body);
			this.renderFootResult();
			return;
		}

		this.renderActions(body);
		this.renderPreview(body);
		this.renderFootMain();
	}

	/** 动作卡区：三张大卡，当前选中的高亮 */
	private renderActions(body: HTMLElement): void {
		const cfg = this.cfg;
		const hasRules = (cfg.rules ?? []).some((r) => r.enabled);
		const hasRoots = (this.scopeRoot ? [this.scopeRoot] : cfg.numbering.roots ?? []).length > 0;

		if (this.scopeRoot) {
			const scope = body.createDiv();
			scope.textContent = `作用于：${this.scopeRoot}`;
			scope.style.setProperty("font-size", "12px", "important");
			scope.style.setProperty("opacity", "0.7", "important");
			scope.style.setProperty("margin", "0 0 10px");
		}

		const wrap = body.createDiv();
		wrap.style.setProperty("display", "flex");
		wrap.style.setProperty("flex-wrap", "wrap");
		wrap.style.setProperty("gap", "10px");

		for (const def of ACTIONS) {
			const disabled = def.doClassify ? !hasRules : !hasRoots;
			const card = buildShellCard({
				title: def.title,
				icon: def.icon,
				subtitle: disabled ? "未配置，请先到设置里添加" : def.desc,
				onClick: disabled
					? undefined
					: () => {
							if (this.action === def.key) return;
							this.action = def.key;
							this.recompute();
						},
			});
			card.style.setProperty("flex", "1 1 200px");
			card.style.setProperty("min-width", "180px");
			if (disabled) {
				card.style.setProperty("opacity", "0.55", "important");
				card.style.setProperty("cursor", "not-allowed", "important");
			} else if (this.action === def.key) {
				markShellCardSelected(card);
			}
			wrap.appendChild(card);
		}
	}

	/** 预览区：统计 + 明细 + 跳过原因 */
	private renderPreview(body: HTMLElement): void {
		const area = body.createDiv();
		area.style.setProperty("margin-top", "12px");

		if (this.planError) {
			const hint = area.createDiv();
			hint.textContent = "⚠ " + this.planError;
			hint.style.setProperty("font-size", "13px", "important");
			hint.style.setProperty("padding", "10px 12px");
			hint.style.setProperty("border-radius", "8px", "important");
			hint.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-amber, #c98a2e) 14%, var(--background-primary))",
				"important",
			);
			hint.style.setProperty(
				"border",
				"1px solid color-mix(in srgb, var(--vc-amber, #c98a2e) 45%, transparent)",
				"important",
			);
			hint.style.setProperty("color", "var(--text-normal)", "important");
			return;
		}

		const plan = this.plan;
		if (!plan) return;

		// ── 统计条 ──
		const stat = area.createDiv();
		stat.style.setProperty("display", "flex");
		stat.style.setProperty("flex-wrap", "wrap");
		stat.style.setProperty("gap", "14px");
		stat.style.setProperty("margin-bottom", "8px");
		stat.style.setProperty("font-size", "13px", "important");
		stat.style.setProperty("color", "var(--text-normal)", "important");
		const stats: [string, number][] = [
			["移动", plan.stats.moved],
			["重命名", plan.stats.renamed],
			["新建目录", plan.stats.toCreate],
		];
		for (const [label, n] of stats) {
			const s = stat.createSpan();
			s.textContent = `${label} ${n}`;
			if (n > 0) s.style.setProperty("font-weight", "600", "important");
			else s.style.setProperty("opacity", "0.5", "important");
		}

		// ── 明细 ──
		if (plan.steps.length === 0) {
			const empty = area.createDiv();
			empty.textContent = "没有需要改动的内容。当前库已经是这个动作的目标状态。";
			empty.style.setProperty("padding", "14px 12px");
			empty.style.setProperty("font-size", "13px", "important");
			empty.style.setProperty("opacity", "0.7", "important");
		} else {
			const list = area.createDiv();
			list.style.setProperty("max-height", "46vh");
			list.style.setProperty("overflow-y", "auto");
			list.style.setProperty("border-radius", "8px", "important");
			list.style.setProperty(
				"border",
				"1px solid var(--background-modifier-border)",
				"important",
			);
			const MAX_SHOW = 60;
			for (const step of plan.steps.slice(0, MAX_SHOW)) {
				list.appendChild(this.renderRow(step));
			}
			if (plan.steps.length > MAX_SHOW) {
				const more = list.createDiv();
				more.textContent = `… 还有 ${plan.steps.length - MAX_SHOW} 项，执行时会一并处理`;
				more.style.setProperty("padding", "8px 12px");
				more.style.setProperty("font-size", "12px", "important");
				more.style.setProperty("opacity", "0.65", "important");
			}
		}

		// ── 跳过提示（可折叠说明，不占用主视线）──
		const skipNotes: string[] = [];
		if (plan.badRules.length > 0) skipNotes.push(`${plan.badRules.length} 条规则的正则无法解析，已忽略`);
		for (const s of plan.numberingSkipped) {
			skipNotes.push(`${skipLabel(s.reason)} ${s.count} 项`);
		}
		const noMatch = plan.classifySkipped.filter((s) => s.reason === "no-match").length;
		if (noMatch > 0) skipNotes.push(`${noMatch} 个文件未命中任何规则（保持原位）`);
		if (skipNotes.length > 0) {
			const note = area.createDiv();
			note.textContent = "未改动：" + skipNotes.join(" · ");
			note.style.setProperty("margin-top", "8px");
			note.style.setProperty("font-size", "12px", "important");
			note.style.setProperty("opacity", "0.6", "important");
			note.title = skipNotes.join("\n");
		}
	}

	/** 单条变更行：原路径 → 新路径 + 右侧原因标签 */
	private renderRow(step: OrganizeStep): HTMLElement {
		const row = document.createElement("div");
		row.style.setProperty("display", "flex");
		row.style.setProperty("flex-wrap", "wrap");
		row.style.setProperty("align-items", "center");
		row.style.setProperty("gap", "6px");
		row.style.setProperty("padding", "7px 12px");
		row.style.setProperty("font-size", "12px", "important");
		row.style.setProperty(
			"border-bottom",
			"1px solid color-mix(in srgb, var(--background-modifier-border) 55%, transparent)",
			"important",
		);

		const from = row.createSpan();
		from.textContent = step.from;
		from.style.setProperty("opacity", "0.6", "important");
		from.style.setProperty("min-width", "0");
		from.style.setProperty("flex", "1 1 240px");
		from.style.setProperty("overflow", "hidden");
		from.style.setProperty("text-overflow", "ellipsis");
		from.style.setProperty("white-space", "nowrap", "important");
		from.title = step.from;

		const arrow = row.createSpan();
		arrow.textContent = "→";
		arrow.style.setProperty("opacity", "0.5", "important");
		arrow.style.setProperty("flex-shrink", "0");

		const to = row.createSpan();
		to.textContent = step.to;
		to.style.setProperty("color", "var(--text-normal)", "important");
		to.style.setProperty("min-width", "0");
		to.style.setProperty("flex", "1 1 240px");
		to.style.setProperty("overflow", "hidden");
		to.style.setProperty("text-overflow", "ellipsis");
		to.style.setProperty("white-space", "nowrap", "important");
		to.title = step.to;

		const tag = row.createSpan();
		tag.textContent = step.ruleName
			? `规则：${step.ruleName}`
			: step.seq
				? `编号 ${step.seq.join(".")}`
				: "移动";
		tag.style.setProperty("margin-left", "auto");
		tag.style.setProperty("flex-shrink", "0");
		tag.style.setProperty("font-size", "11px", "important");
		tag.style.setProperty("padding", "1px 7px");
		tag.style.setProperty("border-radius", "999px", "important");
		if (step.seq) {
			tag.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-moss) 20%, transparent)",
				"important",
			);
			tag.style.setProperty("color", "var(--vc-moss)", "important");
		} else {
			tag.style.setProperty(
				"background",
				"color-mix(in srgb, var(--background-modifier-border) 60%, transparent)",
				"important",
			);
			tag.style.setProperty("color", "var(--text-muted)", "important");
		}
		return row;
	}

	private renderResult(body: HTMLElement): void {
		const box = body.createDiv();
		box.style.setProperty("padding", "14px 12px");
		box.style.setProperty("border-radius", "8px", "important");
		box.style.setProperty(
			"background",
			"color-mix(in srgb, var(--vc-moss) 12%, var(--background-primary))",
			"important",
		);
		box.style.setProperty(
			"border",
			"1px solid color-mix(in srgb, var(--vc-moss) 40%, transparent)",
			"important",
		);
		box.style.setProperty("font-size", "13px", "important");
		box.style.setProperty("line-height", "1.7");
		box.style.setProperty("white-space", "pre-line", "important");
		box.style.setProperty("color", "var(--text-normal)", "important");
		box.textContent = this.resultText;
	}

	// ─────────────────────────── 底栏 ───────────────────────────

	private button(text: string, opts: { cta?: boolean; warn?: boolean; disabled?: boolean; onClick: () => void }): HTMLElement {
		const btn = document.createElement("button");
		btn.textContent = text;
		if (opts.cta) btn.className = "mod-cta";
		if (opts.warn) btn.className = "mod-warning";
		btn.disabled = !!opts.disabled;
		btn.style.setProperty("cursor", opts.disabled ? "not-allowed" : "pointer", "important");
		if (opts.disabled) btn.style.setProperty("opacity", "0.5", "important");
		btn.addEventListener("click", opts.onClick);
		return btn;
	}

	private renderFootEmpty(): void {
		this.footEl.appendChild(
			this.button("关闭", { onClick: () => this.close() }),
		);
	}

	private renderFootMain(): void {
		const plan = this.plan;
		const n = plan?.steps.length ?? 0;
		if (this.plugin.lastOrganizeRecord) {
			this.footEl.appendChild(
				this.button("撤销上次整理", {
					warn: true,
					disabled: this.busy,
					onClick: () => void this.doUndo(),
				}),
			);
		}
		this.footEl.appendChild(
			this.button(n > 0 ? `执行（${n} 项）` : "执行", {
				cta: true,
				disabled: n === 0 || this.busy,
				onClick: () => void this.doApply(),
			}),
		);
		this.footEl.appendChild(this.button("关闭", { onClick: () => this.close() }));
	}

	private renderFootResult(): void {
		if (this.plugin.lastOrganizeRecord) {
			this.footEl.appendChild(
				this.button("撤销本次整理", {
					warn: true,
					disabled: this.busy,
					onClick: () => void this.doUndo(),
				}),
			);
		}
		this.footEl.appendChild(
			this.button("返回", { disabled: this.busy, onClick: () => {
				this.resultText = "";
				this.recompute();
			} }),
		);
		this.footEl.appendChild(this.button("关闭", { onClick: () => this.close() }));
	}

	// ─────────────────────────── 执行 / 撤销 ───────────────────────────

	private async doApply(): Promise<void> {
		const plan = this.plan;
		if (!plan || plan.steps.length === 0) return;
		const def = ACTIONS.find((a) => a.key === this.action)!;

		const parts: string[] = [];
		if (plan.stats.moved > 0) parts.push(`移动 ${plan.stats.moved} 项`);
		if (plan.stats.renamed > 0) parts.push(`重命名 ${plan.stats.renamed} 项`);
		if (plan.stats.toCreate > 0) parts.push(`新建 ${plan.stats.toCreate} 个目录`);
		const summary = parts.join(" / ");

		const ok = await confirmAction(
			this.app2,
			`即将执行「${def.title}」：${summary}。\n\n` +
				`· 只移动与改名，不删除、不修改笔记内容\n` +
				`· 目标已存在同名文件时跳过，绝不覆盖\n` +
				`· 未编号的草稿 / 图片 / PDF 不会受到任何影响\n` +
				`· 执行后可用「撤销上次整理」整批还原`,
			{ title: "确认执行", confirmText: "执行", cancelText: "再看看" },
		);
		if (!ok) return;

		this.busy = true;
		this.render();
		this.plugin.suppressRenameRenumber = true;
		try {
			const record = await applyOrganize(this.app2, plan, def.title);
			this.plugin.lastOrganizeRecord = record;
			const lines = [`「${def.title}」完成：成功 ${record.applied.length} 项。`];
			if (record.createdFolders.length > 0) {
				lines.push(`新建目录 ${record.createdFolders.length} 个。`);
			}
			if (record.failed.length > 0) {
				lines.push(`${record.failed.length} 项未改动（多为目标已存在同名文件）。`);
			}
			lines.push("可用底部「撤销本次整理」整批还原。");
			this.resultText = lines.join("\n");
			new Notice(`整理台：${def.title}完成，改动 ${record.applied.length} 项`);
			this.plugin.store.refresh();
		} catch (e) {
			this.resultText = "执行失败：" + (e instanceof Error ? e.message : String(e));
		} finally {
			this.plugin.suppressRenameRenumber = false;
			this.busy = false;
			this.render();
		}
	}

	private async doUndo(): Promise<void> {
		const rec = this.plugin.lastOrganizeRecord;
		if (!rec) return;
		const ok = await confirmAction(
			this.app2,
			`确定撤销「${rec.label}」？\n将把 ${rec.applied.length} 项还原到整理前的路径。\n（本次新建的空目录会保留，需要手动删除）`,
			{ title: "撤销整理", confirmText: "撤销", cancelText: "取消" },
		);
		if (!ok) return;

		this.busy = true;
		this.render();
		this.plugin.suppressRenameRenumber = true;
		try {
			const n = await undoOrganize(this.app2, rec);
			this.plugin.lastOrganizeRecord = null;
			this.resultText = `已撤销「${rec.label}」，还原 ${n} 项。`;
			new Notice(`整理台：已撤销，还原 ${n} 项`);
			this.plugin.store.refresh();
		} catch (e) {
			this.resultText = "撤销失败：" + (e instanceof Error ? e.message : String(e));
		} finally {
			this.plugin.suppressRenameRenumber = false;
			this.busy = false;
			this.render();
		}
	}
}

/** 编号跳过原因的中文标签 */
function skipLabel(reason: string): string {
	switch (reason) {
		case "unnumbered":
			return "未编号（隐形，未改动）";
		case "no-parent-seq":
			return "父目录无编号";
		case "over-limit":
			return "超出编号上限";
		case "out-of-root":
			return "不在编号根内";
		default:
			return reason;
	}
}

/** 供其它 UI（如设置页）复用：规则的一句话摘要 */
export function ruleSummary(rule: { match: Parameters<typeof describeMatch>[0]; target: string }): string {
	return `${describeMatch(rule.match)} → ${rule.target}`;
}

/**
 * 收件箱内的「分流规则」面板（BH-29）。
 *
 * 用户原话：「收件箱可以设置分流规则而不必必须打开设置页面」。
 *
 * 为什么单独一个模态而不是抽屉：本仓的视图切换成本高（收件箱是 TAB 主视图，
 * 抽抽屉会把列表挤窄），而规则编辑已经是模态（`RuleEditorModal`），
 * 中间再嵌一层抽屉会出现「抽屉里弹模态」的层级问题。
 *
 * 复用而非重写：列表只是「读 → 改 → saveSettings」的薄壳，
 * 真正的字段编辑仍走 `RuleEditorModal`，与设置页同一套校验。
 *
 * 视觉沿用本仓模态惯例（设置页规则区同款内联样式兜底）：
 * 本环境下 `.vc-*` 类偶被主题压制，关键布局一律 element.style。
 */

import { App } from "obsidian";
import type VaultChangelog from "../main";
import { DEFAULT_NUMBERING_CONFIG } from "../core/auto-number";
import { describeMatch, type ClassifyRule } from "../core/auto-classify";
import type { AutoOrganizeSettings } from "../settings";
import { ModalShell } from "./modal-shell";
import { collectFolderPaths, RuleEditorModal } from "./rule-editor-modal";
import { confirmAction } from "./confirm";
import { openMoreMenu, type MoreMenuItem } from "./more-menu";
import { ensureCaptureSettings, normCaptureRoot } from "../capture-inbox";

export class CaptureRulesModal extends ModalShell {
	private plugin: VaultChangelog;
	private onChange: () => void;

	constructor(app: App, plugin: VaultChangelog, onChange: () => void = () => {}) {
		super(app);
		this.plugin = plugin;
		this.onChange = onChange;
	}

	onOpen(): void {
		this.buildShell("分流规则", "filter");
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	// ── 配置读写 ────────────────────────────────────────────

	private ao(): AutoOrganizeSettings {
		const s = this.plugin.settings;
		if (!s.autoOrganize) {
			s.autoOrganize = {
				rules: [],
				numbering: { ...DEFAULT_NUMBERING_CONFIG },
				maxMoves: 200,
			};
		}
		const ao = s.autoOrganize;
		if (!Array.isArray(ao.rules)) ao.rules = [];
		if (!ao.numbering) ao.numbering = { ...DEFAULT_NUMBERING_CONFIG };
		return ao;
	}

	/** 顺序即优先级：落盘前把 order 同步成下标，避免设置页与视图看到的顺序不一致。 */
	private async persist(): Promise<void> {
		this.ao().rules.forEach((r, i) => {
			r.order = i;
		});
		await this.plugin.saveSettings();
		this.onChange();
		this.render();
	}

	// ── 渲染 ───────────────────────────────────────────────

	private render(): void {
		const body = this.bodyEl;
		body.empty();
		this.footEl.empty();
		const ao = this.ao();

		const hint = body.createDiv();
		hint.textContent =
			"规则按顺序匹配，命中即移动（只移动、不改正文、不覆盖同名文件）。"
			+ "「生效范围」留空 = 全库——只想管收件箱的话别忘了填范围。";
		hint.style.setProperty("font-size", "11px", "important");
		hint.style.setProperty("opacity", "0.65", "important");
		hint.style.setProperty("line-height", "1.5");
		hint.style.setProperty("margin-bottom", "10px");

		if (ao.rules.length === 0) {
			const empty = body.createDiv();
			empty.textContent = "还没有规则。点下方「+ 新建规则」创建第一条；没规则时收件箱只能手动处理或忽略。";
			empty.style.setProperty("padding", "14px 12px");
			empty.style.setProperty("font-size", "12px", "important");
			empty.style.setProperty("opacity", "0.7", "important");
			empty.style.setProperty("border-radius", "8px", "important");
			empty.style.setProperty("background", "var(--background-secondary)", "important");
		}

		ao.rules.forEach((rule, idx) => this.renderRuleRow(body, rule, idx, ao.rules.length));

		// ── 底栏 ──
		this.footEl.appendChild(this.footButton("+ 新建规则", () => this.openEditor(null)));
		this.footEl.appendChild(this.footButton("完成", () => this.close(), true));
	}

	private renderRuleRow(
		parent: HTMLElement,
		rule: ClassifyRule,
		idx: number,
		total: number,
	): void {
		const row = parent.createDiv();
		row.style.setProperty("display", "flex");
		row.style.setProperty("flex-wrap", "wrap");
		row.style.setProperty("align-items", "flex-start");
		row.style.setProperty("gap", "4px 8px");
		row.style.setProperty("padding", "8px 10px");
		row.style.setProperty("margin-bottom", "6px");
		row.style.setProperty("border-radius", "8px", "important");
		row.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		row.style.setProperty("background", "var(--background-secondary)", "important");
		row.style.setProperty("cursor", "pointer", "important");
		if (!rule.enabled) row.style.setProperty("opacity", "0.55", "important");

		// 启用开关
		const box = row.createEl("input", { type: "checkbox" });
		box.checked = rule.enabled;
		box.title = rule.enabled ? "已启用，点击停用" : "已停用，点击启用";
		box.setAttribute("aria-label", `启用规则 ${rule.name || "未命名规则"}`);
		box.style.setProperty("cursor", "pointer", "important");
		box.style.setProperty("flex-shrink", "0");
		box.style.setProperty("margin-top", "2px");
		box.addEventListener("click", (e) => e.stopPropagation());
		box.addEventListener("change", () => {
			rule.enabled = box.checked;
			void this.persist();
		});

		// 主区：名称 / 条件 → 目标 / 范围
		const main = row.createDiv();
		main.style.setProperty("flex", "1 1 200px");
		main.style.setProperty("min-width", "0");

		const nameEl = main.createDiv();
		nameEl.textContent = rule.name || "（未命名规则）";
		nameEl.style.setProperty("font-size", "13px", "important");
		nameEl.style.setProperty("font-weight", "600", "important");
		nameEl.style.setProperty("color", "var(--text-normal)", "important");

		const descEl = main.createDiv();
		descEl.textContent = `${describeMatch(rule.match)}　→　${rule.target || "（未填目标）"}`;
		descEl.style.setProperty("font-size", "11px", "important");
		descEl.style.setProperty("opacity", "0.75", "important");
		descEl.style.setProperty("word-break", "break-word");

		const scopeEl = main.createDiv();
		scopeEl.textContent =
			rule.scopes.length === 0
				? "范围：全库（⚠ 会影响收件箱以外的文件）"
				: `范围：${rule.scopes.join("、")}${rule.recurse ? "（含子文件夹）" : "（仅直接子项）"}`;
		scopeEl.style.setProperty("font-size", "11px", "important");
		scopeEl.style.setProperty("opacity", "0.55", "important");
		scopeEl.style.setProperty("word-break", "break-word");

		// 顺序 / 删除收进「⋯」，避免每行 4 颗方框按钮（同 BX-14 的教训）
		const acts = row.createDiv();
		acts.style.setProperty("display", "flex");
		acts.style.setProperty("gap", "2px");
		acts.style.setProperty("flex-shrink", "0");
		this.moreButton(acts, rule, idx, total);

		row.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest("input,button,[role=button]")) return;
			this.openEditor(rule, idx);
		});
	}

	/** 行内「⋯」：编辑 / 上移 / 下移 / 删除。 */
	private moreButton(parent: HTMLElement, rule: ClassifyRule, idx: number, total: number): void {
		const btn = parent.createEl("button");
		btn.textContent = "⋯";
		btn.title = "更多操作";
		btn.setAttribute("aria-label", `规则「${rule.name || "未命名规则"}」的更多操作`);
		btn.style.setProperty("cursor", "pointer", "important");
		btn.style.setProperty("padding", "2px 8px");
		btn.style.setProperty("background", "transparent", "important");
		btn.style.setProperty("border", "none", "important");
		btn.style.setProperty("color", "var(--text-muted)", "important");
		btn.style.setProperty("font-size", "14px", "important");
		btn.addEventListener("click", (e) => {
			e.stopPropagation();
			const ao = this.ao();
			const items: MoreMenuItem[] = [
				{
					label: "编辑",
					icon: "pencil",
					onClick: () => this.openEditor(rule, idx),
				},
				{
					label: "上移（提高优先级）",
					icon: "arrow-up",
					disabled: idx === 0,
					reason: idx === 0 ? "已在最前" : undefined,
					onClick: () => {
						if (idx === 0) return;
						const [r] = ao.rules.splice(idx, 1);
						ao.rules.splice(idx - 1, 0, r);
						void this.persist();
					},
				},
				{
					label: "下移（降低优先级）",
					icon: "arrow-down",
					disabled: idx === total - 1,
					reason: idx === total - 1 ? "已在最后" : undefined,
					onClick: () => {
						if (idx === total - 1) return;
						const [r] = ao.rules.splice(idx, 1);
						ao.rules.splice(idx + 1, 0, r);
						void this.persist();
					},
				},
				{
					label: "删除",
					icon: "trash",
					danger: true,
					group: "danger",
					onClick: () => {
						void confirmAction(
							this.app,
							`确定删除规则「${rule.name || "未命名规则"}」？`,
							{ confirmText: "删除", cancelText: "取消" },
						).then((ok) => {
							if (!ok) return;
							const i = ao.rules.indexOf(rule);
							if (i < 0) return;
							ao.rules.splice(i, 1);
							void this.persist();
						});
					},
				},
			];
			openMoreMenu(items, { anchorEl: btn });
		});
	}

	private openEditor(rule: ClassifyRule | null, idx = -1): void {
		const ao = this.ao();
		const defaults = { scopes: [this.boxRoot()], recurse: true };
		new RuleEditorModal(this.app, rule, collectFolderPaths(this.app), (next) => {
			if (idx >= 0 && ao.rules[idx]) ao.rules[idx] = next;
			else ao.rules.push(next);
			void this.persist();
		}, rule ? undefined : defaults).open();
	}

	/** 新建规则时默认把范围填成收件箱根，避免「留空 = 全库」误伤。 */
	private boxRoot(): string {
		try {
			return normCaptureRoot(ensureCaptureSettings(this.plugin.settings).root);
		} catch {
			return "收件箱";
		}
	}

	private footButton(text: string, onClick: () => void, cta = false): HTMLElement {
		const btn = document.createElement("button");
		btn.textContent = text;
		if (cta) btn.className = "mod-cta";
		btn.style.setProperty("cursor", "pointer", "important");
		btn.addEventListener("click", onClick);
		return btn;
	}
}



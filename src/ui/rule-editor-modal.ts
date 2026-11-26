/**
 * 分类规则编辑器（独立模态）。
 *
 * 为什么单独成模态：规则有 8 个字段且条件区随「匹配类型」动态变化，
 * 塞进设置页会让设置 Tab 变得极难维护；独立模态可全量重绘，状态最简单。
 *
 * 控件全部用原生元素 + 内联样式（R10：本环境 .vc-* 类 CSS 会被主题压制），
 * 布局属性不带 !important（R13：避免阻断 7.2 移动端 @media 覆写）。
 */

import { App, TFolder } from "obsidian";
import { ModalShell } from "./modal-shell";
import {
	newRuleId,
	isRuleComplete,
	type ClassifyMatch,
	type ClassifyRule,
	type MatchKind,
} from "../core/auto-classify";
import { MATCH_KIND_LABEL } from "../core/auto-classify";
import { FolderInputSuggest } from "./folder-suggest";

const KIND_ORDER: MatchKind[] = ["name-contains", "name-regex", "tag", "property"];

export class RuleEditorModal extends ModalShell {
	private app2: App;
	private draft: ClassifyRule;
	private isNew: boolean;
	private folders: string[];
	private onSave: (rule: ClassifyRule) => void;
	private error = "";

	constructor(
		app: App,
		rule: ClassifyRule | null,
		folders: string[],
		onSave: (rule: ClassifyRule) => void,
		/** 新建时的预置值（如收件箱内新建默认把范围填成收件箱根，避免「留空 = 全库」）。 */
		defaults?: Partial<ClassifyRule>,
	) {
		super(app);
		this.app2 = app;
		this.isNew = !rule;
		this.folders = folders;
		this.onSave = onSave;
		this.draft = rule
			? JSON.parse(JSON.stringify(rule)) as ClassifyRule
			: {
					id: newRuleId(),
					name: defaults?.name ?? "",
					enabled: defaults?.enabled ?? true,
					order: defaults?.order ?? Date.now(),
					recurse: defaults?.recurse ?? true,
					// 预置值一律深拷贝：被多处共用的数组 / 对象被编辑会污染调用方
					match: JSON.parse(
						JSON.stringify(defaults?.match ?? { kind: "name-contains", keywords: [] }),
					) as ClassifyMatch,
					target: defaults?.target ?? "",
					createTarget: defaults?.createTarget ?? false,
					scopes: [...(defaults?.scopes ?? [])],
				};
	}

	onOpen(): void {
		this.buildShell(this.isNew ? "新建分类规则" : "编辑分类规则", "filter");
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	// ─────────────────────────── 渲染 ───────────────────────────

	private render(): void {
		const body = this.bodyEl;
		body.empty();
		this.footEl.empty();

		this.field(body, "规则名称", "给自己看的备注，如「周报归档」", (c) => {
			const input = c.createEl("input", { type: "text" });
			input.value = this.draft.name;
			input.placeholder = "周报归档";
			this.styleInput(input);
			input.addEventListener("input", () => {
				this.draft.name = input.value;
			});
		});

		this.field(body, "匹配条件", "判断一篇笔记是否该被移动的依据", (c) => {
			const sel = c.createEl("select");
			this.styleInput(sel);
			for (const k of KIND_ORDER) {
				const op = sel.createEl("option", { value: k });
				op.textContent = MATCH_KIND_LABEL[k];
			}
			sel.value = this.draft.match.kind;
			sel.addEventListener("change", () => {
				this.draft.match = defaultMatch(sel.value as MatchKind);
				this.render();
			});
		});

		this.renderMatchFields(body);

		this.field(body, "生效范围", "只在这些文件夹里生效（逗号分隔）。留空 = 全库。开始输入即可从下拉选择文件夹。", (c) => {
			const input = c.createEl("input", { type: "text" });
			input.value = this.draft.scopes.join(", ");
			input.placeholder = "收件箱, 临时区（留空 = 全库）";
			this.styleInput(input);
			input.addEventListener("change", () => {
				this.draft.scopes = splitList(input.value);
			});
			// 点选文件夹：追加进列表，不清空输入框（clearOnPick=false）
			new FolderInputSuggest(this.app2, input, (f) => {
				const cur = this.draft.scopes;
				if (!cur.includes(f.path)) cur.push(f.path);
				input.value = cur.join(", ");
				this.draft.scopes = cur;
			}, false);
		});

		this.toggleField(body, "包含子文件夹", "关闭后只作用于上面的直接子文件", this.draft.recurse, (v) => {
			this.draft.recurse = v;
		});

		this.field(body, "目标文件夹", "命中后移动到这里。开始输入即可从下拉选择文件夹。", (c) => {
			const input = c.createEl("input", { type: "text" });
			input.value = this.draft.target;
			input.placeholder = "归档/周报";
			this.styleInput(input);
			input.addEventListener("input", () => {
				this.draft.target = input.value;
			});
			// 点选文件夹：直接填入目标路径（clearOnPick=false 保留显示）
			new FolderInputSuggest(this.app2, input, (f) => {
				this.draft.target = f.path;
				input.value = f.path;
			}, false);
		});

		this.toggleField(body, "目标不存在时自动创建", "关闭则目标文件夹不存在时跳过该文件", this.draft.createTarget, (v) => {
			this.draft.createTarget = v;
		});

		this.toggleField(body, "启用这条规则", "关闭后规则保留但不参与任何匹配", this.draft.enabled, (v) => {
			this.draft.enabled = v;
		});

		if (this.error) {
			const err = body.createDiv();
			err.textContent = "⚠ " + this.error;
			err.style.setProperty("margin-top", "10px");
			err.style.setProperty("padding", "8px 10px");
			err.style.setProperty("border-radius", "8px", "important");
			err.style.setProperty("font-size", "12px", "important");
			err.style.setProperty("color", "var(--text-normal)", "important");
			err.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-amber, #c98a2e) 14%, var(--background-primary))",
				"important",
			);
			err.style.setProperty(
				"border",
				"1px solid color-mix(in srgb, var(--vc-amber, #c98a2e) 45%, transparent)",
				"important",
			);
		}

		// ── 底栏 ──
		this.footEl.appendChild(this.footButton("取消", () => this.close()));
		const save = this.footEl.appendChild(
			this.footButton("保存", () => {
				if (!isRuleComplete(this.draft)) {
					this.error = "请填完整：匹配条件与目标文件夹都不能为空。";
					this.render();
					return;
				}
				if (!this.draft.name.trim()) {
					this.draft.name = defaultRuleName(this.draft.match);
				}
				this.onSave(this.draft);
				this.close();
			}, true),
		);
	}

	/** 随匹配类型变化的字段区 */
	private renderMatchFields(body: HTMLElement): void {
		const m = this.draft.match;
		switch (m.kind) {
			case "name-contains":
				this.field(body, "关键词", "文件名包含其中任意一个即命中（逗号分隔）", (c) => {
					const input = c.createEl("input", { type: "text" });
					input.value = m.keywords.join(", ");
					input.placeholder = "周报, 月报";
					this.styleInput(input);
					input.addEventListener("change", () => {
						m.keywords = splitList(input.value);
					});
				});
				this.toggleField(body, "区分大小写", "默认不区分", !!m.caseSensitive, (v) => {
					m.caseSensitive = v;
				});
				break;

			case "name-regex":
				this.field(body, "正则表达式", "作用于文件名（不含 .md 扩展名）", (c) => {
					const input = c.createEl("input", { type: "text" });
					input.value = m.pattern;
					input.placeholder = "^\\d{4}-\\d{2}";
					this.styleInput(input);
					input.addEventListener("input", () => {
						m.pattern = input.value;
					});
				});
				this.toggleField(body, "区分大小写", "默认不区分（勾选后按大小写精确匹配）", !(m.flags ?? "").includes("i"), (v) => {
					m.flags = v ? "" : "i";
				});
				break;

			case "tag":
				this.field(body, "标签", "带其中任意一个标签即命中（逗号分隔，可带 #）", (c) => {
					const input = c.createEl("input", { type: "text" });
					input.value = m.tags.join(", ");
					input.placeholder = "#周报, 归档";
					this.styleInput(input);
					input.addEventListener("change", () => {
						m.tags = splitList(input.value);
					});
				});
				this.toggleField(body, "需同时包含全部标签", "默认命中任意一个即可", !!m.requireAll, (v) => {
					m.requireAll = v;
				});
				break;

			case "property":
				this.field(body, "属性名", "frontmatter 里的字段名", (c) => {
					const input = c.createEl("input", { type: "text" });
					input.value = m.key;
					input.placeholder = "类型";
					this.styleInput(input);
					input.addEventListener("input", () => {
						m.key = input.value;
					});
				});
				this.field(body, "属性值", "", (c) => {
					const input = c.createEl("input", { type: "text" });
					input.value = m.value;
					input.placeholder = "读书笔记";
					this.styleInput(input);
					input.addEventListener("input", () => {
						m.value = input.value;
					});
				});
				this.field(body, "比较方式", "", (c) => {
					const sel = c.createEl("select");
					this.styleInput(sel);
					const a = sel.createEl("option", { value: "eq" });
					a.textContent = "等于";
					const b = sel.createEl("option", { value: "contains" });
					b.textContent = "包含";
					sel.value = m.op === "contains" ? "contains" : "eq";
					sel.addEventListener("change", () => {
						m.op = sel.value === "contains" ? "contains" : "eq";
					});
				});
				break;
		}
	}

	// ─────────────────────────── 控件 ───────────────────────────

	/** 一行：左标签（含说明）+ 右控件。窄屏自动换行。 */
	private field(
		parent: HTMLElement,
		label: string,
		hint: string,
		build: (container: HTMLElement) => void,
	): void {
		const row = parent.createDiv();
		row.style.setProperty("display", "flex");
		row.style.setProperty("flex-wrap", "wrap");
		row.style.setProperty("align-items", "center");
		row.style.setProperty("gap", "6px 10px");
		row.style.setProperty("margin-bottom", "10px");

		const left = row.createDiv();
		left.style.setProperty("flex", "1 1 150px");
		left.style.setProperty("min-width", "0");
		const lb = left.createDiv();
		lb.textContent = label;
		lb.style.setProperty("font-size", "13px", "important");
		lb.style.setProperty("font-weight", "600", "important");
		lb.style.setProperty("color", "var(--text-normal)", "important");
		if (hint) {
			const h = left.createDiv();
			h.textContent = hint;
			h.style.setProperty("font-size", "11px", "important");
			h.style.setProperty("opacity", "0.6", "important");
			h.style.setProperty("line-height", "1.4");
		}

		const right = row.createDiv();
		right.style.setProperty("flex", "1 1 220px");
		right.style.setProperty("min-width", "0");
		right.style.setProperty("display", "flex");
		build(right);
	}

	private toggleField(
		parent: HTMLElement,
		label: string,
		hint: string,
		value: boolean,
		onChange: (v: boolean) => void,
	): void {
		this.field(parent, label, hint, (c) => {
			const box = c.createEl("input", { type: "checkbox" });
			box.checked = value;
			box.style.setProperty("width", "16px");
			box.style.setProperty("height", "16px");
			box.style.setProperty("cursor", "pointer", "important");
			box.addEventListener("change", () => onChange(box.checked));
		});
	}

	private styleInput(el: HTMLElement): void {
		el.style.setProperty("width", "100%");
		el.style.setProperty("box-sizing", "border-box");
		el.style.setProperty("padding", "6px 8px");
		el.style.setProperty("border-radius", "6px", "important");
		el.style.setProperty(
			"border",
			"1px solid var(--background-modifier-border)",
			"important",
		);
		el.style.setProperty("background", "var(--background-primary)", "important");
		el.style.setProperty("color", "var(--text-normal)", "important");
		el.style.setProperty("font-size", "13px", "important");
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

// ─────────────────────────── 小工具 ───────────────────────────

function splitList(v: string): string[] {
	return v
		.split(/[,，]/)
		.map((s) => s.trim())
		.filter(Boolean);
}

function defaultMatch(kind: MatchKind): ClassifyMatch {
	switch (kind) {
		case "name-contains":
			return { kind, keywords: [] };
		case "name-regex":
			return { kind, pattern: "" };
		case "tag":
			return { kind, tags: [] };
		case "property":
			return { kind, key: "", value: "", op: "eq" };
	}
}

function defaultRuleName(m: ClassifyMatch): string {
	switch (m.kind) {
		case "name-contains":
			return `名称含 ${m.keywords[0] ?? ""}`;
		case "name-regex":
			return `正则 ${m.pattern}`;
		case "tag":
			return `标签 ${m.tags[0] ?? ""}`;
		case "property":
			return `${m.key}=${m.value}`;
	}
}

/** 供设置页调用：收集库内文件夹路径（规则编辑器的候选项） */
export function collectFolderPaths(app: App): string[] {
	return app.vault
		.getAllLoadedFiles()
		.filter((f): f is TFolder => f instanceof TFolder)
		.map((f) => f.path)
		.filter(Boolean)
		.sort();
}

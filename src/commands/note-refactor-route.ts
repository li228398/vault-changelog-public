/**
 * 摘录自动分流的**执行层 + 确认界面**：准备上下文 → 生成计划 → 人在弹窗里审改 → 两阶段写入。
 *
 * 分工：口径全在 `core/refactor-routing.ts`（纯函数、可单测），本文件只负责
 * "读盘 → 把计划落到磁盘"，且必须先满足三条铁律：
 *
 *  ① **源文档最后才动**：先把 N 个目标文件全部写完；任一步失败就按快照回滚目标，
 *     源文档保持原样。绝不能出现"内容搬走了但没落地"。
 *  ② **源文档一次性改**：每移除一段，后面所有段的行号都会变；逐主题改会用到过期行号。
 *  ③ **确认的是 A，执行的就是 A**：执行前重读重算，落点/动作变了就中止（`diffRoutePlans`）。
 *
 * 界面是"计划即预览"：列表就是计划本身，勾选 / 改目标 / 把未匹配标题收进模板都在原地完成，
 * 不再有"勾选树 → 预览页 → 确认"的三段跳。
 */

import { Notice, TFile, type App } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "../ui/modal-shell";
import { confirmAction } from "../ui/confirm";
import { FilePathInputSuggest } from "../ui/file-path-input";
import { auditLog } from "../core/audit-log";
import { logWarn } from "../core/log";
import { basenameOf, dirnameOf, normPath } from "../core/auto-number";
import {
	ROUTE_MARKER_KEY,
	UNMATCHED_FOLDER,
	activeProfile,
	applySelection,
	buildRemovals,
	buildRoutePlan,
	buildThemeIndex,
	candidatePathsForBase,
	composeTargetContent,
	countContentWords,
	deriveBasePath,
	deriveSubProfile,
	diffRoutePlans,
	findProfileIndex,
	normalizeRefactorRouting,
	parseTemplate,
	unmatchedBasePath,
	type RefactorRoutingProfile,
	type RefactorRoutingSettings,
	type RoutePlan,
	type RoutePlanItem,
	type SubProfileHint,
} from "../core/refactor-routing";
import {
	buildUndoSteps,
	describeUndoConflicts,
	findUndoConflicts,
	makeRefactorRecord,
	type FileSnapshot,
	type RefactorRecord,
} from "../core/refactor-transaction";
import {
	collectHeadingTexts,
	collectLevelSections,
	applyRemovalsWithTrace,
} from "../core/outline-sections";
import { inheritableFrontMatterYaml, upsertFrontmatter } from "./note-refactor";
import { recordRefactorEvent } from "./note-refactor-core";

/** 本地日期 `YYYY-MM-DD`（批次标题用；不能用 toISOString，那会按 UTC 串到前一天）。 */
function todayISO(): string {
	const d = new Date();
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ─────────────────────────── 上下文与计划 ───────────────────────────

/**
 * 重算计划所需的全部素材，**读盘一次就够**。
 *
 * 之所以拆出"上下文"这一层：弹窗里改目标字数 / 勾选 / 加模板都要重算计划，
 * 若每次都重新读盘，改一个开关就是几十次 IO；有了上下文，重算只是纯内存计算。
 */
export interface RouteContext {
	file: TFile;
	sourceContent: string;
	lines: string[];
	templateContent: string;
	allPaths: string[];
	existingWords: Map<string, number>;
	existingHeadings: Map<string, string[]>;
}

/** 读盘准备上下文。模板不可用时返回 null（已弹 Notice）。 */
export async function prepareRouteContext(
	plugin: VaultChangelog,
	file: TFile,
	profile: RefactorRoutingProfile,
): Promise<RouteContext | null> {
	const app = plugin.app;
	const templateContent = await readTemplate(app, profile.templatePath);
	if (templateContent === null) return null;

	const sourceContent = await app.vault.read(file);
	const allPaths = app.vault.getAllLoadedFiles().map((f) => f.path);

	// 只读「可能被追加」的文件：各主题的基准文件 + 同名 `-N` 兄弟。
	// `overrides` 指到别处的也会被 candidatePathsForBase 圈进来。
	const template = parseTemplate(templateContent);
	const index = buildThemeIndex(template.themes, profile.aliases);
	const bases = new Set<string>(
		index.themes.map((t) => deriveBasePath(profile.routeRoot, t, profile.overrides)),
	);
	if (profile.unmatched === "inbox") bases.add(unmatchedBasePath(profile.routeRoot));

	const needRead = new Set<string>();
	for (const base of bases) {
		for (const p of candidatePathsForBase(base, allPaths)) needRead.add(p);
	}

	const existingWords = new Map<string, number>();
	const existingHeadings = new Map<string, string[]>();
	for (const p of needRead) {
		const f = app.vault.getAbstractFileByPath(p);
		if (!(f instanceof TFile)) continue;
		try {
			const text = await app.vault.cachedRead(f);
			existingWords.set(p, countContentWords(text));
			existingHeadings.set(p, collectHeadingTexts(text));
		} catch (e) {
			// 单个目标读不出来不该整体失败：按 0 字处理，后面 planFill 会走"新建"分支
			logWarn("[摘录分流] 读取目标文件失败", `${p}: ${String(e)}`);
		}
	}

	return {
		file,
		sourceContent,
		lines: sourceContent.split("\n"),
		templateContent,
		allPaths,
		existingWords,
		existingHeadings,
	};
}

/** 用给定配置对上下文算一份计划（纯内存，不读盘）。 */
export function planFromContext(ctx: RouteContext, profile: RefactorRoutingProfile): RoutePlan {
	return buildRoutePlan({
		sourcePath: ctx.file.path,
		lines: ctx.lines,
		dateISO: todayISO(),
		templateContent: ctx.templateContent,
		profile,
		existingPaths: ctx.allPaths,
		existingWords: ctx.existingWords,
		existingHeadings: ctx.existingHeadings,
	});
}

/** 读盘 + 直接算出当下计划（命令入口 / 无界面调用用；用「当前配置」）。 */
export async function buildLiveRoutePlan(
	plugin: VaultChangelog,
	file: TFile,
): Promise<RoutePlan | null> {
	const profile = activeProfile(normalizeRefactorRouting(plugin.settings.refactorRouting));
	const ctx = await prepareRouteContext(plugin, file, profile);
	if (!ctx) return null;
	return planFromContext(ctx, profile);
}

// ─────────────────────────── 执行（两阶段 + 回滚） ───────────────────────────

export interface RouteExecutionResult {
	ok: boolean;
	createdPaths: string[];
	appendedPaths: string[];
	record: RefactorRecord | null;
	error?: string;
}

/** 目录按深度升序创建（父目录先落定）。 */
async function ensureFolders(plugin: VaultChangelog, folders: string[]): Promise<void> {
	const ordered = [...folders]
		.filter(Boolean)
		.sort((a, b) => a.split("/").length - b.split("/").length);
	for (const dir of ordered) {
		const d = normPath(dir);
		if (!d) continue;
		if (await plugin.app.vault.adapter.exists(d)) continue;
		await plugin.app.vault.createFolder(d);
	}
}

/**
 * 按计划把内容搬过去。`plan.items` 里 `action !== "skip"` 的段落会被写入对应目标文件，
 * 随后一次性从源文档移除并留痕。**调用前请先 `applySelection`**（未勾选的段已在其中降级为 skip）。
 */
export async function executeRoutePlan(
	plugin: VaultChangelog,
	file: TFile,
	plan: RoutePlan,
	sourceContent: string,
	profile: RefactorRoutingProfile,
): Promise<RouteExecutionResult> {
	const app = plugin.app;
	const sourcePath = file.path;
	const sourceLines = sourceContent.split("\n");
	const written: FileSnapshot[] = [];
	const createdPaths: string[] = [];
	const appendedPaths: string[] = [];

	/** 回滚阶段 1 已写的目标（倒序：后写的先撤）。源文档此时一定还没动。 */
	const rollbackTargets = async (): Promise<void> => {
		for (const snap of [...written].reverse()) {
			try {
				const f = app.vault.getAbstractFileByPath(snap.path);
				if (snap.before === null) {
					if (f instanceof TFile) await app.vault.delete(f, true);
				} else if (f instanceof TFile) {
					await app.vault.modify(f, snap.before);
				} else {
					await app.vault.create(snap.path, snap.before);
				}
			} catch (e) {
				logWarn("[摘录分流] 回滚失败，需人工检查", `${snap.path}: ${String(e)}`);
			}
		}
	};

	try {
		await ensureFolders(plugin, plan.missingFolders);

		const inh = inheritableFrontMatterYaml(sourceContent);
		for (const item of plan.items) {
			if (item.action === "skip") continue;
			const existing = app.vault.getAbstractFileByPath(item.targetPath);
			const before = existing instanceof TFile ? await app.vault.read(existing) : null;
			let content = composeTargetContent(before ?? "", item.block, profile.insertPosition);
			// 新建才继承源文档的标签/状态；追加时**绝不覆盖**目标文件已有的 frontmatter
			if (before === null && inh) content = `---\n${inh}\n---\n\n${content}`;
			// 打「已分类」标记：收件箱视图据此跳过，不再当"待分流"刷屏（见方案 §9.1）
			content = upsertFrontmatter(content, ROUTE_MARKER_KEY, item.theme ?? UNMATCHED_FOLDER);
			content = upsertFrontmatter(content, "合并自", sourcePath, true);

			if (existing instanceof TFile) {
				await app.vault.modify(existing, content);
				appendedPaths.push(item.targetPath);
			} else {
				await app.vault.create(item.targetPath, content);
				createdPaths.push(item.targetPath);
			}
			written.push({ path: item.targetPath, before, after: content });
		}

		// 阶段 2：源文档一次性改（所有区间一次算完）
		let newSource = applyRemovalsWithTrace(sourceLines, buildRemovals(plan.items));
		newSource = upsertFrontmatter(
			newSource,
			"拆分至",
			[...createdPaths, ...appendedPaths].join("; "),
			true,
		);
		await app.vault.modify(file, newSource);

		const record = makeRefactorRecord({
			label: `摘录分流：${basenameOf(sourcePath)} → ${written.length} 个文件`,
			source: { path: sourcePath, before: sourceContent, after: newSource },
			targets: written,
		});
		plugin.pushRefactorUndo(record);

		await recordRefactorEvent(
			plugin,
			"reorg",
			[sourcePath, ...written.map((w) => w.path)],
			`摘录分流 ${plan.items.filter((i) => i.action !== "skip").length} 段 → ${written.length} 个文件`,
		);
		auditLog.record({
			op: "refactor",
			files: [sourcePath, ...written.map((w) => w.path)],
			ok: true,
			detail: `摘录分流：${sourcePath} → 新建 ${createdPaths.length} / 追加 ${appendedPaths.length}`,
		});

		return { ok: true, createdPaths, appendedPaths, record };
	} catch (e) {
		await rollbackTargets();
		const msg = e instanceof Error ? e.message : String(e);
		auditLog.record({
			op: "refactor",
			files: [sourcePath, ...written.map((w) => w.path)],
			ok: false,
			detail: `摘录分流失败（已回滚目标，源文档未改）：${msg}`,
		});
		return { ok: false, createdPaths: [], appendedPaths: [], record: null, error: msg };
	}
}

// ─────────────────────────── 撤销 ───────────────────────────

/**
 * 撤销最近一次分流。**有冲突就整个拒绝**（不静默覆盖用户事后写的内容），
 * 与 `merge-exporter` 的既有做法一致。
 */
export async function undoLastRoute(plugin: VaultChangelog): Promise<void> {
	// 撤销栈是「做过一次分流才创建」的懒字段：没做过就直接点撤销时它是 undefined，
	// 原写法直接取下标 → TypeError，命令静默失败（机器审查第 2 轮抓到）
	const stack = plugin.refactorUndoStack ?? [];
	const rec = stack[stack.length - 1];
	if (!rec) {
		new Notice("没有可撤销的摘录分流记录。");
		return;
	}

	const current = new Map<string, string | null>();
	for (const snap of [rec.source, ...rec.targets]) {
		const f = plugin.app.vault.getAbstractFileByPath(snap.path);
		current.set(snap.path, f instanceof TFile ? await plugin.app.vault.read(f) : null);
	}
	const conflicts = findUndoConflicts(rec, current);
	if (conflicts.length > 0) {
		new Notice(describeUndoConflicts(conflicts), 12000);
		return;
	}

	const ok = await confirmAction(
		plugin.app,
		`撤销「${rec.label}」？\n将还原 ${1 + rec.targets.length} 个文件（本次新建的目标文件会被移入回收站）。`,
		{ title: "撤销摘录分流", confirmText: "撤销" },
	);
	if (!ok) return;

	let restored = 0;
	for (const step of buildUndoSteps(rec)) {
		const f = plugin.app.vault.getAbstractFileByPath(step.path);
		try {
			if (step.action === "delete") {
				if (f instanceof TFile) {
					await plugin.app.vault.delete(f, true); // true = 进回收站，仍可再恢复
					restored += 1;
				}
				continue;
			}
			const content = step.content ?? "";
			if (f instanceof TFile) await plugin.app.vault.modify(f, content);
			else await plugin.app.vault.create(step.path, content);
			restored += 1;
		} catch (e) {
			logWarn("[摘录分流] 撤销单文件失败", `${step.path}: ${String(e)}`);
		}
	}
	stack.pop();
	plugin.refactorUndoStack = stack;

	auditLog.record({
		op: "refactor",
		files: [rec.source.path, ...rec.targets.map((t) => t.path)],
		ok: true,
		detail: `撤销摘录分流：${rec.label}（还原 ${restored} 个文件）`,
	});

	const left = stack.length;
	new Notice(
		`↩ 已撤销「${rec.label}」，还原 ${restored} 个文件。` +
			(left > 0 ? `还可撤销 ${left} 批（再执行一次继续回退）。` : "撤销栈已空。"),
		8000,
	);
}

// ─────────────────────────── 计划即预览（可交互确认） ───────────────────────────

/**
 * 行内小工具：统一的行字号与分隔线，避免每个元素重复写内联样式。
 *
 * ⚠️ `flex-wrap: wrap` 是**必须**的（2026-10-08 窄屏出图实测）：不换行时，
 * 目标路径会把 `# 联邦`、路径、状态、按钮一起挤到极限，路径被压成「一列单字」竖排
 * （手机/窄侧栏下完全读不了）。换行后路径在窄屏另起一行、拿满宽度，宽屏仍与其它片段同行。
 */
function styleRow(el: HTMLElement, extra?: (s: CSSStyleDeclaration) => void): void {
	const s = el.style;
	s.setProperty("display", "flex");
	s.setProperty("align-items", "center");
	s.setProperty("gap", "8px");
	s.setProperty("row-gap", "2px");
	s.setProperty("flex-wrap", "wrap");
	s.setProperty("padding", "6px 0");
	s.setProperty("border-top", "1px solid var(--background-modifier-border)");
	s.setProperty("font-size", "13px");
	extra?.(s);
}

/** 不参与压缩、也不换行的短片段（`#主题` / 字数 / 状态 / 按钮）。 */
function noShrink(el: HTMLElement): void {
	el.style.setProperty("flex", "0 0 auto");
	el.style.setProperty("white-space", "nowrap");
}

/** 目标路径：宽了与其它片段同行，窄了自动落到下一行（basis 180px）。 */
function pathCell(el: HTMLElement): void {
	el.style.setProperty("flex", "1 1 180px");
	el.style.setProperty("min-width", "0");
	el.style.setProperty("word-break", "break-all");
}

/**
 * 伪按钮的键盘可达：`role="button"` + `tabindex` + Enter/Space。
 * 与仓库里各视图对 `div[role=button]` 的既有做法一致（本插件没有共享的 makeKeyboardActivatable）。
 * ⚠️ 设了 `tabindex` 就必须能触发 —— 只设不响应比不设更糟（Tab 到这里按回车毫无反应）。
 */
function keyboardActivatable(el: HTMLElement, ariaLabel: string, act: () => void): void {
	el.setAttribute("role", "button");
	el.setAttribute("tabindex", "0");
	el.setAttribute("aria-label", ariaLabel);
	el.addClass("vc-route-activatable");
	el.addEventListener("keydown", (e: KeyboardEvent) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		act();
	});
}

/** 给可聚焦元素打标记：重建 DOM 后按它把焦点放回去。 */
function focusIdOf(el: HTMLElement, id: string): void {
	el.setAttribute("data-focus-id", id);
}

function mkButton(text: string, cls?: string): HTMLButtonElement {
	const b = document.createElement("button");
	b.textContent = text;
	if (cls) b.className = cls;
	b.style.setProperty("font-size", "12px");
	noShrink(b);
	return b;
}

class RoutePlanModal extends ModalShell {
	/** 逐项勾选（默认全勾）：键是 `sectionKey` */
	private selected = new Set<string>();
	/** 本次要预览/执行用的**配置**（含 overrides 草稿；确认后整份写回设置） */
	private profile: RefactorRoutingProfile;
	private plan: RoutePlan;
	/** 正在行内改目标的那个主题（组级编辑，键是主题名） */
	private editingTheme: string | null = null;
	private optionsOpen = false;
	/** 上一次重算里出现过的可写段 —— 用来区分"新出现的段"与"用户主动取消过的段" */
	private knownKeys = new Set<string>();

	constructor(
		private readonly plugin: VaultChangelog,
		private readonly ctx: RouteContext,
		profile0: RefactorRoutingProfile,
		private readonly onConfirm: (
			approved: RoutePlan,
			selected: Set<string>,
			profile: RefactorRoutingProfile,
		) => void,
	) {
		super(plugin.app);
		this.profile = {
			...profile0,
			aliases: { ...profile0.aliases },
			overrides: { ...profile0.overrides },
		};
		this.plan = planFromContext(ctx, this.profile);
		this.selected = new Set(
			this.plan.items.filter((i) => i.action !== "skip").map((i) => i.sectionKey),
		);
		// ⚠️ 必须在这里就记下初始可写段：否则第一次重算会把"用户取消过的段"当成
		// "新出现的段"重新勾上（表现为"我明明取消了一个主题，改一下目标字数它又回来了"）。
		this.knownKeys = new Set(this.selected);
	}

	onOpen(): void {
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** 设置变了 → 重算计划（纯内存）；勾选按 sectionKey 保留，新出现的段默认勾上。 */
	private replan(): void {
		this.plan = planFromContext(this.ctx, this.profile);
		const writable = new Set(
			this.plan.items.filter((i) => i.action !== "skip").map((i) => i.sectionKey),
		);
		for (const k of [...this.selected]) if (!writable.has(k)) this.selected.delete(k);
		for (const k of writable) {
			if (!this.selected.has(k) && !this.knownKeys.has(k)) this.selected.add(k);
		}
		this.knownKeys = writable;
	}

	/** 勾选数（未勾选的段在计划里已被降级为 skip，故直接数即可）。 */
	private get chosen(): RoutePlan {
		return applySelection(this.plan, this.selected);
	}

	private render(): void {
		// 每次交互都会整块重建 body，浏览器会把焦点丢回文档 → 键盘用户点一次复选框就得重新 Tab。
		// 先记住当前焦点元素的标记，渲染完再放回去（找不到就落回顶部，不报错）。
		const focusId = (document.activeElement as HTMLElement | null)?.getAttribute?.("data-focus-id") ?? null;

		const body = this.buildShell("摘录自动分流", "split");

		const meta = body.createDiv();
		meta.style.setProperty("font-size", "12px");
		meta.style.setProperty("opacity", "0.75");
		meta.style.setProperty("margin-bottom", "6px");
		meta.createDiv({ text: `📄 源：${this.ctx.file.path}` });
		meta.createDiv({ text: `🏷️ 模板：${this.profile.templatePath || "（未指定）"}` });

		if (this.plan.templateDuplicates.length > 0) {
			const warn = body.createDiv();
			warn.style.setProperty("color", "var(--text-error)");
			warn.style.setProperty("font-size", "12px");
			warn.setText(
				`⚠️ 模板里有重名主题（归一化后同名）：${this.plan.templateDuplicates.join("、")}。请先改模板再分流。`,
			);
		}

		this.renderOptions(body);
		this.renderList(body);
		this.renderFoot();

		if (focusId) {
			const els = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-focus-id]"));
			// 用遍历而不是属性选择器：主题名可能含引号，拼进 `[data-focus-id="…"]` 会直接抛错
			els.find((el) => el.getAttribute("data-focus-id") === focusId)?.focus();
		}
	}

	/** 选项区：默认收起，改任意一项立即重算（纯内存）。 */
	private renderOptions(body: HTMLElement): void {
		const head = body.createDiv();
		styleRow(head, (s) => {
			s.setProperty("cursor", "pointer");
			s.setProperty("user-select", "none");
		});
		focusIdOf(head, "options-head");
		keyboardActivatable(head, `${this.optionsOpen ? "收起" : "展开"}分流选项`, () => {
			this.optionsOpen = !this.optionsOpen;
			this.render();
		});
		const headLabel = head.createSpan({ text: `${this.optionsOpen ? "▾" : "▸"} 选项` });
		noShrink(headLabel);
		const headSummary = head.createSpan({
			text: `目标字数 ${this.profile.targetWords} · ${this.profile.insertBatchHeading ? "插批次标题" : "不插标题"} · ${
				this.profile.insertPosition === "top" ? "新批次在前" : "追加到末尾"
			} · 未匹配${this.profile.unmatched === "inbox" ? "落 _未分类" : "跳过"}`,
		});
		headSummary.style.setProperty("opacity", "0.65");
		headSummary.style.setProperty("font-size", "12px");
		pathCell(headSummary);
		head.addEventListener("click", () => {
			this.optionsOpen = !this.optionsOpen;
			this.render();
		});
		if (!this.optionsOpen) return;

		const box = body.createDiv();
		box.style.setProperty("display", "flex");
		box.style.setProperty("flex-wrap", "wrap");
		box.style.setProperty("gap", "10px");
		box.style.setProperty("align-items", "center");
		box.style.setProperty("padding", "6px 0 2px");
		box.style.setProperty("font-size", "12px");

		const mkNum = (label: string, value: number, on: (n: number) => void): void => {
			const wrap = box.createDiv();
			wrap.style.setProperty("display", "flex");
			wrap.style.setProperty("align-items", "center");
			wrap.style.setProperty("gap", "4px");
			wrap.createSpan({ text: label });
			const inp = wrap.createEl("input", { type: "number" });
			inp.value = String(value);
			inp.style.setProperty("width", "80px");
			inp.addEventListener("change", () => {
				const n = Number(inp.value);
				if (Number.isFinite(n)) {
					on(n);
					this.replan();
					this.render();
				}
			});
		};
		mkNum("目标字数", this.profile.targetWords, (n) => {
			this.profile.targetWords = n;
		});

		const mkCheck = (label: string, value: boolean, on: (v: boolean) => void): void => {
			const wrap = box.createDiv();
			wrap.style.setProperty("display", "flex");
			wrap.style.setProperty("align-items", "center");
			wrap.style.setProperty("gap", "4px");
			const inp = wrap.createEl("input", { type: "checkbox" });
			inp.checked = value;
			inp.addEventListener("change", () => {
				on(inp.checked);
				this.replan();
				this.render();
			});
			wrap.createSpan({ text: label });
		};
		mkCheck("插入批次标题", this.profile.insertBatchHeading, (v) => {
			this.profile.insertBatchHeading = v;
		});

		const mkSel = <T extends string>(
			label: string,
			value: T,
			options: Array<[T, string]>,
			on: (v: T) => void,
		): void => {
			const wrap = box.createDiv();
			wrap.style.setProperty("display", "flex");
			wrap.style.setProperty("align-items", "center");
			wrap.style.setProperty("gap", "4px");
			wrap.createSpan({ text: label });
			const sel = wrap.createEl("select");
			for (const [v, t] of options) sel.createEl("option", { value: v, text: t });
			sel.value = value;
			sel.addEventListener("change", () => {
				on(sel.value as T);
				this.replan();
				this.render();
			});
		};
		mkSel<"bottom" | "top">("新批次位置", this.profile.insertPosition, [
			["bottom", "追加到末尾"],
			["top", "新批次在最前"],
		], (v) => {
			this.profile.insertPosition = v;
		});
		mkSel<"skip" | "inbox">("未匹配主题", this.profile.unmatched, [
			["skip", "跳过并提示"],
			["inbox", "落进 _未分类"],
		], (v) => {
			this.profile.unmatched = v;
		});

		const hint = body.createDiv();
		hint.style.setProperty("font-size", "11px");
		hint.style.setProperty("opacity", "0.6");
		hint.setText(
			`这里的改动会记进配置「${this.profile.name}」（可在 设置 → 整理与编号 → 摘录自动分流 里改回）。`,
		);
	}

	/**
	 * 列表按**主题**归组（2026-10-08 打磨）。
	 *
	 * 为什么归组：一个主题常带好几段，逐行重复同一句「→ 收件箱/联邦/联邦.md」既吵又难扫；
	 * 归组后组头说一次「落点 + 合计」，子行只说「这一段多少字、要不要搬」。
	 */
	private renderList(body: HTMLElement): void {
		if (this.plan.items.length === 0) {
			const empty = body.createDiv({ text: "这篇笔记里没有 H1 段落（分流按 H1 分组）。" });
			empty.style.setProperty("opacity", "0.7");
			return;
		}

		const groups: Array<{ theme: string | null; items: RoutePlanItem[] }> = [];
		const at = new Map<string, number>();
		for (const item of this.plan.items) {
			const key = item.theme ?? "__unmatched__";
			let gi = at.get(key);
			if (gi === undefined) {
				gi = groups.length;
				at.set(key, gi);
				groups.push({ theme: item.theme, items: [] });
			}
			groups[gi].items.push(item);
		}
		// 「未匹配」固定挪到最后：那是需要用户决策的一组，不该夹在正常主题中间
		groups.sort((a, b) => (a.theme === null ? 1 : 0) - (b.theme === null ? 1 : 0));

		let writableGroups = 0;
		for (const g of groups) {
			if (g.items.some((i) => i.action !== "skip")) writableGroups += 1;
			this.renderGroup(body, g);
		}

		if (writableGroups === 0) {
			const hint = body.createDiv();
			hint.style.setProperty("margin-top", "8px");
			hint.style.setProperty("font-size", "12px");
			hint.style.setProperty("opacity", "0.75");
			hint.setText(
				"没有可分流的段落：所有 H1 都不在模板主题里。可以用「加入模板」先收下一个，或先去改模板文件。",
			);
		}
	}

	private renderGroup(
		body: HTMLElement,
		g: { theme: string | null; items: RoutePlanItem[] },
	): void {
		const writable = g.items.filter((i) => i.action !== "skip");
		const first = writable[0];
		const words = g.items.reduce((s, i) => s + i.words, 0);

		const head = body.createDiv();
		styleRow(head, (s) => {
			s.setProperty("background", "var(--background-secondary)");
			s.setProperty("border-radius", "6px");
			s.setProperty("padding", "6px 8px");
			s.setProperty("margin-top", "6px");
			s.setProperty("border-top", "none");
		});
		const name = head.createSpan({
			// unmatched = "inbox" 时未匹配段也是要搬的 → 组名用落点目录名，别写成「未匹配」
			text: g.theme ? `# ${g.theme}` : writable.length > 0 ? `# ${UNMATCHED_FOLDER}` : "⚠ 未匹配主题",
		});
		name.style.setProperty("font-weight", "700");
		noShrink(name);

		const summary = head.createSpan({ text: `${writable.length} 段 · ${words} 字` });
		summary.style.setProperty("font-size", "12px");
		summary.style.setProperty("opacity", "0.7");
		noShrink(summary);

		if (first) {
			const pathEl = head.createSpan({ text: `→ ${first.targetPath}` });
			pathCell(pathEl);
			const stateEl = head.createSpan({
				text: first.action === "create" ? "（新建）" : `（现有 ${first.currentWords} 字）`,
			});
			stateEl.style.setProperty("font-size", "12px");
			stateEl.style.setProperty("opacity", "0.65");
			noShrink(stateEl);
		}
		if (g.theme) {
			const edit = mkButton("改目标");
			edit.title = `为「${g.theme}」指定落点文件（写进设置并记住，可在设置里清除）`;
			focusIdOf(edit, `edit:${g.theme}`);
			edit.addEventListener("click", () => {
				this.editingTheme = this.editingTheme === g.theme ? null : g.theme;
				this.render();
			});
			head.appendChild(edit);
		}

		if (g.theme && this.editingTheme === g.theme) {
			this.renderTargetEditor(body, g.theme, first?.targetPath ?? "");
		}

		for (const item of g.items) this.renderRow(body, g, item, first);
	}

	private renderRow(
		body: HTMLElement,
		g: { theme: string | null; items: RoutePlanItem[] },
		item: RoutePlanItem,
		groupFirst: RoutePlanItem | undefined,
	): void {
		const row = body.createDiv();
		styleRow(row, (s) => s.setProperty("padding-left", "18px"));

		if (item.action === "skip") {
			row.style.setProperty("opacity", "0.6");
			const mark = row.createSpan({ text: item.skipReason === "empty" ? "✗" : "⚠" });
			noShrink(mark);
			const ttl = row.createSpan({ text: item.sectionTitle });
			ttl.style.setProperty("font-weight", "600");
			noShrink(ttl);
			const why = row.createSpan({
				text:
					item.skipReason === "empty"
						? "（空段：标题下没有正文）"
						: item.skipReason === "deselected"
							? "（本次不搬）"
							: item.skipReason === "self"
								? "（落点就是本文档本身，跳过）"
								: "（未匹配主题）",
			});
			why.style.setProperty("font-size", "12px");
			noShrink(why);
			if (item.skipReason === "unmatched") {
				row.appendChild(this.mkAddThemeBtn(item));
				row.appendChild(this.mkAssignTargetBtn(item));
			}
			return;
		}

		const cb = document.createElement("input");
		cb.type = "checkbox";
		cb.checked = this.selected.has(item.sectionKey);
		cb.style.setProperty("flex", "0 0 auto");
		cb.setAttribute("aria-label", `选择「${item.sectionTitle}」这一段`);
		focusIdOf(cb, `cb:${item.sectionKey}`);
		cb.addEventListener("change", () => {
			if (cb.checked) this.selected.add(item.sectionKey);
			else this.selected.delete(item.sectionKey);
			this.render();
		});
		row.appendChild(cb);

		// 段标题只在「与组名不同」时才显示：`# 联邦` 下就一段叫「联邦」时再写一遍是纯噪音
		if (item.sectionTitle !== g.theme) {
			const ttl = row.createSpan({ text: item.sectionTitle });
			ttl.style.setProperty("font-weight", "600");
			ttl.style.setProperty("flex", "1 1 auto");
			ttl.style.setProperty("min-width", "0");
		}
		const wordsEl = row.createSpan({ text: `${item.words} 字` });
		wordsEl.style.setProperty("opacity", "0.7");
		wordsEl.style.setProperty("font-size", "12px");
		noShrink(wordsEl);

		// 只有「落点与组头的不同」时才在行内重复路径（例如主题的第一段装满了、这段去了 -2）
		if (groupFirst && item.targetPath !== groupFirst.targetPath) {
			const pathEl = row.createSpan({ text: `→ ${item.targetPath}` });
			pathCell(pathEl);
		}
		if (!groupFirst || item.action === "create") {
			const stateEl = row.createSpan({ text: "（新建）" });
			stateEl.style.setProperty("font-size", "12px");
			stateEl.style.setProperty("opacity", "0.65");
			noShrink(stateEl);
		}
	}

	/** 行内「改目标」编辑条：写 `overrides[主题]`，可一键恢复默认。 */
	private renderTargetEditor(body: HTMLElement, theme: string, currentPath: string): void {
		const row = body.createDiv();
		styleRow(row, (s) => s.setProperty("padding-left", "18px"));
		const label = row.createSpan({ text: "落点：" });
		noShrink(label);

		const inp = document.createElement("input");
		inp.type = "text";
		inp.value = currentPath;
		inp.className = "vc-route-input";
		inp.style.setProperty("font-size", "12px");
		pathCell(inp);
		new FilePathInputSuggest(this.app, inp, (f) => {
			inp.value = f.path;
		});
		const commit = (): void => {
			const v = normPath(inp.value.trim());
			if (v) this.profile.overrides[theme] = v;
			this.editingTheme = null;
			this.replan();
			this.render();
		};
		inp.addEventListener("keydown", (e) => {
			if (e.key === "Enter") commit();
			if (e.key === "Escape") {
				e.stopPropagation(); // 别让 Esc 冒泡到 Obsidian 把整个模态关掉
				this.editingTheme = null;
				this.render();
			}
		});
		row.appendChild(inp);

		const ok = mkButton("确定");
		ok.addEventListener("click", commit);
		row.appendChild(ok);

		if (this.profile.overrides[theme]) {
			const reset = mkButton("恢复默认");
			reset.title = "删掉这个主题的例外落点，回到「<路由根>/<主题>/<主题>.md」";
			reset.addEventListener("click", () => {
				delete this.profile.overrides[theme];
				this.editingTheme = null;
				this.replan();
				this.render();
			});
			row.appendChild(reset);
		}

		const bail = mkButton("取消");
		bail.addEventListener("click", () => {
			this.editingTheme = null;
			this.render();
		});
		row.appendChild(bail);
		window.setTimeout(() => inp.focus(), 20);
	}

	/** 未匹配主题 → 写进模板（之后它就是一个正常主题，可以被打包 / 改目标）。 */
	private mkAddThemeBtn(item: RoutePlanItem): HTMLButtonElement {
		const b = mkButton("加入模板");
		b.title = "把这一节的标题追加到模板文件，之后它就会被正常分流";
		focusIdOf(b, `add:${item.sectionKey}`);
		b.addEventListener("click", () => void this.addThemeToTemplate(item.sectionTitle, false));
		return b;
	}

	/** 未匹配主题 → 加入模板 + 立刻进入"改目标"编辑态。 */
	private mkAssignTargetBtn(item: RoutePlanItem): HTMLButtonElement {
		const b = mkButton("指定目标");
		b.title = "先把它收进模板，再为它指定落点文件";
		focusIdOf(b, `assign:${item.sectionKey}`);
		b.addEventListener("click", () => void this.addThemeToTemplate(item.sectionTitle, true));
		return b;
	}

	private async addThemeToTemplate(title: string, thenEdit: boolean): Promise<void> {
		const app = this.app;
		// 用**本弹窗的配置**里的模板路径（不是设置里那份）：二级细分时两者不同，
		// 写错会把子主题加到一级模板上
		const f = app.vault.getAbstractFileByPath(this.profile.templatePath);
		if (!(f instanceof TFile)) {
			new Notice("模板文件不存在，先在设置里指定或生成一个。");
			return;
		}
		const theme = title.trim();
		const current = await app.vault.read(f);
		if (!parseTemplate(current).themes.includes(theme)) {
			const next = `${current.replace(/\s*$/, "")}\n\n# ${theme}\n`;
			await app.vault.modify(f, next);
		}
		// 模板正文变了 → 必须重读模板再重算，否则这一节仍然算"未匹配"
		const fresh = await app.vault.read(f);
		this.ctx.templateContent = fresh;
		this.replan();
		// 收进模板后它已是一个正常主题 → 若要「指定目标」，直接打开该组的落点编辑条
		this.editingTheme = thenEdit ? theme : null;
		this.render();
	}

	private renderFoot(): void {
		// 窄屏时底栏的「合计 + 三个按钮」必须能换行，否则确认按钮会被挤出屏幕
		this.footEl.style.setProperty("flex-wrap", "wrap");
		const chosen = this.chosen;
		const writable = chosen.items.filter((i) => i.action !== "skip");
		// 合计独占一行（不是挤在按钮旁边）：窄屏下否则会把主按钮「确认分流」挤到第二行去，
		// 而且合计本来就是"列表的小结"，放按钮行上方信息层级更顺。
		const summary = this.footEl.createSpan({
			text: `选出 ${writable.length} 段 → ${chosen.createCount} 新建 / ${chosen.appendCount} 追加 · ${chosen.totalWords} 字`,
			attr: { style: "font-size:12px;opacity:0.75;line-height:1.4" },
		});
		summary.style.setProperty("flex", "1 1 100%");

		// ⚠️ 「取消勾选」只体现在 `this.selected` 上（`this.plan.items` 的动作不变，
		// 降级为 skip 的是 `this.chosen` 那份副本），所以这里要按 selected 判断，
		// 不能去 plan 里找 `skipReason === "deselected"`。
		const keys = this.plan.items
			.filter((i) => i.action !== "skip")
			.map((i) => i.sectionKey);
		const allSelected = keys.length > 0 && keys.every((k) => this.selected.has(k));
		const allBtn = mkButton(allSelected ? "全不选" : "全选");
		focusIdOf(allBtn, "all");
		allBtn.disabled = keys.length === 0;
		allBtn.addEventListener("click", () => {
			this.selected.clear();
			if (!allSelected) for (const k of keys) this.selected.add(k);
			this.render();
		});
		this.footEl.appendChild(allBtn);

		const cancel = mkButton("取消");
		focusIdOf(cancel, "cancel");
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);

		const ok = mkButton(`确认分流（${writable.length} 段）`, "mod-cta");
		focusIdOf(ok, "ok");
		const dup = this.plan.templateDuplicates.length > 0;
		ok.disabled = writable.length === 0 || dup;
		// 禁用时必须说清为什么（只给个灰按钮，用户会以为插件坏了）
		if (dup) ok.title = "模板里有重名主题，先改模板";
		else if (writable.length === 0) ok.title = "没有勾选任何要搬运的段落";
		ok.addEventListener("click", () => {
			this.close();
			this.onConfirm(this.plan, this.selected, this.profile);
		});
		this.footEl.appendChild(ok);
	}
}

// ─────────────────────────── 入口 ───────────────────────────

/** 读取模板文件；失败时已弹 Notice，返回 null。 */
async function readTemplate(app: App, path: string): Promise<string | null> {
	if (!path) {
		new Notice("还没配置模板文件：设置 → 更好的仓库 → 摘录自动分流里指定一个只写 H1 的模板。", 8000);
		return null;
	}
	const f = app.vault.getAbstractFileByPath(path);
	if (!(f instanceof TFile)) {
		new Notice(`模板文件不存在：${path}`, 8000);
		return null;
	}
	try {
		return await app.vault.cachedRead(f);
	} catch (e) {
		new Notice(`模板文件读取失败：${String(e)}`, 8000);
		return null;
	}
}

/** 配置选择：并存多套配置时，先问用哪一套。 */
class ProfilePickerModal extends ModalShell {
	constructor(
		plugin: VaultChangelog,
		private readonly profiles: RefactorRoutingProfile[],
		private readonly onPick: (index: number) => void,
	) {
		super(plugin.app);
	}

	onOpen(): void {
		const body = this.buildShell("摘录自动分流 · 选一套配置", "split");
		const hint = body.createDiv();
		hint.style.setProperty("font-size", "12px");
		hint.style.setProperty("opacity", "0.75");
		hint.setText(
			"本插件可以并存多套配置（例如「一级分流」与「二级：联邦」）。选一套执行：",
		);

		this.profiles.forEach((p, i) => {
			const row = body.createDiv();
			styleRow(row, (s) => {
				s.setProperty("cursor", "pointer");
				s.setProperty("padding", "8px");
				s.setProperty("border-radius", "6px");
			});
			const left = row.createDiv();
			left.style.setProperty("min-width", "0");
			left.createDiv({ text: p.name });
			left.firstElementChild?.setAttribute("style", "font-weight:600");
			left.createDiv({
				text: `模板 ${p.templatePath || "（未指定）"} · 根 ${p.routeRoot || "（未指定）"} · 按 H${p.groupLevel} 分组`,
				attr: { style: "font-size:12px;opacity:0.7;word-break:break-all" },
			});
			const go = (): void => {
				this.close();
				this.onPick(i);
			};
			keyboardActivatable(row, `使用配置「${p.name}」`, go);
			row.addEventListener("click", go);
		});

		const cancel = mkButton("取消");
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 对某个文件按某套配置走一遍（校验 → 生成计划 → 打开确认页）。 */
async function routeFile(
	plugin: VaultChangelog,
	file: TFile,
	profile: RefactorRoutingProfile,
): Promise<void> {
	const ctx = await prepareRouteContext(plugin, file, profile);
	if (!ctx) return;
	const plan = planFromContext(ctx, profile);

	if (plan.themes.length === 0) {
		new Notice(
			`模板里没解析出任何主题：${profile.templatePath}\n（模板正文只写「# 主题名」，一行一个）`,
			10000,
		);
		return;
	}
	if (plan.items.length === 0) {
		new Notice(`这篇笔记里没有 H${profile.groupLevel} 段落（本配置按 H${profile.groupLevel} 分组）。`, 8000);
		return;
	}

	new RoutePlanModal(plugin, ctx, profile, (approved, selected, edited) => {
		void confirmAndExecute(plugin, file, approved, selected, edited);
	}).open();
}

/** 命令入口 1：按当前配置分流当前文档（多套配置时先选一套）。 */
export async function runRouteFromActiveFile(plugin: VaultChangelog): Promise<void> {
	const file = plugin.app.workspace.getActiveFile();
	if (!file) {
		new Notice("请先打开一个笔记");
		return;
	}
	const cfg = normalizeRefactorRouting(plugin.settings.refactorRouting);
	if (!cfg.enabled) {
		new Notice("「摘录自动分流」还没启用：设置 → 整理与编号 → 摘录自动分流。", 8000);
		return;
	}

	if (cfg.profiles.length > 1) {
		new ProfilePickerModal(plugin, cfg.profiles, (i) => {
			void (async () => {
				plugin.settings.refactorRouting = { ...cfg, activeIndex: i };
				await plugin.saveSettings();
				await routeFile(plugin, file, cfg.profiles[i]);
			})();
		}).open();
		return;
	}
	await routeFile(plugin, file, activeProfile(cfg));
}

/**
 * 命令入口 2：**就当前文件做二级分流** —— 在已有的主题累积文件里再按子主题分一层。
 *
 * 复用同一套机制，只是换一组参数：路由根 = 当前文件所在目录、分组层级下移到「正文那一层」
 * （`deriveSubProfile` 算得很清楚，含「批次标题占了哪一级」的推导）。
 * 这是一级分流的自然延伸：`收件箱/联邦/联邦.md` → `收件箱/联邦/<子主题>/<子主题>.md`。
 */
export async function runSubSplitFromActiveFile(plugin: VaultChangelog): Promise<void> {
	const file = plugin.app.workspace.getActiveFile();
	if (!file) {
		new Notice("请先打开一个笔记");
		return;
	}
	const cfg = normalizeRefactorRouting(plugin.settings.refactorRouting);
	if (!cfg.enabled) {
		new Notice("「摘录自动分流」还没启用：设置 → 整理与编号 → 摘录自动分流。", 8000);
		return;
	}

	const hint = deriveSubProfile(activeProfile(cfg), file.path);
	if (!hint.dir) {
		new Notice("这个文件在库根目录。二级细分需要它在某个文件夹里 —— 二级产物要建在它旁边。", 8000);
		return;
	}
	if (!(await ensureSubTemplate(plugin, file, hint))) return;
	await routeFile(plugin, file, hint.profile);
}

/** 二级子模板：不存在就用当前文件在该层级的标题生成一份起手模板（可自由改）。 */
async function ensureSubTemplate(
	plugin: VaultChangelog,
	file: TFile,
	hint: SubProfileHint,
): Promise<boolean> {
	const app = plugin.app;
	const existing = app.vault.getAbstractFileByPath(hint.templatePath);
	if (existing instanceof TFile) {
		const info = parseTemplate(await app.vault.cachedRead(existing));
		if (info.themes.length > 0) return true;
		new Notice(
			`子模板里没解析出主题：${hint.templatePath}\n（只写「# 子主题名」，一行一个）`,
			10000,
		);
		return false;
	}

	const titles = collectLevelSections((await app.vault.read(file)).split("\n"), hint.level).map(
		(s) => s.title,
	);
	if (titles.length === 0) {
		new Notice(`这个文件里没有 H${hint.level} 的标题：二级细分没有可分组的内容。`, 8000);
		return false;
	}
	await ensureFolders(plugin, [dirnameOf(hint.templatePath)]);
	const body = [
		"---",
		`用途: 二级细分模板（由「${basenameOf(file.path)}」的 H${hint.level} 标题生成，可自由增删改名）`,
		"---",
		"",
		titles.map((t) => `# ${t}`).join("\n\n"),
		"",
	].join("\n");
	await app.vault.create(hint.templatePath, body);
	new Notice(
		`已生成子模板（${titles.length} 个候选子主题）：${hint.templatePath}\n` +
			"可以先去改（合并同类 / 改名 / 删掉不要的）——确认页里看到的就是当前模板的效果。",
		12000,
	);
	return true;
}

/**
 * 把弹窗里改过的配置写回设置。
 *
 * 匹配规则：同一「路由根 + 模板 + 分组层级」视为同一套 → 原地更新；否则新增一套并设为当前。
 * 一个函数同时覆盖两条路径：① 一级分流改了选项 / 改目标 → 更新原配置；
 * ② 二级细分首次派生 → 自动登记成新配置（下次一条命令就能直接跑二级）。
 */
async function persistProfile(
	plugin: VaultChangelog,
	profile: RefactorRoutingProfile,
): Promise<void> {
	const cfg = normalizeRefactorRouting(plugin.settings.refactorRouting);
	const profiles = [...cfg.profiles];
	const idx = findProfileIndex(profiles, profile);
	if (idx >= 0) profiles[idx] = profile;
	else profiles.push(profile);
	plugin.settings.refactorRouting = {
		...cfg,
		profiles,
		activeIndex: idx >= 0 ? idx : profiles.length - 1,
	};
	await plugin.saveSettings();
}

/** 确认后：写回配置 → 重读重算 → 比对 → 执行。 */
async function confirmAndExecute(
	plugin: VaultChangelog,
	file: TFile,
	approved: RoutePlan,
	selected: Set<string>,
	profile: RefactorRoutingProfile,
): Promise<void> {
	// 配置先落库：选项与「改目标」都在这份里；二级派生出来的配置也在此登记
	await persistProfile(plugin, profile);

	// 重读重算（执行的是确认过的 A：段集合与落点都要对得上）
	const fresh = await prepareRouteContext(plugin, file, profile);
	if (!fresh) return;
	const live = planFromContext(fresh, profile);

	const drift = diffRoutePlans(applySelection(approved, selected), applySelection(live, selected));
	if (drift.length > 0) {
		const head = drift
			.slice(0, 3)
			.map((d) => `· ${d.sectionTitle}：${d.approved} → ${d.live}`)
			.join("\n");
		new Notice(`计划已变化（可能有别的窗口改过这些文件），已中止，请重新执行：\n${head}`, 12000);
		return;
	}

	const res = await executeRoutePlan(
		plugin,
		file,
		applySelection(live, selected),
		fresh.sourceContent,
		profile,
	);
	if (!res.ok) {
		new Notice(`分流失败，已回滚（源文档未改）：${res.error ?? "未知错误"}`, 10000);
		return;
	}
	new Notice(
		`✅ 已分流：新建 ${res.createdPaths.length} 个、追加 ${res.appendedPaths.length} 个文件。` +
			`可用命令「撤销上次摘录分流」回退。`,
		8000,
	);
}

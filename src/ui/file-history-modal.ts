// 单文件历史 Modal（六·四）：版本链 / Diff / 恢复 / 忽略。被三视图复用。
// 数据来自 ChangeSource.getFileHistory / getFileContent / getDiff / restoreVersion / ignoreVersion。

import { App, Menu, Modal, Notice, TFile, normalizePath, Platform, setIcon } from "obsidian";
import type { ChangeSource, FileVersion } from "../models";
import type { ChangelogStore } from "../store";
import type VaultChangelog from "../main";
import { diffLines, diffLinesStructured, diffWordsSafe } from "../backends/diff";
import type { DiffHunk } from "../backends/diff";
import { HISTORY_DIFF_MAX_CHARS, HISTORY_DIFF_MAX_LINES } from "../backends/diff-guards";
import { confirmAction } from "./confirm";
import { ModalShell } from "./modal-shell";
import { auditLog } from "../core/audit-log";
import { chronicle } from "../core/chronicle";
import { buildEmptyState } from "./empty-state";
import { openExistingNote } from "./open-note";
import { openMoreMenu } from "./more-menu";
import type { MoreMenuItem } from "./more-menu";
import { buildVersionSparkline } from "./version-sparkline";

/** diff 显示方式：内联（逐行）/ 并排（左右对照）/ 仅差异（只留改动行）。 */
type DiffView = "inline" | "split" | "onlydiff";

/** 相对时间（仿 Obsidian 同步版本历史）：「刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前」。 */
function relTime(iso: string): string {
	const t = new Date(iso).getTime();
	if (Number.isNaN(t)) return "";
	const diff = Date.now() - t;
	const min = 60_000, hour = 60 * min, day = 24 * hour, month = 30 * day;
	if (diff < min) return "刚刚";
	if (diff < hour) return `${Math.floor(diff / min)} 分钟前`;
	if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
	if (diff < month) return `${Math.floor(diff / day)} 天前`;
	if (diff < 12 * month) return `${Math.floor(diff / month)} 个月前`;
	return `${Math.floor(diff / (12 * month))} 年前`;
}

export class FileHistoryModal extends ModalShell {
	private src: ChangeSource;
	private path: string;
	private store: ChangelogStore;
	private plugin?: VaultChangelog;
	/** 联动：由调用方传入的版本 ref（如按日日志里点中的那次变更），打开即选中并定位。 */
	private initialRef?: string;
	private versions: FileVersion[] = [];
	private selected: FileVersion | null = null;
	private diffView: DiffView = "onlydiff";
	/** 开启后，把所选历史版本与「当前实时文件」对照（而非与上一版本对照）。 */
	private cmpCurrent = false;
	private curOld = "";
	private curNew = "";

	/** 懒取的首行预览缓存：ref -> 首行文本（悬浮 tooltip 用，避免一次性拉全部版本内容）。 */
	private firstLineCache = new Map<string, string>();

	/** 字数心电图是否展开（桌面默认展开；点选版本会重绘，所以状态得存在实例上）。 */
	private sparkOpen = !Platform.isMobile;

	constructor(
		app: App,
		src: ChangeSource,
		path: string,
		store: ChangelogStore,
		initialRef?: string,
		plugin?: VaultChangelog,
	) {
		super(app);
		this.src = src;
		this.path = path;
		this.store = store;
		this.initialRef = initialRef;
		this.plugin = plugin;
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell(this.path, "history");
		// 加宽 Modal（借鉴 Obsidian 原生「同步版本历史」的大尺寸布局），避免 diff 被裁剪
		this.modalEl.addClass("vc-modal-wide");
		// 专属类：桌面端单独加宽到 860px（不影响共用的 .vc-modal-wide 其它 Modal）
		this.modalEl.addClass("vc-filehistory-modal");
		contentEl.addClass("vc-history-modal");
		this.titleEl.title = "版本差 = 相邻版本字数变化，与两次改动之间的间隔时长无关";

		const history = await this.src.getFileHistory(this.path);
		this.versions = history.versions;
		if (this.versions.length === 0) {
			contentEl.appendChild(buildEmptyState({ icon: "clock", text: "暂无历史记录", sub: "这个文件还没有被变动追踪捕获；编辑并保存后再回来看。" }));
			// P5b：这个模态的动作全在「⋯」里，底栏此前完全空着 —— 补一个明确出口
			this.addFootClose();
			return;
		}
		// 联动：优先选中调用方指定的版本（如按日日志点中的那次变更）
		this.selected =
			(this.initialRef &&
				this.versions.find((v) => v.ref === this.initialRef)) ||
			this.versions[0];
		this.render();
		this.addFootClose();
	}

	/** P5b：底栏出口（动作项仍留在正文工具栏的「⋯」里，底栏只负责"看完能走"）。 */
	private addFootClose(): void {
		const close = this.footEl.createEl("button", { text: "关闭" });
		close.addEventListener("click", () => this.close());
	}

	private render(): void {
		const contentEl = this.bodyEl;
		contentEl.empty();

		// 顶部：字数「心电图」（新功能一 P1，用户 2026-10-30 拍板放在文件历史弹窗里）。
		// 与左侧版本链是同一批数据的另一种看法：横向看时间，纵向看篇幅。
		this.renderSparkline(contentEl);

		const layout = contentEl.createDiv({ cls: "vc-history-layout" });

		// 移动端折叠开关：仅移动端可见（CSS 控制），点击收起/展开版本链，给 diff 让出空间
		const listToggle = layout.createDiv({ cls: "vc-version-list-toggle" });
		listToggle.createSpan({ text: `版本 (${this.versions.length})` });
		// P5b：▸/▾ 字符换成线性 chevron（字符随字号变基线、也不能着色）
		const listArrow = listToggle.createSpan({ cls: "vc-version-list-arrow" });
		setIcon(listArrow, "chevron-right");
		// 左侧：版本链（移动端默认收起，桌面端不受影响，CSS 仅对移动端生效折叠）
		// 移动端可选项：仅当移动端 + 设置选「同步事件流」时切换为横向事件流高密度布局
		const eventLayout =
			Platform.isMobile && this.plugin?.settings.mobileHistoryLayout === "event";
		const list = layout.createDiv({
			cls:
				"vc-version-list vc-collapsed" +
				(eventLayout ? " vc-version-list-event" : ""),
		});
		listToggle.addEventListener("click", () => {
			const collapsed = list.hasClass("vc-collapsed");
			list.toggleClass("vc-collapsed", !collapsed);
			listArrow.empty();
			setIcon(listArrow, collapsed ? "chevron-down" : "chevron-right");
		});
		this.versions.forEach((v, idx) => {
			// 相邻上一版本（versions 按时间倒序，idx+1 即更早一版）用于计算「版本差」
			const prev = idx < this.versions.length - 1 ? this.versions[idx + 1] : undefined;
			const item = list.createDiv({
				cls: "vc-version-item" + (v === this.selected ? " is-selected" : ""),
			});
			// 键盘可达（V2 2026-10-14）：版本项是可点 div，补 role/tabindex/Enter，纯键盘可选版本
			item.setAttribute("role", "button");
			item.tabIndex = 0;
			item.setAttribute("aria-pressed", String(v === this.selected));
			// 上半部：版本名（Vn · 短哈希 / 工作区）+ 时间
			const head = item.createDiv({ cls: "vc-version-head" });
			const refLabel =
				v.ref === "WORKING"
					? "工作区"
					: v.versionNo
						? `V${v.versionNo} · ${v.ref.slice(0, 7)}`
						: v.ref.slice(0, 7);
			head.createSpan({
				text: refLabel,
				cls: "vc-version-ref",
			});
			const timeSpan = head.createSpan({
				text: relTime(v.timestamp),
				cls: "vc-version-time",
			});
			// 悬浮显示完整时间戳（仿同步版本历史）
			timeSpan.setAttribute("title", v.timestamp.slice(0, 16).replace("T", " "));
			// 下半部：数据（增删/字数、版本差、消息、作者）逐行上下排布
			const data = item.createDiv({ cls: "vc-version-data" });
			// 增/删行数分色：增绿、删红（与「较上版 ±N字」同色系），「行 · 共N字」保持弱灰。
			const meta = data.createSpan({ cls: "vc-version-meta" });
			meta.createSpan({ cls: "vc-wd-plus", text: `增${v.addedLines} ` });
			meta.createSpan({ cls: "vc-wd-minus", text: `删${v.removedLines}` });
			meta.createSpan({ text: `行 · 共${v.words}字` });
			if (v.hasContent === false) {
				data.createSpan({
					text: "内容已回收，仅保留统计",
					cls: "vc-version-meta vc-muted",
				});
			}
			// 版本差：本版字数 - 上一版字数（与间隔时长无关）
			if (prev) {
				const delta = v.words - prev.words;
				data.createSpan({
					text: `较上版 ${delta >= 0 ? "+" : ""}${delta}字`,
					cls:
						"vc-version-delta " +
						(delta > 0 ? "vc-wd-plus" : delta < 0 ? "vc-wd-minus" : "vc-wd-zero"),
				});
			} else {
				data.createSpan({ text: "初始版本", cls: "vc-version-delta vc-wd-zero" });
			}
			if (v.message) {
				const msg = data.createSpan({ text: v.message, cls: "vc-version-msg" });
				msg.setAttribute("title", v.message);
			}
			if (v.author) data.createSpan({ text: v.author, cls: "vc-version-author" });
			// 悬浮懒取首行预览（仅取一次并缓存），作为 tooltip，不污染主 DOM
			item.addEventListener("mouseenter", () => {
				if (v.ref === "WORKING" || this.firstLineCache.has(v.ref)) {
					if (v.ref !== "WORKING")
						item.setAttribute("title", this.firstLineCache.get(v.ref) ?? "");
					return;
				}
				void this.src
					.getFileContent(v.ref, this.path)
					.then((c) => {
						const first = (c ?? "").split("\n").find((l) => l.trim().length > 0) ?? "（空）";
						this.firstLineCache.set(v.ref, first.slice(0, 120));
						if (this.selected !== v)
							item.setAttribute("title", this.firstLineCache.get(v.ref) ?? "");
					})
					.catch(() => {
						this.firstLineCache.set(v.ref, "（无法读取）");
					});
			});
			item.addEventListener("click", () => {
				this.selected = v;
				this.render();
			});
			item.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					this.selected = v;
					this.render();
				}
			});
		});

		// 右侧：Diff + 操作
		const right = layout.createDiv({ cls: "vc-version-detail" });
		const detail = right.createDiv({ cls: "vc-diff-box" });
		detail.setText("加载中…");
		const actions = right.createDiv({ cls: "vc-version-actions" });
		// BH-06：变更详情弹窗原来一次排 10 颗按钮（内联/并排/仅差异/上一处/下一处/对比当前文件/
		// 查看全文/打开笔记/恢复此版本/忽略此变更），窄屏挤成三四行；用户原话「按钮太多了需要收敛」。
		// 收敛为 6 个可见控件：视图下拉 + 上一处 + 下一处 + 查看全文 + 打开笔记 + 「⋯」。
		// 低频与危险动作（对比当前文件 / 恢复此版本 / 忽略此变更）进「⋯」菜单。
		const VIEW_LABEL: Record<DiffView, string> = {
			inline: "内联",
			split: "并排",
			onlydiff: "仅差异",
		};
		const toggle = actions.createDiv({ cls: "vc-diff-toggle" });
		const viewBtn = toggle.createEl("button", {
			text: `视图：${VIEW_LABEL[this.diffView]}`,
			cls: "vc-toggle-btn vc-view-mode-btn",
		});
		viewBtn.setAttribute("aria-label", "切换 diff 显示方式");
		viewBtn.setAttribute("aria-haspopup", "menu");
		viewBtn.addEventListener("click", (evt) => {
			const menu = new Menu();
			for (const v of ["inline", "split", "onlydiff"] as DiffView[]) {
				menu.addItem((i) =>
					i
						.setTitle(VIEW_LABEL[v])
						.setChecked(this.diffView === v)
						.onClick(() => {
							if (this.diffView === v) return;
							this.diffView = v;
							viewBtn.textContent = `视图：${VIEW_LABEL[v]}`;
							this.renderDiffView();
						}),
				);
			}
			// 菜单延后一 tick 弹：同 tick 同步 show 会被触发它的点击立刻关掉。
			const e = evt;
			window.setTimeout(() => menu.showAtMouseEvent(e), 0);
		});
		// V4（2026-10-14）：下一处 / 上一处差异导航（高频重复操作，保留为独立按钮）
		const diffNav = actions.createDiv({ cls: "vc-diff-nav" });
		const prevB = diffNav.createEl("button", { text: "↑ 上一处", cls: "vc-toggle-btn" });
		const nextB = diffNav.createEl("button", { text: "↓ 下一处", cls: "vc-toggle-btn" });
		prevB.setAttribute("aria-label", "跳到上一处差异");
		nextB.setAttribute("aria-label", "跳到下一处差异");
		prevB.addEventListener("click", () => this.jumpToDiff(-1));
		nextB.addEventListener("click", () => this.jumpToDiff(1));
		const fullBtn = actions.createEl("button", { text: "查看全文" });
		fullBtn.addEventListener("click", () => void this.viewContent());
		const openBtn = actions.createEl("button", { text: "打开笔记" });
		openBtn.addEventListener("click", () => this.openNote());
		// 「⋯」：低频 + 危险动作收进菜单（沿用 S0-G3 的 openMoreMenu：分组 / 勾选态 / 危险标红）
		const moreBtn = actions.createEl("button", {
			text: "⋯",
			cls: "vc-toggle-btn vc-more-btn",
		});
		moreBtn.setAttribute("aria-label", "更多操作");
		moreBtn.setAttribute("aria-haspopup", "menu");
		moreBtn.addEventListener("click", (evt) => {
			const items: MoreMenuItem[] = [
				{
					label: "对比当前文件",
					checked: this.cmpCurrent,
					onClick: () => {
						this.cmpCurrent = !this.cmpCurrent;
						if (this.selected) void this.showDiff(this.selected);
					},
					group: "查看",
				},
			];
			if (this.src.ignoreVersion) {
				items.push({
					label: "忽略此变更",
					icon: "eye-off",
					onClick: () => void this.ignore(),
					group: "危险操作",
					danger: true,
				});
			}
			items.push({
				label: "恢复此版本",
				icon: "rotate-ccw",
				onClick: () => void this.restoreWithConfirm(),
				group: "危险操作",
				danger: true,
			});
			openMoreMenu(items, { evt });
		});

		if (this.selected) void this.showDiff(this.selected);

		// V4（2026-10-14）：F3 / Shift+F3 跳到下一处 / 上一处差异
		this.scope?.register(null, "F3", (e: KeyboardEvent) => {
			e.preventDefault();
			this.jumpToDiff(1);
			return false;
		});
		this.scope?.register(["Shift"], "F3", (e: KeyboardEvent) => {
			e.preventDefault();
			this.jumpToDiff(-1);
			return false;
		});
	}

	/**
	 * 字数「心电图」区块（新功能一 P1）。
	 *
	 * 移动端默认收起（弹窗竖向空间紧，diff 优先），桌面默认展开；
	 * 展开状态存在实例字段上 —— 点曲线上的点会重建整块，用局部变量会一开一收。
	 */
	private renderSparkline(host: HTMLElement): void {
		const box = host.createDiv({ cls: "vc-spark-box" });
		const head = box.createDiv({ cls: "vc-spark-head" });
		const toggle = head.createEl("button", { cls: "vc-spark-toggle" });
		toggle.type = "button";
		toggle.createSpan({ text: "字数走势" });
		const arrow = toggle.createSpan({ cls: "vc-spark-arrow", text: this.sparkOpen ? "▾" : "▸" });
		toggle.title = "每个点是一个版本；点曲线上的点可直接切到那个版本";
		const body = box.createDiv({ cls: "vc-spark-body" + (this.sparkOpen ? "" : " is-collapsed") });
		body.appendChild(
			buildVersionSparkline(this.versions, {
				selectedRef: this.selected?.ref,
				isMobile: Platform.isMobile,
				onPick: (v) => {
					this.selected = v;
					this.render();
				},
			}),
		);
		toggle.addEventListener("click", () => {
			this.sparkOpen = !this.sparkOpen;
			body.toggleClass("is-collapsed", !this.sparkOpen);
			arrow.setText(this.sparkOpen ? "▾" : "▸");
		});
	}

	private async showDiff(v: FileVersion): Promise<void> {
		let oldText: string;
		let newText: string;
		if (this.cmpCurrent && v.ref !== "WORKING") {
			// 对比当前文件：旧=所选历史版本，新=实时文件内容
			oldText = (await this.src.getFileContent(v.ref, this.path)) ?? "";
			const live = this.app.vault.getAbstractFileByPath(this.path);
			newText = live instanceof TFile ? await this.app.vault.cachedRead(live) : "";
		} else {
			// 默认：定位上一版本（versions 按时间倒序，相邻即上一版本）
			const idx = this.versions.indexOf(v);
			const prev =
				idx >= 0 && idx < this.versions.length - 1
					? this.versions[idx + 1]
					: undefined;
			oldText = prev
				? (await this.src.getFileContent(prev.ref, this.path)) ?? ""
				: "";
			newText = (await this.src.getFileContent(v.ref, this.path)) ?? "";
		}
		this.curOld = oldText;
		this.curNew = newText;
		this.renderDiffView();
	}

	private renderDiffView(): void {
		const box = this.contentEl.querySelector(".vc-diff-box") as HTMLElement;
		if (!box) return;
		box.empty();
		// 切换版本时淡入（纯 CSS，R10 内联兜底，不污染文件）
		box.style.setProperty("transition", "opacity 140ms ease", "important");
		box.style.setProperty("opacity", "0", "important");
		requestAnimationFrame(() => box.style.setProperty("opacity", "1", "important"));
		if (this.curOld === this.curNew) {
			box.createSpan({ text: "（无差异）", cls: "vc-hint" });
			return;
		}
		// 初始版本（无上一版本，old 为空）/ 已删除文件（new 为空）：整段即新增/删除，
		// 没有可对照的基线，做词级 diff 既无意义又极易把整篇内容拆成上万个 DOM 节点卡死主线程。
		// 直接按纯文本整段展示，避免死机。
		if (this.curOld === "" || this.curNew === "") {
			this.renderNoBaseDiff(box);
			return;
		}
		// 超大文件回退纯文本行 diff，避免 LCS 卡顿（阈值统一见 diff-guards.ts 的 HISTORY_DIFF_*）
		const tooBig =
			this.curOld.length > HISTORY_DIFF_MAX_CHARS ||
			this.curNew.length > HISTORY_DIFF_MAX_CHARS ||
			this.curOld.split("\n").length + this.curNew.split("\n").length > HISTORY_DIFF_MAX_LINES;
		if (tooBig) {
			this.renderRawDiff(box, this.diffView === "onlydiff");
			return;
		}
		const hunks = diffLinesStructured(this.curOld, this.curNew);
		if (this.diffView === "split") this.renderSplit(box, hunks);
		else if (this.diffView === "onlydiff") this.renderOnlyDiff(box, hunks);
		else this.renderInline(box, hunks);
	}

	/**
	 * 无基线对照（初始版本 old 为空 / 已删除文件 new 为空）时的降级渲染：
	 * 整段内容即新增或删除，没有可对照的上一版本，做词级 diff 既无意义又极易卡死主线程。
	 * 直接以单个 <pre> 整段文本展示，O(1) 个 DOM 节点。
	 */
	private renderNoBaseDiff(box: HTMLElement): void {
		const initial = this.curOld === "";
		const content = initial ? this.curNew : this.curOld;
		box.title = initial
			? "初始版本：首次记录的内容（无更早版本可对照）"
			: "文件已删除：此版本为最后保留的内容";
		const pre = box.createEl("pre", {
			cls:
				"vc-content-box " +
				(initial ? "vc-diff-add-block" : "vc-diff-del-block"),
		});
		pre.setText(content || "（空）");
	}

	/** 超大文件回退：逐行文本 diff。「仅差异」时跳过上下文行，只显示增/删。 */
	private renderRawDiff(box: HTMLElement, onlyDiff: boolean): void {
		const diff = diffLines(this.curOld, this.curNew);
		for (const raw of diff.text.split("\n")) {
			if (raw.startsWith("+ ")) {
				box.createDiv({ cls: "vc-diff-line vc-diff-add vc-diff-hunk", text: onlyDiff ? raw.slice(2) : raw });
			} else if (raw.startsWith("- ")) {
				box.createDiv({ cls: "vc-diff-line vc-diff-del vc-diff-hunk", text: onlyDiff ? raw.slice(2) : raw });
			} else if (raw.startsWith("  ")) {
				if (!onlyDiff)
					box.createDiv({ cls: "vc-diff-line vc-diff-ctx", text: raw.slice(2) });
			} else if (raw.length) {
				if (!onlyDiff)
					box.createDiv({ cls: "vc-diff-line vc-diff-ctx", text: raw });
			}
		}
	}

	/** 仅差异视图：跳过所有上下文行，只展示增/删/改片段（旧红新绿逐行对照）。 */
	private renderOnlyDiff(box: HTMLElement, hunks: DiffHunk[]): void {
		for (const h of hunks) {
			if (h.type === "equal") continue;
			// V3（2026-10-14）：纯删除块 h.new 是 "" 而非 undefined，必须用真值判断，
			// 否则会渲染出一行「空绿格」；纯新增同理避免「空红格」。
			const oldLines = h.old ? h.old.split("\n") : [];
			const newLines = h.new ? h.new.split("\n") : [];
			for (const l of oldLines)
				if (l.length) box.createDiv({ cls: "vc-diff-line vc-diff-del vc-diff-hunk", text: l });
			for (const l of newLines)
				if (l.length) box.createDiv({ cls: "vc-diff-line vc-diff-add vc-diff-hunk", text: l });
		}
		if (box.childElementCount === 0) {
			box.createSpan({ text: "（无差异）", cls: "vc-hint" });
		}
	}

	/** 内联视图：上下文整行灰、修改行词级红绿高亮（不显示 +/- 前缀）。 */
	private renderInline(box: HTMLElement, hunks: DiffHunk[]): void {
		for (const h of hunks) {
			if (h.type === "equal") {
				box.createDiv({ cls: "vc-diff-line vc-diff-ctx" }).setText(h.old ?? "");
				continue;
			}
			if (h.old !== undefined && h.new === undefined) {
				box.createDiv({ cls: "vc-diff-line vc-diff-del vc-diff-hunk" }).setText(h.old);
				continue;
			}
			if (h.new !== undefined && h.old === undefined) {
				box.createDiv({ cls: "vc-diff-line vc-diff-add vc-diff-hunk" }).setText(h.new);
				continue;
			}
			const div = box.createDiv({ cls: "vc-diff-line vc-diff-change vc-diff-hunk" });
			const wd = h.inline ?? diffWordsSafe(h.old ?? "", h.new ?? "");
			if (wd) {
				for (const w of wd) {
					if (w.type === "eq") div.appendChild(document.createTextNode(w.text));
					else if (w.type === "add")
						div.createSpan({ cls: "vc-diff-ins", text: w.text });
					else div.createSpan({ cls: "vc-diff-del-inline", text: w.text });
				}
			} else {
				// 块过大：放弃词级高亮，整段纯文本显示（避免 diffWords O(n*m) 卡死）
				div.setText(h.new ?? "");
			}
		}
	}

	/** 并排视图：左旧右新，逐行对齐；修改行词级高亮。 */
	private renderSplit(box: HTMLElement, hunks: DiffHunk[]): void {
		for (const h of hunks) {
			const row = box.createDiv({ cls: "vc-diff-split-row" + (h.type !== "equal" ? " vc-diff-hunk" : "") });
			const left = row.createDiv({ cls: "vc-diff-side vc-diff-side-old" });
			const right = row.createDiv({ cls: "vc-diff-side vc-diff-side-new" });
			if (h.type === "equal") {
				left.setText(h.old ?? "");
				right.setText(h.new ?? "");
				continue;
			}
			// V3（2026-10-14）：纯删除块 h.new 是 "" 而非 undefined，纯新增 h.old 是 "" 而非 undefined。
			// 原 `=== undefined` 判断恒不成立，导致纯删除右栏拿到空绿格、纯新增左栏拿到空红格。
			// 改用真值判断：空的一侧显示灰底占位，非空一侧显示对应增/删色。
			if (h.old) {
				left.addClass("vc-diff-del");
				left.setText(h.old);
			} else {
				left.addClass("vc-diff-empty");
			}
			if (h.new) {
				right.addClass("vc-diff-add");
				right.setText(h.new);
			} else {
				right.addClass("vc-diff-empty");
			}
			if (h.old && h.new) {
			left.empty();
			right.empty();
			const wd = h.inline ?? diffWordsSafe(h.old, h.new);
			if (wd) {
				for (const w of wd) {
					if (w.type === "eq") {
						left.appendChild(document.createTextNode(w.text));
						right.appendChild(document.createTextNode(w.text));
					} else if (w.type === "add")
						right.createSpan({ cls: "vc-diff-ins", text: w.text });
					else left.createSpan({ cls: "vc-diff-del-inline", text: w.text });
				}
			} else {
				// 块过大：放弃词级高亮，整段纯文本显示
				left.setText(h.old);
				right.setText(h.new);
			}
		}
		}
	}

	/** V4（2026-10-14）：在历史弹窗 diff 里跳到上一处 / 下一处差异并滚入视野。 */
	private jumpToDiff(dir: number): void {
		const box = this.contentEl.querySelector(".vc-diff-box") as HTMLElement | null;
		if (!box) return;
		const hunks = Array.from(box.querySelectorAll(".vc-diff-hunk")) as HTMLElement[];
		if (hunks.length === 0) return;
		const activeIdx = hunks.findIndex((h) => h.classList.contains("vc-diff-hunk-active"));
		let next = activeIdx < 0 ? (dir > 0 ? 0 : hunks.length - 1) : activeIdx + dir;
		if (next < 0) next = 0;
		if (next >= hunks.length) next = hunks.length - 1;
		hunks.forEach((h) => h.classList.remove("vc-diff-hunk-active"));
		const el = hunks[next];
		el.classList.add("vc-diff-hunk-active");
		el.scrollIntoView({ block: "center" });
		new Notice(`差异 ${next + 1} / ${hunks.length}`, 1200);
	}

	private async viewContent(): Promise<void> {
		if (!this.selected) return;
		const content = await this.src.getFileContent(this.selected.ref, this.path);
		const box = this.contentEl.querySelector(".vc-diff-box");
		if (box) {
			box.empty();
			const pre = box.createEl("pre", { cls: "vc-content-box" });
			pre.setText(content || "（空）");
		}
	}

	/**
	 * 打开当前笔记本体。
	 * ⚠️ 文件不在时**只提示、不打开**：旧实现走 `openLinkText`，那是链接语义，
	 * 会凭空新建一个同名空笔记（2026-10-27 用户报 BH-22）。
	 */
	private openNote(): void {
		openExistingNote(this.app, this.path);
		this.close();
	}

	/** 恢复此版本：先二次确认（高危，会覆盖当前文件内容），确认后才真恢复。 */
	private async restoreWithConfirm(): Promise<void> {
		// 高危：恢复会用历史版本覆盖当前文件内容，且当前内容可能无法恢复
		const name = this.path.split("/").pop() ?? this.path;
		const ok = await confirmAction(
			this.app,
			`确定恢复《${name}》的历史版本吗？\n\n当前文件内容将被历史版本覆盖，且覆盖后可能无法直接找回当前内容。`,
			{ confirmText: "恢复此版本", cancelText: "取消" },
		);
		if (ok) void this.restore();
	}

	private async restore(): Promise<void> {
		if (!this.selected) return;
		try {
			// 安全网（路线图 #3）：恢复前先把当前实时内容备份到笔记 + 记入版本链，使恢复可逆
			const backed = await this.backupBeforeRestore();
			await this.src.snapshotCurrent?.(this.path);
			await this.src.restoreVersion(this.selected.ref, this.path);
			this.store.refresh();
			new Notice(
				"已恢复" +
					(backed
						? "；恢复前内容已备份到 _恢复备份/ 且记入版本链，可再次恢复回去"
						: "（未找到可备份的当前内容）"),
			);
			auditLog.record({
				op: "recover",
				files: [this.path],
				ok: true,
				backupDir: backed ? "_恢复备份" : undefined,
			});
			chronicle.opRecover(this.path);
			this.close();
		} catch (e) {
			new Notice("Vault Changelog：恢复失败 - " + (e instanceof Error ? e.message : String(e)));
			auditLog.record({
				op: "recover",
				files: [this.path],
				ok: false,
				detail: e instanceof Error ? e.message : String(e),
			});
		}
	}

	/**
	 * 恢复前安全网（路线图 #3）：把文件当前实时内容复制一份到 vault 内的
	 * `_恢复备份/<安全文件名>-<时间戳>.md`，供用户随时找回。
	 * 返回是否成功生成备份。读取/写入失败时静默跳过（不影响恢复主流程）。
	 */
	private async backupBeforeRestore(): Promise<boolean> {
		try {
			const abs = normalizePath(this.path);
			const file = this.app.vault.getAbstractFileByPath(abs);
			if (!(file instanceof TFile)) return false;
			const content = await this.app.vault.adapter.read(abs);
			const safeName = this.path.replace(/[\\/]/g, "·");
			const ts = new Date().toISOString().replace(/[:.]/g, "-");
			const backupPath = normalizePath(`_恢复备份/${safeName}-${ts}.md`);
			await this.app.vault.adapter.mkdir(normalizePath("_恢复备份"));
			await this.app.vault.adapter.write(
				backupPath,
				`> 自动备份（恢复前生成） · 原文件：\`${this.path}\` · 时间：${new Date().toLocaleString()}\n\n---\n\n${content}`,
			);
			return true;
		} catch {
			return false;
		}
	}

	private async ignore(): Promise<void> {
		if (!this.selected || !this.src.ignoreVersion) return;
		try {
			await this.src.ignoreVersion(this.selected.ref, this.path);
			this.store.refresh();
			this.close();
		} catch (e) {
			new Notice("Vault Changelog：忽略失败 - " + (e instanceof Error ? e.message : String(e)));
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

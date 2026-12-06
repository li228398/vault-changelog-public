import { ItemView, WorkspaceLeaf, TFile, setIcon, Notice } from "obsidian";
import type VaultChangelog from "../main";
import { logError } from "../ui/error-log-panel";
import {
	getReadingStatus,
	getNoteTags,
	getNoteWordCount,
	getReadingDates,
	isOverdue,
	setReadingStatus,
	READING_STATUS_FIELD,
	READING_START_FIELD,
	READING_PLAN_FIELD,
	READING_DONE_FIELD,
	READING_PRIORITY_FIELD,
	type ReadingStatus,
} from "../reading-status";
import { buildCard } from "../ui/components";
import { buildEmptyState } from "../ui/empty-state";
import { confirmAction } from "../ui/confirm";
import { swallow } from '../core/swallow'
import { normalizeDateKey } from "../utils/date";

export const READING_PROFILE_VIEW_TYPE = "vault-changelog-reading-profile";

/** 效率分显示：最多保留两位小数（整数不带 .00，如 86 / 77.78）。 */
const fmtEff = (n: number): string => String(Number(n.toFixed(2)));

interface ProfileRec {
	file: TFile;
	status: ReadingStatus;
	dates: ReturnType<typeof getReadingDates>;
	tags: string[];
	words: number;
}

/** 状态筛选：null=全部 */
type StatusFilter = ReadingStatus | null;
/** 优先级筛选：null=全部 */
type PriorityFilter = "优先" | "普通" | null;

export class ReadingProfileView extends ItemView {
	plugin: VaultChangelog;

	// 筛选状态
	private statusFilter: StatusFilter = null;
	private priorityFilter: PriorityFilter = null;
	// recs 缓存（类级，避免每次 render 全库 545 篇重算 tags/wordCount 卡顿）
	private recsCache: { sig: string; recs: ProfileRec[] } | null = null;
	// 视图关闭标志：防止 onClose 后定时器/异步回调仍写入已卸载 DOM（泄漏 + 僵尸渲染）
	private closed = false;
	/** 是否已渲染过一次：首次渲染让卡片播放入场动画，之后不再重复播放（避免闪烁）。 */
	private firstRendered = false;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return READING_PROFILE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "阅读画像";
	}
	getIcon(): string {
		return "book-open";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.firstRendered = false;
		try {
			this.containerEl.empty();
			this.containerEl.createDiv({ cls: "vc-reading-profile" });
			this.render();
		} catch (e) {
			// 兜底：任何初始化异常都不要拖垮整个 Obsidian 宿主，降级为可见错误提示。
			logError("[VaultChangelog] 阅读画像初始化失败", e instanceof Error ? e.message : String(e));
			this.containerEl.empty();
			this.containerEl.appendChild(
				buildEmptyState({
					icon: "alert-triangle",
					text: "阅读画像加载失败",
					sub: "请查看开发者控制台日志，或重启 Obsidian 后重试。",
				}),
			);
		}
	}

	/** 书架改变状态后，由 plugin.readingProfileRefresh() 调用。 */
	private refreshTimer: number | null = null;
	refresh(): void {
		// 防抖：书架高频改状态时合并渲染，避免 545 篇全量重算卡顿
		if (this.closed) return;
		if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			if (!this.closed && this.containerEl) this.render();
		}, 220);
	}

	async onClose(): Promise<void> {
		this.closed = true;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.recsCache = null;
	}

	/**
	 * 数据修复条：扫描「有阅读状态但缺开始/已读日期」的笔记（旧版本迁移缺口），
	 * 在其上方提示并支持一键补全。补全调用 setReadingStatus（同状态），仅补空日期、不改状态。
	 */
	private appendDateFixBanner(root: HTMLElement, recs: ProfileRec[]): void {
		const needFix = recs.filter(
			(r) =>
				r.status !== "未读" &&
				((r.status === "在读" && (!r.dates.start || !r.dates.plan)) ||
					(r.status === "已读" &&
						(!r.dates.start || !r.dates.done || !r.dates.plan))),
		);
		if (needFix.length === 0) return;

		const banner = document.createElement("div");
		banner.className = "vc-rp-fixbanner";
		const info = document.createElement("div");
		info.className = "vc-rp-fixbanner-info";
		info.append(
			"检测到 ",
			createEl("b", { text: String(needFix.length) }),
			" 篇带阅读状态但缺少借阅日期的笔记（这些笔记会让下方「借阅台账 / 效率分 / 阅读节奏 / 标签×效率分」等模块显空白）。点击补全即可修复。",
		);
		const btn = document.createElement("button");
		btn.className = "vc-rp-fixbanner-btn";
		btn.textContent = "一键补全借阅日期";
		btn.addEventListener("click", async () => {
			btn.disabled = true;
			btn.textContent = "修复中…";
			let ok = 0;
			for (const r of needFix) {
				try {
					await setReadingStatus(this.app, r.file, r.status);
					ok++;
				} catch (e) {
				  /* 单条失败不影响其余 */
				  swallow('views/reading-profile-view:silent', e)
				}
			}
			new Notice(`已补全 ${ok}/${needFix.length} 篇借阅日期，正在刷新…`);
			this.recsCache = null; // 失效缓存
			this.render();
		});
		banner.append(info, btn);
		root.appendChild(banner);
	}

	private renderToken = 0;
	private render(): void {
		if (this.closed) return;
		const token = ++this.renderToken; // 作废上一次未完成的分帧渲染，避免叠加卡死
		try {
			this.renderInner(token);
		} catch (e) {
			// 兜底：单个模块异常（如某笔记 frontmatter 畸形）不得拖垮整页。
			// 降级为错误提示卡片，其余已渲染模块保留。
			logError("[VaultChangelog] 阅读画像渲染中断（已局部降级）", e instanceof Error ? e.message : String(e));
			const root = this.containerEl;
			if (!root.querySelector(".vc-rp-crash")) {
				root.appendChild(
					buildEmptyState({
						icon: "alert-triangle",
						text: "部分模块渲染出错",
						sub: "已跳过出错模块，其余数据正常显示；详情见开发者控制台。",
					}),
				);
			}
		}
	}

	/**
	 * 分帧把模块卡 append 到 root：每帧最多 2 个，避免长时间同步构建 545 篇全量 DOM 阻塞主线程（表现为「死机」白屏）。
	 * token 与 render 同步自增，新的 render 会作废旧分帧队列。
	 */
	private flushCards(root: HTMLElement, cards: (() => HTMLElement)[], token: number): void {
		let i = 0;
		const step = () => {
			if (this.closed || token !== this.renderToken) return;
			const end = Math.min(i + 2, cards.length);
			for (; i < end; i++) {
				try {
					root.appendChild(cards[i]());
				} catch (e) {
					logError("[VaultChangelog] 模块渲染失败（已跳过）", e instanceof Error ? e.message : String(e));
				}
			}
			if (i < cards.length) requestAnimationFrame(step);
		};
		requestAnimationFrame(step);
	}

	private renderInner(token: number): void {
		const root = this.containerEl;
		root.empty();
		// 包裹层：卡片放进 .vc-reading-profile，使其匹配 CSS（flex 列布局 + 入场动画守卫）。
		// 每次渲染重建该层，故首次渲染后靠 is-rendered 标记跳过后续动画（与看板 .vc-dashboard 一致）。
		const profile = root.createDiv({ cls: "vc-reading-profile" });
		// 非首次渲染：立即挂 is-rendered，本次新建的卡片不再播放入场动画
		if (this.firstRendered) profile.classList.add("is-rendered");

		const app = this.app;
		const notes = app.vault.getMarkdownFiles();
		// 带状态/优先级的记录（类级缓存：笔记数量签名变化才重算，避免每次 render 全库扫描卡顿）
		const sig = String(notes.length);
		if (!this.recsCache || this.recsCache.sig !== sig) {
			const recs = notes.map((f) => {
				const status = getReadingStatus(app, f);
				const dates = getReadingDates(
					(app.metadataCache.getFileCache(f)?.frontmatter ?? {}) as Record<string, unknown>,
				);
				return {
					file: f,
					status,
					dates,
					tags: getNoteTags(app, f),
					words: getNoteWordCount(app, f),
				};
			});
			this.recsCache = { sig, recs };
		}
		const recs = this.recsCache.recs;

		// 全局空态：没有任何阅读数据（无笔记，或所有笔记都无阅读状态）时，
		// 直接给一张大引导卡，不渲染下方 9 张模块卡（避免一整页空白）。
		const hasData = recs.some((r) => r.status !== "未读" || r.dates.start || r.dates.plan || r.dates.done);
		if (!hasData) {
			this.renderGlobalEmpty(profile);
			return;
		}

		// 应用筛选
		const filtered = recs.filter((r) => {
			if (this.statusFilter && r.status !== this.statusFilter) return false;
			if (this.priorityFilter && r.dates.priority !== this.priorityFilter) return false;
			return true;
		});

		// 分帧渲染：把模块卡构建收集为工厂函数，用 requestAnimationFrame 分批 append（每帧 2 个），
		// 避免一次性构建 545 篇 + 10 模块卡的长同步任务阻塞主线程（表现为「死机」白屏）。
		const cards: (() => HTMLElement)[] = [];
		cards.push(() => {
			const topActions: HTMLElement[] = [];
			if (this.hasSampleNotes()) {
				topActions.push(this.linkButton("删除示例笔记", () => this.deleteSampleNotes()));
			} else {
				topActions.push(this.linkButton("生成示例笔记", () => this.generateSampleNotes()));
			}
			const topCard = buildCard({
				icon: "sliders-horizontal",
				title: "筛选与数据", sub: "按状态与优先级切分，右上角是当前范围的篇数",
				content: this.buildFilterBar(recs),
				actions: topActions,
			});
			// 数据修复条：检测到「有阅读状态但缺开始/已读日期」的笔记（旧数据迁移缺口），
			// 提供一键补全入口，否则下方依赖日期的模块会显空白（看似缺陷）。
			this.appendDateFixBanner(topCard, recs);
			return topCard;
		});
		cards.push(() => buildCard({ icon: "layout-grid", title: "阅读概览", sub: "核心数据概览，了解你的阅读全貌", content: this.buildOverview(recs, filtered) }));
		cards.push(() => buildCard({ icon: "git-branch", title: "阅读转化漏斗", sub: "从接触到完成，看见你的阅读转化路径", content: this.buildFunnel(recs) }));
		cards.push(() =>
			buildCard({
				icon: "book-copy",
				title: "借阅台账", sub: "记录你的阅读旅程",
				content: this.buildLedger(filtered),
				actions: [
					this.linkButton("打开书架视图", () => {
						void this.plugin.activateView("vault-changelog-bookshelf").catch(() => {});
					}),
				],
			}),
		);
		cards.push(() => buildCard({ icon: "tags", title: "已读标签偏好", sub: "读完之后，你最常落在哪些主题上", content: this.buildTagPref(filtered) }));
		cards.push(() => buildCard({ icon: "trending-up", title: "效率分排行（在读）", sub: "在读笔记里，谁读得最透", content: this.buildEfficiencyRank(filtered) }));
		cards.push(() => buildCard({ icon: "calendar-range", title: "阅读节奏（近 6 月）", sub: "开始与完成的对比，看见你的阅读节奏", content: this.buildRhythm(recs) }));
		cards.push(() => buildCard({ icon: "flame", title: "连续阅读习惯", sub: "坚持阅读，遇见更好的自己", content: this.buildStreak(recs) }));
		cards.push(() => buildCard({ icon: "bar-chart-3", title: "标签 × 效率分", sub: "哪些主题读得又快又透", content: this.buildTagEfficiency(filtered) }));
		cards.push(() => buildCard({ icon: "alarm-clock", title: "超期提醒", sub: "已过预计完成日、仍未读完的", content: this.buildOverdue(filtered) }));
		cards.push(() => buildCard({ icon: "hourglass", title: "久借 / 弃读分析", sub: "借了很久没动静的，值得清理一次", content: this.buildStalled(filtered) }));
		this.flushCards(profile, cards, token);
		// 标记已渲染：下次渲染即为「非首次」，新建卡片不再播放入场动画
		this.firstRendered = true;
	}

	/** 全局空态：没有任何阅读数据时，给一张大引导卡（去书架 / 生成示例笔记）。 */
	private renderGlobalEmpty(root: HTMLElement): void {
		const card = buildCard({
			icon: "book-open",
			title: "阅读画像",
			content: buildEmptyState({
				icon: "book-open",
				text: "还没有阅读数据",
				sub: "借阅笔记或标记已读后，这里会展示你的阅读转化、效率分、标签偏好等画像。也可以一键生成示例笔记直接预览效果。",
				action: {
					label: "去书架借阅",
					primary: false,
					onClick: () => {
						void this.plugin.activateView("vault-changelog-bookshelf").catch(() => {});
					},
				},
			}),
			actions: [
				this.linkButton("生成示例笔记", () => this.generateSampleNotes()),
				this.linkButton("去书架", () => {
					void this.plugin.activateView("vault-changelog-bookshelf").catch(() => {});
				}),
			],
		});
		root.appendChild(card);
	}

	// ——— 顶部筛选栏 ———
	private buildFilterBar(recs: ProfileRec[]): HTMLElement {
		const bar = document.createElement("div");
		bar.className = "vc-rp-filterbar";

		// 状态分段（A4：加组标签，两组同屏时看得出各管什么）
		const statusLbl = bar.createSpan({ cls: "vc-rp-seg-label", text: "状态" });
		const seg = document.createElement("div");
		seg.className = "vc-rp-seg";
		const statusOpts: { label: string; val: StatusFilter }[] = [
			{ label: "全部", val: null },
			{ label: "未读", val: "未读" },
			{ label: "在读", val: "在读" },
			{ label: "已读", val: "已读" },
		];
		for (const o of statusOpts) {
			const btn = seg.createEl("button", { cls: "vc-rp-seg-btn", text: o.label });
			if (this.statusFilter === o.val) btn.classList.add("is-active");
			btn.addEventListener("click", () => {
				this.statusFilter = o.val;
				this.refresh(); // 防抖，避免连点全量重建卡顿
			});
			seg.appendChild(btn);
		}
		bar.appendChild(seg);

		// 优先级分段（A4：组标签）
		const prioLbl = bar.createSpan({ cls: "vc-rp-seg-label", text: "优先级" });
		const prio = document.createElement("div");
		prio.className = "vc-rp-seg vc-rp-seg-prio";
		const prioOpts: { label: string; val: PriorityFilter }[] = [
			{ label: "全部优先级", val: null },
			{ label: "优先", val: "优先" },
			{ label: "普通", val: "普通" },
		];
		for (const o of prioOpts) {
			const btn = prio.createEl("button", { cls: "vc-rp-seg-btn", text: o.label });
			if (this.priorityFilter === o.val) btn.classList.add("is-active");
			btn.addEventListener("click", () => {
				this.priorityFilter = o.val;
				this.refresh(); // 防抖，避免连点全量重建卡顿
			});
			prio.appendChild(btn);
		}
		bar.appendChild(prio);

		// 清除筛选
		if (this.statusFilter || this.priorityFilter) {
			const clear = bar.createEl("button", {
				cls: "vc-rp-clear",
				attr: { "aria-label": "清除筛选", title: "清除筛选" },
			});
			setIcon(clear.createSpan({ cls: "vc-rp-clear-ico" }), "x");
			clear.createSpan({ text: "清除" });
			clear.addEventListener("click", () => {
				this.statusFilter = null;
				this.priorityFilter = null;
				this.refresh(); // 防抖
			});
		}

		// 计数提示
		const count = bar.createSpan({ cls: "vc-rp-filter-count" });
		count.textContent = `共 ${recs.length} 篇`;

		return bar;
	}

	// ——— 概览 ———
	private buildOverview(
		recs: ProfileRec[],
		filtered: ProfileRec[],
	): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-stats";
		const total = recs.length || 1;
		const read = recs.filter((r) => r.status === "已读").length;
		const reading = recs.filter((r) => r.status === "在读").length;
		const unread = recs.filter((r) => r.status === "未读").length;

		// 平均效率分（已读 + 在读，有开始/计划日期）
		const effRecs = recs.filter((r) => r.dates.start && r.dates.plan);
		let avgEff = 0;
		if (effRecs.length) {
			avgEff =
				effRecs.reduce((s, r) => s + this.effScore(r.dates.start!, r.dates.plan!), 0) /
				effRecs.length;
		}
		const finished = recs.filter((r) => r.status === "已读" && r.dates.done).length;

		// 2026-12-05（p5 定稿档）：每格「图标 + 标签」一行、数字一行；
		// 六格同构后靠图标定位，颜色只作辅助（原有 is-done/is-reading/is-unread 类保留）。
		const stat = (val: string, lbl: string, icon: string, cls = "") => {
			const el = wrap.createDiv({ cls: "vc-rp-stat" + (cls ? " " + cls : "") });
			const head = el.createDiv({ cls: "vc-rp-stat-head" });
			const ico = head.createSpan({ cls: "vc-rp-stat-ico" });
			setIcon(ico, icon);
			head.createSpan({ cls: "vc-rp-stat-lbl", text: lbl });
			el.createDiv({ cls: "vc-rp-stat-val", text: val });
			return el;
		};
		stat(String(total), "笔记总数", "layers");
		stat(String(read), "已读", "check-circle-2", "is-done");
		stat(String(reading), "在读", "book-open", "is-reading");
		stat(String(unread), "未读", "book", "is-unread");
		stat(avgEff ? fmtEff(avgEff) : "—", "平均效率分", "gauge");
		stat(String(finished), "累计读完", "trophy");

		if (this.statusFilter || this.priorityFilter) {
			const note = wrap.createDiv({ cls: "vc-rp-stat-note" });
			note.textContent = `当前筛选：${filtered.length} 篇`;
		}
		return wrap;
	}

	// ——— 状态转化漏斗 ———
	private buildFunnel(recs: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-funnel";
		const total = recs.length || 1;
		const unread = recs.filter((r) => r.status === "未读").length;
		const reading = recs.filter((r) => r.status === "在读").length;
		const read = recs.filter((r) => r.status === "已读").length;

		const stages = [
			{ label: "未读", n: unread, cls: "is-unread" },
			{ label: "在读", n: reading, cls: "is-reading" },
			{ label: "已读", n: read, cls: "is-done" },
		];
		for (const s of stages) {
			const row = wrap.createDiv({ cls: "vc-rp-funnel-row" });
			row.createDiv({ cls: "vc-rp-funnel-lbl", text: s.label });
			const track = row.createDiv({ cls: "vc-rp-funnel-track" });
			const fill = track.createDiv({ cls: `vc-rp-funnel-fill ${s.cls}` });
			fill.style.width = `${Math.round((s.n / total) * 100)}%`;
			fill.title = `${s.label}：${s.n} 篇`;
			row.createDiv({
				cls: "vc-rp-funnel-val",
				text: `${s.n}（${Math.round((s.n / total) * 100)}%）`,
			});
		}

		// 转化提示
		const tip = wrap.createDiv({ cls: "vc-rp-funnel-tip" });
		const startedRate = Math.round(((reading + read) / total) * 100);
		const doneRate = Math.round((read / total) * 100);
		tip.textContent = `启动率 ${startedRate}% · 读完率 ${doneRate}%`;
		return wrap;
	}

	// ——— 借阅台账 ———
	private buildLedger(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-ledger";
		const lent = filtered
			.filter((r) => r.dates.start)
			.sort((a, b) => (b.dates.start! > a.dates.start! ? 1 : -1));
		if (lent.length === 0) {
			wrap.appendChild(
				buildEmptyState({
					icon: "book-open-check",
					text: "暂无借阅台账",
					sub: "在书架视图点击笔记的「借阅」按钮即可开始追踪。",
					action: {
						label: "去书架借阅",
						onClick: () => {
							void this.plugin.activateView("vault-changelog-bookshelf").catch(() => {});
						},
					},
				}),
			);
			return wrap;
		}
		for (const r of lent) {
			const row = wrap.createDiv({ cls: "vc-rp-ledger-row" });
			const main = row.createDiv({ cls: "vc-rp-ledger-main" });
			const link = main.createEl("a", { cls: "vc-rp-link", text: r.file.basename });
			link.addEventListener("click", (e) => {
				e.preventDefault();
				void this.app.workspace.getLeaf(false).openFile(r.file);
			});
			link.title = r.file.path;
			const sub = main.createDiv({ cls: "vc-rp-ledger-sub" });
			const parts: string[] = [];
			if (r.dates.start) parts.push(`始于 ${r.dates.start}`);
			if (r.dates.plan) parts.push(`计划 ${r.dates.plan}`);
			if (r.dates.done) parts.push(`完成 ${r.dates.done}`);
			if (r.dates.priority) parts.push(`[${r.dates.priority}]`);
			sub.textContent = parts.join(" · ");

			const right = row.createDiv({ cls: "vc-rp-ledger-right" });
			// 时长
			if (r.dates.start) {
				const dur = this.daysBetween(r.dates.start, this.todayStr());
				const durEl = right.createSpan({ cls: "vc-rp-dur" });
				durEl.textContent = r.status === "已读" ? `${dur}天` : `已${dur}天`;
			}
			// 状态徽标
			const badge = right.createSpan({
				cls: `vc-rp-badge ${this.badgeCls(r.status, r.dates.plan)}`,
				text: this.badgeText(r.status, r.dates.plan),
			});
			// 跳转书架
			const toShelf = right.createEl("button", { cls: "vc-rp-shelf-btn", text: "书架" });
			toShelf.title = "在书架视图中定位";
			toShelf.addEventListener("click", () => this.jumpToShelf(r.file.path));
		}
		return wrap;
	}

	// ——— 已读标签偏好 ———
	private buildTagPref(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-tags";
		const tagCount = new Map<string, number>();
		for (const r of filtered) {
			if (r.status !== "已读") continue;
			for (const t of r.tags) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
		}
		if (tagCount.size === 0) {
			wrap.appendChild(
				buildEmptyState({
					icon: "tags",
					text: "暂无标签偏好",
					sub: "给已读笔记加上 #标签 后，这里会显示你的阅读主题偏好。",
					action: {
						label: "生成示例笔记",
						onClick: () => this.generateSampleNotes(),
					},
				}),
			);
			return wrap;
		}
		const max = Math.max(...tagCount.values());
		const sorted = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
		for (const [tag, n] of sorted) {
			const row = wrap.createDiv({ cls: "vc-rp-tag-row" });
			row.createDiv({ cls: "vc-rp-tag-name", text: "#" + tag });
			const track = row.createDiv({ cls: "vc-rp-tag-track" });
			const fill = track.createDiv({ cls: "vc-rp-tag-fill" });
			fill.style.width = `${Math.round((n / max) * 100)}%`;
			fill.title = `#${tag}：${n} 篇已读`;
			row.createDiv({ cls: "vc-rp-tag-val", text: String(n) });
		}
		return wrap;
	}

	// ——— 效率分排行 ———
	private buildEfficiencyRank(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-rank";
		const scored = filtered
			.filter((r) => r.dates.start && r.dates.plan)
			.map((r) => ({
				file: r.file,
				status: r.status,
				score: this.effScore(r.dates.start!, r.dates.plan!),
				plan: r.dates.plan!,
			}))
			.sort((a, b) => b.score - a.score)
			.slice(0, 12);
		if (scored.length === 0) {
			wrap.appendChild(
				buildEmptyState({
					icon: "trophy",
					text: "暂无效率分排行",
					sub: "在书架视图借阅笔记会自动记录开始日期，可在笔记属性设置计划日期。",
					action: {
						label: "生成示例笔记",
						onClick: () => this.generateSampleNotes(),
					},
				}),
			);
			return wrap;
		}
		scored.forEach((s, i) => {
			const row = wrap.createDiv({ cls: "vc-rp-rank-row" });
			row.createDiv({ cls: "vc-rp-rank-idx", text: String(i + 1) });
			const link = row.createEl("a", { cls: "vc-rp-link", text: s.file.basename });
			link.title = s.file.path;
			link.addEventListener("click", (e) => {
				e.preventDefault();
				void this.app.workspace.getLeaf(false).openFile(s.file);
			});
			const right = row.createDiv({ cls: "vc-rp-rank-right" });
			right.createDiv({
				cls: "vc-rp-eff " + (s.score >= 80 ? "is-good" : s.score >= 50 ? "is-mid" : "is-low"),
				text: fmtEff(s.score),
			});
			// 状态徽标：用 .vc-rp-badge 圆角胶囊 + nowrap，避免被卡片宽度裁切
			const badgeCls =
				s.status === "已读" ? "is-done" : s.status === "在读" ? "is-reading" : "is-reset";
			right.createSpan({ cls: `vc-rp-badge ${badgeCls}`, text: s.status });
		});
		return wrap;
	}

	// ——— 阅读节奏（近6月）———
	private buildRhythm(recs: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-rhythm";
		const months: { key: string; label: string }[] = [];
		const now = new Date();
		for (let i = 5; i >= 0; i--) {
			const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
			months.push({
				key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
				label: `${d.getMonth() + 1}月`,
			});
		}
		const startCount = new Array(6).fill(0);
		const doneCount = new Array(6).fill(0);
		for (const r of recs) {
			if (r.dates.start && r.dates.start >= months[0].key) {
				const idx = months.findIndex((m) => r.dates.start!.startsWith(m.key));
				if (idx >= 0) startCount[idx]++;
			}
			if (r.dates.done && r.dates.done >= months[0].key) {
				const idx = months.findIndex((m) => r.dates.done!.startsWith(m.key));
				if (idx >= 0) doneCount[idx]++;
			}
		}
		const max = Math.max(1, ...startCount, ...doneCount);
		if (startCount.every((x) => x === 0) && doneCount.every((x) => x === 0)) {
			wrap.appendChild(
				buildEmptyState({
					icon: "calendar-range",
					text: "近 6 月无阅读节奏",
					sub: "借阅笔记会自动记录开始日期，标记已读会记录完成日期。",
					action: {
						label: "生成示例笔记",
						onClick: () => this.generateSampleNotes(),
					},
				}),
			);
			return wrap;
		}
		months.forEach((m, i) => {
			const col = wrap.createDiv({ cls: "vc-rp-rhythm-col" });
			const bars = col.createDiv({ cls: "vc-rp-rhythm-bars" });
			const startBar = bars.createDiv({ cls: "vc-rp-bar vc-rp-bar-start" });
			startBar.style.height = `${Math.round((startCount[i] / max) * 100)}%`;
			startBar.title = `${m.label} 开始 ${startCount[i]} 篇`;
			const doneBar = bars.createDiv({ cls: "vc-rp-bar vc-rp-bar-done" });
			doneBar.style.height = `${Math.round((doneCount[i] / max) * 100)}%`;
			doneBar.title = `${m.label} 完成 ${doneCount[i]} 篇`;
			col.createDiv({ cls: "vc-rp-rhythm-lbl", text: m.label });
		});
		const legend = wrap.createDiv({ cls: "vc-rp-rhythm-legend" });
		const li1 = legend.createSpan({ cls: "vc-rp-legend-item vc-rp-legend-start", text: "● 开始" });
		const li2 = legend.createSpan({ cls: "vc-rp-legend-item vc-rp-legend-done", text: "● 完成" });
		return wrap;
	}

	// ——— 连续阅读习惯 ———
	private buildStreak(recs: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-streak";
		// 有开始日期的日期集合 → 计算连续天数
		// BUG-08：日期写法可能是 YYYY-MM-DD / YYYY/MM/DD / ISO 时间戳 / 带时区偏移，
		// 原来 slice(0,10) 只认第一种，其余静默对不上 → 连续天数恒为 0。统一归一化。
		const startSet = new Set(
			recs.map((r) => normalizeDateKey(r.dates.start)).filter(Boolean),
		);
		const doneSet = new Set(
			recs.map((r) => normalizeDateKey(r.dates.done)).filter(Boolean),
		);
		const activeSet = new Set([...startSet, ...doneSet]);

		let cur = 0;
		let max = 0;
		const today = new Date();
		for (let i = 0; i < 365; i++) {
			const d = new Date(today);
			d.setDate(d.getDate() - i);
			const key = this.dateStr(d);
			if (activeSet.has(key)) {
				cur++;
				max = Math.max(max, cur);
			} else {
				cur = 0;
			}
		}
		// 当前连续（从今天往回，遇断则停）
		let current = 0;
		for (let i = 0; i < 365; i++) {
			const d = new Date(today);
			d.setDate(d.getDate() - i);
			const key = this.dateStr(d);
			if (activeSet.has(key)) current++;
			else break;
		}

		if (activeSet.size === 0) {
			wrap.appendChild(
				buildEmptyState({
					icon: "flame",
					text: "暂无连续阅读习惯",
					sub: "在书架视图借阅或标记已读后，会自动累计连续阅读天数。",
					action: {
						label: "生成示例笔记",
						onClick: () => this.generateSampleNotes(),
					},
				}),
			);
			return wrap;
		}
		const big = wrap.createDiv({ cls: "vc-rp-streak-big" });
		big.createSpan({ cls: "vc-rp-streak-num", text: String(current) });
		big.createSpan({ cls: "vc-rp-streak-unit", text: " 天连续" });
		const sub = wrap.createDiv({ cls: "vc-rp-streak-sub" });
		sub.textContent = `最长连续 ${max} 天 · 累计活跃 ${activeSet.size} 天`;
		return wrap;
	}

	// ——— 标签 × 效率分 ———
	private buildTagEfficiency(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-tageff";
		// 标签 → 平均效率分（仅带开始+计划的笔记）
		const tagScores = new Map<string, { sum: number; n: number }>();
		for (const r of filtered) {
			if (!r.dates.start || !r.dates.plan) continue;
			const score = this.effScore(r.dates.start, r.dates.plan);
			for (const t of r.tags) {
				const o = tagScores.get(t) ?? { sum: 0, n: 0 };
				o.sum += score;
				o.n++;
				tagScores.set(t, o);
			}
		}
		if (tagScores.size === 0) {
			wrap.appendChild(
				buildEmptyState({
					icon: "bar-chart-3",
					text: "暂无标签×效率分关联",
					sub: "缺少带计划日期的笔记，无法计算标签效率分关联。",
					action: {
						label: "生成示例笔记",
						onClick: () => this.generateSampleNotes(),
					},
				}),
			);
			return wrap;
		}
		const rows = [...tagScores.entries()]
			.map(([t, o]) => ({ tag: t, avg: o.sum / o.n, n: o.n }))
			.sort((a, b) => b.avg - a.avg)
			.slice(0, 10);
		const max = Math.max(...rows.map((r) => r.avg), 100);
		for (const r of rows) {
			const row = wrap.createDiv({ cls: "vc-rp-tageff-row" });
			row.createDiv({ cls: "vc-rp-tag-name", text: "#" + r.tag });
			const track = row.createDiv({ cls: "vc-rp-tag-track" });
			const fill = track.createDiv({ cls: "vc-rp-tageff-fill" });
			fill.style.width = `${Math.round((r.avg / max) * 100)}%`;
			fill.title = `#${r.tag}：平均 ${fmtEff(r.avg)} 分（${r.n} 篇）`;
			row.createDiv({ cls: "vc-rp-tageff-val", text: fmtEff(r.avg) });
		}
		return wrap;
	}

	// ——— 超期提醒 ———
	private buildOverdue(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-overdue";
		const overdue = filtered.filter(
			(r) => r.status === "在读" && isOverdue(r.dates.plan),
		);
		if (overdue.length === 0) {
			wrap.createDiv({ cls: "vc-rp-ok", text: "✓ 没有超期中的笔记，节奏很好。" });
			return wrap;
		}
		for (const r of overdue) {
			const row = wrap.createDiv({ cls: "vc-rp-overdue-row" });
			const link = row.createEl("a", { cls: "vc-rp-link", text: r.file.basename });
			link.title = r.file.path;
			link.addEventListener("click", (e) => {
				e.preventDefault();
				void this.app.workspace.getLeaf(false).openFile(r.file);
			});
			const days = this.daysBetween(r.dates.plan!, this.todayStr());
			row.createDiv({ cls: "vc-rp-overdue-days", text: `超期 ${days} 天` });
			const btn = row.createEl("button", { cls: "vc-rp-shelf-btn", text: "去书架" });
			btn.addEventListener("click", () => this.jumpToShelf(r.file.path));
		}
		return wrap;
	}

	/** B-4 久借/弃读分析：在读且借阅超过阈值天数仍未标记已读的笔记。 */
	private buildStalled(filtered: ProfileRec[]): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rp-stalled";
		const STALL_DAYS = 30;
		const reading = filtered.filter((r) => r.status === "在读" && !!r.dates.start);
		const stalled = reading
			.map((r) => ({
				r,
				days: this.daysBetween(r.dates.start!, this.todayStr()),
			}))
			.filter((x) => x.days >= STALL_DAYS)
			.sort((a, b) => b.days - a.days);
		const ratio = reading.length === 0 ? 0 : stalled.length / reading.length;
		const head = wrap.createDiv({ cls: "vc-rp-stalled-head" });
		head.createSpan({ cls: "vc-rp-stalled-count", text: `${stalled.length} / ${reading.length}` });
		head.createSpan({
			cls: "vc-rp-stalled-ratio",
			text: `久借率 ${Math.round(ratio * 100)}%（借阅 ≥ ${STALL_DAYS} 天未读完）`,
		});
		if (stalled.length === 0) {
			wrap.createDiv({ cls: "vc-rp-ok", text: `✓ 没有借阅超过 ${STALL_DAYS} 天未读完的笔记。` });
			return wrap;
		}
		for (const { r, days } of stalled) {
			const row = wrap.createDiv({ cls: "vc-rp-stalled-row" });
			const link = row.createEl("a", {
				cls: "vc-rp-stalled-name",
				text: r.file.basename,
			});
			link.addEventListener("click", () => this.jumpToShelf(r.file.path));
			row.createDiv({ cls: "vc-rp-stalled-days", text: `已借 ${days} 天` });
			const btn = row.createEl("button", { cls: "vc-rp-shelf-btn", text: "去书架" });
			btn.addEventListener("click", () => this.jumpToShelf(r.file.path));
		}
		return wrap;
	}

	// ——— 工具方法 ———
	private effScore(start: string, plan: string): number {
		const s = new Date(start + "T00:00:00");
		const p = new Date(plan + "T00:00:00");
		const today = new Date(this.todayStr() + "T00:00:00");
		const planDays = Math.max(1, Math.round((p.getTime() - s.getTime()) / 86400000));
		const elapsed = Math.round((today.getTime() - s.getTime()) / 86400000);
		const dev = Math.abs(elapsed - planDays);
		// 日期非法时 Math.max/Math.min 与 NaN 运算会得到 NaN，显式兜底为 0，避免显示 NaN。
		const raw = 100 - (dev / planDays) * 50;
		if (!Number.isFinite(raw)) return 0;
		return Math.max(0, Math.min(100, raw));
	}

	private daysBetween(a: string, b: string): number {
		const da = new Date(a + "T00:00:00").getTime();
		const db = new Date(b + "T00:00:00").getTime();
		return Math.max(0, Math.round((db - da) / 86400000));
	}

	private dateStr(d: Date): string {
		const p = (n: number) => String(n).padStart(2, "0");
		return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
	}
	private todayStr(): string {
		return this.dateStr(new Date());
	}

	private badgeCls(status: ReadingStatus, plan?: string): string {
		if (status === "已读") return "is-done";
		if (status === "在读") return isOverdue(plan) ? "is-overdue" : "is-reading";
		return "is-reset";
	}
	private badgeText(status: ReadingStatus, plan?: string): string {
		if (status === "已读") return "已读";
		if (status === "在读") return isOverdue(plan) ? "超期" : "在读";
		return "未读";
	}

	/** 跳转到书架视图并定位到指定笔记。 */
	private jumpToShelf(path: string): void {
		void this.plugin.activateView("vault-changelog-bookshelf").then(() => {
			// 等待书架视图完成 onOpen 渲染后再定位
			window.setTimeout(() => this.plugin.focusBookshelfNote(path), 120);
		}).catch(() => {});
	}

	private linkButton(text: string, onClick: () => void): HTMLElement {
		const btn = document.createElement("button");
		btn.className = "vc-rp-link-btn";
		btn.textContent = text;
		btn.addEventListener("click", onClick);
		return btn;
	}

	// ——— 示例笔记生成 / 删除 ———
	public static readonly SAMPLE_DIR = "阅读画像示例数据";
	public static readonly SAMPLE_TITLE_PREFIX = "阅读画像示例 · 测试笔记";

	/** 是否已有示例笔记（用于顶部按钮切换「生成 / 删除」）。 */
	private hasSampleNotes(): boolean {
		return app_vault_hasSample(this.app);
	}

	/**
	 * 生成 14 篇示例笔记（未读3 / 在读4含1超期 / 已读7），带完整阅读属性，
	 * 日期散落近 6 月，加随机标签。供无数据时快速预览各模块效果。
	 */
	private async generateSampleNotes(): Promise<void> {
		const app = this.app;
		const dir = ReadingProfileView.SAMPLE_DIR;
		// 确保目录存在
		const dirPath = dir;
		if (!(await app.vault.adapter.exists(dirPath))) {
			await app.vault.createFolder(dirPath).catch(() => {});
		}
		const today = new Date();
		const p = (n: number) => String(n).padStart(2, "0");
		const ds = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
		const shift = (days: number) => {
			const d = new Date(today);
			d.setDate(d.getDate() + days);
			return ds(d);
		};
		const tagsPool = ["心理学", "哲学", "技术", "写作", "历史", "经济"];
		const pickTags = (seed: number): string[] => {
			const out: string[] = [];
			for (let i = 0; i < tagsPool.length; i++) {
				if ((seed >> i) & 1) out.push(tagsPool[i]);
			}
			if (out.length === 0) out.push(tagsPool[seed % tagsPool.length]);
			return out;
		};

		// 构造 14 条规格（状态分布 + 日期散落 + 超期1篇 + 优先级）
		const specs: {
			status: ReadingStatus;
			startShift?: number; // 相对今天的天数偏移（负=过去）
			planShift?: number;
			doneShift?: number;
			priority?: "优先" | "普通";
			tagsSeed: number;
		}[] = [
			// 未读 3 篇（仅状态，无日期）
			{ status: "未读", tagsSeed: 0 },
			{ status: "未读", tagsSeed: 1 },
			{ status: "未读", tagsSeed: 2 },
			// 在读 4 篇（其中 1 篇超期：计划日期在过去）
			{ status: "在读", startShift: -40, planShift: -10, priority: "优先", tagsSeed: 3 }, // 超期
			{ status: "在读", startShift: -20, planShift: 8, priority: "普通", tagsSeed: 5 },
			{ status: "在读", startShift: -12, planShift: 15, priority: "优先", tagsSeed: 6 },
			{ status: "在读", startShift: -5, planShift: 20, priority: "普通", tagsSeed: 4 },
			// 已读 7 篇
			{ status: "已读", startShift: -150, planShift: -136, doneShift: -120, priority: "普通", tagsSeed: 7 },
			{ status: "已读", startShift: -120, planShift: -105, doneShift: -100, priority: "优先", tagsSeed: 8 },
			{ status: "已读", startShift: -90, planShift: -78, doneShift: -70, priority: "普通", tagsSeed: 9 },
			{ status: "已读", startShift: -60, planShift: -48, doneShift: -40, priority: "优先", tagsSeed: 10 },
			{ status: "已读", startShift: -45, planShift: -33, doneShift: -25, priority: "普通", tagsSeed: 11 },
			{ status: "已读", startShift: -30, planShift: -18, doneShift: -10, priority: "优先", tagsSeed: 12 },
			{ status: "已读", startShift: -15, planShift: -3, doneShift: -2, priority: "普通", tagsSeed: 13 },
		];

		let ok = 0;
		for (let i = 0; i < specs.length; i++) {
			const sp = specs[i];
			const title = `${ReadingProfileView.SAMPLE_TITLE_PREFIX} ${i + 1}`;
			const path = `${dir}/${title}.md`;
			try {
				const file = await app.vault.create(path, `# ${title}\n\n这是用于预览阅读画像模块的示例笔记，可随时批量删除。\n`);
				await app.fileManager.processFrontMatter(file, (fm) => {
					fm[READING_STATUS_FIELD] = sp.status;
					if (sp.startShift !== undefined) fm[READING_START_FIELD] = shift(sp.startShift);
					if (sp.planShift !== undefined) fm[READING_PLAN_FIELD] = shift(sp.planShift);
					if (sp.doneShift !== undefined) fm[READING_DONE_FIELD] = shift(sp.doneShift);
					if (sp.priority) fm[READING_PRIORITY_FIELD] = sp.priority;
					fm.tags = pickTags(sp.tagsSeed);
					if (sp.status === "已读") fm["阅读进度"] = 100;
				});
				ok++;
			} catch (e) {
			  /* 单条失败不影响其余 */
			  swallow('views/reading-profile-view:silent', e)
			}
		}
		new Notice(`已生成 ${ok}/${specs.length} 篇示例笔记（位于「${dir}」），正在刷新…`);
		this.recsCache = null;
		this.render();
	}

	/** 批量删除本插件生成的示例笔记（按目录 + 标题前缀识别）。 */
	private async deleteSampleNotes(): Promise<void> {
		const app = this.app;
		const dir = ReadingProfileView.SAMPLE_DIR;
		const files = app.vault.getMarkdownFiles().filter(
			(f) =>
				f.path.startsWith(dir + "/") &&
				f.basename.startsWith(ReadingProfileView.SAMPLE_TITLE_PREFIX),
		);
		if (files.length === 0) {
			new Notice("没有可删除的示例笔记。");
			return;
		}
		// 删除属破坏性操作，必须二次确认（只删本插件生成的示例笔记，不碰用户笔记）
		const ok = await confirmAction(
			app,
			`将把 ${files.length} 篇示例笔记移入回收站（可恢复）。这些笔记由本插件生成于「${dir}」目录，不会删除你的其它笔记。`,
			{ title: "确认删除示例笔记", confirmText: "删除" },
		);
		if (!ok) return;
		for (const f of files) {
			await app.vault.trash(f, false).catch(() => {});
		}
		new Notice(`已删除 ${files.length} 篇示例笔记，正在刷新…`);
		this.recsCache = null;
		this.render();
	}
}

/** 辅助：检查示例目录是否存在示例笔记（模块级，避免循环引用 this）。 */
function app_vault_hasSample(app: import("obsidian").App): boolean {
	const dir = ReadingProfileView.SAMPLE_DIR;
	const prefix = ReadingProfileView.SAMPLE_TITLE_PREFIX;
	return app.vault
		.getMarkdownFiles()
		.some((f) => f.path.startsWith(dir + "/") && f.basename.startsWith(prefix));
}

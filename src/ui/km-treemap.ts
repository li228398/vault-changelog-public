// 知识矩形树图（2026-10-16）：「领域 → 关键词」两层嵌套矩形树图 + 文件列表弹窗。
//
// 设计来源：用户在知识地图视图提的需求——「做一个矩形树图，点击领域子分层就弹窗显示对应的文件列表」。
//
// 三个必须守住的设计：
//  ① **布局算法只有一份**：复用 `ui/treemap.ts` 导出的泛型 `squarifyItems`（SSOT），
//     这里只负责「领域块里再套一层关键词块」的嵌套结构与配色；
//  ② **百分比定位**：squarify 输出 0–100 的相对矩形，直接 left/top/width/height 百分比落位，
//     视图宽度变化不用重算（不用监听 resize）；
//  ③ **弹窗用 ModalShell**：与全站模态统一外壳；文件行仍走知识地图自己的两行制文件列表
//     （排序 / 分页 / 角标），由调用方以 fill 回调注入——组件不重复实现列表。
//
// 交互口径：
//   - 点**关键词小块** → 弹窗列出该领域下该关键词的文件；
//   - 点**领域块**（非小块处）→ 弹窗列出该领域全部文件；
//   - 「其他 N 个」合并块**不可点**（信息不全，点了只能列出半个领域）；领域超上限的
//     「其他 N 个领域」同样不可点，完整列表看下方的领域集合卡。

import { App } from "obsidian";
import type { KmTreemapNode } from "../core/knowledge-map-build";
import { squarifyItems, type Rect } from "./treemap";
import { fmtCount } from "./components";
import { ModalShell } from "./modal-shell";

/** 面积度量：篇数 / 字数。 */
export type KmTreemapSizeBy = "docCount" | "wordCount";

export interface KmTreemapViewOptions {
	/** 当前面积度量（切换只重绘本模块，不触发视图全量重渲染）。 */
	sizeBy: KmTreemapSizeBy;
	/** 度量切换回调（调用方记下选择，供下次整视图重渲染时保持）。 */
	onSizeByChange: (v: KmTreemapSizeBy) => void;
	/** 点领域块 / 关键词块 → 调用方弹文件列表。合并块不触发。 */
	onNodeClick: (node: KmTreemapNode) => void;
	/** 领域色相（0–360）；null = 中性灰（无领域 / 合并块）。 */
	hueOf: (node: KmTreemapNode) => number | null;
}

/**
 * 信息密度：0 = 只留色块（信息全在 title）· 1 = 只名称 · 2 = 名称 + 数值。
 *
 * 为什么要有它（2026-10-29 BH-40）：两层嵌套 + 手机 240px 高时，最末一层方块只有
 * 二十几像素见方，塞两行文字的结果是**竖排单字 / 半截字**（截图实测「近」「制」各占一行），
 * 比不显示更差。按实测像素尺寸降档，宁可少写字也不写坏字。
 *
 * 阈值来源：名称 11px + 数值 10px + 上下 3px 内距 ≈ 34px 才放得下两行；
 * 一行名字最窄要 3 个汉字 ≈ 36px。量不到尺寸（0）时按 2 处理——宁多写，不误删。
 */
export function kmTileDensity(kind: "domain" | "kw", w: number, h: number): 0 | 1 | 2 {
	if (!(w > 0) || !(h > 0)) return 2;
	const [minW0, minH0, minW1, minH1] = kind === "domain" ? [44, 20, 64, 26] : [30, 16, 48, 34];
	if (w < minW0 || h < minH0) return 0;
	if (w < minW1 || h < minH1) return 1;
	return 2;
}

function sizeOf(n: KmTreemapNode, by: KmTreemapSizeBy): number {
	return by === "docCount" ? n.docCount : n.wordCount;
}

/** 紧凑数值：篇数原样，字数走 k/w（全站统一，禁止千/万）。 */
function statOf(n: KmTreemapNode, by: KmTreemapSizeBy): string {
	return by === "docCount" ? `${n.docCount} 篇` : `${fmtCount(n.wordCount)} 字`;
}

/** 给可点击块挂上「点 + 键盘」双入口（仓库规范：可点区域必须键盘可达）。 */
function bindTileClick(el: HTMLElement, onActivate: () => void): void {
	el.setAttribute("role", "button");
	el.tabIndex = 0;
	el.addEventListener("click", (e) => {
		e.stopPropagation();
		onActivate();
	});
	el.addEventListener("keydown", (e) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		e.stopPropagation();
		onActivate();
	});
}

/**
 * 构建知识矩形树图模块（返回 section 元素，调用方直接 append）。
 * 内部自带「按篇数 / 按字数」切换：只重排 + 重绘 body，不碰外部状态。
 */
export function buildKmTreemapView(nodes: KmTreemapNode[], opts: KmTreemapViewOptions): HTMLElement {
	const sec = document.createElement("div");
	sec.className = "vc-km-tm-sec";

	// ── 头部：标题 + 说明 + 度量切换（复用目录树图表的 toggle 外观，SSOT）──
	const head = sec.createDiv({ cls: "vc-km-tm-head" });
	head.createSpan({ cls: "vc-km-tm-title", text: "知识矩形树图" });
	const backBtn = head.createEl("button", { cls: "vc-km-tm-back", text: "← 全部" });
	backBtn.title = "回到「有领域 / 无领域」";
	backBtn.hidden = true;
	const sub = head.createSpan({
		cls: "vc-km-tm-sub",
		text: "领域 → 关键词 · 面积 ∝ 大小 · 点方块看文件",
		attr: {
			title:
				"第一层是「有领域 / 无领域」两块（无领域占比高时直接铺领域，具名领域会被挤成看不见的细线）；\n" +
				"点「有领域」进入各领域，块内小块 = 关键词（标签根后第 2 层）。\n" +
				"点关键词块 = 弹窗看该关键词的文件；点领域块空白处 = 看该领域全部文件。\n" +
				"「其他」是合并块（超出展示上限），不可点；完整列表见下方领域集合卡。",
		},
	});
	const toggle = head.createDiv({ cls: "vc-tm-toggle" });
	const mkBtn = (key: KmTreemapSizeBy, label: string) => {
		const b = toggle.createEl("button", {
			cls: "vc-tm-toggle-btn" + (opts.sizeBy === key ? " is-active" : ""),
			text: label,
		});
		b.addEventListener("click", () => {
			if (currentBy === key) return;
			currentBy = key;
			toggle.querySelectorAll(".vc-tm-toggle-btn").forEach((n) =>
				n.classList.toggle("is-active", (n as HTMLElement).textContent === label),
			);
			opts.onSizeByChange(key);
			draw();
		});
		return b;
	};

	const body = sec.createDiv({ cls: "vc-km-tm-body" });
	const foot = sec.createDiv({ cls: "vc-km-tm-foot" });

	let currentBy: KmTreemapSizeBy = opts.sizeBy;
	mkBtn("docCount", "按篇数");
	mkBtn("wordCount", "按字数");

	// ── 两级下钻（2026-11-06 用户反馈）──
	// 真实库 622 篇里 585 篇「无领域」，直接铺领域 → 无领域一块吃掉 94% 面积，
	// 具名领域被压成底下一排细线（截图里几乎看不见）。改成先「有领域 / 无领域」。
	const named = nodes.filter((n) => !n.untagged);
	const untaggedNode = nodes.find((n) => n.untagged) ?? null;
	const namedDocs = named.reduce((s, n) => s + n.docCount, 0);
	const namedWords = named.reduce((s, n) => s + n.wordCount, 0);
	const groupNode: KmTreemapNode = {
		key: "__named__",
		display: "有领域",
		docCount: namedDocs,
		wordCount: namedWords,
		children: [],
		domainKey: null,
		domainDisplay: null,
		keywordKey: null,
		untagged: false,
		merged: false,
		isGroup: true,
	};
	/**
	 * 两级只在"值得"时才出现：无领域确实存在 + 具名领域不止一个。
	 * 全部都有领域 / 只有一个领域时多一层点击没有收益，直接铺开。
	 */
	const needOverview = !!untaggedNode && untaggedNode.docCount > 0 && named.length > 1;
	let level: "overview" | "domains" = needOverview ? "overview" : "domains";
	backBtn.addEventListener("click", () => {
		level = "overview";
		draw();
	});

	/**
	 * 按**实测像素尺寸**给方块打密度档（见 kmTileDensity）。
	 * 必须在挂进 DOM 之后量：buildKmTreemapView 返回时还没 appendChild，
	 * 那时 getBoundingClientRect 全是 0 —— 这也是为什么不能只在 draw() 里量一次。
	 */
	const applyDensity = (): void => {
		if (!body.isConnected) return;
		const mark = (els: HTMLElement[], kind: "domain" | "kw"): void => {
			for (const el of els) {
				const r = el.getBoundingClientRect();
				const d = kmTileDensity(kind, r.width, r.height);
				el.classList.toggle("is-d0", d === 0);
				el.classList.toggle("is-d1", d === 1);
			}
		};
		mark(Array.from(body.querySelectorAll<HTMLElement>(".vc-km-tm-kw")), "kw");
		mark(Array.from(body.querySelectorAll<HTMLElement>(".vc-km-tm-domain")), "domain");
	};

	let densityRaf: number | null = null;
	const scheduleDensity = (): void => {
		if (densityRaf !== null) return;
		densityRaf = window.requestAnimationFrame(() => {
			densityRaf = null;
			applyDensity();
		});
	};

	function draw(): void {
		body.empty();
		const by = currentBy;
		const size = (n: KmTreemapNode) => sizeOf(n, by);
		// 层级：overview = 「有领域 / 无领域」；domains = 各领域。
		// 从 overview 钻进 domains 时**排除无领域** —— 否则 585 篇的无领域块仍占 94% 面积，
		// 点进来还是看不见各领域（这正是用户反馈的核心）。
		const list =
			level === "overview"
				? [groupNode, ...(untaggedNode ? [untaggedNode] : [])]
				: needOverview
					? [...named]
					: [...nodes];
		// 按当前度量降序（squarify 的布局质量依赖输入有序）
		const domains = list.sort((a, b) => size(b) - size(a) || a.display.localeCompare(b.display, "zh"));
		backBtn.hidden = !(needOverview && level === "domains");
		sub.textContent =
			level === "overview"
				? "有领域 / 无领域 · 点「有领域」查看各领域"
				: "领域 → 关键词 · 面积 ∝ 大小 · 点方块看文件";
		if (domains.length === 0) {
			body.createDiv({ cls: "vc-km-tm-empty", text: "暂无分类标签" });
			return;
		}
		const layout = squarifyItems(domains, { x: 0, y: 0, w: 100, h: 100 }, size);
		for (const item of layout) {
			const d = item.node;
			const hue = opts.hueOf(d);
			const block = body.createDiv({
				cls:
					"vc-km-tm-domain" +
					(d.merged ? " is-merged" : "") +
					(d.untagged ? " is-untagged" : "") +
					(d.isGroup ? " is-group" : ""),
			});
			block.style.left = `${item.rect.x.toFixed(3)}%`;
			block.style.top = `${item.rect.y.toFixed(3)}%`;
			block.style.width = `${item.rect.w.toFixed(3)}%`;
			block.style.height = `${item.rect.h.toFixed(3)}%`;
			if (hue !== null) {
				block.style.background = `hsl(${hue} 48% 55% / 0.14)`;
				block.style.borderColor = `hsl(${hue} 48% 55% / 0.45)`;
			}

			// 领域头部：名称 + 数值
			const dh = block.createDiv({ cls: "vc-km-tm-domain-head" });
			dh.createSpan({ cls: "vc-km-tm-domain-name", text: d.display });
			dh.createSpan({ cls: "vc-km-tm-domain-n", text: statOf(d, by) });

			// 领域内嵌套：关键词小块
			if (d.children.length > 0 && !d.merged) {
				const kws = block.createDiv({ cls: "vc-km-tm-kws" });
				const sorted = [...d.children].sort((a, b) => size(b) - size(a) || a.display.localeCompare(b.display, "zh"));
				const inner: Rect = { x: 0, y: 0, w: 100, h: 100 };
				const kl = squarifyItems(sorted, inner, size);
				for (const ki of kl) {
					const kw = ki.node;
					const tile = kws.createDiv({ cls: "vc-km-tm-kw" + (kw.merged ? " is-merged" : "") });
					tile.style.left = `${ki.rect.x.toFixed(3)}%`;
					tile.style.top = `${ki.rect.y.toFixed(3)}%`;
					tile.style.width = `${Math.max(ki.rect.w, 0).toFixed(3)}%`;
					tile.style.height = `${Math.max(ki.rect.h, 0).toFixed(3)}%`;
					if (hue !== null) tile.style.background = `hsl(${hue} 46% 42%)`;
					// 内距走 CSS（原来内联 margin，导致「窄块隐藏文字」的 class 规则无法接管）
					tile.createDiv({ cls: "vc-km-tm-kw-name", text: kw.display });
					tile.createDiv({ cls: "vc-km-tm-kw-n", text: statOf(kw, by) });
					if (kw.merged) {
						tile.title = `${d.display}下还有 ${kw.docCount} 篇散在长尾关键词里\n点领域块可看该领域全部文件`;
						// 合并块不可点：吞掉点击，绝不让它冒泡到领域块触发领域弹窗
						// （否则「看着不能点、点了却有反应」， affordance 不一致）
						tile.addEventListener("click", (e) => e.stopPropagation());
					} else {
						tile.title = `${d.display} › ${kw.display}：${kw.docCount} 篇 · ${fmtCount(kw.wordCount)} 字\n点击查看文件列表`;
						bindTileClick(tile, () => opts.onNodeClick(kw));
					}
				}
			}

			// 领域块本体：点空白处 = 看该领域全部文件（合并块不可点）。
			// 聚合块「有领域」= 下钻到各领域（2026-11-06），不直接弹文件列表。
			if (d.isGroup) {
				block.title = `有领域：${d.docCount} 篇 · ${fmtCount(d.wordCount)} 字\n点击查看各领域`;
				block.setAttribute("aria-label", `有领域，${d.docCount} 篇，点击进入各领域`);
				bindTileClick(block, () => {
					level = "domains";
					draw();
				});
			} else if (d.merged) {
				block.title = d.untagged
					? "更多领域（超出展示上限）"
					: "更多领域（超出展示上限），完整列表见下方领域集合卡";
			} else {
				block.title =
					(d.untagged ? "无领域" : d.display) +
					`：${d.docCount} 篇 · ${fmtCount(d.wordCount)} 字\n点击查看${d.untagged ? "" : "该领域"}全部文件`;
				const label = d.untagged
					? `无领域，${d.docCount} 篇，点击查看文件列表`
					: `领域 ${d.display}，${d.docCount} 篇，点击查看该领域全部文件`;
				block.setAttribute("aria-label", label);
				bindTileClick(block, () => opts.onNodeClick(d));
			}
		}

		// ── 底部图例 ──
		foot.empty();
		if (level === "overview") {
			foot.createSpan({
				text: `有领域 ${namedDocs} 篇 · 无领域 ${untaggedNode?.docCount ?? 0} 篇 · 面积 ∝ ${by === "docCount" ? "篇数" : "字数"}`,
				attr: { title: "点「有领域」进入各领域；无领域 = 没有任何 `关键词/` 标签的笔记" },
			});
		} else {
			const base = needOverview ? named : nodes;
			const totalDocs = base.reduce((s, n) => s + (n.merged ? 0 : n.docCount), 0);
			foot.createSpan({
				text:
					`${base.filter((n) => !n.merged).length} 个领域 · 面积 ∝ ${by === "docCount" ? "篇数" : "字数"} · 共 ${totalDocs} 篇（多领域重叠计${needOverview ? "，不含无领域" : ""}）`,
				attr: { title: "一篇笔记挂多个领域时，在各领域各计一次（标签重叠语义）" },
			});
		}

		// 重排后块尺寸全变了，密度档必须重算（body 自身尺寸不变，ResizeObserver 不会触发）
		scheduleDensity();
	}

	// 视图宽度变化（拖侧栏 / 转屏）会改变每块像素尺寸 → 重新定档。
	// 视图关闭时 body 脱离文档，回调里断开，避免 observer 泄漏。
	if (typeof ResizeObserver !== "undefined") {
		const ro = new ResizeObserver(() => {
			if (!body.isConnected) {
				ro.disconnect();
				return;
			}
			scheduleDensity();
		});
		ro.observe(body);
	}

	draw();
	return sec;
}

/**
 * 知识地图文件列表弹窗：点击树图方块后弹出，显示对应文件列表。
 * 列表内容由调用方以 `fill` 注入（复用知识地图的两行制文件行：排序 / 分页 / 角标），
 * 本类只负责统一模态外壳与标题。
 */
export class KmFileListModal extends ModalShell {
	constructor(
		app: App,
		private readonly title: string,
		private readonly subtitle: string,
		private readonly fill: (body: HTMLElement) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell(this.title, "list");
		body.addClass("vc-km-tm-modal-body");
		if (this.subtitle) {
			body.createDiv({ cls: "vc-km-tm-modal-sub", text: this.subtitle });
		}
		const listWrap = body.createDiv({ cls: "vc-km-tm-modal-list" });
		this.fill(listWrap);
		const closeBtn = this.footEl.createEl("button", { cls: "vc-km-tm-modal-close", text: "关闭" });
		closeBtn.setAttribute("type", "button");
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

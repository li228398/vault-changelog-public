/**
 * 变动文件冷热分区模块
 *
 * 把整个 vault 的笔记按「累计变动次数」分为冷 / 热两区：
 *  - 冷文件：从未被插件记录到任何变动（变动 0 次）；
 *  - 热文件：累计发生过变动。
 *
 * 提供两类可视化（均借鉴「字数分布」数据卡片的交互范式）：
 *  ① 冷热占比条形图：一条横向堆叠条同时展示冷 / 热文件占比，点段可下钻文件列表；
 *  ② 变动频次分布卡片：0 次 / 1 次 / 2~5 次 / 6~10 次 / 11~20 次 / 21~50 次 / 50+ 次，
 *     每张卡片显示文件数与占比，点击下钻该频次区间的文件列表。
 *
 * 文件列表模态框（HotColdFileModal）每行三行：
 *  第 1 行：文档名称（+ 变动次数角标）；
 *  第 2 行：增加 / 减少 / 净变化（字数）；
 *  第 3 行：上一个版本日期 + Vn 版本序号。
 *
 * 数据口径：优先用 SnapshotBackend 的全量索引（getAllEntries，全库累计）；
 * 若后端不支持（如 GitBackend），回退到「本月」口径并显式标注。
 */

import { Modal, Notice, TFile, setIcon } from "obsidian";
import type { App } from "obsidian";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";
import { ModalShell } from "./modal-shell";

/** 全量索引条目（结构化最小集，避免 ui 层耦合 backends）。 */
interface EntryLike {
	path: string;
	versions: {
		words: number;
		status: ChangeStatus;
		timestamp: string;
		addedLines?: number;
		removedLines?: number;
	}[];
	maxVersionNo?: number;
}

/** 变动频次分桶（与「字数分布」卡片同构：相邻区间首尾相接覆盖全量）。 */
export interface HotColdBucket {
	key: string;
	label: string;
	min: number; // 含
	max: number; // 不含（Infinity = 无上限）
	cold?: boolean;
}

export const CHANGE_BUCKETS: HotColdBucket[] = [
	{ key: "0", label: "变动 0 次", min: 0, max: 1, cold: true },
	{ key: "1", label: "变动 1 次", min: 1, max: 2 },
	{ key: "5", label: "变动 2~5 次", min: 2, max: 6 },
	{ key: "10", label: "变动 6~10 次", min: 6, max: 11 },
	{ key: "20", label: "变动 11~20 次", min: 11, max: 21 },
	{ key: "50", label: "变动 21~50 次", min: 21, max: 51 },
	{ key: "50p", label: "变动 50+ 次", min: 51, max: Infinity },
];

/** 单文件冷热记录。 */
export interface HotColdFile {
	path: string;
	name: string;
	words: number;
	changeCount: number; // 累计变动次数
	added: number; // 累计增加字数
	removed: number; // 累计减少字数
	net: number; // 生命周期净字数（末版 - 首版）
	lastVersionDate: string; // 最近一次变动日期 YYYY-MM-DD
	versionLabel: string; // 如 "V12"
}

export interface HotColdResult {
	scope: "all" | "month";
	totalMd: number;
	coldCount: number;
	files: HotColdFile[]; // 仅含当前库内 md 文件
	note?: string;
}

/** 数字千分位格式化。 */
function fmt(n: number): string {
	return Math.round(n).toLocaleString("zh-CN");
}

/** 取文件字数（优先 frontmatter wordCount，否则按体积估算）。 */
function wordsOf(app: App, f: TFile): number {
	const c = app.metadataCache.getFileCache(f);
	return (c as any)?.wordCount ?? Math.max(0, Math.floor((f.stat.size / 3) * 2));
}

/**
 * 汇总冷热数据：遍历库内全部 md 文件，结合后端全量索引（或本月变更）计算每篇的
 * 累计变动次数与字数增减。冷文件 = 无任何变动记录者。
 */
export async function gatherHotColdData(
	app: App,
	src: ChangeSource | null,
	monthAll?: FileChange[],
): Promise<HotColdResult> {
	const mdFiles = app.vault.getMarkdownFiles();
	const totalMd = mdFiles.length;

	const files: HotColdFile[] = [];

	// 主路径：SnapshotBackend 全量索引（全库累计口径）
	const entries = await src?.getAllEntries?.();
	if (entries && entries.length) {
		const map = new Map<string, EntryLike>(entries.map((e) => [e.path, e as EntryLike]));
		for (const f of mdFiles) {
			const e = map.get(f.path);
			const vs = e?.versions ? [...e.versions].sort((a, b) => a.timestamp.localeCompare(b.timestamp)) : [];
			if (vs.length === 0) {
				files.push({
					path: f.path,
					name: f.name,
					words: wordsOf(app, f),
					changeCount: 0,
					added: 0,
					removed: 0,
					net: 0,
					lastVersionDate: "",
					versionLabel: "",
				});
				continue;
			}
			let added = 0;
			let removed = 0;
			let prev = 0;
			for (let i = 0; i < vs.length; i++) {
				const v = vs[i];
				if (i === 0) {
					if (v.status === "added") added += v.words;
					prev = v.words;
				} else {
					const d = v.words - prev;
					if (d > 0) added += d;
					else removed += -d;
					prev = v.words;
				}
			}
			const net = vs[vs.length - 1].words - vs[0].words;
			const last = vs[vs.length - 1];
			files.push({
				path: f.path,
				name: f.name,
				words: wordsOf(app, f),
				changeCount: vs.length,
				added,
				removed,
				net,
				lastVersionDate: last.timestamp.slice(0, 10),
				versionLabel: "V" + (e!.maxVersionNo ?? vs.length),
			});
		}
		return {
			scope: "all",
			totalMd,
			coldCount: files.filter((f) => f.changeCount === 0).length,
			files,
		};
	}

	// 回退：后端不支持全量索引（如 GitBackend）→ 仅本月口径
	const monthMap = new Map<string, FileChange[]>();
	for (const c of monthAll ?? []) {
		const arr = monthMap.get(c.path);
		if (arr) arr.push(c);
		else monthMap.set(c.path, [c]);
	}
	for (const f of mdFiles) {
		const cs = monthMap.get(f.path);
		if (!cs || cs.length === 0) {
			files.push({
				path: f.path,
				name: f.name,
				words: wordsOf(app, f),
				changeCount: 0,
				added: 0,
				removed: 0,
				net: 0,
				lastVersionDate: "",
				versionLabel: "",
			});
		} else {
			let added = 0;
			let removed = 0;
			for (const c of cs) {
				if ((c.addedLines ?? 0) > 0) added += c.addedLines!;
				if ((c.removedLines ?? 0) > 0) removed += c.removedLines!;
			}
			const last = cs[cs.length - 1];
			files.push({
				path: f.path,
				name: f.name,
				words: wordsOf(app, f),
				changeCount: cs.length,
				added,
				removed,
				net: last.netWords ?? 0,
				lastVersionDate: last.timestamp.slice(0, 10),
				versionLabel: last.versionNo ? "V" + last.versionNo : "",
			});
		}
	}
	return {
		scope: "month",
		totalMd,
		coldCount: files.filter((f) => f.changeCount === 0).length,
		files,
		note: "（仅统计本月变动）",
	};
}

/** 取某频次桶内的文件。 */
export function filesInBucket(result: HotColdResult, key: string): HotColdFile[] {
	const b = CHANGE_BUCKETS.find((x) => x.key === key);
	if (!b) return [];
	return result.files.filter((f) => f.changeCount >= b.min && f.changeCount < b.max);
}

export interface BuildHotColdOpts {
	result: HotColdResult;
	onOpenBucket: (key: string) => void;
	onOpenCold: () => void;
	onOpenHot: () => void;
}

/** 构建冷热分区卡片内容（占比条 + 频次分布卡片）。 */
export function buildHotColdCard(opts: BuildHotColdOpts): HTMLElement {
	const { result } = opts;
	const wrap = document.createElement("div");
	wrap.className = "vc-hotcold";

	const total = result.totalMd || 1;
	const cold = result.coldCount;
	const hot = total - cold;
	const coldPct = (cold / total) * 100;
	const hotPct = (hot / total) * 100;

	// ① 冷热占比单条堆叠条形图
	wrap.createDiv({ cls: "vc-hc-bar-title", text: "冷热文件占比" });
	const bar = wrap.createDiv({ cls: "vc-hc-bar" });
	const coldSeg = bar.createDiv({ cls: "vc-hc-seg vc-hc-seg-cold" });
	coldSeg.style.setProperty("width", `${coldPct}%`);
	coldSeg.style.setProperty("background", "color-mix(in srgb, var(--vc-clay) 80%, var(--text-normal) 20%)", "important");
	coldSeg.title = `冷文件（从未变动）：${cold} 篇 · ${coldPct.toFixed(1)}%`;
	coldSeg.createSpan({ cls: "vc-hc-seg-label", text: `冷 ${coldPct.toFixed(0)}%` });
	const hotSeg = bar.createDiv({ cls: "vc-hc-seg vc-hc-seg-hot" });
	hotSeg.style.setProperty("width", `${hotPct}%`);
	hotSeg.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 80%, var(--text-normal) 20%)", "important");
	hotSeg.title = `热文件（累计变动）：${hot} 篇 · ${hotPct.toFixed(1)}%`;
	hotSeg.createSpan({ cls: "vc-hc-seg-label", text: `热 ${hotPct.toFixed(0)}%` });
	coldSeg.addEventListener("click", () => opts.onOpenCold());
	hotSeg.addEventListener("click", () => opts.onOpenHot());

	const legend = wrap.createDiv({ cls: "vc-hc-legend" });
	const lgCold = legend.createSpan({ cls: "vc-hc-lg" });
	lgCold.createSpan({ cls: "vc-hc-dot vc-hc-dot-cold" });
	lgCold.append(` 冷文件 ${cold} 篇（从未变动）`);
	const lgHot = legend.createSpan({ cls: "vc-hc-lg" });
	lgHot.createSpan({ cls: "vc-hc-dot vc-hc-dot-hot" });
	lgHot.append(` 热文件 ${hot} 篇（累计变动）`);

	// ② 变动频次分布卡片（含各区间文件总字数，直观看其在仓库的字数占比）
	wrap.createDiv({ cls: "vc-hc-dist-title", text: "变动频次分布" });
	const cardsRow = wrap.createDiv({ cls: "vc-hc-cards" });
	const totalWords = result.files.reduce((s, f) => s + f.words, 0) || 1;
	const bucketAgg = CHANGE_BUCKETS.map((b) => {
		const bf = result.files.filter((f) => f.changeCount >= b.min && f.changeCount < b.max);
		return { count: bf.length, sumWords: bf.reduce((s, f) => s + f.words, 0) };
	});
	const maxCount = Math.max(1, ...bucketAgg.map((a) => a.count));
	for (let i = 0; i < CHANGE_BUCKETS.length; i++) {
		const b = CHANGE_BUCKETS[i];
		const { count, sumWords } = bucketAgg[i];
		const pct = total > 0 ? (count / total) * 100 : 0;
		const wordsPct = (sumWords / totalWords) * 100;
		const card = cardsRow.createDiv({
			cls: `vc-hc-card${b.cold ? " vc-hc-card-cold" : ""}${count > 0 ? " vc-hc-card-active" : ""}`,
		});
		card.title = `变动 ${b.label}：${count} 个文件（占 ${pct.toFixed(1)}%）· 文件总字数约 ${fmt(sumWords)} 字（占仓库 ${wordsPct.toFixed(1)}%）`;
		card.createDiv({ cls: "vc-hc-num", text: fmt(count) });
		card.createDiv({ cls: "vc-hc-label", text: b.label });
		card.createDiv({ cls: "vc-hc-pct", text: `文件占 ${pct.toFixed(0)}%` });
		card.createDiv({
			cls: "vc-hc-words",
			text: `约 ${(sumWords / 10000).toFixed(1)}w 字（字占 ${wordsPct.toFixed(0)}%）`,
		});
		const miniWrap = card.createDiv({ cls: "vc-hc-mini" });
		const mini = miniWrap.createDiv({ cls: "vc-hc-mini-bar" });
		mini.style.setProperty("width", `${(count / maxCount) * 100}%`);
		mini.style.setProperty(
			"background",
			b.cold
				? "color-mix(in srgb, var(--vc-clay) 75%, var(--text-normal) 25%)"
				: "color-mix(in srgb, var(--vc-moss) 75%, var(--text-normal) 25%)",
			"important",
		);
		if (count > 0) {
			card.style.setProperty("cursor", "pointer", "important");
			card.addEventListener("click", () => opts.onOpenBucket(b.key));
		}
	}

	if (result.note) {
		wrap.createDiv({ cls: "vc-hc-note", text: result.note });
	}
	return wrap;
}

/** 冷热分区文件列表模态框：每行三行（名称 / 增减净 / 版本日期）。 */
export class HotColdFileModal extends ModalShell {
	private page = 0;
	private listEl!: HTMLElement;
	private pagerEl!: HTMLElement;
	private static readonly PAGE = 80;

	constructor(
		app: App,
		private title: string,
		private files: HotColdFile[],
		private onArchive?: (file: HotColdFile) => Promise<boolean>,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell(this.title, "flame");
		body.addClass("vc-hc-modal");
		body.createSpan({ cls: "vc-hc-count", text: `共 ${this.files.length} 个文件` });
		this.listEl = body.createDiv({ cls: "vc-hc-list" });
		this.pagerEl = body.createDiv({ cls: "vc-hc-pager" });
		this.renderPage();

		const copy = document.createElement("button");
		copy.textContent = "复制路径列表";
		copy.addEventListener("click", () => {
			navigator.clipboard.writeText(this.files.map((f) => f.path).join("\n")).catch(() => {});
			new Notice(`已复制 ${this.files.length} 个路径`);
		});
		this.footEl.appendChild(copy);
	}

	private renderPage(): void {
		this.listEl.empty();
		const pages = Math.max(1, Math.ceil(this.files.length / HotColdFileModal.PAGE));
		this.page = Math.min(this.page, pages - 1);
		const start = this.page * HotColdFileModal.PAGE;
		const end = Math.min(start + HotColdFileModal.PAGE, this.files.length);

		for (let i = start; i < end; i++) {
			const f = this.files[i];
			const row = this.listEl.createDiv({ cls: "vc-hc-row" });

			// 第 1 行：文档名称 + 变动次数
			const r1 = row.createDiv({ cls: "vc-hc-r1" });
			const ico = r1.createSpan({ cls: "vc-hc-ico" });
			setIcon(ico, "file-text");
			const name = r1.createSpan({ cls: "vc-hc-name vc-clickable", text: f.name });
			name.title = f.path;
			name.addEventListener("click", () => this.openPath(f.path));
			r1.createSpan({ cls: "vc-hc-cnt", text: `变动 ${f.changeCount} 次` });

			// 第 2 行：增加 / 减少 / 净变化
			const r2 = row.createDiv({ cls: "vc-hc-r2" });
			r2.createSpan({ cls: "vc-hc-add", text: `增加 ${fmt(f.added)}` });
			r2.createSpan({ cls: "vc-hc-sub", text: `减少 ${fmt(f.removed)}` });
			r2.createSpan({
				cls: `vc-hc-net${f.net >= 0 ? " is-pos" : " is-neg"}`,
				text: `净 ${f.net >= 0 ? "+" : ""}${fmt(f.net)}`,
			});

			// 第 3 行：版本日期 / 文件年龄 + Vn；只有「创建够久且无任何版本记录」才给归档按钮。
			const r3 = row.createDiv({ cls: "vc-hc-r3" });
			const tf = this.app.vault.getAbstractFileByPath(f.path);
			const stat = tf instanceof TFile ? tf.stat : null;
			const ageDays = stat ? Math.floor((Date.now() - stat.ctime) / 86_400_000) : -1;
			if (f.lastVersionDate) {
				r3.createSpan({ cls: "vc-hc-ver", text: `${f.versionLabel} · ${f.lastVersionDate}` });
			} else if (ageDays >= 0 && ageDays < 30) {
				r3.createSpan({
					cls: "vc-hc-ver vc-hc-muted",
					text: `尚无版本记录 · 新建 ${ageDays} 天（暂不归档）`,
				});
			} else {
				r3.createSpan({
					cls: "vc-hc-ver vc-hc-muted",
					text: `尚无版本记录 · 已存在 ${ageDays < 0 ? "很久" : ageDays + " 天"}`,
				});
				if (this.onArchive) {
					const btn = document.createElement("button");
					btn.className = "vc-hc-archive";
					btn.textContent = "归档";
					btn.title = "移进归档目录（可用「撤销整理」还原）";
					btn.addEventListener("click", async () => {
						const ok = await this.onArchive!(f);
						if (ok) {
							this.files = this.files.filter((x) => x.path !== f.path);
							this.renderPage();
						}
					});
					r3.appendChild(btn);
				}
			}
		}
		this.renderPager(pages);
	}

	private renderPager(pages: number): void {
		this.pagerEl.empty();
		if (pages <= 1) return;
		const prev = document.createElement("button");
		prev.textContent = "上一页";
		prev.disabled = this.page <= 0;
		prev.addEventListener("click", () => {
			if (this.page > 0) {
				this.page--;
				this.renderPage();
			}
		});
		const label = document.createElement("span");
		label.textContent = `第 ${this.page + 1} / ${pages} 页`;
		label.style.setProperty("align-self", "center");
		label.style.setProperty("opacity", "0.75", "important");
		label.style.setProperty("padding", "0 8px");
		const next = document.createElement("button");
		next.textContent = "下一页";
		next.disabled = this.page >= pages - 1;
		next.addEventListener("click", () => {
			if (this.page < pages - 1) {
				this.page++;
				this.renderPage();
			}
		});
		this.pagerEl.appendChild(prev);
		this.pagerEl.appendChild(label);
		this.pagerEl.appendChild(next);
	}

	private openPath(path: string): void {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			this.app.workspace.getLeaf(false).openFile(file);
		} else {
			new Notice(`文件已不存在：${path}`);
		}
	}
}

import { App, Notice, TFile } from "obsidian";

/**
 * 重构链路：依据笔记 frontmatter 的「来源 / 合并自 / 拆分至 / 移动至」
 * 重建文件之间的归属关系（源 → 派生 / 目标），在看板以可视化列表呈现。
 *
 * 这些属性由「更好的仓库：笔记重构」命令写入（见 note-refactor.ts），相比 events.json
 * 是**长效、可被索引**的记录，即使事件被清空也能还原链路，因此作为重构链路的权威来源。
 *
 * 语义去重：移动会同时在源写「移动至」、目标写「合并自」；合并会删除源、仅目标留「合并自」。
 * 因此先据「拆分至 / 移动至」(源仍存在) 建正向边，再补「合并自」时跳过已存在的 move 边，
 * 最后用「来源」兜底补全（源笔记若丢失属性也不漏）。
 *
 * 下钻高亮：点击任意文件名，高亮其在整张图里的**完整连通分量**（上游源链 + 下游派生链，传递闭包），
 * 其余行淡出；再次点击同一文件或点「✕ 清除」复位。每行末尾「↗」可打开目标文件。
 */

type LineageType = "split" | "move" | "merge";

interface LineageEdge {
	from: string;
	to: string;
	type: LineageType;
}

interface RowRec {
	edge: LineageEdge;
	row: HTMLElement;
	fromEl: HTMLElement;
	toEl: HTMLElement;
}

const SPLIT_TO = "拆分至";
const MOVE_TO = "移动至";
const MERGED_FROM = "合并自";
const SOURCE = "来源";

/** 兼容单值 / 分号分隔多值（note-refactor 写入时即按 "; " 连接）。 */
function splitPaths(v: unknown): string[] {
	if (typeof v !== "string" || !v.trim()) return [];
	return v
		.split(";")
		.map((s) => s.trim())
		.filter(Boolean);
}

function getFrontmatter(app: App, file: TFile): Record<string, unknown> | null {
	const cache = app.metadataCache.getFileCache(file);
	return (cache?.frontmatter as Record<string, unknown> | undefined) ?? null;
}

/** 扫描全库 frontmatter，构建去重后的重构链路边集合。 */
export function buildLineageEdges(app: App): LineageEdge[] {
	const edges = new Map<string, LineageEdge>();
	const key = (a: string, b: string) => `${a}|${b}`;
	const add = (from: string, to: string, type: LineageType) => {
		if (!from || !to || from === to) return;
		const k = key(from, to);
		if (!edges.has(k)) edges.set(k, { from, to, type });
	};

	const files = app.vault.getMarkdownFiles();

	// Pass 1：正向边（拆分 / 移动），源笔记本身仍存在
	for (const f of files) {
		const fm = getFrontmatter(app, f);
		if (!fm) continue;
		const self = f.path;
		for (const t of splitPaths(fm[SPLIT_TO])) add(self, t, "split");
		for (const t of splitPaths(fm[MOVE_TO])) add(self, t, "move");
	}

	// Pass 2：合并边（来自目标的「合并自」），跳过已是 move 的边
	for (const f of files) {
		const fm = getFrontmatter(app, f);
		if (!fm) continue;
		const self = f.path;
		for (const s of splitPaths(fm[MERGED_FROM])) {
			const k = key(s, self);
			const ex = edges.get(k);
			if (ex && ex.type === "move") continue; // 实为移动，已记录
			if (!ex) edges.set(k, { from: s, to: self, type: "merge" });
		}
	}

	// Pass 3：「来源」兜底（派生笔记指回源），补全源笔记丢失属性时的遗漏
	for (const f of files) {
		const fm = getFrontmatter(app, f);
		if (!fm) continue;
		const self = f.path;
		for (const s of splitPaths(fm[SOURCE])) {
			const k = key(s, self);
			if (!edges.has(k)) edges.set(k, { from: s, to: self, type: "split" });
		}
	}

	return [...edges.values()];
}

/** 返回与 start 处于同一连通分量的全部节点（无向传递闭包）。 */
function componentOf(edges: LineageEdge[], start: string): Set<string> {
	const adj = new Map<string, string[]>();
	const link = (a: string, b: string) => {
		let arr = adj.get(a);
		if (!arr) adj.set(a, (arr = []));
		arr.push(b);
	};
	for (const e of edges) {
		link(e.from, e.to);
		link(e.to, e.from);
	}
	const seen = new Set<string>([start]);
	const stack = [start];
	while (stack.length) {
		const n = stack.pop()!;
		for (const m of adj.get(n) ?? []) {
			if (!seen.has(m)) {
				seen.add(m);
				stack.push(m);
			}
		}
	}
	return seen;
}

function displayName(path: string): string {
	const base = path.replace(/\.md$/i, "");
	const idx = base.lastIndexOf("/");
	return idx >= 0 ? base.slice(idx + 1) : base;
}

function openPath(app: App, path: string): void {
	const f = app.vault.getAbstractFileByPath(path);
	if (f instanceof TFile) app.workspace.openLinkText(path, "", false);
	else new Notice(`文件不存在：${path}`);
}

const GROUPS: { type: LineageType; label: string; sub: string }[] = [
	{ type: "split", label: "✂️ 拆分", sub: "源笔记 → 拆分出的新文件" },
	{ type: "move", label: "↔️ 移动", sub: "源笔记 → 移动到的目标" },
	{ type: "merge", label: "🧬 合并", sub: "被合并的源 → 合并目标" },
];

const PER_GROUP_CAP = 60;

/** 构建「重构链路」卡内容（含点击下钻高亮交互）。 */
export function buildRefactorLineage(app: App, precomputedEdges?: LineageEdge[]): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-lineage";

	const edges = precomputedEdges ?? buildLineageEdges(app);
	if (edges.length === 0) {
		wrap.createDiv({
			cls: "vc-lineage-empty",
			text: "暂无重构记录。使用命令面板「更好的仓库：笔记重构」（拆分 / 移动 / 合并）后，这里会显示文件之间的归属关系。",
		});
		return wrap;
	}

	const counts: Record<LineageType, number> = { split: 0, move: 0, merge: 0 };
	for (const e of edges) counts[e.type]++;

	const sum = wrap.createDiv({ cls: "vc-lineage-sum" });
	sum.createSpan({
		text: `拆分 ${counts.split} · 移动 ${counts.move} · 合并 ${counts.merge} · 共 ${edges.length} 条链路（全库累计）`,
	});
	const clearBtn = sum.createEl("button", { cls: "vc-lineage-clear", text: "✕ 清除" });
	clearBtn.style.display = "none";

	// 下钻高亮状态
	const rows: RowRec[] = [];
	let activePath: string | null = null;

	function applyHighlight(path: string | null): void {
		activePath = path !== null && path === activePath ? null : path;
		const set = activePath ? componentOf(edges, activePath) : null;
		for (const r of rows) {
			if (!set) {
				r.row.classList.remove("is-hl", "is-dim");
				r.fromEl.classList.remove("is-active");
				r.toEl.classList.remove("is-active");
				continue;
			}
			const on = set.has(r.edge.from) && set.has(r.edge.to);
			r.row.classList.toggle("is-hl", on);
			r.row.classList.toggle("is-dim", !on);
			r.fromEl.classList.toggle("is-active", r.edge.from === activePath);
			r.toEl.classList.toggle("is-active", r.edge.to === activePath);
		}
		clearBtn.style.display = activePath ? "" : "none";
	}

	clearBtn.addEventListener("click", () => applyHighlight(null));

	for (const g of GROUPS) {
		const list = edges.filter((e) => e.type === g.type);
		if (!list.length) continue;
		const group = wrap.createDiv({ cls: "vc-lineage-group" });
		const head = group.createDiv({ cls: "vc-lineage-group-title" });
		head.createSpan({ text: `${g.label}（${list.length}）` });
		head.createSpan({ cls: "vc-lineage-group-sub", text: g.sub });
		const box = group.createDiv({ cls: "vc-lineage-list" });
		const shown = list.slice(0, PER_GROUP_CAP);
		for (const e of shown) box.appendChild(renderEdge(app, e, rows, applyHighlight));
		if (list.length > shown.length) {
			box.createDiv({
				cls: "vc-lineage-more",
				text: `…另有 ${list.length - shown.length} 条`,
			});
		}
	}

	return wrap;
}

function linkEl(app: App, path: string, onPick: (p: string) => void): HTMLElement {
	const el = document.createElement("span");
	el.className = "vc-lineage-link";
	el.textContent = displayName(path);
	const exists = !!app.vault.getAbstractFileByPath(path);
	if (!exists) {
		el.classList.add("vc-lineage-deleted");
		el.title = `${path}（文件已不存在）`;
	} else {
		el.classList.add("vc-lineage-clickable");
		el.title = `${path}（点击高亮其完整链路）`;
	}
	el.addEventListener("click", (ev) => {
		ev.stopPropagation();
		onPick(path);
	});
	return el;
}

function renderEdge(
	app: App,
	e: LineageEdge,
	rows: RowRec[],
	onPick: (p: string) => void,
): HTMLElement {
	const row = document.createElement("div");
	row.className = "vc-lineage-row";

	const fromEl = linkEl(app, e.from, onPick);
	const toEl = linkEl(app, e.to, onPick);

	row.appendChild(fromEl);
	const arrow = row.createSpan({ cls: "vc-lineage-arrow", text: "→" });
	arrow.title = e.type;
	row.appendChild(arrow);
	row.appendChild(toEl);

	// 目标文件存在时才提供「↗」打开按钮（不抢点击高亮的逻辑）
	if (app.vault.getAbstractFileByPath(e.to)) {
		const openBtn = row.createSpan({ cls: "vc-lineage-open", text: "↗" });
		openBtn.title = `打开：${e.to}`;
		openBtn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			openPath(app, e.to);
		});
	}

	rows.push({ edge: e, row, fromEl, toEl });
	return row;
}

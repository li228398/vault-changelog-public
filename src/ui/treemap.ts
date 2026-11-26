/**
 * 可交互标签矩形树图（Treemap）
 *
 * 按「文件夹 → 子文件夹」层级展示 vault 文件分布。
 * 每个矩形的面积正比于该目录下的文件数或总字数。
 *
 * 实现方式：纯 CSS flex/grid 布局（不用第三方库），保证移动端兼容。
 * 交互：
 *   - 点击目录块 → 下钻进入子目录
 *   - 面包屑导航返回上级
 *   - 悬停显示详情 tooltip
 *   - 双击文件名打开文件
 */

export interface TreemapNode {
	/** 目录路径（如 "笔记/学习" 或 "" 表示根） */
	path: string;
	/** 显示名称 */
	name: string;
	/** 该目录直接包含的文件数 */
	fileCount: number;
	/** 该目录下所有子孙文件的总字数 */
	totalWords: number;
	/** 子目录 */
	children: TreemapNode[];
	/** 该目录下的直接文件路径（仅叶子目录有内容，cap 防爆炸） */
	files: string[];
	/** 层级深度（0=根） */
	depth: number;
}

/** Treemap 配置 */
export interface TreemapOptions {
	/** 面积度量方式 */
	sizeBy?: "fileCount" | "totalWords";
	/** 最大展示深度（防止过深嵌套） */
	maxDepth?: number;
	/** 每个区块最小像素面积（低于此值合并为"其他"） */
	minAreaPx?: number;
	/** 点击目录回调 */
	onDirClick?: (path: string) => void;
	/** 点击文件回调 */
	onFileClick?: (path: string) => void;
}

/**
 * 从扁平文件路径列表构建树形结构
 */
export function buildTreemapTree(
	filePaths: { path: string; words?: number }[],
): TreemapNode {
	const root: TreemapNode = {
		path: "",
		name: "📁 根目录",
		fileCount: 0,
		totalWords: 0,
		children: [],
		files: [],
		depth: 0,
	};

	// 单目录最多记录的直接文件数（超出仅计数，不渲染列表，控 DOM 体积）
	const FILE_CAP = 200;

	for (const f of filePaths) {
		const parts = f.path.replace(/\\/g, "/").split("/");
		let current = root;

		// 遍历路径段，创建/查找中间节点
		for (let i = 0; i < parts.length - 1; i++) {
			const segment = parts[i];
			let child = current.children.find((c) => c.name === segment);
			if (!child) {
				child = {
					path: parts.slice(0, i + 1).join("/"),
					name: segment,
					fileCount: 0,
					totalWords: 0,
					children: [],
					files: [],
					depth: current.depth + 1,
				};
				current.children.push(child);
			}
			current = child;
		}

		// 叶节点：文件（current 即文件的直接父目录）
		current.fileCount++;
		current.totalWords += f.words ?? 0;
		if (current.files.length < FILE_CAP) current.files.push(f.path);
	}

	// 向上汇总 totalWords
	function sumUp(node: TreemapNode): number {
		let sum = node.totalWords;
		for (const c of node.children) {
			sum += sumUp(c);
		}
		node.totalWords = sum;
		return sum;
	}
	sumUp(root);

	// 按文件数降序排列子节点
	function sortChildren(node: TreemapNode) {
		node.children.sort((a, b) => b.fileCount - a.fileCount || b.totalWords - a.totalWords);
		for (const c of node.children) sortChildren(c);
	}
	sortChildren(root);

	return root;
}

/**
 * 获取节点的 size 值
 */
function getNodeSize(node: TreemapNode, by: "fileCount" | "totalWords"): number {
	return by === "fileCount" ? node.fileCount : node.totalWords;
}

/**
 * Squarified Treemap 布局算法（简化版）
 * 将子节点分配到矩形区域中，尽量保持正方形比例
 */
export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface LayoutItem<T> {
	node: T;
	rect: Rect;
	ratio: number; // w/h 比例
}

export function squarifyItems<T>(
	children: T[],
	rect: Rect,
	size: (n: T) => number,
): LayoutItem<T>[] {
	if (children.length === 0) return [];

	const totalSize = children.reduce((s, c) => s + size(c), 0);
	if (totalSize === 0) return children.map((c) => ({ node: c, rect: { ...rect }, ratio: 1 }));

	const result: LayoutItem<T>[] = [];
	const remaining = [...children];
	const currentRect = { ...rect };

	while (remaining.length > 0) {
		// ⚠️ 分母必须是**剩余**节点总量，不能是初始 totalSize（2026-10-29 BH-40 修）：
		// 用初始总量算 rowPct 时，第一行之后每轮的占比都偏小 → 剩余矩形越缩越小、
		// 永远缩不到底 → 8 个领域只铺到 right 80.6% / bottom 84.4%，右下角一整片空白。
		const remainingTotal = remaining.reduce((s, c) => s + size(c), 0);
		if (remainingTotal <= 0) {
			for (const c of remaining) result.push({ node: c, rect: { ...currentRect, w: 0, h: 0 }, ratio: 0 });
			break;
		}
		const isHorizontal = currentRect.w >= currentRect.h;
		const available = isHorizontal ? currentRect.w : currentRect.h;

		// 取一个或多个节点填满短边
		const row: T[] = [];
		let rowSize = 0;

		while (remaining.length > 0) {
			const candidate = remaining[0];
			const candSize = size(candidate);
			const testRowSize = rowSize + candSize;
			const testPct = testRowSize / remainingTotal;
			const testLen = available * testPct;

			// 计算当前行最差比例
			const worstRatio = calcWorstRatioOf(row.concat(candidate), testLen, isHorizontal ? currentRect.h : currentRect.w, size);

			// 如果加入后变差且已有元素，停止
			if (row.length > 0 && worstRatio > 2.5 && row.length >= 3) break;

			row.push(remaining.shift()!);
			rowSize = testRowSize;
		}

		// 分配行区域
		const rowTotal = row.reduce((s, c) => s + size(c), 0);
		const rowPct = rowTotal / remainingTotal;
		let offset = isHorizontal ? currentRect.x : currentRect.y;

		for (const node of row) {
			const nodePct = size(node) / rowTotal;
			// ⚠️ 行**沿短边方向铺满**，所以铺排方向那一维不能再乘 rowPct（2026-10-29 BH-40 修）。
			// 旧写法 `currentRect.w * rowPct * nodePct` 多乘了一次 → 每行只占区域宽度的 rowPct，
			// 剩余矩形却只按纵向缩减 → 右侧/下方留下「看不见但存在的空洞」（面积只被覆盖 81%）。
			if (isHorizontal) {
				const itemH = currentRect.h * rowPct;
				const itemW = currentRect.w * nodePct;
				result.push({
					node,
					rect: { x: offset, y: currentRect.y, w: itemW, h: itemH },
					ratio: itemW / Math.max(itemH, 1),
				});
				offset += itemW;
			} else {
				const itemW = currentRect.w * rowPct;
				const itemH = currentRect.h * nodePct;
				result.push({
					node,
					rect: { x: currentRect.x, y: offset, w: itemW, h: itemH },
					ratio: itemW / Math.max(itemH, 1),
				});
				offset += itemH;
			}
		}

		// 缩减剩余区域
		if (isHorizontal) {
			currentRect.y += currentRect.h * rowPct;
			currentRect.h *= 1 - rowPct;
		} else {
			currentRect.x += currentRect.w * rowPct;
			currentRect.w *= 1 - rowPct;
		}
	}

	return result;
}

/** 计算一行中最差的宽高比 */
function calcWorstRatioOf<T>(
	nodes: T[],
	len: number,
	crossLen: number,
	size: (n: T) => number,
): number {
	const total = nodes.reduce((s, c) => s + size(c), 0);
	if (total === 0 || len === 0) return 1;
	let worst = 1;
	for (const n of nodes) {
		const area = (size(n) / total) * len * crossLen;
		const side = Math.sqrt(area);
		const ratio = Math.max(len / Math.max(side, 1), side / Math.max(len, 1));
		if (ratio > worst) worst = ratio;
	}
	return worst;
}

/** 目录树专用的布局入口（保持旧签名，内部走泛型实现）。 */
function squarify(
	children: TreemapNode[],
	rect: Rect,
	by: "fileCount" | "totalWords",
): LayoutItem<TreemapNode>[] {
	return squarifyItems(children, rect, (n) => getNodeSize(n, by));
}

/** HSL 调色板（按深度生成不同色相） */
function nodeColor(depth: number, index: number, siblings: number): string {
	const hue = (depth * 37 + index * (360 / Math.max(siblings, 1))) % 360;
	const sat = 55 + depth * 5;
	const light = 45 - depth * 3;
	return `hsl(${hue}, ${sat}%, ${light}%)`;
}

/**
 * 构建 Treemap DOM
 */
export function buildTreemap(
	root: TreemapNode,
	opts: TreemapOptions = {},
): HTMLElement {
	const container = document.createElement("div");
	container.className = "vc-treemap";

	const maxDepth = opts.maxDepth ?? 3;
	let by: "fileCount" | "totalWords" = opts.sizeBy ?? "fileCount";
	const currentPath = { value: root.path }; // 可变的当前路径引用

	// 顶部控制条：面包屑 + 面积度量切换
	const bar = container.createDiv({ cls: "vc-tm-bar" });

	// 面包屑导航
	const breadcrumb = bar.createDiv({ cls: "vc-tm-breadcrumb" });

	// 面积度量切换（文件数 / 字数）
	const toggle = bar.createDiv({ cls: "vc-tm-toggle" });
	const mkToggleBtn = (key: "fileCount" | "totalWords", label: string) => {
		const b = toggle.createEl("button", {
			cls: "vc-tm-toggle-btn" + (by === key ? " is-active" : ""),
			text: label,
		});
		b.addEventListener("click", () => {
			if (by === key) return;
			by = key;
			toggle.querySelectorAll(".vc-tm-toggle-btn").forEach((n) =>
				n.classList.toggle("is-active", (n as HTMLElement).textContent === label),
			);
			navigateTo(currentPath.value);
		});
		return b;
	};
	mkToggleBtn("fileCount", "按文件数");
	mkToggleBtn("totalWords", "按字数");

	function renderBreadcrumb(targetPath: string) {
		breadcrumb.empty();
		const parts = targetPath ? targetPath.split("/") : [];
		// 根节点
		const rootCrumb = breadcrumb.createSpan({
			cls: "vc-tm-crumb vc-clickable",
			text: "📁 根",
		});
		rootCrumb.addEventListener("click", () => navigateTo(""));
		if (!targetPath) rootCrumb.classList.add("is-active");

		for (let i = 0; i < parts.length; i++) {
			breadcrumb.createSpan({ text: " / " });
			const crumb = breadcrumb.createSpan({
				cls: "vc-tm-crumb vc-clickable",
				text: parts[i],
			});
			const partPath = parts.slice(0, i + 1).join("/");
			crumb.addEventListener("click", () => navigateTo(partPath));
			if (i === parts.length - 1) crumb.classList.add("is-active");
		}
	}

	// 内容区
	const body = container.createDiv({ cls: "vc-tm-body" });

	function findNode(path: string): TreemapNode {
		if (!path) return root;
		const parts = path.split("/");
		let node = root;
		for (const p of parts) {
			const found = node.children.find((c) => c.name === p);
			if (!found) return node;
			node = found;
		}
		return node;
	}

	function navigateTo(path: string) {
		currentPath.value = path;
		renderBreadcrumb(path);
		renderBody(findNode(path));
	}

	function renderBody(node: TreemapNode) {
		body.empty();

		// 叶子目录（无子文件夹）：直接列出该目录下的文件，点击打开 Obsidian 文档
		if (node.children.length === 0) {
			body.createDiv({
				cls: "vc-tm-empty",
				text: node.path ? `${node.path} · ${node.fileCount} 个文件` : `${node.fileCount} 个文件`,
			});
			const list = body.createDiv({ cls: "vc-tm-filelist" });
			const shown = node.files.slice(0, 50);
			for (const fp of shown) {
				const rowEl = list.createDiv({ cls: "vc-tm-file-row vc-clickable" });
				const name = fp.includes("/") ? fp.slice(fp.lastIndexOf("/") + 1) : fp;
				rowEl.createSpan({ cls: "vc-tm-file-name", text: name });
				rowEl.title = `打开：${fp}`;
				rowEl.addEventListener("click", (e) => {
					e.stopPropagation();
					opts.onFileClick?.(fp);
				});
			}
			if (node.files.length > shown.length) {
				list.createDiv({
					cls: "vc-tm-more",
					text: `…等共 ${node.fileCount} 个文件`,
				});
			}
			// 返回按钮
			const backBtn = body.createEl("button", {
				cls: "vc-tm-back-btn",
				text: "← 返回上级",
			});
			backBtn.addEventListener("click", () => {
				const parentPath = node.path.split("/").slice(0, -1).join("/");
				navigateTo(parentPath);
			});
			return;
		}

		// 限制展示的子节点数量（太多时只取前 N 个，其余合并为"其他"）
		const maxChildren = 20;
		const displayChildren =
			node.children.length > maxChildren
				? node.children.slice(0, maxChildren)
				: node.children;
		const otherCount = node.children.length > maxChildren ? node.children.length - maxChildren : 0;

		// 用 CSS grid 布局 treemap
		const grid = body.createDiv({ cls: "vc-tm-grid" });

		// 计算布局
		const layout = squarify(displayChildren, { x: 0, y: 0, w: 100, h: 100 }, by);

		for (const item of layout) {
			const tile = grid.createDiv({ cls: "vc-tm-tile" });
			const colSpan = item.rect.w > 50 ? 2 : 1;
			const rowSpan = Math.max(1, Math.round(item.rect.h / 25));
			const bgColor = nodeColor(
				item.node.depth,
				displayChildren.indexOf(item.node),
				displayChildren.length,
			);
			tile.setAttribute("style",
				`grid-column: span ${colSpan}; grid-row: span ${rowSpan}; background-color: ${bgColor};`,
			);

			// 内部内容
			const inner = tile.createDiv({ cls: "vc-tm-tile-inner" });
			inner.createDiv({ cls: "vc-tm-tile-name", text: item.node.name });
			inner.createDiv({
				cls: "vc-tm-tile-stat",
				text:
					by === "fileCount"
						? `${item.node.fileCount} 文件`
						: `${fmtK(item.node.totalWords)} 字`,
			});
			// 若该目录直接含文件，给出小角标提示
			if (item.node.fileCount > 0 && item.node.children.length > 0) {
				inner.createDiv({ cls: "vc-tm-tile-hint", text: `直含 ${item.node.fileCount} 文件` });
			}

			// 点击事件：目录块一律下钻（绝不把目录路径当文件打开，避免误开系统资源管理器）
			tile.classList.add("has-children");
			tile.addEventListener("click", () => {
				navigateTo(item.node.path);
				opts.onDirClick?.(item.node.path);
			});
			tile.title = `点击进入: ${item.node.name}`;
		}

		// "其他"合并块
		if (otherCount > 0) {
			const otherTile = grid.createDiv({ cls: "vc-tm-tile vc-tm-other" });
			const inner = otherTile.createDiv({ cls: "vc-tm-tile-inner" });
			inner.createDiv({ cls: "vc-tm-tile-name", text: `其他 (${otherCount})` });
			inner.createDiv({ cls: "vc-tm-tile-stat", text: "更多子目录…" });
		}

		// 底部图例
		const legend = body.createDiv({ cls: "vc-tm-legend" });
		legend.createSpan({ text: `共 ${node.children.length} 个子目录 · ` });
		legend.createSpan({ text: by === "fileCount" ? "面积 ∝ 文件数" : "面积 ∝ 字数" });
	}

	// 初始渲染
	navigateTo(root.path);

	return container;
}

/** 格式化 K 单位 */
function fmtK(n: number): string {
	if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

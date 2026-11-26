/**
 * 卡片工作台导航树的**纯逻辑**：文件夹树 / 标签树 / 关键字过滤。
 *
 * 抽出来的原因：这两棵树在导航里被折叠、筛选、定位反复使用，出错一次就是
 * "父节点是空的""子夹展不开"这类最难自查的问题；纯函数能直接单测，
 * 不必为了测一棵树去搭整个 ItemView。
 */
import { normFolderPath, type CardItem } from "./card-source";

/**
 * 生成不冲突的路径：目标已存在时依次加 ` 2` / ` 3` …
 * （与 Obsidian 自带行为同口径；新建笔记与批量改名共用，抽成纯函数便于测试。）
 *
 * @param exists 判断路径是否已被占用
 */
export function uniqueVaultPath(
	exists: (path: string) => boolean,
	folder: string,
	base: string,
	ext: string,
): string {
	const dir = folder ? folder + "/" : "";
	let path = dir + base + ext;
	let n = 2;
	while (exists(path)) {
		path = `${dir}${base} ${n}${ext}`;
		n++;
	}
	return path;
}

/** 批量改名模式。编号前缀归整理台管，这里只动标题文字部分。 */
export type BatchRenameMode = "prefix" | "suffix" | "replace";

/** Windows/Obsidian 都不允许出现在文件名里的字符。 */
const BAD_NAME_CHARS = /[\\/:*?"<>|#^[\]]/;

export interface BatchRenameInput {
	path: string;
	/** 不含扩展名的文件名 */
	base: string;
	ext: string;
}

/**
 * 计算批量改名计划（纯函数，可单测）。
 *
 * - `prefix` / `suffix`：在标题前后加字；
 * - `replace`：标题内查找替换（`find` 为空则跳过该项）；
 * - 结果为空 / 含非法字符 / 与原值相同 → 跳过；
 * - 目标已存在（含本批次内已占用）→ 用 `uniqueVaultPath` 自动加序号。
 *
 * @returns 只包含**确实要改**的项（跳过项不进计划，预览里也就不出现）。
 */
export function planBatchRename(
	files: BatchRenameInput[],
	mode: BatchRenameMode,
	a: string,
	b: string,
	exists: (path: string) => boolean,
): Array<{ from: string; to: string }> {
	const taken = new Set<string>();
	const out: Array<{ from: string; to: string }> = [];
	for (const f of files) {
		let next = f.base;
		if (mode === "prefix") next = a + f.base;
		else if (mode === "suffix") next = f.base + a;
		else {
			const find = a;
			if (!find) continue;
			next = f.base.split(find).join(b);
		}
		next = next.trim();
		if (!next || next === f.base) continue;
		if (BAD_NAME_CHARS.test(next)) continue;
		const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
		const to = uniqueVaultPath((p) => taken.has(p) || exists(p), dir, next, f.ext);
		taken.add(to);
		out.push({ from: f.path, to });
	}
	return out;
}

export interface NavNode {
	value: string;
	label: string;
	count: number;
	children: NavNode[];
}

/**
 * 文件夹树：只列「曾出现过笔记」的文件夹，按路径分段建树。
 *
 * - 根目录（`""`）不进树（它有独立入口）；
 * - 先 `normFolderPath` 归一，`"/"` 之类不会造出空白节点；
 * - 父节点一定先于子节点出现（按路径字典序），因此 `index.get(parent)` 必然存在。
 */
export function buildFolderTree(items: CardItem[]): NavNode[] {
	const counts = new Map<string, number>();
	for (const it of items) {
		const f = it.folder || "";
		counts.set(f, (counts.get(f) ?? 0) + 1);
	}
	const roots: NavNode[] = [];
	const index = new Map<string, NavNode>();
	const sorted = [...counts.keys()].map(normFolderPath).filter((p) => p !== "").sort();
	for (const p of sorted) {
		const parts = p.split("/").filter(Boolean);
		let parentPath = "";
		for (let i = 0; i < parts.length; i++) {
			const path = parts.slice(0, i + 1).join("/");
			if (!index.has(path)) {
				const node: NavNode = {
					value: path,
					label: parts[i],
					count: counts.get(path) ?? 0,
					children: [],
				};
				index.set(path, node);
				const bucket = parentPath ? index.get(parentPath)!.children : roots;
				bucket.push(node);
			}
			parentPath = path;
		}
	}
	return roots;
}

/**
 * 标签树：`a/b/c` 会补出 `a`、`a/b` 两层父节点（父节点没笔记也照样出现，
 * 否则子标签就"挂不上树"）。
 */
export function buildTagTree(items: CardItem[]): NavNode[] {
	const counts = new Map<string, number>();
	for (const it of items) for (const t of it.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
	const roots: NavNode[] = [];
	const index = new Map<string, NavNode>();
	for (const tag of [...counts.keys()].sort()) {
		const parts = tag.split("/");
		let parent = "";
		for (let i = 0; i < parts.length; i++) {
			const path = parts.slice(0, i + 1).join("/");
			if (!index.has(path)) {
				const node: NavNode = {
					value: path,
					label: parts[i],
					count: counts.get(path) ?? 0,
					children: [],
				};
				index.set(path, node);
				(parent ? index.get(parent)!.children : roots).push(node);
			}
			parent = path;
		}
	}
	return roots;
}

/**
 * 导航筛选：命中节点**连同其祖先链**一起保留（否则搜到 `A/B/C` 却看不到它在哪）。
 * 返回新对象（不修改入参，调用方可以安全地把树缓存起来复用）。
 */
export function filterNavTree(nodes: NavNode[], query: string): NavNode[] {
	const q = (query ?? "").trim().toLowerCase();
	if (!q) return nodes;
	const walk = (ns: NavNode[]): NavNode[] => {
		const out: NavNode[] = [];
		for (const n of ns) {
			const kids = walk(n.children);
			if (n.label.toLowerCase().includes(q) || kids.length > 0) {
				out.push({ ...n, children: kids });
			}
		}
		return out;
	};
	return walk(nodes);
}

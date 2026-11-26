/**
 * 局部关系图（纯逻辑，零 Obsidian 依赖，可单测）——「以当前笔记为中心」的关系树。
 *
 * 输入 vault 的 resolvedLinks（source → { target: count }）与据此反查出的入链索引，
 * 以 root 为根，按「出链 + 反链」展开到 N 跳，产出**树**（不是图）。
 *
 * 为什么要这层纯函数：真实关系是「多父有环的图」，直接展开会无限膨胀 / 到处重复。
 * 这里做三重收敛（对应方案里「树 vs 图」的坑）：
 *   ① 去重：同一篇笔记全树**只保留首次出现的路径**；之后再遇到只给首次节点累加
 *      `altPaths`（UI 显示「另有 N 条路可达」）；
 *   ② 限深：`maxDepth`（默认 2 跳）；
 *   ③ 限宽：每个节点最多展开 `perNodeLimit` 个邻居，超出的记进 `truncated`（UI 显示「还有 N 篇」）。
 *
 * 注意：**没有「同文件夹」这一维**（用户 2026-10-11 明确不要）。关系只来自链接。
 */
export interface RelEntry {
	path: string;
	/** 这条边相对父节点的方向：out = 父引出它；in = 它指向父 */
	via: "out" | "in";
}

export interface RelNode {
	path: string;
	/** 距根几跳：1 = 直接邻居 */
	depth: number;
	via: "out" | "in";
	/** 除首次路径外，还有多少条别的路径也能到达它（去重后） */
	altPaths: number;
	children: RelNode[];
	/** 因超过 perNodeLimit 而未展开的邻居数 */
	truncated: number;
}

export interface LocalGraph {
	/** 根的出链（depth 1，via=out） */
	outgoing: RelNode[];
	/** 根的反链（depth 1，via=in） */
	incoming: RelNode[];
	/** 根这一层被上限截断的邻居数 */
	outgoingTruncated: number;
	incomingTruncated: number;
}

export interface BuildOpts {
	/** 最大跳数（默认 2） */
	maxDepth?: number;
	/** 每个节点最多展开的邻居数（默认 20，沿用标签树聚焦模式的 LIMIT） */
	perNodeLimit?: number;
	/** 目标过滤（默认全收）；视图里传「是存在的 md 文件」 */
	exists?: (path: string) => boolean;
}

export function buildLocalGraph(
	resolved: Record<string, Record<string, unknown>> | null | undefined,
	inbound: Map<string, string[]>,
	root: string,
	opts: BuildOpts = {},
): LocalGraph {
	const maxDepth = opts.maxDepth ?? 2;
	const perNodeLimit = opts.perNodeLimit ?? 20;
	const exists = opts.exists ?? ((): boolean => true);

	const seen = new Set<string>([root]);
	const firstOf = new Map<string, RelNode>();

	const outOf = (p: string): string[] => Object.keys(resolved?.[p] ?? {}).filter(exists);
	const inOf = (p: string): string[] => (inbound.get(p) ?? []).filter(exists);
	/** 某篇的邻居：**出链优先**，同一篇既是出链又是反链时只算一次（按出链）。 */
	const entries = (p: string): RelEntry[] => {
		const out = outOf(p);
		const set = new Set(out);
		const list: RelEntry[] = out.map((t) => ({ path: t, via: "out" as const }));
		for (const s of inOf(p)) if (!set.has(s)) list.push({ path: s, via: "in" as const });
		return list;
	};

	const mkNode = (path: string, depth: number, via: "out" | "in"): RelNode => {
		seen.add(path);
		const n: RelNode = { path, depth, via, altPaths: 0, children: [], truncated: 0 };
		firstOf.set(path, n);
		return n;
	};

	/** 从一批节点展开下一层；已见过的只累加 altPaths（不重复成节点）。 */
	const expand = (parents: RelNode[]): void => {
		for (const parent of parents) {
			if (parent.depth >= maxDepth) continue;
			const kids: RelNode[] = [];
			let truncated = 0;
			for (const e of entries(parent.path)) {
				if (seen.has(e.path)) {
					const first = firstOf.get(e.path);
					if (first) first.altPaths++;
					continue;
				}
				if (kids.length >= perNodeLimit) {
					truncated++;
					continue;
				}
				kids.push(mkNode(e.path, parent.depth + 1, e.via));
			}
			parent.children = kids;
			parent.truncated = truncated;
		}
	};

	const outgoing: RelNode[] = [];
	const incoming: RelNode[] = [];
	let outgoingTruncated = 0;
	let incomingTruncated = 0;
	for (const e of entries(root)) {
		if (seen.has(e.path)) {
			const first = firstOf.get(e.path);
			if (first) first.altPaths++;
			continue;
		}
		const bucket = e.via === "out" ? outgoing : incoming;
		if (bucket.length >= perNodeLimit) {
			// 被上限截断：不再展示，但要标进 seen，避免它在更深层又冒出来造成重复
			seen.add(e.path);
			if (e.via === "out") outgoingTruncated++;
			else incomingTruncated++;
			continue;
		}
		bucket.push(mkNode(e.path, 1, e.via));
	}

	if (maxDepth >= 2) {
		expand(outgoing);
		expand(incoming);
	}

	return { outgoing, incoming, outgoingTruncated, incomingTruncated };
}

/** 由 resolvedLinks 反查入链索引：target → [source...]（视图层每次 cache 失效时重建一次）。 */
export function buildInboundIndex(
	resolved: Record<string, Record<string, unknown>> | null | undefined,
): Map<string, string[]> {
	const m = new Map<string, string[]>();
	for (const src in resolved ?? {}) {
		const targets = resolved?.[src];
		if (!targets) continue;
		for (const tgt in targets) {
			let arr = m.get(tgt);
			if (!arr) {
				arr = [];
				m.set(tgt, arr);
			}
			arr.push(src);
		}
	}
	return m;
}

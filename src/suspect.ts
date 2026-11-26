// Step3：自动「疑似」合并 / 拆分 / 重组 检测。
// 思路：扫描 vault 内全部 .md，按文件创建日期（优先正文 📌 时间戳，回退 ctime）
// 在 ±7 天窗口内两两比较「最大包含度」相似度，将高相似文件聚类；
// 每个簇按「中心文件是簇内最老 / 最新 / 居中」分类为 拆分 / 合并 / 重组。
// 生成的事件 `status:"pending"` 且 `source:"auto"`，仅作「疑似」展示，
// 由用户在看板里「确认 / 忽略」——绝不在未经确认时落到徽章或文件正文。

import { App, Notice } from "obsidian";
import { ChangelogEvent, ChangelogEventType } from "./events";

const WINDOW_DAYS = 7;
const SIM_THRESHOLD = 0.4; // 最大包含度阈值（min 一方的 token 被另一方覆盖比例）
const MIN_TOKENS = 30; // 少于该词的短文件不参与（避免噪音）
const WINDOW_MS = WINDOW_DAYS * 86400000;

interface FileInfo {
	path: string;
	date: number; // ms（用于 ±7 天窗口与簇内日期排序）
	tokens: Set<string>;
}

/** 取词元集合（小写、去标点、剥离 frontmatter/代码块/标记行/链接外壳）。 */
/** 是否已被「笔记重构」显式处理过（带 来源/合并自/拆分至/移动至 任一 frontmatter 键）。
 *  这类笔记是用户有意拆分/移动/合并的结果，自动疑似检测应跳过，避免重复建议。 */
function hasRefactorFrontmatter(content: string): boolean {
	const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!m) return false;
	return /^(来源|合并自|拆分至|移动至)\s*:/m.test(m[1]);
}

function tokenize(content: string): Set<string> {
	const text = content
		.replace(/^---\r?\n[\s\S]*?\r?\n---/m, " ") // YAML frontmatter
		.replace(/```[\s\S]*?```/g, " ") // 代码块
		.replace(/`[^`]*`/g, " ") // 行内代码
		.replace(/^\s*>\s*📌.*$/gm, " ") // 我们的「新增」时间戳标记行
		.replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, "$1") // [[A|B]] -> A
		.replace(/\[[^\]]*\]\([^)]*\)/g, " ") // [t](url) -> 去链接
		.replace(/[#>*_~`=+\-|>]/g, " ") // 标记符号
		.replace(/\s+/g, " ")
		.toLowerCase();
	const tokens = new Set<string>();
	for (const w of text.split(/[^\p{L}\p{N}]+/u)) {
		if (w.length >= 2) tokens.add(w);
	}
	return tokens;
}

/** 最大包含度：small 一方被 big 一方覆盖的比例（0~1）。 */
function maxContainment(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	const [small, big] = a.size <= b.size ? [a, b] : [b, a];
	let inter = 0;
	for (const t of small) if (big.has(t)) inter++;
	return inter / small.size;
}

/** 文件创建日期：优先正文 📌 时间戳，回退 ctime。 */
function fileDate(content: string, ctime: number): number {
	const m = content.match(/📌\s*(\d{4}-\d{2}-\d{2})/);
	if (m) {
		const t = Date.parse(m[1] + "T00:00:00");
		if (!isNaN(t)) return t;
	}
	return ctime;
}

class UnionFind {
	private parent: number[];
	constructor(n: number) {
		this.parent = Array.from({ length: n }, (_, i) => i);
	}
	find(x: number): number {
		while (this.parent[x] !== x) {
			this.parent[x] = this.parent[this.parent[x]];
			x = this.parent[x];
		}
		return x;
	}
	union(a: number, b: number): void {
		this.parent[this.find(a)] = this.find(b);
	}
}

/**
 * 扫描 vault，返回疑似事件（status:"pending"）。
 * @param existing 已存在事件（含已确认/已忽略），用于去重，避免重复建议。
 */
/** 自动检测的库规模护栏：超过该数量的 .md 文件时跳过全库 O(n²) 两两比较，
 * 避免大库打开看板瞬间卡死 Obsidian。用户可手动命令「检测重复/相似文件」触发
 * 时同样受此护栏保护（命令里会单独给 Notice 提示）。 */
const AUTO_DETECT_FILE_LIMIT = 200;

export async function detectSuspectedEvents(
	app: App,
	existing: ChangelogEvent[],
	opts: { silent?: boolean } = {},
): Promise<ChangelogEvent[]> {
	const files = app.vault.getFiles().filter(
		(f) => f.extension.toLowerCase() === "md",
	);
	// 规模护栏：库过大时不做全库两两比较（O(n²) 会阻塞事件循环甚至卡死 UI）
	if (files.length > AUTO_DETECT_FILE_LIMIT) {
		if (!opts.silent) {
			new Notice(
				`疑似重复检测已跳过：库内 ${files.length} 个 .md 超过自动检测上限 ${AUTO_DETECT_FILE_LIMIT}。可在设置中关闭「自动疑似检测」，或手动运行命令「检测重复/相似文件」仅比对近期文件。`,
				8000,
			);
		}
		return [];
	}
	const infos: FileInfo[] = [];
	for (const f of files) {
		let content = "";
		try {
			content = await app.vault.cachedRead(f);
		} catch {
			continue;
		}
		if (hasRefactorFrontmatter(content)) continue;
		const tokens = tokenize(content);
		if (tokens.size < MIN_TOKENS) continue;
		infos.push({ path: f.path, date: fileDate(content, f.stat.ctime), tokens });
	}
	// 按日期升序：便于窗口剪枝与「最老/最新」判定
	infos.sort((a, b) => a.date - b.date);

	const n = infos.length;
	const uf = new UnionFind(n);
	for (let i = 0; i < n; i++) {
		for (let j = i + 1; j < n; j++) {
			if (infos[j].date - infos[i].date > WINDOW_MS) break; // 已超窗口，后续更远
			if (maxContainment(infos[i].tokens, infos[j].tokens) >= SIM_THRESHOLD) {
				uf.union(i, j);
			}
		}
	}

	// 聚合连通分量
	const groups = new Map<number, number[]>();
	for (let i = 0; i < n; i++) {
		const r = uf.find(i);
		if (!groups.has(r)) groups.set(r, []);
		groups.get(r)!.push(i);
	}

	const existingIds = new Set(existing.map((e) => e.id));
	const out: ChangelogEvent[] = [];

	for (const idxs of groups.values()) {
		if (idxs.length < 2) continue;
		// idxs 是从 infos（已按日期升序）取出的下标，故 members 仍按日期升序
		const members = idxs.map((i) => infos[i]);
		// 中心度：该文件与其它成员的相似度之和，最大者即「枢纽」
		const centrality = idxs.map((_, k) => {
			let s = 0;
			for (let m = 0; m < members.length; m++) {
				if (m === k) continue;
				s += maxContainment(members[k].tokens, members[m].tokens);
			}
			return s;
		});
		let hubI = 0;
		for (let k = 1; k < centrality.length; k++) {
			if (centrality[k] > centrality[hubI]) hubI = k;
		}
		const oldestI = 0;
		const newestI = members.length - 1;
		let type: ChangelogEventType;
		if (hubI === oldestI) type = "split"; // 最老文件是枢纽 → 它被拆出多份
		else if (hubI === newestI) type = "merge"; // 最新文件是枢纽 → 多份并入它
		else type = "reorg"; // 居中 → 重组

		const hub = members[hubI];
		const sortedPaths = members.map((m) => m.path).sort();
		// 确定性 id：忽略/确认后下次检测可据此去重
		const id = "auto:" + type + ":" + sortedPaths.join("|");
		if (existingIds.has(id)) continue;

		out.push({
			id,
			type,
			date: new Date(hub.date).toISOString().slice(0, 10),
			paths: sortedPaths,
			note: "自动检测：跨文件内容相似度较高（疑似" +
				(type === "split" ? "拆分" : type === "merge" ? "合并" : "重组") + "）",
			source: "auto",
			status: "pending",
			createdAt: Date.now(),
		});
	}

	out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
	return out;
}

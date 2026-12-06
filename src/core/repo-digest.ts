import type { FileChange } from "../models";

export interface RepoDigest {
	/** 一句话（最多三句）摘要，可直接放看板首屏。 */
	text: string;
	/** 统计口径：近7天 / 指定月份整月。 */
	scope: string;
	added: number;
	deleted: number;
	netWords: number;
	domains: string[];
	attention: string;
}

export interface RepoDigestInput {
	changes: FileChange[];
	month: string;
	todayISO: string;
}

function dayNumber(iso: string): number {
	return Date.parse(iso.slice(0, 10) + "T00:00:00Z") / 86_400_000;
}

function folderOf(path: string): string {
	const norm = String(path || "").replace(/\\/g, "/");
	const i = norm.lastIndexOf("/");
	return i >= 0 ? norm.slice(0, i) : "(根)";
}

function fmt(n: number): string {
	return new Intl.NumberFormat("zh-CN").format(n);
}

/** 纯函数：从已取到的变动列表生成仓库级摘要，不读磁盘、不写文件。 */
export function buildRepoDigest(input: RepoDigestInput): RepoDigest {
	const { changes, month, todayISO } = input;
	const isCurrentMonth = month === todayISO.slice(0, 7);
	const scope = isCurrentMonth ? "近7天" : `${month} 整月`;
	const today = dayNumber(todayISO);
	const inScope = changes.filter((c) => {
		const d = c.timestamp.slice(0, 10);
		if (isCurrentMonth) {
			const ago = today - dayNumber(d);
			return ago >= 0 && ago <= 6;
		}
		return d.slice(0, 7) === month;
	});

	let added = 0;
	let deleted = 0;
	let netWords = 0;
	const domainCount = new Map<string, number>();
	for (const c of inScope) {
		if (c.status === "added") added++;
		if (c.status === "deleted") deleted++;
		netWords += c.netWords ?? 0;
		const folder = folderOf(c.path);
		domainCount.set(folder, (domainCount.get(folder) ?? 0) + 1);
	}
	const domains = [...domainCount.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 2)
		.map(([folder]) => folder);

	let attention = "暂无需要特别关注的变动";
	if (deleted > 0 && netWords < 0) {
		attention = `有 ${deleted} 篇删除、净减 ${fmt(Math.abs(netWords))} 字，值得先看版本历史`;
	} else if (netWords < 0) {
		attention = `净字数下滑 ${fmt(Math.abs(netWords))} 字，建议看看哪些笔记被压缩`;
	} else if (added > 0) {
		attention = `新增集中在 ${domains[0] ?? "(根)"}，值得先看`;
	} else if (domains.length) {
		attention = `变动集中在 ${domains[0]}，结构基本稳定`;
	}

	const text = inScope.length === 0
		? `${scope}仓库暂无变动。`
		: `${scope}仓库新增 ${added} 篇、删除 ${deleted} 篇，净${netWords >= 0 ? "增" : "减"} ${fmt(Math.abs(netWords))} 字；主要变动在 ${domains.join("、") || "(根)"}。${attention}。`;

	return { text, scope, added, deleted, netWords, domains, attention };
}

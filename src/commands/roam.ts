// 随机漫游笔记：按「文件夹 / 标签的指定与排除」范围随机打开一篇笔记。
// 入口：左侧 ribbon 图标 / 命令面板「随机漫游笔记（直接打开一篇）」——都是**直接随机打开**。
// 范围配置在「设置 → 书架与阅读 → 🎲 随机漫游笔记」里（命令「随机漫游笔记 · 设置范围」可直达）。
// 范围项一律从**仓库现有数据**里点选（FolderInputSuggest / TagInputSuggest），不允许手打，
// 避免输错成库里不存在的文件夹/标签（那样会静默筛出 0 篇）。
import { App, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import type { RoamScope } from "../settings";
import { getNoteTags } from "../reading-status";

/** 标签「含子」匹配（与标签树一致）：ft === t || ft.startsWith(t + "/") */
function tagHit(tags: string[], t: string): boolean {
	return tags.some((ft) => ft === t || ft.startsWith(t + "/"));
}

/** 路径是否落在某文件夹内（含其子路径）。空串视为「根目录」，不参与匹配。 */
function inFolder(path: string, folder: string): boolean {
	const f = String(folder ?? "").trim();
	if (!f) return false;
	return path === f || path.startsWith(f + "/");
}

/** 范围内的笔记数量（供面板实时显示，避免「点了才发现是 0 篇」）。 */
function scopeLabel(scope: RoamScope): string {
	const bits: string[] = [];
	if (scope.includeFolders?.length) bits.push(`只在 ${scope.includeFolders.length} 个文件夹`);
	if (scope.excludeFolders?.length) bits.push(`排除 ${scope.excludeFolders.length} 个文件夹`);
	if (scope.includeTags?.length) bits.push(`只带 ${scope.includeTags.length} 个标签`);
	if (scope.excludeTags?.length) bits.push(`排除 ${scope.excludeTags.length} 个标签`);
	return bits.length ? bits.join(" · ") : "全库";
}

/**
 * 按范围筛选候选笔记（纯逻辑，便于单测）。
 * 判定顺序：排除文件夹 → 指定文件夹 → 排除标签 → 指定标签。
 * 只有在需要判标签时才去读 metadataCache（无标签规则的常见场景省掉全库取标签）。
 */
export function roamCandidates(app: App, scope: RoamScope): TFile[] {
	const files = app.vault.getMarkdownFiles();
	const needTags = (scope.includeTags?.length ?? 0) > 0 || (scope.excludeTags?.length ?? 0) > 0;
	return files.filter((f) => {
		for (const x of scope.excludeFolders ?? []) if (inFolder(f.path, x)) return false;
		const inc = scope.includeFolders ?? [];
		if (inc.length && !inc.some((x) => inFolder(f.path, x))) return false;
		if (!needTags) return true;
		const tags = getNoteTags(app, f);
		for (const t of scope.excludeTags ?? []) if (tagHit(tags, t)) return false;
		const incT = scope.includeTags ?? [];
		if (incT.length && !incT.some((t) => tagHit(tags, t))) return false;
		return true;
	});
}

/**
 * 「越久未看权重越高」：
 *   - 从没抽过 → 最高（100），最该先看；
 *   - 抽过 → 1 + 距今天数（上限 60），**永远低于"没抽过"**，所以新笔记/从未抽到的始终优先。
 */
export function roamWeight(path: string, seen: Record<string, number> | undefined, now: number): number {
	const last = seen?.[path];
	if (last == null) return 100;
	const days = Math.max(0, (now - last) / 86400000);
	return 1 + Math.min(days, 60);
}

/**
 * 按权重挑一篇（纯函数，便于单测）：
 *   - `smart === false` → 纯随机（旧行为，不看记录）；
 *   - 否则跳过**本轮已抽过**的（防重复）；若本轮已全部抽完，池子退回全集（由调用方清空记录重开一轮）。
 * 用**轮盘赌**：权重越高越容易中，但不是硬排序——仍保留随机性。
 */
export function pickRoamPath(o: {
	paths: string[];
	seen?: Record<string, number>;
	round?: string[];
	smart?: boolean;
	now: number;
	rnd: number;
}): string | null {
	const paths = o.paths ?? [];
	if (!paths.length) return null;
	if (o.smart === false) return paths[Math.floor(o.rnd * paths.length)] ?? null;
	const done = new Set(o.round ?? []);
	const pool = paths.filter((p) => !done.has(p));
	const use = pool.length ? pool : paths;
	const weights = use.map((p) => roamWeight(p, o.seen, o.now));
	const total = weights.reduce((a, b) => a + b, 0);
	if (total <= 0) return use[use.length - 1] ?? null;
	let acc = 0;
	const target = o.rnd * total;
	for (let i = 0; i < use.length; i++) {
		acc += weights[i];
		if (target < acc) return use[i];
	}
	return use[use.length - 1] ?? null;
}

/**
 * 随机挑一篇并打开（防重复 + 越久未看优先，可在设置里关掉退回纯随机）。
 * 返回选中的文件（无候选时给 Notice 并返回 null）。
 */
export function openRandomNote(plugin: VaultChangelog, scope: RoamScope): TFile | null {
	const app = plugin.app;
	const list = roamCandidates(app, scope);
	if (list.length === 0) {
		new Notice(`随机漫游：范围内没有笔记（${scopeLabel(scope)}），请调整范围。`);
		return null;
	}
	const st = plugin.settings;
	const smart = st.roamSmart !== false;
	const now = Date.now();
	// 本轮记录只保留仍存在的路径（笔记被删/改名后不留残骸）
	const alive = new Set(list.map((f) => f.path));
	let round: string[] = smart ? (st.roamRound ?? []).filter((p) => alive.has(p)) : [];
	// 一轮抽完 → 自动重开（用户的用法：一轮走完就从头再抽一遍）
	const restarted = smart && round.length >= list.length;
	if (restarted) round = [];
	const path = pickRoamPath({
		paths: list.map((f) => f.path),
		seen: st.roamSeen,
		round,
		smart,
		now,
		rnd: Math.random(),
	});
	const pick = list.find((f) => f.path === path) ?? list[0];
	void app.workspace.getLeaf(false).openFile(pick);
	if (smart) {
		st.roamRound = [...round, pick.path];
		st.roamSeen = { ...(st.roamSeen ?? {}), [pick.path]: now };
		void plugin.saveSettings();
		if (restarted) new Notice(`随机漫游：本轮 ${list.length} 篇已抽完，已重新开始一轮。`);
	}
	return pick;
}

/** 注册随机漫游相关命令（由 commands/register.ts 调用）。 */
export function registerRoamCommands(plugin: VaultChangelog): void {
	plugin.addCommand({
		id: "roam-random-note",
		name: "更好的仓库：随机漫游笔记（直接打开一篇）",
		callback: () => {
			openRandomNote(plugin, plugin.settings.roam);
		},
	});
	plugin.addCommand({
		id: "roam-config",
		name: "更好的仓库：随机漫游笔记 · 设置范围",
		callback: () => {
			// 范围 UI 已并入设置页，不再弹独立模态
			plugin.openSettingsTab("bookshelf");
		},
	});
}

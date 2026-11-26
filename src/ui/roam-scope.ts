// 随机漫游笔记 · 范围 UI（设置页 / 弹窗通用）：
// 「指定 / 排除」文件夹与标签，全部从**仓库现有数据**点选（FolderInputSuggest / TagInputSuggest），
// 不允许手打，避免输错成库里不存在的文件夹/标签（那样会静默筛出 0 篇）。
//
// 用纯 DOM（不依赖 `new Setting`），因此可被单测覆盖，也能同时服务设置页与模态。
import { App, Notice, TFolder } from "obsidian";
import type VaultChangelog from "../main";
import { FolderInputSuggest } from "./folder-suggest";
import { TagInputSuggest } from "./tag-suggest";
import { openRandomNote, roamCandidates } from "../commands/roam";

export type RoamScopeKey = "includeFolders" | "excludeFolders" | "includeTags" | "excludeTags";

export const ROAM_SCOPE_FIELDS: Array<{
	key: RoamScopeKey;
	name: string;
	desc: string;
	empty: string;
	isFolder: boolean;
}> = [
	{ key: "includeFolders", name: "只在以下文件夹", desc: "留空 = 全部；命中含子路径", empty: "不限（全库）", isFolder: true },
	{ key: "excludeFolders", name: "排除以下文件夹", desc: "命中含子路径", empty: "不排除", isFolder: true },
	{
		key: "includeTags",
		name: "只带以下标签",
		desc: "留空 = 全部；**含子标签**：填 明清 时 #明清/制度 也算命中",
		empty: "不限",
		isFolder: false,
	},
	{ key: "excludeTags", name: "排除以下标签", desc: "同样含子标签匹配", empty: "不排除", isFolder: false },
];

/**
 * 把随机漫游范围渲染进任意容器（设置页 / 弹窗通用）。
 * @param rerender 范围变化后局部重绘（不重排整页）
 */
export function renderRoamScope(
	container: HTMLElement,
	app: App,
	plugin: VaultChangelog,
	rerender: () => void,
): void {
	const scope = plugin.settings.roam;
	const count = roamCandidates(app, scope).length;

	const smart = plugin.settings.roamSmart !== false;
	const doneN = Math.min((plugin.settings.roamRound ?? []).length, count);
	// 计数提示：避免「点了才发现是 0 篇」
	const head = container.createDiv({ cls: "vc-roam-head" });
	head.textContent =
		count > 0
			? `当前范围内有 ${count} 篇笔记。` +
				(smart && doneN ? `本轮已抽 ${doneN} 篇（抽完自动重开一轮）。` : "")
			: "当前范围内没有笔记（0 篇），请先放宽范围。";

	const add = async (key: RoamScopeKey, value: string): Promise<void> => {
		const v = String(value ?? "").trim();
		if (!v) return;
		const list = scope[key] ?? [];
		if (!list.includes(v)) list.push(v);
		scope[key] = list;
		await plugin.saveSettings();
		rerender();
	};

	for (const f of ROAM_SCOPE_FIELDS) {
		const item = container.createDiv({ cls: "setting-item vc-roam-item" });
		const info = item.createDiv({ cls: "setting-item-info" });
		info.createDiv({ cls: "setting-item-name", text: f.name });
		info.createDiv({ cls: "setting-item-description", text: f.desc });
		const ctl = item.createDiv({ cls: "setting-item-control vc-roam-ctl" });

		// 已选 chip（点击 ✕ 移除）
		const chips = ctl.createDiv({ cls: "vc-roam-chips" });
		const list = scope[f.key] ?? [];
		if (!list.length) {
			chips.createSpan({ cls: "vc-roam-empty", text: f.empty });
		} else {
			for (const v of list) {
				const chip = chips.createSpan({ cls: "vc-roam-chip" });
				chip.createSpan({ text: (f.isFolder ? "" : "#") + v });
				const x = chip.createSpan({ cls: "vc-roam-chip-x", text: "✕" });
				x.setAttribute("role", "button");
				x.setAttribute("aria-label", `移除 ${v}`);
				x.addEventListener("click", () => {
					scope[f.key] = (scope[f.key] ?? []).filter((y) => y !== v);
					void plugin.saveSettings().then(() => rerender());
				});
			}
		}

		// 输入 + 点选建议（不手打）
		const input = ctl.createEl("input", { cls: "vc-roam-input" });
		input.setAttribute("type", "text");
		input.placeholder = f.isFolder ? "输入文件夹名，点选加入…" : "输入标签名，点选加入…";
		input.setAttribute("aria-label", f.name);
		if (f.isFolder) {
			new FolderInputSuggest(app, input, (fo: TFolder) => void add(f.key, fo.path), true);
		} else {
			new TagInputSuggest(app, input, (v: string) => void add(f.key, v.replace(/^#/, "")));
		}
	}

	// 防重复 + 越久未看越优先（可关闭退回纯随机）
	const opt = container.createDiv({ cls: "setting-item vc-roam-opt" });
	const oi = opt.createDiv({ cls: "setting-item-info" });
	oi.createDiv({ cls: "setting-item-name", text: "防重复 · 越久未看越优先" });
	oi.createDiv({
		cls: "setting-item-description",
		text: "开启后：本轮抽过的不重复（一轮抽完自动重开）；越久没抽到的权重越高，从没抽过的最优先——适合用它随机抽未整理的笔记。关闭则退回纯随机。",
	});
	const oc = opt.createDiv({ cls: "setting-item-control vc-roam-ctl" });
	const cb = oc.createEl("input", { cls: "vc-roam-check" });
	cb.setAttribute("type", "checkbox");
	cb.checked = smart;
	cb.setAttribute("aria-label", "防重复 · 越久未看越优先");
	cb.addEventListener("change", () => {
		plugin.settings.roamSmart = cb.checked;
		void plugin.saveSettings().then(() => rerender());
	});

	// 操作：随机打开 / 再换一篇 / 重新开始一轮 / 清空范围
	const foot = container.createDiv({ cls: "vc-roam-foot" });
	const go = foot.createEl("button", { cls: "vc-roam-go", text: "🎲 随机打开一篇" });
	go.disabled = count === 0;
	go.addEventListener("click", () => {
		const pick = openRandomNote(plugin, scope);
		if (pick) new Notice(`随机漫游：${pick.basename}`);
	});
	const again = foot.createEl("button", { cls: "vc-roam-again", text: "🔁 再换一篇" });
	again.disabled = count === 0;
	again.addEventListener("click", () => {
		const pick = openRandomNote(plugin, scope);
		if (pick) new Notice(`随机漫游：${pick.basename}`);
	});
	const reset = foot.createEl("button", { cls: "vc-roam-reset", text: "↺ 重新开始一轮" });
	reset.title = "清空本轮已抽记录，从头再抽一遍";
	reset.addEventListener("click", () => {
		plugin.settings.roamRound = [];
		void plugin.saveSettings().then(() => {
			new Notice("随机漫游：已重新开始一轮。");
			rerender();
		});
	});
	const clear = foot.createEl("button", { cls: "vc-roam-clear", text: "清空范围" });
	clear.addEventListener("click", () => {
		scope.includeFolders = [];
		scope.excludeFolders = [];
		scope.includeTags = [];
		scope.excludeTags = [];
		void plugin.saveSettings().then(() => rerender());
	});
}

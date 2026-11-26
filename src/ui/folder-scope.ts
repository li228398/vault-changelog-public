// 文件夹范围 UI（设置页通用）：「仅这些文件夹 / 排除这些文件夹」两组 chip。
// 一律用 `FolderInputSuggest` **点选**（不手打路径），避免输错成库里不存在的文件夹而静默失效。
// 纯 DOM（不依赖 `new Setting`），因此可被单测覆盖。
import { App, TFolder } from "obsidian";
import { FolderInputSuggest } from "./folder-suggest";

export interface FolderScopeInput {
	includeFolders: string[];
	excludeFolders: string[];
}

export interface FolderScopeOptions {
	includeName: string;
	includeDesc: string;
	excludeName: string;
	excludeDesc: string;
	/** 两组各自「空」时的占位文案。 */
	includeEmpty?: string;
	excludeEmpty?: string;
	/** 变化后的回调（通常 = 保存设置 + 刷新相关视图）。 */
	onChange: () => void;
}

const GROUPS: Array<{
	key: "includeFolders" | "excludeFolders";
	pickName: (o: FolderScopeOptions) => string;
	pickDesc: (o: FolderScopeOptions) => string;
	pickEmpty: (o: FolderScopeOptions) => string | undefined;
}> = [
	{
		key: "includeFolders",
		pickName: (o) => o.includeName,
		pickDesc: (o) => o.includeDesc,
		pickEmpty: (o) => o.includeEmpty,
	},
	{
		key: "excludeFolders",
		pickName: (o) => o.excludeName,
		pickDesc: (o) => o.excludeDesc,
		pickEmpty: (o) => o.excludeEmpty,
	},
];

/** 把一个点选到的文件夹加进范围（去重、规整路径）。返回是否真的新增。 */
export function applyFolderPick(
	scope: FolderScopeInput,
	key: "includeFolders" | "excludeFolders",
	path: string,
): boolean {
	const v = String(path ?? "").trim().replace(/^\.\//, "").replace(/\/+$/, "");
	if (!v) return false;
	const cur = scope[key] ?? [];
	if (cur.includes(v)) return false;
	cur.push(v);
	scope[key] = cur;
	return true;
}

/** 把一个范围项移除。返回是否真的移除。 */
export function removeFolder(scope: FolderScopeInput, key: "includeFolders" | "excludeFolders", value: string): boolean {
	const cur = scope[key] ?? [];
	const next = cur.filter((y) => y !== value);
	if (next.length === cur.length) return false;
	scope[key] = next;
	return true;
}

/**
 * 把「文件夹范围」渲染进任意容器（设置页通用），自带 chip 增删与局部重绘。
 * 直接就地修改 `scope` 的两个数组，调用方在 `onChange` 里保存即可。
 */
export function renderFolderScope(
	container: HTMLElement,
	app: App,
	scope: FolderScopeInput,
	opt: FolderScopeOptions,
): void {
	const draw = (): void => {
		container.empty();
		for (const g of GROUPS) {
			const item = container.createDiv({ cls: "setting-item vc-scope-item" });
			const info = item.createDiv({ cls: "setting-item-info" });
			info.createDiv({ cls: "setting-item-name", text: g.pickName(opt) });
			info.createDiv({ cls: "setting-item-description", text: g.pickDesc(opt) });
			const ctl = item.createDiv({ cls: "setting-item-control vc-scope-ctl" });

			const chips = ctl.createDiv({ cls: "vc-scope-chips" });
			const list = scope[g.key] ?? [];
			if (!list.length) {
				chips.createSpan({
					cls: "vc-scope-empty",
					text: g.pickEmpty(opt) ?? (g.key === "includeFolders" ? "不限（全库）" : "不排除"),
				});
			} else {
				for (const v of list) {
					const chip = chips.createSpan({ cls: "vc-scope-chip" });
					chip.createSpan({ text: v });
					const x = chip.createSpan({ cls: "vc-scope-chip-x", text: "✕" });
					x.setAttribute("role", "button");
					x.setAttribute("aria-label", `移除 ${v}`);
					x.addEventListener("click", () => {
						if (!removeFolder(scope, g.key, v)) return;
						opt.onChange();
						draw();
					});
				}
			}

			const input = ctl.createEl("input", { cls: "vc-scope-input" });
			input.setAttribute("type", "text");
			input.placeholder = "输入文件夹名，点选加入…";
			input.setAttribute("aria-label", g.pickName(opt));
			new FolderInputSuggest(app, input, (f: TFolder) => {
				if (!applyFolderPick(scope, g.key, String(f?.path ?? ""))) return;
				opt.onChange();
				draw();
			}, true);
		}
	};
	draw();
}

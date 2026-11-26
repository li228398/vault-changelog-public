// 未完成笔记 · 自定义分组的**落库入口**。
// 拖拽 / 右键菜单 / 长按菜单三条路径共用这一处写入，避免各写一份导致口径漂移。
import type VaultChangelog from "../main";

/**
 * 把笔记固定到某分组；`gid` 为空表示**取消固定**（回到规则匹配判定）。
 *
 * 手动固定**优先于规则匹配**（见 `groupOf`），用来兜住规则覆盖不到的长尾。
 * @returns 是否真的变更 —— 同值重复写入返回 false，省掉一次 saveSettings 与整屏重渲染。
 */
export async function setPinnedGroup(
	plugin: VaultChangelog,
	path: string,
	gid: string | null,
): Promise<boolean> {
	const pin = { ...(plugin.settings.pinnedGroups ?? {}) };
	const before = pin[path];
	if (gid) pin[path] = gid;
	else delete pin[path];
	if (before === pin[path]) return false;
	plugin.settings.pinnedGroups = pin;
	await plugin.saveSettings();
	return true;
}

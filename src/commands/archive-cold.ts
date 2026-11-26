import { App, normalizePath, TFile } from "obsidian";
import { applyOrganize, type OrganizePlan, type OrganizeRecord } from "./auto-organize";

/**
 * 把冷文件移进归档区。
 *
 * 不复用 capture-triage 的 archiveFile() —— 那个语义是「按分类规则把收件箱文件归位」，
 * 对冷文件会原地不动。这里直接构造一个最小 OrganizePlan，底层仍走 applyOrganize，
 * 因此自动继承它已经做对的三件事：目标存在时绝不覆盖、写 audit-log 与编年史、
 * 返回可整体撤销的 OrganizeRecord。
 */
export async function archiveToColdStorage(
	app: App,
	file: TFile,
	folder: string,
	label = "冷文件归档",
): Promise<OrganizeRecord> {
	const dir = normalizePath((folder || "").trim() || "归档");
	const to = `${dir}/${file.name}`;
	const already = await app.vault.adapter.exists(dir);
	const plan: OrganizePlan = {
		steps: [{ kind: "move", from: file.path, to, isFile: true }],
		createFolders: already ? [] : [dir],
		classifySkipped: [],
		numberingSkipped: [],
		badRules: [],
		stats: { moved: 1, renamed: 0, toCreate: already ? 0 : 1 },
	};
	return applyOrganize(app, plan, label);
}

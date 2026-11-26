/**
 * 跨插件护栏：「超级大纲」自动维护的收藏备份快照识别（2026-10-15）。
 *
 * 这类文件 frontmatter 带 `outline-bookmark-backup: true`（约定见
 * `obsidian 大纲/大纲重复检测/src/backup-md.ts` 的 BACKUP_FILE_MARKER）。
 * 它写在库根、每次收藏变化都会被重写；本插件多处需据此**跳过**，免得把它当"新笔记/新大纲"处理：
 *   - 捕获箱自动分流若搬走它 → 诱发"重建→再搬→-N 副本"死循环（实测生成数百个副本，2026-10-15 修）；
 *   - 大纲收录若收它 → 反复弹框。
 * 立场与超级大纲自身一致（它也在重复标题 / 链接健康度扫描里跳过这些文件）。
 */
import type { App, TFile } from "obsidian";

/** frontmatter 标记键（跨插件约定）。 */
export const AUTO_BACKUP_MARKER = "outline-bookmark-backup";

/** 是否是收藏备份快照：先读元数据缓存，未就绪（新建瞬间）则读正文头部兜底。 */
export async function isAutoBackupFile(app: App, file: TFile): Promise<boolean> {
	const fm = app.metadataCache?.getFileCache?.(file)?.frontmatter as Record<string, unknown> | undefined;
	const v = fm?.[AUTO_BACKUP_MARKER];
	if (v === true || v === "true") return true;
	if (fm) return false; // 缓存已解析但无该标记 → 确定不是，免读正文
	try {
		const head = (await app.vault.cachedRead(file)).slice(0, 400);
		return new RegExp(`^${AUTO_BACKUP_MARKER}\\s*:\\s*true\\s*$`, "m").test(head);
	} catch {
		return false;
	}
}

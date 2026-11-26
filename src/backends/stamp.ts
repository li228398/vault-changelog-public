import { App, normalizePath } from "obsidian";
import { fmtDay } from "../core/day-util";
import { swallow } from '../core/swallow'

// 新增文件自动可见时间戳标记。
// 受设置「新建文件时写入可见日期标记」开关控制（由调用方判断 settings.stampNewFileMarker）。
// 在正文顶部写一行可见标记，记录该文件首次被变动追踪记录的日期（"记录变动的位置"）。
// 用稳定哨兵串做幂等判断，避免重建/重试时重复打标。
// SnapshotBackend（handleCreate）与 GitBackend（stampNewFile）共用，避免逻辑漂移。
// 日期格式化与隐藏时间戳注释（<!-- vc:YYYY-MM-DD -->）共用 fmtDay（本地时区），避免两套实现漂移。

/** 当前产品名（manifest 的 name）。新增戳用它，不再硬编码旧名 Vault Changelog。 */
const VC_PRODUCT_NAME = "更好的仓库";

/** 幂等判断：正文是否已存在「📌 日期 新增」戳。与产品名/前后缀解耦，改名也不影响识别；
 *  旧戳「> 📌 2026-09-28 新增 · Vault Changelog」同样命中，不会被重复打。 */
const VC_NEW_MARKER_RE = /📌\s*\d{4}-\d{2}-\d{2}\s*新增/;

/** 生成新增戳文本：与隐藏时间戳注释共用同一日期格式化（fmtDay，本地时区 YYYY-MM-DD）。 */
export function buildNewStamp(): string {
	const date = fmtDay(Date.now());
	return `> 📌 ${date} 新增 · ${VC_PRODUCT_NAME}`;
}

/** 在正文顶部插入新增标记；若有 YAML frontmatter 则插到其结束 --- 之后，避免破坏元数据。 */
export function insertNewStamp(content: string): string {
	const mark = buildNewStamp();
	const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content);
	if (fm) {
		return content.slice(0, fm[0].length) + mark + "\n" + content.slice(fm[0].length);
	}
	const body = content.replace(/^\s+/, "");
	return body ? mark + "\n\n" + body : mark + "\n";
}

/** 若文件尚无新增时间戳标记则幂等写入（handleCreate / Git 新增打标共用）。 */
export async function stampNewFileIfNeeded(app: App, path: string): Promise<void> {
	try {
		const content = await app.vault.adapter.read(normalizePath(path));
		if (VC_NEW_MARKER_RE.test(content)) return;
		const stamped = insertNewStamp(content);
		if (stamped === content) return;
		await app.vault.adapter.write(normalizePath(path), stamped);
	} catch (e) {
	  /* 忽略读取/写入失败（如文件被锁） */
	  swallow('backends/stamp:silent', e)
	}
}

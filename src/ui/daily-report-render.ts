import { setEmojiIcon } from "./emoji-icon-map";
// 日报的「渲染 + 复制 + 存为笔记」三件套。
//
// 为什么单独一份：
//   2026-10-21 起，日报不再只出现在「变动日报」弹窗里 —— 点日历某一格打开的
//   「当日日报」面板顶部也要内联同一份内容。两处各写一遍 DOM，标题层级与文案迟早分叉。
//
// 纯渲染，不做数据读取：日报内容仍由 daily-report.ts 的规则模板生成（不经过 AI）。

import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import { reportToMarkdown, type DailyReport } from "./daily-report";
import { withFileWriteLock } from '../core/fileLock'

/** 日报笔记保存目录（vault 内）。 */
const REPORT_DIR = "变动日报";

/** 把日报渲染进 host（先清空）。标题（headline）+ 分节列表，结构与「变动日报」弹窗一致。 */
export function renderReportInto(host: HTMLElement, r: DailyReport): void {
	host.empty();
	host.createDiv({ cls: "vc-report-headline", text: r.headline });
	for (const s of r.sections) {
		const sec = host.createDiv({
			cls: "vc-report-sec" + (s.tone && s.tone !== "normal" ? ` is-${s.tone}` : ""),
		});
		const h = sec.createDiv({ cls: "vc-report-sec-head" });
		h.createSpan({ cls: "vc-report-sec-ico" }); setEmojiIcon(h.lastElementChild as HTMLElement, s.icon);
		h.createSpan({ cls: "vc-report-sec-title", text: s.title });
		const ul = sec.createEl("ul", { cls: "vc-report-list" });
		for (const line of s.lines) ul.createEl("li", { text: line });
	}
}

/** 复制为 Markdown 到剪贴板（失败只提示，不抛）。 */
export async function copyReportMarkdown(r: DailyReport): Promise<void> {
	try {
		await navigator.clipboard.writeText(reportToMarkdown(r));
		new Notice("Vault Changelog：日报已复制为 Markdown");
	} catch {
		new Notice("Vault Changelog：复制失败，请手动选择文本");
	}
}

/**
 * 存为 `变动日报/<日期> 变动日报.md`。
 * @param openAfter 保存后是否在工作区打开（「变动日报」弹窗用 true；当日面板用 false，避免把用户带走）
 * @returns 成功时返回文件，失败返回 null
 */
export async function saveReportAsNote(
	app: App,
	r: DailyReport,
	date: string,
	openAfter: boolean,
): Promise<TFile | null> {
	const md = reportToMarkdown(r);
	const dir = normalizePath(REPORT_DIR);
	try {
		const existDir = app.vault.getAbstractFileByPath(dir);
		if (!(existDir instanceof TFolder)) {
			await app.vault.createFolder(dir);
		}
		const path = normalizePath(`${dir}/${date} 变动日报.md`);
		const exist = app.vault.getAbstractFileByPath(path);
		if (exist instanceof TFile) {
			// 用 process 而非 modify：拿到文件最新内容后再写，避免并发（Dataview/其他插件）frontmatter 写入被覆盖
			// 写锁：连点两次「保存日报」时两个 process 会交错，后写的把前一个覆盖掉
			await withFileWriteLock(exist.path, () => app.vault.process(exist, () => md));
			new Notice(`Vault Changelog：已更新 ${path}`);
			if (openAfter) await app.workspace.getLeaf(true).openFile(exist);
			return exist;
		}
		const file = await app.vault.create(path, md);
		new Notice(`Vault Changelog：已保存 ${path}`);
		if (openAfter) await app.workspace.getLeaf(true).openFile(file);
		return file;
	} catch (e) {
		new Notice("Vault Changelog：保存失败 - " + (e instanceof Error ? e.message : String(e)));
		return null;
	}
}

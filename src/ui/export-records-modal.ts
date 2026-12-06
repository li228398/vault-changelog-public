// 导出记录时间线（六·三模块）：类似 git 时间线，列出最近导出记录，
// 点击某条打开详情（区间、统计、归档文件清单）。适配移动端单列。
import { App, Modal, normalizePath, Notice } from "obsidian";
import JSZip from "jszip";
import type { ExportRecord } from "./export-zip";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

/** 把导出记录的归档文件清单读出来（ZIP 或 Markdown 内容预览）。
 * @param signal 用于超时/取消（Modal 关闭或超时时中止解压，避免阻塞主线程或浪费 CPU）
 */
async function readArchiveContent(
	app: App,
	rec: ExportRecord,
	signal?: { aborted: boolean },
): Promise<{ kind: "zip" | "markdown"; entries: { name: string; words?: number }[]; raw?: string } | null> {
	const path = rec.archivePath;
	if (!path) return null;
	try {
		if (path.toLowerCase().endsWith(".zip")) {
			const buf = await app.vault.adapter.readBinary(normalizePath(path));
			if (signal?.aborted) return null;
			// 让出主线程，确保上面的 loading 提示先渲染出来，避免大 ZIP 解压时 UI 卡死无反馈
			await new Promise((r) => setTimeout(r, 0));
			const zip = await JSZip.loadAsync(buf);
			const entries: { name: string; words?: number }[] = [];
			zip.forEach((rel, file) => {
				if (file.dir) return;
				entries.push({ name: rel });
			});
			entries.sort((a, b) => a.name.localeCompare(b.name));
			return { kind: "zip", entries };
		}
		const raw = await app.vault.adapter.read(normalizePath(path));
		// Markdown：拆成章节估算条目数
		const lines = raw.split("\n").filter((l) => l.startsWith("- ["));
		const entries = lines.map((l) => ({
			name: l.replace(/^- \[[^\]]*\] `([^`]*)`[\s\S]*$/, "$1"),
		}));
		return { kind: "markdown", entries, raw };
	} catch {
		return null;
	}
}

export class ExportRecordsModal extends ModalShell {
	private closed = false;
	constructor(
		app: App,
		private records: ExportRecord[],
	) {
		super(app);
	}

	onOpen(): void {
		const contentEl = this.buildShell("导出记录", "history");
		contentEl.addClass("vc-export-records-modal");

		if (this.records.length === 0) {
			contentEl.appendChild(buildEmptyState({ icon: "archive", text: "暂无导出记录", sub: "还没有导出过归档；导出一份后这里会列出可打开的记录。" }));
			return;
		}

		const list = contentEl.createDiv({ cls: "vc-er-list" });
		for (const rec of this.records) {
		const row = list.createDiv({ cls: "vc-er-row vc-clickable" });
		const dot = row.createSpan({ cls: "vc-er-dot" });
		const main = row.createDiv({ cls: "vc-er-main" });
		const top = main.createDiv({ cls: "vc-er-top" });
		// 按 format 渲染精确中文徽章，让记录「有迹可循」（不再仅靠后缀猜测 ZIP/MD）
		const FORMAT_CN: Record<string, string> = {
			zip: "ZIP 归档",
			markdown: "Markdown",
			csv: "CSV",
			json: "JSON",
			ics: "日历 ICS",
			"html-web": "变动网页",
		};
		const fmt = rec.format ?? (rec.archivePath?.toLowerCase().endsWith(".zip") ? "zip" : "markdown");
		const kindBadge = top.createSpan({
			cls: `vc-er-kind vc-er-${fmt}`,
			text: FORMAT_CN[fmt] ?? fmt,
		});
			top.createSpan({ cls: "vc-er-range", text: `${rec.from} → ${rec.to}` });
			const sub = main.createDiv({ cls: "vc-er-sub" });
			const at = rec.at ? rec.at.slice(0, 16).replace("T", " ") : "";
			sub.createSpan({ cls: "vc-er-time", text: at });
			sub.createSpan({ cls: "vc-er-count", text: `· ${rec.count} 个文档` });
			if (rec.operator) {
				sub.createSpan({ cls: "vc-er-op", text: `· ${rec.operator}` });
			}
			if (rec.archivedMissing) {
				sub.createSpan({ cls: "vc-er-missing", text: "· 归档已清理" });
			}
			if (rec.added != null || rec.modified != null) {
				sub.createSpan({
					cls: "vc-er-stats",
					text: `· 增 ${rec.added ?? 0} / 改 ${rec.modified ?? 0}${rec.deleted ? " / 删 " + rec.deleted : ""}`,
				});
			}
			row.addEventListener("click", () => this.openDetail(rec));
		}
	}

	private async openDetail(rec: ExportRecord): Promise<void> {
		const contentEl = this.bodyEl;
		contentEl.empty();

		const header = contentEl.createDiv({ cls: "vc-er-detail-head" });
		header.createEl("h3", { text: `导出详情` });
		const back = header.createEl("button", { cls: "vc-er-back", text: "← 返回" });
		back.addEventListener("click", () => this.onOpen());

		const meta = contentEl.createDiv({ cls: "vc-er-detail-meta" });
		meta.createSpan({ text: `区间：${rec.from} → ${rec.to}` });
		meta.createSpan({ text: `时间：${rec.at ? rec.at.slice(0, 16).replace("T", " ") : ""}` });
		meta.createSpan({ text: `文档数：${rec.count}` });
		// 详情页也把增/改/删带上：列表页有、详情页没有，反而像漏了（BH-26）
		if (rec.added != null || rec.modified != null) {
			meta.createSpan({
				text: `增 ${rec.added ?? 0} / 改 ${rec.modified ?? 0}${rec.deleted ? " / 删 " + rec.deleted : ""}`,
			});
		}
		if (rec.archivePath) {
			const pathRow = meta.createDiv({ cls: "vc-er-archive" });
			pathRow.createSpan({ text: "产物：" });
			const copyPath = pathRow.createEl("code", { text: rec.archivePath });
			copyPath.addClass("vc-er-path");
			copyPath.title = "点击复制路径";
			copyPath.addEventListener("click", async () => {
				try {
					await navigator.clipboard.writeText(rec.archivePath!);
					new Notice("已复制产物路径");
				} catch {
					new Notice(rec.archivePath!);
				}
			});
		}

		// BH-26：记录里存了文件快照就直接列 —— 不解压、不等 15s 超时，归档被清理后也照样能看明细。
		// 只有旧版本记录（没有 files）才回退到下面「读归档」的路径。
		if (rec.files && rec.files.length > 0) {
			this.renderSnapshotFiles(contentEl, rec);
			return;
		}

		// 仅 ZIP / Markdown 归档可解析出内部文件清单；其余格式（CSV/JSON/ICS/网页）为单文件产物，直接打开即可
		const canListInner = rec.format === "zip" || rec.format === "markdown" || (!rec.format && rec.archivePath?.toLowerCase().endsWith(".zip"));
		if (!canListInner) {
			if (rec.archivePath) {
				const openBtn = contentEl.createEl("button", { cls: "vc-er-open vc-er-open-solo", text: "在 Obsidian 中打开产物" });
				openBtn.addEventListener("click", async () => {
					const f = this.app.vault.getAbstractFileByPath(normalizePath(rec.archivePath!));
					if (f) this.app.workspace.getLeaf(false).openFile(f as any);
					else new Notice("产物文件不存在（可能已被自动清理）");
				});
			} else {
				contentEl.appendChild(buildEmptyState({ icon: "archive", text: "本次导出无归档产物（如已写入日志，可在 _导出日志.md 查看明细）" }));
			}
			return;
		}

		contentEl.createDiv({ cls: "vc-er-loading", text: "读取归档内容…" });
		// 15s 超时保护，避免超大 ZIP 解压时无限阻塞；Modal 关闭或超时则中止
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			this.closed = true;
		}, 15000);
		const signal = { aborted: false };
		const checkAbort = setInterval(() => {
			if (this.closed) signal.aborted = true;
		}, 100);
		const content = await readArchiveContent(this.app, rec, signal);
		clearInterval(checkAbort);
		clearTimeout(timer);
		contentEl.querySelector(".vc-er-loading")?.remove();
		if (this.closed && timedOut) {
			contentEl.appendChild(buildEmptyState({ icon: "clock", text: "读取超时（归档过大），请直接在文件管理器中打开归档文件" }));
			return;
		}
		if (!content || this.closed) {
			if (!this.closed)
				contentEl.appendChild(
					buildEmptyState({
						icon: "alert-triangle",
						text: "归档文件不可读（可能已被自动清理或路径失效）",
					}),
				);
			return;
		}
		const listWrap = contentEl.createDiv({ cls: "vc-er-files" });
		for (const entry of content.entries) {
			const r = listWrap.createDiv({ cls: "vc-er-file-row" });
			r.createSpan({ cls: "vc-er-file-icon", text: content.kind === "zip" ? "📄" : "📝" });
			r.createSpan({ cls: "vc-er-file-name", text: entry.name, title: entry.name });
			if (entry.words != null) r.createSpan({ cls: "vc-er-file-words", text: `${entry.words} 字` });
		}
		if (content.entries.length === 0) {
			contentEl.appendChild(buildEmptyState({ icon: "archive", text: "归档为空" }));
		}
	}

	/** 用记录内的文件快照渲染清单（BH-26）：点击行直接打开笔记。 */
	private renderSnapshotFiles(contentEl: HTMLElement, rec: ExportRecord): void {
		const files = rec.files!;
		contentEl.createDiv({
			cls: "vc-er-snapshot-hint",
			text: `本次导出的 ${files.length} 个文件（记录快照，不需读取归档）· 点任意一行打开笔记`,
		});
		const listWrap = contentEl.createDiv({ cls: "vc-er-files" });
		for (const f of files) {
			const r = listWrap.createDiv({ cls: "vc-er-file-row vc-clickable" });
			r.createSpan({ cls: "vc-er-file-icon", text: "📄" });
			r.createSpan({ cls: "vc-er-file-name", text: f.path, title: f.path });
			if (f.versionNo != null) r.createSpan({ cls: "vc-er-file-words", text: `v${f.versionNo}` });
			r.addEventListener("click", () => {
				const af = this.app.vault.getAbstractFileByPath(f.path);
				if (!af) {
					new Notice("文件已不存在（可能已删除或改名）");
					return;
				}
				this.close();
				void this.app.workspace.getLeaf(false).openFile(af as any);
			});
		}
	}

	onClose(): void {
		this.closed = true;
		this.contentEl.empty();
		this.contentEl.removeClass("vc-export-records-modal");
	}
}

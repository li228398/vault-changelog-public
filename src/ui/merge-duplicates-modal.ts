import { App, Notice, TFile } from "obsidian";
import { diffLinesStructured, diffWords, type DiffHunk } from "../backends/diff";
import { MERGE_DIFF_MAX_LINES, countLines, estimateLineChanges } from "../backends/diff-guards";
import { mergeClusterContent, type MergeStrategy, type DuplicateCluster } from "../duplicate-detect";
import { auditLog } from "../core/audit-log";
import { ModalShell, buildSectionCard } from "./modal-shell";
import { withFileWriteLock } from '../core/fileLock'

/**
 * 合并去重 Modal：在「检测重复/相似文件」中针对某一组发起。
 * 仅 exact（内容完全一致）组允许一键合并去重；近似组禁用并提示手动处理。
 * 合并前强制展示「合并差异预览」（保留份原文 vs 合并后预览），确认后才落盘。
 * 落盘策略：保留份写回合并内容；冗余份加合并标记头部后移入回收站（可恢复，不静默删除）。
 */
export class MergeDuplicatesModal extends ModalShell {
	constructor(
		app: App,
		private cluster: DuplicateCluster,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		// P5（2026-12-05）重排：原来「保留份 / 策略」是两个原生 select（长路径在 select 里被截断成
		// 十几像素的碎片），差异预览没有图例也没有增删计数，用户看不出"这次会改动什么"。
		// 现在：三张分节卡（保留哪一份 / 怎么合 / 差异预览），保留份与策略都用单选卡片，
		// 预览带 ± 行数与图例；近似组也补了「打开全部」按钮（原来只在正文里叫用户自己去开）。
		const contentEl = this.buildShell("合并去重", "merge", { size: "lg" });
		contentEl.addClass("vc-merge-modal");

		if (!this.cluster.exact) {
			const sim = Math.round((this.cluster.similarity ?? 0) * 100);
			const secBody = buildSectionCard(contentEl, {
				title: "这组不能自动合并",
				icon: "alert-triangle",
				badge: `相似度 ${sim}%`,
			});
			secBody.createDiv({
				cls: "vc-merge-approx",
				text: "内容没有完全一致，自动合并会吃掉差异。建议先打开全部逐处比对，再手动决定保留哪一份。",
			});
			secBody.createDiv({
				cls: "vc-merge-hint",
				text: `${this.cluster.items.length} 份 · 近似重复只做提示，不做删除`,
			});

			const closeBtn = this.footEl.createEl("button", { text: "关闭" });
			closeBtn.addEventListener("click", () => this.close());
			const openAll = this.footEl.createEl("button", { cls: "mod-cta", text: "打开全部" });
			openAll.addEventListener("click", () => this.openAll());
			return;
		}

		const n = this.cluster.items.length;
		contentEl.createDiv({
			cls: "vc-merge-lead",
			text: `${n} 份内容一致 · 合并后保留 1 份，其余 ${n - 1} 份加标记后移入回收站（可恢复，不静默删除）。`,
		});

		// ── 卡 1：保留哪一份 ────────────────────────────────────
		const keepBody = buildSectionCard(contentEl, {
			title: "保留哪一份",
			icon: "file-check",
			badge: `${n} 份候选`,
		});
		const keepList = keepBody.createDiv({ cls: "vc-merge-choice-list" });
		let keepPath = this.cluster.items[0].path;
		this.cluster.items.forEach((it, i) => {
			const opt = keepList.createEl("label", { cls: "vc-merge-choice" });
			const radio = opt.createEl("input", { type: "radio" });
			radio.name = "vc-merge-keep";
			radio.checked = i === 0;
			opt.toggleClass("is-on", i === 0);
			const text = opt.createDiv({ cls: "vc-merge-choice-text" });
			text.createDiv({ cls: "vc-merge-choice-path", text: it.path, title: it.path });
			const bits = [`${it.words} 字`];
			if (it.mtime) bits.push(new Date(it.mtime).toLocaleDateString());
			text.createDiv({ cls: "vc-merge-choice-meta", text: bits.join(" · ") });
			radio.addEventListener("change", () => {
				if (!radio.checked) return;
				keepPath = it.path;
				for (const el of Array.from(keepList.children)) el.removeClass("is-on");
				opt.addClass("is-on");
				void renderPreview();
			});
		});

		// ── 卡 2：怎么合 ────────────────────────────────────────
		const stratBody = buildSectionCard(contentEl, {
			title: "怎么合",
			icon: "git-merge",
			badge: "二选一",
		});
		let strategy: MergeStrategy = "merge-to-keep";
		const stratList = stratBody.createDiv({ cls: "vc-merge-choice-list" });
		const stratOpts: { key: MergeStrategy; name: string; desc: string }[] = [
			{ key: "merge-to-keep", name: "合并到保留份", desc: "保留份 + 其余几份里不重复的内容，差异行会补进保留份" },
			{ key: "keep-only", name: "仅保留保留份", desc: "保留份内容不动，其余份原样移入回收站" },
		];
		stratOpts.forEach((o, i) => {
			const opt = stratList.createEl("label", { cls: "vc-merge-choice" });
			const radio = opt.createEl("input", { type: "radio" });
			radio.name = "vc-merge-strategy";
			radio.checked = i === 0;
			opt.toggleClass("is-on", i === 0);
			const text = opt.createDiv({ cls: "vc-merge-choice-text" });
			text.createDiv({ cls: "vc-merge-choice-path", text: o.name });
			text.createDiv({ cls: "vc-merge-choice-meta", text: o.desc });
			radio.addEventListener("change", () => {
				if (!radio.checked) return;
				strategy = o.key;
				for (const el of Array.from(stratList.children)) el.removeClass("is-on");
				opt.addClass("is-on");
				void renderPreview();
			});
		});

		// ── 卡 3：合并差异预览 ──────────────────────────────────
		const previewCard = buildSectionCard(contentEl, {
			title: "合并差异预览",
			icon: "diff",
			badge: "以保留份为基准",
		});
		const legend = previewCard.createDiv({ cls: "vc-merge-legend" });
		legend.createSpan({ cls: "vc-merge-legend-item is-add", text: "＋ 会补进保留份" });
		legend.createSpan({ cls: "vc-merge-legend-item is-del", text: "－ 只存在于原来某份" });
		const diffStat = legend.createSpan({ cls: "vc-merge-diffstat" });
		const preview = previewCard.createDiv({ cls: "vc-merge-preview" });

		const renderPreview = async () => {
			const merged = await this.buildMerged(keepPath, strategy);
			const keepContent = await this.readSafe(keepPath);
			preview.empty();
			diffStat.setText("");
			if (strategy === "keep-only") {
				preview.createDiv({
					cls: "vc-merge-keeponly-note vc-muted",
					text: "仅保留选中份，其余将移入回收站，保留份内容不变。",
				});
				return;
			}
			// E-2b（2026-12-06）：两篇长笔记合并就是双重长文本比对，这里此前没有守卫。
			// 超过 MERGE_DIFF_MAX_LINES 就不跑逐行 diff，只给 O(n+m) 的增删行数概览 ——
			// 预览是「看个大概」，真正写盘走的是 buildMerged，不受影响。
			const mergeLines = countLines(keepContent) + countLines(merged);
			if (mergeLines > MERGE_DIFF_MAX_LINES) {
				const est = estimateLineChanges(keepContent, merged);
				diffStat.setText(`≈ ＋${est.addedLines} 行　≈ －${est.removedLines} 行`);
				preview.createDiv({
					cls: "vc-merge-keeponly-note vc-muted",
					text: `内容过长（两份合计 ${mergeLines} 行），仅显示增删行数概览；合并结果不受影响。`,
				});
				return;
			}
			const hunks = diffLinesStructured(keepContent, merged);
			let add = 0;
			let del = 0;
			for (const h of hunks) {
				if (h.type === "equal") continue;
				if (h.new) add += (h.new.match(/\n/g) ?? []).length + 1;
				if (h.old) del += (h.old.match(/\n/g) ?? []).length + 1;
			}
			diffStat.setText(add === 0 && del === 0 ? "无差异" : `＋${add} 行　－${del} 行`);
			preview.appendChild(this.renderDiff(hunks));
		};

		await renderPreview();

		// 操作按钮（底部操作栏）
		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const confirm = this.footEl.createEl("button", { cls: "mod-cta", text: "确认合并去重" });
		confirm.addEventListener("click", async () => {
			confirm.disabled = true;
			const allPaths = this.cluster.items.map((i) => i.path);
			try {
				await this.doMerge(keepPath, strategy);
				// 审计闭环：本操作会覆盖保留份、并把其余份移入回收站（可恢复，但必须留痕）
				auditLog.record({
					op: "merge-dedupe",
					files: allPaths,
					ok: true,
					detail: `保留 ${keepPath}；策略「${
						strategy === "keep-only" ? "仅保留保留份" : "合并到保留份"
					}」；其余 ${Math.max(0, allPaths.length - 1)} 份已移入回收站`,
				});
				new Notice("更好的仓库：已合并去重，冗余份已移入回收站");
				this.close();
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				auditLog.record({ op: "merge-dedupe", files: allPaths, ok: false, detail: msg });
				new Notice("合并失败：" + msg);
				confirm.disabled = false;
			}
		});
	}

	/** 依次打开组内所有现存文件（近似组「手动比对」的入口）。 */
	private openAll(): void {
		for (const it of this.cluster.items) {
			if (it.ghost) continue;
			const dest = this.app.metadataCache.getFirstLinkpathDest(it.path.replace(/\.md$/, ""), "");
			if (dest instanceof TFile) void this.app.workspace.getLeaf(false).openFile(dest);
		}
		this.close();
	}

	/** 合并后预览内容：读取组内全部文件后调用纯函数 mergeClusterContent。 */
	private async buildMerged(keepPath: string, strategy: MergeStrategy): Promise<string> {
		const contents: Record<string, string> = {};
		for (const it of this.cluster.items) {
			contents[it.path] = await this.readSafe(it.path);
		}
		const paths = this.cluster.items.map((i) => i.path);
		return mergeClusterContent(contents, paths, keepPath, strategy);
	}

	private async doMerge(keepPath: string, strategy: MergeStrategy): Promise<void> {
		const merged = await this.buildMerged(keepPath, strategy);
		// 写回保留份
		const keepFile = this.app.vault.getAbstractFileByPath(keepPath);
		if (!(keepFile instanceof TFile)) throw new Error("保留份不存在：" + keepPath);
		await withFileWriteLock(keepFile.path, () => this.app.vault.process(keepFile, () => merged));

		// 冗余份加标记头部后移回收站
		for (const it of this.cluster.items) {
			if (it.path === keepPath) continue;
			const f = this.app.vault.getAbstractFileByPath(it.path);
			if (!(f instanceof TFile)) continue;
			const header = `> 📌 已合并入 ${keepPath}（内容已并入，原件保留于回收站）\n\n`;
			// 顺手修个真 bug：原来是「先 read 拿 cur，再 process 拼 header + cur」——
			// process 的回调参数才是最新内容，用外面读到的 cur 等于把窗口期内的改动丢掉。
			// 现在把拼接放进回调里，并加写锁串行。
			await withFileWriteLock(f.path, () => this.app.vault.process(f, (cur) => header + cur));
			await this.app.fileManager.trashFile(f);
		}
	}

	private renderDiff(hunks: DiffHunk[]): HTMLElement {
		const root = document.createElement("div");
		root.className = "vc-merge-diff";
		for (const h of hunks) {
			if (h.type === "equal") {
				const line = root.createDiv({ cls: "vc-diff-eq" });
				line.textContent = h.old ?? h.new ?? "";
			} else {
				const block = root.createDiv({ cls: "vc-diff-change" });
				const oldEl = block.createDiv({ cls: "vc-diff-del" });
				const newEl = block.createDiv({ cls: "vc-diff-add" });
				if (h.inline && h.inline.length) {
					this.renderInline(oldEl, h.inline, "del");
					this.renderInline(newEl, h.inline, "add");
				} else {
					if (h.old) this.renderInline(oldEl, diffWords(h.old, h.new ?? ""), "del");
					if (h.new) this.renderInline(newEl, diffWords(h.old ?? "", h.new), "add");
				}
			}
		}
		return root;
	}

	private renderInline(
		el: HTMLElement,
		words: { type: "eq" | "add" | "del"; text: string }[],
		mode: "add" | "del",
	): void {
		for (const w of words) {
			if (w.type === "eq") {
				el.createSpan({ text: w.text });
			} else if (w.type === mode) {
				el.createSpan({ cls: "vc-diff-mark", text: w.text });
			}
		}
	}

	private async readSafe(path: string): Promise<string> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return "";
		return this.app.vault.read(f);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

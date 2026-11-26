/**
 * S4「格式归一」：扫描 → 逐条预览 → 勾选 → 应用 → 整批撤销。
 *
 * 默认只勾高置信的层级归一；低置信的章节升级要你自己在预览里勾。
 * 「缺作者竖杠 / 占位书名」只显示数字、不提案 —— 作者来源不可靠，不猜就不写。
 */
import { App, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import {
	planNormalize,
	applyNormalize,
	type NormalizeChange,
} from "../core/format-normalize";
import {
	NormalizeTransactionStore,
	withCaptureFrozen,
	type NormalizeFileSnapshot,
	type NormalizeEventPatch,
} from "../core/normalize-transaction";

interface DocPlan {
	path: string;
	text: string;
	changes: NormalizeChange[];
}

function mk(tag: "div" | "span" | "p" | "h2" | "small", cls?: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

function key(path: string, line: number): string {
	return `${path}\u0000${line}`;
}

export class FormatNormalizeModal extends ModalShell {
	private docs: DocPlan[] = [];
	private selected = new Set<string>();
	private body!: HTMLElement;
	private applyBtn!: HTMLButtonElement;

	constructor(app: App, private plugin: VaultChangelog) {
		super(app);
	}

	onOpen(): void {
		const c = this.buildShell("格式归一（先预览）", "wrench");
		c.appendChild(mk("p", "vc-nrm-intro",
			"把书名标题归到 H2、章节归到 H3。只改标题前的 # 数量；标题文字、日期、frontmatter、代码块一律不动。作者竖杠不自动补（猜不出来）。"));
		this.body = mk("div", "vc-nrm-body");
		c.appendChild(this.body);
		this.applyBtn = document.createElement("button");
		this.applyBtn.className = "mod-cta";
		this.applyBtn.textContent = "应用修复";
		this.applyBtn.addEventListener("click", () => void this.apply());
		this.footEl.appendChild(this.applyBtn);
		this.footEl.appendChild(mk("span", "", ""));
		const cancel = document.createElement("button");
		cancel.className = "vc-nrm-btn";
		cancel.textContent = "取消";
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);
		this.body.appendChild(mk("p", "vc-nrm-empty", "正在扫描全库…"));
		void this.scan();
	}

	private async scan(): Promise<void> {
		try {
			const files = this.app.vault.getMarkdownFiles().slice(0, 3000);
			for (const f of files) {
				let text = "";
				try { text = await this.app.vault.cachedRead(f); } catch { continue; }
				if (!text.includes("《")) continue;
				const p = planNormalize(text.split(/\r?\n/));
				// 只收「确实有书名标题」的聚合文件（A/B/C/E），单书文件 D 不进范围
				if (!p.stats.bookTitles || !p.changes.length) continue;
				this.docs.push({ path: f.path, text, changes: p.changes });
				for (const ch of p.changes) {
					if (ch.confidence === "high") this.selected.add(key(f.path, ch.line));
				}
			}
			this.render();
		} catch (e) {
			this.body.replaceChildren(mk("p", "vc-nrm-empty",
				`扫描失败：${e instanceof Error ? e.message : String(e)}`));
		}
	}

	private setChecked(path: string, line: number, on: boolean): void {
		const k = key(path, line);
		if (on) this.selected.add(k);
		else this.selected.delete(k);
		this.applyBtn.textContent = `应用修复 (${this.selected.size} 处)`;
	}

	private changeRow(d: DocPlan, ch: NormalizeChange): HTMLElement {
		const row = mk("div", "vc-nrm-row");
		const box = document.createElement("input");
		box.type = "checkbox";
		box.checked = this.selected.has(key(d.path, ch.line));
		box.setAttribute("aria-label", `是否应用第 ${ch.line + 1} 行`);
		box.addEventListener("change", () => this.setChecked(d.path, ch.line, box.checked));
		row.appendChild(box);
		const main = mk("div", "vc-nrm-row-main");
		main.appendChild(mk("span", "vc-nrm-before", ch.before.trim()));
		main.appendChild(mk("span", "vc-nrm-arrow", "→"));
		main.appendChild(mk("span", "vc-nrm-after", ch.after.trim()));
		main.appendChild(mk("small", "vc-nrm-reason", `${ch.reason} · 第 ${ch.line + 1} 行`));
		row.appendChild(main);
		return row;
	}

	private render(): void {
		this.body.replaceChildren();
		const high = this.docs.flatMap((d) => d.changes.filter((c) => c.confidence === "high").map((c) => ({ d, c })));
		const low = this.docs.flatMap((d) => d.changes.filter((c) => c.confidence === "low").map((c) => ({ d, c })));
		const missing = this.docs.reduce((n, d) => n + d.changes.filter((c) => c.kind === "level" && !c.before.includes("|")).length, 0);

		const stats = mk("div", "vc-nrm-stats");
		stats.appendChild(mk("span", "vc-stat", `${this.docs.length} 篇`));
		stats.appendChild(mk("span", "vc-stat", `高置信 ${high.length} 处（默认勾）`));
		stats.appendChild(mk("span", "vc-stat", `低置信 ${low.length} 处（默认不勾）`));
		stats.appendChild(mk("span", "vc-stat", `缺作者竖杠 ${missing} 处（只提示不改）`));
		this.body.appendChild(stats);

		const card = (title: string, hint: string, rows: Array<{ d: DocPlan; c: NormalizeChange }>): void => {
			const box = mk("div", "vc-card vc-nrm-card");
			box.appendChild(mk("h2", "vc-nrm-title", title));
			box.appendChild(mk("p", "vc-nrm-hint", hint));
			if (!rows.length) {
				box.appendChild(mk("p", "vc-nrm-empty", "没有这类改动。"));
			}
			for (const r of rows.slice(0, 8)) box.appendChild(this.changeRow(r.d, r.c));
			if (rows.length > 8) {
				box.appendChild(mk("small", "vc-nrm-more", `还有 ${rows.length - 8} 处，应用时会一起处理（按上面的勾选口径）。`));
			}
			this.body.appendChild(box);
		};
		card("高置信 · 层级归一", "只改 # 数量，标题文本不变；这类默认全勾，可逐条取消。", high);
		card("低置信 · 疑似章节", "纯文本行可能是章节，也可能是正文；默认不勾，要改请自己勾。", low);
		this.applyBtn.textContent = `应用修复 (${this.selected.size} 处)`;
		this.applyBtn.disabled = this.selected.size === 0;
	}

	private async syncEventLevels(
		path: string,
		changes: NormalizeChange[],
		selected: Set<number>,
	): Promise<NormalizeEventPatch[]> {
		const levelChanges = changes
			.filter((c) => c.kind === "level" && selected.has(c.line))
			.map((c) => ({
				title: c.before.replace(/^[ \t]{0,3}#{1,6}[ \t]+/, "").trim(),
				from: /^[ \t]{0,3}(#{1,6})[ \t]+/.exec(c.before)?.[1].length ?? 0,
			}));
		if (!levelChanges.length) return [];
		const events = await this.plugin.events.load();
		const patches: Array<{ id: string; patch: { level?: number } }> = [];
		const out: NormalizeEventPatch[] = [];
		for (const e of events) {
			if (!(e.paths ?? []).includes(path)) continue;
			const hit = levelChanges.find((c) => c.title === (e.note ?? "").trim());
			if (!hit || e.level !== hit.from) continue;
			patches.push({ id: e.id, patch: { level: 2 } });
			out.push({ id: e.id, levelBefore: e.level, levelAfter: 2 });
		}
		if (patches.length) await this.plugin.events.updateMany(patches);
		return out;
	}

	private async apply(): Promise<void> {
		if (!this.selected.size) {
			new Notice("没有勾中任何改动");
			return;
		}
		const ok = await confirmAction(this.app,
			`即将改这批文档的正文，共 ${this.selected.size} 处。\n\n` +
			"只改标题前的 # 数量与你勾中的章节行；标题文本、日期、frontmatter、代码块一律不动。\n" +
			"写入期间冻结自动收录（异常也会自动恢复），每篇留快照，可用「撤销上次格式归一」整批回退。",
			{ title: "确认格式归一", confirmText: "应用修复", cancelText: "再看看" });
		if (!ok) return;

		const snapshots: NormalizeFileSnapshot[] = [];
		const eventPatches: NormalizeEventPatch[] = [];
		let skipped = 0;
		const captureEnabledBefore = this.plugin.settings.outlineCaptureEnabled;
		try {
			// 2026-11-20 审计 S4：先只读收集 + 落事务，再写正文；
			// 旧实现先 modify 再 save，中途失败就没有回滚依据。
			const pending: Array<{
				path: string; before: string; after: string; file: TFile;
				changes: Parameters<typeof applyNormalize>[1]; sel: Set<number>;
			}> = [];
			await withCaptureFrozen(this.plugin.settings, async () => {
				for (const d of this.docs) {
					const sel = new Set<number>();
					for (const c of d.changes) {
						if (this.selected.has(key(d.path, c.line))) sel.add(c.line);
					}
					if (!sel.size) continue;
					const after = applyNormalize(d.text, d.changes, sel);
					if (after === d.text) continue;
					const f = this.app.vault.getAbstractFileByPath(d.path);
					if (!(f instanceof TFile)) { skipped++; continue; }
					const now = await this.app.vault.read(f);
					if (now !== d.text) { skipped++; continue; }
					pending.push({ path: d.path, before: d.text, after, file: f, changes: d.changes, sel });
					snapshots.push({ path: d.path, before: d.text, after });
				}
			});

			const store = new NormalizeTransactionStore(
				this.app.vault.adapter,
				this.plugin.settings.storageDir,
			);
			const txId = `nrm-${Date.now()}`;
			const txAt = Date.now();
			// 第一版事务：正文还没动，回滚依据已落盘（eventPatches 稍后补齐）
			if (snapshots.length) {
				await store.save({ id: txId, at: txAt, files: snapshots, eventPatches: [], captureEnabledBefore });
			}
			for (const p of pending) {
				await this.app.vault.modify(p.file, p.after);
				eventPatches.push(...await this.syncEventLevels(p.path, p.changes, p.sel));
			}
			if (snapshots.length && eventPatches.length) {
				await store.save({ id: txId, at: txAt, files: snapshots, eventPatches, captureEnabledBefore });
			}
			new Notice(
				`已归一 ${snapshots.length} 篇 / ${eventPatches.length} 条层级同步` +
				(skipped ? `；跳过 ${skipped} 篇（文件已变或不存在）` : "") +
				"。可用「撤销上次格式归一」整批回退。", 8000);
			this.close();
		} catch (e) {
			new Notice(`归一失败：${e instanceof Error ? e.message : String(e)}`, 8000);
		}
	}
}

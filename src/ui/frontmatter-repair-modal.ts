// Frontmatter 体检与修复（模态）：先扫描 → 预览 → 备份并修复。
//
// 安全策略：扫描只读；修复必须**再点一次确认**；修复前把「原块 / 新块」全部写进
// 导出目录下的 JSON 备份，随时可对照还原。
import { App, Modal, Notice, TFile, normalizePath } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import {
	repairFrontmatterText,
	scanFrontmatterIssues,
	type FmDateFormat,
	type FmScanItem,
} from "../core/frontmatter-repair";

const FMTS: Array<[FmDateFormat, string]> = [
	["datetime", "2024-04-22 10:37:52（日期 + 时间）"],
	["date", "2024-04-22（仅日期）"],
	["iso", "2024-04-22T10:37:52（ISO）"],
];

/** 预览列表最多渲染多少条（修复本身不限量）。 */
const PREVIEW_MAX = 200;

export class FrontmatterRepairModal extends ModalShell {
	private plugin: VaultChangelog;
	private fmt: FmDateFormat = "datetime";
	private items: FmScanItem[] = [];
	private scanning = false;
	private armed = false;
	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;
	private runBtn!: HTMLButtonElement;

	constructor(app: App, plugin: VaultChangelog) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		// P3（2026-12-05）：裸 Modal 收进外壳；修复按钮仍留在底栏，附带备份说明
		const contentEl = this.buildShell("Frontmatter 体检与修复", "file-warning", { size: "lg" });
		contentEl.addClass("vc-fmfix");
		contentEl.createEl("p", {
			cls: "vc-fmfix-desc",
			text:
				"把被误写成「本地化长日期」的属性值还原为 Obsidian 能解析的格式（如 YYYY-MM-DD HH:mm:ss），" +
				"并删掉多余的 {} 根节点行——它会让整块 frontmatter 变成非法 YAML，" +
				"导致阅读状态、阅读进度、计划日期等「书架」数据整体读不到（看起来像丢了）。" +
				"先扫描预览，确认后再修复；修复前会自动备份。",
		});

		const row = contentEl.createDiv({ cls: "vc-fmfix-row" });
		row.createSpan({ cls: "vc-fmfix-label", text: "日期写法：" });
		const sel = row.createEl("select", { cls: "dropdown vc-fmfix-fmt" });
		for (const [v, t] of FMTS) {
			const o = sel.createEl("option", { text: t });
			o.value = v;
		}
		sel.value = this.fmt;
		sel.addEventListener("change", () => {
			this.fmt = sel.value as FmDateFormat;
			this.reset();
			this.statusEl.setText("格式已切换，请重新扫描。");
		});
		const scanBtn = row.createEl("button", { text: "开始扫描", cls: "mod-cta" });
		scanBtn.addEventListener("click", () => void this.scan());

		this.statusEl = contentEl.createDiv({ cls: "vc-fmfix-status" });
		this.listEl = contentEl.createDiv({ cls: "vc-fmfix-list" });

		const foot = this.footEl;
		foot.addClass("vc-fmfix-foot");
		foot.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());
		this.runBtn = foot.createEl("button", { text: "备份并修复", cls: "mod-warning" });
		this.runBtn.disabled = true;
		this.runBtn.addEventListener("click", () => void this.runFix());
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private reset(): void {
		this.armed = false;
		this.items = [];
		this.listEl?.empty();
		if (this.runBtn) {
			this.runBtn.disabled = true;
			this.runBtn.textContent = "备份并修复";
		}
	}

	private async scan(): Promise<void> {
		if (this.scanning) return;
		this.scanning = true;
		this.reset();
		this.statusEl.setText("扫描中…");
		try {
			this.items = await scanFrontmatterIssues(this.app, this.fmt, (done, total) => {
				this.statusEl.setText(`扫描中… ${done}/${total}`);
			});
		} catch (e) {
			this.statusEl.setText(`扫描失败：${String((e as Error)?.message ?? e)}`);
			this.scanning = false;
			return;
		}
		this.scanning = false;
		const n = this.items.length;
		this.statusEl.setText(
			n ? `发现 ${n} 篇需要修复（下面列出前 ${Math.min(n, PREVIEW_MAX)} 篇）。` : "没有发现问题，属性格式都健康。",
		);
		this.renderList();
		this.runBtn.disabled = n === 0;
		this.runBtn.textContent = n ? `备份并修复 ${n} 篇` : "备份并修复";
	}

	private renderList(): void {
		this.listEl.empty();
		for (const it of this.items.slice(0, PREVIEW_MAX)) {
			const d = this.listEl.createDiv({ cls: "vc-fmfix-item" });
			d.createDiv({ cls: "vc-fmfix-path", text: it.path });
			const bits: string[] = [];
			if (it.droppedEmptyRoot) bits.push(`删掉 ${it.droppedEmptyRoot} 个 {} 根节点行`);
			for (const x of it.dates) bits.push(`${x.key}：${x.from} → ${x.to}`);
			d.createDiv({ cls: "vc-fmfix-detail", text: bits.join("　·　") || "格式规范化" });
		}
		if (this.items.length > PREVIEW_MAX) {
			this.listEl.createDiv({
				cls: "vc-fmfix-more",
				text: `…… 其余 ${this.items.length - PREVIEW_MAX} 篇未列出（修复会全部处理）`,
			});
		}
	}

	private async runFix(): Promise<void> {
		if (!this.items.length) return;
		if (!this.armed) {
			this.armed = true;
			this.runBtn.textContent = `再点一次确认修复 ${this.items.length} 篇`;
			this.statusEl.setText("修复会直接改写这些笔记的 frontmatter；原值已随备份保存。确认无误请再点一次。");
			return;
		}
		this.runBtn.disabled = true;
		this.statusEl.setText("修复中…");
		const rows: Array<{ path: string; before: string; after: string }> = [];
		let ok = 0;
		let fail = 0;
		for (const it of this.items) {
			const file = this.app.vault.getAbstractFileByPath(it.path);
			if (!(file instanceof TFile)) {
				fail++;
				continue;
			}
			try {
				const raw = await this.app.vault.read(file);
				const fix = repairFrontmatterText(raw, this.fmt);
				if (!fix.changed) {
					ok++;
					continue;
				}
				rows.push({ path: it.path, before: it.before, after: it.after });
				await this.app.vault.modify(file, fix.next);
				ok++;
			} catch {
				fail++;
			}
		}
		const at = new Date();
		const bak = await this.writeBackup(rows, at).catch(() => "");
		this.statusEl.setText(
			`修复完成：成功 ${ok} 篇${fail ? `，失败 ${fail} 篇` : ""}。` +
				(bak ? `备份：${bak}` : "（备份写入失败，请检查导出目录是否可写）"),
		);
		new Notice(`Frontmatter 修复完成：${ok} 篇${fastSuffix(fail)}${bak ? "，已备份" : ""}`);
		this.runBtn.textContent = "已完成";
		this.armed = false;
	}

	private async writeBackup(
		rows: Array<{ path: string; before: string; after: string }>,
		at: Date,
	): Promise<string> {
		const dir = String(this.plugin.settings.exportDir || "仓库变动导出").replace(/\/+$/, "");
		await this.ensureDir(dir);
		const ts =
			`${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}` +
			`-${p2(at.getHours())}${p2(at.getMinutes())}${p2(at.getSeconds())}`;
		const path = normalizePath(`${dir}/frontmatter修复备份-${ts}.json`);
		await this.app.vault.adapter.write(
			path,
			JSON.stringify({ at: at.toISOString(), format: this.fmt, count: rows.length, rows }, null, 2),
		);
		return path;
	}

	private async ensureDir(dir: string): Promise<void> {
		const parts = normalizePath(dir).split("/").filter(Boolean);
		let cur = "";
		for (const p of parts) {
			cur = cur ? `${cur}/${p}` : p;
			if (!(await this.app.vault.adapter.exists(cur))) await this.app.vault.adapter.mkdir(cur);
		}
	}
}

const p2 = (n: number) => String(n).padStart(2, "0");
const fastSuffix = (fail: number) => (fail ? `，失败 ${fail} 篇` : "");

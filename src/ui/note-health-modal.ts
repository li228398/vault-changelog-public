// 笔记体检（模态）：一处扫描「元数据损坏 + 文本格式乱」并修复。
//
// 两大部分：
//   · 元数据：本地化长日期值规范化、删除让整块 frontmatter 变非法 YAML 的 `{}` 根节点行。
//   · 文本格式：PDF 复制带来的 CJK 空格 / 全角空格 / 零宽字符（安全档）；段落内异常断行（谨慎档）。
//
// 安全策略：扫描只读；写入前把「原文」全部写进导出目录下的 JSON 备份，随时可还原。
// 提供两种修复方式：
//   · 一键修复——批量处理全部（需再点一次确认）；
//   · 逐条修复——每篇一条，附前后对照，逐个点「修复此篇」，可控性最高。
import { App, Notice, TFile, normalizePath } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell, buildSectionCard } from "./modal-shell";
import {
	repairFrontmatterText,
	scanFrontmatterIssues,
	type FmDateFormat,
	type FmScanItem,
} from "../core/frontmatter-repair";
import {
	normalizeFormatText,
	scanFormatIssues,
	totalFormatChanges,
	type FormatOptions,
	type FormatScanItem,
} from "../core/text-normalize";
import { auditLog } from "../core/audit-log";

const FMTS: Array<[FmDateFormat, string]> = [
	["datetime", "2024-04-22 10:37:52（日期 + 时间）"],
	["date", "2024-04-22（仅日期）"],
	["iso", "2024-04-22T10:37:52（ISO）"],
];

/** 预览列表最多渲染多少条（修复本身不限量）。 */
const PREVIEW_MAX = 200;

interface HealthItem {
	path: string;
	meta: FmScanItem | null;
	fmt: FormatScanItem | null;
	fixed: boolean;
}

interface FmtRules {
	cjkSpace: boolean;
	fullWidthSpace: boolean;
	zeroWidth: boolean;
	mergeBreaks: boolean;
	collapseSpaces: boolean;
}

export class NoteHealthModal extends ModalShell {
	private plugin: VaultChangelog;
	private includeMeta = true;
	/** 扫描范围：全库 / 当前笔记。 */
	private scanScope: "all" | "current" = "all";
	private fmt: FmDateFormat = "datetime";
	private rules: FmtRules = {
		cjkSpace: true,
		fullWidthSpace: true,
		zeroWidth: true,
		mergeBreaks: false,
		collapseSpaces: true,
	};

	private scanning = false;
	private busy = false;
	private armedAll = false;
	private eachMode = false;
	private items: HealthItem[] = [];
	private backups: Array<{ path: string; before: string; after: string }> = [];

	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;
	private batchBtn!: HTMLButtonElement;
	private eachBtn!: HTMLButtonElement;

	constructor(app: App, plugin: VaultChangelog) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		// P6（2026-12-05）收进外壳：原来是一个裸 Modal，标题 + 一大段说明 + 七行勾选 + 状态 + 列表 +
		// 三个按钮全平铺，扫一眼看不出"先做什么、做完看哪里"。现在拆成两张分节卡：
		// 「扫描什么」（范围 + 规则 + 开始扫描）/「体检结果」（状态行 + 列表），修复类按钮进底栏。
		const body = this.buildShell("笔记体检", "stethoscope", { size: "lg" });
		body.addClass("vc-nh");

		body.createDiv({
			cls: "vc-nh-desc",
			text:
				"一处修两类问题：元数据（本地化长日期、会让 frontmatter 变非法 YAML 的 {} 根节点）" +
				"与文本格式（CJK 空格、全角空格、零宽字符）。扫描只读，写入前自动备份原文。",
		});

		// ── 卡 1：扫描什么 ──────────────────────────────────────
		const scanBody = buildSectionCard(body, {
			title: "扫描什么",
			icon: "list-checks",
			badge: "可多选",
		});

		const scopeChips = scanBody.createDiv({ cls: "vc-nh-chips" });
		const mkScope = (v: "all" | "current", label: string): void => {
			const lab = scopeChips.createEl("label", { cls: "vc-nh-chip" });
			const inp = lab.createEl("input", { type: "radio" });
			inp.name = "vc-nh-scope";
			inp.checked = this.scanScope === v;
			lab.toggleClass("is-on", inp.checked);
			inp.addEventListener("change", () => {
				if (!inp.checked) return;
				this.scanScope = v;
				for (const el of Array.from(scopeChips.children)) el.removeClass("is-on");
				lab.addClass("is-on");
				this.reset();
			});
			lab.createSpan({ text: label });
		};
		mkScope("all", "全库");
		mkScope("current", "当前笔记");

		const metaGroup = scanBody.createDiv({ cls: "vc-nh-group" });
		metaGroup.createDiv({ cls: "vc-nh-group-title", text: "元数据" });
		this.chk(metaGroup, "本地化日期 / 空 {} 根节点", this.includeMeta, (v) => {
			this.includeMeta = v;
			this.reset();
		});
		const dateRow = metaGroup.createEl("label", { cls: "vc-nh-opt vc-nh-opt-sub" });
		dateRow.createSpan({ text: "日期写成：" });
		const sel = dateRow.createEl("select", { cls: "dropdown vc-nh-fmt" });
		for (const [v, t] of FMTS) {
			const o = sel.createEl("option", { text: t });
			o.value = v;
		}
		sel.value = this.fmt;
		sel.addEventListener("change", () => {
			this.fmt = sel.value as FmDateFormat;
			this.reset();
			this.setStatus("日期写法已切换，请重新扫描。");
		});

		const safeGroup = scanBody.createDiv({ cls: "vc-nh-group" });
		safeGroup.createDiv({ cls: "vc-nh-group-title", text: "格式 · 安全档（改了也不会动语义）" });
		this.chk(safeGroup, "CJK 之间多余空格", this.rules.cjkSpace, (v) => {
			this.rules.cjkSpace = v;
			this.reset();
		});
		this.chk(safeGroup, "全角空格 U+3000", this.rules.fullWidthSpace, (v) => {
			this.rules.fullWidthSpace = v;
			this.reset();
		});
		this.chk(safeGroup, "零宽字符 / BOM / 不换行空格", this.rules.zeroWidth, (v) => {
			this.rules.zeroWidth = v;
			this.reset();
		});
		this.chk(safeGroup, "行内连续空格压成一个", this.rules.collapseSpaces, (v) => {
			this.rules.collapseSpaces = v;
			this.reset();
		});

		const riskGroup = scanBody.createDiv({ cls: "vc-nh-group" });
		riskGroup.createDiv({ cls: "vc-nh-group-title", text: "格式 · 谨慎档" });
		this.chk(
			riskGroup,
			"段落内异常断行合并（可能误合并小标题，建议先用「逐条修复」）",
			this.rules.mergeBreaks,
			(v) => {
				this.rules.mergeBreaks = v;
				this.reset();
			},
		);

		const scanRow = scanBody.createDiv({ cls: "vc-nh-scanrow" });
		scanRow.createSpan({ cls: "vc-nh-scan-hint", text: "扫描只读，不改任何文件。" });
		const scanBtn = scanRow.createEl("button", { text: "开始扫描", cls: "mod-cta" });
		scanBtn.addEventListener("click", () => void this.scan());

		// ── 卡 2：体检结果 ──────────────────────────────────────
		const resBody = buildSectionCard(body, {
			title: "体检结果",
			icon: "clipboard-check",
			badge: "扫描后填充",
		});
		this.statusEl = resBody.createDiv({ cls: "vc-nh-status" });
		this.listEl = resBody.createDiv({ cls: "vc-nh-list" });

		// 修复类动作（会写文件）统一进底栏，和「关闭」放一起，避免散落在正文两处
		this.batchBtn = this.footEl.createEl("button", { text: "一键修复全部", cls: "mod-warning" });
		this.batchBtn.disabled = true;
		this.batchBtn.addEventListener("click", () => void this.fixAll());
		this.eachBtn = this.footEl.createEl("button", { text: "逐条修复" });
		this.eachBtn.disabled = true;
		this.eachBtn.addEventListener("click", () => {
			this.eachMode = !this.eachMode;
			this.eachBtn.textContent = this.eachMode ? "返回总览" : "逐条修复";
			this.renderList();
		});
		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.addEventListener("click", () => this.close());

		this.setStatus("勾选要体检的内容，点「开始扫描」。");
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private chk(
		parent: HTMLElement,
		label: string,
		value: boolean,
		onChange: (v: boolean) => void,
	): void {
		const row = parent.createEl("label", { cls: "vc-nh-opt" });
		const input = row.createEl("input", { type: "checkbox" });
		input.checked = value;
		input.addEventListener("change", () => onChange(input.checked));
		row.createSpan({ text: label });
	}

	private setStatus(text: string): void {
		if (this.statusEl) this.statusEl.setText(text);
	}

	private reset(): void {
		this.armedAll = false;
		this.items = [];
		this.backups = [];
		this.listEl?.empty();
		if (this.batchBtn) {
			this.batchBtn.disabled = true;
			this.batchBtn.textContent = "一键修复全部";
		}
		if (this.eachBtn) this.eachBtn.disabled = true;
	}

	private buildFmtOpts(): FormatOptions {
		return {
			cjkSpace: this.rules.cjkSpace,
			fullWidthSpace: this.rules.fullWidthSpace,
			zeroWidth: this.rules.zeroWidth,
			mergeBreaks: this.rules.mergeBreaks,
			collapseSpaces: this.rules.collapseSpaces,
		};
	}

	private hasFormatRule(): boolean {
		return (
			this.rules.cjkSpace ||
			this.rules.fullWidthSpace ||
			this.rules.zeroWidth ||
			this.rules.mergeBreaks ||
			this.rules.collapseSpaces
		);
	}

	private async scan(): Promise<void> {
		if (this.scanning) return;
		if (!this.includeMeta && !this.hasFormatRule()) {
			this.setStatus("请至少勾选一项体检内容。");
			return;
		}
		let files: TFile[] | undefined;
		if (this.scanScope === "current") {
			const af = this.app.workspace.getActiveFile();
			if (!af) {
				this.setStatus("当前没有打开的笔记。请打开一篇笔记，或把范围切回「全库」。");
				return;
			}
			files = [af];
		}
		this.scanning = true;
		this.reset();
		this.setStatus("扫描中…");
		try {
			let metaItems: FmScanItem[] = [];
			if (this.includeMeta) {
				metaItems = await scanFrontmatterIssues(
					this.app,
					this.fmt,
					(d, t) => this.setStatus(`扫描元数据… ${d}/${t}`),
					files,
				);
			}
			let fmtItems: FormatScanItem[] = [];
			if (this.hasFormatRule()) {
				fmtItems = await scanFormatIssues(
					this.app,
					this.buildFmtOpts(),
					(d, t) => this.setStatus(`扫描格式… ${d}/${t}`),
					files,
				);
			}
			this.items = mergeItems(metaItems, fmtItems);
		} catch (e) {
			this.setStatus(`扫描失败：${String((e as Error)?.message ?? e)}`);
			this.scanning = false;
			return;
		}
		this.scanning = false;
		const n = this.items.length;
		const metaN = this.items.filter((i) => i.meta).length;
		const fmtN = this.items.filter((i) => i.fmt).length;
		const fmtTotal = this.items.reduce(
			(s, i) => s + (i.fmt ? totalFormatChanges(i.fmt.stats) : 0),
			0,
		);
		this.setStatus(
			n
				? `共 ${n} 篇需要处理：元数据 ${metaN} 篇 · 格式 ${fmtN} 篇（${fmtTotal} 处）。下面列出前 ${Math.min(n, PREVIEW_MAX)} 篇。`
				: "没有发现问题，属性与格式都健康。",
		);
		this.renderList();
		this.batchBtn.disabled = n === 0;
		this.eachBtn.disabled = n === 0;
		this.batchBtn.textContent = n ? `一键修复全部（${n} 篇）` : "一键修复全部";
	}

	private renderList(): void {
		if (!this.listEl) return;
		this.listEl.empty();
		if (!this.items.length) return;
		for (const it of this.items.slice(0, PREVIEW_MAX)) {
			const d = this.listEl.createDiv({ cls: "vc-nh-item" });
			if (it.fixed) d.addClass("is-fixed");
			const head = d.createDiv({ cls: "vc-nh-head" });
			if (it.meta) head.createSpan({ cls: "vc-nh-badge is-meta", text: "元数据" });
			if (it.fmt) head.createSpan({ cls: "vc-nh-badge is-fmt", text: "格式" });
			head.createSpan({ cls: "vc-nh-path", text: it.path });
			if (it.fixed) head.createSpan({ cls: "vc-nh-badge is-done", text: "已修复" });

			const bits: string[] = [];
			if (it.meta) {
				if (it.meta.droppedEmptyRoot) bits.push(`删 ${it.meta.droppedEmptyRoot} 个 {} 行`);
				for (const x of it.meta.dates) bits.push(`${x.key}: ${x.from} → ${x.to}`);
			}
			if (it.fmt) {
				const s = it.fmt.stats;
				const parts: string[] = [];
				if (s.cjkSpace) parts.push(`空格 ${s.cjkSpace}`);
				if (s.fullWidthSpace) parts.push(`全角空格 ${s.fullWidthSpace}`);
				if (s.zeroWidth) parts.push(`零宽 ${s.zeroWidth}`);
				if (s.mergedBreaks) parts.push(`合并断行 ${s.mergedBreaks}`);
				if (s.collapseSpaces) parts.push(`压空格 ${s.collapseSpaces}`);
				bits.push(parts.join(" · ") || "格式规范化");
			}
			d.createDiv({ cls: "vc-nh-detail", text: bits.join("　·　") });

			if (it.fmt && (it.fmt.sampleBefore || it.fmt.sampleAfter)) {
				const sample = d.createDiv({ cls: "vc-nh-sample" });
				sample.createDiv({ cls: "vc-nh-before", text: "前：" + clip(it.fmt.sampleBefore) });
				sample.createDiv({ cls: "vc-nh-after", text: "后：" + clip(it.fmt.sampleAfter) });
			}

			if (this.eachMode) {
				const act = d.createDiv({ cls: "vc-nh-act" });
				if (it.fixed) {
					act.createSpan({ cls: "vc-nh-done", text: "已修复" });
				} else {
					const btn = act.createEl("button", { text: "修复此篇", cls: "mod-cta" });
					btn.addEventListener("click", () => void this.fixOne(it, btn));
				}
			}
		}
		if (this.items.length > PREVIEW_MAX) {
			this.listEl.createDiv({
				cls: "vc-nh-more",
				text: `…… 其余 ${this.items.length - PREVIEW_MAX} 篇未列出（修复会全部处理）`,
			});
		}
	}

	private pending(): number {
		return this.items.filter((i) => !i.fixed).length;
	}

	/** 修复单篇：元数据 → 格式，写入前记录原文。返回是否真的改动了。 */
	private async applyFix(path: string): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return false;
		const raw = await this.app.vault.read(file);
		let next = raw;
		if (this.includeMeta) {
			const f = repairFrontmatterText(raw, this.fmt);
			if (f.changed) next = f.next;
		}
		const ff = normalizeFormatText(next, this.buildFmtOpts());
		if (ff.changed) next = ff.next;
		if (next === raw) return false;
		this.backups.push({ path, before: raw, after: next });
		await this.app.vault.modify(file, next);
		return true;
	}

	private async fixOne(it: HealthItem, btn: HTMLButtonElement): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		btn.disabled = true;
		try {
			await this.applyFix(it.path);
			it.fixed = true;
			this.renderList();
			this.setStatus(`已修复 ${it.path}。剩余 ${this.pending()} 篇。`);
			await this.writeBackup().catch(() => "");
		} catch (e) {
			this.setStatus(`修复 ${it.path} 失败：${String((e as Error)?.message ?? e)}`);
			btn.disabled = false;
		} finally {
			this.busy = false;
		}
	}

	private async fixAll(): Promise<void> {
		if (!this.items.length || this.busy) return;
		if (!this.armedAll) {
			this.armedAll = true;
			this.batchBtn.textContent = `再点一次确认修复 ${this.pending()} 篇`;
			this.setStatus("修复会直接改写这些笔记；原文将随备份保存。确认无误请再点一次。");
			return;
		}
		this.armedAll = false;
		this.busy = true;
		this.batchBtn.disabled = true;
		const total = this.items.length;
		let ok = 0;
		let fail = 0;
		for (let i = 0; i < this.items.length; i++) {
			const it = this.items[i];
			if (it.fixed) {
				ok++;
				continue;
			}
			try {
				await this.applyFix(it.path);
				it.fixed = true;
				ok++;
			} catch {
				fail++;
			}
			if (i % 20 === 0) this.setStatus(`修复中… ${i + 1}/${total}`);
		}
		const bak = await this.writeBackup().catch(() => "");
		this.setStatus(
			`修复完成：成功 ${ok} 篇${fail ? `，失败 ${fail} 篇` : ""}。` +
				(bak ? `备份：${bak}` : "（备份写入失败，请检查导出目录是否可写）"),
		);
		new Notice(`笔记体检完成：${ok} 篇${fail ? `，失败 ${fail} 篇` : ""}${bak ? "，已备份" : ""}`);
		auditLog.record({
			op: "note-health",
			files: this.backups.map((b) => b.path),
			ok: fail === 0,
			backupDir: bak || undefined,
			detail: `元数据+格式修复，成功 ${ok} 篇${fail ? `，失败 ${fail} 篇` : ""}`,
		});
		this.renderList();
		this.batchBtn.disabled = false;
		this.batchBtn.textContent = "已完成";
		this.batchBtn.disabled = true;
		this.busy = false;
	}

	/** 把「原文 / 新文」全部写入导出目录下的 JSON 备份。 */
	private async writeBackup(): Promise<string> {
		if (!this.backups.length) return "";
		const dir = String(this.plugin.settings.exportDir || "仓库变动导出").replace(/\/+$/, "");
		await this.ensureDir(dir);
		const at = new Date();
		const ts =
			`${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}` +
			`-${p2(at.getHours())}${p2(at.getMinutes())}${p2(at.getSeconds())}`;
		const path = normalizePath(`${dir}/笔记体检备份-${ts}.json`);
		await this.app.vault.adapter.write(
			path,
			JSON.stringify(
				{
					at: at.toISOString(),
					dateFormat: this.fmt,
					rules: this.rules,
					count: this.backups.length,
					rows: this.backups,
				},
				null,
				2,
			),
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

function mergeItems(meta: FmScanItem[], fmt: FormatScanItem[]): HealthItem[] {
	const map = new Map<string, HealthItem>();
	for (const m of meta) map.set(m.path, { path: m.path, meta: m, fmt: null, fixed: false });
	for (const f of fmt) {
		const it = map.get(f.path);
		if (it) it.fmt = f;
		else map.set(f.path, { path: f.path, meta: null, fmt: f, fixed: false });
	}
	return [...map.values()];
}

function clip(s: string): string {
	const t = String(s ?? "");
	return t.length > 120 ? t.slice(0, 120) + "…" : t;
}

const p2 = (n: number) => String(n).padStart(2, "0");

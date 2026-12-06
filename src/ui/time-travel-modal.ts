import {
	App,
	Component,
	Menu,
	Modal,
	Notice,
	MarkdownRenderer,
	normalizePath,
} from "obsidian";
import type { ChangeSource, ChangeStatus, VaultFileState } from "../models";
import type { SnapshotBackend } from "../backends/snapshot-backend";
import { statusSymbol } from "./components";
import { confirmAction } from "./confirm";
import { ModalShell } from "./modal-shell";
import { auditLog } from "../core/audit-log";
import { swallow } from '../core/swallow'

/**
 * 时间旅行 Modal：把整个 vault 还原/预览到历史上某一天。
 * - 只读预览（核心、零风险）：日期选择器 → 文件树 → 点文件渲染历史内容。
 * - 导出时间胶囊：把当天重建结果写入 <storageDir>/time-travel/<date>/，不碰当前库。
 * - 还原整库（高危、已防护）：只覆盖「当天已存在」文件的内容，不删除其他文件；
 *   执行前自动把当前整库导出为备份胶囊，可回退。
 */
export class TimeTravelModal extends ModalShell {
	private dateKey: string;
	private states: VaultFileState[] = [];
	private listEl!: HTMLElement;
	private previewEl!: HTMLElement;
	private dateInputEl!: HTMLInputElement;
	private progressEl!: HTMLElement;
	/** C1：列表搜索关键字与状态筛选。 */
	private filterQ = "";
	private filterStatus: "all" | ChangeStatus = "all";
	/** 承载 MarkdownRenderer 渲染出的子组件生命周期。 */
	private renderComp = new Component();

	constructor(
		app: App,
		private src: ChangeSource,
		private storageDir: string,
		private snapshot?: SnapshotBackend,
	) {
		super(app);
		const d = new Date();
		this.dateKey = dateToKey(d);
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell("时间旅行", "history");
		this.modalEl.addClass("vc-modal-wide");
		contentEl.addClass("vc-time-travel");

		// 头部：日期选择
		const head = contentEl.createDiv({ cls: "vc-tt-head" });
		const dateInput = head.createEl("input", {
			cls: "vc-tt-date",
			type: "date",
		});
		this.dateInputEl = dateInput;
		dateInput.value = this.dateKey;
		dateInput.addEventListener("change", () => {
			if (dateInput.value) {
				this.dateKey = dateInput.value;
				void this.load();
			}
		});
		const prev = head.createEl("button", { text: "◀", cls: "vc-tool-btn" });
		prev.addEventListener("click", () => {
			this.dateKey = shiftDay(this.dateKey, -1);
			dateInput.value = this.dateKey;
			void this.load();
		});
		const next = head.createEl("button", { text: "▶", cls: "vc-tool-btn" });
		next.addEventListener("click", () => {
			this.dateKey = shiftDay(this.dateKey, 1);
			dateInput.value = this.dateKey;
			void this.load();
		});

		const body = contentEl.createDiv({ cls: "vc-tt-body" });
		this.listEl = body.createDiv({ cls: "vc-tt-list" });
		this.previewEl = body.createDiv({ cls: "vc-tt-preview" });
		this.previewEl.createSpan({
			text: "选择左侧文件查看该日内容",
			cls: "vc-muted",
		});

		// C5：导出 / 还原都要遍历全库，给一条进度提示（默认隐藏）
		this.progressEl = contentEl.createDiv({ cls: "vc-tt-progress" });
		this.progressEl.style.display = "none";

		// 底部操作：导出 / 还原
		// P5b：加一个「关闭」放在最左 —— 右侧三个都是"动作"，尤其还原是高危，
		// 用户想撤出时视线不必扫过高危按钮。
		const closeBtn = document.createElement("button");
		closeBtn.className = "vc-tool-btn";
		closeBtn.textContent = "关闭";
		closeBtn.addEventListener("click", () => this.close());
		this.footEl.appendChild(closeBtn);
		const exportBtn = document.createElement("button");
		exportBtn.className = "vc-tool-btn";
		exportBtn.textContent = "导出时间胶囊";
		exportBtn.addEventListener("click", () => void this.exportCapsule());
		this.footEl.appendChild(exportBtn);
		// C4：还原是高危操作，先看清楚影响范围再决定（只读预览，不执行写操作）
		const impactBtn = document.createElement("button");
		impactBtn.className = "vc-tool-btn";
		impactBtn.textContent = "预览还原影响";
		impactBtn.addEventListener("click", () => this.previewImpact());
		this.footEl.appendChild(impactBtn);
		const restoreBtn = document.createElement("button");
		restoreBtn.className = "vc-tool-btn vc-danger";
		restoreBtn.textContent = "还原整库到此日";
		restoreBtn.addEventListener("click", () => void this.restoreVault());
		this.footEl.appendChild(restoreBtn);

		this.renderComp.load();
		await this.load();
	}

	private async load(): Promise<void> {
		this.listEl.empty();
		this.previewEl.empty();
		this.previewEl.createSpan({ text: "加载中…", cls: "vc-muted" });
		this.states = (await this.src.getVaultStateAt?.(this.dateKey))?.states ?? [];
		this.previewEl.empty();
		this.previewEl.createSpan({
			text: "选择左侧文件查看该日内容",
			cls: "vc-muted",
		});
		if (this.states.length === 0) {
			// C3：别只丢一句「无记录」，帮用户找到附近最近有记录的那天
			const tip = this.listEl.createDiv({
				cls: "vc-muted",
				text: "该日无版本记录，正在查找附近最近有记录的一天…",
			});
			const near = await this.findNearestDay();
			tip.remove();
			if (near) {
				const jump = this.listEl.createEl("button", {
					text: `跳到 ${near}`,
					cls: "vc-tool-btn",
				});
				jump.addEventListener("click", () => {
					this.dateKey = near;
					this.dateInputEl.value = near;
					void this.load();
				});
				this.listEl.createSpan({ cls: "vc-muted", text: " ← 附近最近有记录的一天" });
			} else {
				this.listEl.createSpan({ cls: "vc-muted", text: "附近两周内都没有版本记录" });
			}
			return;
		}
		this.renderList();
	}

	/** C1：列表支持按路径搜索 + 按状态筛选，并限制单次渲染条数，
	 *  避免大库一次性铺几千行把弹窗卡死。 */
	private renderList(): void {
		this.listEl.empty();
		const q = this.filterQ.trim().toLowerCase();
		const shown = this.states.filter((s) => {
			if (this.filterStatus !== "all" && s.status !== this.filterStatus) return false;
			if (q && !s.path.toLowerCase().includes(q)) return false;
			return true;
		});
		const existed = this.states.filter((s) => s.existedAtDate).length;
		const gone = this.states.length - existed;
		const rendering = Math.min(shown.length, LIST_LIMIT);
		this.listEl.createDiv({
			cls: "vc-tt-stat",
			text: `该日存在 ${existed} 个文件 · 已删/未建 ${gone} 个 · 显示 ${rendering}/${shown.length}`,
		});

		// 搜索框 + 状态筛选
		const bar = this.listEl.createDiv({ cls: "vc-tt-filter" });
		const search = bar.createEl("input", { type: "search" }) as HTMLInputElement;
		search.placeholder = "按路径搜索…";
		search.value = this.filterQ;
		search.addEventListener("input", () => {
			this.filterQ = search.value;
			this.renderList();
			// 整列表重绘会丢焦点，把光标放回搜索框
			const next = this.listEl.querySelector(
				'input[type="search"]',
			) as HTMLInputElement | null;
			next?.focus();
		});
		// 状态筛选走下拉菜单：窄屏只占一个按钮，以后要加筛选项直接往 FILTER_OPTS 里塞
		const counts = this.statusCounts();
		const curLabel =
			FILTER_OPTS.find((o) => o.key === this.filterStatus)?.label ?? "全部";
		const menuBtn = bar.createEl("button", {
			cls: "vc-tt-menu",
			text: `状态：${curLabel} ▾`,
		});
		menuBtn.setAttribute("title", "按状态筛选");
		menuBtn.onClickEvent((ev) => {
			const menu = new Menu();
			for (const o of FILTER_OPTS) {
				const n = o.key === "all" ? this.states.length : counts[o.key];
				menu.addItem((item) => {
					item.setTitle(`${o.label}（${n}）`);
					item.setChecked(this.filterStatus === o.key);
					// 该状态一个都没有就禁用，避免点进去是空列表
					if (o.key !== "all" && n === 0) item.setDisabled(true);
					item.onClick(() => {
						this.filterStatus = o.key;
						this.renderList();
					});
				});
			}
			menu.showAtMouseEvent(ev);
		});

		if (shown.length === 0) {
			this.listEl.createSpan({ cls: "vc-muted", text: "没有匹配的文件" });
			return;
		}
		for (const s of shown.slice(0, LIST_LIMIT)) {
			const row = this.listEl.createDiv({
				cls:
					"vc-tt-row is-" +
					s.status +
					(s.existedAtDate ? "" : " vc-tt-gone"),
			});
			row.createSpan({ cls: "vc-scope-sym", text: statusSymbol(s.status) });
			row.createSpan({ cls: "vc-tt-path", text: s.path });
			if (s.existedAtDate && s.hasContent === false) {
				row.createSpan({ cls: "vc-muted", text: "（内容已回收）" });
			}
			row.addEventListener("click", () => void this.preview(s, row));
		}
		if (shown.length > LIST_LIMIT) {
			this.listEl.createDiv({
				cls: "vc-muted",
				text: `还有 ${shown.length - LIST_LIMIT} 个文件未显示，请搜索或筛选缩小范围`,
			});
		}
	}

	/** 各状态的文件数：菜单里显示数量，并把「一个都没有」的项禁用。 */
	private statusCounts(): Record<ChangeStatus, number> {
		const c: Record<ChangeStatus, number> = {
			added: 0,
			modified: 0,
			deleted: 0,
			renamed: 0,
		};
		for (const s of this.states) c[s.status]++;
		return c;
	}

	/** C5：长任务进度反馈（导出 / 还原都要遍历全库，此前只在结束才弹一次 Notice）。 */
	private setProgress(text: string | null): void {
		if (!this.progressEl) return;
		if (text === null) {
			this.progressEl.style.display = "none";
			this.progressEl.empty();
			return;
		}
		this.progressEl.style.display = "";
		this.progressEl.setText(text);
	}

	/** C4：还原前先看清楚「哪些文件会被覆盖」，只读、不执行任何写操作。 */
	private previewImpact(): void {
		const all = this.states.filter((s) => s.existedAtDate && s.ref);
		const usable = all.filter((s) => s.hasContent !== false);
		if (usable.length === 0) {
			new Notice("该日无可用于还原的文件（内容可能已被自动回收）");
			return;
		}
		new RestoreImpactModal(
			this.app,
			this.dateKey,
			usable,
			all.length - usable.length,
		).open();
	}

	/** 该日无记录时，向前 / 向后交替探测最近有记录的一天（找到即停，最多 ±14 天）。 */
	private async findNearestDay(): Promise<string | null> {
		for (let d = 1; d <= 14; d++) {
			for (const key of [shiftDay(this.dateKey, -d), shiftDay(this.dateKey, d)]) {
				try {
					const st = (await this.src.getVaultStateAt?.(key))?.states ?? [];
					if (st.length > 0) return key;
				} catch (e) {
				  /* 该日不可读，继续探测下一天 */
				  swallow('ui/time-travel-modal:silent', e)
				}
			}
		}
		return null;
	}

	private async preview(s: VaultFileState, row: HTMLElement): Promise<void> {
		this.listEl
			.querySelectorAll(".vc-tt-row.selected")
			.forEach((el) => el.removeClass("selected"));
		row.addClass("selected");
		this.previewEl.empty();
		if (!s.existedAtDate) {
			this.previewEl.createSpan({
				text:
					s.status === "deleted"
						? "该日此文件状态为「已删除」"
						: "该日此文件尚未创建",
				cls: "vc-muted",
			});
			return;
		}
		if (s.hasContent === false) {
			this.previewEl.createSpan({
				text: "该版本内容已被自动回收（仅保留元数据），无法预览",
				cls: "vc-muted",
			});
			return;
		}
		try {
			const content = await this.src.getFileContent(s.ref!, s.path);
			await MarkdownRenderer.renderMarkdown(
				content,
				this.previewEl,
				s.path,
				this.renderComp,
			);
		} catch (e) {
			this.previewEl.createSpan({
				text: "预览失败：" + (e instanceof Error ? e.message : String(e)),
			});
		}
	}

	private async exportCapsule(): Promise<void> {
		const dir = `${this.storageDir}/time-travel/${this.dateKey}`;
		let count = 0;
		let skipped = 0;
		const total = this.states.length;
		let i = 0;
		for (const s of this.states) {
			i++;
			this.setProgress(`正在导出 ${i}/${total}…`);
			if (!s.existedAtDate || !s.ref) continue;
			// 内容已被冗余基线回收的版本无法导出（否则会导出空文件）
			if (s.hasContent === false) {
				skipped++;
				continue;
			}
			try {
				const content = await this.src.getFileContent(s.ref, s.path);
				await this.app.vault.adapter.write(
					normalizePath(`${dir}/${s.path}`),
					content,
				);
				count++;
			} catch (e) {
			  /* 跳过不可读文件 */
			  swallow('ui/time-travel-modal:silent', e)
			}
		}
		this.setProgress(null);
		new Notice(
			`Vault Changelog：已导出 ${count} 个文件到 ${dir}/` +
				(skipped > 0 ? `（${skipped} 个因内容已回收被跳过）` : ""),
		);
	}

	private async restoreVault(): Promise<void> {
		// hasContent === false 的版本 blob 已被回收，还原会把真实文件写成空内容，必须排除
		const all = this.states.filter((s) => s.existedAtDate && s.ref);
		const existed = all.filter((s) => s.hasContent !== false);
		const unrecoverable = all.length - existed.length;
		if (existed.length === 0) {
			new Notice("该日无可用于还原的文件（内容可能已被自动回收）");
			return;
		}
		const ok = await confirmAction(
			this.app,
			`确定将整库还原到 ${this.dateKey}？\n` +
				`将覆盖 ${existed.length} 个已存在文件的当天内容（不删除其他文件）。\n` +
				(unrecoverable > 0
					? `另有 ${unrecoverable} 个文件因历史内容已回收将保持现状。\n`
					: "") +
				`执行前会自动把当前整库导出为备份胶囊。`,
			{ confirmText: "还原整库", cancelText: "取消" },
		);
		if (!ok) return;

		// 先备份当前整库（用二进制读写，附件/图片等非文本文件才不会损坏）
		const backupDir = `${this.storageDir}/time-travel/backup-${nowStamp()}`;
		let backed = 0;
		const files = this.app.vault.getFiles();
		let bi = 0;
		for (const f of files) {
			bi++;
			this.setProgress(`正在备份当前整库 ${bi}/${files.length}…`);
			try {
				const buf = await this.app.vault.adapter.readBinary(
					normalizePath(f.path),
				);
				await this.app.vault.adapter.writeBinary(
					normalizePath(`${backupDir}/${f.path}`),
					buf,
				);
				backed++;
			} catch (e) {
			  /* 跳过不可读文件 */
			  swallow('ui/time-travel-modal:silent', e)
			}
		}
		// 备份完全失败时中止还原，避免不可回退的覆盖
		if (files.length > 0 && backed === 0) {
			this.setProgress(null);
			new Notice("备份失败，已中止还原（未修改任何文件）");
			return;
		}

		// 还原会触发文件 modify 事件，先抑制这些路径的快照记录以免污染历史
		for (const s of existed) this.snapshot?.markSuppress(s.path);

		// 再还原历史内容
		let restored = 0;
		let ri = 0;
		for (const s of existed) {
			ri++;
			this.setProgress(`正在还原 ${ri}/${existed.length}…`);
			try {
				const content = await this.src.getFileContent(s.ref!, s.path);
				await this.app.vault.adapter.write(normalizePath(s.path), content);
				restored++;
			} catch (e) {
			  /* 跳过 */
			  swallow('ui/time-travel-modal:silent', e)
			}
		}
		this.setProgress(null);
		new Notice(
			`Vault Changelog：还原完成（${restored} 个文件），备份 ${backed} 个文件到 ${backupDir}/`,
		);
		auditLog.record({
			op: "time-travel",
			files: existed.map((s) => s.path),
			ok: true,
			backupDir,
		});
		this.close();
	}

	onClose(): void {
		this.renderComp.unload();
		this.contentEl.empty();
	}
}

/** 列表单次最多渲染条数，超出提示缩小范围（避免大库铺几千行把弹窗卡死）。 */
const LIST_LIMIT = 400;

/** C1 状态筛选项：以后要加筛选项，往这里追加即可（菜单自动承载，无需改布局）。
 *  说明：本列表是「某一天的末态快照」，移动文件不单独成类 ——
 *  快照后端会跳过旧路径只留新路径，git 后端则归入 modified（见 getVaultStateAt），
 *  故「重命名 / 移动」这一项同时覆盖两者。 */
const FILTER_OPTS: { key: "all" | ChangeStatus; label: string }[] = [
	{ key: "all", label: "全部" },
	{ key: "added", label: "新增" },
	{ key: "modified", label: "修改" },
	{ key: "deleted", label: "删除" },
	{ key: "renamed", label: "重命名 / 移动" },
];

/** C4：还原影响预览（只读，不执行任何写操作）。
 *  还原整库是高危操作，执行前让用户看清「哪些文件会被覆盖」。 */
class RestoreImpactModal extends ModalShell {
	constructor(
		app: App,
		private dateKey: string,
		private files: VaultFileState[],
		private unrecoverable: number,
	) {
		super(app);
	}

	onOpen(): void {
		const contentEl = this.buildShell(
			`还原到 ${this.dateKey} 的影响预览`,
			"alert-triangle",
			// P5b：这是"还原整库"的前一步，按破坏性档表态（左 3px 竖线 + 图标转红），
			// 与普通只读预览区分开
			{ danger: true },
		);
		this.modalEl.addClass("vc-modal-wide");
		contentEl.addClass("vc-time-travel");

		contentEl.createEl("p", {
			text: `将覆盖 ${this.files.length} 个文件的内容（不删除其他文件）。`,
		});
		if (this.unrecoverable > 0) {
			contentEl.createEl("p", {
				cls: "vc-muted",
				text: `另有 ${this.unrecoverable} 个文件因历史内容已被回收，还原时会保持现状、不被覆盖。`,
			});
		}

		const list = contentEl.createDiv({ cls: "vc-tt-list" });
		for (const s of this.files) {
			const row = list.createDiv({ cls: "vc-tt-row is-" + s.status });
			row.createSpan({ cls: "vc-scope-sym", text: statusSymbol(s.status) });
			row.createSpan({ cls: "vc-tt-path", text: s.path });
		}

		const close = document.createElement("button");
		close.className = "vc-tool-btn";
		close.textContent = "关闭";
		close.addEventListener("click", () => this.close());
		this.footEl.appendChild(close);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

function dateToKey(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function shiftDay(key: string, delta: number): string {
	const d = new Date(key + "T00:00:00");
	d.setDate(d.getDate() + delta);
	return dateToKey(d);
}

function nowStamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return (
		`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
		`-${p(d.getHours())}${p(d.getMinutes())}`
	);
}

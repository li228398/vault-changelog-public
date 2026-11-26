import { App, Modal, Setting, TFile, Notice } from "obsidian";
import VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { errorBanner } from "./dom";
import { auditLog } from "../core/audit-log";
import { chronicle } from "../core/chronicle";
import { swallow } from '../core/swallow'

interface ReplacePreview {
	path: string;
	count: number;
	sampleBefore: string;
	sampleAfter: string;
}

interface UndoEntry {
	path: string;
	before: string;
	/** 替换后内容：撤销时用它校验"文件此后没被用户再改过" */
	after?: string;
}

interface UndoManifest {
	ts: string;
	query: string;
	replace: string;
	regex: boolean;
	scope: string;
	files: UndoEntry[];
}

/**
 * 全库 markdown 查找 / 替换。
 * 流程：输入（查找串 / 替换串 / 正则开关 / 范围）→ 扫描预览 → 确认执行 → 反馈结果 + 撤销。
 *
 * 安全设计：
 *  - 仅作用于 markdown 文件（app.vault.getMarkdownFiles）。
 *  - 执行前先 recordCheckpoint() 给全库打快照（仅当快照后端活跃），作为自动快照兜底。
 *  - 同时把每个将被改动文件的「替换前内容」写入磁盘撤销清单，撤销时逐文件还原，
 *    不依赖自动快照时机，确定可靠。
 *  - 预览阶段只读取、绝不写入。
 */
export class ReplaceModal extends ModalShell {
	private plugin: VaultChangelog;
	private query = "";
	private replace = "";
	private regex = false;
	private nameFilter = ""; // 可选：路径/文件名包含过滤
	private step: "input" | "preview" | "result" = "input";
	private previews: ReplacePreview[] = [];
	private errorMsg = "";
	private busy = false;

	constructor(app: App, plugin: VaultChangelog) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		this.buildShell("全库查找 / 替换（仅 Markdown）", "replace");
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private render(): void {
		const contentEl = this.bodyEl;
		contentEl.empty();
		this.setShellTitle("全库查找 / 替换（仅 Markdown）");
		contentEl.addClass("vc-replace-modal");

		if (this.step === "input") return this.renderInput();
		if (this.step === "preview") return this.renderPreview();
		return this.renderResult();
	}

	private renderInput(): void {
		const contentEl = this.bodyEl;
		new Setting(contentEl)
			.setName("查找")
			.setDesc("要查找的文本；开启正则后作为正则表达式。")
			.addText((t) => {
				t.setPlaceholder("查找内容")
					.setValue(this.query)
					.onChange((v) => (this.query = v));
				t.inputEl.style.width = "100%";
			});
		new Setting(contentEl)
			.setName("替换为")
			.setDesc("留空表示删除匹配内容。")
			.addText((t) => {
				t.setPlaceholder("替换内容（可空）")
					.setValue(this.replace)
					.onChange((v) => (this.replace = v));
				t.inputEl.style.width = "100%";
			});
		new Setting(contentEl)
			.setName("正则模式")
			.setDesc("开启后「查找」作为 JS 正则（注意转义）。")
			.addToggle((t) =>
				t.setValue(this.regex).onChange((v) => (this.regex = v)),
			);
		new Setting(contentEl)
			.setName("范围过滤（可选）")
			.setDesc("仅处理路径/文件名包含此文本的文件；留空=全部 markdown。")
			.addText((t) => {
				t.setPlaceholder("如 日记/ 或 .template")
					.setValue(this.nameFilter)
					.onChange((v) => (this.nameFilter = v));
				t.inputEl.style.width = "100%";
			});

		if (this.errorMsg) {
			errorBanner(contentEl, { message: this.errorMsg });
		}

		const backendNote = this.plugin.snapshot
			? "当前为本地快照后端：执行前会自动打全库快照作为兜底。"
			: "⚠ 当前非本地快照后端，无自动快照兜底，撤销仅依赖撤销清单，请谨慎。";
		contentEl.createEl("p", { cls: "vc-replace-note", text: backendNote });

		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText("扫描预览").setCta().onClick(() => {
					this.errorMsg = "";
					this.tryScan();
				}),
			)
			.addButton((b) =>
				b.setButtonText("取消").onClick(() => this.close()),
			);
	}

	private buildRegex(): RegExp | null {
		if (!this.regex) {
			// 纯文本：转义后全局替换
			const escaped = this.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			if (!escaped) return null;
			return new RegExp(escaped, "g");
		}
		try {
			return new RegExp(this.query, "g");
		} catch (e) {
			this.errorMsg = "正则语法错误：" + (e instanceof Error ? e.message : String(e));
			return null;
		}
	}

	private async tryScan(): Promise<void> {
		if (!this.query) {
			this.errorMsg = "请填写查找内容。";
			this.render();
			return;
		}
		const re = this.buildRegex();
		if (!re) {
			this.render();
			return;
		}
		this.busy = true;
		this.previews = [];
		try {
			const files = this.app.vault.getMarkdownFiles();
			const filter = this.nameFilter.trim().toLowerCase();
			for (const f of files) {
				if (filter && !f.path.toLowerCase().includes(filter)) continue;
				const content = await this.app.vault.read(f);
				re.lastIndex = 0;
				const matches = content.match(re);
				if (matches && matches.length > 0) {
					const after = content.replace(re, this.replace);
					this.previews.push({
						path: f.path,
						count: matches.length,
						sampleBefore: content.slice(0, 400),
						sampleAfter: after.slice(0, 400),
					});
				}
			}
			this.step = "preview";
		} catch (e) {
			this.errorMsg = "扫描失败：" + (e instanceof Error ? e.message : String(e));
		} finally {
			this.busy = false;
		}
		this.render();
	}

	private renderPreview(): void {
		const contentEl = this.bodyEl;
		const total = this.previews.reduce((s, p) => s + p.count, 0);
		contentEl.createEl("p", {
			cls: "vc-replace-summary",
			text: `将改动 ${this.previews.length} 个文件，共 ${total} 处匹配。请确认后再执行。`,
		});

		const list = contentEl.createDiv({ cls: "vc-replace-list" });
		for (const p of this.previews) {
			const item = list.createDiv({ cls: "vc-replace-item" });
			item.createEl("div", { cls: "vc-replace-path", text: p.path });
			item.createEl("div", {
				cls: "vc-replace-count",
				text: `${p.count} 处`,
			});
			const diff = item.createDiv({ cls: "vc-replace-diff" });
			diff.createEl("div", { cls: "vc-replace-before", text: "前：" + p.sampleBefore });
			diff.createEl("div", { cls: "vc-replace-after", text: "后：" + p.sampleAfter });
		}

		new Setting(contentEl)
			.addButton((b) =>
				b
					.setButtonText(`确认替换（${total} 处）`)
					.setCta()
					.onClick(() => this.runReplace()),
			)
			.addButton((b) =>
				b.setButtonText("返回修改").onClick(() => {
					this.step = "input";
					this.render();
				}),
			);
	}

	private async runReplace(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		const re = this.buildRegex();
		if (!re) {
			this.busy = false;
			return;
		}
		const notice = new Notice("正在执行全库替换…", 0);
		const undoFiles: UndoEntry[] = [];
		let changedFiles = 0;
		let totalChanges = 0;
		try {
			// 自动快照兜底（仅快照后端活跃时）
			if (this.plugin.snapshot) {
				await this.plugin.recordCheckpoint();
			}
			const files = this.app.vault.getMarkdownFiles();
			const filter = this.nameFilter.trim().toLowerCase();

			// 2026-11-20 审计 S4：第一遍只读，收集所有将改动的文件与替换后内容。
			for (const f of files) {
				if (filter && !f.path.toLowerCase().includes(filter)) continue;
				const content = await this.app.vault.read(f);
				re.lastIndex = 0;
				if (!re.test(content)) continue;
				re.lastIndex = 0;
				const after = content.replace(re, this.replace);
				if (after === content) continue;
				undoFiles.push({ path: f.path, before: content, after });
				totalChanges += (content.match(re) || []).length;
			}

			// 撤销清单必须先落盘成功，之后才允许改任何文件。
			if (undoFiles.length > 0) {
				const manifest: UndoManifest = {
					ts: new Date().toISOString(),
					query: this.query,
					replace: this.replace,
					regex: this.regex,
					scope: this.nameFilter || "全部 markdown",
					files: undoFiles,
				};
				await this.writeUndoManifest(manifest);
			}

			// 第二遍才写文件；中途失败按 before 回滚已写的，避免半批生效。
			const written: string[] = [];
			for (const entry of undoFiles) {
				const f = this.app.vault.getAbstractFileByPath(entry.path);
				if (!(f instanceof TFile)) continue;
				try {
					await this.app.vault.modify(f, entry.after ?? entry.before);
					written.push(entry.path);
					changedFiles++;
				} catch (e) {
					for (const done of written) {
						const doneFile = this.app.vault.getAbstractFileByPath(done);
						const original = undoFiles.find((u) => u.path === done);
						if (doneFile instanceof TFile && original) {
							try {
								await this.app.vault.modify(doneFile, original.before);
							} catch (e2) {
								swallow("ui/replace:rollback", e2);
							}
						}
					}
					throw e;
				}
			}
			this.resultInfo = {
				changedFiles,
				totalChanges,
				hasUndo: undoFiles.length > 0,
			};
			auditLog.record({
				op: "bulk-replace",
				files: undoFiles.map((u) => u.path),
				ok: true,
			});
			chronicle.opReplace(changedFiles);
			this.step = "result";
		} catch (e) {
			this.errorMsg = "执行失败：" + (e instanceof Error ? e.message : String(e));
			this.step = "input";
		} finally {
			notice.hide();
			this.busy = false;
		}
		this.render();
	}

	private resultInfo: { changedFiles: number; totalChanges: number; hasUndo: boolean } | null =
		null;

	private renderResult(): void {
		const contentEl = this.bodyEl;
		const info = this.resultInfo;
		if (info) {
			contentEl.createEl("p", {
				cls: "vc-replace-summary",
				text: `完成：改动 ${info.changedFiles} 个文件，共 ${info.totalChanges} 处。`,
			});
			if (info.hasUndo) {
				contentEl.createEl("p", {
					cls: "vc-replace-undo-hint",
					text: "已生成撤销清单并打快照（若后端支持）。可在设置页「全库替换」区块点击「撤销上次替换」还原。",
				});
			}
		}
		if (this.errorMsg) {
			errorBanner(contentEl, { message: this.errorMsg });
		}
		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText("再次替换").onClick(() => {
					this.step = "input";
					this.resultInfo = null;
					this.render();
				}),
			)
			.addButton((b) => b.setButtonText("关闭").onClick(() => this.close()));
	}

	private async writeUndoManifest(m: UndoManifest): Promise<void> {
		const dir = normalizePathSafe(this.plugin.settings.storageDir);
		// 文件名与撤销时删除的文件名必须一致：统一用 manifest.ts 转义后的标识
		const safeTs = m.ts.replace(/[:.]/g, "-");
		const file = `${dir}/replace-undo-${safeTs}.json`;
		await this.app.vault.adapter.write(file, JSON.stringify(m, null, 2));
		// 只保留最近一份撤销清单（多份会相互覆盖语义，故先清旧的）
		await this.pruneOldUndoManifests(file);
	}

	private async pruneOldUndoManifests(keep: string): Promise<void> {
		const dir = normalizePathSafe(this.plugin.settings.storageDir);
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(dir))) return;
		const list = await (adapter as any).listdir(dir);
		for (const name of list) {
			if (name.startsWith("replace-undo-") && name.endsWith(".json") && name !== keep.split("/").pop()) {
				try {
					await adapter.remove(`${dir}/${name}`);
				} catch (e) {
				  /* ignore */
				  swallow('ui/replace:silent', e)
				}
			}
		}
	}

	/** 读取最近一份撤销清单（供设置页「撤销上次替换」调用）。 */
	static async loadLatestUndoManifest(
		app: App,
		storageDir: string,
	): Promise<UndoManifest | null> {
		const dir = normalizePathSafe(storageDir);
		const adapter = app.vault.adapter;
		if (!(await adapter.exists(dir))) return null;
		const list = ((await (adapter as any).listdir(dir)) as string[])
			.filter((n) => n.startsWith("replace-undo-") && n.endsWith(".json"))
			.sort();
		if (list.length === 0) return null;
		const raw = await adapter.read(`${dir}/${list[list.length - 1]}`);
		try {
			return JSON.parse(raw) as UndoManifest;
		} catch {
			return null;
		}
	}

	/** 撤销最近一次替换：逐文件还原替换前内容。 */
	static async undoLastReplace(app: App, storageDir: string): Promise<string> {
		const m = await ReplaceModal.loadLatestUndoManifest(app, storageDir);
		if (!m) return "没有可撤销的替换记录。";
		let ok = 0;
		let skipped = 0;
		for (const entry of m.files) {
			const file = app.vault.getAbstractFileByPath(entry.path);
			// 2026-11-20 审计 S4：只撤销"这次替换之后没被再编辑过"的文件，
			// 否则会把用户后来的新内容覆盖掉。
			if (file instanceof TFile && typeof entry.after === "string") {
				const current = await app.vault.read(file);
				if (current !== entry.after) {
					skipped++;
					continue;
				}
			}
			try {
				if (file instanceof TFile) {
					await app.vault.modify(file, entry.before);
				} else {
					// 文件已被删除，重建
					await app.vault.create(entry.path, entry.before);
				}
				ok++;
			} catch (e) {
				return `还原 ${entry.path} 失败：${e instanceof Error ? e.message : String(e)}`;
			}
		}
		// 有跳过的文件就保留清单，等用户处理完还能再撤销一次。
		if (skipped === 0) {
			const dir = normalizePathSafe(storageDir);
			try {
				await app.vault.adapter.remove(`${dir}/replace-undo-${m.ts.replace(/[:.]/g, "-")}.json`);
			} catch (e) {
				swallow("ui/replace:silent", e);
			}
		}
		return `已撤销 ${ok} 个文件的替换（共 ${m.files.length} 个）${
			skipped ? `，跳过 ${skipped} 个此后被改过的文件（清单已保留）` : ""
		}。`;
	}
}

function normalizePathSafe(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

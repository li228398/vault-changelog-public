// 异常项清理弹窗：**标签**与**属性**共用同一套交互（判定分别走
// core/tag-clean.ts 与 core/prop-clean.ts 的纯函数，本文件不做任何判定逻辑）。
//
// 设计要点：
//  - 改写**复用 commands/bulk-props.ts 的 applyBulk 引擎**（已支持：正文 #标签 + frontmatter
//    两处删除、属性整键删除、执行前快照、以及「撤销上次批量操作」），绝不另写一套写文件逻辑。
//  - 破坏性操作走**两步点击确认**（不依赖具体的 ConfirmModal 实现）。
//  - 只挑出来给用户勾选，默认全选，随时可取消——不会自作主张删任何东西。
import { App, Notice } from "obsidian";
import type VaultChangelog from "../main";
import { applyBulk } from "../commands/bulk-props";
import {
	flagAnomalousTags,
	stripHash,
	type TagEntry,
} from "../core/tag-clean";
import { flagAnomalousProps, type PropEntry } from "../core/prop-clean";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";
import { swallow } from '../core/swallow'

/** 清理对象：标签（含 #）或属性（frontmatter 键） */
export type CleanKind = "tag" | "property";

interface Row {
	key: string;
	count: number;
	reasons: string[];
}

export class TagCleanModal extends ModalShell {
	private minLen = 20;
	private onlyOnce = true;
	private picks = new Set<string>();
	private armed = false;

	constructor(app: App, private plugin: VaultChangelog, private kind: CleanKind = "tag") {
		super(app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell(this.kind === "tag" ? "异常标签清理" : "异常属性清理", "list", { danger: true, size: "lg" });
		this.modalEl.addClass("vc-modal-wide");
		body.addClass(this.kind === "tag" ? "vc-tagclean" : "vc-propclean");
		await this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** 全库标签（含 #，值为出现次数）。 */
	private tagEntries(): TagEntry[] {
		const get = (
			this.app.metadataCache as unknown as { getTags?: () => Record<string, number> }
		).getTags;
		const tags = get ? get.call(this.app.metadataCache) : {};
		return Object.entries(tags ?? {}).map(([tag, count]) => ({
			tag: String(tag),
			count: Number(count) || 0,
		}));
	}

	/** 全库属性键（去 Obsidian 内部字段 position），值为出现在多少篇笔记里。 */
	private propEntries(): PropEntry[] {
		const counts = new Map<string, number>();
		for (const f of this.app.vault.getMarkdownFiles()) {
			const fm = this.app.metadataCache.getFileCache(f)?.frontmatter as
				| Record<string, unknown>
				| undefined;
			if (!fm) continue;
			for (const key of Object.keys(fm)) {
				if (key === "position") continue; // Obsidian 内部字段，不是用户属性
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
		}
		return [...counts].map(([name, count]) => ({ name, count }));
	}

	private flaggedRows(): Row[] {
		if (this.kind === "tag") {
			return flagAnomalousTags(this.tagEntries(), {
				minLen: this.minLen,
				onlyOnce: this.onlyOnce,
			}).map((f) => ({ key: f.tag, count: f.count, reasons: f.reasons }));
		}
		return flagAnomalousProps(this.propEntries(), {
			minLen: this.minLen,
			// 关掉复选框时传 0 → 不做次数判定
			maxCount: this.onlyOnce ? 1 : 0,
		}).map((f) => ({ key: f.name, count: f.count, reasons: f.reasons }));
	}

	private async render(): Promise<void> {
		const body = this.bodyEl;
		body.empty();
		const flagged = this.flaggedRows();
		// 默认全选：用户来这儿就是为了删这批，但随时可取消勾选
		for (const f of flagged) this.picks.add(f.key);

		// 判定口径
		const top = body.createDiv({ cls: "vc-tc-top" });
		top.createSpan({ text: "名字长度超过" });
		const lenInput = top.createEl("input", { cls: "vc-tc-input", type: "text" });
		lenInput.value = String(this.minLen);
		lenInput.addEventListener("change", () => {
			const n = Number(lenInput.value);
			this.minLen = Number.isFinite(n) && n > 0 ? Math.round(n) : 20;
			void this.render();
		});
		top.createSpan({ text: "字即视为可疑" });

		const onceLab = top.createEl("label", { cls: "vc-tc-chk" });
		const onceChk = onceLab.createEl("input", { type: "checkbox" });
		onceChk.checked = this.onlyOnce;
		onceChk.addEventListener("change", () => {
			this.onlyOnce = onceChk.checked;
			void this.render();
		});
		onceLab.createSpan({ text: this.kind === "tag" ? "只出现 1 次的也算可疑" : "只出现 1 次的也算可疑（很少被用）" });

		const meta = body.createDiv({ cls: "vc-tc-meta" });
		const syncMeta = () => meta.setText(`可疑 ${flagged.length} 个 · 已选 ${this.picks.size} 个`);
		syncMeta();

		if (!flagged.length) {
			body.appendChild(

				buildEmptyState({

					icon: "tag",

					text: "暂无可疑项。",

					sub: "可以把长度阈值调小，或取消勾选「只出现 1 次」再看看。",

				}),

			);
			return;
		}

		const list = body.createDiv({ cls: "vc-tc-list" });
		for (const f of flagged) {
			const row = list.createDiv({ cls: "vc-tc-row" });
			const cb = row.createEl("input", { cls: "vc-tc-cb", type: "checkbox" });
			cb.checked = this.picks.has(f.key);
			cb.addEventListener("change", () => {
				if (cb.checked) this.picks.add(f.key);
				else this.picks.delete(f.key);
				syncMeta();
			});
			const name = row.createDiv({ cls: "vc-tc-name", text: f.key });
			name.setAttribute("title", f.key);
			row.createDiv({ cls: "vc-tc-count", text: `${f.count} 次` });
			const why = row.createDiv({ cls: "vc-tc-why", text: f.reasons.join(" · ") });
			why.setAttribute("title", f.reasons.join("；"));
		}

		const actions = body.createDiv({ cls: "vc-tc-actions" });
		const clear = actions.createEl("button", { cls: "vc-tc-btn", text: "清空选择" });
		clear.addEventListener("click", () => {
			this.picks.clear();
			this.armed = false;
			void this.render();
		});

		const label = this.kind === "tag" ? "个标签" : "个属性";
		const del = actions.createEl("button", {
			cls: "vc-tc-btn vc-tc-danger",
			text: this.armed
				? `再点一次，确认删除 ${this.picks.size} ${label}`
				: `删除选中（${this.picks.size}）`,
		});
		del.addEventListener("click", () => {
			if (!this.armed) {
				this.armed = true;
				del.setText(`再点一次，确认删除 ${this.picks.size} ${label}`);
				return;
			}
			void this.doDelete();
		});
	}

	private async doDelete(): Promise<void> {
		const picks = [...this.picks].filter((k) => !!String(k).trim());
		if (!picks.length) {
			new Notice("还没有选中任何项");
			return;
		}
		const files = this.app.vault.getMarkdownFiles();
		let applied = 0;
		let done = 0;
		for (const key of picks) {
			try {
				const req =
					this.kind === "tag"
						? {
								files,
								kind: "tag" as const,
								mode: "delete" as const,
								tag: stripHash(key),
								includeDescendants: false, // 最保守：只精确删除，不牵连子孙
							}
						: {
								files,
								kind: "property" as const,
								mode: "delete" as const,
								propName: key, // 不留值匹配 → 整键删除
							};
				const r = await applyBulk(this.app, req);
				applied += r.applied ?? 0;
				done++;
			} catch (e) {
			  /* 单个失败不影响其它 */
			  swallow('ui/tag-clean-modal:silent', e)
			}
		}
		const label = this.kind === "tag" ? "标签" : "属性";
		new Notice(
			`已删除 ${done}/${picks.length} 个${label}，共 ${applied} 处文件被改写。若需回退用「撤销上次批量操作」（仅覆盖最后一批）。`,
			10000,
		);
		this.close();
	}
}

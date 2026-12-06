// 每日变动日志弹窗：文字描述形式展示变动情况（文件数量、哪些文件、变动类型），
// 支持自定义日期范围，可预览 + 一键复制。

import { App, Modal, setIcon } from "obsidian";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";
import { ChangelogStore } from "../store";
import { fmtCount } from "./components";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

/** 状态中文标签 */
const STATUS_LABEL: Record<ChangeStatus, string> = {
	added: "新增",
	modified: "修改",
	deleted: "删除",
	renamed: "重命名",
};

/** 按日聚合的日志条目 */
interface DayLogEntry {
	date: string; // YYYY-MM-DD
	changes: FileChange[];
}

export class ChangelogLogModal extends ModalShell {
	private allChanges: FileChange[];
	private selectedDay: string | undefined;
	private month: string;

	constructor(
		app: App,
		private src: ChangeSource,
		private store: ChangelogStore,
		changes: FileChange[],
		day?: string,
		month?: string,
		/** VC-33：日历「本月月报」入口改写标题，避免按钮说月报、弹窗却写「每日变动日志」。
		 *  末尾可选参数，其它调用点不受影响。 */
		private title = "每日变动日志",
	) {
		super(app);
		this.allChanges = changes;
		this.selectedDay = day;
		this.month = month ?? "";
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell(this.title, "file-text");
		this.modalEl.addClass("vc-modal-wide");
		body.addClass("vc-changelog-log");
		await this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async render(): Promise<void> {
		const contentEl = this.bodyEl;
		contentEl.empty();

		// 标题栏
		const header = contentEl.createDiv({ cls: "vc-log-header" });

		// 日期范围选择
		const rangeRow = contentEl.createDiv({ cls: "vc-log-range" });
		rangeRow.createSpan({ text: "从" });
		const fromInput = rangeRow.createEl("input", {
			type: "date",
			cls: "vc-log-date-input",
		});
		rangeRow.createSpan({ text: "至" });
		const toInput = rangeRow.createEl("input", {
			type: "date",
			cls: "vc-log-date-input",
		});
		const applyBtn = rangeRow.createEl("button", {
			cls: "vc-tool-btn",
			text: "应用范围",
		});

		// 自动填充默认日期范围（本月或当前选中日）
		const dates = this.extractDates();
		if (dates.length > 0) {
			fromInput.value = dates[0];
			toInput.value = dates[dates.length - 1];
		} else if (this.month) {
			fromInput.value = this.month + "-01";
			const [yy, mm] = this.month.split("-").map(Number);
			const daysInMonth = new Date(yy, mm, 0).getDate();
			toInput.value = `${this.month}-${String(daysInMonth).padStart(2, "0")}`;
		}
		// 若有选中日，默认只看当天
		if (this.selectedDay) {
			fromInput.value = this.selectedDay;
			toInput.value = this.selectedDay;
		}

		// 操作按钮行
		const actions = contentEl.createDiv({ cls: "vc-log-actions" });
		const copyBtn = actions.createEl("button", {
			cls: "vc-tool-btn vc-log-copy-btn",
			text: "复制日志",
		});
		setIcon(copyBtn, "clipboard");
		const copyStatus = actions.createSpan({ cls: "vc-log-copy-status" });

		// 日志内容区
		const logBody = contentEl.createDiv({ cls: "vc-log-body" });

		/**
		 * D-3：把日期范围一次性拉到「全部时间」（最早一条 ~ 最新一条）。
		 * 两个空态都用它：没填范围、或范围内没记录时，用户不必自己去翻日期。
		 */
		const fillFullRange = (): boolean => {
			const all = this.extractDates();
			if (!all.length) return false;
			fromInput.value = all[0];
			toInput.value = all[all.length - 1];
			applyBtn.click();
			return true;
		};
		const fullRangeAction = () =>
			this.extractDates().length > 0
				? {
						label: "用全部时间范围",
						onClick: () => {
							fillFullRange();
						},
					}
				: undefined;

		/** 根据日期范围生成并渲染日志文本 */
		const buildLog = () => {
			const from = fromInput.value;
			const to = toInput.value;
			if (!from || !to) {
				logBody.empty();

				logBody.appendChild(buildEmptyState({ icon: "calendar", text: "请选择日期范围", sub: "在上方填好起止日期，才能生成这段时间的变更日志。", action: fullRangeAction() }));
				return "";
			}

			// 过滤日期范围内的变更
			const filtered = this.allChanges.filter((c) => {
				const d = c.timestamp.slice(0, 10);
				return d >= from && d <= to;
			});

			if (filtered.length === 0) {
				logBody.empty();

				logBody.appendChild(buildEmptyState({ icon: "clock", text: "该日期范围内无变动记录", sub: "这段时间内没有捕获到笔记变动；换个日期范围再试。", action: fullRangeAction() }));
				return "";
			}

			// 按日分组
			const byDay = new Map<string, FileChange[]>();
			for (const c of filtered) {
				const d = c.timestamp.slice(0, 10);
				let arr = byDay.get(d);
				if (!arr) {
					arr = [];
					byDay.set(d, arr);
				}
				arr.push(c);
			}

			// 按日期升序排列
			const sortedDays = Array.from(byDay.keys()).sort();

			// 构建文本
			const lines: string[] = [];
			lines.push(`# 变动日志 (${from} ~ ${to})`);
			lines.push("");

			let totalFiles = 0;
			for (const day of sortedDays) {
				const changes = byDay.get(day)!;
				// 同一文件多次变更取最新状态
				const latest = new Map<string, FileChange>();
				for (const c of changes) {
					latest.set(c.path, c);
				}
				const unique = Array.from(latest.values());
				totalFiles += unique.length;

				const dt = new Date(day + "T00:00:00");
				const wd = ["日", "一", "二", "三", "四", "五", "六"][dt.getDay()];
				lines.push(`## ${day} 周${wd}`);
				lines.push("");
				lines.push(
					`- 共 **${unique.length}** 个文件发生变动`,
				);

				// 按状态分组
				const byStatus = new Map<ChangeStatus, FileChange[]>();
				for (const c of unique) {
					const s = c.status;
					let arr = byStatus.get(s);
					if (!arr) {
						arr = [];
						byStatus.set(s, arr);
					}
					arr.push(c);
				}

				for (const [status, items] of byStatus) {
					lines.push(`  - **${STATUS_LABEL[status]}** (${items.length})`);
					for (const c of items) {
						const name = c.path.split("/").pop() ?? c.path;
						const net =
							c.netWords !== undefined && c.netWords !== 0
								? ` · 净${c.netWords >= 0 ? "+" : ""}${fmtCount(c.netWords)}字`
								: "";
						const words =
							c.words !== undefined ? `（${fmtCount(c.words)}字）` : "";
						lines.push(`    - \`${name}\`${words}${net}`);
					}
				}
				lines.push("");
			}

			lines.push("---");
			lines.push(
				`> **汇总**：共 **${sortedDays.length}** 天有变动，涉及 **${totalFiles}** 个文件`,
			);

			const text = lines.join("\n");

			// 渲染到预览区（简单 Markdown → HTML）
			logBody.innerHTML = this.mdToHtml(text);
			return text;
		};

		// 初始构建
		let currentText = buildLog();

		// 应用按钮
		applyBtn.addEventListener("click", () => {
			currentText = buildLog();
		});

		// 复制按钮
		copyBtn.addEventListener("click", () => {
			if (!currentText) {
				currentText = buildLog();
			}
			navigator.clipboard.writeText(currentText).then(() => {
				copyStatus.textContent = "已复制！";
				setTimeout(() => {
					copyStatus.textContent = "";
				}, 2000);
			});
		});
	}

	/** 从所有变更中提取去重排序后的日期列表 */
	private extractDates(): string[] {
		return Array.from(
			new Set(this.allChanges.map((c) => c.timestamp.slice(0, 10))),
		).sort();
	}

	/**
	 * 将简易 Markdown 文本转为 HTML（仅支持 # ## ### - ** > --- ）。
	 * 不引入外部解析器，保持轻量。
	 */
	private mdToHtml(md: string): string {
		const lines = md.split("\n");
		const out: string[] = [];
		let inList = false;

		for (let i = 0; i < lines.length; i++) {
			let line = lines[i];

			// 分隔线
			if (/^---+$/.test(line)) {
				out.push('<hr class="vc-log-hr">');
				inList = false;
				continue;
			}

			// 引用块
			if (line.startsWith("> ")) {
				out.push(`<blockquote>${this.escapeHtml(line.slice(2))}</blockquote>`);
				inList = false;
				continue;
			}

			// 标题
			const hMatch = line.match(/^(#{1,3})\s+(.+)/);
			if (hMatch) {
				const level = hMatch[1].length;
				out.push(`<h${level}>${this.inlineFormat(hMatch[2])}</h${level}>`);
				inList = false;
				continue;
			}

			// 列表项
			const liMatch = line.match(/^(\s*)[-*]\s+(.+)/);
			if (liMatch) {
				const indent = liMatch[1].length;
				if (!inList) {
					out.push('<ul class="vc-log-list">');
					inList = true;
				}
				out.push(
					`<li style="margin-left:${indent * 16}px">${this.inlineFormat(liMatch[2])}</li>`,
				);
				continue;
			}

			// 空行 / 普通段落
			if (!line.trim()) {
				if (inList) {
					out.push("</ul>");
					inList = false;
				}
				out.push("<br>");
			} else {
				if (inList) {
					out.push("</ul>");
					inList = false;
				}
				out.push(`<p>${this.inlineFormat(line)}</p>`);
			}
		}
		if (inList) out.push("</ul>");

		return out.join("\n");
	}

	/** 行内格式化：**bold**、`code`、转义 HTML */
	private inlineFormat(text: string): string {
		return (
			text
				.replace(/&/g, "&amp;")
				.replace(/</g, "&lt;")
				.replace(/>/g, "&gt;")
				.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
				.replace(/`(.+?)`/g, "<code>$1</code>")
		);
	}

	private escapeHtml(s: string): string {
		return s
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;");
	}
}

import { App, Modal, Notice, Setting } from "obsidian";
import type VaultChangelog from "./main";
import type { ReadingPlan } from "./settings";
import { todayISO } from "./utils/date";
import { ModalShell } from "./ui/modal-shell";

/**
 * 整理计划逻辑模块（书架视图「整理计划 + 打卡节奏」卡片）。
 * 所有数据存 settings.readingPlans，纯插件数据，不碰用户笔记 frontmatter。
 *
 * 核心链路：设定目标(deadline + targetCount) → 系统按「今天是否新增已读」自动打卡
 * → 计算剩余/速率 → 显示节奏建议 + 连续/中断天数 → 到期验收。
 */

/** 解析 YYYY-MM-DD → 本地 0 点 Date（无效返回 null）。 */
function parseDateKey(k: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k);
	if (!m) return null;
	const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	// 还原校验，避免 2026-02-30 之类被浏览器自动进位
	if (
		d.getFullYear() !== Number(m[1]) ||
		d.getMonth() !== Number(m[2]) - 1 ||
		d.getDate() !== Number(m[3])
	)
		return null;
	return d;
}

/** 两个日期键之间的整天数差（b - a，按本地 0 点算）。 */
function daysBetween(a: string, b: string): number {
	const da = parseDateKey(a);
	const db = parseDateKey(b);
	if (!da || !db) return 0;
	return Math.round((db.getTime() - da.getTime()) / 86400000);
}

function genId(): string {
	return "plan-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** 新建计划：baselineRead/recordedRead = 当前已读总数（调用方传入 readLen）。 */
export async function createPlan(
	plugin: VaultChangelog,
	input: { name: string; deadline: string; targetCount: number },
	readLen: number,
): Promise<void> {
	const plan: ReadingPlan = {
		id: genId(),
		name: input.name.trim() || "整理计划",
		deadline: input.deadline,
		targetCount: Math.max(0, Math.floor(input.targetCount)),
		createdAt: todayISO(),
		baselineRead: readLen,
		recordedRead: readLen,
		checkins: [],
	};
	plugin.settings.readingPlans.push(plan);
	plugin.settings.activePlanId = plan.id;
	await plugin.saveSettings();
}

export async function updatePlan(
	plugin: VaultChangelog,
	id: string,
	patch: { name?: string; deadline?: string; targetCount?: number },
): Promise<void> {
	const plan = plugin.settings.readingPlans.find((p) => p.id === id);
	if (!plan) return;
	if (patch.name !== undefined) plan.name = patch.name.trim() || plan.name;
	if (patch.deadline !== undefined) plan.deadline = patch.deadline;
	if (patch.targetCount !== undefined) plan.targetCount = Math.max(0, Math.floor(patch.targetCount));
	await plugin.saveSettings();
}

export async function deletePlan(plugin: VaultChangelog, id: string): Promise<void> {
	plugin.settings.readingPlans = plugin.settings.readingPlans.filter((p) => p.id !== id);
	if (plugin.settings.activePlanId === id) {
		plugin.settings.activePlanId = plugin.settings.readingPlans[0]?.id;
	}
	await plugin.saveSettings();
}

/** 切换活跃计划。 */
export async function setActivePlan(plugin: VaultChangelog, id: string): Promise<void> {
	if (!plugin.settings.readingPlans.some((p) => p.id === id)) return;
	plugin.settings.activePlanId = id;
	await plugin.saveSettings();
}

/**
 * 自动打卡：每次书架刷新后调用。遍历所有计划，对当天判定是否新增已读。
 * 按日期去重（同一天高频 refresh 不会重复 push），重置为未读不会退卡。
 *
 * 返回是否发生了打卡变化（供调用方判断是否需要二次重绘，
 * 避免每次交互都无谓地重复渲染整个书架）。
 *
 * ★ 判定口径（2026-09-21 修正）：以「**今天是否有笔记被读完**」为准（`todayFinishCount > 0`），
 *   而不再比较已读总数的**净增**（`readLen > recordedRead`）。
 *   净增口径的问题：把 A 标已读、同时把 B 重置为未读 → 净增 0 → 明明今天读完了却不打卡；
 *   先重置再标 → `recordedRead` 不回退，也可能漏打卡。
 *   「今天确实读完了某本」才是用户认知里的打卡。
 */
export async function syncPlanCheckins(
	plugin: VaultChangelog,
	readLen: number,
	todayFinishCount: number,
): Promise<boolean> {
	const today = todayISO();
	let changed = false;
	for (const plan of plugin.settings.readingPlans) {
		// 兜底：旧数据 / 异常数据可能没有 checkins 数组，缺失时补齐而不是抛错
		if (!Array.isArray(plan.checkins)) plan.checkins = [];
		if (plan.checkins.includes(today)) continue;
		if (todayFinishCount > 0) {
			plan.checkins.push(today);
			plan.recordedRead = readLen;
			changed = true;
		}
	}
	if (changed) await plugin.saveSettings();
	return changed;
}

export interface PlanStats {
	/** 计划期间已新增已读（可超过 target）。 */
	done: number;
	/** 剩余需读（不会为负）。 */
	remain: number;
	/** 进度百分比（不封顶，可 >100）。 */
	progressPct: number;
	/** 是否超额完成。 */
	overDone: boolean;
	/** 距截止剩余天数（负=已超期）。 */
	remainDays: number;
	/** 日均需要（remainDays>0 时；否则 0）。 */
	needPerDay: number;
	/** 今天是否已打卡。 */
	todayChecked: boolean;
	/** 今日还需读几本（needPerDay - 今日已新增；today 已打卡则归 0 或负，调用方按语义展示）。 */
	todayNeedMore: number;
	/** 连续打卡天数（today ∈ checkins 时 >0）。 */
	streak: number;
	/** 连续中断天数（today ∉ checkins 时 >0，含今天；**从未打卡时为 0**）。 */
	broken: number;
	/** 计划是否有效（targetCount>0 且 deadline 合法）。 */
	valid: boolean;
	/** 是否已超期且未完成。 */
	overdue: boolean;
	/** 已完成日均（done ÷ 已用天数，保留两位）。 */
	donePerDay: number;
	/** 计划已用天数（创建日→今天，至少 1 天）。 */
	doneDays: number;
}

/**
 * 计算单个计划的全部展示指标。
 * @param todayFinishCount 今天被读完的笔记数（用于算"今日还需几本"；缺省 0）。
 */
export function computePlanStats(
	plan: ReadingPlan,
	readLen: number,
	today: string,
	todayFinishCount = 0,
): PlanStats {
	const valid = plan.targetCount > 0 && !!parseDateKey(plan.deadline);
	const done = Math.max(0, readLen - plan.baselineRead);
	const remain = Math.max(0, plan.targetCount - done);
	const progressPct = plan.targetCount > 0 ? (done / plan.targetCount) * 100 : 0;
	const overDone = done >= plan.targetCount;
	const remainDays = valid ? daysBetween(today, plan.deadline) : 0;
	const needPerDay = remainDays > 0 ? Math.ceil(remain / remainDays) : 0;
	// 已完成日均：已读新增 ÷ 已用天数（创建日→今天，至少 1 天，避免除零）。
	const doneDays =
		plan.createdAt && parseDateKey(plan.createdAt)
			? Math.max(1, daysBetween(plan.createdAt, today))
			: 0;
	const donePerDay = doneDays > 0 ? Math.round((done / doneDays) * 100) / 100 : 0;
	const checkins = Array.isArray(plan.checkins) ? plan.checkins : [];
	const todayChecked = checkins.includes(today);
	// 今日已新增 = 今天实际被读完的笔记数。
	// （旧实现用的是 `readLen - recordedRead`，即总数的**净增**：
	//   一旦中途重置过已读，这个差值就会失真，导致"今日还需"算错 —— 已改为直接传实际完成数。）
	const todayAdded = Math.max(0, todayFinishCount);
	const todayNeedMore = todayChecked ? 0 : Math.max(0, needPerDay - todayAdded);

	// 连续 / 中断互斥：从今天往前扫
	const set = new Set(checkins); // 统一用兜底后的 checkins（旧代码直接用 plan.checkins，未兜底）
	let streak = 0;
	let broken = 0;
	if (todayChecked) {
		let d = parseDateKey(today)!;
		while (set.has(dateKeyLocal(d))) {
			streak++;
			d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1);
		}
	} else if (checkins.length === 0) {
		// ★ 一次都没打过卡（新建计划）：中断天数就是 0。
		//   旧实现在空集合上 `while (!set.has(...))` 恒真 → 一路扫到 3650 上限，
		//   被显示成「连续中断 3651 天」。
		broken = 0;
	} else {
		let d = parseDateKey(today)!;
		// 中断天数不可能超过「计划已存在的天数」：以创建日为硬上限，异常数据也不会扫很久
		const cap =
			plan.createdAt && parseDateKey(plan.createdAt)
				? Math.max(0, daysBetween(plan.createdAt, today)) + 1
				: 3650;
		while (!set.has(dateKeyLocal(d)) && broken < cap) {
			broken++;
			d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1);
		}
	}

	const overdue = valid && remainDays < 0 && !overDone;
	return {
		done,
		remain,
		progressPct,
		overDone,
		remainDays,
		needPerDay,
		todayChecked,
		todayNeedMore,
		streak,
		broken,
		valid,
		overdue,
		donePerDay,
		doneDays,
	};
}

function dateKeyLocal(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 新建 / 编辑计划弹窗（日期用原生 date 选择器，目标数量用数字输入）。 */
export class PlanModal extends ModalShell {
	private plugin: VaultChangelog;
	private plan: ReadingPlan | null;
	private readLen: number;
	private name = "";
	private deadline = "";
	private targetCount = 0;

	constructor(app: App, plugin: VaultChangelog, readLen: number, plan?: ReadingPlan) {
		super(app);
		this.plugin = plugin;
		this.readLen = readLen;
		this.plan = plan ?? null;
		this.name = plan?.name ?? "";
		this.deadline = plan?.deadline ?? todayISO();
		this.targetCount = plan?.targetCount ?? 0;
	}

	onOpen(): void {
		const contentEl = this.buildShell(
			this.plan ? "编辑整理计划" : "新建整理计划",
			"calendar-check",
		);
		contentEl.addClass("vc-plan-modal");

		const meta = contentEl.createEl("p", {
			cls: "vc-plan-modal-meta",
			text: `当前已读总数：${this.readLen} 本（计划将从创建时基线起算新增已读）`,
		});
		meta.style.cssText = "font-size:12px;color:var(--text-muted);margin:2px 0 12px;";

		new Setting(contentEl)
			.setName("计划名称")
			.setDesc("如「8月整理冲刺」")
			.addText((t) => {
				t.setValue(this.name).setPlaceholder("整理计划");
				t.inputEl.style.cssText = "width:100%";
				t.onChange((v) => (this.name = v));
			});

		new Setting(contentEl)
			.setName("截止日期")
			.setDesc("手选一个截止日，不依赖自然月")
			.addText((t) => {
				t.inputEl.type = "date";
				t.setValue(this.deadline);
				t.inputEl.style.cssText = "width:100%";
				t.onChange((v) => (this.deadline = v));
			});

		new Setting(contentEl)
			.setName("目标已读数量")
			.setDesc("计划期间希望新增「已读」的笔记数")
			.addText((t) => {
				t.inputEl.type = "number";
				t.inputEl.min = "0";
				t.setValue(String(this.targetCount));
				t.inputEl.style.cssText = "width:100%";
				t.onChange((v) => (this.targetCount = Number(v) || 0));
			});

		const cancel = document.createElement("button");
		cancel.className = "mod-ghost";
		cancel.textContent = "取消";
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);
		const ok = document.createElement("button");
		ok.className = "mod-cta";
		ok.textContent = this.plan ? "保存" : "创建";
		ok.addEventListener("click", async () => {
			if (!parseDateKey(this.deadline)) {
				new Notice("请选择有效的截止日期");
				return;
			}
			if (this.targetCount <= 0) {
				new Notice("目标已读数量需大于 0");
				return;
			}
			if (this.plan) {
				await updatePlan(this.plugin, this.plan.id, {
					name: this.name,
					deadline: this.deadline,
					targetCount: this.targetCount,
				});
			} else {
				await createPlan(
					this.plugin,
					{ name: this.name, deadline: this.deadline, targetCount: this.targetCount },
					this.readLen,
				);
			}
			this.close();
			this.plugin.bookshelfRefresh?.();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

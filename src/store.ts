// 中央状态 store：三视图（右侧边栏 / 主视图 / 左侧浏览器）共享的单一真相来源。
// 任一视图切换月份 / 刷新 / 设过滤，都改这里并 emit，其余视图订阅后同步重算，
// 保证「一处切换、三处联动」（设计文档六节「中央状态 Store」）。

import type { BackendType, ChangeStatus } from "./models";

export interface ChangelogState {
	selectedMonth: string; // YYYY-MM，三视图共享单一真相
	backend: BackendType | null; // 当前生效后端（探测结果）
	refreshSignal: number; // 自增即触发三视图重算
	dayFilter?: string; // 热力图选中日期 YYYY-MM-DD
	weekFilter?: string; // 本周下钻起点 YYYY-MM-DD（字数卡片「本周」）
	statusFilter?: ChangeStatus[]; // 统计卡选中状态
	sinceOpen?: string; // 自上次打开以来（ISO 时间戳），按日变更日志的「一键 landing」筛选
}

export type StoreListener = (state: ChangelogState) => void;

export class ChangelogStore {
	private state: ChangelogState;
	private listeners = new Set<StoreListener>();

	constructor(initial?: Partial<ChangelogState>) {
		this.state = {
			selectedMonth: currentMonth(),
			backend: null,
			refreshSignal: 0,
			...initial,
		};
	}

	getState(): Readonly<ChangelogState> {
		return this.state;
	}

	private emit(): void {
		for (const listener of this.listeners) listener(this.state);
	}

	/** 订阅状态变化，返回取消订阅函数。 */
	subscribe(listener: StoreListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	setBackend(backend: BackendType): void {
		if (this.state.backend === backend) return;
		this.state.backend = backend;
		this.emit();
	}

	setMonth(month: string): void {
		if (this.state.selectedMonth === month) return;
		this.state.selectedMonth = month;
		this.emit();
	}

	/** 触发一次全量重算（文件事件 / 定时 / 手动刷新调用）。
	 *  文件事件高频发：防抖 300ms 合并一次，避免 UI 风暴。 */
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	refresh(): void {
		if (this.refreshTimer !== null) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			this.state.refreshSignal++;
			this.emit();
		}, 300);
	}

	setDayFilter(day?: string): void {
		this.state.dayFilter = day;
		this.emit();
	}

	setStatusFilter(statuses?: ChangeStatus[]): void {
		this.state.statusFilter = statuses;
		this.emit();
	}

	/** 清除所有过滤（日报表「清除」胶囊调用）。 */
	clearFilters(): void {
		this.state.dayFilter = undefined;
		this.state.weekFilter = undefined;
		this.state.statusFilter = undefined;
		this.state.sinceOpen = undefined;
		this.emit();
	}

	/** 自上次打开以来：设筛选基准为传入的 ISO 时间戳（面板「自打开以来」胶囊调用）。 */
	setSinceOpen(value?: string): void {
		this.state.sinceOpen = value;
		this.emit();
	}

	/** 本周下钻：设本周起点（周一）为筛选，其余日/周筛选清空。 */
	setWeekFilter(week?: string): void {
		this.state.weekFilter = week;
		this.emit();
	}

	/** 插件卸载时调用：清除刷新防抖定时器并清空订阅，避免 300ms 定时器跨视图泄漏（M6）。 */
	dispose(): void {
		if (this.refreshTimer !== null) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.listeners.clear();
	}
}

function currentMonth(): string {
	const d = new Date();
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	return `${y}-${m}`;
}

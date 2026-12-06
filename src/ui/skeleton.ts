// 看板骨架屏：doRender 异步取数期间插入 shimmer 占位卡，数据就绪后由双缓冲机制无缝替换。
// 仅负责"占位视觉"，不参与任何数据逻辑，渲染完成后被整棵 root 一次性顶替。
//
// 2026-12-05 V6c：骨架**必须与真实布局同构**，否则数据一到就整页跳位——
// 那比白屏更晃眼。真实的落屏顺序是：
//   顶栏卡 → 今天总入口（异步）→ 筛选卡 → 分区一「仓库笔记仪表盘」→ 分区二「仓库变动看板」
// 原来骨架少了「今天」和「筛选卡」，还用了旧分区名，已按真实布局补齐并改名。

/** 占位卡定义：与真实看板分区一一对应的标题与高度，营造"即将加载"的真实感。 */
const SKELETON_SECTIONS: { title: string; height: number; rows: number }[] = [
	{ title: "月份切换 / 后端状态", height: 56, rows: 1 },
	{ title: "今天", height: 96, rows: 2 },
	{ title: "筛选条件（文件夹 / 标签）", height: 48, rows: 1 },
	{ title: "仓库脉搏", height: 96, rows: 2 },
	{ title: "仓库概况", height: 180, rows: 3 },
	{ title: "写作画像", height: 220, rows: 4 },
	{ title: "贡献日历", height: 150, rows: 2 },
	{ title: "本月趋势", height: 160, rows: 3 },
	{ title: "状态分布", height: 140, rows: 2 },
	{ title: "最活跃文件", height: 160, rows: 3 },
	{ title: "周活跃分布", height: 120, rows: 2 },
	{ title: "近半年对比", height: 160, rows: 3 },
	{ title: "导出中心", height: 140, rows: 2 },
];

/** 生成单个 shimmer 占位卡（标题条 + 若干骨架行）。 */
function buildSkeletonCard(sec: { title: string; height: number; rows: number }): HTMLElement {
	const card = document.createElement("div");
	card.className = "vc-skel-card";
	card.style.height = `${sec.height}px`;

	const head = card.createDiv({ cls: "vc-skel-head" });
	head.createSpan({ cls: "vc-skel-dot" });
	head.createSpan({ cls: "vc-skel-title" }).textContent = sec.title;

	const body = card.createDiv({ cls: "vc-skel-body" });
	for (let i = 0; i < sec.rows; i++) {
		const line = body.createDiv({ cls: "vc-skel-line" });
		// 错落宽度，避免呆板
		line.style.width = `${70 + ((i * 37) % 28)}%`;
	}
	return card;
}

/** 生成完整看板骨架屏根节点（竖向卡片流，与真实看板布局一致）。 */
export function buildDashboardSkeleton(): HTMLElement {
	const root = document.createElement("div");
	root.className = "vc-dashboard vc-skeleton";
	root.setAttribute("aria-busy", "true");
	root.setAttribute("aria-label", "加载中");

	// 顶栏占位 + 今天总入口 + 筛选卡（与真实落屏顺序一致，避免数据到达时整页上跳）
	root.appendChild(buildSkeletonCard(SKELETON_SECTIONS[0]));
	root.appendChild(buildSkeletonCard(SKELETON_SECTIONS[1]));
	root.appendChild(buildSkeletonCard(SKELETON_SECTIONS[2]));

	// 分区一：仓库笔记仪表盘（真实标题；分区类名沿用 repo）
	const zoneRepo = root.createDiv({ cls: "vc-dash-zone vc-dash-zone-repo" });
	zoneRepo.createDiv({ cls: "vc-dash-zone-head" }).textContent = "仓库笔记仪表盘";
	for (let i = 3; i <= 7; i++) zoneRepo.appendChild(buildSkeletonCard(SKELETON_SECTIONS[i]));
	root.appendChild(zoneRepo);

	// 分区二：仓库变动看板（真实标题；类名沿用 activity，避免旧 CSS 失效）
	const zoneActivity = root.createDiv({ cls: "vc-dash-zone vc-dash-zone-activity" });
	zoneActivity.createDiv({ cls: "vc-dash-zone-head" }).textContent = "仓库变动看板";
	for (let i = 8; i < SKELETON_SECTIONS.length; i++) {
		zoneActivity.appendChild(buildSkeletonCard(SKELETON_SECTIONS[i]));
	}
	root.appendChild(zoneActivity);

	return root;
}

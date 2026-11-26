// 看板骨架屏：doRender 异步取数期间插入 shimmer 占位卡，数据就绪后由双缓冲机制无缝替换。
// 仅负责"占位视觉"，不参与任何数据逻辑，渲染完成后被整棵 root 一次性顶替。

/** 占位卡定义：与真实看板分区一一对应的标题与高度，营造"即将加载"的真实感。 */
const SKELETON_SECTIONS: { title: string; height: number; rows: number }[] = [
	{ title: "月份切换 / 后端状态", height: 56, rows: 1 },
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

	// 顶栏占位
	root.appendChild(buildSkeletonCard(SKELETON_SECTIONS[0]));

	// 仓库仪表盘区
	const zoneDash = root.createDiv({ cls: "vc-dash-zone vc-dash-zone-repo" });
	zoneDash.createDiv({ cls: "vc-dash-zone-head" }).textContent = "仓库仪表盘";
	for (let i = 1; i <= 5; i++) zoneDash.appendChild(buildSkeletonCard(SKELETON_SECTIONS[i]));
	root.appendChild(zoneDash);

	// 变动监管与导出区
	const zoneOps = root.createDiv({ cls: "vc-dash-zone vc-dash-zone-ops" });
	zoneOps.createDiv({ cls: "vc-dash-zone-head" }).textContent = "变动监管与导出";
	for (let i = 6; i < SKELETON_SECTIONS.length; i++) {
		zoneOps.appendChild(buildSkeletonCard(SKELETON_SECTIONS[i]));
	}
	root.appendChild(zoneOps);

	return root;
}

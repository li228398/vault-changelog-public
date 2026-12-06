/**
 * @jest-environment jsdom
 */

/**
 * 功能菜单「渲染态」可达性护栏 —— 真正把菜单渲染出来，而不是只查目录常量。
 *
 * 背景：用户反馈「增量导出 · 暂存区」在功能菜单里找不到。查证后目录项一直都在且默认置顶，
 * 说明问题出在「菜单渲染态没有任何测试」：目录 / 置顶 / 分区三处逻辑任一出错，
 * 条目就会静默消失，而只读常量的测试永远绿。
 *
 * 断言口径：**每个视图与模态，无论是否置顶，都必须能在渲染结果里找到自己的名字**。
 * 置顶项从位置分区里被跳过是刻意设计（避免搜索重复），因此这里断言的是
 * 「置顶 + 位置分区」两处合起来必须覆盖全集。
 */

import { polyfillDom } from "./_sim-dom";
import { FunctionMenuModal } from "../ui/function-menu-modal";
import { VIEW_CATALOG } from "../views/catalog";
import { MODAL_CATALOG, type ModalGroup } from "../ui/modal-catalog";
import { DEFAULT_PINNED } from "../settings";

polyfillDom();

/** 渲染菜单并返回根容器（onOpen 内是同步渲染）。 */
function renderRoot(settings: Record<string, unknown>): HTMLElement {
	const plugin: any = {
		app: {
			workspace: { getLeavesOfType: () => [] },
			commands: { executeCommandById: () => true },
		},
		settings,
		activateView: async () => {},
	};
	const modal: any = new FunctionMenuModal(plugin);
	// 同 sim-modals：桩里的 Modal 是空类，需补齐运行时字段再调 onOpen
	modal.contentEl = document.createElement("div");
	modal.modalEl = document.createElement("div");
	modal.titleEl = document.createElement("div");
	modal.onOpen();
	return modal.contentEl as HTMLElement;
}

function renderMenu(settings: Record<string, unknown>): string {
	return renderRoot(settings).textContent ?? "";
}

// ── 分区级结构校验（截图核对项「模态工具 · 整理」）────────────────────────────

interface SectionView {
	title: string;
	rows: HTMLElement[];
}

/** 与 function-menu-modal.ts 的 key 约定一致（那边是模块私有常量）。 */
const modalKeyOf = (id: string) => `modal:${id}`;

/**
 * 行 = `.vc-fm-item`。
 * 注意别用「含 data-icon 的后代」判定：置顶区容器本身内含若干行，会被误判成一行，
 * 于是递归被跳过、整块置顶条目从断言里消失（这个坑当场踩过一次）。
 */
const isRow = (el: HTMLElement) => el.classList.contains("vc-fm-item");

/**
 * 按 DOM 顺序切出「分区标题 → 其下条目行」。
 * 非置顶分区与其标题同处一个 body，只能顺序遍历、不能按父节点分组；
 * 置顶区是独立容器（自身无 data-icon），需要递归进去。
 */
function sectionsOf(root: HTMLElement): SectionView[] {
	const body = root.querySelector(".vc-fm-body") as HTMLElement | null;
	const out: SectionView[] = [];
	let cur: SectionView | null = null;
	const visit = (parent: HTMLElement) => {
		for (const el of Array.from(parent.children) as HTMLElement[]) {
			const title = Array.from(el.children).find((c) => c.classList.contains("vc-fm-section"));
			if (title) {
				cur = { title: title.textContent ?? "", rows: [] };
				out.push(cur);
				continue;
			}
			if (el.classList.contains("vc-fm-note")) continue;
			if (isRow(el)) {
				if (cur) cur.rows.push(el);
				continue;
			}
			visit(el); // 置顶区容器 / 其它包装层
		}
	};
	if (body) visit(body);
	return out;
}

const rowText = (row: HTMLElement) => row.children[1] as HTMLElement | undefined;
const rowName = (row: HTMLElement) => rowText(row)?.children[0]?.textContent ?? "";
const rowDesc = (row: HTMLElement) => rowText(row)?.children[1]?.textContent ?? "";
const rowIcon = (row: HTMLElement) => (row.children[0] as HTMLElement | undefined)?.getAttribute("data-icon") ?? "";

/** 用户可见的信息架构顺序：改了实现顺序就必须显式改一次这里。 */
const GROUP_ORDER: ModalGroup[] = ["整理", "重组", "时间与历史", "导出与查重", "报告与分析", "阅读"];

/** 由 MODAL_CATALOG + pinned 派生的模态分区期望结构（不读实现，只读目录）。 */
function expectedModalSections(pinned: string[]): Array<{ title: string; names: string[] }> {
	const set = new Set(pinned);
	const out: Array<{ title: string; names: string[] }> = [];
	const pages = GROUP_ORDER.flatMap((g) =>
		MODAL_CATALOG.filter((m) => m.group === g && m.kind === "page" && !set.has(modalKeyOf(m.id))),
	);
	if (pages.length) out.push({ title: "模态页面", names: pages.map((m) => m.name) });
	for (const g of GROUP_ORDER) {
		const tools = MODAL_CATALOG.filter((m) => m.group === g && m.kind === "tool" && !set.has(modalKeyOf(m.id)));
		if (tools.length) out.push({ title: `模态工具 · ${g}`, names: tools.map((m) => m.name) });
	}
	return out;
}

describe("功能菜单渲染态：条目可达性", () => {
	it("settings.pinned 缺失（老 data.json 无该字段）→ 回退 DEFAULT_PINNED，全集可见", () => {
		const text = renderMenu({});
		for (const v of VIEW_CATALOG) expect(text).toContain(v.name);
		for (const m of MODAL_CATALOG) expect(text).toContain(m.name);
	});

	it("默认置顶下：置顶项与位置分区合起来覆盖全部视图", () => {
		const text = renderMenu({ pinned: [...DEFAULT_PINNED] });
		for (const v of VIEW_CATALOG) expect(text).toContain(v.name);
		for (const m of MODAL_CATALOG) expect(text).toContain(m.name);
	});

	it("置顶列表过期（老版本只存了 1 项）→ 未置顶视图落到各自用途分区，不会消失", () => {
		const text = renderMenu({ pinned: ["view:vault-changelog-dashboard"] });
		for (const v of VIEW_CATALOG) expect(text).toContain(v.name);
		// 整理组此时应有未置顶项 → 分区标题必须出现（不再按位置分）
		expect(text).toContain("整理 · 收件箱与工具");
	});

	it("「增量导出 · 暂存区」视图与其弹窗都在菜单里（用户实测找不到的那一项）", () => {
		const text = renderMenu({ pinned: [...DEFAULT_PINNED] });
		expect(text).toContain("增量导出 · 暂存区");
		expect(text).toContain("增量导出（暂存区）");
	});

	it("VC-27：部分视图被置顶时，原分区提示去首页找，且视图仍恰好一次", () => {
		const text = renderMenu({ pinned: [...DEFAULT_PINNED] });
		expect(text).toContain("另有");
		expect(text).toContain("切到「首页」Tab 即可看到");
		for (const v of VIEW_CATALOG) expect(text).toContain(v.name);
		const root = renderRoot({ pinned: [...DEFAULT_PINNED] });
		const names = sectionsOf(root).flatMap((s) => s.rows.map(rowName));
		for (const v of VIEW_CATALOG) {
			expect(names.filter((n) => n === v.name).length).toBeLessThanOrEqual(1);
		}
	});

	it("某用途分组的视图全被置顶时：给出「已固定到常用」指引，不留空白", () => {
		// 把「整理」组全部置顶（从 VIEW_CATALOG 派生，新增视图也不会让本用例失效）
		const pinned = [
			...DEFAULT_PINNED,
			...VIEW_CATALOG.filter((v) => v.group === "整理").map((v) => `view:${v.type}`),
		];
		const text = renderMenu({ pinned });
		expect(text).toContain("已固定到「首页 · 常用入口」");
		// 搜索态下不展示说明句（避免干扰命中判断）
		const root = renderRoot({ pinned });
		const input = root.querySelector("input") as HTMLInputElement;
		input.value = "暂存";
		input.dispatchEvent(new Event("input"));
		expect(root.textContent ?? "").not.toContain("已固定到「首页 · 常用入口」");
	});

	it("搜索词能命中暂存区（中文关键词，走真实输入框）", () => {
		const root = renderRoot({ pinned: [...DEFAULT_PINNED] });
		for (const q of ["暂存", "增量"]) {
			const input = root.querySelector("input") as HTMLInputElement;
			expect(input).toBeTruthy();
			input.value = q;
			input.dispatchEvent(new Event("input"));
			expect(root.textContent ?? "").toContain("增量导出");
		}
	});
});

describe("功能菜单渲染态：分区结构", () => {
	it("模态分区（模态页面 + 模态工具·主题）与目录派生结构严格一致：不重不漏、顺序一致", () => {
		const pinned = [...DEFAULT_PINNED];
		const rendered = sectionsOf(renderRoot({ pinned })).filter(
			(s) => s.title === "模态页面" || s.title.startsWith("模态工具 · "),
		);
		expect(rendered.map((s) => ({ title: s.title, names: s.rows.map(rowName) }))).toEqual(
			expectedModalSections(pinned),
		);
	});

	it("「模态工具 · 整理」各项与目录逐行核对（名称 / 说明 / 图标 / 星标）", () => {
		const pinned = [...DEFAULT_PINNED];
		const sec = sectionsOf(renderRoot({ pinned })).find((s) => s.title === "模态工具 · 整理");
		expect(sec).toBeTruthy();
		const allTools = MODAL_CATALOG.filter((m) => m.group === "整理" && m.kind === "tool");
		// 基线 5 项 + 笔记体检 + Frontmatter 体检与修复 + 排版整理 = 8 项（「笔记重构」已独立到「重组」组）
		expect(allTools.length).toBe(8);
		const visible = allTools.filter((m) => !pinned.includes(modalKeyOf(m.id)));
		expect(sec!.rows.map(rowName)).toEqual(visible.map((m) => m.name));
		visible.forEach((m, i) => {
			const row = sec!.rows[i];
			expect(rowDesc(row)).toBe(m.desc); // 每项第二行的说明文案
			expect(rowIcon(row)).toBe(m.icon); // 左侧图标接线
			const pin = row.querySelector("button");
			expect(pin).toBeTruthy(); // 右侧星标（固定 / 取消固定到常用）
			expect(pin!.getAttribute("title")).toBe(
				pinned.includes(modalKeyOf(m.id)) ? "取消固定到常用" : "固定到常用",
			);
		});
	});

	it("视图分区按用途分三组，且每个视图恰好出现一次（置顶项不从用途分区重复出现）", () => {
		const pinned = [...DEFAULT_PINNED];
		const secs = sectionsOf(renderRoot({ pinned }));
		const names = secs.flatMap((s) => s.rows.map(rowName));
		for (const v of VIEW_CATALOG) {
			expect(names.filter((n) => n === v.name).length).toBe(1);
		}
		const TITLES: Record<string, string> = {
			首页: "首页 · 开机入口",
			追踪: "追踪 · 变动与检索",
			阅读: "阅读 · 书架与计划",
			整理: "整理 · 收件箱与工具",
		};
		for (const g of ["首页", "追踪", "阅读", "整理"] as const) {
			const title = TITLES[g];
			const sec = secs.find((s) => s.title === title);
			expect(sec).toBeTruthy();
			expect(sec!.rows.length).toBe(
				VIEW_CATALOG.filter((v) => v.group === g && !pinned.includes(`view:${v.type}`)).length,
			);
		}
	});
});

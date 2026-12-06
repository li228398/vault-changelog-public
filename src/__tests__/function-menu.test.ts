import * as fs from "fs";
import * as path from "path";
import { VIEW_CATALOG } from "../views/catalog";
import { MODAL_CATALOG, openModal, type ModalGroup } from "../ui/modal-catalog";

const VALID_SIDES = ["main", "left", "right"] as const;
const VALID_GROUPS_FOR_VIEW = ["首页", "追踪", "阅读", "整理"] as const;
const VALID_GROUPS: ModalGroup[] = [
	"整理",
	"重组",
	"时间与历史",
	"导出与查重",
	"报告与分析",
	"阅读",
];

describe("功能菜单目录（自动派生，避免菜单与代码不同步）", () => {
	it("VIEW_CATALOG：视图数 == registry 实际注册数、type 唯一、side/name/desc/icon 合法", () => {
		// 数据驱动：不再硬编码数量，而是与 views/registry.ts 中实际 registerView 调用数对齐。
		// 新增视图时只要 catalog 与 registry 同步更新，测试自动通过；只改其一则立刻报错，
		// 避免「加一个视图忘了改测试」导致断言破掉（旧版硬编码 9/10 的坑）。
		const registrySrc = fs.readFileSync(
			path.join(__dirname, "../views/registry.ts"),
			"utf8",
		);
		// 2026-11-19：工厂统一走 reg() 包装（打 DOM 自有标记），实际注册数 = reg 调用数。
		const registeredCount = (registrySrc.match(/^\s*reg\(/gm) || []).length;
		expect(registeredCount).toBeGreaterThan(0);
		expect(VIEW_CATALOG.length).toBe(registeredCount);

		const types = new Set(VIEW_CATALOG.map((v) => v.type));
		expect(types.size).toBe(VIEW_CATALOG.length);
		for (const v of VIEW_CATALOG) {
			expect(VALID_SIDES).toContain(v.side);
			expect(VALID_GROUPS_FOR_VIEW).toContain(v.group);
			expect(v.type.length).toBeGreaterThan(0);
			expect(v.name.length).toBeGreaterThan(0);
			expect(v.desc.length).toBeGreaterThan(0);
			expect(v.icon.length).toBeGreaterThan(0);
		}
	});

	it("视图按用途分三组（追踪 / 阅读 / 整理）：每组都有条目，且组数之和 == 视图总数", () => {
		// 2026-11-17 起功能菜单按用途出 Tab，不再按展示位置；展示位置降为行内徽标。
		// 断言覆盖集合与总数，新增视图忘写 group 时 TS 会先红，这里防「某组空掉」。
		for (const g of VALID_GROUPS_FOR_VIEW) {
			expect(VIEW_CATALOG.filter((v) => v.group === g).length).toBeGreaterThan(0);
		}
		expect(
			VALID_GROUPS_FOR_VIEW.reduce((n, g) => n + VIEW_CATALOG.filter((v) => v.group === g).length, 0),
		).toBe(VIEW_CATALOG.length);
	});

	it("MODAL_CATALOG：id 唯一、每个都有 commandId 或 open、group 合法", () => {
		const ids = new Set(MODAL_CATALOG.map((m) => m.id));
		expect(ids.size).toBe(MODAL_CATALOG.length);
		for (const m of MODAL_CATALOG) {
			expect(m.commandId || m.open).toBeTruthy();
			expect(VALID_GROUPS).toContain(m.group);
			expect(m.name.length).toBeGreaterThan(0);
			expect(m.desc.length).toBeGreaterThan(0);
		}
	});

	it("openModal：带 commandId 的条目走 executeCommandById（与命令面板行为一致）", () => {
		const called: string[] = [];
		const fakePlugin: any = {
			app: {
				commands: {
					executeCommandById: (id: string) => {
						called.push(id);
						return Promise.resolve();
					},
				},
			},
		};
		const item = MODAL_CATALOG.find((m) => m.commandId)!;
		openModal(fakePlugin, item);
		expect(called).toContain("vault-changelog:" + item.commandId);
	});

	it("阅读组含「批量切换阅读状态」且 commandId 与命令面板一致", () => {
		const item = MODAL_CATALOG.find((m) => m.id === "batch-reading-status");
		expect(item).toBeTruthy();
		expect(item!.group).toBe("阅读");
		expect(item!.commandId).toBe("batch-switch-reading-status");
	});
});

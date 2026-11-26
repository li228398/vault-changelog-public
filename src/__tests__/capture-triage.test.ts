// 捕获箱分流建议的规则侧单测：重点是「recurse=false 导致箱内文件永远 out-of-scope」这个配置陷阱。
import type VaultChangelog from "../main";
import type { ClassifyRule } from "../core/auto-classify";
import { captureRules, misconfiguredBoxRules } from "../capture-triage";

const rule = (o: Partial<ClassifyRule>): ClassifyRule => ({
	id: o.id ?? "r1",
	name: o.name ?? "规则",
	enabled: o.enabled ?? true,
	order: o.order ?? 0,
	scopes: o.scopes ?? ["收件箱"],
	recurse: o.recurse ?? false,
	match: o.match ?? { kind: "name-contains", keywords: ["周报"] },
	target: o.target ?? "归档/周报",
	createTarget: o.createTarget ?? true,
});

const fakePlugin = (rules: unknown) =>
	({ settings: { autoOrganize: { rules } } } as unknown as VaultChangelog);

describe("捕获箱 · 规则读取", () => {
	it("只保留启用状态的规则", () => {
		const p = fakePlugin([
			rule({ id: "a", enabled: true }),
			rule({ id: "b", enabled: false }),
		]);
		expect(captureRules(p).map((r) => r.id)).toEqual(["a"]);
	});

	it("autoOrganize 缺失或 rules 非数组时安全返回空", () => {
		expect(captureRules({ settings: {} } as unknown as VaultChangelog)).toEqual([]);
		expect(captureRules(fakePlugin("not-an-array"))).toEqual([]);
	});
});

describe("捕获箱 · recurse 配置陷阱检测", () => {
	it("作用域=收件箱 且未勾选含子文件夹 → 判为配置错误", () => {
		const bad = misconfiguredBoxRules([rule({ scopes: ["收件箱"], recurse: false })], "收件箱");
		expect(bad.length).toBe(1);
	});

	it("勾选了含子文件夹 → 正常，不报警", () => {
		expect(
			misconfiguredBoxRules([rule({ scopes: ["收件箱"], recurse: true })], "收件箱").length,
		).toBe(0);
	});

	it("作用域为空（全库）→ 不受 recurse 影响，不报警", () => {
		expect(misconfiguredBoxRules([rule({ scopes: [], recurse: false })], "收件箱").length).toBe(0);
	});

	it("作用域不是捕获箱 → 不误报", () => {
		expect(
			misconfiguredBoxRules([rule({ scopes: ["归档"], recurse: false })], "收件箱").length,
		).toBe(0);
	});

	it("作用域是捕获箱的子目录 → 也算作用到箱内，需提醒", () => {
		expect(
			misconfiguredBoxRules([rule({ scopes: ["收件箱/2026"], recurse: false })], "收件箱").length,
		).toBe(1);
	});

	it("根目录带斜杠也能正确匹配（去首尾斜杠归一化）", () => {
		expect(
			misconfiguredBoxRules([rule({ scopes: ["/收件箱/"], recurse: false })], "/收件箱/").length,
		).toBe(1);
	});
});

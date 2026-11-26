import {
	normalizeTag,
	stemOf,
	inScope,
	matchRule,
	buildClassifyPlan,
	describeMatch,
	isRuleComplete,
	type ClassifyCandidate,
	type ClassifyRule,
	type NameContainsMatch,
	type NameRegexMatch,
	type PropertyMatch,
	type TagMatch,
} from "../core/auto-classify";

function rule(p: Partial<ClassifyRule> & { match: ClassifyRule["match"] }): ClassifyRule {
	return {
		id: p.id ?? "r1",
		name: p.name ?? "规则",
		enabled: p.enabled ?? true,
		order: p.order ?? 0,
		scopes: p.scopes ?? [],
		recurse: p.recurse ?? true,
		match: p.match,
		target: p.target ?? "目标",
		createTarget: p.createTarget ?? false,
	};
}

function cand(p: Partial<ClassifyCandidate> & { path: string }): ClassifyCandidate {
	return {
		path: p.path,
		isFile: p.isFile ?? true,
		tags: p.tags ?? [],
		props: p.props ?? {},
	};
}

describe("auto-classify 小工具", () => {
	it("normalizeTag 去 # 与空白", () => {
		expect(normalizeTag("#项目")).toBe("项目");
		expect(normalizeTag("  ##读书  ")).toBe("读书");
		expect(normalizeTag("")).toBe("");
	});
	it("stemOf 去扩展名；文件夹保留原名", () => {
		expect(stemOf("a/b/封建制.md", true)).toBe("封建制");
		expect(stemOf("a/b/2.1封建制", false)).toBe("2.1封建制");
		expect(stemOf("a/b/无扩展名", true)).toBe("无扩展名");
	});
});

describe("inScope 生效范围", () => {
	const base: ClassifyRule["match"] = { kind: "name-contains", keywords: ["x"] };

	it("scopes 为空表示全库", () => {
		expect(inScope(rule({ match: base, scopes: [] }), "任意/路径/笔记.md")).toBe(true);
	});
	it("scope 内（含子文件夹，recurse=true）", () => {
		const r = rule({ match: base, scopes: ["收件箱"], recurse: true });
		expect(inScope(r, "收件箱/笔记.md")).toBe(true);
		expect(inScope(r, "收件箱/子目录/笔记.md")).toBe(true);
	});
	it("recurse=false 时只作用于直接子项", () => {
		const r = rule({ match: base, scopes: ["收件箱"], recurse: false });
		expect(inScope(r, "收件箱/笔记.md")).toBe(true);
		expect(inScope(r, "收件箱/子目录/笔记.md")).toBe(false);
	});
	it("scope 之外一律不生效（自己分类的文件夹不受干扰）", () => {
		const r = rule({ match: base, scopes: ["收件箱"] });
		expect(inScope(r, "我的笔记/重要/笔记.md")).toBe(false);
		expect(inScope(r, "收件箱备份/笔记.md")).toBe(false);
	});
	it("多个 scope 取并集", () => {
		const r = rule({ match: base, scopes: ["收件箱", "临时区"] });
		expect(inScope(r, "收件箱/笔记.md")).toBe(true);
		expect(inScope(r, "临时区/笔记.md")).toBe(true);
		expect(inScope(r, "别处/笔记.md")).toBe(false);
	});
});

describe("matchRule 匹配条件", () => {
	it("name-contains 命中文件名（不含扩展名），默认忽略大小写", () => {
		const r = rule({ match: { kind: "name-contains", keywords: ["周报"] } });
		expect(matchRule(r, cand({ path: "a/2026周报.md" }))).toBe(true);
		expect(matchRule(r, cand({ path: "a/ monthly REPORT .md" }))).toBe(false);
		const ci = rule({ match: { kind: "name-contains", keywords: ["report"] } });
		expect(matchRule(ci, cand({ path: "a/Monthly Report.md" }))).toBe(true);
	});
	it("name-contains 不会因扩展名命中", () => {
		const r = rule({ match: { kind: "name-contains", keywords: ["md"] } });
		expect(matchRule(r, cand({ path: "a/笔记.md" }))).toBe(false);
	});
	it("name-regex 正则匹配", () => {
		const r = rule({ match: { kind: "name-regex", pattern: "^\\d{4}-" } });
		expect(matchRule(r, cand({ path: "a/2026-01-01.md" }))).toBe(true);
		expect(matchRule(r, cand({ path: "a/随笔.md" }))).toBe(false);
	});
	it("name-regex 非法正则不抛异常，返回 false", () => {
		const r: ClassifyRule = rule({ id: "bad", match: { kind: "name-regex", pattern: "([a-" } });
		expect(matchRule(r, cand({ path: "a/x.md" }))).toBe(false);
	});
	it("tag 命中任意一个（默认）", () => {
		const m: TagMatch = { kind: "tag", tags: ["#项目", "读书"] };
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", tags: ["项目"] }))).toBe(true);
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", tags: ["读书"] }))).toBe(true);
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", tags: ["其它"] }))).toBe(false);
	});
	it("tag requireAll 需全部命中", () => {
		const m: TagMatch = { kind: "tag", tags: ["项目", "读书"], requireAll: true };
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", tags: ["项目", "读书"] }))).toBe(true);
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", tags: ["项目"] }))).toBe(false);
	});
	it("property 等于 / 包含", () => {
		const eq: PropertyMatch = { kind: "property", key: "类型", value: "读书笔记" };
		expect(matchRule(rule({ match: eq }), cand({ path: "a/x.md", props: { 类型: "读书笔记" } }))).toBe(true);
		expect(matchRule(rule({ match: eq }), cand({ path: "a/x.md", props: { 类型: "工作" } }))).toBe(false);
		expect(matchRule(rule({ match: eq }), cand({ path: "a/x.md", props: {} }))).toBe(false);

		const ct: PropertyMatch = { kind: "property", key: "标题", value: "周报", op: "contains" };
		expect(matchRule(rule({ match: ct }), cand({ path: "a/x.md", props: { 标题: "第三季度周报" } }))).toBe(true);
	});
	it("property 数组属性任一元素命中即可", () => {
		const m: PropertyMatch = { kind: "property", key: "tags", value: "项目" };
		expect(matchRule(rule({ match: m }), cand({ path: "a/x.md", props: { tags: ["项目", "读书"] } }))).toBe(true);
	});
});

describe("buildClassifyPlan 移动计划", () => {
	it("命中规则的文件被移动到目标文件夹", () => {
		const r = rule({
			id: "r1",
			name: "周报归档",
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "收件箱/2026周报.md" }), cand({ path: "收件箱/随笔.md" })],
			existingPaths: ["收件箱/2026周报.md", "收件箱/随笔.md", "归档/周报"],
			existingFolders: ["收件箱", "归档/周报"],
		});
		expect(plan.moves).toHaveLength(1);
		expect(plan.moves[0].to).toBe("归档/周报/2026周报.md");
		expect(plan.skipped[0].reason).toBe("no-match");
	});

	it("不在任何 scope 内的文件永不移动（自己分类的文件夹安全）", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			scopes: ["收件箱"],
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "我的笔记/2026周报.md" })],
			existingPaths: ["我的笔记/2026周报.md", "归档/周报"],
			existingFolders: ["我的笔记", "归档/周报"],
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.skipped[0].reason).toBe("out-of-scope");
	});

	it("目标已存在同名文件 → 跳过，绝不覆盖", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md", "归档/周报/2026周报.md"],
			existingFolders: ["收件箱", "归档/周报"],
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.skipped[0].reason).toBe("target-exists");
	});

	it("同批两个同名文件撞同一目标 → 第二个跳过", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "收件箱/2026周报.md" }), cand({ path: "草稿/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md", "草稿/2026周报.md"],
			existingFolders: ["收件箱", "草稿", "归档/周报"],
		});
		expect(plan.moves).toHaveLength(1);
		expect(plan.skipped.filter((s) => s.reason === "target-exists")).toHaveLength(1);
	});

	it("目标文件夹不存在：未开 createTarget → 跳过；开启 → 列入待创建", () => {
		const mk = (createTarget: boolean) =>
			rule({
				match: { kind: "name-contains", keywords: ["周报"] },
				target: "归档/周报",
				createTarget,
			});
		const a = buildClassifyPlan({
			rules: [mk(false)],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱"],
		});
		expect(a.moves).toHaveLength(0);
		expect(a.skipped[0].reason).toBe("no-target");

		const b = buildClassifyPlan({
			rules: [mk(true)],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱"],
		});
		expect(b.moves).toHaveLength(1);
		expect(b.missingTargets).toEqual(["归档/周报"]);
	});

	it("目标路径是同名文件（而非文件夹）→ 跳过，不把笔记移进非法路径", () => {
		// 「归档/周报」是一个已存在的**文件**；即使开了 createTarget 也不能把它当目录，
		// 否则会把笔记移进「归档/周报/2026周报.md」这种文件路径下的非法层级。
		const plan = buildClassifyPlan({
			rules: [
				rule({
					match: { kind: "name-contains", keywords: ["周报"] },
					target: "归档/周报",
					createTarget: true,
				}),
			],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md", "归档/周报"],
			existingFolders: ["收件箱", "归档"],
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.missingTargets).toEqual([]);
		expect(plan.skipped[0].reason).toBe("target-is-file");
	});

	it("已经在目标文件夹里的文件不再移动", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "归档/周报/2026周报.md" })],
			existingPaths: ["归档/周报/2026周报.md"],
			existingFolders: ["归档/周报"],
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.skipped[0].reason).toBe("already-there");
	});

	it("带排除标签的文件不参与分类", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "收件箱/2026周报.md", tags: ["归档锁定"] })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱", "归档/周报"],
			opts: { excludedTags: ["归档锁定"] },
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.skipped[0].reason).toBe("excluded-tag");
	});

	it("规则按 order 升序，先命中的先移动", () => {
		const low = rule({
			id: "second",
			name: "第二",
			order: 10,
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/乙",
		});
		const high = rule({
			id: "first",
			name: "第一",
			order: 1,
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/甲",
		});
		const plan = buildClassifyPlan({
			rules: [low, high],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱", "归档/甲", "归档/乙"],
		});
		expect(plan.moves[0].ruleId).toBe("first");
		expect(plan.moves[0].to).toBe("归档/甲/2026周报.md");
	});

	it("禁用的规则不生效", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
			enabled: false,
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱", "归档/周报"],
		});
		expect(plan.moves).toHaveLength(0);
	});

	it("非法正则规则被标记，不会误伤其它规则", () => {
		const bad: ClassifyRule = rule({
			id: "bad",
			match: { kind: "name-regex", pattern: "([a-" },
			target: "归档/坏",
		});
		const good = rule({
			id: "good",
			order: 5,
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/好",
		});
		const plan = buildClassifyPlan({
			rules: [bad, good],
			candidates: [cand({ path: "收件箱/2026周报.md" })],
			existingPaths: ["收件箱/2026周报.md"],
			existingFolders: ["收件箱", "归档/好"],
		});
		expect(plan.badRules).toEqual(["bad"]);
		expect(plan.moves[0].ruleId).toBe("good");
	});

	it("文件夹不会被移动到自己的子树里", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["古典"] },
			target: "A永久笔记/2古典与帝国/子目录",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [cand({ path: "A永久笔记/2古典与帝国", isFile: false })],
			existingPaths: ["A永久笔记/2古典与帝国"],
			existingFolders: ["A永久笔记", "A永久笔记/2古典与帝国/子目录"],
		});
		expect(plan.moves).toHaveLength(0);
		expect(plan.skipped[0].reason).toBe("into-self");
	});

	it("单次移动数量上限，超出部分标记 limit", () => {
		const r = rule({
			match: { kind: "name-contains", keywords: ["周报"] },
			target: "归档/周报",
		});
		const plan = buildClassifyPlan({
			rules: [r],
			candidates: [
				cand({ path: "收件箱/1周报.md" }),
				cand({ path: "收件箱/2周报.md" }),
				cand({ path: "收件箱/3周报.md" }),
			],
			existingPaths: ["收件箱/1周报.md", "收件箱/2周报.md", "收件箱/3周报.md"],
			existingFolders: ["收件箱", "归档/周报"],
			opts: { maxMoves: 2 },
		});
		expect(plan.moves).toHaveLength(2);
		expect(plan.skipped.filter((s) => s.reason === "limit")).toHaveLength(1);
	});
});

describe("规则描述与完整性校验", () => {
	it("describeMatch 输出人类可读摘要", () => {
		const nc: NameContainsMatch = { kind: "name-contains", keywords: ["周报", "月报"] };
		expect(describeMatch(nc)).toContain("周报");
		const rx: NameRegexMatch = { kind: "name-regex", pattern: "^\\d{4}" };
		expect(describeMatch(rx)).toContain("^\\d{4}");
		const tg: TagMatch = { kind: "tag", tags: ["#项目"] };
		expect(describeMatch(tg)).toBe("标签 #项目");
		const pr: PropertyMatch = { kind: "property", key: "类型", value: "读书" };
		expect(describeMatch(pr)).toBe("类型 等于 读书");
	});
	it("isRuleComplete 拦截未填完整的规则", () => {
		expect(isRuleComplete(rule({ match: { kind: "name-contains", keywords: [] } }))).toBe(false);
		expect(isRuleComplete(rule({ match: { kind: "name-contains", keywords: ["周报"] } }))).toBe(true);
		expect(isRuleComplete(rule({ match: { kind: "name-regex", pattern: "  " } }))).toBe(false);
		expect(isRuleComplete(rule({ match: { kind: "tag", tags: [""] } }))).toBe(false);
		expect(
			isRuleComplete(rule({ match: { kind: "property", key: "类型", value: "" } })),
		).toBe(false);
		expect(isRuleComplete(rule({ match: { kind: "name-contains", keywords: ["a"] }, target: "" }))).toBe(false);
	});
});

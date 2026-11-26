import {
	buildOrganizePlan,
	dedupeRoots,
	isIgnored,
	resolvePath,
	type OrganizeOptions,
} from "../commands/auto-organize";
import type { ClassifyCandidate, ClassifyRule } from "../core/auto-classify";
import { DEFAULT_NUMBERING_CONFIG, dirnameOf, joinPath } from "../core/auto-number";

const ROOT = "A永久笔记";

function cand(p: Partial<ClassifyCandidate> & { path: string }): ClassifyCandidate {
	return {
		path: p.path,
		isFile: p.isFile ?? true,
		tags: p.tags ?? [],
		props: p.props ?? {},
	};
}

function opts(p: Partial<OrganizeOptions>): OrganizeOptions {
	return {
		classify: true,
		numbering: "none",
		rules: [],
		numberingConfig: { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT] },
		maxMoves: 200,
		excludedTags: [],
		...p,
	};
}

function rule(p: Partial<ClassifyRule> & { match: ClassifyRule["match"] }): ClassifyRule {
	return {
		id: "r1",
		name: "周报归档",
		enabled: true,
		order: 0,
		scopes: [],
		recurse: true,
		match: p.match,
		target: p.target ?? "目标",
		createTarget: p.createTarget ?? false,
	};
}

describe("auto-organize 小工具", () => {
	it("isIgnored 命中自身与子路径", () => {
		expect(isIgnored(".obsidian/x.md", [".obsidian"])).toBe(true);
		expect(isIgnored("笔记/.obsidian", [".obsidian"])).toBe(false);
		expect(isIgnored("笔记/x.md", [".obsidian", ".trash"])).toBe(false);
	});
	it("dedupeRoots 去掉被覆盖的嵌套根，并按长度升序", () => {
		expect(dedupeRoots(["A/B", "A", "C"])).toEqual(["A", "C"]);
		expect(dedupeRoots([])).toEqual([]);
	});
	it("resolvePath 逐级把旧路径替换成新路径", () => {
		const remap = new Map<string, string>([
			["A/2古典", "A/5古典"],
			["A/2古典/2.1封建", "A/5古典/5.1封建"],
		]);
		expect(resolvePath("A/2古典/2.1封建/2.1.1笔记.md", remap)).toBe(
			"A/5古典/5.1封建/2.1.1笔记.md",
		);
		expect(resolvePath("A/别的/笔记.md", remap)).toBe("A/别的/笔记.md");
	});
	it("resolvePath：文件夹移到更深路径后，子孙路径跟随平移", () => {
		// 分类场景：文件夹 Foo → Bar/Foo（路径变深）。其子文件应解析到移动后的
		// Bar/Foo/a.md，而非残留旧路径 Foo/a.md（修复前会误判「源路径不存在」→ 假失败）。
		const remap = new Map<string, string>([["Foo", "Bar/Foo"]]);
		expect(resolvePath("Foo/a.md", remap)).toBe("Bar/Foo/a.md");
		// to 的父目录段若也是被移动后的新前缀，同样要整体平移
		const remap2 = new Map<string, string>([["Targets", "Archive/Targets"]]);
		expect(resolvePath("Targets/X", remap2)).toBe("Archive/Targets/X");
	});
});

describe("buildOrganizePlan 分类 + 编号联动", () => {
	const tree = [
		cand({ path: `${ROOT}/2古典与帝国`, isFile: false }),
		cand({ path: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`, isFile: false }),
		cand({ path: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1封建制.md` }),
		cand({ path: `${ROOT}/收件箱`, isFile: false }),
		cand({ path: `${ROOT}/收件箱/周报.md` }),
	];
	const paths = tree.map((c) => c.path);
	const folders = tree.filter((c) => !c.isFile).map((c) => c.path);

	it("移动后按新父目录分配编号（默认 renumberOnMove）", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "assign",
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
					}),
				],
			}),
		});
		expect(plan.steps).toHaveLength(1);
		const s = plan.steps[0];
		expect(s.kind).toBe("move+rename");
		expect(s.from).toBe(`${ROOT}/收件箱/周报.md`);
		expect(s.to).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.2周报.md`);
		expect(s.seq).toEqual([2, 1, 2]);
		expect(s.ruleName).toBe("周报归档");
	});

	it("renumberOnMove=false 时只移动不编号", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "assign",
				numberingConfig: { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT], renumberOnMove: false },
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
					}),
				],
			}),
		});
		expect(plan.steps[0].kind).toBe("move");
		expect(plan.steps[0].to).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/周报.md`);
	});
	it("renumberOnMove=false 时编号照常执行，仅冻结被移动的项（修复门控过严）", () => {
		// 旧实现：分类开启 + renumberOnMove=false → 整轮编号被关掉，
		// 连没被移动的错位编号也一并漏掉（门控过严）。
		// 期望：错位编号照常重挂父目录前缀；被分类移动过的项保持原名（冻结，不发号）。
		const tree = [
			cand({ path: `${ROOT}/2古典与帝国`, isFile: false }),
			cand({ path: `${ROOT}/2古典与帝国/3.3.3错位笔记.md` }),
			cand({ path: `${ROOT}/收件箱`, isFile: false }),
			cand({ path: `${ROOT}/收件箱/周报.md` }),
		];
		const paths = tree.map((c) => c.path);
		const folders = tree.filter((c) => !c.isFile).map((c) => c.path);
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "refix",
				numberingConfig: { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT], renumberOnMove: false },
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国`,
					}),
				],
			}),
		});
		const stepOf = (from: string) => plan.steps.find((s) => s.from === from);
		// 未被移动的错位编号：照常重算（前缀重挂为父目录的 2.3）
		expect(stepOf(`${ROOT}/2古典与帝国/3.3.3错位笔记.md`)?.to).toBe(
			`${ROOT}/2古典与帝国/2.3错位笔记.md`,
		);
		// 被分类移动过的项：只移动、保持原名（冻结，不重新发号）
		const moved = stepOf(`${ROOT}/收件箱/周报.md`);
		expect(moved?.kind).toBe("move");
		expect(moved?.to).toBe(`${ROOT}/2古典与帝国/周报.md`);
		// 冻结是刻意保持原名，不应计入「跳过」统计
		expect(plan.numberingSkipped.map((s) => s.reason)).not.toContain("frozen");
	});
	it("分类文件夹+子孙文件：执行层 resolvePath 能定位到移动后的子项（修复深度升序假失败）", () => {
		// 场景：文件夹「收件箱/项目A」被分类到「归档/项目A」（路径变深），
		// 其下「设计.md」被另一条规则分类到「归档/素材/设计.md」。
		// 执行时文件夹先落定（深度升序），子文件 from 必须解析成「归档/项目A/设计.md」，
		// 修复前会残留旧路径「收件箱/项目A/设计.md」导致「源路径不存在」假失败。
		const tree = [
			cand({ path: "收件箱/项目A", isFile: false }),
			cand({ path: "收件箱/项目A/设计.md" }),
			cand({ path: "收件箱/项目A/说明.md" }),
		];
		const paths = tree.map((c) => c.path);
		const folders = tree.filter((c) => !c.isFile).map((c) => c.path);
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "none",
				rules: [
					rule({
						id: "rFolder",
						name: "项目归档",
						match: { kind: "name-contains", keywords: ["项目A"] },
						scopes: ["收件箱"],
						target: "归档",
						createTarget: true,
					}),
					rule({
						id: "rDesign",
						name: "设计素材",
						match: { kind: "name-contains", keywords: ["设计"] },
						scopes: ["收件箱"],
						target: "归档/素材",
						createTarget: true,
					}),
				],
			}),
		});
		// 计划应含：文件夹自身 + 命中「设计」的子文件；「说明」不命中故跳过
		expect(plan.steps.map((s) => s.from)).toEqual([
			"收件箱/项目A",
			"收件箱/项目A/设计.md",
		]);
		// 模拟 applyOrganize 的「深度升序 + resolvePath」执行顺序
		const remap = new Map<string, string>();
		const ordered = [...plan.steps].sort(
			(a, b) =>
				a.from.split("/").length - b.from.split("/").length || a.from.localeCompare(b.from),
		);
		const resolved: { from: string; to: string }[] = [];
		for (const s of ordered) {
			const from = resolvePath(s.from, remap);
			const name = s.to.split("/").pop() ?? "";
			const parent = dirnameOf(s.to);
			const to = parent ? joinPath(resolvePath(parent, remap), name) : name;
			remap.set(s.from, to);
			resolved.push({ from, to });
		}
		// 文件夹先落定：收件箱/项目A → 归档/项目A
		expect(resolved[0]).toEqual({ from: "收件箱/项目A", to: "归档/项目A" });
		// 子文件 from 必须解析到移动后的「归档/项目A/设计.md」，而非残留「收件箱/项目A/设计.md」
		expect(resolved[1].from).toBe("归档/项目A/设计.md");
		expect(resolved[1].to).toBe("归档/素材/设计.md");
	});

	it("未编号的草稿/PDF 不会被分类规则顺手上号", () => {
		const withNoise = [
			...tree,
			cand({ path: `${ROOT}/收件箱/随手草稿.md` }),
			cand({ path: `${ROOT}/收件箱/参考资料.pdf` }),
		];
		const plan = buildOrganizePlan({
			candidates: withNoise,
			existingPaths: withNoise.map((c) => c.path),
			existingFolders: folders,
			opts: opts({
				numbering: "assign",
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
					}),
				],
			}),
		});
		// 只有周报被移动+编号，草稿与 PDF 原样不动
		expect(plan.steps.map((s) => s.from)).toEqual([`${ROOT}/收件箱/周报.md`]);
	});

	it("纯编号模式（classify=false）只重命名，不移动", () => {
		const broken = [
			cand({ path: `${ROOT}/2古典与帝国`, isFile: false }),
			cand({ path: `${ROOT}/2古典与帝国/2.1封建`, isFile: false }),
			cand({ path: `${ROOT}/2古典与帝国/2.1封建/3.3.3错位笔记.md` }),
		];
		const plan = buildOrganizePlan({
			candidates: broken,
			existingPaths: broken.map((c) => c.path),
			existingFolders: broken.filter((c) => !c.isFile).map((c) => c.path),
			opts: opts({ classify: false, numbering: "refix" }),
		});
		expect(plan.steps).toHaveLength(1);
		expect(plan.steps[0].kind).toBe("rename");
		expect(plan.steps[0].to).toBe(`${ROOT}/2古典与帝国/2.1封建/2.1.3错位笔记.md`);
	});

	it("父目录与子项同时改名时，steps 按深度升序（父先子后）", () => {
		// 父目录 9.9 是错位编号（顶层应为 1 段）→ 重挂为 9，子项前缀随之同步
		const items = [
			cand({ path: `${ROOT}/9.9古典与帝国`, isFile: false }),
			cand({ path: `${ROOT}/9.9古典与帝国/1.1封建`, isFile: false }),
			cand({ path: `${ROOT}/9.9古典与帝国/1.1封建/1.1.1笔记.md` }),
		];
		const plan = buildOrganizePlan({
			candidates: items,
			existingPaths: items.map((c) => c.path),
			existingFolders: items.filter((c) => !c.isFile).map((c) => c.path),
			opts: opts({ classify: false, numbering: "refix" }),
		});
		expect(plan.steps).toHaveLength(3);
		// 深度升序：先父目录，再子目录，最后文件
		const depths = plan.steps.map((s) => s.from.split("/").length);
		expect(depths).toEqual([...depths].sort((a, b) => a - b));

		const basename = (p: string) => p.split("/").pop();
		expect(basename(plan.steps[0].to)).toBe("9古典与帝国");
		expect(basename(plan.steps[1].to)).toBe("9.1封建");
		expect(basename(plan.steps[2].to)).toBe("9.1.1笔记.md");
		// 父目录被改名后，子项的 to 直接指向改名后的父目录（不再依赖运行时 resolvePath 兜底）
		expect(plan.steps[1].to).toBe(`${ROOT}/9古典与帝国/9.1封建`);
	});

	it("未编号文件夹的子树整体跳过，不会被连带改名", () => {
		const items = [
			cand({ path: `${ROOT}/临时区`, isFile: false }),
			cand({ path: `${ROOT}/临时区/5.5.5暂存笔记.md` }),
		];
		const plan = buildOrganizePlan({
			candidates: items,
			existingPaths: items.map((c) => c.path),
			existingFolders: [`${ROOT}/临时区`],
			opts: opts({ classify: false, numbering: "refix" }),
		});
		expect(plan.steps).toHaveLength(0);
	});

	it("需要新建的目标文件夹进入 createFolders", () => {
		const items = [cand({ path: `${ROOT}/收件箱/周报.md` }), cand({ path: `${ROOT}/收件箱`, isFile: false })];
		const plan = buildOrganizePlan({
			candidates: items,
			existingPaths: items.map((c) => c.path),
			existingFolders: [`${ROOT}/收件箱`],
			opts: opts({
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/归档/周报`,
						createTarget: true,
					}),
				],
			}),
		});
		expect(plan.createFolders).toEqual([`${ROOT}/归档/周报`]);
		expect(plan.stats.toCreate).toBe(1);
	});

	it("没有规则且 numbering=none 时不产生任何改动", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts(),
		});
		expect(plan.steps).toHaveLength(0);
	});

	it("未配置编号根时，编号阶段整体跳过", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "assign",
				numberingConfig: { ...DEFAULT_NUMBERING_CONFIG, roots: [] },
			}),
		});
		expect(plan.steps).toHaveLength(0);
		expect(plan.numberingSkipped).toHaveLength(0);
	});

	it("stats 统计移动 / 重命名 / 新建数量", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				numbering: "assign",
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
					}),
				],
			}),
		});
		expect(plan.stats).toEqual({ moved: 1, renamed: 1, toCreate: 0 });
	});

	it("分类跳过的项记录在 classifySkipped", () => {
		const plan = buildOrganizePlan({
			candidates: tree,
			existingPaths: paths,
			existingFolders: folders,
			opts: opts({
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["周报"] },
						scopes: [`${ROOT}/收件箱`],
						target: `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
					}),
				],
			}),
		});
		const noMatch = plan.classifySkipped.filter((s) => s.reason === "no-match");
		expect(noMatch.length).toBeGreaterThan(0);
	});

	it("分类移动文件夹后，其子孙文件的编号按新位置重算（修复子孙残留旧前缀）", () => {
		// 场景：文件夹「1工作/1.1设计」被分类到「2归档/1.1设计」（路径变深 + 父目录编号从 1 变 2）。
		// 其下「1.1.1稿A.md / 1.1.2稿B.md」必须跟随到新位置，并把前缀从 1.1.x 同步为 2.1.x。
		// 修复前：子孙仍以旧父目录路径进入编号阶段 → 找不到移动后的父目录 → 整棵跳过，残留旧前缀。
		const ftree = [
			cand({ path: `${ROOT}/1工作`, isFile: false }),
			cand({ path: `${ROOT}/1工作/1.1设计`, isFile: false }),
			cand({ path: `${ROOT}/1工作/1.1设计/1.1.1稿A.md` }),
			cand({ path: `${ROOT}/1工作/1.1设计/1.1.2稿B.md` }),
			cand({ path: `${ROOT}/2归档`, isFile: false }),
		];
		const fpaths = ftree.map((c) => c.path);
		const ffolders = ftree.filter((c) => !c.isFile).map((c) => c.path);
		const plan = buildOrganizePlan({
			candidates: ftree,
			existingPaths: fpaths,
			existingFolders: ffolders,
			opts: opts({
				numbering: "refix",
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["设计"] },
						target: `${ROOT}/2归档`,
						createTarget: true,
					}),
				],
			}),
		});
		const stepOf = (from: string) => plan.steps.find((s) => s.from === from);
		// 文件夹自身：移动到「2归档」下并重挂前缀 2.1
		expect(stepOf(`${ROOT}/1工作/1.1设计`)?.to).toBe(`${ROOT}/2归档/2.1设计`);
		// 子孙文件必须跟随到新位置并同步前缀
		expect(stepOf(`${ROOT}/1工作/1.1设计/1.1.1稿A.md`)?.to).toBe(
			`${ROOT}/2归档/2.1设计/2.1.1稿A.md`,
		);
		expect(stepOf(`${ROOT}/1工作/1.1设计/1.1.2稿B.md`)?.to).toBe(
			`${ROOT}/2归档/2.1设计/2.1.2稿B.md`,
		);
	});

	it("renumberOnMove=false：被移动文件夹冻结原名，其子孙仍按新位置正确继承前缀", () => {
		// 冻结只针对「被移动的项自身」保持原名；其子孙（未单独移动）应正常按父目录前缀重算。
		const ftree = [
			cand({ path: `${ROOT}/1工作`, isFile: false }),
			cand({ path: `${ROOT}/1工作/1.1设计`, isFile: false }),
			cand({ path: `${ROOT}/1工作/1.1设计/1.1.1稿A.md` }),
			cand({ path: `${ROOT}/2归档`, isFile: false }),
		];
		const fpaths = ftree.map((c) => c.path);
		const ffolders = ftree.filter((c) => !c.isFile).map((c) => c.path);
		const plan = buildOrganizePlan({
			candidates: ftree,
			existingPaths: fpaths,
			existingFolders: ffolders,
			opts: opts({
				numbering: "refix",
				numberingConfig: { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT], renumberOnMove: false },
				rules: [
					rule({
						match: { kind: "name-contains", keywords: ["设计"] },
						target: `${ROOT}/2归档`,
						createTarget: true,
					}),
				],
			}),
		});
		const stepOf = (from: string) => plan.steps.find((s) => s.from === from);
		// 文件夹：冻结 → 只移动、保持原名 1.1设计（不动它的错位前缀）
		expect(stepOf(`${ROOT}/1工作/1.1设计`)?.to).toBe(`${ROOT}/2归档/1.1设计`);
		// 子孙（1.1.1稿A.md）相对冻结后的父目录 1.1设计 仍是合法编号 → 随文件夹一起迁移，
		// 无需单独步骤（ride along）；若被显式改号才会单列步骤。验证没有产生孤儿步骤。
		expect(stepOf(`${ROOT}/1工作/1.1设计/1.1.1稿A.md`)).toBeUndefined();
	});
});

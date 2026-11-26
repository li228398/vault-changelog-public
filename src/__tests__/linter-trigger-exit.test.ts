import { LinterManager } from "../commands/linter";
import { DEFAULT_LINT_SETTINGS } from "../settings";

/**
 * BH-11 回归（2026-10-29）：排版整理「关闭文档后才触发」。
 *
 * 用户两次反馈「我正看着文档突然触发了，影响我阅读和整理」。
 * 第一次（10-28）只修了「旧数据被错误迁移成 save 模式」。
 * 第二次定位到的真根因是**判据选错**：原先用 `getActiveViewOfType(MarkdownView)` 比路径，
 * 而它只认「当前焦点所在的编辑器」—— 用户把焦点移到侧栏 / 大纲 / 设置面板时返回 null，
 * 守卫失效，正在看的那篇照样被排版。
 *
 * 现在的判据是「只要还有任何 markdown leaf 在显示这篇，就当用户没关掉」。
 */
function makeManager(opts: {
	/** 当前有 leaf 在显示的文件路径。 */
	openPaths: string[];
	/** 焦点所在 markdown 文件（null = 焦点在侧栏 / 大纲 / 设置）。 */
	activePath: string | null;
	autoMode?: "save" | "exit";
}) {
	const files = new Map<string, { path: string; extension: string }>();
	for (const p of opts.openPaths) files.set(p, { path: p, extension: "md" });

	const plugin: any = {
		settings: {
			ignoreFolders: [],
			linter: {
				...DEFAULT_LINT_SETTINGS,
				enabled: true,
				autoMode: opts.autoMode ?? "exit",
				ignoreFolders: [],
				inheritGlobalIgnore: false,
			},
		},
		app: {
			workspace: {
				getLeavesOfType: (type: string) =>
					type === "markdown"
						? opts.openPaths.map((p) => ({ view: { file: { path: p, extension: "md" } } }))
						: [],
				getActiveViewOfType: () =>
					opts.activePath
						? { file: { path: opts.activePath, extension: "md" } }
						: null,
			},
			vault: {
				getAbstractFileByPath: (p: string) => files.get(p) ?? null,
			},
		},
	};
	const mgr = new LinterManager(plugin);
	return { mgr, plugin };
}

/** 已排进防抖队列（= 即将被整理）的文件数。 */
const queued = (mgr: LinterManager): number => (mgr as any).timers.size;

describe("BH-11 排版整理只在真正关闭文档后触发", () => {
	it("文件仍有 leaf 打开 → 不排入整理队列", () => {
		const { mgr } = makeManager({ openPaths: ["a.md"], activePath: "a.md" });
		mgr.schedule({ path: "a.md", extension: "md" } as any);
		expect(queued(mgr)).toBe(0);
		mgr.dispose();
	});

	it("回归：焦点在侧栏（getActiveViewOfType 返回 null）但文件还开着 → 仍不整理", () => {
		// 这是用户「我正看着文档突然触发」的真正来源
		const { mgr } = makeManager({ openPaths: ["a.md"], activePath: null });
		mgr.schedule({ path: "a.md", extension: "md" } as any);
		expect(queued(mgr)).toBe(0);
		mgr.dispose();
	});

	it("文件已真正关闭（没有任何 leaf 显示它）→ 排入整理队列", () => {
		const { mgr } = makeManager({ openPaths: ["b.md"], activePath: "b.md" });
		mgr.schedule({ path: "a.md", extension: "md" } as any);
		expect(queued(mgr)).toBe(1);
		mgr.dispose();
	});

	it("「保存时整理」模式不受关闭守卫限制（该模式本来就边保存边整理）", () => {
		const { mgr } = makeManager({
			openPaths: ["a.md"],
			activePath: "a.md",
			autoMode: "save",
		});
		mgr.schedule({ path: "a.md", extension: "md" } as any);
		expect(queued(mgr)).toBe(1);
		mgr.dispose();
	});

	it("切走动作被守卫拒掉时，脏标记必须留着（否则这篇从此再不会被整理）", () => {
		const { mgr } = makeManager({ openPaths: ["a.md"], activePath: "a.md" });
		mgr.onEditorChange({ path: "a.md", extension: "md" } as any);
		expect((mgr as any).dirty.has("a.md")).toBe(true);
		// 焦点挪到侧栏：active-leaf-change 触发，但 a.md 仍开着
		mgr.onActiveLeafChange();
		expect(queued(mgr)).toBe(0);
		expect((mgr as any).dirty.has("a.md")).toBe(true); // 脏标记没被提前吃掉
		mgr.dispose();
	});

	it("onEditorChange 只在 exit 模式标脏", () => {
		const { mgr: saveMgr } = makeManager({
			openPaths: ["a.md"],
			activePath: "a.md",
			autoMode: "save",
		});
		saveMgr.onEditorChange({ path: "a.md", extension: "md" } as any);
		expect((saveMgr as any).dirty.has("a.md")).toBe(false);
		saveMgr.dispose();
	});
});

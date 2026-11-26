// 空态用法护栏（2026-10-04 L1-f 建立）：**冻结存量，禁止新增块级空态裸类**。
//
// 背景：仓库里早已有统一空态组件 `ui/empty-state.ts`（`buildEmptyState`：图标 + 主文案 + 副文案 + 可选按钮），
// 但老视图与模态仍散用 `.vc-empty` / `.vc-er-empty` / … 等裸类，于是同一件事存在两条路径
// （组件带图标、裸类是纯文字居中），观感不一。本测试不要求立刻迁完，只保证：
//   **块级空态（A 档那 9 个类）只能用组件写**，存量文件按名单逐步减少。
//
// 范围说明：只盯 A 档（视图/模态级空态）。B 档的小提示（`vc-scope-empty` / `vc-cache-empty` …）
// 与结构性占位（`vc-diff-empty` / `vc-heat-blank`）**不在本护栏内** —— 它们不该套用组件的大图标排版。
import * as fs from "fs";
import * as path from "path";

const SRC = path.join(__dirname, "..");

/** A 档（视图 / 模态级空态）类名 —— 与 styles.css 的统一空态规则、buildEmptyState 的适用面一致。 */
const MAJOR_EMPTY_CLASSES = [
	"vc-empty",
	"vc-ul-empty",
	"vc-dpr-empty",
	"vc-tc-empty",
	"vc-inbox-empty",
	"vc-log-empty",
	"vc-tree-empty",
	"vc-er-empty",
	"vc-today-empty",
];

/**
 * 存量名单：这些文件仍在用 A 档裸类。**只允许从这里删除，不允许新增**。
 * 新写（或迁移）块级空态请用 `buildEmptyState()`（见 ui/empty-state.ts）。
 *
 * 2026-10-04 L1-f-2：13 个存量文件已**全部迁完**（名单清空）——
 * 视图/模态级空态统一到组件（图标 + 主/副文案），仪表盘小卡片用 `compact: true` 档，
 * 「正在扫描…」这类加载态改用各自的 `*-loading` 类（它不是空态）。
 */
const LEGACY_ALLOWLIST = new Set<string>([]);

/** 自身就是统一空态组件，注释里列举历史类名属正常，跳过扫描。 */
const SKIP_FILES = new Set(["ui/empty-state.ts"]);

function walk(dir: string, out: string[] = []): string[] {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (e.name === "__tests__") continue;
			walk(p, out);
		} else if (e.name.endsWith(".ts") || e.name.endsWith(".tsx")) {
			out.push(p);
		}
	}
	return out;
}

/** 找出用到的 A 档空态类（精确类名匹配，避免把 `vc-empty-state` 也算进来）。 */
function findMajorEmptyClasses(src: string): string[] {
	return MAJOR_EMPTY_CLASSES.filter((cls) => new RegExp(`\\b${cls}\\b`).test(src));
}

describe("空态用法：冻结存量，禁止新增块级空态裸类", () => {
	it("除存量名单外，没有文件再用 A 档裸空态类", () => {
		const offenders: string[] = [];
		for (const file of walk(SRC)) {
			const rel = path.relative(SRC, file).split(path.sep).join("/");
			if (SKIP_FILES.has(rel)) continue;
			const found = findMajorEmptyClasses(fs.readFileSync(file, "utf8"));
			if (found.length && !LEGACY_ALLOWLIST.has(rel)) {
				offenders.push(`${rel} → ${found.join(", ")}`);
			}
		}
		if (offenders.length) {
			throw new Error(
				`新块级空态请改用 buildEmptyState()（ui/empty-state.ts，带图标 + 主/副文案）：\n  ${offenders.join("\n  ")}`,
			);
		}
		expect(offenders).toEqual([]);
	});

	it("存量名单不应有过期条目（迁完就该从名单删掉，否则名单会变成摆设）", () => {
		const stale: string[] = [];
		for (const rel of LEGACY_ALLOWLIST) {
			const file = path.join(SRC, rel);
			if (!fs.existsSync(file)) {
				stale.push(`${rel}（文件不存在）`);
				continue;
			}
			if (!findMajorEmptyClasses(fs.readFileSync(file, "utf8")).length) {
				stale.push(`${rel}（已无 A 档裸空态类）`);
			}
		}
		expect(stale).toEqual([]);
	});
});

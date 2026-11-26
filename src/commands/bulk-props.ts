import { App, TFile, TFolder, Notice } from "obsidian";
import type VaultChangelogPlugin from "../main";
import {
  READING_STATUS_FIELD,
  READING_MANAGED_FIELDS,
  applyReadingStatusFields,
  type ReadingStatus,
} from "../reading-status";
import { type MatchMode, scalarMatches, valueMatches } from "../core/property-index";
import { swallow } from '../core/swallow'

/**
 * 批量属性/标签操作核心逻辑。
 * 设计要点：
 *  - 任意自定义字段（自由输入属性名+值），但内置私有字段黑名单，提示用户避开。
 *  - 操作前可预览（dryRun 计算影响文件清单与改动内容）。
 *  - 操作后提供一键撤销（把每篇被改文件的原始 frontmatter 快照缓存，整批回滚）。
 */

/** 用户明确声明的私有字段——绝不主动写入/删除，仅在 UI 提示避开。 */
export const PRIVATE_FIELDS = ["笔记状态", "整理次数", "#归档", "归档时间"] as const;

export type BulkOpKind = "property" | "tag";

/**
 * 目标已存在该属性时的处理策略（2026-09-24 新增 append）：
 *  - skip：跳过，保留原值（默认，最安全）
 *  - append：把新值**并入**已有值（标量 → 数组，数组 → 去重 push），用于「给已有属性补值」
 *  - overwrite：用新值替换原值
 */
export type ExistingPolicy = "skip" | "append" | "overwrite";

/**
 * 操作模式：
 *  - add：批量添加（原行为）
 *  - delete：批量删除（标签 / 属性）—— 用户 9-22 提的真实痛点：
 *    正文里一段话被格式错误变成 `#某段话`，平时要手动去文档里找位置，太麻烦。
 *  - set：批量改值（属性级，P0 E3）—— 覆盖已有值，撤销走同一快照。
 *  - rename：批量重命名属性键（P0 E4）—— **单事务** `fm[新]=fm[旧]; delete fm[旧]`，天然原子。
 */
export type BulkMode = "add" | "delete" | "set" | "rename" | "rename-value";

/**
 * 删除属性遇到列表值时的处理（P0 E2 / 缺陷 C2）：
 *  - remove-key（默认）：整键删除——属性键从文件消失（可配合值匹配只删命中的文件）。
 *  - remove-element：只移除匹配的**元素**（`["a","b"]` 删 a → 留 `["b"]`）；删空后整键删除。
 */
export type ListOp = "remove-key" | "remove-element";

export interface BulkApplyRequest {
  files: TFile[];
  kind: BulkOpKind;
  /** 添加 / 删除。缺省 "add"，旧调用完全不受影响。 */
  mode?: BulkMode;
  /** 删除标签时是否连子孙一起删（#a/b → #a/b/c）。缺省 false = 仅精确，最保守。 */
  includeDescendants?: boolean;
  /** 删除属性时的可选「值匹配」：填了则只删值等于它的，不填=按属性名全删。 */
  propMatchValue?: string;
  /** kind=property 时的属性名；kind=tag 时忽略（用 tag 字段） */
  propName?: string;
  /** 写入的属性值（字符串/数字/布尔统一按原样写入） */
  propValue?: string;
  /** kind=tag 时的标签名（不含 # 与空格） */
  tag?: string;
  /** 已存在时的策略（优先于旧的 skipExisting） */
  existing?: ExistingPolicy;
  /** 兼容旧调用：true=跳过已存在；等价于 existing="skip" / "overwrite" */
  skipExisting?: boolean;
  /**
   * true=按文本写入：值原样作为字符串落地（YAML 会自动加引号保住文本类型）。
   * 勾选后 260925 不会被当成数字、2026-09-25 不会被当成日期。
   */
  forceText?: boolean;
  /** 删除属性遇列表值时的处理（P0 E2）。缺省 "remove-key" = 整键删除（保留旧行为）。 */
  listOp?: ListOp;
  /**
   * remove-element 把列表删空时，是否顺带删掉整个属性键。
   * 缺省 false = 保留空数组 `[]`（**绝不静默删键**，C2 回归护栏）。
   */
  deleteIfEmpty?: boolean;
  /** 值匹配口径（P0 E1）。缺省 "canonical" = 归一（7="7"、日期三写法同值）。 */
  matchMode?: MatchMode;
  /** mode="rename" 时的目标属性名（必填）。 */
  propNewName?: string;
  /** mode="rename" 且 kind="tag" 时的目标标签名（必填）。 */
  tagNewName?: string;
  /** 仅 kind="tag" 且 mode="delete"：true = 只清正文内联 #标签，保留 frontmatter 的 tags。 */
  inlineOnly?: boolean;
  /** 进度回调：每处理完一个文件调用一次（含跳过 / 失败）。 */
  onProgress?: (done: number, total: number) => void;
  /** 中止信号：aborted 后停止处理后续文件（已处理的保留，可撤销）。 */
  signal?: AbortSignal;
}

/** 解析策略：优先用 existing；缺失时由旧的 skipExisting 推导（默认跳过）。 */
function resolvePolicy(req: BulkApplyRequest): ExistingPolicy {
  if (req.existing) return req.existing;
  return req.skipExisting === false ? "overwrite" : "skip";
}

/** 预览用：把属性值格式化成紧凑可读文本（数组 → [a, b]）。 */
function fmtVal(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (Array.isArray(v)) return `[${v.map(fmtVal).join(", ")}]`;
  if (v === undefined || v === null) return "（空）";
  return String(v);
}

/**
 * 追加语义：把新值并入已有值（标量 → 数组，数组 → 去重 push）。
 * 未发生实际变化时**返回原引用**，调用方可用 `merged === existing` 判断是否改动。
 */
function appendValue(existing: unknown, add: string | number | boolean): unknown {
  if (existing === undefined || existing === null || existing === "") return add;
  const list = Array.isArray(existing) ? existing : [existing];
  const norm = (v: unknown) => (v instanceof Date ? String(v.getTime()) : String(v));
  if (list.some((x) => norm(x) === norm(add))) return existing;
  return [...list, add];
}

export interface BulkPreviewRow {
  file: TFile;
  action: "add" | "skip" | "update" | "delete";
  detail: string;
}

export interface BulkPreview {
  rows: BulkPreviewRow[];
  willAffect: number;
  skipped: number;
  /** 删除属性时：整键删除的文件数（P0 E2，供预览分列）。 */
  keyRemovals: number;
  /** 删除属性时：只移除列表元素的文件数（P0 E2，供预览分列）。 */
  elementRemovals: number;
}

/** 单篇文件的撤销快照。 */
export interface BulkUndoSnapshot {
  path: string;
  frontmatter: Record<string, unknown> | null;
  /**
   * 正文原文：仅当本次操作**改了正文**时留档（如删除内联 #tag）。
   * frontmatter 快照还原不了正文，撤销这类操作必须整篇写回。
   */
  content?: string;
}

/** 单次批量操作的可撤销快照 */
export interface BulkUndoRecord {
  id: number;
  label: string;
  at: number;
  snapshots: BulkUndoSnapshot[];
  fileCount: number;
}

let undoSeq = 0;

/** 把 #标签 形式/空格/特殊字符清洗成合法 Obsidian 标签（不含 #） */
export function normalizeTag(raw: string): string {
  return raw
    .replace(/^#+/, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_/-]/u, "");
}

/** 判断一个属性名是否命中私有字段黑名单 */
export function isPrivateField(name: string): boolean {
  return (PRIVATE_FIELDS as readonly string[]).includes(name.trim());
}

/**
 * 受管字段全集（P0 E6）：私有字段 ∪ 阅读状态体系字段。
 * 这些字段**由插件写入/维护**（阅读状态一族）或**用户明确要求勿动**（私有字段），
 * 属性视图据此打「🔒 受管」标；删除受管字段时须提示「会被插件重新写回」（设计文档 C10）。
 */
export const MANAGED_FIELDS: readonly string[] = [
  ...PRIVATE_FIELDS,
  ...READING_MANAGED_FIELDS,
];

/** 是否受管字段（名字统一 trim 后比较）。 */
export function isManagedField(name: string): boolean {
  return MANAGED_FIELDS.includes(name.trim());
}

/* ─────────────── 删除模式：正文内联 #tag 清除 ─────────────── */

/** 围栏代码块起始行（``` 或 ~~~，允许前置空白）。 */
const FENCE_RE = /^\s*(?:```|~~~)/;
/** 内联标签体：中英文 / 数字 / 下划线 / 连字符 / 斜杠（层级）。不含空白与标点。 */
const TAG_BODY_RE = /^#([A-Za-z0-9_\-\/\u4e00-\u9fa5]+)/;

/**
 * 标签命中判定（精确 / 含子孙）。tag 与 inline 都允许带或不带前导 #。
 * 例：tag="a/b"，includeDescendants=true 时 "a/b/c" 也算命中。
 */
export function inlineTagMatches(
  tag: string,
  inline: string,
  includeDescendants = false,
): boolean {
  const t = tag.replace(/^#+/, "").toLowerCase();
  const i = inline.replace(/^#+/, "").toLowerCase();
  return includeDescendants ? i === t || i.startsWith(t + "/") : i === t;
}

/** 把 frontmatter 的 tags 形态统一成字符串数组（可能是字符串 / 缺失）。 */
function tagsAsArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "string") return [v];
  return [];
}

/**
 * 清除**一行**里的内联标签。护栏 1：跳过 `[[笔记#标题]]`（那里的 # 是标题引用，不是标签）。
 * 只有「行首 / 前一个字符是空白」的 `#` 才被当作标签起点，
 * 因此 `## 标题`、`http://x/#锚点`、`(#tag)` 都不会被误伤。
 */
function stripInlineTagInLine(
  line: string,
  tag: string,
  includeDescendants: boolean,
): { line: string; removed: number } {
  let out = "";
  let removed = 0;
  let i = 0;
  const hadTrailingSpace = /\s$/.test(line);
  while (i < line.length) {
    const ch = line[i];
    // 护栏 1：wikilink 整段放行
    if (ch === "[" && line[i + 1] === "[") {
      const end = line.indexOf("]]", i + 2);
      if (end >= 0) {
        out += line.slice(i, end + 2);
        i = end + 2;
        continue;
      }
    }
    if (ch === "#") {
      const prevOk = i === 0 || /\s/.test(line[i - 1]);
      if (prevOk) {
        const m = TAG_BODY_RE.exec(line.slice(i));
        if (m && inlineTagMatches(tag, m[1], includeDescendants)) {
          removed++;
          i += m[0].length;
          // 护栏 3：空格归并 —— 前后都留了空格时吃掉一个，避免「去  了」这种双空格
          if (out.endsWith(" ") && line[i] === " ") i += 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  // 删完留下的行尾空格收掉（原本就有的行尾空白不动，避免改用户格式）
  if (removed > 0 && !hadTrailingSpace) out = out.replace(/[ \t]+$/, "");
  return { line: out, removed };
}

/**
 * 清除正文里的内联 `#tag`。护栏 2：围栏代码块（``` / ~~~）整段跳过。
 *
 * 纯函数、不读盘、不改文件 —— 便于回归测试锁住三条护栏：
 *  ① 不碰 `[[笔记#标题]]`  ② 跳过代码块  ③ 清掉后并掉多余空格
 * @returns 新文本与删除处数（0 = 无改动）
 */
export function stripInlineTag(
  text: string,
  tag: string,
  includeDescendants = false,
): { text: string; removed: number } {
  const lines: string[] = [];
  let inFence = false;
  let removed = 0;
  for (const line of text.split("\n")) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      lines.push(line);
      continue;
    }
    if (inFence) {
      lines.push(line);
      continue;
    }
    const r = stripInlineTagInLine(line, tag, includeDescendants);
    removed += r.removed;
    lines.push(r.line);
  }
  return { text: lines.join("\n"), removed };
}

/** 去掉前导 #（标签比较用）。 */
function bareTag(s: string): string {
  return String(s).replace(/^#+/, "");
}

/**
 * 把**一行**里命中的内联 `#tag` 改名为 `#newTag`（护栏与 stripInlineTagInLine 一致：
 * ① 不碰 `[[笔记#标题]]` ② 只有行首/空白前的 # 才算标签；子孙后缀（`a/b/c` 改 `x/y` → `x/y/c`）保留）。
 */
function renameInlineTagInLine(
  line: string,
  tag: string,
  newTag: string,
  includeDescendants: boolean,
): { line: string; changed: number } {
  let out = "";
  let changed = 0;
  let i = 0;
  const baseLen = bareTag(tag).length;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "[" && line[i + 1] === "[") {
      const end = line.indexOf("]]", i + 2);
      if (end >= 0) {
        out += line.slice(i, end + 2);
        i = end + 2;
        continue;
      }
    }
    if (ch === "#") {
      const prevOk = i === 0 || /\s/.test(line[i - 1]);
      if (prevOk) {
        const m = TAG_BODY_RE.exec(line.slice(i));
        if (m && inlineTagMatches(tag, m[1], includeDescendants)) {
          out += "#" + bareTag(newTag) + bareTag(m[1]).slice(baseLen);
          changed++;
          i += m[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return { line: out, changed };
}

/**
 * 把正文里的内联 `#tag` 改名为 `#newTag`（围栏代码块整段跳过）。
 * 纯函数、不读盘、不改文件 —— 便于回归测试。
 */
export function renameInlineTag(
  text: string,
  tag: string,
  newTag: string,
  includeDescendants = false,
): { text: string; changed: number } {
  const lines: string[] = [];
  let inFence = false;
  let changed = 0;
  for (const line of text.split("\n")) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      lines.push(line);
      continue;
    }
    if (inFence) {
      lines.push(line);
      continue;
    }
    const r = renameInlineTagInLine(line, tag, newTag, includeDescendants);
    changed += r.changed;
    lines.push(r.line);
  }
  return { text: lines.join("\n"), changed };
}

/** frontmatter tags 里命中则改名（含子孙后缀保留），否则原样。 */
function renameTagValue(t: string, tag: string, newTag: string, includeDescendants: boolean): string {
  if (!inlineTagMatches(tag, t, includeDescendants)) return t;
  return bareTag(newTag) + bareTag(t).slice(bareTag(tag).length);
}

/** 收集某文件夹下所有 markdown 文件（递归） */
export function collectFilesInFolder(folder: TFolder): TFile[] {
  const out: TFile[] = [];
  const walk = (f: TFolder) => {
    for (const child of f.children) {
      if (child instanceof TFile && child.extension === "md") out.push(child);
      else if (child instanceof TFolder) walk(child);
    }
  };
  walk(folder);
  return out;
}

/**
 * 解析属性值为合适的类型：数字/布尔/字符串。
 * forceText=true 时一律按字符串写入 —— 用于「260925 要当编号/日期码而不是数字」
 * 「2026-09-25 要当文本而不是日期类型」这类场景（YAML 会自动加引号保住文本类型）。
 */
function parseValue(raw: string, forceText = false): string | number | boolean {
  if (forceText) return raw;
  const t = raw.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t !== "" && !isNaN(Number(t))) return Number(t);
  return raw;
}

/**
 * 计算预览：不修改任何文件，返回每篇文件将发生的动作。
 */
export async function previewBulkApply(
  app: App,
  req: BulkApplyRequest
): Promise<BulkPreview> {
  const rows: BulkPreviewRow[] = [];
  let willAffect = 0;
  let skipped = 0;
  let keyRemovals = 0;
  let elementRemovals = 0;

  const mode = req.mode ?? "add";
  const matchMode = req.matchMode ?? "canonical";
  const listOp = req.listOp ?? "remove-key";

  for (const file of req.files) {
    if (req.signal?.aborted) break;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter ?? {};

    // ── 删除模式：预览分别列出「正文 / frontmatter」各处影响，执行前可看清再确认 ──
    if (mode === "delete") {
      const parts: string[] = [];
      if (req.kind === "tag") {
        const tag = req.tag!;
        const desc = !!req.includeDescendants;
        const fmHit = req.inlineOnly ? 0 : tagsAsArray(fm.tags).filter((t) => inlineTagMatches(tag, t, desc)).length;
        let bodyHit = 0;
        try {
          const text = await app.vault.cachedRead(file);
          bodyHit = stripInlineTag(text, tag, desc).removed;
        } catch {
          bodyHit = 0; // 读不到就当没有，绝不因此中断整批预览
        }
        if (fmHit > 0) parts.push(`frontmatter ${fmHit} 处`);
        if (bodyHit > 0) parts.push(`正文 ${bodyHit} 处`);
        if (!parts.length) {
          rows.push({ file, action: "skip", detail: `没有 #${tag}` });
          skipped++;
        } else {
          rows.push({ file, action: "delete", detail: `删除 ${parts.join(" · ")}` });
          willAffect++;
        }
      } else {
        const name = req.propName!;
        const has = Object.prototype.hasOwnProperty.call(fm, name);
        const mv = req.propMatchValue?.trim();
        if (!has) {
          rows.push({ file, action: "skip", detail: `没有属性 ${name}` });
          skipped++;
        } else if (!mv) {
          rows.push({ file, action: "delete", detail: `整键删除 ${name}: ${fmtVal(fm[name])}` });
          willAffect++;
          keyRemovals++;
        } else if (listOp === "remove-element" && Array.isArray(fm[name])) {
          const cur = fm[name] as unknown[];
          const kept = cur.filter((el) => !scalarMatches(el, mv, matchMode));
          if (kept.length === cur.length) {
            rows.push({ file, action: "skip", detail: `${name} 不含值「${mv}」` });
            skipped++;
          } else {
            rows.push({
              file,
              action: "delete",
              detail: `移除元素「${mv}」（${cur.length} → ${kept.length}）`,
            });
            willAffect++;
            elementRemovals++;
          }
        } else if (valueMatches(fm[name], mv, matchMode)) {
          rows.push({ file, action: "delete", detail: `整键删除 ${name}: ${fmtVal(fm[name])}（值=${mv}）` });
          willAffect++;
          keyRemovals++;
        } else {
          rows.push({ file, action: "skip", detail: `${name} 的值不匹配「${mv}」` });
          skipped++;
        }
      }
      continue;
    }

    // ── 重命名模式（P0 E4）：把属性键整体改名，单事务 ──
    if (mode === "rename") {
      if (req.kind === "tag") {
        const tag = req.tag!;
        const nname = req.tagNewName?.trim();
        const desc = !!req.includeDescendants;
        const fmHit = tagsAsArray(fm.tags).some((t) => inlineTagMatches(tag, t, desc));
        let bodyHit = 0;
        if (nname && nname !== tag) {
          try {
            bodyHit = renameInlineTag(await app.vault.cachedRead(file), tag, nname, desc).changed;
          } catch {
            bodyHit = 0;
          }
        }
        if (!nname || nname === tag) {
          rows.push({ file, action: "skip", detail: "目标标签名无效" });
          skipped++;
        } else if (!fmHit && bodyHit === 0) {
          rows.push({ file, action: "skip", detail: `没有 #${tag}` });
          skipped++;
        } else {
          rows.push({ file, action: "update", detail: `重命名 #${tag} → #${nname}` });
          willAffect++;
        }
        continue;
      }
      const name = req.propName!;
      const nname = req.propNewName?.trim();
      const has = Object.prototype.hasOwnProperty.call(fm, name);
      if (!has) {
        rows.push({ file, action: "skip", detail: `没有属性 ${name}` });
        skipped++;
      } else if (!nname || nname === name) {
        rows.push({ file, action: "skip", detail: `目标名无效` });
        skipped++;
      } else {
        rows.push({ file, action: "update", detail: `重命名 ${name} → ${nname}` });
        willAffect++;
      }
      continue;
    }

    // ── 改值模式（2026-10-23 第 2 批）：把属性里「等于旧值」的那个值换成新值，
    //    列表属性的其它元素原样保留（区别于 set：set 是整键覆盖）──
    if (mode === "rename-value") {
      const name = req.propName!;
      const oldV = (req.propMatchValue ?? "").trim();
      const newV = (req.propValue ?? "").trim();
      const has = Object.prototype.hasOwnProperty.call(fm, name);
      const cur = fm[name];
      if (!has) {
        rows.push({ file, action: "skip", detail: `没有属性 ${name}` });
        skipped++;
      } else if (!oldV || !newV || oldV === newV) {
        rows.push({ file, action: "skip", detail: "新旧值无效" });
        skipped++;
      } else if (Array.isArray(cur)) {
        const hit = cur.some((el) => scalarMatches(el, oldV, matchMode));
        if (hit) {
          rows.push({ file, action: "update", detail: `${name}: ${oldV} → ${newV}（列表元素）` });
          willAffect++;
        } else {
          rows.push({ file, action: "skip", detail: `${name} 不含 ${oldV}` });
          skipped++;
        }
      } else if (valueMatches(cur, oldV, matchMode)) {
        rows.push({ file, action: "update", detail: `${name}: ${oldV} → ${newV}` });
        willAffect++;
      } else {
        rows.push({ file, action: "skip", detail: `${name} 不是 ${oldV}` });
        skipped++;
      }
      continue;
    }

    if (req.kind === "tag") {
      const tag = req.tag!;
      const tags: string[] = Array.isArray(fm.tags)
        ? fm.tags
        : typeof fm.tags === "string"
        ? [fm.tags]
        : [];
      const has = tags.some((t) => t === tag);
      if (has) {
        rows.push({ file, action: "skip", detail: `已含标签 #${tag}` });
        skipped++;
      } else {
        rows.push({
          file,
          action: "add",
          detail: req.skipExisting
            ? `将写入标签 #${tag}`
            : `将写入标签 #${tag}`,
        });
        willAffect++;
      }
    } else {
      const name = req.propName!;
      const val = parseValue(req.propValue ?? "", req.forceText);
      const exists = Object.prototype.hasOwnProperty.call(fm, name);
      // set 模式一律覆盖；「阅读状态」是受管字段（追加无意义），统一按 跳过/覆盖 处理。
      const policy: ExistingPolicy =
        mode === "set"
          ? "overwrite"
          : name === READING_STATUS_FIELD
            ? resolvePolicy(req) === "skip"
              ? "skip"
              : "overwrite"
            : resolvePolicy(req);
      if (exists && policy === "skip") {
        rows.push({ file, action: "skip", detail: `已存在 ${name}，跳过` });
        skipped++;
      } else if (exists && policy === "append") {
        const merged = appendValue(fm[name], val);
        if (merged === fm[name]) {
          rows.push({ file, action: "skip", detail: `${name} 已含该值，跳过` });
          skipped++;
        } else {
          rows.push({
            file,
            action: "update",
            detail: `${name}: ${fmtVal(fm[name])} → ${fmtVal(merged)}`,
          });
          willAffect++;
        }
      } else if (exists) {
        rows.push({
          file,
          action: "update",
          detail: `${name}: ${fmtVal(fm[name])} → ${fmtVal(val)}`,
        });
        willAffect++;
      } else {
        rows.push({ file, action: "add", detail: `新增 ${name}: ${fmtVal(val)}` });
        willAffect++;
      }
    }
  }
  return { rows, willAffect, skipped, keyRemovals, elementRemovals };
}

/**
 * 实际执行批量操作，并返回可撤销快照。
 * 执行前再次用 skipExisting 规则过滤，避免覆盖用户已有数据。
 */
export async function applyBulk(
  app: App,
  req: BulkApplyRequest
): Promise<{ record: BulkUndoRecord; applied: number }> {
  const snapshots: BulkUndoSnapshot[] = [];
  let applied = 0;
  const mode = req.mode ?? "add";
  const matchMode = req.matchMode ?? "canonical";
  const listOp = req.listOp ?? "remove-key";
  const total = req.files.length;
  let processed = 0;
  /** 每处理完一个文件（含跳过 / 失败）回报一次进度；回调异常不影响写入。 */
  const tick = () => {
    processed++;
    try {
      req.onProgress?.(processed, total);
    } catch (e) {
      /* ignore */
      swallow('commands/bulk-props:silent', e)
    }
  };

  for (const file of req.files) {
    if (req.signal?.aborted) break;
    // VC-17（2026-11-12）：进度回调只改 DOM，若整批都在同一微任务队列里跑完，
    // 浏览器没机会绘制 → 用户看到的是「一直卡顿」而不是进度递增（移动端尤其明显）。
    if (processed > 0 && processed % 16 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (req.signal?.aborted) break;
    }
    const cache = app.metadataCache.getFileCache(file);
    const before = (cache?.frontmatter as Record<string, unknown>) ?? null;

    // ── 删除模式 ──
    if (mode === "delete") {
      const snap: BulkUndoSnapshot = { path: file.path, frontmatter: before ? { ...before } : null };
      let changed = false;
      if (req.kind === "tag") {
        const tag = req.tag!;
        const desc = !!req.includeDescendants;
        // ① 正文：整篇原文留档后才能撤销（frontmatter 快照救不回正文）
        let text = "";
        try {
          text = await app.vault.cachedRead(file);
        } catch {
          text = "";
        }
        if (text) {
          const stripped = stripInlineTag(text, tag, desc);
          if (stripped.removed > 0) {
            snap.content = text;
            await app.vault.modify(file, stripped.text);
            changed = true;
          }
        }
        // ② frontmatter 的 tags 数组（inlineOnly = 只清正文，保留 frontmatter）
        if (!req.inlineOnly && tagsAsArray(before?.tags).some((t) => inlineTagMatches(tag, t, desc))) {
          await app.fileManager.processFrontMatter(file, (fm) => {
            const kept = tagsAsArray(fm.tags).filter((t) => !inlineTagMatches(tag, t, desc));
            if (kept.length) fm.tags = kept;
            else delete fm.tags;
          });
          changed = true;
        }
      } else {
        const name = req.propName!;
        const mv = req.propMatchValue?.trim();
        const has = Object.prototype.hasOwnProperty.call(before ?? {}, name);
        const cur = (before ?? {})[name];
        if (has && !mv) {
          // 不填值匹配 = 整键删除（旧行为，默认）
          await app.fileManager.processFrontMatter(file, (fm) => {
            delete (fm as Record<string, unknown>)[name];
          });
          changed = true;
        } else if (has && listOp === "remove-element" && Array.isArray(cur)) {
          // 只移除匹配的元素（P0 E2）；删空后默认保留空数组，绝不静默删键
          const kept = cur.filter((el) => !scalarMatches(el, mv, matchMode));
          if (kept.length !== cur.length) {
            await app.fileManager.processFrontMatter(file, (fm) => {
              const f = fm as Record<string, unknown>;
              if (kept.length || !req.deleteIfEmpty) f[name] = kept;
              else delete f[name];
            });
            changed = true;
          }
        } else if (has && valueMatches(cur, mv, matchMode)) {
          // 归一化/逐元素匹配（P0 E1，修 C2 的 `String(list)` 误判）
          await app.fileManager.processFrontMatter(file, (fm) => {
            delete (fm as Record<string, unknown>)[name];
          });
          changed = true;
        }
      }
      if (changed) {
        snapshots.push(snap);
        applied++;
      }
      tick();
      continue;
    }

    // ── 重命名模式（P0 E4）：单事务 `fm[新]=fm[旧]; delete fm[旧]`，天然原子 ──
    if (mode === "rename") {
      if (req.kind === "tag") {
        const tag = req.tag!;
        const nname = req.tagNewName?.trim();
        const desc = !!req.includeDescendants;
        if (nname && nname !== tag) {
          const snap: BulkUndoSnapshot = { path: file.path, frontmatter: before ? { ...before } : null };
          let changed = false;
          // ① 正文内联（整篇原文留档才能撤销）
          let text = "";
          try {
            text = await app.vault.cachedRead(file);
          } catch {
            text = "";
          }
          if (text) {
            const renamed = renameInlineTag(text, tag, nname, desc);
            if (renamed.changed > 0) {
              snap.content = text;
              await app.vault.modify(file, renamed.text);
              changed = true;
            }
          }
          // ② frontmatter tags
          if (tagsAsArray(before?.tags).some((t) => inlineTagMatches(tag, t, desc))) {
            await app.fileManager.processFrontMatter(file, (fm) => {
              fm.tags = tagsAsArray(fm.tags).map((t) => renameTagValue(t, tag, nname, desc));
            });
            changed = true;
          }
          if (changed) {
            snapshots.push(snap);
            applied++;
          }
        }
        tick();
        continue;
      }
      const name = req.propName!;
      const nname = req.propNewName?.trim();
      const has = Object.prototype.hasOwnProperty.call(before ?? {}, name);
      if (has && nname && nname !== name) {
        snapshots.push({ path: file.path, frontmatter: before ? { ...before } : null });
        await app.fileManager.processFrontMatter(file, (fm) => {
          const f = fm as Record<string, unknown>;
          if (Object.prototype.hasOwnProperty.call(f, name)) {
            f[nname] = f[name];
            delete f[name];
          }
        });
        applied++;
      }
      tick();
      continue;
    }

    // ── 改值模式：只替换匹配的那一个值；列表属性按元素替换，标量属性整值替换 ──
    if (mode === "rename-value") {
      const name = req.propName!;
      const oldV = (req.propMatchValue ?? "").trim();
      const newV = (req.propValue ?? "").trim();
      const has = Object.prototype.hasOwnProperty.call(before ?? {}, name);
      const cur = (before ?? {})[name];
      const hit = has
        ? Array.isArray(cur)
          ? cur.some((el) => scalarMatches(el, oldV, matchMode))
          : valueMatches(cur, oldV, matchMode)
        : false;
      if (hit && oldV && newV && oldV !== newV) {
        snapshots.push({ path: file.path, frontmatter: before ? { ...before } : null });
        await app.fileManager.processFrontMatter(file, (fm) => {
          const f = fm as Record<string, unknown>;
          const next = parseValue(newV, req.forceText);
          if (Array.isArray(f[name])) {
            f[name] = (f[name] as unknown[]).map((el) =>
              scalarMatches(el, oldV, matchMode) ? next : el,
            );
          } else {
            f[name] = next;
          }
        });
        applied++;
      }
      tick();
      continue;
    }

    // 收集将被实际改写的文件（用于快照），仅记录会变化的
    let willChange = false;
    if (req.kind === "tag") {
      const tag = req.tag!;
      const tags: string[] = Array.isArray(before?.tags)
        ? (before!.tags as string[])
        : typeof before?.tags === "string"
        ? [before!.tags as string]
        : [];
      willChange = !tags.some((t) => t === tag);
    } else {
      const name = req.propName!;
      const val = parseValue(req.propValue ?? "", req.forceText);
      const has = Object.prototype.hasOwnProperty.call(before ?? {}, name);
      const policy: ExistingPolicy =
        mode === "set"
          ? "overwrite"
          : name === READING_STATUS_FIELD
            ? resolvePolicy(req) === "skip"
              ? "skip"
              : "overwrite"
            : resolvePolicy(req);
      if (policy === "skip") {
        willChange = !has;
      } else if (policy === "append" && has) {
        // 追加：仅当合并结果确实变化时才写入（已含该值 → 跳过，避免无谓改写留脏快照）
        willChange = appendValue((before ?? {})[name], val) !== (before ?? {})[name];
      } else {
        willChange = true;
      }
    }
    if (!willChange) {
      tick();
      continue;
    }

    snapshots.push({ path: file.path, frontmatter: before ? { ...before } : null });

    await app.fileManager.processFrontMatter(file, (fm) => {
      if (req.kind === "tag") {
        const tag = req.tag!;
        const tags: string[] = Array.isArray(fm.tags)
          ? [...(fm.tags as string[])]
          : typeof fm.tags === "string"
          ? [fm.tags]
          : [];
        if (!tags.some((t) => t === tag)) {
          tags.push(tag);
          fm.tags = tags;
        }
      } else {
        const name = req.propName!;
        const has = Object.prototype.hasOwnProperty.call(fm, name);
        const policy: ExistingPolicy =
          mode === "set"
            ? "overwrite"
            : name === READING_STATUS_FIELD
              ? resolvePolicy(req) === "skip"
                ? "skip"
                : "overwrite"
              : resolvePolicy(req);
        if (has && policy === "skip") {
          // 跳过
        } else if (has && policy === "append") {
          // 追加：并入已有值（标量→数组，数组→去重 push）；已含则不写
          const merged = appendValue((fm as Record<string, unknown>)[name], parseValue(req.propValue ?? "", req.forceText));
          if (merged !== (fm as Record<string, unknown>)[name]) {
            (fm as Record<string, unknown>)[name] = merged;
          }
        } else if (name === READING_STATUS_FIELD) {
          // 「阅读状态」走统一入口：自动维护 开始日期/添加时间/已读日期/默认计划/进度，
          // 否则只写状态字段会让读书日历因缺日期而看不到这些笔记。
          const v = String(parseValue(req.propValue ?? "", req.forceText));
          if (v === "在读" || v === "已读" || v === "未读") {
            applyReadingStatusFields(fm as Record<string, unknown>, v as ReadingStatus);
          } else {
            (fm as Record<string, unknown>)[name] = parseValue(req.propValue ?? "", req.forceText);
          }
        } else {
          (fm as Record<string, unknown>)[name] = parseValue(req.propValue ?? "", req.forceText);
        }
      }
    });
    applied++;
    tick();
  }

  const label =
    mode === "delete"
      ? req.kind === "tag"
        ? `批量删除标签 #${req.tag}（${applied} 篇）`
        : req.propMatchValue
          ? `批量删除值 ${req.propName} = ${req.propMatchValue}（${applied} 篇）`
          : `批量删除属性 ${req.propName}（${applied} 篇）`
      : mode === "rename"
        ? req.kind === "tag"
          ? `批量重命名标签 #${req.tag} → #${req.tagNewName}（${applied} 篇）`
          : `批量重命名属性 ${req.propName} → ${req.propNewName}（${applied} 篇）`
        : mode === "rename-value"
          ? `批量改值 ${req.propName}: ${req.propMatchValue} → ${req.propValue}（${applied} 篇）`
          : mode === "set"
          ? `批量改值 ${req.propName} = ${req.propValue}（${applied} 篇）`
          : req.kind === "tag"
            ? `批量添加标签 #${req.tag}（${applied} 篇）`
            : resolvePolicy(req) === "append"
              ? `批量追加 ${req.propName} += ${req.propValue}（${applied} 篇）`
              : `批量设置 ${req.propName}=${req.propValue}（${applied} 篇）`;

  const record: BulkUndoRecord = {
    id: ++undoSeq,
    label,
    at: Date.now(),
    snapshots,
    fileCount: applied,
  };
  return { record, applied };
}

/**
 * 撤销某次批量操作：把每篇文件还原到快照时的 frontmatter。
 * 由于期间用户可能又改过这些文件，这里采用"合并还原"策略：
 *  仅还原本次操作涉及的字段（属性名 / 标签），不动其它字段。
 */
export async function undoBulk(
  app: App,
  record: BulkUndoRecord,
  req: BulkApplyRequest
): Promise<number> {
  let restored = 0;
  for (const snap of record.snapshots) {
    const file = app.vault.getAbstractFileByPath(snap.path);
    if (!(file instanceof TFile)) continue;

    // 撤销「删除」：改过正文的整篇写回原文（正文 + frontmatter 一次还原，一字不差）；
    // 只动过 frontmatter 的走下面的字段级还原（把删掉的加回来）。
    if ((req.mode ?? "add") === "delete") {
      if (typeof snap.content === "string") {
        await app.vault.modify(file, snap.content);
        restored++;
        continue;
      }
      if (req.kind === "tag") {
        const tag = req.tag!;
        await app.fileManager.processFrontMatter(file, (fm) => {
          const tags = tagsAsArray(fm.tags);
          if (!tags.some((t) => t === tag)) {
            tags.push(tag);
            fm.tags = tags;
          }
        });
        restored++;
        continue;
      }
      // 属性删除 → 把原值写回去
      const name = req.propName!;
      await app.fileManager.processFrontMatter(file, (fm) => {
        const hadBefore = snap.frontmatter
          ? Object.prototype.hasOwnProperty.call(snap.frontmatter, name)
          : false;
        if (hadBefore) {
          (fm as Record<string, unknown>)[name] =
            (snap.frontmatter as Record<string, unknown>)[name];
        }
      });
      restored++;
      continue;
    }

    // 撤销「改值」：按快照把这个字段整体还原（列表元素的增删改都能回来）
    if ((req.mode ?? "add") === "rename-value") {
      const name = req.propName!;
      await app.fileManager.processFrontMatter(file, (fm) => {
        const f = fm as Record<string, unknown>;
        const snapFm = (snap.frontmatter ?? {}) as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(snapFm, name)) f[name] = snapFm[name];
        else delete f[name];
      });
      restored++;
      continue;
    }

    // 撤销「重命名」：还原旧键 + 删掉新键（否则会留下改名的残影）
    if ((req.mode ?? "add") === "rename") {
      if (req.kind === "tag") {
        const tag = req.tag!;
        const nname = req.tagNewName?.trim();
        const desc = !!req.includeDescendants;
        // 动过正文 → 整篇写回原文（一次还原正文 + frontmatter）
        if (typeof snap.content === "string") {
          await app.vault.modify(file, snap.content);
          restored++;
          continue;
        }
        if (nname) {
          await app.fileManager.processFrontMatter(file, (fm) => {
            fm.tags = tagsAsArray(fm.tags).map((t) => renameTagValue(t, nname, tag, desc));
          });
        }
        restored++;
        continue;
      }
      const name = req.propName!;
      const nname = req.propNewName?.trim();
      await app.fileManager.processFrontMatter(file, (fm) => {
        const f = fm as Record<string, unknown>;
        const hadBefore = snap.frontmatter
          ? Object.prototype.hasOwnProperty.call(snap.frontmatter, name)
          : false;
        if (hadBefore) f[name] = (snap.frontmatter as Record<string, unknown>)[name];
        else delete f[name];
        if (nname) delete f[nname];
      });
      restored++;
      continue;
    }

    await app.fileManager.processFrontMatter(file, (fm) => {
      if (req.kind === "tag") {
        const tag = req.tag!;
        const tags: string[] = Array.isArray(fm.tags)
          ? (fm.tags as string[])
          : typeof fm.tags === "string"
          ? [fm.tags]
          : [];
        const idx = tags.indexOf(tag);
        if (idx >= 0) {
          tags.splice(idx, 1);
          fm.tags = tags.length ? tags : undefined;
        }
      } else {
        const name = req.propName!;
        if (name === READING_STATUS_FIELD) {
          // 改阅读状态时一并维护了日期字段 → 撤销时一并还原，避免残留孤儿日期
          const snapFm = (snap.frontmatter ?? {}) as Record<string, unknown>;
          for (const f of READING_MANAGED_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(snapFm, f)) {
              (fm as Record<string, unknown>)[f] = snapFm[f];
            } else {
              delete (fm as Record<string, unknown>)[f];
            }
          }
        } else {
          const hadBefore = snap.frontmatter
            ? Object.prototype.hasOwnProperty.call(snap.frontmatter, name)
            : false;
          if (hadBefore) {
            (fm as Record<string, unknown>)[name] =
              (snap.frontmatter as Record<string, unknown>)[name];
          } else {
            delete (fm as Record<string, unknown>)[name];
          }
        }
      }
    });
    restored++;
  }
  return restored;
}

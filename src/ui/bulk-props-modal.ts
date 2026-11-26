// ⚠️ 本文件统一用原生 addEventListener("input" | "change")，**不要用** onInputEvent / onChangeEvent：
//    那两个原型快捷方法在本仓 Obsidian 版本上不存在（2026-10-27 用户报 `s.onInputEvent is not a function`，
//    全仓仅此文件用过它们，导致「批量添加属性/标签」点开即崩）。
import { Modal, TFile, TFolder, Notice } from "obsidian";
import type VaultChangelogPlugin from "../main";
import {
  ModalShell,
  buildShellCard,
} from "./modal-shell";
import { inline } from "./dom";
import { auditLog } from "../core/audit-log";
import { chronicle } from "../core/chronicle";
import {
  BulkApplyRequest,
  BulkMode,
  BulkOpKind,
  BulkUndoRecord,
  ExistingPolicy,
  previewBulkApply,
  applyBulk,
  undoBulk,
  collectFilesInFolder,
  normalizeTag,
  isPrivateField,
  PRIVATE_FIELDS,
} from "../commands/bulk-props";

/** datalist id 自增，避免同一会话多次打开时 id 冲突。 */
let datalistSeq = 0;

interface BulkModalResult {
  record: BulkUndoRecord;
  req: BulkApplyRequest;
}

/**
 * 批量属性/标签操作模态框。
 * 结构：标题栏 + 三个反色子卡（操作类型 / 目标范围 / 预览） + 底栏（预览→执行）。
 */
export class BulkPropsModal extends ModalShell {
  private plugin: VaultChangelogPlugin;
  private files: TFile[];
  private scopeLabel: string;

  private kind: BulkOpKind = "property";
  private mode: BulkMode = "add";
  private propName = "";
  private propValue = "";
  private tag = "";
  private skipExisting = true;
  /** 删除标签时是否连子孙一起删（#a/b → #a/b/c）。 */
  private includeDescendants = false;
  /** 删除属性时的可选值匹配：填了只删值等于它的，不填=整属性删除。 */
  private propMatchValue = "";
  /** 已存在属性的处理策略（仅 kind=property 生效）。 */
  private policy: ExistingPolicy = "skip";
  /** true=按文本写入：260925 保持字符串，不转成数字/日期类型。 */
  private forceText = false;
  /** 目标笔记里已存在的属性名（供输入联想「已有属性」）。 */
  private existingNames: string[] = [];

  /** 执行期进度文本 + 中止按钮（E5）。 */
  private progressEl: HTMLElement | null = null;
  private stopBtn: HTMLButtonElement | null = null;
  private abortCtrl: AbortController | null = null;

  private modeCards: { card: HTMLElement; value: BulkMode }[] = [];
  private kindCards: { card: HTMLElement; value: BulkOpKind }[] = [];
  private policyCards: { card: HTMLElement; value: ExistingPolicy }[] = [];
  private previewBox!: HTMLElement;
  private confirmBtn!: HTMLButtonElement;

  constructor(
    plugin: VaultChangelogPlugin,
    files: TFile[],
    scopeLabel: string,
    initialMode: BulkMode = "add",
    initialProp?: string,
    initialKind?: BulkOpKind
  ) {
    super(plugin.app);
    this.plugin = plugin;
    this.files = files;
    this.scopeLabel = scopeLabel;
    this.mode = initialMode;
    if (initialKind) this.kind = initialKind;
    if (initialProp) this.propName = initialProp;
  }

  onOpen() {
    const body = this.buildShell("更好的仓库：批量添加属性/标签", "tag");

    // 总览
    const overview = body.createEl("div");
    inline(overview, {
      padding: "10px 12px",
      margin: "0 0 12px",
      background: "color-mix(in srgb, var(--background-secondary) 70%, transparent)",
      border: "1px solid var(--background-modifier-border)",
      borderRadius: "10px",
      color: "var(--text-muted)",
      fontSize: "13px",
    });
    overview.setText(
      `目标范围：${this.scopeLabel}　|　共 ${this.files.length} 篇笔记`
    );

    // 模式：添加 / 删除（删除走引擎已有的 delete 预览与一键撤销）
    const modeCard = buildShellCard({ title: "模式（添加或删除）", icon: "switch" });
    this.bodyEl.appendChild(modeCard);
    const modeSeg = modeCard.querySelector(".vc-shell-card-body") as HTMLElement;
    const modeWrap = modeSeg.createEl("div");
    inline(modeWrap, { display: "flex", gap: "8px", flexWrap: "wrap" });
    const mkMode = (value: BulkMode, label: string) => {
      const c = modeWrap.createEl("div");
      inline(c, {
        flex: "1 1 120px",
        padding: "10px 12px",
        border: "1px solid var(--background-modifier-border)",
        borderRadius: "8px",
        cursor: "pointer",
        textAlign: "center",
        color: "var(--text-normal)",
        background: "var(--background-primary)",
      });
      c.setText(label);
      c.onClickEvent(() => this.selectMode(value, c));
      this.modeCards.push({ card: c, value });
    };
    mkMode("add", "添加");
    mkMode("delete", "删除");
    this.selectMode(this.mode, this.modeCards[0].card);

    // 子卡1：操作类型
    const kindCard = buildShellCard({ title: "操作类型", icon: "settings" });
    this.bodyEl.appendChild(kindCard);
    const seg = kindCard.querySelector(".vc-shell-card-body") as HTMLElement;
    const segWrap = seg.createEl("div");
    inline(segWrap, {
      display: "flex",
      gap: "8px",
      flexWrap: "wrap",
    });
    const mkKind = (value: BulkOpKind, label: string) => {
      const c = segWrap.createEl("div");
      inline(c, {
        flex: "1 1 120px",
        padding: "10px 12px",
        border: "1px solid var(--background-modifier-border)",
        borderRadius: "8px",
        cursor: "pointer",
        textAlign: "center",
        color: "var(--text-normal)",
        background: "var(--background-primary)",
      });
      c.setText(label);
      c.onClickEvent(() => this.selectKind(value, c));
      this.kindCards.push({ card: c, value });
    };
    mkKind("property", "添加属性");
    mkKind("tag", "添加标签");
    // 默认选中
    this.selectKind("property", this.kindCards[0].card);

    // 子卡2：字段设置
    const fieldCard = buildShellCard({ title: "字段设置", icon: "text" });
    this.bodyEl.appendChild(fieldCard);
    this.fieldBody = fieldCard.querySelector(".vc-shell-card-body") as HTMLElement;
    // 预先汇总目标笔记里已存在的属性名（供「已有属性」联想，只读 metadataCache，无副作用）
    this.existingNames = this.collectExistingPropNames();
    this.renderFieldBody();

    // 子卡3：预览
    const previewCard = buildShellCard({ title: "预览（操作前核对）", icon: "eye" });
    this.bodyEl.appendChild(previewCard);
    this.previewBox = previewCard.querySelector(".vc-shell-card-body") as HTMLElement;
    inline(this.previewBox, {
      maxHeight: "300px",
      overflowY: "auto",
    });

    // 底栏
    this.confirmBtn = document.createElement("button");
    inline(this.confirmBtn, {
      padding: "8px 18px",
      borderRadius: "8px",
      border: "1px solid var(--interactive-accent)",
      background: "var(--interactive-accent)",
      color: "var(--text-on-accent)",
      cursor: "pointer",
      fontSize: "14px",
    });
    this.confirmBtn.setText("预览影响");
    this.confirmBtn.onClickEvent(() => this.onConfirm());
    this.footEl.appendChild(this.confirmBtn);

    // 执行进度 + 中止（E5）：默认隐藏，仅在执行期间出现
    this.progressEl = this.footEl.createEl("span");
    inline(this.progressEl, {
      fontSize: "12px",
      color: "var(--text-muted)",
      alignSelf: "center",
      display: "none",
    });
    this.stopBtn = this.footEl.createEl("button");
    inline(this.stopBtn, {
      padding: "6px 12px",
      borderRadius: "8px",
      border: "1px solid var(--background-modifier-border)",
      background: "var(--background-primary)",
      color: "var(--text-normal)",
      cursor: "pointer",
      display: "none",
    });
    this.stopBtn.setText("中止");
    this.stopBtn.onClickEvent(() => this.abortCtrl?.abort());

    // 私有字段提示
    const warn = this.footEl.createEl("div");
    inline(warn, {
      flex: "1 1 100%",
      marginTop: "6px",
      fontSize: "11px",
      color: "var(--text-muted)",
    });
    warn.setText(
      `提示：请勿操作私有字段（${PRIVATE_FIELDS.join("、")}），它们由你其它用途维护。`
    );

    this.runPreview();
  }

  private fieldBody!: HTMLElement;

  private selectKind(value: BulkOpKind, card: HTMLElement) {
    this.kind = value;
    for (const k of this.kindCards) {
      const sel = k.value === value;
      inline(k.card, {
        border: sel
          ? "1.5px solid var(--interactive-accent)"
          : "1px solid var(--background-modifier-border)",
        background: sel
          ? "color-mix(in srgb, var(--interactive-accent) 14%, var(--background-primary))"
          : "var(--background-primary)",
      });
    }
    this.renderFieldBody();
  }

  /** 切换「添加 / 删除」模式并刷新选中态、字段区与预览。 */
  private selectMode(value: BulkMode, card: HTMLElement) {
    this.mode = value;
    for (const m of this.modeCards) {
      const sel = m.value === value;
      inline(m.card, {
        border: sel
          ? "1.5px solid var(--interactive-accent)"
          : "1px solid var(--background-modifier-border)",
        background: sel
          ? "color-mix(in srgb, var(--interactive-accent) 14%, var(--background-primary))"
          : "var(--background-primary)",
      });
    }
    this.renderFieldBody();
    this.runPreview();
  }

  /** 汇总目标笔记里已存在的属性名（排除 Obsidian 内部键与标签/别名），供输入联想。 */
  private collectExistingPropNames(): string[] {
    const set = new Set<string>();
    for (const f of this.files) {
      const fm = this.plugin.app.metadataCache.getFileCache(f)?.frontmatter as
        | Record<string, unknown>
        | undefined;
      if (!fm) continue;
      for (const k of Object.keys(fm)) {
        if (k === "position" || k === "tags" || k === "aliases" || k === "cssclasses") continue;
        set.add(k);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh"));
  }

  /** 汇总某属性在目标笔记里已出现过的值（去重，供「追加/覆盖」时参考）。 */
  private collectExistingValues(name: string): string[] {
    if (!name) return [];
    const set = new Set<string>();
    const push = (x: unknown) => {
      if (x === undefined || x === null) return;
      set.add(x instanceof Date ? x.toISOString().slice(0, 10) : String(x));
    };
    for (const f of this.files) {
      const fm = this.plugin.app.metadataCache.getFileCache(f)?.frontmatter as
        | Record<string, unknown>
        | undefined;
      if (!fm || !Object.prototype.hasOwnProperty.call(fm, name)) continue;
      const v = fm[name];
      if (Array.isArray(v)) v.forEach(push);
      else push(v);
    }
    return [...set].slice(0, 50);
  }

  /** 切换「遇到已存在的属性」策略并刷新选中态（不触发预览，避免构造期引用未就绪的按钮）。 */
  private selectPolicy(v: ExistingPolicy) {
    this.policy = v;
    for (const p of this.policyCards) {
      const sel = p.value === v;
      inline(p.card, {
        border: sel
          ? "1.5px solid var(--interactive-accent)"
          : "1px solid var(--background-modifier-border)",
        background: sel
          ? "color-mix(in srgb, var(--interactive-accent) 14%, var(--background-primary))"
          : "var(--background-primary)",
      });
    }
  }

  private renderFieldBody() {
    if (!this.fieldBody) return; // 构造期 selectKind/selectMode 可能先于字段容器就绪被调用
    this.fieldBody.empty();
    if (this.kind === "property") {
      const nameListId = `vc-bulk-propname-${++datalistSeq}`;
      const valListId = `vc-bulk-propval-${datalistSeq}`;

      const row1 = this.fieldBody.createEl("div");
      inline(row1, { display: "flex", flexDirection: "column", gap: "4px", marginBottom: "8px" });
      row1.createEl("label", {
        text: `属性名（可挑已有的 ${this.existingNames.length} 个属性，也可输入新属性）`,
      });
      const nameInput = row1.createEl("input");
      inline(nameInput, {
        padding: "7px 9px",
        borderRadius: "7px",
        border: "1px solid var(--background-modifier-border)",
        background: "var(--background-primary)",
        color: "var(--text-normal)",
      });
      nameInput.value = this.propName;
      nameInput.placeholder = "例如：导入日期 / 阅读优先级 / 专题";
      nameInput.setAttribute("list", nameListId);
      const nameList = row1.createEl("datalist");
      nameList.id = nameListId;
      for (const n of this.existingNames) {
        const o = nameList.createEl("option");
        o.value = n;
      }

      if (this.mode === "add") {
        const row2 = this.fieldBody.createEl("div");
        inline(row2, { display: "flex", flexDirection: "column", gap: "4px" });
        row2.createEl("label", { text: "属性值（true/false 视为布尔，数字视为数值）" });
        const valInput = row2.createEl("input");
        inline(valInput, {
          padding: "7px 9px",
          borderRadius: "7px",
          border: "1px solid var(--background-modifier-border)",
          background: "var(--background-primary)",
          color: "var(--text-normal)",
        });
        valInput.value = this.propValue;
        valInput.placeholder = "例如：260925 / 优先 / 3 / true";
        valInput.setAttribute("list", valListId);
        const valList = row2.createEl("datalist");
        valList.id = valListId;
        // 值联想随属性名联动：列出该属性在目标笔记里已出现过的值
        const refreshValueOptions = () => {
          valList.empty();
          for (const v of this.collectExistingValues(this.propName.trim())) {
            const o = valList.createEl("option");
            o.value = v;
          }
        };
        refreshValueOptions();


        nameInput.addEventListener("input", () => {
          this.propName = nameInput.value;
          if (isPrivateField(this.propName)) {
            inline(nameInput, { border: "1.5px solid var(--text-error)" });
          } else {
            inline(nameInput, { border: "1px solid var(--background-modifier-border)" });
          }
          refreshValueOptions();
          this.runPreview();
        });


        valInput.addEventListener("input", () => {
          this.propValue = valInput.value;
          this.runPreview();
        });

        // 「遇到已存在的属性」三选一：跳过 / 追加值 / 覆盖
        const polBlock = this.fieldBody.createEl("div");
        inline(polBlock, { marginTop: "10px" });
        polBlock.createEl("label", { text: "遇到已存在的属性时：" });
        const polWrap = polBlock.createEl("div");
        inline(polWrap, { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "6px" });
        const opts: [ExistingPolicy, string, string][] = [
          ["skip", "跳过", "保留原值，只给缺失的笔记补上"],
          ["append", "追加值", "并入已有值（变列表，自动去重）"],
          ["overwrite", "覆盖", "用新值替换原有值"],
        ];
        this.policyCards = [];
        for (const [value, label, desc] of opts) {
          const c = polWrap.createEl("div");
          inline(c, {
            flex: "1 1 130px",
            padding: "8px 10px",
            border: "1px solid var(--background-modifier-border)",
            borderRadius: "8px",
            cursor: "pointer",
            background: "var(--background-primary)",
          });
          const t = c.createEl("div", { text: label });
          inline(t, { fontWeight: "600", color: "var(--text-normal)", fontSize: "13px" });
          const d = c.createEl("div", { text: desc });
          inline(d, {
            fontSize: "11px",
            color: "var(--text-muted)",
            lineHeight: "1.35",
            marginTop: "2px",
          });
          c.onClickEvent(() => {
            this.selectPolicy(value);
            this.runPreview();
          });
          this.policyCards.push({ card: c, value });
        }
        this.selectPolicy(this.policy);

        // 按文本写入：避免 260925 被识别成数字、2026-09-25 被识别成日期类型
        const textWrap = this.fieldBody.createEl("div");
        inline(textWrap, {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          marginTop: "10px",
          cursor: "pointer",
        });
        const textChk = textWrap.createEl("input");
        textChk.type = "checkbox";
        textChk.checked = this.forceText;

        textChk.addEventListener("change", () => {
          this.forceText = textChk.checked;
          this.runPreview();
        });
        const textLabel = textWrap.createSpan({ text: "按文本写入（保留原样，不被识别为数字/日期）" });
        textLabel.title =
          "勾选后：260925 保持为字符串「260925」；\n不勾选：260925 会写成数字，2026-09-25 会被 Obsidian 识别为日期类型。";
      } else {
        // 删除模式：可选「值匹配」，填了只删值等于它的，不填=整属性删除
        const matchWrap = this.fieldBody.createEl("div");
        inline(matchWrap, { display: "flex", flexDirection: "column", gap: "4px", marginTop: "10px" });
        matchWrap.createEl("label", {
          text: "值匹配（可选）：只删值等于此的属性；留空则删除整个属性",
        });
        const matchInput = matchWrap.createEl("input");
        inline(matchInput, {
          padding: "7px 9px",
          borderRadius: "7px",
          border: "1px solid var(--background-modifier-border)",
          background: "var(--background-primary)",
          color: "var(--text-normal)",
        });
        matchInput.value = this.propMatchValue;
        matchInput.placeholder = "例如：旧值 / 3 / true（留空=删整个属性）";
        matchInput.setAttribute("list", valListId);
        const matchList = matchWrap.createEl("datalist");
        matchList.id = valListId;
        for (const v of this.collectExistingValues(this.propName.trim())) {
          const o = matchList.createEl("option");
          o.value = v;
        }

        nameInput.addEventListener("input", () => {
          this.propName = nameInput.value;
          if (isPrivateField(this.propName)) {
            inline(nameInput, { border: "1.5px solid var(--text-error)" });
          } else {
            inline(nameInput, { border: "1px solid var(--background-modifier-border)" });
          }
          // 属性名变了，刷新值匹配联想
          matchList.empty();
          for (const v of this.collectExistingValues(this.propName.trim())) {
            const o = matchList.createEl("option");
            o.value = v;
          }
          this.runPreview();
        });

        matchInput.addEventListener("input", () => {
          this.propMatchValue = matchInput.value;
          this.runPreview();
        });
      }
      // 从已有属性点选（替代手打）：删除模式尤其需要，避免打错属性名
      this.renderPickRow(this.fieldBody, `从已有属性选择（${this.existingNames.length} 个）`, this.existingNames, this.propName.trim(), (v) => {
        this.propName = v;
        this.renderFieldBody();
        this.runPreview();
      });
    } else {
      const row1 = this.fieldBody.createEl("div");
      inline(row1, { display: "flex", flexDirection: "column", gap: "4px" });
      row1.createEl("label", { text: "标签名（无需输入 #；也可在下方从已有标签点选，避免打错）" });
      const tagInput = row1.createEl("input");
      inline(tagInput, {
        padding: "7px 9px",
        borderRadius: "7px",
        border: "1px solid var(--background-modifier-border)",
        background: "var(--background-primary)",
        color: "var(--text-normal)",
      });
      tagInput.value = this.tag;
      tagInput.placeholder = "例如：专题/待整理";
      // 用原生 addEventListener：onInputEvent / onChangeEvent 这套原型快捷方法在本仓 Obsidian 版本上不存在
        // （2026-10-27 用户报 `s.onInputEvent is not a function`；全仓仅此文件用过这两个方法）
      tagInput.addEventListener("input", () => {
        this.tag = normalizeTag(tagInput.value);
        tagInput.value = this.tag;
        this.runPreview();
      });

      if (this.mode === "add") {
        // 标签：保留「已存在则跳过」勾选（追加语义对标签无意义，追加只用于属性补值）
        const optWrap = this.fieldBody.createEl("div");
        inline(optWrap, {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          marginTop: "10px",
          cursor: "pointer",
        });
        const chk = optWrap.createEl("input");
        chk.type = "checkbox";
        chk.checked = this.skipExisting;

        chk.addEventListener("change", () => {
          this.skipExisting = chk.checked;
          this.runPreview();
        });
        optWrap.createSpan({ text: "已存在则跳过（避免覆盖原有值）" });
      } else {
        // 删除模式：是否连子孙标签一起删（#a/b → #a/b/c）
        const descWrap = this.fieldBody.createEl("div");
        inline(descWrap, {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          marginTop: "10px",
          cursor: "pointer",
        });
        const dchk = descWrap.createEl("input");
        dchk.type = "checkbox";
        dchk.checked = this.includeDescendants;

        dchk.addEventListener("change", () => {
          this.includeDescendants = dchk.checked;
          this.runPreview();
        });
        descWrap.createSpan({ text: "连子孙标签一起删（如 #a/b → #a/b/c）" });
      }
      // 从已有标签点选（替代手打）：列出库内标签，删除时不会打错
      this.renderPickRow(this.fieldBody, "从已有标签选择（点选，不用手打）", this.existingTags(), this.tag, (v) => {
        this.tag = normalizeTag(v);
        this.renderFieldBody();
        this.runPreview();
      });
    }
  }

  /** 库内已有标签（含 # 前缀，供点选）——避免手打打错 */
  private existingTags(): string[] {
    try {
      const mc = this.app.metadataCache as unknown as { getTags?: () => Record<string, number> };
      const tags = mc.getTags ? mc.getTags() : {};
      return Object.keys(tags).sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  /** 从「已有项」点选（替代手打）；删除模式尤其需要——打错名字会产生意外操作 */
  private renderPickRow(
    parent: HTMLElement,
    label: string,
    items: string[],
    current: string,
    onPick: (v: string) => void,
  ): void {
    if (!items.length) return;
    const wrap = parent.createEl("div");
    inline(wrap, { marginTop: "8px" });
    const cap = wrap.createEl("div", { text: label });
    inline(cap, { fontSize: "11px", color: "var(--text-muted)", marginBottom: "4px" });
    const row = wrap.createEl("div");
    inline(row, { display: "flex", flexWrap: "wrap", gap: "6px", maxHeight: "108px", overflowY: "auto" });
    for (const it of items) {
      const active = it === current;
      const chip = row.createEl("button", { text: it });
      inline(chip, {
        fontSize: "11px",
        padding: "3px 9px",
        borderRadius: "999px",
        border: `1px solid ${active ? "var(--interactive-accent)" : "var(--background-modifier-border)"}`,
        background: active
          ? "color-mix(in srgb, var(--interactive-accent) 18%, transparent)"
          : "var(--background-primary)",
        color: active ? "var(--interactive-accent)" : "var(--text-normal)",
        cursor: "pointer",
        maxWidth: "100%",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      });
      chip.onClickEvent(() => onPick(it));
    }
  }

  private currentReq(): BulkApplyRequest {
    const isProp = this.kind === "property";
    return {
      files: this.files,
      kind: this.kind,
      mode: this.mode,
      propName: isProp ? this.propName.trim() : undefined,
      propValue: this.mode === "add" && isProp ? this.propValue : undefined,
      tag: this.kind === "tag" ? this.tag : undefined,
      includeDescendants:
        this.mode === "delete" && !isProp ? this.includeDescendants : undefined,
      propMatchValue:
        this.mode === "delete" && isProp ? this.propMatchValue.trim() || undefined : undefined,
      // 属性用三选一策略；标签沿用「已存在则跳过」勾选（仅添加模式生效）
      existing:
        this.mode === "add"
          ? isProp
            ? this.policy
            : this.skipExisting
              ? "skip"
              : "overwrite"
          : undefined,
      forceText: this.mode === "add" && isProp ? this.forceText : undefined,
    };
  }

  private async runPreview() {
    // ⚠️ 必须早退：构造期 onOpen 会先调 selectMode()（模式卡先建、预览卡后建），此时 previewBox
    // 还没赋值。本方法是 async，同步抛错不会冒泡到 onOpen，只会变成一个 unhandledrejection
    // ——2026-10-27 用户报的 `Cannot read properties of undefined (reading 'empty')` 就是这条。
    if (!this.previewBox) return;
    const req = this.currentReq();
    if (this.kind === "property" && !req.propName) {
      this.previewBox.empty();
      const tip = this.previewBox.createEl("div");
      inline(tip, { color: "var(--text-muted)", fontSize: "12px", padding: "8px" });
      tip.setText("请输入属性名后预览。");
      this.setConfirmEnabled(false);
      return;
    }
    if (this.kind === "tag" && !req.tag) {
      this.previewBox.empty();
      const tip = this.previewBox.createEl("div");
      inline(tip, { color: "var(--text-muted)", fontSize: "12px", padding: "8px" });
      tip.setText("请输入标签名后预览。");
      this.setConfirmEnabled(false);
      return;
    }
    this.setConfirmEnabled(true);

    const pv = await previewBulkApply(this.app, req);
    this.previewBox.empty();

    const summary = this.previewBox.createEl("div");
    inline(summary, {
      fontSize: "13px",
      fontWeight: "600",
      marginBottom: "8px",
      color: "var(--text-normal)",
    });
    summary.setText(
      `将影响 ${pv.willAffect} 篇，跳过 ${pv.skipped} 篇（共 ${this.files.length} 篇）`
    );

    if (pv.willAffect === 0) {
      const none = this.previewBox.createEl("div");
      inline(none, { color: "var(--text-muted)", fontSize: "12px", padding: "6px" });
      none.setText("没有需要改动的笔记（可能都已存在该属性/标签）。");
      return;
    }

    const list = this.previewBox.createEl("div");
    inline(list, { display: "flex", flexDirection: "column", gap: "4px" });
    for (const row of pv.rows.slice(0, 200)) {
      if (row.action === "skip") continue;
      const item = list.createEl("div");
      inline(item, {
        display: "flex",
        gap: "8px",
        alignItems: "baseline",
        padding: "5px 8px",
        borderRadius: "6px",
        background: "color-mix(in srgb, var(--background-secondary) 60%, transparent)",
        fontSize: "12px",
      });
      const badge = item.createEl("span");
      const isDel = row.action === "delete";
      const isUpd = row.action === "update";
      inline(badge, {
        flex: "0 0 auto",
        padding: "1px 7px",
        borderRadius: "10px",
        fontSize: "10px",
        color: isDel ? "var(--text-error)" : isUpd ? "var(--text-warning)" : "var(--text-success)",
        background: isDel
          ? "color-mix(in srgb, var(--text-error) 18%, transparent)"
          : isUpd
            ? "color-mix(in srgb, var(--text-warning) 18%, transparent)"
            : "color-mix(in srgb, var(--text-success) 18%, transparent)",
      });
      badge.setText(isDel ? "删" : isUpd ? "改" : "新");
      const path = item.createEl("span");
      inline(path, { color: "var(--text-normal)", wordBreak: "break-all" });
      path.setText(row.file.path);
      const dt = item.createEl("span");
      inline(dt, { color: "var(--text-muted)", flex: "0 0 auto", marginLeft: "auto" });
      dt.setText(row.detail);
    }
    if (pv.rows.length > 200) {
      const more = this.previewBox.createEl("div");
      inline(more, { color: "var(--text-muted)", fontSize: "11px", padding: "4px" });
      more.setText(`…仅显示前 200 篇，实际将影响 ${pv.willAffect} 篇。`);
    }
  }

  private setConfirmEnabled(on: boolean) {
    if (!this.confirmBtn) return; // 构造期 selectMode 早于底栏创建
    this.confirmBtn.disabled = !on;
    inline(this.confirmBtn, {
      opacity: on ? "1" : "0.5",
      cursor: on ? "pointer" : "not-allowed",
    });
  }

  private async onConfirm() {
    const req = this.currentReq();
    if (this.kind === "property" && isPrivateField(req.propName ?? "")) {
      new Notice("⚠ 该属性属于你的私有字段，已禁止批量写入。如需操作请改个名字。");
      return;
    }
    const pv = await previewBulkApply(this.app, req);
    if (pv.willAffect === 0) {
      new Notice("没有需要改动的笔记。");
      return;
    }
    const confirmed = await this.confirmDialog(pv.willAffect, pv.skipped);
    if (!confirmed) return;

    // E5：进度 + 可中止。已处理的文件仍入撤销栈，可整体回滚。
    this.abortCtrl = new AbortController();
    this.setRunning(true);
    const { record, applied } = await applyBulk(this.app, {
      ...req,
      signal: this.abortCtrl.signal,
      onProgress: (done, total) => {
        if (this.progressEl) this.progressEl.setText(`执行中 ${done}/${total}…`);
      },
    });
    const aborted = this.abortCtrl.signal.aborted;
    this.abortCtrl = null;
    this.setRunning(false);

    if (applied > 0) {
      // 存回 plugin 的撤销栈（可连按多次撤销），供命令面板「撤销上次批量操作」回滚
      this.plugin.pushBulkUndo(record, req);
      auditLog.record({
        op: "properties-apply",
        // 只记**真正改动**的文件（中止时未处理的文件不入账本）
        files: record.snapshots.map((s) => s.path),
        ok: true,
      });
      // 只记实际改动数，不记字段名/值内容（避免私有字段信息进账本）
      chronicle.opBulk(applied);
      // 通知各视图（书架 / 读书日历 / 阅读画像）刷新，及时反映属性变更
      this.plugin.app.workspace.trigger("vc:note-props-changed" as any);
    }

    new Notice(
      aborted
        ? `已中止：完成 ${applied} 篇（已入撤销栈，可在命令面板「撤销上次批量操作」回滚）。`
        : `✅ 已为 ${applied} 篇笔记完成操作。可在命令面板执行「更好的仓库：撤销上次批量操作」回滚。`
    );
    this.close();
  }

  /** 执行期切换：禁用确认按钮，显示 / 隐藏进度与中止按钮（E5）。 */
  private setRunning(on: boolean) {
    this.confirmBtn.disabled = on;
    if (this.progressEl) {
      this.progressEl.style.display = on ? "" : "none";
      if (on) this.progressEl.setText("执行中 0/…");
    }
    if (this.stopBtn) this.stopBtn.style.display = on ? "" : "none";
  }

  /** 二次确认小窗 */
  private confirmDialog(willAffect: number, skipped: number): Promise<boolean> {
    return new Promise((resolve) => {
      const m = new Modal(this.app);
      m.titleEl.setText("确认批量操作");
      const c = m.contentEl;
      inline(c, { padding: "14px 16px" });
      const txt = c.createEl("div");
      inline(txt, { marginBottom: "14px", color: "var(--text-normal)", fontSize: "13px" });
      txt.setText(
        `即将对 ${willAffect} 篇笔记执行${
          this.mode === "delete"
            ? this.kind === "tag"
              ? `删除标签 #${this.tag}${this.includeDescendants ? "（含子孙）" : ""}`
              : `删除属性「${this.propName}」${this.propMatchValue.trim() ? `（值=${this.propMatchValue}）` : "（整属性）"}`
            : this.kind === "tag"
              ? `添加标签 #${this.tag}`
              : this.policy === "append"
                ? `为已有属性「${this.propName}」追加值 ${this.propValue}`
                : `设置 ${this.propName}=${this.propValue}`
        }，跳过 ${skipped} 篇。\n操作后可一键撤销。`
      );
      const bar = c.createEl("div");
      inline(bar, { display: "flex", gap: "10px", justifyContent: "flex-end" });
      const cancel = bar.createEl("button");
      inline(cancel, {
        padding: "7px 16px",
        borderRadius: "8px",
        border: "1px solid var(--background-modifier-border)",
        background: "var(--background-primary)",
        color: "var(--text-normal)",
        cursor: "pointer",
      });
      cancel.setText("取消");
      cancel.onClickEvent(() => {
        m.close();
        resolve(false);
      });
      const ok = bar.createEl("button");
      inline(ok, {
        padding: "7px 16px",
        borderRadius: "8px",
        border: "1px solid var(--interactive-accent)",
        background: "var(--interactive-accent)",
        color: "var(--text-on-accent)",
        cursor: "pointer",
      });
      ok.setText("确认执行");
      ok.onClickEvent(() => {
        m.close();
        resolve(true);
      });
      m.open();
    });
  }
}

/**
 * 入口：文件夹或文件列表 → 打开批量模态框。
 */
export function openBulkPropsFor(
  plugin: VaultChangelogPlugin,
  targets: (TFolder | TFile)[],
  initialMode: BulkMode = "add",
  initialProp?: string,
  initialKind?: BulkOpKind
): void {
  const files: TFile[] = [];
  let scopeLabel = "";
  const folders = targets.filter((t) => t instanceof TFolder) as TFolder[];
  const directFiles = targets.filter((t) => t instanceof TFile) as TFile[];

  for (const f of folders) {
    for (const ff of collectFilesInFolder(f)) if (!files.includes(ff)) files.push(ff);
  }
  for (const f of directFiles) if (!files.includes(f)) files.push(f);

  if (folders.length && directFiles.length) scopeLabel = `文件夹(${folders.length}) + 文件(${directFiles.length})`;
  else if (folders.length) scopeLabel = folders.map((f) => f.path || "/").join("、");
  else scopeLabel = `${directFiles.length} 个选中文档`;

  if (files.length === 0) {
    new Notice("所选范围没有 Markdown 笔记。");
    return;
  }
  new BulkPropsModal(plugin, files, scopeLabel, initialMode, initialProp, initialKind).open();
}

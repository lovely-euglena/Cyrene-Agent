// 浏览器点击命中的纯几何/安全判定（同时被页面内隔离世界的校验脚本复用）。
// 这些函数会被 Function.prototype.toString 注入页面脚本，必须自包含、无外部依赖。

export interface SnapshotBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SnapshotViewport {
  width: number;
  height: number;
}

export interface SnapshotHitProbe {
  x: number;
  y: number;
  kind: "center" | "corner" | "edge";
}

/**
 * 生成命中采样点：
 * - 可见盒（与视口求交）宽或高 <= 8px：退化为单点中心采样（记录在注释与测试中）
 * - 正常元素：中心 + 四角（比例内缩 20%）+ 四边中点，共 9 点
 * - 右/下边点远离边缘，避免落在经典滚动条/圆角边缘；调用方传入 client 盒进一步排除滚动条
 * - 坐标四舍五入并 clamp 进视口，去重
 */
export function buildSnapshotHitProbes(box: SnapshotBox, viewport: SnapshotViewport): SnapshotHitProbe[] {
  const width = Number(box.width);
  const height = Number(box.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
  const vw = Math.max(1, Math.floor(Number(viewport.width) || 0));
  const vh = Math.max(1, Math.floor(Number(viewport.height) || 0));
  const left = Math.max(0, Number(box.left) || 0);
  const top = Math.max(0, Number(box.top) || 0);
  const right = Math.min(vw, (Number(box.left) || 0) + width);
  const bottom = Math.min(vh, (Number(box.top) || 0) + height);
  const visibleWidth = right - left;
  const visibleHeight = bottom - top;
  if (!(visibleWidth > 0) || !(visibleHeight > 0)) return [];

  const clampPoint = (x: number, y: number, kind: SnapshotHitProbe["kind"]): SnapshotHitProbe => ({
    x: Math.max(0, Math.min(vw - 1, Math.round(x))),
    y: Math.max(0, Math.min(vh - 1, Math.round(y))),
    kind,
  });
  const cx = left + visibleWidth / 2;
  const cy = top + visibleHeight / 2;

  if (visibleWidth <= 8 || visibleHeight <= 8) {
    // 微小/亚像素元素：多点会落到边缘外或控件上，明确退化为中心单点。
    return [clampPoint(cx, cy, "center")];
  }

  const ix = visibleWidth * 0.2;
  const iy = visibleHeight * 0.2;
  const candidates: SnapshotHitProbe[] = [
    clampPoint(cx, cy, "center"),
    clampPoint(left + ix, top + iy, "corner"),
    clampPoint(right - ix, top + iy, "corner"),
    clampPoint(left + ix, bottom - iy, "corner"),
    clampPoint(right - ix, bottom - iy, "corner"),
    clampPoint(cx, top + iy, "edge"),
    clampPoint(cx, bottom - iy, "edge"),
    clampPoint(left + ix, cy, "edge"),
    clampPoint(right - ix, cy, "edge"),
  ];
  const seen = new Set<string>();
  const probes: SnapshotHitProbe[] = [];
  for (const probe of candidates) {
    const key = `${probe.x},${probe.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    probes.push(probe);
  }
  return probes;
}

/** 页面可控元素标识：只保留白名单 tag/role，去 class、过滤控制字符，避免注入提示词。 */
export function sanitizePageElementLabel(input: { tag?: unknown; role?: unknown }): string {
  const rawTag = typeof input.tag === "string" ? input.tag.toLowerCase() : "";
  const tag = /^[a-z][a-z0-9-]{0,31}$/.test(rawTag) ? rawTag : "element";
  const rawRole = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
  const knownRoles = new Set([
    "alert", "alertdialog", "application", "article", "banner", "button", "cell", "checkbox",
    "complementary", "contentinfo", "dialog", "document", "feed", "figure", "form", "grid",
    "gridcell", "group", "heading", "img", "link", "list", "listbox", "listitem", "log", "main",
    "marquee", "math", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio",
    "navigation", "none", "note", "option", "presentation", "progressbar", "radio", "radiogroup",
    "region", "row", "rowgroup", "rowheader", "scrollbar", "search", "searchbox", "separator",
    "slider", "spinbutton", "status", "switch", "tab", "table", "tablist", "tabpanel", "term",
    "textbox", "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem",
  ]);
  const role = knownRoles.has(rawRole) ? rawRole : "";
  return role ? `<${tag} role=${role}>` : `<${tag}>`;
}

/**
 * 判断辅助命中元素是否为交互控件（语义标签/role/可聚焦/显式可编辑等）。
 * 目标自身允许是交互控件；但其内部后代命中交互控件时必须拒绝该采样点，避免误点破坏性控件。
 * 另补充保守启发式（审查 !149 P1-4）：自绘控件常见 cursor:pointer / draggable / on* 事件属性 /
 * canvas / area 也拒绝；closed shadow 与 addEventListener 注册的监听无法从页面外识别，属已记录残余限制。
 */
export function isInteractiveElementDescriptor(input: {
  tag?: unknown;
  role?: unknown;
  tabIndex?: unknown;
  contentEditable?: unknown;
  cursor?: unknown;
  draggable?: unknown;
  hasEventHandler?: unknown;
}): boolean {
  const tag = typeof input.tag === "string" ? input.tag.toLowerCase() : "";
  const interactiveTags = new Set([
    "a", "button", "input", "select", "textarea", "option", "optgroup", "summary",
    "details", "label", "audio", "video", "iframe", "object", "embed", "canvas", "area",
  ]);
  if (interactiveTags.has(tag)) return true;
  const role = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
  const interactiveRoles = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox",
    "menuitemradio", "option", "combobox", "textbox", "searchbox", "spinbutton", "slider", "scrollbar",
  ]);
  if (interactiveRoles.has(role)) return true;
  if (typeof input.tabIndex === "number" && input.tabIndex >= 0) return true;
  if (typeof input.cursor === "string" && input.cursor.trim().toLowerCase() === "pointer") return true;
  if (input.draggable === true
    || (typeof input.draggable === "string" && input.draggable.trim().toLowerCase() === "true")) return true;
  if (input.hasEventHandler === true) return true;
  const contentEditable = typeof input.contentEditable === "string"
    ? input.contentEditable.trim().toLowerCase()
    : input.contentEditable;
  if (contentEditable === true || contentEditable === "true"
    || contentEditable === "" || contentEditable === "plaintext-only") return true;
  return false;
}

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import type { WebContents } from "electron";
import {
  buildSnapshotHitProbes,
  isInteractiveElementDescriptor,
  sanitizePageElementLabel,
} from "./snapshot-target-probes";

const PLAYWRIGHT_WORLD_ID = 9876;
const PLAYWRIGHT_GLOBAL = "__cyrenePlaywrightInjected";
const GENERATED_SOURCE_ASSIGNMENT = /\bsource\d+\s*=\s*/g;

export interface RuntimePageElement {
  ref: string;
  description: string;
  tag: string;
  href?: string;
  context?: string;
  bounds: [number, number, number, number];
  inViewport: boolean;
  disabled: boolean;
  id?: string;
  classes: string[];
  attributes: Record<string, string>;
}

export interface RuntimeSnapshot {
  observationId: string;
  ariaSnapshot: string;
  elements: RuntimePageElement[];
  totalReferences: number;
  note: string;
}

let injectedSourceCache: string | undefined;
const initializedContents = new WeakSet<WebContents>();

function readStringLiteralEnd(source: string, start: number): number {
  const quote = source[start];
  if (quote !== "'" && quote !== '"') {
    throw new Error("Playwright generated source is not a string literal");
  }
  let escaped = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === quote) return index + 1;
  }
  throw new Error("Playwright generated source string is unterminated");
}

/**
 * Playwright does not publicly export its injected selector runtime. Read the generated
 * runtime from the exact installed playwright-core package and verify its expected API.
 */
function getPlaywrightInjectedSource(): string {
  if (injectedSourceCache) return injectedSourceCache;

  const packageJsonPath = require.resolve("playwright-core/package.json");
  const bundlePath = join(dirname(packageJsonPath), "lib", "coreBundle.js");
  const bundle = readFileSync(bundlePath, "utf8");
  GENERATED_SOURCE_ASSIGNMENT.lastIndex = 0;
  let assignment: RegExpExecArray | null;
  while ((assignment = GENERATED_SOURCE_ASSIGNMENT.exec(bundle))) {
    const start = assignment.index + assignment[0].length;
    const quote = bundle[start];
    // coreBundle.js also has ordinary assignments such as `source = this.value`.
    // Only generated source payloads are string literals.
    if (quote !== "'" && quote !== '"') continue;
    const end = readStringLiteralEnd(bundle, start);
    const literal = bundle.slice(start, end);
    // The injected selector runtime is hundreds of KB; skip smaller unrelated source literals.
    if (literal.length < 100_000) continue;
    let decoded: unknown;
    try {
      decoded = runInNewContext(literal, Object.create(null), { timeout: 1_000 });
    } catch {
      continue;
    }
    if (typeof decoded !== "string") continue;
    if (
      decoded.includes("module.exports = __toCommonJS(injectedScript_exports)") &&
      decoded.includes("ariaSnapshot(node, options)")
    ) {
      injectedSourceCache = decoded;
      return decoded;
    }
  }
  throw new Error("Unable to find the Playwright injected selector runtime in playwright-core");
}

function buildInitializationScript(): string {
  const source = getPlaywrightInjectedSource();
  const options = JSON.stringify({
    browserName: "chromium",
    customEngines: [],
    isUnderTest: false,
    sdkLanguage: "javascript",
    stableRafCount: 1,
    testIdAttributeName: "data-testid",
  });
  return `(() => {
    try {
      const runtimeExports = (() => {
        const module = {};
        ${source}
        return module.exports;
      })();
      if (typeof runtimeExports?.InjectedScript !== "function") {
        throw new Error("Playwright InjectedScript export is unavailable");
      }
      // This generated bundle exports a factory that returns the class.
      const InjectedScript = runtimeExports.InjectedScript();
      if (typeof InjectedScript !== "function") {
        throw new Error("Playwright InjectedScript factory returned no constructor");
      }
      globalThis.${PLAYWRIGHT_GLOBAL} = new InjectedScript(globalThis, ${options});
      return true;
    } catch (error) {
      return {
        __cyrenePlaywrightError: {
          name: String(error?.name || "Error"),
          message: String(error?.message || error),
          stack: String(error?.stack || ""),
        },
      };
    }
  })()`;
}

const SNAPSHOT_SCRIPT = `(() => {
  try {
  const injected = globalThis.${PLAYWRIGHT_GLOBAL};
  const root = document.body || document.documentElement;
  if (!injected || !root) throw new Error("Playwright snapshot runtime is unavailable");

  const snapshot = injected.ariaSnapshot(root, { mode: "ai" });
  const refs = new Map();
  const elements = [];
  const lines = String(snapshot || "").split("\\n");
  const seen = new Set();
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;

  for (const line of lines) {
    const match = line.match(/\\[ref=([^\\]]+)\\]/);
    if (!match || seen.has(match[1])) continue;
    const ref = match[1];
    seen.add(ref);
    let element;
    try {
      const selector = injected.parseSelector("aria-ref=" + ref);
      element = injected.querySelectorAll(selector, root)[0];
    } catch {
      continue;
    }
    if (!element) continue;

    refs.set(ref, element);
    const rect = element.getBoundingClientRect();
    const tag = element.localName || "";
    const href = element instanceof HTMLAnchorElement ? element.href : "";
    const contextContainer = element.closest("tr,[role='row'],li,[role='listitem'],article,[role='article'],[role='dialog']");
    const contextText = contextContainer && contextContainer !== element
      ? String(contextContainer.innerText || "").replace(/\\s+/g, " ").trim()
      : "";
    const attributes = {};
    for (const name of ["aria-label", "aria-labelledby", "title", "alt", "placeholder", "type", "name", "href", "data-testid"]) {
      const value = element.getAttribute?.(name);
      if (value) attributes[name] = String(value);
    }

    elements.push({
      ref,
      description: line.trim().replace(/^[-*]\\s*/, "").replace(/\\s*\\[ref=[^\\]]+\\]/, ""),
      tag,
      ...(href && /^https?:/i.test(href) ? { href } : {}),
      ...(contextText ? { context: contextText } : {}),
      bounds: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
      inViewport: rect.top < viewportHeight && rect.bottom > 0 && rect.left < viewportWidth && rect.right > 0,
      disabled: Boolean(element.disabled || element.getAttribute?.("aria-disabled") === "true"),
      ...(element.id ? { id: String(element.id) } : {}),
      classes: Array.from(element.classList || []).map((name) => String(name)),
      attributes,
    });
  }

  elements.sort((left, right) => Number(Boolean(right.inViewport)) - Number(Boolean(left.inViewport)));
  globalThis.__cyreneBrowserObservationId = "__CYRENE_OBSERVATION_ID__";
  globalThis.__cyreneBrowserRefs = refs;
  globalThis.__cyreneBrowserSnapshotText = String(snapshot || "");
  return {
    observationId: globalThis.__cyreneBrowserObservationId,
    ariaSnapshot: String(snapshot || ""),
    elements,
    totalReferences: elements.length,
    note: "ariaSnapshot 是 Playwright 原始语义树；ref 与树中的编号对应。elements 保存位置、属性和 CSS class 等补充信息。",
  };
  } catch (error) {
    return {
      __cyrenePlaywrightError: {
        name: String(error?.name || "Error"),
        message: String(error?.message || error),
        stack: String(error?.stack || ""),
      },
    };
  }
})()`;

const START_ELEMENT_PICKER_SCRIPT = `(() => {
  const previous = globalThis.__cyreneBrowserElementPicker;
  if (previous?.cleanup) previous.cleanup();
  const injected = globalThis.${PLAYWRIGHT_GLOBAL};
  if (!injected || !document.documentElement) return { ok: false };
  let hovered = null;
  let selected = null;
  const savedStyles = new WeakMap();
  const restoreOutline = (element) => {
    const saved = element && savedStyles.get(element);
    if (!saved) return;
    for (const [name, value, priority] of saved) {
      if (value) element.style.setProperty(name, value, priority);
      else element.style.removeProperty(name);
    }
    savedStyles.delete(element);
  };
  const highlight = (element) => {
    if (!element || element === document.documentElement || element === document.body) return;
    if (hovered !== element) {
      restoreOutline(hovered);
      hovered = element;
      savedStyles.set(element, ["outline", "outline-offset", "box-shadow"].map((name) => [
        name, element.style.getPropertyValue(name), element.style.getPropertyPriority(name),
      ]));
      element.style.setProperty("outline", "2px solid #ff4f91", "important");
      element.style.setProperty("outline-offset", "2px", "important");
      element.style.setProperty("box-shadow", "0 0 0 4px rgba(255,79,145,.25)", "important");
    }
  };
  const onMove = (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const element = path.find((item) => item instanceof Element) || (event.target instanceof Element ? event.target : null);
    highlight(element);
  };
  const onClick = (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    let element = path.find((item) => item instanceof Element) || (event.target instanceof Element ? event.target : null);
    if (!element || element === document.documentElement || element === document.body) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const refs = globalThis.__cyreneBrowserRefs;
    let ref = "";
    if (refs instanceof Map) {
      let candidateNode = element;
      while (candidateNode && candidateNode !== document.body) {
        for (const [candidate, node] of refs) {
          if (node === candidateNode) {
            ref = String(candidate);
            element = candidateNode;
            break;
          }
        }
        if (ref) break;
        candidateNode = candidateNode.parentElement;
      }
    }
    const rawSnapshot = String(globalThis.__cyreneBrowserSnapshotText || "");
    const snapshotLines = rawSnapshot.split("\\n");
    const selectedLineIndex = ref
      ? snapshotLines.findIndex((candidate) => candidate.includes("[ref=" + ref + "]"))
      : -1;
    const line = selectedLineIndex >= 0 ? snapshotLines[selectedLineIndex] : "";
    const snapshotContext = [];
    if (selectedLineIndex >= 0) {
      const indentation = (value) => value.length - value.trimStart().length;
      const selectedIndentation = indentation(line);
      for (let index = selectedLineIndex - 1; index >= 0; index -= 1) {
        const candidate = snapshotLines[index];
        if (!candidate.trim()) continue;
        if (indentation(candidate) < selectedIndentation) snapshotContext.unshift(candidate);
      }
      snapshotContext.push(line);
    }
    const semantic = line || String(injected.ariaSnapshot(element, { mode: "ai" }) || "").split("\\n")[0] || element.localName;
    const rect = element.getBoundingClientRect();
    const attributes = {};
    for (const name of ["aria-label", "aria-labelledby", "title", "alt", "placeholder", "type", "name", "href", "data-testid", "role"]) {
      const value = element.getAttribute(name);
      if (value) attributes[name] = String(value);
    }
    const style = getComputedStyle(element);
    const computedStyle = {};
    for (const name of ["display", "position", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "lineHeight", "margin", "padding", "width", "height", "borderRadius"]) {
      computedStyle[name] = String(style[name] || "");
    }
    const text = String(element.innerText || element.textContent || "").replace(/\\s+/g, " ").trim();
    const name = String(element.getAttribute("aria-label") || element.getAttribute("title") || element.getAttribute("alt") || text || element.localName).slice(0, 240);
    selected = {
      observationId: globalThis.__cyreneBrowserObservationId,
      ref: ref || undefined,
      name,
      snapshotLine: line || semantic.trim(),
      ...(snapshotContext.length > 0 ? { snapshotContext } : {}),
      tag: String(element.localName || ""),
      id: element.id ? String(element.id) : undefined,
      classes: Array.from(element.classList || []).map((item) => String(item)),
      attributes,
      bounds: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
      computedStyle,
    };
    cleanup(false);
  };
  const onKey = (event) => {
    if (event.key === "Escape") cleanup(true);
  };
  function cleanup(cancelled) {
    document.removeEventListener("pointermove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    restoreOutline(hovered);
    hovered = null;
    if (globalThis.__cyreneBrowserElementPicker) {
      globalThis.__cyreneBrowserElementPicker.active = false;
      globalThis.__cyreneBrowserElementPicker.cancelled = Boolean(cancelled);
      globalThis.__cyreneBrowserElementPicker.selected = selected;
      globalThis.__cyreneBrowserElementPicker.cleanup = null;
    }
  }
  globalThis.__cyreneBrowserElementPicker = { active: true, cancelled: false, selected: null, cleanup };
  document.addEventListener("pointermove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
  return { ok: true };
})()`;

const READ_ELEMENT_PICKER_SCRIPT = `(() => {
  const picker = globalThis.__cyreneBrowserElementPicker;
  if (!picker) return { active: false, cancelled: true };
  return { active: Boolean(picker.active), cancelled: Boolean(picker.cancelled), selected: picker.selected || null };
})()`;

const CANCEL_ELEMENT_PICKER_SCRIPT = `(() => {
  const picker = globalThis.__cyreneBrowserElementPicker;
  if (picker?.cleanup) picker.cleanup(true);
  return true;
})()`;

function wrapRuntimeScript(script: string): string {
  return `(() => {
    try {
      const run = new Function("return (" + ${JSON.stringify(script)} + ");");
      return run();
    } catch (error) {
      return {
        __cyrenePlaywrightError: {
          name: String(error?.name || "Error"),
          message: String(error?.message || error),
          stack: String(error?.stack || ""),
        },
      };
    }
  })()`;
}

function throwIfRuntimeError(stage: string, result: unknown): void {
  if (!result || typeof result !== "object") return;
  const runtimeError = (result as {
    __cyrenePlaywrightError?: { name?: string; message?: string; stack?: string };
  }).__cyrenePlaywrightError;
  if (!runtimeError) return;
  const detail = [runtimeError.name, runtimeError.message].filter(Boolean).join(": ");
  const stack = runtimeError.stack ? `\n${runtimeError.stack}` : "";
  throw new Error(`Playwright ${stage} 脚本异常：${detail}${stack}`);
}

export function resetPlaywrightPageSnapshot(contents: WebContents): void {
  initializedContents.delete(contents);
}

export async function capturePlaywrightPageSnapshot(contents: WebContents): Promise<RuntimeSnapshot> {
  if (!initializedContents.has(contents)) {
    const initialization = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [
      { code: wrapRuntimeScript(buildInitializationScript()) },
    ]);
    throwIfRuntimeError("初始化", initialization);
    initializedContents.add(contents);
  }
  const observationId = randomUUID();
  const snapshot = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [
    { code: wrapRuntimeScript(SNAPSHOT_SCRIPT.replace("__CYRENE_OBSERVATION_ID__", observationId)) },
  ]);
  throwIfRuntimeError("页面快照", snapshot);
  const result = snapshot as Partial<RuntimeSnapshot> | null;
  if (!result || typeof result.ariaSnapshot !== "string" || !Array.isArray(result.elements)
    || typeof result.totalReferences !== "number") {
    throw new Error("Playwright 页面快照脚本没有返回有效快照");
  }
  return { ...result, observationId } as RuntimeSnapshot;
}

export type SnapshotTargetValidation =
  | { ok: true; x: number; y: number; hit: string; hitSensitive: boolean; hitEditable: boolean }
  | {
    ok: false;
    reason?: "stale" | "disabled" | "invisible" | "occluded" | "interactive-descendant";
    occludedBy?: string;
    blockedByInteractiveDescendant?: boolean;
  };

/** Validate the original node kept in the same isolated world as Playwright's aria-ref map. */
export async function validatePlaywrightSnapshotTarget(
  contents: WebContents,
  input: { observationId: string; ref: string; description: string },
): Promise<SnapshotTargetValidation> {
  const serialized = JSON.stringify(input);
  const script = `(() => {
    const expected = ${serialized};
    const buildProbes = ${buildSnapshotHitProbes.toString()};
    const sanitizeLabel = ${sanitizePageElementLabel.toString()};
    const isInteractive = ${isInteractiveElementDescriptor.toString()};
    const refs = globalThis.__cyreneBrowserRefs;
    if (globalThis.__cyreneBrowserObservationId !== expected.observationId || !(refs instanceof Map)) return { ok: false, reason: "stale" };
    const node = refs.get(expected.ref);
    if (!(node instanceof Element) || !node.isConnected) return { ok: false, reason: "stale" };
    const injected = globalThis.${PLAYWRIGHT_GLOBAL};
    if (!injected) return { ok: false, reason: "stale" };
    const currentLine = String(injected.ariaSnapshot(node, { mode: "ai" }) || "").split("\\n")[0]
      .trim().replace(/^[-*]\\s*/, "").replace(/\\s*\\[ref=[^\\]]+\\]/, "");
    if (currentLine !== expected.description) return { ok: false, reason: "stale" };
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (node.matches(":disabled") || node.getAttribute("aria-disabled") === "true") return { ok: false, reason: "disabled" };
    if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none") return { ok: false, reason: "invisible" };
    // clientWidth/clientLeft 是布局像素；元素有 CSS transform: scale() 时需按
    // getBoundingClientRect 与 offsetWidth/offsetHeight 的比例换算后统一到视口坐标。
    const layoutWidth = typeof node.offsetWidth === "number" && node.offsetWidth > 0 ? node.offsetWidth : rect.width;
    const layoutHeight = typeof node.offsetHeight === "number" && node.offsetHeight > 0 ? node.offsetHeight : rect.height;
    const scaleX = layoutWidth > 0 ? rect.width / layoutWidth : 1;
    const scaleY = layoutHeight > 0 ? rect.height / layoutHeight : 1;
    const clientWidth = typeof node.clientWidth === "number" && node.clientWidth > 0
      ? node.clientWidth * scaleX
      : rect.width;
    const clientHeight = typeof node.clientHeight === "number" && node.clientHeight > 0
      ? node.clientHeight * scaleY
      : rect.height;
    const box = {
      left: rect.left + (typeof node.clientLeft === "number" ? node.clientLeft : 0) * scaleX,
      top: rect.top + (typeof node.clientTop === "number" ? node.clientTop : 0) * scaleY,
      width: Math.min(rect.width, clientWidth),
      height: Math.min(rect.height, clientHeight),
    };
    const probes = buildProbes(box, {
      width: document.documentElement.clientWidth || window.innerWidth || 0,
      height: document.documentElement.clientHeight || window.innerHeight || 0,
    });
    if (probes.length === 0) return { ok: false, reason: "invisible" };
    const parentAcrossShadow = (el) => {
      if (el.parentElement) return el.parentElement;
      const root = el.getRootNode ? el.getRootNode() : null;
      return root && root.host ? root.host : null;
    };
    const deepHit = (x, y) => {
      let el = document.elementFromPoint(x, y);
      let guard = 0;
      while (el && el.shadowRoot && guard < 8) {
        const inner = typeof el.shadowRoot.elementFromPoint === "function" ? el.shadowRoot.elementFromPoint(x, y) : null;
        if (!inner || inner === el) break;
        el = inner;
        guard += 1;
      }
      return el;
    };
    const isAncestorOrSelf = (ancestor, el) => {
      let cur = el;
      let guard = 0;
      while (cur && guard < 1024) {
        if (cur === ancestor) return true;
        cur = parentAcrossShadow(cur);
        guard += 1;
      }
      return false;
    };
    const describe = (el) => sanitizeLabel({
      tag: el && el.tagName ? String(el.tagName).toLowerCase() : "",
      role: el && typeof el.getAttribute === "function" ? el.getAttribute("role") : null,
    });
    const isSensitive = (el) => {
      if (!el || typeof el.getAttribute !== "function") return false;
      const values = ["type", "autocomplete", "name", "id", "placeholder", "role", "aria-label", "inputmode"]
        .map((name) => name + "=" + String(el.getAttribute(name) || ""))
        .join(" ").toLowerCase();
      return /type=password|one-time-code|current-password|new-password|password|passwd|otp|verification|security.?code|credit.?card|card.?number|cvv|cvc|payment/i.test(values);
    };
    const hitSensitive = (hit) => {
      let cur = hit;
      let guard = 0;
      while (cur && guard < 1024) {
        if (isSensitive(cur)) return true;
        if (cur === node) break;
        cur = parentAcrossShadow(cur);
        guard += 1;
      }
      return false;
    };
    const interactiveBetween = (hit) => {
      let cur = hit;
      let guard = 0;
      while (cur && cur !== node && guard < 1024) {
        const style = typeof getComputedStyle === "function" ? getComputedStyle(cur) : null;
        const parent = parentAcrossShadow(cur);
        const parentStyle = parent && typeof getComputedStyle === "function" ? getComputedStyle(parent) : null;
        // 只认「自身定义」的 pointer cursor：后代继承自目标按钮的 cursor:pointer 不应误判为控件。
        const pointerCursor = !!style && style.cursor === "pointer"
          && (!parentStyle || parentStyle.cursor !== "pointer");
        const attrNames = typeof cur.getAttributeNames === "function" ? cur.getAttributeNames() : [];
        const inlineHandler = attrNames.some((name) => String(name).toLowerCase().startsWith("on"));
        const hasEventHandler = inlineHandler || typeof cur.onclick === "function";
        if (isInteractive({
          tag: cur.tagName ? String(cur.tagName).toLowerCase() : "",
          role: typeof cur.getAttribute === "function" ? cur.getAttribute("role") : null,
          tabIndex: typeof cur.tabIndex === "number" ? cur.tabIndex : null,
          // 只读显式 contenteditable 属性：宿主的后代 isContentEditable 也会是 true，
          // 用继承值会误拒富文本编辑器目标内部的段落/span（审查 !149 P1-3）。
          contentEditable: typeof cur.getAttribute === "function" ? cur.getAttribute("contenteditable") : null,
          cursor: pointerCursor ? "pointer" : null,
          draggable: typeof cur.getAttribute === "function" ? cur.getAttribute("draggable") : null,
          hasEventHandler,
        })) return true;
        cur = parentAcrossShadow(cur);
        guard += 1;
      }
      return false;
    };
    const isEditable = (el) => {
      const nonTextInputTypes = new Set([
        "file", "checkbox", "radio", "button", "submit", "reset", "image", "hidden", "range", "color",
      ]);
      let cur = el;
      let guard = 0;
      while (cur && guard < 1024) {
        const tag = cur.tagName ? String(cur.tagName).toLowerCase() : "";
        if (tag === "input") {
          const type = String(typeof cur.getAttribute === "function" ? cur.getAttribute("type") || "text" : "text")
            .trim().toLowerCase();
          if (!nonTextInputTypes.has(type)) return true;
        }
        if (tag === "textarea") return true;
        if (typeof cur.getAttribute === "function") {
          const ce = cur.getAttribute("contenteditable");
          if (ce !== null && String(ce).trim().toLowerCase() !== "false") return true;
          const role = String(cur.getAttribute("role") || "").trim().toLowerCase();
          if (role === "textbox" || role === "searchbox") return true;
        }
        if (cur === node) break;
        cur = parentAcrossShadow(cur);
        guard += 1;
      }
      return false;
    };
    const blockers = [];
    let sawInteractiveDescendant = false;
    const center = probes.find((probe) => probe.kind === "center");
    for (const probe of probes) {
      const hit = deepHit(probe.x, probe.y);
      if (!hit) continue;
      if (hit === node) {
        return {
          ok: true, x: probe.x, y: probe.y, hit: describe(hit),
          hitSensitive: hitSensitive(hit), hitEditable: isEditable(hit),
        };
      }
      if (isAncestorOrSelf(node, hit)) {
        if (interactiveBetween(hit)) {
          sawInteractiveDescendant = true;
          continue;
        }
        return {
          ok: true, x: probe.x, y: probe.y, hit: describe(hit),
          hitSensitive: hitSensitive(hit), hitEditable: isEditable(hit),
        };
      }
      // 圆角外/边缘采样可能命中目标祖先或根元素，不算遮挡；跳过该点。
      if (isAncestorOrSelf(hit, node)) continue;
      if (hit === document.documentElement || hit === document.body) continue;
      blockers.push({ probe, label: describe(hit) });
    }
    const centerBlocked = center && blockers.find((entry) => entry.probe.x === center.x && entry.probe.y === center.y);
    const blocker = centerBlocked || blockers[0];
    return {
      ok: false,
      reason: blocker ? "occluded" : sawInteractiveDescendant ? "interactive-descendant" : "invisible",
      ...(blocker ? { occludedBy: blocker.label } : {}),
      ...(sawInteractiveDescendant ? { blockedByInteractiveDescendant: true } : {}),
    };
  })()`;
  const result = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [{ code: script }]);
  if (result && typeof result === "object" && (result as { ok?: boolean }).ok === true) {
    const ok = result as { ok: true; x: number; y: number; hit?: string; hitSensitive?: boolean; hitEditable?: boolean };
    return {
      ok: true,
      x: ok.x,
      y: ok.y,
      hit: typeof ok.hit === "string" ? ok.hit : "<element>",
      hitSensitive: ok.hitSensitive === true,
      hitEditable: ok.hitEditable === true,
    };
  }
  return result && typeof result === "object" ? result as SnapshotTargetValidation : { ok: false };
}

export async function startPlaywrightElementPicker(contents: WebContents): Promise<RuntimeSnapshot> {
  const snapshot = await capturePlaywrightPageSnapshot(contents);
  const result = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [
    { code: wrapRuntimeScript(START_ELEMENT_PICKER_SCRIPT) },
  ]);
  throwIfRuntimeError("启动元素选择", result);
  if (!result || typeof result !== "object" || (result as { ok?: boolean }).ok !== true) {
    throw new Error("无法在当前页面启动元素选择");
  }
  return snapshot;
}

export async function readPlaywrightElementPicker(contents: WebContents): Promise<{
  active: boolean;
  cancelled: boolean;
  selected?: Omit<import("../../shared/browser-panel-types").BrowserElementSelection, "tabId" | "pageUrl" | "pageTitle"> | null;
}> {
  const result = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [
    { code: wrapRuntimeScript(READ_ELEMENT_PICKER_SCRIPT) },
  ]);
  throwIfRuntimeError("读取元素选择", result);
  return result as { active: boolean; cancelled: boolean; selected?: Omit<import("../../shared/browser-panel-types").BrowserElementSelection, "tabId" | "pageUrl" | "pageTitle"> | null };
}

export async function cancelPlaywrightElementPicker(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return;
  const result = await contents.executeJavaScriptInIsolatedWorld(PLAYWRIGHT_WORLD_ID, [
    { code: wrapRuntimeScript(CANCEL_ELEMENT_PICKER_SCRIPT) },
  ]);
  throwIfRuntimeError("取消元素选择", result);
}

/**
 * 远程资源放行判定与临时同意状态机（issue #192）
 *
 * 三层同意模型：
 *  - 默认拦截：未获同意的 http(s) 远程图片不加载（渲染占位卡片）
 *  - 临时同意（本文件，不落盘）：本次允许（精确 URL，内存）/ 本会话允许（域，应用运行期）
 *  - 持久白名单：设置持久化（shared/security-settings.ts，设置窗编辑）
 *
 * 纯状态机不依赖 DOM，契约测试见 remote-resource-policy.test.ts。
 */

import { LOCAL_IMAGE_PROTOCOLS, normalizeWhitelistDomain } from "../../../../../shared/security-settings";

/** 远程资源判定结果：local=主进程白名单协议直接放行；allowed=白名单/已同意；blocked=待占位 */
export interface RemoteImagePolicyInput {
  blockEnabled: boolean;
  fileImageAllowed: boolean;
  whitelist: readonly string[];
}

export type RemoteImageVerdict = "local" | "allowed" | "blocked";

export function extractDomain(src: string): string {
  try {
    return new URL(src).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/** img src 判定：主进程映射协议 → local；file:// → 看 fileImageAllowed；白名单/已同意/关闭拦截 → allowed；其余 → blocked */
export function judgeRemoteImage(src: string, input: RemoteImagePolicyInput, grants: ConsentGrants): RemoteImageVerdict {
  if (isLocalProtocol(src)) return "local";
  // !193 P0-3 修复：file:// 分支保留作纵深防御第二层——管线层 sanitize protocols.src
  // 无 file + rehype-harden blockedProtocols 固含 file:，src 在组件渲染前已被剥空，
  // fileImageAllowed 开关当前不可达（闭环留后续批：需同时改 sanitize+harden）。
  if (src.startsWith("file://")) return input.fileImageAllowed ? "allowed" : "blocked";
  // !193 P0-3 修复：相对路径收紧——生产聊天窗是 loadFile 的 file:// 页面，
  // `![x](../../../../Users/x/secret.png)` 会解析为 file:/// 本地文件加载/onerror 侧信道。
  // data:image/ 在 isLocalProtocol 已放行；其余非 http(s) 一律拦截。
  // data:image/ 内联数据无外呼风险，放行（相对路径拦截的显式例外）
  if (src.startsWith("data:image/")) return "allowed";
  // !193 P2-6：斜杠归一——`https:/evil.com`/`https:evil.com` 这类单斜杠/无斜杠写法
  // 不匹配下方双斜杠正则；当前没成为绕过是靠 rehype-harden 先归一了 src（隐式依赖，
  // harden 配置/顺序变化或新增其他图片入口就失效）。此处显式归一，不再依赖上游。
  const normalized = src.replace(/^(https?):\/*/i, "$1://");
  if (!/^https?:\/\//i.test(normalized)) return "blocked";
  if (!input.blockEnabled) return "allowed";
  const domain = extractDomain(normalized);
  if (input.whitelist.includes(domain)) return "allowed";
  if (grants.isGranted(src, domain)) return "allowed";
  return "blocked";
}

function isLocalProtocol(src: string): boolean {
  return (LOCAL_IMAGE_PROTOCOLS as readonly string[]).some((protocol) => src.startsWith(protocol) || src.startsWith(`/${protocol}`));
}

/** 临时同意状态机：oneShot=精确 URL（本次）；session=域（聊天会话级——切会话清空，
 * !193 P1-6 对齐 issue #192「切会话/重启失效」语义，原实现为应用运行期单例）；
 * 持久白名单在设置里，不在此处 */
export interface ConsentGrants {
  grantOneShot(url: string): void;
  grantSession(domain: string): void;
  revokeSession(domain: string): void;
  isGranted(url: string, domain: string): boolean;
  /** 会话级授权清单（占位卡片批量操作/调试展示用），仅运行期 */
  sessionDomains(): readonly string[];
  /** 绑定聊天会话：conversationId 变化即清空 oneShot 与 session（「本会话允许」的失效边界） */
  bindConversation(conversationId: string | undefined): void;
}

export function createConsentGrants(): ConsentGrants {
  const oneShot = new Set<string>();
  const session = new Set<string>();
  let boundConversation: string | undefined;
  return {
    bindConversation(conversationId) {
      if (conversationId === boundConversation) return;
      boundConversation = conversationId;
      oneShot.clear();
      session.clear();
    },
    grantOneShot(url) {
      oneShot.add(url);
    },
    grantSession(domain) {
      const host = normalizeWhitelistDomain(domain) ?? domain;
      session.add(host);
    },
    revokeSession(domain) {
      session.delete(normalizeWhitelistDomain(domain) ?? domain);
    },
    isGranted(url, domain) {
      if (oneShot.has(url)) return true;
      return session.has(domain);
    },
    sessionDomains() {
      return [...session];
    },
  };
}

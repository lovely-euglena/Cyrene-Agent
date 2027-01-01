/** WSL 版本形态：store = 新版（`wsl --version` 可用）；inbox-legacy = 旧内置版；unknown = 探测失败。 */
export type WslVersionKind = "store" | "inbox-legacy" | "unknown";

/** WSL 探测结果（主进程 → preload → 设置页 IPC 契约）。 */
export interface WslDiscoveryResult {
  /** wsl.exe 路径；null = 本机找不到 wsl.exe */
  executable: string | null;
  /** 已安装发行版名（`wsl -l -q` 的解析结果，已去 BOM/NUL/空行） */
  distros: string[];
  /** 版本形态（IKKNG7：旧内置版只提示升级指引，不因版本旧禁用发行版选择） */
  version: WslVersionKind;
  /** 是否仅安装了 WSL1 发行版（`wsl -l -v` 可解析且全部版本为 1；无发行版/探测失败为 false） */
  wsl1Only: boolean;
}

import { AppRouter } from "./app/routing/AppRouter";
import { UnsavedGuardProvider } from "./features/settings/unsaved-guard";
import { StandaloneOnboarding } from "./features/onboarding/StandaloneOnboarding";

export function App() {
  if (new URLSearchParams(window.location.search).has("onboarding")) {
    return <StandaloneOnboarding />;
  }
  // 审查修复（!235 P0-1）：UnsavedGuardProvider 此前只有定义未挂载——
  // useRegisterUnsaved 拿到 null context，TTS 面板的 dirty 上报静默丢失，守卫永不弹窗。
  return (
    <UnsavedGuardProvider>
      <AppRouter />
    </UnsavedGuardProvider>
  );
}

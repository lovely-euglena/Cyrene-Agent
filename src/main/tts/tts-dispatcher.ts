// 主进程内的 TTS 引擎分发。仅 call-manager 调用（不经 IPC）。
// chat/main.ts 走两个独立 IPC 通道，不用这个 dispatcher。

import { synthesize as minimaxSynthesize } from "./minimax-engine";
import { synthesize as gptsovitsSynthesize } from "./gptsovits-engine";
import { synthesize as customCloudSynthesize } from "./custom-cloud-engine";
import { synthesize as mimoSynthesize } from "./mimo-engine";
import { synthesize as mosslandSynthesize } from "./mossland-engine";
import { synthesizeDeepSeekTts } from "../asr/deepseek-voice-engine";
import { DEFAULT_MOSSLAND_TTS_MODEL, type TtsEngine } from "../../shared/tts-types";
import type { MiniMaxVocalEnhanceOptions } from "./minimax-vocal-enhancer";

export interface SynthesizeByEnginePayload {
  text: string;
  speed?: number;
  volume?: number;
  // minimax 专用
  apiKey?: string;
  voiceId?: string;
  model?: string;
  vocalEnhance?: MiniMaxVocalEnhanceOptions;
  // gptsovits 专用
  baseUrl?: string;
  /** 外部取消信号（deepseek 等 HTTP 引擎透传） */
  signal?: AbortSignal;
  refAudioPath?: string;
  promptText?: string;
  format?: "wav" | "mp3";
  timeoutMs?: number; // gptsovits / custom-cloud 共用
  // custom-cloud 专用
  endpointUrl?: string;
  // mimo 专用
  voiceAudioPath?: string;
  stylePrompt?: string;
  // mossland 专用（与 minimax 字段重叠：apiKey/voiceId/model/format）
  mosslandFormat?: "mp3" | "wav";
}

export interface SynthesizeByEngineResult {
  audio: Buffer;
  format: "wav" | "mp3" | "pcm";
}

/**
 * 按 engine 分发到对应引擎合成。
 * 通话 TTS 不走缓存（实时性优先）。
 * engine === "off" 时抛错。
 */
export async function synthesizeByEngine(
  engine: TtsEngine,
  payload: SynthesizeByEnginePayload,
): Promise<SynthesizeByEngineResult> {
  // F2.5 双轨：CYRENE_VOICE_HOST=1 时优先走 cyrene-voice sidecar（引擎层
  // 已整体下沉 .NET，含统一重试/超时/错误码）；任何失败（未启用/超时/
  // E_*）静默回退下方 TS 原路——B8 边界铁律不变（IPC/播放/转码不在此层）。
  try {
    const { voiceHostClient } = await import("../dotnet-backend/host-clients");
    if (voiceHostClient.enabled() && await voiceHostClient.ensureStarted()) {
      const r = await voiceHostClient.tts(engine, payload as unknown as Record<string, unknown>);
      if (r?.audioBase64) {
        return { audio: Buffer.from(r.audioBase64, "base64"), format: r.format as "mp3" };
      }
    }
  } catch (error) {
    console.warn("[TTS] voice-host 轨失败，回退 TS 引擎:", error instanceof Error ? error.message : error);
  }
  if (engine === "deepseek") {
    if (!payload.apiKey) throw new Error("DeepSeek TTS 未配置 apiKey");
    // 不透传 payload.baseUrl：那是 GPT-SoVITS 端点，透传会把 Bearer DeepSeek key 发到用户自建服务（审查 P1-5）
    const r = await synthesizeDeepSeekTts({
      apiKey: payload.apiKey,
      text: payload.text,
      voice: (payload.voiceId as "stella" | "tide") || "stella",
      filterMarkdown: true,
      signal: payload.signal,
    });
    // 24kHz 16bit mono 裸 PCM 封 WAV 头——渠道转码链（mpv）不识别裸 PCM 流（审查 P1-3）
    const wav = Buffer.alloc(44 + r.audio.length);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + r.audio.length, 4);
    wav.write("WAVE", 8);
    wav.write("fmt ", 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); // PCM
    wav.writeUInt16LE(1, 22); // mono
    wav.writeUInt32LE(r.sampleRate, 24);
    wav.writeUInt32LE(r.sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(r.audio.length, 40);
    r.audio.copy(wav, 44);
    return { audio: wav, format: "wav" };
  }
  if (engine === "minimax") {
    if (!payload.apiKey || !payload.voiceId) {
      throw new Error("MiniMax TTS 未配置 apiKey/voiceId");
    }
    const audio = await minimaxSynthesize({
      apiKey: payload.apiKey,
      voiceId: payload.voiceId,
      text: payload.text,
      speed: payload.speed,
      volume: payload.volume,
      model: payload.model ?? "speech-2.8-turbo",
      format: payload.format ?? "mp3",
      vocalEnhance: payload.vocalEnhance,
    });
    return { audio, format: payload.format ?? "mp3" };
  }

  if (engine === "gptsovits") {
    if (!payload.baseUrl || !payload.refAudioPath || !payload.promptText) {
      throw new Error("GPT-SoVITS TTS 未配置 baseUrl/refAudioPath/promptText");
    }
    const result = await gptsovitsSynthesize({
      baseUrl: payload.baseUrl,
      refAudioPath: payload.refAudioPath,
      promptText: payload.promptText,
      text: payload.text,
      speed: payload.speed,
      format: payload.format ?? "wav",
      timeoutMs: payload.timeoutMs,
    });
    return { audio: result.audio, format: result.format };
  }

  if (engine === "custom-cloud") {
    if (!payload.endpointUrl) {
      throw new Error("自定义云端 TTS 未配置 endpointUrl");
    }
    const result = await customCloudSynthesize({
      endpointUrl: payload.endpointUrl,
      apiKey: payload.apiKey,
      voiceId: payload.voiceId,
      text: payload.text,
      speed: payload.speed,
      volume: payload.volume,
      format: payload.format ?? "mp3",
      timeoutMs: payload.timeoutMs,
    });
    return { audio: result.audio, format: result.format };
  }

  if (engine === "mimo") {
    if (!payload.apiKey || !payload.voiceAudioPath) {
      throw new Error("MiMo TTS 未配置 apiKey/克隆音频");
    }
    const result = await mimoSynthesize({
      apiKey: payload.apiKey,
      voiceAudioPath: payload.voiceAudioPath,
      text: payload.text,
      stylePrompt: payload.stylePrompt ?? payload.promptText,
      model: "mimo-v2.5-tts-voiceclone",
    });
    return { audio: result.audio, format: result.format };
  }

  if (engine === "mossland") {
    if (!payload.apiKey || !payload.voiceId) {
      throw new Error("Mossland TTS 未配置 apiKey/voiceId");
    }
    const format = payload.mosslandFormat ?? "mp3";
    const result = await mosslandSynthesize({
      apiKey: payload.apiKey,
      voiceId: payload.voiceId,
      text: payload.text,
      model: payload.model ?? DEFAULT_MOSSLAND_TTS_MODEL,
      format,
    });
    return { audio: result.audio, format: result.format };
  }

  throw new Error(`TTS 引擎未启用（engine=${engine}）`);
}

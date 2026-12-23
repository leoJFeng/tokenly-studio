// Picture and video models (「创作」, docs/13), shared by 创作 and 编程: Tokenly's and the user's own providers'.
import { useEffect, useState } from "react";
import { call, on } from "./bridge.ts";

export type TokenlyVideo = {
  id: string;
  name: string;
  desc?: string;
  prices: Record<string, number>;
  audio_prices?: Record<string, number>;
  resolutions: string[];
  default_resolution: string;
  durations: number[];
  default_duration: number;
  max_seconds?: Record<string, number | null>;
  aspects: string[];
  audio: boolean;
  typical_seconds?: number | null;
};
export type TokenlyImage = { id: string; name: string; typical_usd?: number };
/** `comfy`: a ComfyUI workflow, and which inputs it takes (docs/15 §B). */
export type MediaModel = { id: string; name: string; kind: "image" | "video"; source: string; sourceName: string; tokenly?: TokenlyVideo | TokenlyImage; comfy?: { prompt: boolean; image: boolean; size: boolean } };
export type Creation = {
  id: string;
  /** 「P图」 (docs/29). */
  edit?: boolean;
  kind: "image" | "video";
  createdAt: number;
  prompt: string;
  model: string;
  modelName: string;
  source: string;
  aspect: string;
  resolution?: string;
  seconds?: number;
  audio?: boolean;
  status: "running" | "done" | "failed";
  files: string[];
  urls: string[];
  inputs?: string[];
  inputUrls: string[];
  costUsd?: number;
  providerCost?: number;
  error?: string;
};

/** The picture / video models, refreshed when the chat models change (login, providers saved). */
export function useMediaModels(refreshKey: unknown) {
  const [list, setList] = useState<MediaModel[]>([]);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    call<{ models: MediaModel[]; signedIn: boolean }>("create:models").then(
      (r) => {
        setList(r.models);
        setSignedIn(r.signedIn);
      },
      () => {},
    );
  }, [refreshKey]);
  return { list, signedIn };
}

/** <option>s grouped by who serves (and bills) the model. */
export function MediaOptions({ models }: { models: MediaModel[] }) {
  const groups = new Map<string, MediaModel[]>();
  for (const m of models) groups.set(m.sourceName, [...(groups.get(m.sourceName) ?? []), m]);
  return (
    <>
      {[...groups].map(([g, list]) => (
        <optgroup key={g} label={list[0].source === "tokenly" ? "Tokenly（按量扣余额）" : list[0].comfy ? `${g}（ComfyUI 工作流）` : `${g}（你自己的 key）`}>
          {list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

/** Tokenly's best picture model first (docs/13: GPT-Image-2.5 Sunburst leads the arena), then any. */
export const PREFERRED_IMAGE = ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"];

/** A remembered choice that still exists, else the preferred ones, else the first ("" allowed when `none`). */
export function useMediaChoice(models: MediaModel[], key: string, preferred: string[], none = false) {
  const [v, set] = useState(() => localStorage.getItem(key) ?? "");
  useEffect(() => {
    if (none && v === "-") return;
    if (models.some((m) => m.id === v)) return;
    if (!models.length) return;
    set(preferred.find((p) => models.some((m) => m.id === p)) ?? models[0].id);
  }, [models, v]); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = (id: string) => {
    set(id);
    localStorage.setItem(key, id);
  };
  // "-" = the user chose none.
  return [v === "-" || !models.some((m) => m.id === v) ? "" : v, choose] as const;
}

/** History updates from the main process (videos finishing in the background). */
export const onCreation = (cb: (c: Creation) => void) => on<Creation>("create:changed", cb);

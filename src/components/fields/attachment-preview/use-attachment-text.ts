"use client";

import { useEffect, useState } from "react";
import type { AttachmentInfo } from "@/lib/types";
import { decodeAttachmentText } from "./decode-text";
import { isTooLargeToPreview } from "./preview-kind";

export type AttachmentText =
  | { status: "loading" }
  | { status: "too-large" }
  | { status: "error"; message: string }
  | { status: "ready"; text: string };

export function useAttachmentText(attachment: AttachmentInfo): AttachmentText {
  const { path, size } = attachment;
  const tooLarge = isTooLargeToPreview(size);
  const [loaded, setLoaded] = useState<AttachmentText>({ status: "loading" });

  useEffect(() => {
    if (tooLarge) return;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch(path, { signal: controller.signal });
        if (!response.ok) {
          setLoaded({ status: "error", message: `Could not load the file (HTTP ${response.status}).` });
          return;
        }
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        setLoaded(
          isTooLargeToPreview(buffer.byteLength)
            ? { status: "too-large" }
            : { status: "ready", text: decodeAttachmentText(buffer) }
        );
      } catch {
        if (!controller.signal.aborted) {
          setLoaded({ status: "error", message: "Could not load the file." });
        }
      }
    };

    void load();
    return () => controller.abort();
  }, [path, tooLarge]);

  if (tooLarge) return { status: "too-large" };
  return loaded;
}

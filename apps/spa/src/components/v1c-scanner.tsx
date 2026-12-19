"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { canScan, createFrameDecoder } from "@/lib/qr-decode";

/**
 * Camera QR scanner. BarcodeDetector where the browser has it (Chrome/Android),
 * a jsQR canvas decoder everywhere else (iOS Safari). With no camera at all the
 * caller's paste box is the last fallback.
 */
export function V1cScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const t = useTranslations("v1c");
  const video = useRef<HTMLVideoElement>(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stop = false;
    if (!canScan()) {
      setErr(true);
      return;
    }
    (async () => {
      try {
        const decode = await createFrameDecoder();
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        stream = s;
        if (stop || !video.current) {
          s.getTracks().forEach((x) => x.stop());
          return;
        }
        video.current.srcObject = s;
        await video.current.play();
        while (!stop && video.current) {
          const text = await decode(video.current).catch(() => null);
          if (text) {
            onResult(text);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        if (!stop) setErr(true);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((x) => x.stop());
    };
  }, [onResult]);

  return (
    <div className="flex flex-col gap-md">
      {err ? (
        <p className="rounded-md bg-surface-alt p-md text-sm text-muted">{t("scanUnavailable")}</p>
      ) : (
        <video ref={video} playsInline muted className="aspect-square w-full rounded-md bg-black object-cover" />
      )}
      <button type="button" onClick={onClose} className="rounded-pill border border-border py-sm text-sm font-medium text-foreground">
        {t("close")}
      </button>
    </div>
  );
}

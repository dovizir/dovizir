"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

/**
 * Camera QR scanner via the BarcodeDetector API (Chrome/Android). Where it is
 * missing (iOS Safari) the phone's own camera app opens our pay links directly,
 * and the caller offers a paste box as the fallback.
 */
export function V1cScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const t = useTranslations("v1c");
  const video = useRef<HTMLVideoElement>(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stop = false;
    const BD = (window as unknown as { BarcodeDetector?: new (o: object) => { detect(v: HTMLVideoElement): Promise<{ rawValue: string }[]> } }).BarcodeDetector;
    if (!BD || !navigator.mediaDevices?.getUserMedia) {
      setErr(true);
      return;
    }
    const detector = new BD({ formats: ["qr_code"] });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then(async (s) => {
        stream = s;
        if (!video.current) return;
        video.current.srcObject = s;
        await video.current.play();
        const tick = async () => {
          if (stop || !video.current) return;
          try {
            const codes = await detector.detect(video.current);
            if (codes[0]?.rawValue) {
              onResult(codes[0].rawValue);
              return;
            }
          } catch {
            /* keep scanning */
          }
          setTimeout(tick, 250);
        };
        tick();
      })
      .catch(() => setErr(true));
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

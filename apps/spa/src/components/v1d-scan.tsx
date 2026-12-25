"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { canScan, createFrameDecoder } from "@/lib/qr-decode";
import { btn2Cls } from "./v1d-ui";

/**
 * Camera QR scan: BarcodeDetector where available, jsQR on a canvas elsewhere
 * (iOS Safari). Hidden only when there is no camera API — then the caller's
 * paste box is the fallback.
 */
export function ScanButton({ onText }: { onText: (text: string) => void }) {
  const t = useTranslations("v1d");
  const [open, setOpen] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const supported = canScan();

  useEffect(() => {
    if (!open) return;
    let stop = false;
    let stream: MediaStream | undefined;
    (async () => {
      try {
        const decode = await createFrameDecoder();
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (stop || !video.current) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        video.current.srcObject = stream;
        await video.current.play();
        while (!stop && video.current) {
          const text = await decode(video.current).catch(() => null);
          if (text) {
            onText(text);
            setOpen(false);
            return;
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      } catch {
        setOpen(false);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [open, onText]);

  if (!supported) return null;
  return (
    <>
      <button type="button" className={btn2Cls} onClick={() => setOpen((o) => !o)}>
        {open ? t("scanStop") : t("scan")}
      </button>
      {open ? <video ref={video} muted playsInline className="mt-sm w-full max-w-[20rem] rounded-md" /> : null}
    </>
  );
}

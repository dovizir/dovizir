"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { btn2Cls } from "./v1d-ui";

/** Camera QR scan via the browser BarcodeDetector (where available). Falls back to paste-only. */
export function ScanButton({ onText }: { onText: (text: string) => void }) {
  const t = useTranslations("v1d");
  const [open, setOpen] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const supported = typeof window !== "undefined" && "BarcodeDetector" in window;

  useEffect(() => {
    if (!open) return;
    let stop = false;
    let stream: MediaStream | undefined;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const Det = (window as unknown as { BarcodeDetector: new (o: object) => { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> } }).BarcodeDetector;
        const det = new Det({ formats: ["qr_code"] });
        while (!stop) {
          const found = await det.detect(video.current!).catch(() => []);
          if (found[0]) {
            onText(found[0].rawValue);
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
      {open ? <video ref={video} muted playsInline className="mt-sm w-full max-w-xs rounded-md" /> : null}
    </>
  );
}

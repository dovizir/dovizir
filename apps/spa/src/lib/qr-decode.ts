/**
 * One camera-frame QR decoder for every scanner in the app.
 *
 * BarcodeDetector where the browser has it (Chrome / Android); everywhere else
 * (iOS Safari, Firefox) the frame is drawn to a canvas and decoded with jsQR,
 * loaded on first use so it costs nothing on browsers that do not need it.
 * Callers keep a paste box as the last fallback (no camera at all).
 */

type Detector = { detect(v: HTMLVideoElement): Promise<{ rawValue: string }[]> };
export type FrameDecoder = (video: HTMLVideoElement) => Promise<string | null>;

/** Can this browser scan at all (camera API present)? */
export function canScan(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

/** Native detector if present, else a jsQR canvas decoder. */
export async function createFrameDecoder(): Promise<FrameDecoder> {
  const BD = (globalThis as unknown as { BarcodeDetector?: new (o: object) => Detector })
    .BarcodeDetector;
  if (BD) {
    try {
      const det = new BD({ formats: ["qr_code"] });
      return async (v) => {
        const found = await det.detect(v).catch(() => []);
        return found[0]?.rawValue || null;
      };
    } catch {
      /* unsupported format list → fall through to jsQR */
    }
  }

  const { default: jsQR } = await import("jsqr");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (v) => {
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!ctx || !w || !h) return null;
    // Downscale big frames: jsQR is linear in pixels and 640px is plenty.
    const scale = Math.min(1, 640 / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
    return code?.data || null;
  };
}

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

const HOLD_MS = 1_500;

/** Acts only after being held: by finger, mouse, Space or Enter. */
export function HoldButton({ label, danger, disabled, onHeld }: { label: string; danger?: boolean; disabled?: boolean; onHeld: () => void }) {
  const t = useTranslations("maintainer.act");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [holding, setHolding] = useState(false);
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  const start = () => {
    if (disabled || timer.current) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      stop();
      onHeld();
    }, HOLD_MS);
  };
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return (
    <div className="flex flex-col gap-xs">
      <button
        type="button"
        data-testid="maintainer-sign"
        disabled={disabled}
        style={{ WebkitTouchCallout: "none" }}
        className={`relative min-h-[48px] w-full touch-manipulation select-none overflow-hidden rounded-md px-lg py-sm text-sm font-semibold text-white disabled:opacity-50 ${danger ? "bg-danger" : "bg-primary"}`}
        onPointerDown={(e) => e.button === 0 && start()}
        onPointerUp={stop}
        onPointerLeave={stop}
        onPointerCancel={stop}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key !== " " && e.key !== "Enter") return;
          e.preventDefault();
          if (!e.repeat) start();
        }}
        onKeyUp={stop}
        onBlur={stop}
      >
        <span
          aria-hidden
          className="absolute inset-y-0 start-0 bg-black/25"
          style={{ width: holding ? "100%" : "0%", transition: holding ? `width ${HOLD_MS}ms linear` : "none" }}
        />
        <span className="relative">{label}</span>
      </button>
      <p className="text-center text-xs text-muted">{t("holdHint")}</p>
    </div>
  );
}

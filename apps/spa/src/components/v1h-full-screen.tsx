"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * A full-screen modal step (native <dialog>, top layer). Escape calls onCancel;
 * with no onCancel the person has to pick one of the buttons.
 */
export function FullScreen({ children, onCancel, testid, labelledBy }: {
  children: ReactNode;
  onCancel?: () => void;
  testid: string;
  labelledBy: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    // showModal() focuses the first button, which may be the dangerous one (and
    // Enter would press it): focus the safe one, or nothing but the dialog.
    (d?.querySelector<HTMLElement>("[data-safe]") ?? d)?.focus();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      data-testid={testid}
      tabIndex={-1}
      aria-labelledby={labelledBy}
      onCancel={(e) => {
        e.preventDefault();
        onCancel?.();
      }}
      className="m-0 h-dvh max-h-none w-screen max-w-none overflow-y-auto bg-background p-0 text-foreground"
    >
      <div className="mx-auto flex min-h-dvh max-w-[28rem] flex-col gap-lg px-lg py-xl">{children}</div>
    </dialog>
  );
}

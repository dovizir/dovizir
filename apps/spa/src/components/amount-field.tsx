"use client";

import { useTranslations } from "next-intl";
import { UnitMark } from "@/components/unit-mark";
import { fiatKeystroke } from "@/lib/fiat-amount";

/**
 * Shared amount input (LTR digits): a 6-dp IOU/USDT amount, or with `localUnit`
 * whole units of local currency (parsed by parseFiatInput).
 */
export function AmountField({
  value,
  onChange,
  id = "amount",
  localUnit,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  id?: string;
  localUnit?: string;
  disabled?: boolean;
}) {
  const t = useTranslations("common");

  return (
    <div>
      <label htmlFor={id} className="mb-xs block text-sm font-medium text-muted">
        {t("amount")}
      </label>
      <div className="flex items-center gap-sm rounded-md border border-border bg-surface-alt px-lg py-md focus-within:border-focus">
        <input
          id={id}
          dir="ltr"
          inputMode={localUnit ? "numeric" : "decimal"}
          placeholder={localUnit ? "0" : t("amountPlaceholder")}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value;
            if (localUnit) {
              const digits = fiatKeystroke(next);
              if (digits !== null) onChange(digits);
              return;
            }
            if (next === "" || /^\d*\.?\d{0,6}$/.test(next)) onChange(next);
          }}
          className="w-full min-w-0 bg-transparent text-2xl font-medium text-foreground outline-none disabled:opacity-60 placeholder:text-muted rtl:text-right"
        />
        <span className="text-sm font-medium text-muted">{localUnit ?? <UnitMark />}</span>
      </div>
    </div>
  );
}

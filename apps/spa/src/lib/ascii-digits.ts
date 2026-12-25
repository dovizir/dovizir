/**
 * Persian (۰-۹) and Arabic-Indic (٠-٩) digits → ASCII, and the Arabic decimal
 * separator (٫) → ".".
 *
 * Every amount/number field validates with an ASCII pattern (/^\d*\.?\d{0,6}$/
 * and friends), so a member typing on a Persian, Dari, Pashto, Urdu, Kurdish
 * or Arabic keyboard had their keystrokes silently refused: the field just
 * stayed empty. Rather than patch each onChange, installAsciiDigits()
 * normalises the value of every inputmode="decimal|numeric" field before React
 * reads it (a capture-phase listener runs ahead of React's root listener).
 */
export function toAsciiDigits(s: string): string {
  return s.replace(/[۰-۹٠-٩٫]/g, (c) => {
    const code = c.charCodeAt(0);
    if (code === 0x066b) return ".";
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

export function installAsciiDigits(target: Document = document): void {
  const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  target.addEventListener(
    "input",
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLInputElement)) return;
      const mode = el.inputMode || el.getAttribute("inputmode") || "";
      if (mode !== "decimal" && mode !== "numeric") return;
      const next = toAsciiDigits(el.value);
      if (next === el.value) return;
      const pos = el.selectionStart;
      // The prototype setter, not el.value =: React tracks the instance setter
      // and would then see "no change" and never fire onChange. Same length,
      // so the caret stays where it was.
      nativeValue?.call(el, next);
      if (pos !== null) el.setSelectionRange(pos, pos);
    },
    true,
  );
}

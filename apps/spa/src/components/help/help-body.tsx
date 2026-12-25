import { Fragment, useMemo } from "react";
import { parseBody, type Inline } from "@/lib/v1help/markup";

function Parts({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.bold ? (
          <strong key={i} className="font-semibold text-foreground">
            {p.text}
          </strong>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Renders a help-article body (see lib/v1help/markup.ts) as React elements.
 * Text is only ever a React text child — never HTML — so a translation cannot
 * inject markup.
 */
export function HelpBody({ body }: { body: string }) {
  const blocks = useMemo(() => parseBody(body), [body]);
  return (
    <div className="flex flex-col gap-md text-[15px] leading-relaxed text-foreground/90" dir="auto">
      {blocks.map((b, i) => {
        if (b.kind === "p")
          return (
            <p key={i}>
              <Parts parts={b.parts} />
            </p>
          );
        const List = b.kind === "ol" ? "ol" : "ul";
        return (
          <List key={i} className={`flex flex-col gap-sm ps-xl ${b.kind === "ol" ? "list-decimal" : "list-disc"}`}>
            {b.items.map((item, j) => (
              <li key={j} className="ps-xs marker:text-primary">
                <Parts parts={item} />
              </li>
            ))}
          </List>
        );
      })}
    </div>
  );
}

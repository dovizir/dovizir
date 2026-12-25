/**
 * Bidi isolation for interpolated values in right-to-left locales.
 *
 * A value dropped into an RTL sentence ("{amount} {unit} به {to}") is laid out
 * by the Unicode bidi algorithm together with its neighbours: a "-5", "0.9%",
 * "@sara-shop", "0x7099…79C8" or "1,250 / 3" can come out reordered, with its
 * sign, percent or separator on the wrong side. Wrapping every simple ICU
 * argument in FIRST STRONG ISOLATE … POP DIRECTIONAL ISOLATE (U+2068/U+2069)
 * makes each value its own direction island, whatever it contains, without
 * touching any component. Plural/select arguments keep their syntax; the
 * simple arguments inside their branches are isolated too.
 */
export const FSI = "⁨";
export const PDI = "⁩";

/**
 * Wrap each simple `{name}` argument of one ICU message in FSI…PDI. Arguments
 * joined only by spaces or a range/ratio sign ("{min}–{max} {unit}",
 * "{a}/{b}") share ONE isolate: isolating them separately still let an RTL
 * paragraph lay the run out backwards ("USDT 2000–1").
 */
export function isolateArgs(message: string): string {
  return isolateEach(message).replace(new RegExp(`${PDI}([ \\u00A0\\u2013\\u2014\\u2212/×:~-]{1,3})${FSI}`, "g"), "$1");
}

function isolateEach(message: string): string {
  let out = "";
  let i = 0;
  while (i < message.length) {
    const c = message[i];
    if (c === "'" ) {
      // ICU quoting: '' is a literal quote, '{…}' is literal text.
      const end = message[i + 1] === "'" ? i + 1 : message[i + 1] === "{" ? message.indexOf("'", i + 1) : i;
      const stop = end < 0 ? message.length - 1 : end;
      out += message.slice(i, stop + 1);
      i = stop + 1;
      continue;
    }
    if (c !== "{") { out += c; i++; continue; }
    // Find the matching brace.
    let depth = 0;
    let j = i;
    for (; j < message.length; j++) {
      if (message[j] === "{") depth++;
      else if (message[j] === "}") { depth--; if (depth === 0) break; }
    }
    const body = message.slice(i + 1, j);
    if (/^\s*[A-Za-z_][\w]*\s*$/.test(body)) {
      out += `${FSI}{${body}}${PDI}`;
    } else {
      // {n, plural, one {…} other {…}} / {x, select, …}: isolate inside branches.
      out += "{" + body.replace(/\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, (_m, inner: string) => `{${isolateArgs(inner)}}`) + "}";
    }
    i = j + 1;
  }
  return out;
}

type Tree = { [k: string]: unknown };

/** Deep copy of a message tree with every string isolated (RTL locales only). */
export function isolateTree<T>(tree: T): T {
  if (typeof tree === "string") return (tree.includes("{") ? isolateArgs(tree) : tree) as T;
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) return tree;
  const out: Tree = {};
  for (const [k, v] of Object.entries(tree as Tree)) out[k] = isolateTree(v);
  return out as T;
}

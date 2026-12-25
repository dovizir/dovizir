/** The shop's QR: a link to the order. A customer who opens it is asked to confirm the amounts. */
export function cashInLink(id: string, origin = window.location.origin): string {
  return `${origin}/shop-cash-in/${id}`;
}

/** The order id in a scanned or pasted cash-in link, or null. Only the id is used, never the link's host. */
export function orderIdFrom(text: string): string | null {
  return /\/shop-cash-in\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f-])/i.exec(text.trim())?.[1] ?? null;
}

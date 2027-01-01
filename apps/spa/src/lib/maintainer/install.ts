import { useEffect } from "react";

/**
 * The maintainer app installs on its own (own name, own start address) from the
 * same bundle and the same service worker. Only the manifest link and the
 * title change while a /maintainer page is open, and both are put back after.
 */
export const MAINTAINER_MANIFEST = "/maintainer.webmanifest";

export function useMaintainerInstall(title: string) {
  useEffect(() => {
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);

  useEffect(() => {
    const existing = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const link = existing ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "manifest" }));
    const before = existing?.getAttribute("href");
    link.setAttribute("href", MAINTAINER_MANIFEST);
    return () => {
      if (before) link.setAttribute("href", before);
      else link.remove();
    };
  }, []);
}

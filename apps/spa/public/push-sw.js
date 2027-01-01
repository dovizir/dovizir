/*
 * Dovizir web-push handlers. A classic script pulled into the generated
 * Workbox service worker by `workbox.importScripts` (vite.config.ts), so the
 * app-shell precache stays exactly as generateSW builds it.
 *
 * A push payload is only `{ "t": <type>, "id"?: <order/rfq id>, "at"?: <unix
 * time> }` (`at`: a toman part's release time, put into the text here as the
 * phone's own time; the indexer never sends amounts, names or bank text). The notification text
 * comes from the user's own locale catalogue (messages/*.json, namespace
 * v1push.n), which the app writes into Cache Storage (lib/push.ts); a minimal
 * fa/en fallback covers a cleared cache. The click opens the matching route;
 * the app then fetches the details with its own session. A maintainer alert
 * opens or reuses a maintainer window only, and the others never one of those.
 */
(function (self) {
  "use strict";

  var STRINGS_CACHE = "dovizir-push-v1";
  var STRINGS_URL = "/__push/strings.json";
  var ID = /^[A-Za-z0-9-]{1,80}$/;

  /** indexer push type → catalogue key (messages v1push.n.<key>). */
  var KEYS = {
    "desk-rfq": "deskRfq",
    "desk-accepted": "deskAccepted",
    "desk-receipt": "deskReceipt",
    "desk-iou": "deskSent",
    "desk-join": "deskJoin",
    "desk-rejected": "deskRejected",
    quote: "quote",
    bank: "bank",
    settled: "settled",
    rejected: "rejected",
    joined: "joined",
    recovery: "recovery",
    "device-added": "device",
    "recovery-contacts": "recoveryContacts",
    "toman-answer": "tomanAnswer",
    "toman-answer-dispute": "tomanAnswerDispute",
    "toman-answer-owner": "tomanAnswerOwner",
    "toman-counted": "tomanCounted",
    "toman-released": "tomanReleased",
  };

  /** The maintainer app's alerts; the payload never says what they are about. */
  var MAINTAINER_KEYS = { "maintainer-urgent": "maintainerUrgent", "maintainer-daily": "maintainerDaily" };

  /** The in-app route a notification opens. Never anything but a same-origin path. */
  function routeFor(data) {
    var t = data && typeof data.t === "string" ? data.t : "";
    var id = data && typeof data.id === "string" && ID.test(data.id) ? data.id : null;
    switch (t) {
      case "desk-rfq":
        return "/desk/rfq";
      case "desk-accepted":
      case "desk-receipt":
      case "desk-iou":
      case "desk-rejected":
        return "/desk/orders";
      case "desk-join":
        return "/desk/members";
      case "quote":
        return id ? "/orders/rfq/" + id : "/orders";
      case "bank":
      case "settled":
      case "rejected":
        return id ? "/orders/" + id : "/orders";
      case "toman-answer":
      case "toman-answer-dispute":
      case "toman-answer-owner":
      case "toman-counted":
      case "toman-released": {
        // <deal>-<part>; the owner is a sarraf, whose page for it is on its desk
        var m = id && /^(\d{1,30})-(\d{1,2})$/.exec(id);
        return (t === "toman-answer-owner" ? "/desk/judge" : "/toman-dispute") + (m ? "?deal=" + m[1] + "&part=" + m[2] : "");
      }
      case "joined":
        return "/";
      case "recovery":
        // Straight to the cancel button (V1cRecoveryBanner focuses it).
        return "/recovery#cancel-recovery";
      case "device-added":
        return "/recovery#devices";
      case "recovery-contacts":
        return "/recovery#dovizir";
      case "maintainer-urgent":
      case "maintainer-daily":
        return "/maintainer";
      default:
        return "/";
    }
  }

  var FALLBACK = {
    fa: {
      locale: "fa",
      dir: "rtl",
      n: {
        recovery: {
          title: "بازیابی حساب شروع شد",
          body: "کسی بازیابی حساب شما را شروع کرده است. اگر شما نبودید، همین حالا لغوش کنید.",
        },
        device: {
          title: "دستگاه تازه‌ای به حساب شما اضافه شد",
          body: "آن دستگاه می‌تواند پول شما را خرج کند. اگر کار شما نبود، همین حالا حذفش کنید.",
        },
        tomanAnswer: {
          title: "این تومان به حسابتان رسید؟",
          body: "اگر تا {time} پاسخ ندهید، تومان رسیده فرض می‌شود و حواله آزاد می‌شود.",
        },
        tomanAnswerDispute: {
          title: "این تومان به حسابتان رسید؟",
          body: "اگر تا {time} پاسخ ندهید، اختلاف خودبه‌خود باز می‌شود.",
        },
        tomanAnswerOwner: {
          title: "نماینده‌تان هنوز پاسخ نداده است",
          body: "مشتری یک پرداخت تومانی را فرستاده‌شده ثبت کرده است. اگر تا {time} کسی پاسخ ندهد، تومان رسیده فرض می‌شود و حوالهٔ شما آزاد می‌شود.",
        },
        tomanCounted: {
          title: "مهلت پاسخ گذشت",
          body: "این تومان رسیده فرض شد، ولی حواله هنوز در امانت است. اگر تومان نرسیده، همین حالا «نرسیده» را بزنید.",
        },
        tomanReleased: {
          title: "حواله آزاد شد",
          body: "در مهلت پاسخی داده نشد، پس تومان رسیده فرض شد. برای دیدن معامله برنامه را باز کنید.",
        },
        maintainerUrgent: { title: "تصمیم فوری", body: "موردی هست که نمی‌تواند منتظر بماند. برنامه‌ی نگهداری را باز کنید." },
        generic: { title: "دویزیر", body: "چیزی تغییر کرد. برای دیدنش برنامه را باز کنید." },
      },
    },
    en: {
      locale: "en",
      dir: "ltr",
      n: {
        recovery: {
          title: "Account recovery started",
          body: "Someone started recovering your account. If this wasn't you, cancel now.",
        },
        device: {
          title: "A new device was added to your account",
          body: "It can spend your money. If this wasn't you, remove it now.",
        },
        tomanAnswer: {
          title: "Did this toman arrive?",
          body: "If you do not answer by {time}, it counts as received and the hawala is released.",
        },
        tomanAnswerDispute: {
          title: "Did this toman arrive?",
          body: "If you do not answer by {time}, a dispute opens by itself.",
        },
        tomanAnswerOwner: {
          title: "Your representative has not answered yet",
          body: "A customer marked a toman payment as sent. If nobody answers by {time}, it counts as received and your hawala is released.",
        },
        tomanCounted: {
          title: "The time to answer has passed",
          body: "This toman counts as received, but the hawala is still in escrow. If the toman did not arrive, tap “Not received” now.",
        },
        tomanReleased: {
          title: "The hawala was released",
          body: "Nobody answered in time, so the toman counted as received. Open the app to see the deal.",
        },
        maintainerUrgent: { title: "Urgent decision", body: "Something cannot wait. Open the maintainer app." },
        generic: { title: "Dovizir", body: "Something changed. Open the app to see it." },
      },
    },
  };

  /** A release time in full, in this phone's time zone. */
  function exactTime(at, lang) {
    if (typeof at !== "number" || !isFinite(at)) return "—";
    var o = { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" };
    try {
      return new Date(at * 1000).toLocaleString(lang, o);
    } catch (e) {
      return new Date(at * 1000).toLocaleString("en", o);
    }
  }

  /** The maintainer app is a window of its own; what is typed in any other window is not its business. */
  function isMaintainer(url) {
    return /^\/maintainer(\/|$)/.test(new URL(url, self.location.origin).pathname);
  }

  /** Title/body/dir/lang for a payload, from the stored catalogue or the fallback. */
  function render(data, stored) {
    var s = stored && stored.n ? stored : FALLBACK.fa;
    var key = KEYS[data && data.t] || MAINTAINER_KEYS[data && data.t] || "generic";
    var msg = (s.n && s.n[key]) || FALLBACK.fa.n[key] || (s.n && s.n.generic) || FALLBACK.fa.n.generic;
    var id = data && typeof data.id === "string" && ID.test(data.id) ? data.id : "";
    var lang = typeof s.locale === "string" ? s.locale : "fa";
    return {
      title: msg.title,
      body: msg.body.replace("{time}", exactTime(data && data.at, lang)),
      dir: s.dir === "ltr" ? "ltr" : "rtl",
      lang: lang,
      tag: key + (id ? ":" + id : ""),
      url: routeFor(data),
      urgent: key === "recovery" || key === "device" || key === "recoveryContacts" || key === "maintainerUrgent" || key.indexOf("tomanAnswer") === 0 || key === "tomanCounted",
    };
  }

  function storedStrings() {
    if (!self.caches) return Promise.resolve(null);
    return self.caches
      .open(STRINGS_CACHE)
      .then(function (c) {
        return c.match(STRINGS_URL);
      })
      .then(function (r) {
        return r ? r.json() : null;
      })
      .catch(function () {
        return null;
      });
  }

  self.DovizirPush = { routeFor: routeFor, render: render, KEYS: KEYS, MAINTAINER_KEYS: MAINTAINER_KEYS, FALLBACK: FALLBACK, STRINGS_CACHE: STRINGS_CACHE, STRINGS_URL: STRINGS_URL };

  if (typeof self.addEventListener !== "function") return;

  self.addEventListener("push", function (event) {
    var data = {};
    try {
      data = event.data ? event.data.json() : {};
    } catch (e) {
      data = {};
    }
    event.waitUntil(
      storedStrings().then(function (stored) {
        var n = render(data, stored);
        return self.registration.showNotification(n.title, {
          body: n.body,
          dir: n.dir,
          lang: n.lang,
          tag: n.tag,
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          requireInteraction: n.urgent,
          // Reminders reuse the tag: re-alert (sound/vibration) instead of a silent replace.
          renotify: n.urgent,
          data: { url: n.url },
        });
      }),
    );
  });

  self.addEventListener("notificationclick", function (event) {
    event.notification.close();
    var raw = event.notification.data && event.notification.data.url;
    var path = typeof raw === "string" && /^\/(?![\/\\])/.test(raw) ? raw : "/";
    var parsed = new URL(path, self.location.origin);
    var url = parsed.origin === self.location.origin ? parsed.href : new URL("/", self.location.origin).href;
    event.waitUntil(
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
        for (var i = 0; i < list.length; i++) {
          var c = list[i];
          if (new URL(c.url).origin !== self.location.origin || isMaintainer(c.url) !== isMaintainer(url)) continue;
          return c
            .focus()
            .then(function (fc) {
              var w = fc || c;
              return w.navigate ? w.navigate(url) : null;
            })
            .catch(function () {
              return self.clients.openWindow(url);
            });
        }
        return self.clients.openWindow(url);
      }),
    );
  });
})(self);

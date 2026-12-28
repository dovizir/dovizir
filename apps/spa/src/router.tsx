import { createBrowserRouter, Navigate, useLocation } from "react-router-dom";
import { lazy, Suspense, type ComponentType } from "react";
import ConsumerLayout from "./routes/consumer/layout";
import DeskLayout from "./routes/desk/layout";
import AdminLayout from "./routes/admin/layout";
import { RouteError } from "./components/route-error";
import { SHOP_CASH_IN } from "./lib/cashin/flag";
import { isCourierEnabled } from "@dovizir/sdk";
import { DONOR_PLEDGES } from "./lib/support/flag";
import { SHOP_ESCROW } from "./lib/shop/flag";

// Lazy route element with a null fallback (pages render their own skeletons).
function L(loader: () => Promise<{ default: ComponentType<any> }>) {
  const C = lazy(loader);
  return (
    <Suspense fallback={null}>
      <C />
    </Suspense>
  );
}

/** Redirect that keeps the query string (old /send?to=… links still land). */
function Redirect({ to }: { to: string }) {
  const { search } = useLocation();
  return <Navigate to={{ pathname: to, search }} replace />;
}

// v1 cuts (see docs/design v1 scope): purchase insurance (POS → payShop),
// offline notes, the P2P market/escrow, disputes, the OTP/contact directory and
// the legacy courier send. Their old URLs redirect to the v1 equivalent; the
// notes and market code stays in the tree (unrouted) for v1.1.
const legacyRedirects = [
  { path: "send", element: <Redirect to="/pay" /> },
  { path: "deposit", element: <Redirect to="/cash-in" /> },
  { path: "pos", element: <Redirect to="/receive" /> },
  { path: "market/*", element: <Navigate to="/" replace /> },
  { path: "market", element: <Navigate to="/" replace /> },
  { path: "notes/*", element: <Navigate to="/" replace /> },
  { path: "notes", element: <Navigate to="/" replace /> },
  { path: "desk/disputes", element: <Navigate to="/desk" replace /> },
];

// v1.1 courier mode (offline-signed notes, relayed later) — OFF unless
// NEXT_PUBLIC_FEATURE_COURIER=1, so a v1 build has no courier routes at all.
const courierRoutes = isCourierEnabled()
  ? [
      { path: "courier", element: L(() => import("./routes/consumer/courier/page")) },
      { path: "courier/pay", element: L(() => import("./routes/consumer/courier/pay")) },
      { path: "courier/receive", element: L(() => import("./routes/consumer/courier/receive")) },
      // Shared note links: /courier/n#<note> (the note rides in the fragment).
      { path: "courier/n", element: L(() => import("./routes/consumer/courier/receive")) },
    ]
  : [];
const courierOff = isCourierEnabled()
  ? []
  : [
      { path: "courier/*", element: <Navigate to="/" replace /> },
      { path: "courier", element: <Navigate to="/" replace /> },
    ];

export const router = createBrowserRouter([
  // Onboarding lives outside the consumer shell: no bottom nav, its own header
  // (the four screens from the Figma "Onboarding" section).
  { path: "welcome", element: L(() => import("./routes/welcome/page")), errorElement: <RouteError /> },
  {
    element: <ConsumerLayout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: L(() => import("./routes/consumer/page")) },
      { path: "receive", element: L(() => import("./routes/consumer/receive/page")) },
      { path: "security", element: L(() => import("./routes/consumer/security/page")) },
      { path: "recovery", element: L(() => import("./routes/consumer/recovery/page")) },
      { path: "pay", element: L(() => import("./routes/consumer/pay/page")) },
      { path: "redeem", element: L(() => import("./routes/consumer/redeem/page")) },
      { path: "rates", element: L(() => import("./routes/consumer/rates/page")) },
      { path: "cash-in", element: L(() => import("./routes/consumer/cash-in/page")) },
      { path: "cash-out", element: L(() => import("./routes/consumer/cash-out/page")) },
      // v1.1 shop cash-in: no route unless the flag is on.
      ...(SHOP_CASH_IN
        ? [
            { path: "shop-cash-in", element: L(() => import("./routes/consumer/shop-cash-in/page")) },
            { path: "shop-cash-in/:id", element: L(() => import("./routes/consumer/shop-cash-in/order")) },
          ]
        : []),
      // Online shopping with buyer protection: only where the escrow is deployed.
      ...(SHOP_ESCROW
        ? [
            { path: "shopping", element: L(() => import("./routes/consumer/shopping/page")) },
            { path: "shopping/new", element: L(() => import("./routes/consumer/shopping/new")) },
            { path: "shopping/:id", element: L(() => import("./routes/consumer/shopping/order")) },
          ]
        : []),
      { path: "orders", element: L(() => import("./routes/consumer/orders/page")) },
      { path: "orders/rfq/:id", element: L(() => import("./routes/consumer/orders/detail").then((m) => ({ default: m.RfqDetailPage }))) },
      { path: "orders/:id", element: L(() => import("./routes/consumer/orders/detail")) },
      { path: "help", element: L(() => import("./routes/help/page").then((m) => ({ default: m.CustomerHelpPage }))) },
      { path: "help/:id", element: L(() => import("./routes/help/page").then((m) => ({ default: m.CustomerHelpPage }))) },
      ...courierRoutes,
    ],
  },
  {
    element: <DeskLayout />,
    errorElement: <RouteError />,
    children: [
      { path: "desk", element: L(() => import("./routes/desk/desk/page")) },
      { path: "desk/rates", element: L(() => import("./routes/desk/desk/rates/page")) },
      { path: "desk/rfq", element: L(() => import("./routes/desk/desk/rfq/page")) },
      { path: "desk/orders", element: L(() => import("./routes/desk/desk/orders/page")) },
      { path: "desk/counter", element: L(() => import("./routes/desk/desk/counter/page")) },
      { path: "desk/members", element: L(() => import("./routes/desk/desk/members/page")) },
      { path: "desk/recovery", element: L(() => import("./routes/desk/desk/recovery/page")) },
      { path: "desk/account-recovery", element: L(() => import("./routes/desk/desk/account-recovery/page")) },
      { path: "desk/ledger", element: L(() => import("./routes/desk/desk/ledger/page")) },
      ...(SHOP_CASH_IN ? [{ path: "desk/shop-cash-in", element: L(() => import("./routes/desk/desk/shop-cash-in/page")) }] : []),
      ...(SHOP_ESCROW
        ? [
            { path: "desk/shopping", element: L(() => import("./routes/desk/desk/shopping/page")) },
            { path: "desk/shopping/:id", element: L(() => import("./routes/consumer/shopping/order")) },
          ]
        : []),
      { path: "desk/help", element: L(() => import("./routes/help/page")) },
      { path: "desk/help/:id", element: L(() => import("./routes/help/page")) },
    ],
  },
  {
    element: <AdminLayout />,
    errorElement: <RouteError />,
    children: [{ path: "admin", element: L(() => import("./routes/admin/page")) }],
  },
  // Public donor page, outside both shells (no wallet). Off unless the flag is on.
  ...(DONOR_PLEDGES ? [{ path: "support", element: L(() => import("./routes/support/page")), errorElement: <RouteError /> }] : []),
  ...legacyRedirects,
  ...courierOff,
]);

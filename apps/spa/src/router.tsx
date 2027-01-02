import { createBrowserRouter, Navigate, useLocation } from "react-router-dom";
import { lazy, Suspense, type ComponentType } from "react";
import ConsumerLayout from "./routes/consumer/layout";
import DeskLayout from "./routes/desk/layout";
import AdminLayout from "./routes/admin/layout";
import MaintainerLayout from "./routes/maintainer/layout";
import { RouteError } from "./components/route-error";
import { DONOR_PLEDGES } from "./lib/support/flag";
import { SHOP_ESCROW } from "./lib/shop/flag";
import { TOMAN } from "./lib/toman/flag";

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
      // Online shopping with buyer protection: only where the escrow is deployed.
      ...(SHOP_ESCROW
        ? [
            { path: "shopping", element: L(() => import("./routes/consumer/shopping/page")) },
            { path: "shopping/new", element: L(() => import("./routes/consumer/shopping/new")) },
            { path: "shopping/:id", element: L(() => import("./routes/consumer/shopping/order")) },
          ]
        : []),
      // Toman through representatives: only where the toman escrow is deployed.
      ...(TOMAN
        ? [
            { path: "sell-toman", element: L(() => import("./routes/consumer/toman/sell")) },
            { path: "buy-toman", element: L(() => import("./routes/consumer/toman/buy")) },
            { path: "my-cards", element: L(() => import("./routes/consumer/toman/cards")) },
            { path: "my-name", element: L(() => import("./routes/consumer/toman/name")) },
            { path: "representative", element: L(() => import("./routes/consumer/toman/representative")) },
            { path: "large-toman", element: L(() => import("./routes/consumer/toman/large")) },
            { path: "toman-dispute", element: L(() => import("./routes/consumer/toman/dispute")) },
          ]
        : []),
      { path: "orders", element: L(() => import("./routes/consumer/orders/page")) },
      { path: "orders/rfq/:id", element: L(() => import("./routes/consumer/orders/detail").then((m) => ({ default: m.RfqDetailPage }))) },
      { path: "orders/:id", element: L(() => import("./routes/consumer/orders/detail")) },
      { path: "help", element: L(() => import("./routes/help/page").then((m) => ({ default: m.CustomerHelpPage }))) },
      { path: "help/:id", element: L(() => import("./routes/help/page").then((m) => ({ default: m.CustomerHelpPage }))) },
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
      ...(SHOP_ESCROW
        ? [
            { path: "desk/shopping", element: L(() => import("./routes/desk/desk/shopping/page")) },
            { path: "desk/shopping/:id", element: L(() => import("./routes/consumer/shopping/order")) },
          ]
        : []),
      ...(TOMAN
        ? [
            { path: "desk/representatives", element: L(() => import("./routes/desk/desk/representatives/page")) },
            { path: "desk/names", element: L(() => import("./routes/desk/desk/names/page")) },
            { path: "desk/large-orders", element: L(() => import("./routes/desk/desk/large-orders/page")) },
            { path: "desk/judge", element: L(() => import("./routes/desk/desk/judge/page")) },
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
  // Public form for people whose sarraf does not use Dovizir, outside both shells
  // (no wallet). Videos name this address: do not change it.
  { path: "ask", element: L(() => import("./routes/ask/page")), errorElement: <RouteError /> },
  {
    path: "maintainer",
    element: <MaintainerLayout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: L(() => import("./components/maintainer/inbox").then((m) => ({ default: m.MaintainerInbox }))) },
      { path: "decision/:id", element: L(() => import("./components/maintainer/inbox/decision").then((m) => ({ default: m.DecisionPage }))) },
      { path: "controls", element: L(() => import("./components/maintainer/controls").then((m) => ({ default: m.MaintainerControls }))) },
      { path: "money", element: L(() => import("./components/maintainer/money").then((m) => ({ default: m.MaintainerMoney }))) },
      { path: "health", element: L(() => import("./components/maintainer/health").then((m) => ({ default: m.MaintainerHealth }))) },
    ],
  },
  // Public donor page, outside both shells (no wallet). Off unless the flag is on.
  ...(DONOR_PLEDGES ? [{ path: "support", element: L(() => import("./routes/support/page")), errorElement: <RouteError /> }] : []),
  ...legacyRedirects,
]);

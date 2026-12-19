"use client";

import { LedgerPanel, SignupPanel } from "@/components/v1d-ledger";
import { LedgerActivity } from "@/components/desk/ledger-activity";

export default function LedgerPage() {
  return (
    <div className="flex flex-col gap-xl">
      <SignupPanel />
      <LedgerPanel />
      <LedgerActivity />
    </div>
  );
}

"use client";

import { useCourierSettlement, useOfflineSync } from "@/lib/courier/hooks";

/**
 * Mounted app-wide when courier mode is on: keeps the offline balance
 * snapshot fresh and settles received notes the moment the phone is online,
 * whatever screen is open. Renders nothing.
 */
export default function CourierBackground() {
  useOfflineSync();
  useCourierSettlement();
  return null;
}

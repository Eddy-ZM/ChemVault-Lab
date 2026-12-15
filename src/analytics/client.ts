import { fetchWithAuth } from "../auth/client";
import { sanitizeAnalyticsProperties, type ProductEventName } from "./events";

export function trackProductEvent(eventName: ProductEventName, properties: Record<string, unknown> = {}): void {
  if (typeof window === "undefined") return;
  void fetchWithAuth("/api/analytics/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ eventName, properties: sanitizeAnalyticsProperties(eventName, properties) }),
    referrerPolicy: "no-referrer",
    keepalive: true,
  }).catch(() => {
    // Product analytics must never interrupt the user workflow.
  });
}

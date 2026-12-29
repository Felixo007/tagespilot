"use node";

import { randomUUID } from "node:crypto";
import webpush from "web-push";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

type Privacy = "full" | "reduced" | "neutral";

function localMinute(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const minute = Number(
    parts.find((part) => part.type === "minute")?.value ?? 0,
  );
  return hour * 60 + minute;
}

function isQuiet(
  minute: number,
  start: number | undefined,
  end: number | undefined,
) {
  if (start === undefined || end === undefined || start === end) return false;
  return start < end
    ? minute >= start && minute < end
    : minute >= start || minute < end;
}

function payloadFor(
  privacy: Privacy,
  delivery: { title?: string; body?: string; kind: string },
) {
  if (privacy === "neutral") {
    return {
      title: "TagesPilot",
      body: "Dein Tagesplan wurde geändert",
    };
  }
  if (privacy === "reduced") {
    return {
      title: "TagesPilot",
      body:
        delivery.kind === "task.reminder"
          ? "Eine Aufgabe ist fällig."
          : "Dein Stundenplan enthält eine wichtige Änderung.",
    };
  }
  return {
    title: delivery.title ?? "TagesPilot",
    body: delivery.body ?? "Dein Tagesplan wurde geändert",
  };
}

export const deliverPending = internalAction({
  args: {},
  returns: v.object({
    configured: v.boolean(),
    deliveries: v.number(),
    sent: v.number(),
    failed: v.number(),
  }),
  handler: async (ctx) => {
    const subject = process.env.VAPID_SUBJECT;
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    if (!subject || !publicKey || !privateKey) {
      return { configured: false, deliveries: 0, sent: 0, failed: 0 };
    }
    webpush.setVapidDetails(subject, publicKey, privateKey);
    const now = Date.now();
    const leaseId = randomUUID();
    const batch = (await ctx.runMutation(internal.push.claimDeliveryBatch, {
      limit: 10,
      now,
      leaseId,
      leaseExpiresAt: now + 15 * 60_000,
    })) as Array<{
      delivery: {
        _id: string;
        deduplicationKey: string;
        kind: string;
        title?: string;
        body?: string;
      };
      timeZone: string;
      hadSuccessfulAttempt: boolean;
      exhaustedSubscriptionCount: number;
      subscriptions: Array<{
        _id: string;
        endpoint: string;
        p256dh: string;
        auth: string;
        privacy: Privacy;
        quietStartMinute?: number;
        quietEndMinute?: number;
      }>;
    }>;
    let totalSent = 0;
    let totalFailed = 0;
    for (const item of batch) {
      const currentCopy = await ctx.runMutation(
        internal.push.validateDeliveryLease,
        {
          deliveryId: item.delivery._id as never,
          leaseId,
        },
      );
      if (currentCopy === null) continue;
      const outcomes = await Promise.all(item.subscriptions.map(async (subscription) => {
        const sendCopy = await ctx.runMutation(
          internal.push.validateSendTarget,
          {
            deliveryId: item.delivery._id as never,
            leaseId,
            subscriptionId: subscription._id as never,
            expectedEndpoint: subscription.endpoint,
            expectedP256dh: subscription.p256dh,
            expectedAuth: subscription.auth,
          },
        );
        if (sendCopy === null) return "stale" as const;
        if (
          isQuiet(
            localMinute(Date.now(), sendCopy.timeZone),
            sendCopy.quietStartMinute,
            sendCopy.quietEndMinute,
          )
        ) {
          return "quiet" as const;
        }
        try {
          await webpush.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: { p256dh: subscription.p256dh, auth: subscription.auth },
            },
            JSON.stringify({
              ...payloadFor(sendCopy.privacy, {
                ...item.delivery,
                ...sendCopy,
              }),
              url: "/",
              deduplicationKey: item.delivery.deduplicationKey,
            }),
            { TTL: 60 * 60, urgency: "high", timeout: 10_000 },
          );
          const accepted = await ctx.runMutation(internal.push.recordAttempt, {
            deliveryId: item.delivery._id as never,
            subscriptionId: subscription._id as never,
            leaseId,
            expectedEndpoint: subscription.endpoint,
            expectedP256dh: subscription.p256dh,
            expectedAuth: subscription.auth,
            status: "sent",
          });
          return accepted ? ("sent" as const) : ("stale" as const);
        } catch (error) {
          const statusCode =
            typeof error === "object" && error !== null && "statusCode" in error
              ? Number(error.statusCode)
              : undefined;
          const gone = statusCode === 404 || statusCode === 410;
          const accepted = await ctx.runMutation(internal.push.recordAttempt, {
            deliveryId: item.delivery._id as never,
            subscriptionId: subscription._id as never,
            leaseId,
            expectedEndpoint: subscription.endpoint,
            expectedP256dh: subscription.p256dh,
            expectedAuth: subscription.auth,
            status: gone ? "gone" : "failed",
            statusCode,
          });
          if (!accepted) return "stale" as const;
          return gone ? ("gone" as const) : ("failed" as const);
        }
      }));
      const sentCount = outcomes.filter((outcome) => outcome === "sent").length;
      const transientFailureCount = outcomes.filter(
        (outcome) => outcome === "failed" || outcome === "stale",
      ).length;
      const goneCount = outcomes.filter((outcome) => outcome === "gone").length;
      const skippedForQuietHours = outcomes.filter(
        (outcome) => outcome === "quiet",
      ).length;
      await ctx.runMutation(internal.push.finalizeDelivery, {
        deliveryId: item.delivery._id as never,
        leaseId,
        targetCount: item.subscriptions.length,
        exhaustedSubscriptionCount: item.exhaustedSubscriptionCount,
        hadSuccessfulAttempt: item.hadSuccessfulAttempt,
        sentCount,
        transientFailureCount,
        goneCount,
        skippedForQuietHours,
      });
      totalSent += sentCount;
      totalFailed += transientFailureCount + goneCount;
    }
    return {
      configured: true,
      deliveries: batch.length,
      sent: totalSent,
      failed: totalFailed,
    };
  },
});

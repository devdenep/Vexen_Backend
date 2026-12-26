import { decryptSocialSecret } from "./crypto.js";
import { socialRuntime } from "./config.js";
import {
  createTwitchStreamOnlineSubscription,
  subscribeFacebookPage,
  subscribeKickLivestreamStatus,
  maybeRefresh,
  subscribeYouTubeWebSub
} from "./providers.js";
import {
  getSocialSubscriptionState,
  listWebhookEligibleIdentities,
  upsertSocialSubscriptionState
} from "./store.js";

function cleanError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/Bearer\s+[^\s]+/gi,"Bearer [redacted]").slice(0,500);
}

function callback(path: string): string {
  return socialRuntime.callbackBaseUrl ? `${socialRuntime.callbackBaseUrl}${path}` : "";
}

export type ReconcileResult = { kick: number; twitch: number; youtube: number; facebook: number; errors: number };

let nextKickReconcileAt=0;
let nextTwitchReconcileAt=0;
let nextYouTubeReconcileAt=0;
let nextFacebookReconcileAt=0;

export async function reconcileSocialSubscriptions(): Promise<ReconcileResult> {
  const result: ReconcileResult = { kick: 0, twitch: 0, youtube: 0, facebook: 0, errors: 0 };
  const now=Date.now();

  if (now>=nextTwitchReconcileAt && socialRuntime.twitchEventSubEnabled && socialRuntime.twitchEventSubSecret && callback("/api/social/webhooks/twitch/eventsub")) {
    const identities = await listWebhookEligibleIdentities("twitch", ["stream_online"]);
    for (const identity of identities) {
      try {
        const created = await createTwitchStreamOnlineSubscription({
          broadcasterUserId: identity.externalAccountId,
          callback: callback("/api/social/webhooks/twitch/eventsub"),
          secret: socialRuntime.twitchEventSubSecret
        });
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "twitch-stream-online",
          externalSubscriptionId: created.id,
          status: created.status || (created.duplicate ? "enabled" : "pending"),
          callbackUrl: callback("/api/social/webhooks/twitch/eventsub"),
          metadata: { duplicate: created.duplicate, reconciledAt: new Date().toISOString() },
          lastError: null
        });
        result.twitch += created.duplicate ? 0 : 1;
      } catch (error) {
        result.errors += 1;
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "twitch-stream-online",
          status: "error",
          callbackUrl: callback("/api/social/webhooks/twitch/eventsub"),
          lastError: cleanError(error)
        }).catch(()=>undefined);
      }
    }
  }

  if (now>=nextYouTubeReconcileAt && socialRuntime.youtubeWebSubEnabled && callback("/api/social/webhooks/youtube")) {
    const identities = await listWebhookEligibleIdentities("youtube", ["stream_online","new_video","new_short"]);
    for (const identity of identities) {
      try {
        const current = await getSocialSubscriptionState(identity.identityId,"youtube-channel-feed");
        const now = Date.now();
        if (current?.status === "verified" && current.leaseExpiresAt && Date.parse(current.leaseExpiresAt) > now + 2*24*60*60*1000) continue;
        if (current?.status === "pending" && current.updatedAt && Date.parse(current.updatedAt) > now - 20*60*1000) continue;
        await subscribeYouTubeWebSub({
          channelId: identity.externalAccountId,
          callback: callback("/api/social/webhooks/youtube"),
          leaseSeconds: socialRuntime.youtubeWebSubLeaseSeconds
        });
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "youtube-channel-feed",
          status: "pending",
          callbackUrl: callback("/api/social/webhooks/youtube"),
          metadata: { channelId: identity.externalAccountId, requestedAt: new Date().toISOString() },
          lastError: null
        });
        result.youtube += 1;
      } catch (error) {
        result.errors += 1;
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "youtube-channel-feed",
          status: "error",
          callbackUrl: callback("/api/social/webhooks/youtube"),
          lastError: cleanError(error)
        }).catch(()=>undefined);
      }
    }
  }

  if(now>=nextKickReconcileAt&&socialRuntime.kickWebhookEnabled){
    const identities=await listWebhookEligibleIdentities("kick",["stream_online"]);
    for(const identity of identities){
      try{
        const current=await getSocialSubscriptionState(identity.identityId,"kick-stream-online");
        if(current?.status==="subscribed"&&current.updatedAt&&Date.parse(current.updatedAt)>Date.now()-24*3600_000)continue;
        const token=await maybeRefresh(identity);
        if(!token.access)throw new Error("Kick requiere reconexión para renovar la suscripción webhook.");
        const subscribed=await subscribeKickLivestreamStatus(token.access,identity.externalAccountId);
        await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"kick-stream-online",status:"subscribed",callbackUrl:callback("/api/social/webhooks/kick"),metadata:{subscription:subscribed},lastError:null});
        result.kick++;
      }catch(error){result.errors++;await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"kick-stream-online",status:"error",lastError:cleanError(error)}).catch(()=>undefined);}
    }
    nextKickReconcileAt=now+300_000;
  }

  if (now>=nextFacebookReconcileAt && socialRuntime.facebookWebhookEnabled) {
    const identities = await listWebhookEligibleIdentities("facebook", ["stream_online","new_video","new_reel","new_post"]);
    for (const identity of identities) {
      try {
        const current = await getSocialSubscriptionState(identity.identityId,"facebook-page-webhook");
        if (current?.status === "subscribed" && current.updatedAt && Date.parse(current.updatedAt) > Date.now()-24*60*60*1000) continue;
        const access = decryptSocialSecret(identity.accessTokenEncrypted);
        if (!access) throw new Error("La Página de Facebook requiere reconexión para renovar su suscripción webhook.");
        await subscribeFacebookPage(access, identity.externalAccountId);
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "facebook-page-webhook",
          status: "subscribed",
          callbackUrl: callback("/api/social/webhooks/facebook") || null,
          metadata: { subscribedAt: new Date().toISOString() },
          lastError: null
        });
        result.facebook += 1;
      } catch (error) {
        result.errors += 1;
        await upsertSocialSubscriptionState({
          identityId: identity.identityId,
          kind: "facebook-page-webhook",
          status: "error",
          callbackUrl: callback("/api/social/webhooks/facebook") || null,
          lastError: cleanError(error)
        }).catch(()=>undefined);
      }
    }
  }

  if(socialRuntime.twitchEventSubEnabled)nextTwitchReconcileAt=now+1800_000;
  if(socialRuntime.youtubeWebSubEnabled)nextYouTubeReconcileAt=now+300_000;
  if(socialRuntime.facebookWebhookEnabled)nextFacebookReconcileAt=now+3600_000;
  return result;
}

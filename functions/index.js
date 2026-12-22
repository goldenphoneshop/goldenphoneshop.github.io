const { initializeApp } = require("firebase-admin/app");
const { AggregateField, FieldPath, FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const crypto = require("node:crypto");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const {
  onDocumentCreated,
  onDocumentDeleted,
  onDocumentWritten
} = require("firebase-functions/v2/firestore");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const { calculateEscrowFee } = require("./escrow-fee");
const escrowFulfillment = require("./escrow-fulfillment");
const { answerGoldenAi } = require("./golden-ai");
const { createNotifications } = require("./notifications");
const {
  assertPin,
  hashWalletPin,
  walletPinAttempt
} = require("./wallet-security");

initializeApp();

exports.searchMusicTracks = onRequest(
  { cors: true, invoker: "public", timeoutSeconds: 20 },
  async (request, response) => {
    if (request.method !== "GET") {
      response.status(405).json({ error: "Method not allowed." });
      return;
    }
    const query = String(request.query.q || "").trim().slice(0, 120);
    if (query.length < 2) {
      response.status(400).json({ error: "Provide a search query with at least 2 characters." });
      return;
    }
    const fetchJson = async url => {
      const upstream = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8000)
      });
      if (!upstream.ok) throw new Error(`Music provider returned ${upstream.status}.`);
      return upstream.json();
    };
    const asPreviewUrl = value => {
      try {
        const parsed = new URL(String(value || ""));
        return parsed.protocol === "https:" ? parsed.href : "";
      } catch (error) {
        return "";
      }
    };
    try {
      const encodedQuery = encodeURIComponent(query);
      let tracks = [];
      try {
        const itunes = await fetchJson(
          `https://itunes.apple.com/search?term=${encodedQuery}&media=music&entity=song&country=US&limit=20`
        );
        tracks = Array.isArray(itunes.results) ? itunes.results
          .filter(item => item.trackId && item.trackName && item.artistName && asPreviewUrl(item.previewUrl))
          .map(item => ({
            id: String(item.trackId),
            title: String(item.trackName).slice(0, 120),
            artist: String(item.artistName).slice(0, 120),
            artwork: String(item.artworkUrl100 || "").replace("100x100bb", "300x300bb"),
            previewUrl: asPreviewUrl(item.previewUrl),
            duration: "0:30"
          })) : [];
      } catch (error) {
        logger.warn("iTunes music search unavailable; trying Deezer.", {
          query, message: error.message
        });
      }
      if (!tracks.length) {
        const deezer = await fetchJson(
          `https://api.deezer.com/search?q=${encodedQuery}&limit=20`
        );
        tracks = Array.isArray(deezer.data) ? deezer.data
          .filter(item => item.id && item.title && item.artist?.name && asPreviewUrl(item.preview))
          .map(item => ({
            id: `deezer-${item.id}`,
            title: String(item.title).slice(0, 120),
            artist: String(item.artist.name).slice(0, 120),
            artwork: String(item.album?.cover_medium || item.album?.cover || ""),
            previewUrl: asPreviewUrl(item.preview),
            duration: "0:30"
          })) : [];
      }
      response.set("Cache-Control", "public, max-age=900, s-maxage=900");
      response.status(200).json(tracks.slice(0, 20));
    } catch (error) {
      logger.warn("Music track search failed.", { query, message: error.message });
      response.status(502).json({ error: "Music search is temporarily unavailable." });
    }
  }
);

const getAuth = () => require("firebase-admin/auth").getAuth();
const getStorage = () => require("firebase-admin/storage").getStorage();
const db = getFirestore();
const notifications = createNotifications({ db, FieldPath, Timestamp });
const notificationTrigger = document => ({ document, retry: true });
exports.notifyNewFollower = onDocumentCreated(notificationTrigger("users/{userId}/followers/{followerId}"), notifications.follower);
exports.notifyGoldenChatMessage = onDocumentCreated(notificationTrigger("goldenChats/{chatId}/messages/{messageId}"), notifications.message);
exports.notifyMissedCall = onDocumentWritten(notificationTrigger("calls/{callId}"), notifications.call);
exports.notifyEscrowOrder = onDocumentWritten(notificationTrigger("escrowOrders/{orderId}"), notifications.order);
exports.notifyVendorWithdrawal = onDocumentWritten(notificationTrigger("escrowWithdrawals/{withdrawalId}"), notifications.withdrawal);
exports.notifyWalletPurchase = onDocumentWritten(notificationTrigger("walletPurchases/{purchaseId}"), notifications.walletPurchase);
exports.notifyWalletUpdate = onDocumentWritten(notificationTrigger("quizWallets/{userId}"), notifications.wallet);
exports.notifyAccountUpdate = onDocumentWritten(notificationTrigger("users/{userId}"), notifications.profile);
exports.notifyNewVendorProduct = onDocumentCreated(
  { document: "products/{productId}", retry: true, memory: "1GiB", timeoutSeconds: 540 },
  notifications.product
);
exports.notifyBuyersLiveStarted = onDocumentCreated(
  { document: "liveStreams/{streamId}", retry: true, memory: "1GiB", timeoutSeconds: 540 },
  async event => {
    const live = event.data?.data();
    if (!live || live.status !== "live" ||
        typeof live.hostUid !== "string" || !live.hostUid) return;
    const { getMessaging } = require("firebase-admin/messaging");
    const vendorSnapshot = await db.collection("users").doc(live.hostUid).get();
    const vendor = vendorSnapshot.data() || {};
    if (vendor.role !== "Vendor") return;
    const vendorName = String(vendor.name || live.hostName || "A Golden Eagle vendor")
      .slice(0, 120);
    const title = `${vendorName} is LIVE now!`;
    const body = "Tap to watch and join the live stream.";
    const link = `${PAYMENT_REDIRECT_URL}?liveStreamId=${encodeURIComponent(event.params.streamId)}`;
    let cursor = null;
    while (true) {
      let query = db.collection("users").where("role", "==", "Buyer")
        .orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      const batch = db.batch();
      const pushTargets = [];
      page.docs.forEach(buyer => {
        if (buyer.id === live.hostUid) return;
        const notificationRef = buyer.ref.collection("notifications")
          .doc(`live_${event.params.streamId}`);
        batch.set(notificationRef, {
          type: "live_started",
          title,
          message: body,
          vendorUid: live.hostUid,
          vendorName,
          streamId: event.params.streamId,
          createdAt: Timestamp.now()
        }, { merge: true });
        pushTargets.push(buyer.id);
      });
      await batch.commit();
      await Promise.all(pushTargets.map(async uid => {
        const tokensSnapshot = await db.collection("users").doc(uid)
          .collection("fcmTokens").get();
        const docs = tokensSnapshot.docs;
        const tokens = docs.map(doc => doc.data().token)
          .filter(token => typeof token === "string" && token.length > 0 &&
            token.length <= 4096);
        if (!tokens.length) return;
        const response = await getMessaging().sendEachForMulticast({
          tokens,
          notification: { title, body },
          webpush: {
            fcmOptions: { link },
            notification: { tag: `live-${event.params.streamId}`, renotify: true }
          },
          data: {
            type: "live_started",
            streamId: event.params.streamId,
            url: link
          }
        });
        await Promise.all(response.responses.map(async (result, index) => {
          if (result.success) return;
          const code = result.error?.code || "";
          if (code === "messaging/registration-token-not-registered" ||
              code === "messaging/invalid-registration-token") {
            await docs[index].ref.delete();
          }
        }));
      }));
      cursor = page.docs[page.docs.length - 1].id;
      if (page.size < 100) break;
    }
  }
);
exports.incrementLiveHeartCount = onDocumentCreated(
  { document: "liveStreams/{streamId}/hearts/{heartId}", retry: true },
  async event => {
    const heart = event.data?.data();
    if (!heart || heart.points !== 1 ||
        !["host", "cohost"].includes(heart.targetRole)) return;
    const streamRef = db.collection("liveStreams").doc(event.params.streamId);
    await streamRef.get().then(snapshot => {
      if (!snapshot.exists || snapshot.data().status !== "live") return null;
      return streamRef.update({
        heartCount: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp()
      });
    });
  }
);
exports.expireUnansweredCalls = onSchedule(
  { schedule: "* * * * *", timeZone: "Etc/UTC", timeoutSeconds: 540, retryCount: 3 },
  notifications.expireCalls
);
const FLW_SECRET_KEY = defineSecret("FLW_SECRET_KEY");
const FLW_SECRET_HASH = defineSecret("FLW_SECRET_HASH");
const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");
const GOLDEN_AI_SERVICE_ACCOUNT = defineString("GOLDEN_AI_SERVICE_ACCOUNT");
const PAYMENT_REDIRECT_URL = "https://goldeneaglegsm.com/";
const QUIZ_QUESTION_COUNT = 5;
const QUIZ_SECONDS_PER_QUESTION = 30;
const QUIZ_LIKE_REWARD = 5;
const FREE_DAILY_REWARD_PLAYS = 2;
const PAID_DAILY_REWARD_PLAYS = 3;
const PURCHASES = {
  lovePack: { amount: 500, currency: "NGN", loves: 10 },
  hatePack: { amount: 500, currency: "NGN", hates: 5 },
  quizPlayPack: { amount: 1000, currency: "NGN", plays: PAID_DAILY_REWARD_PLAYS },
  chatCoins12: { amount: 350, currency: "NGN", coins: 12 },
  chatCoins50: { amount: 1500, currency: "NGN", coins: 50 },
  chatCoins350: { amount: 7500, currency: "NGN", coins: 350 }
};
const CHAT_ACTION_COSTS = { text: 1, image: 2, video: 4, voice: 3 };
const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CHAT_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_CHAT_VOICE_BYTES = 25 * 1024 * 1024;
const CHAT_MEDIA_RESERVATION_MS = 10 * 60 * 1000;
const PRODUCT_BOOST_COST = 5;
const PRODUCT_BOOST_DURATION_MS = 24 * 60 * 60 * 1000;
const STORY_DURATION_MS = 24 * 60 * 60 * 1000;
const STORY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const STORY_MAX_VIDEO_BYTES = 100 * 1024 * 1024;

exports.createUserStory = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const storyId = String(request.data?.storyId || "");
  const mediaPath = String(request.data?.mediaPath || "");
  const type = request.data?.type;
  const caption = String(request.data?.caption || "").trim();
  const musicLabel = String(request.data?.musicLabel || "").trim();
  const mediaExtension = mediaPath.split(".").pop().toLowerCase();
  const imageExtensions = ["jpg", "jpeg", "png", "webp"];
  const videoExtensions = ["mp4", "webm", "mov"];
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(storyId) ||
      !new RegExp(
        `^stories/${auth.uid}/${storyId}\\.(jpg|jpeg|png|webp|mp4|webm|mov)$`
      ).test(mediaPath) ||
      !["image", "video"].includes(type) ||
      (type === "image" && !imageExtensions.includes(mediaExtension)) ||
      (type === "video" && !videoExtensions.includes(mediaExtension)) ||
      caption.length > 500 || musicLabel.length > 80) {
    throw new HttpsError("invalid-argument", "Choose a valid story photo or video.");
  }
  let metadata;
  try {
    [metadata] = await getStorage().bucket().file(mediaPath).getMetadata();
  } catch (error) {
    if (error.code === 404) {
      throw new HttpsError("failed-precondition", "Upload the story media first.");
    }
    throw error;
  }
  const contentType = String(metadata.contentType || "").toLowerCase();
  const bytes = Number(metadata.size);
  const validImage = type === "image" &&
    /^image\/(jpeg|png|webp)$/.test(contentType) && bytes > 0 &&
    bytes <= STORY_MAX_IMAGE_BYTES;
  const validVideo = type === "video" &&
    /^video\/(mp4|webm|quicktime)$/.test(contentType) && bytes > 0 &&
    bytes <= STORY_MAX_VIDEO_BYTES;
  if (!validImage && !validVideo) {
    await getStorage().bucket().file(mediaPath).delete({ ignoreNotFound: true });
    throw new HttpsError("invalid-argument",
      "Stories support images up to 10 MB or short videos up to 100 MB.");
  }
  const profile = await db.collection("users").doc(auth.uid).get();
  if (!profile.exists || !["Buyer", "Vendor"].includes(profile.data().role)) {
    throw new HttpsError("failed-precondition", "Complete your marketplace profile first.");
  }
  const createdAt = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(createdAt.toMillis() + STORY_DURATION_MS);
  const storyRef = db.collection("users").doc(auth.uid)
    .collection("stories").doc(storyId);
  const existingStory = await storyRef.get();
  if (existingStory.exists) {
    const existing = existingStory.data();
    if (existing.ownerUid !== auth.uid || existing.mediaPath !== mediaPath ||
        existing.type !== type) {
      throw new HttpsError("already-exists", "A different story already uses this publish ID.");
    }
    await db.collection("activeStories").doc(auth.uid).set({
      storyId,
      ownerUid: auth.uid,
      ownerName: existing.ownerName ||
        String(profile.data().name || auth.token?.name || "Marketplace member").slice(0, 120),
      mediaPath: existing.mediaPath,
      type: existing.type,
      caption: existing.caption || "",
      musicLabel: existing.musicLabel || "",
      createdAt: existing.createdAt,
      expiresAt: existing.expiresAt,
      expired: false
    });
    return { storyId, expiresAtMs: existing.expiresAt.toMillis(), existing: true };
  }
  await storyRef.create({
    storyId,
    ownerUid: auth.uid,
    ownerName: String(profile.data().name || auth.token?.name || "Marketplace member").slice(0, 120),
    mediaPath,
    type,
    contentType,
    size: bytes,
    caption,
    musicLabel,
    createdAt,
    expiresAt,
    expired: false,
    viewsCount: 0
  });
  await db.collection("activeStories").doc(auth.uid).set({
    storyId,
    ownerUid: auth.uid,
    ownerName: String(profile.data().name || auth.token?.name || "Marketplace member").slice(0, 120),
    mediaPath,
    type,
    caption,
    musicLabel,
    createdAt,
    expiresAt,
    expired: false
  });
  return { storyId, expiresAtMs: expiresAt.toMillis() };
});

exports.deleteUserStory = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const storyId = String(request.data?.storyId || "");
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(storyId)) {
    throw new HttpsError("invalid-argument", "Choose a valid story to delete.");
  }
  const storiesRef = db.collection("users").doc(auth.uid).collection("stories");
  const storyRef = storiesRef.doc(storyId);
  const storySnapshot = await storyRef.get();
  if (!storySnapshot.exists) return { deleted: false, storyId };
  const story = storySnapshot.data();
  if (story.ownerUid !== auth.uid) {
    throw new HttpsError("permission-denied", "You can only delete your own stories.");
  }
  const activeRef = db.collection("activeStories").doc(auth.uid);
  const activeSnapshot = await activeRef.get();
  await db.recursiveDelete(storyRef);
  const mediaPath = String(story.mediaPath || "");
  if (mediaPath.startsWith(`stories/${auth.uid}/`)) {
    await getStorage().bucket().file(mediaPath).delete({ ignoreNotFound: true });
  }
  if (activeSnapshot.exists && activeSnapshot.data().storyId === storyId) {
    const remainingSnapshot = await storiesRef
      .where("expiresAt", ">", Timestamp.now()).get();
    const replacement = remainingSnapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(item => item.expired !== true)
      .sort((left, right) => right.createdAt.toMillis() - left.createdAt.toMillis())[0];
    if (replacement) {
      await activeRef.set({
        storyId: replacement.id,
        ownerUid: auth.uid,
        ownerName: replacement.ownerName || "Marketplace member",
        mediaPath: replacement.mediaPath,
        type: replacement.type,
        caption: replacement.caption || "",
        musicLabel: replacement.musicLabel || "",
        createdAt: replacement.createdAt,
        expiresAt: replacement.expiresAt,
        expired: false
      });
    } else {
      await activeRef.delete();
    }
  }
  return { deleted: true, storyId };
});

exports.expireUserStories = onSchedule(
  { schedule: "every 10 minutes", timeZone: "Etc/UTC", timeoutSeconds: 540 },
  async () => {
    const now = Timestamp.now();
    const snapshot = await db.collectionGroup("stories")
      .where("expiresAt", "<=", now)
      .limit(200)
      .get();
    const stale = snapshot.docs.filter(doc => doc.data().expired !== true);
    for (let offset = 0; offset < stale.length; offset += 200) {
      const batch = db.batch();
      const chunk = stale.slice(offset, offset + 200);
      chunk.forEach(doc =>
        batch.update(doc.ref, {
          expired: true,
          expiredAt: FieldValue.serverTimestamp()
        }));
      await Promise.all(chunk.map(async doc => {
        const uid = doc.ref.parent.parent.id;
        const activeRef = db.collection("activeStories").doc(uid);
        const active = await activeRef.get();
        if (active.exists && active.data().storyId === doc.id) batch.delete(activeRef);
      }));
      await batch.commit();
    }
    logger.info("Expired user stories", { expiredCount: stale.length });
  }
);

exports.interactWithStory = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const storyOwnerId = String(request.data?.storyOwnerId || "");
  const storyId = String(request.data?.storyId || "");
  const action = request.data?.action;
  const interactionId = String(request.data?.interactionId || "");
  const comment = String(request.data?.comment || "").trim();
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(storyOwnerId) ||
      !/^[A-Za-z0-9_-]{20,64}$/.test(storyId) ||
      !/^[A-Za-z0-9_-]{20,64}$/.test(interactionId) ||
      !["like", "comment"].includes(action) ||
      (action === "comment" && (!comment || comment.length > 500)) ||
      storyOwnerId === auth.uid) {
    throw new HttpsError("invalid-argument", "Choose a valid story interaction.");
  }
  const storyRef = db.collection("users").doc(storyOwnerId)
    .collection("stories").doc(storyId);
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const [storySnapshot, viewerSnapshot, ownerSnapshot] = await Promise.all([
    storyRef.get(),
    db.collection("users").doc(auth.uid).get(),
    db.collection("users").doc(storyOwnerId).get()
  ]);
  if (!storySnapshot.exists || storySnapshot.data().expired === true ||
      timestampMillis(storySnapshot.data().expiresAt) <= Date.now()) {
    throw new HttpsError("failed-precondition", "This 24-hour story is no longer active.");
  }
  if (!viewerSnapshot.exists || !ownerSnapshot.exists ||
      !["Buyer", "Vendor"].includes(viewerSnapshot.data().role) ||
      !["Buyer", "Vendor"].includes(ownerSnapshot.data().role)) {
    throw new HttpsError("failed-precondition", "Complete marketplace profiles before reacting.");
  }
  const isBuyerToBuyerComment = action === "comment" &&
    viewerSnapshot.data().role === "Buyer" &&
    ownerSnapshot.data().role === "Buyer";
  const storyInteractionId = action === "like"
    ? auth.uid
    : isBuyerToBuyerComment ? interactionId : `${today}_${auth.uid}`;
  const interactionRef = storyRef.collection(action === "like" ? "reactions" : "comments")
    .doc(storyInteractionId);
  const participantIds = [auth.uid, storyOwnerId].sort();
  const chatId = `chat_${crypto.createHash("sha256")
    .update(`${participantIds.join(":")}:general`)
    .digest("hex").slice(0, 40)}`;
  const chatRef = db.collection("goldenChats").doc(chatId);
  const messageId = action === "like"
    ? `storylike_${crypto.createHash("sha256")
      .update(`${storyOwnerId}:${storyId}:${auth.uid}`)
      .digest("hex").slice(0, 24)}`
    : isBuyerToBuyerComment
      ? `storycomment_${interactionId}`
      : `storycomment_${storyId}_${auth.uid}_${today}`;
  const messageRef = chatRef.collection("messages").doc(messageId);
  const viewerName = String(viewerSnapshot.data().name || auth.token?.name ||
    "Marketplace member").slice(0, 120);
  const ownerName = String(ownerSnapshot.data().name || "Story owner").slice(0, 120);
  const story = storySnapshot.data();
  let liked = false;
  let duplicate = false;
  await db.runTransaction(async transaction => {
    const [interactionSnapshot, chatSnapshot, messageSnapshot] = await Promise.all([
      transaction.get(interactionRef),
      transaction.get(chatRef),
      transaction.get(messageRef)
    ]);
    if (action === "like" && interactionSnapshot.exists) {
      transaction.delete(interactionRef);
      liked = false;
      return;
    }
    if (action === "comment" && interactionSnapshot.exists) {
      duplicate = true;
      return;
    }
    const createdAt = FieldValue.serverTimestamp();
    if (action === "like") {
      transaction.set(interactionRef, {
        viewerUid: auth.uid,
        viewerName,
        storyId,
        createdAt
      });
      liked = true;
    } else {
      transaction.create(interactionRef, {
        commentId: storyInteractionId,
        viewerUid: auth.uid,
        viewerName,
        text: comment,
        storyId,
        createdAt
      });
    }
    if (messageSnapshot.exists) {
      duplicate = true;
      return;
    }
    const previewText = action === "like"
      ? `❤️ ${viewerName} liked your story.`
      : `${viewerName} replied to your story: ${comment}`;
    const unreadCounts = chatSnapshot.data()?.unreadCounts || {};
    const ownerUnread = Number.isSafeInteger(unreadCounts[storyOwnerId])
      ? unreadCounts[storyOwnerId] : 0;
    if (!chatSnapshot.exists) {
      transaction.create(chatRef, {
        participantIds,
        participants: {
          [auth.uid]: { name: viewerName, role: viewerSnapshot.data().role },
          [storyOwnerId]: { name: ownerName, role: ownerSnapshot.data().role }
        },
        unreadCounts: { [auth.uid]: 0, [storyOwnerId]: 1 },
        product: null,
        productId: null,
        lastMessage: previewText.slice(0, 180),
        lastMessageType: "story",
        lastMessageAt: createdAt,
        lastMessageId: messageId,
        createdAt,
        createdBy: auth.uid
      });
    }
    transaction.create(messageRef, {
      senderUid: auth.uid,
      senderName: viewerName,
      type: "text",
      text: previewText,
      mediaPath: "",
      mediaContentType: "",
      mediaSize: 0,
      coinCost: 0,
      story: {
        storyId,
        ownerUid: storyOwnerId,
        caption: String(story.caption || "").slice(0, 200),
        mediaPath: String(story.mediaPath || "").slice(0, 500),
        type: story.type === "video" ? "video" : "image",
        interaction: action
      },
      createdAt
    });
    if (chatSnapshot.exists) {
      transaction.set(chatRef, {
        lastMessage: previewText.slice(0, 180),
        lastMessageType: "story",
        lastMessageAt: createdAt,
        lastMessageId: messageId,
        unreadCounts: {
          ...unreadCounts,
          [auth.uid]: 0,
          [storyOwnerId]: Math.min(Number.MAX_SAFE_INTEGER, ownerUnread + 1)
        }
      }, { merge: true });
    }
  });
  return {
    action,
    liked,
    duplicate,
    alreadyCommentedToday: action === "comment" && duplicate,
    chatId,
    messageId
  };
});

const PAID_PRODUCT_BOOST_AMOUNT = 1500;
const PAID_PRODUCT_BOOST_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const STOCK_ALERT_COST = 10;
const STOCK_ALERT_PAGE_SIZE = 400;
const REFERRER_REFERRAL_BONUS = 10;
const REFERRED_USER_REFERRAL_BONUS = 5;
const REFERRAL_ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;
const VERIFIED_DEALER_BADGE_COST = 24;
const REACTION_UNDO_WINDOW_MS = 10 * 1000;
const FOOTBALL_VIP_PLANS = {
  "7d": { amount: 500, durationMs: 7 * 24 * 60 * 60 * 1000 },
  "30d": { amount: 1500, durationMs: 30 * 24 * 60 * 60 * 1000 }
};
const OWNER_ADMIN_UID = "LROHsLUXfEPnC6bDmSvy3vcRnNE3";
const PERMANENT_VERIFIED_DEALER_UID = "71ZtsYMKKtMsOSdHhBHAbjHzcqc2";
const PERMANENT_VERIFIED_DEALER_EMAIL = "employmentteamr303@gmail.com";
const PICKUP_TEST_VENDOR_EMAIL = "employmentteamr303@gmail.com";
const FIRST_SANCTION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const FOOTBALL_LIST_LIVE_CACHE_MS = 3 * 60 * 1000;
const FOOTBALL_LIST_CACHE_MS = 15 * 60 * 1000;
const FOOTBALL_LIVE_DETAIL_CACHE_MS = 2 * 60 * 1000;
const FOOTBALL_DETAIL_CACHE_MS = 24 * 60 * 60 * 1000;
const FOOTBALL_ALERT_WINDOW_MS = 15 * 60 * 1000;
const PICKUP_TRANSFER_DEFAULT_DAYS = 3;
const FOOTBALL_CHALLENGE_MAX_POINTS = 1000;
const FOOTBALL_CHALLENGE_CHOICES = new Set(["home", "draw", "away"]);
const FOOTBALL_ACTIVE_MATCH_STATUSES = new Set([
  "NS", "TBD", "PST", "1H", "2H", "HT", "ET", "BT", "P", "LIVE"
]);

function pickupTransferWindowMs() {
  const configured = Number(process.env.PICKUP_TRANSFER_WINDOW_DAYS ||
    PICKUP_TRANSFER_DEFAULT_DAYS);
  const days = Number.isFinite(configured) && configured >= 1 && configured <= 30
    ? Math.floor(configured)
    : PICKUP_TRANSFER_DEFAULT_DAYS;
  return { days, milliseconds: days * 24 * 60 * 60 * 1000 };
}

function pickupTransferOrderFields(nowMs = Date.now()) {
  const window = pickupTransferWindowMs();
  const pickupCode = `GE-PU-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
  return {
    pickupCode,
    pickupWindowDays: window.days,
    pickupExpiresAtMs: nowMs + window.milliseconds,
    pickupExpiresAt: new Date(nowMs + window.milliseconds).toISOString()
  };
}

function pickupTransferTxRef() {
  return `pickup-${crypto.randomUUID().replace(/-/g, "")}`;
}

function normalizeNigerianPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (/^0(?:70|80|81|90|91)\d{8}$/.test(digits)) return digits;
  if (/^234(?:70|80|81|90|91)\d{8}$/.test(digits)) return `+${digits}`;
  return "";
}

async function isPickupWalletTestVendor(vendorUid, vendorProfile = null) {
  if (String(vendorProfile?.email || "").trim().toLowerCase() === PICKUP_TEST_VENDOR_EMAIL) {
    return true;
  }
  try {
    const account = await getAuth().getUser(vendorUid);
    return String(account.email || "").trim().toLowerCase() === PICKUP_TEST_VENDOR_EMAIL;
  } catch (error) {
    logger.warn("Unable to resolve pickup wallet test vendor identity.", {
      vendorUid, code: error?.code || "unknown"
    });
    return false;
  }
}

function isOwnerAdmin(auth) {
  return auth?.uid === OWNER_ADMIN_UID;
}

function fallbackFootballMatches() {
  const now = new Date();
  return [
    {
      id: -1,
      date: now.toISOString(),
      status: { short: "NS", long: "Not Started", elapsed: null },
      league: { name: "Demo Football", country: "Sample", logo: "" },
      venue: { name: "Match data preview" },
      teams: {
        home: { id: -11, name: "Golden Eagles", logo: "" },
        away: { id: -12, name: "City United", logo: "" }
      },
      goals: { home: null, away: null }
    }
  ];
}

function cleanFootballFixture(fixture) {
  const matchId = Number(fixture?.fixture?.id);
  if (!Number.isSafeInteger(matchId)) return null;
  return {
    id: matchId,
    date: typeof fixture.fixture?.date === "string" ? fixture.fixture.date : "",
    status: {
      short: String(fixture.fixture?.status?.short || ""),
      long: String(fixture.fixture?.status?.long || ""),
      elapsed: Number.isInteger(fixture.fixture?.status?.elapsed)
        ? fixture.fixture.status.elapsed
        : null,
      extra: Number.isInteger(fixture.fixture?.status?.extra)
        ? fixture.fixture.status.extra : null
    },
    league: {
      name: String(fixture.league?.name || "Football"),
      country: String(fixture.league?.country || ""),
      logo: String(fixture.league?.logo || "")
    },
    venue: { name: String(fixture.fixture?.venue?.name || "") },
    teams: {
      home: {
        id: Number(fixture.teams?.home?.id) || 0,
        name: String(fixture.teams?.home?.name || "Home"),
        logo: String(fixture.teams?.home?.logo || "")
      },
      away: {
        id: Number(fixture.teams?.away?.id) || 0,
        name: String(fixture.teams?.away?.name || "Away"),
        logo: String(fixture.teams?.away?.logo || "")
      }
    },
    goals: {
      home: Number.isInteger(fixture.goals?.home) ? fixture.goals.home : null,
      away: Number.isInteger(fixture.goals?.away) ? fixture.goals.away : null
    }
  };
}

function lagosFootballDate(value = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(formatter.formatToParts(value)
    .filter(part => part.type !== "literal")
    .map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function normalizeFootballTimestamp(value) {
  const text = String(value || "").trim().replace(
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/,
    "$1T$2"
  );
  if (!text) return "";
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(text)) return new Date(text).toISOString();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
    const parsed = new Date(`${text}Z`);
    return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
}

function footballQuotaResetMs(nowMs = Date.now()) {
  const reset = new Date(nowMs);
  reset.setUTCHours(24, 0, 0, 0);
  return reset.getTime();
}

function utcFootballDate(value = new Date()) {
  return new Date(value).toISOString().slice(0, 10);
}

function nearbyFootballDates(center = new Date()) {
  const start = Date.parse(`${utcFootballDate(center)}T00:00:00Z`);
  return [...new Set([-1, 0, 1].map(offset =>
    new Date(start + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  ))];
}

function footballDateWindow(value = new Date()) {
  const lagosToday = lagosFootballDate(value);
  const utcToday = utcFootballDate(value);
  const dates = nearbyFootballDates(value);
  const lagosOffsetMs = 24 * 60 * 60 * 1000;
  const lagosStart = Date.parse(`${lagosToday}T00:00:00Z`) - 60 * 60 * 1000;
  dates.push(lagosToday);
  for (const candidate of [lagosStart - lagosOffsetMs, lagosStart + lagosOffsetMs]) {
    dates.push(new Date(candidate).toISOString().slice(0, 10));
  }
  return {
    dates: [...new Set(dates)].sort(),
    lagosToday,
    utcToday
  };
}

async function fetchFootballFixtures(apiKey) {
  const window = footballDateWindow();
  const urls = window.dates.map(date =>
    `https://v3.football.api-sports.io/fixtures?date=${date}`
  ).concat("https://v3.football.api-sports.io/fixtures?live=all");
  const requests = urls.map(url => fetch(url, {
    headers: { "x-apisports-key": apiKey },
    signal: AbortSignal.timeout(12000)
  }));
  const responses = await Promise.all(requests);
  for (const response of responses) {
    if (!response.ok) throw new Error(`Football provider returned HTTP ${response.status}.`);
  }
  const payloads = await Promise.all(responses.map(response => response.json()));
  payloads.forEach((payload, index) => {
    const providerErrors = payload?.errors;
    const hasErrors = Array.isArray(providerErrors)
      ? providerErrors.length > 0
      : providerErrors && typeof providerErrors === "object" &&
        Object.keys(providerErrors).length > 0;
    if (hasErrors) {
      const quotaError = Object.values(providerErrors || {})
        .some(value => /request limit for the day/i.test(String(value)));
      logger.error("API-Football returned errors.", {
        scope: window.dates.join(","),
        errors: providerErrors
      });
      if (quotaError) {
        const error = new Error("API-Football daily request limit reached.");
        error.code = "provider-quota";
        throw error;
      }
    }
  });
  const fixtures = payloads.flatMap(payload => Array.isArray(payload.response) ? payload.response : []);
  return [...new Map(fixtures.map(item => [item?.fixture?.id, cleanFootballFixture(item)])
    .filter(([, item]) => item && window.dates.includes(String(item.date).slice(0, 10)))).values()]
    .sort((left, right) =>
      footballLeaguePriority(left.league?.name) - footballLeaguePriority(right.league?.name) ||
      String(left.date).localeCompare(String(right.date)));
}

function cleanTheSportsDbFixture(event, date = lagosFootballDate()) {
  const status = String(event?.strStatus || "").trim();
  const short = /finished|FT/i.test(status) ? "FT"
    : /live|1H|2H|HT|halftime/i.test(status) ? "LIVE"
      : "NS";
  const id = Number(event?.idEvent);
  if (!Number.isSafeInteger(id) || !event?.strHomeTeam || !event?.strAwayTeam) return null;
  return {
    id,
    date: normalizeFootballTimestamp(String(event?.strTimestamp ||
      `${event?.dateEvent || date}T${event?.strTime || "00:00:00"}`)
      .replace(" ", "T")),
    status: {
      short,
      long: status || (short === "FT" ? "Match Finished" : "Not Started"),
      elapsed: null,
      extra: null
    },
    league: {
      name: String(event?.strLeague || "Football"),
      country: String(event?.strCountry || ""),
      logo: String(event?.strLeagueBadge || "")
    },
    venue: { name: String(event?.strVenue || "") },
    teams: {
      home: {
        id: Number(event?.idHomeTeam) || 0,
        name: String(event.strHomeTeam),
        logo: String(event?.strHomeTeamBadge || "")
      },
      away: {
        id: Number(event?.idAwayTeam) || 0,
        name: String(event.strAwayTeam),
        logo: String(event?.strAwayTeamBadge || "")
      }
    },
    goals: {
      home: /^\d+$/.test(String(event?.intHomeScore ?? ""))
        ? Number(event.intHomeScore)
        : null,
      away: /^\d+$/.test(String(event?.intAwayScore ?? ""))
        ? Number(event.intAwayScore)
        : null
    }
  };
}

async function fetchTheSportsDbFixtures(date = lagosFootballDate(), includeLeagueFeeds = true) {
  const leagueIds = [4328, 4335, 4480, 4332, 4331, 4334];
  const urls = [
    `https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=${date}&s=Soccer`,
    ...(includeLeagueFeeds ? leagueIds.map(id =>
      `https://www.thesportsdb.com/api/v1/json/123/eventsnextleague.php?id=${id}`)
      : [])
  ];
  const results = await Promise.allSettled(urls.map(async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`TheSportsDB returned HTTP ${response.status}.`);
    return response.json();
  }));
  results.forEach(result => {
    if (result.status === "rejected") {
      logger.warn("TheSportsDB football feed failed.", { message: result.reason?.message });
    }
  });
  return results.flatMap(result =>
    result.status === "fulfilled" && Array.isArray(result.value?.events)
      ? result.value.events.map(event => cleanTheSportsDbFixture(event, date)).filter(Boolean)
      : []);
}

function cleanEspnFixture(event, league) {
  const competition = event?.competitions?.[0];
  const competitors = Array.isArray(competition?.competitors)
    ? competition.competitors
    : [];
  const home = competitors.find(team => team?.homeAway === "home");
  const away = competitors.find(team => team?.homeAway === "away");
  const id = Number(event?.id);
  if (!Number.isSafeInteger(id) || !home?.team?.displayName || !away?.team?.displayName) {
    return null;
  }
  const state = String(competition?.status?.type?.state || "");
  const statusType = competition?.status?.type || {};
  const clock = Number.parseFloat(statusType?.shortDetail);
  const elapsed = Number.isFinite(clock) ? Math.round(clock)
    : Number.isFinite(Number(competition?.status?.displayClock))
      ? Math.round(Number(competition.status.displayClock)) : null;
  const statusText = String(statusType?.shortDetail || statusType?.description || "");
  const short = state === "post" ? "FT"
    : state === "in"
      ? /half|HT/i.test(statusText) ? "HT"
        : /second|2H/i.test(statusText) || elapsed > 45 ? "2H" : "1H"
      : "NS";
  return {
    id,
    espnEventId: id,
    espnLeagueCode: league.code,
    date: normalizeFootballTimestamp(event?.date),
    status: {
      short,
      long: String(competition?.status?.type?.description ||
        (short === "FT" ? "Full Time" : short === "LIVE" ? "Live" : "Scheduled")),
      elapsed,
      extra: Number.isInteger(competition?.status?.type?.extra)
        ? competition.status.type.extra : null
    },
    league: {
      name: league.name,
      country: league.country,
      logo: String(event?.leagues?.[0]?.logo || "")
    },
    venue: { name: String(competition?.venue?.fullName || "") },
    teams: {
      home: {
        id: Number(home.team?.id) || 0,
        name: String(home.team.displayName),
        logo: String(home.team?.logo || "")
      },
      away: {
        id: Number(away.team?.id) || 0,
        name: String(away.team.displayName),
        logo: String(away.team?.logo || "")
      }
    },
    goals: {
      home: /^\d+$/.test(String(home?.score ?? "")) ? Number(home.score) : null,
      away: /^\d+$/.test(String(away?.score ?? "")) ? Number(away.score) : null
    }
  };
}

async function fetchEspnFixtures(today = lagosFootballDate(),
    tomorrow = lagosFootballDate(new Date(Date.now() + 24 * 60 * 60 * 1000)),
    allDates = []) {
  const leagues = [
    { code: "eng.1", name: "English Premier League", country: "England" },
    { code: "eng.2", name: "English Championship", country: "England" },
    { code: "eng.3", name: "English League One", country: "England" },
    { code: "eng.4", name: "English League Two", country: "England" },
    { code: "eng.fa", name: "English FA Cup", country: "England" },
    { code: "eng.league_cup", name: "English League Cup", country: "England" },
    { code: "eng.w.1", name: "English Women's Super League", country: "England" },
    { code: "esp.1", name: "La Liga", country: "Spain" },
    { code: "uefa.champions", name: "UEFA Champions League", country: "Europe" },
    { code: "ita.1", name: "Serie A", country: "Italy" },
    { code: "ger.1", name: "Bundesliga", country: "Germany" },
    { code: "fra.1", name: "Ligue 1", country: "France" },
    { code: "afc.champions", name: "AFC Champions League", country: "Asia" },
    { code: "fifa.world", name: "FIFA World Football", country: "International" }
  ];
  const requestedDates = [...new Set([today, tomorrow, ...allDates])].sort();
  const dates = requestedDates.length > 1
    ? `${requestedDates[0].replaceAll("-", "")}-${requestedDates.at(-1).replaceAll("-", "")}`
    : requestedDates[0].replaceAll("-", "");
  const results = await Promise.allSettled(leagues.map(async league => {
    const url = "https://site.api.espn.com/apis/site/v2/sports/soccer/" +
      `${league.code}/scoreboard?dates=${dates}&limit=1000`;
    const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`ESPN ${league.code} returned HTTP ${response.status}.`);
    const payload = await response.json();
    return (Array.isArray(payload?.events) ? payload.events : [])
      .map(event => cleanEspnFixture(event, league))
      .filter(Boolean);
  }));
  results.forEach(result => {
    if (result.status === "rejected") {
      logger.warn("ESPN football feed failed.", { message: result.reason?.message });
    }
  });
  return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

function normalizeFootballName(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function hasStaleKickoffMatch(matches, nowMs = Date.now()) {
  return (matches || []).some(match => {
    if (match?.status?.short !== "NS") return false;
    const kickoffMs = Date.parse(normalizeFootballTimestamp(match?.date));
    return Number.isFinite(kickoffMs) && kickoffMs <= nowMs &&
      kickoffMs >= nowMs - 3 * 60 * 60 * 1000;
  });
}

function footballLeaguePriority(name) {
  const text = String(name || "").toLowerCase();
  if (/champions league/.test(text)) return 0;
  if (/premier league/.test(text)) return 10;
  if (/championship|league one|league two|fa cup|league cup|carabao|women.*super league|wsl/.test(text))
    return 20;
  if (/la liga/.test(text)) return 30;
  if (/serie a/.test(text)) return 40;
  if (/bundesliga/.test(text)) return 50;
  if (/ligue 1/.test(text)) return 60;
  return 100;
}

function mergeFootballFixtures(fixtures, dates) {
  const unique = new Map();
  fixtures.forEach(match => {
    if (!match) return;
    const kickoff = new Date(normalizeFootballTimestamp(match.date));
    if (Number.isNaN(kickoff.getTime())) return;
    const date = lagosFootballDate(kickoff);
    if (dates && !dates.has(date)) return;
    const key = [
      date,
      normalizeFootballName(match.teams?.home?.name),
      normalizeFootballName(match.teams?.away?.name)
    ].join("|");
    const current = unique.get(key);
    const preferIncoming = !current ||
      current.status?.short === "NS" && match.status?.short !== "NS" ||
      !current.teams?.home?.logo && match.teams?.home?.logo;
    if (current && match.espnEventId && !current.espnEventId) {
      unique.set(key, {
        ...current,
        espnEventId: match.espnEventId,
        espnLeagueCode: match.espnLeagueCode,
        status: match.status,
        goals: match.goals
      });
    } else if (preferIncoming) {
      unique.set(key, match);
    }
  });
  return [...unique.values()].sort((left, right) =>
    footballLeaguePriority(left.league?.name) - footballLeaguePriority(right.league?.name) ||
    String(left.date).localeCompare(String(right.date)));
}

async function fetchPublicFootballFixtures(today = lagosFootballDate()) {
  const reference = /^\d{4}-\d{2}-\d{2}$/.test(today)
    ? new Date(`${today}T12:00:00Z`) : new Date();
  const window = footballDateWindow(reference);
  const dates = window.dates;
  const results = await Promise.all([
    ...dates.map((date, index) => fetchTheSportsDbFixtures(date, index === 0)),
    fetchEspnFixtures(dates[0], dates.at(-1), dates)
  ]);
  return mergeFootballFixtures(results.flat(), new Set(dates));
}

function cleanEspnEvent(event) {
  const clock = event?.clock?.displayValue ?? event?.clock?.value ?? event?.time?.displayValue;
  const time = Number.parseInt(String(clock || ""), 10);
  const text = String(event?.text || event?.description || event?.type?.text || "").trim();
  const type = String(event?.type?.text || event?.type?.description ||
    event?.eventType || text || "")
    .trim();
  return {
    time: Number.isFinite(time) ? time : null,
    extra: null,
    type,
    detail: text,
    team: String(event?.team?.displayName || event?.team?.name || ""),
    player: String(event?.participant?.athlete?.displayName ||
      event?.participant?.displayName || event?.athlete?.displayName || ""),
    assist: String(event?.assist?.displayName || "")
  };
}

async function fetchEspnMatchSummary(fixture) {
  const eventId = Number(fixture?.espnEventId);
  const leagueCode = String(fixture?.espnLeagueCode || "");
  if (!Number.isSafeInteger(eventId) || !/^[A-Za-z0-9.]+$/.test(leagueCode)) return null;
  const url = "https://site.api.espn.com/apis/site/v2/sports/soccer/" +
    `${leagueCode}/summary?event=${eventId}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`ESPN summary returned HTTP ${response.status}.`);
  const payload = await response.json();
  const candidateEvents = [
    payload?.keyEvents,
    payload?.scoringPlays,
    payload?.plays,
    payload?.commentary?.items,
    payload?.commentary
  ].find(Array.isArray) || [];
  const events = candidateEvents.slice(-100).map(cleanEspnEvent)
    .filter(event => event.type || event.detail);
  const teams = Array.isArray(payload?.boxscore?.teams) ? payload.boxscore.teams : [];
  const statistics = teams.map(team => ({
    team: String(team?.team?.displayName || team?.team?.name || ""),
    values: (Array.isArray(team?.statistics) ? team.statistics : []).map(stat => ({
      type: String(stat?.name || stat?.label || ""),
      value: stat?.displayValue ?? stat?.value ?? null
    }))
  }));
  return { events, statistics, lineups: [] };
}

function containsPhoneNumber(value) {
  if (typeof value !== "string") return false;
  const normalized = value
    .normalize("NFKC")
    .replace(/[０-９]/g, digit => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/(?:zero|oh|o)/gi, match => match.toLowerCase().startsWith("o") ? "0" : "0")
    .toLowerCase()
    .replace(/[^0-9+]/g, "");
  return /(?:\+?234[0-9]{10}|0[789][01][0-9]{8}|[0-9]{10,15})/.test(normalized);
}

function assertNoPhoneNumbers(data, fields) {
  const field = fields.find(name => containsPhoneNumber(data[name]));
  if (field) {
    throw new HttpsError(
      "invalid-argument",
      "Phone numbers and off-platform contact details cannot appear in product listings."
    );
  }
}

async function recordPostingViolation(auth, source, productId = null) {
  const sanctionRef = db.collection("accountSanctions").doc(auth.uid);
  const nowMs = Date.now();
  const violationRef = db.collection("moderationViolations").doc();
  const result = await db.runTransaction(async transaction => {
    const sanctionSnapshot = await transaction.get(sanctionRef);
    const current = sanctionSnapshot.data() || {};
    const warningCount = Number.isSafeInteger(current.warningCount) ? current.warningCount + 1 : 1;
    const existingUntilMs = timestampMillis(current.restrictedUntil);
    const restrictedUntil = new Date(Math.max(existingUntilMs, nowMs) + FIRST_SANCTION_DURATION_MS);
    transaction.set(sanctionRef, {
      warningCount,
      restrictedUntil,
      ownerReviewRequired: warningCount >= 3,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(violationRef, {
      uid: auth.uid,
      source,
      productId,
      warningNumber: warningCount,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(db.collection("adminSecurityAudit").doc(), {
      action: "phone-number-posting-violation",
      actorUid: auth.uid,
      targetUid: auth.uid,
      warningNumber: warningCount,
      source,
      productId,
      createdAt: FieldValue.serverTimestamp()
    });
    return { warningCount, restrictedUntilMs: restrictedUntil.getTime() };
  });
  return result;
}

async function assertCanPublish(auth) {
  const snapshot = await db.collection("accountSanctions").doc(auth.uid).get();
  if (!snapshot.exists) return;
  const sanction = snapshot.data();
  const restrictedUntilMs = timestampMillis(sanction.restrictedUntil);
  if (sanction.ownerReviewRequired === true) {
    throw new HttpsError(
      "permission-denied",
      "Your account is awaiting owner review after repeated contact-sharing violations."
    );
  }
  if (restrictedUntilMs > Date.now()) {
    throw new HttpsError(
      "permission-denied",
      `Product posting is restricted until ${new Date(restrictedUntilMs).toISOString()}.`
    );
  }
}

function requireVerifiedUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to use this marketplace feature.");
  }
  const token = request.auth.token;
  const provider = token.firebase?.sign_in_provider;
  if (provider !== "phone" && token.email_verified !== true) {
    throw new HttpsError("permission-denied", "Verify your account before using the reaction store.");
  }
  return request.auth;
}

const goldenAiLimits = new Map();
exports.askGoldenAi = onCall(
  { secrets: [GEMINI_API_KEY], serviceAccount: GOLDEN_AI_SERVICE_ACCOUNT,
    maxInstances: 2, concurrency: 20, timeoutSeconds: 40 },
  async request => {
    const auth = requireVerifiedUser(request);
    if (!request.data || Object.keys(request.data).some(key => key !== "prompt")) {
      throw new HttpsError("invalid-argument", "Send only a question.");
    }
    const now = Date.now();
    for (const [key, value] of goldenAiLimits) {
      if (value.expiresAt <= now) goldenAiLimits.delete(key);
    }
    const key = crypto.createHash("sha256").update(auth.uid).digest("hex");
    const current = goldenAiLimits.get(key);
    if (current && current.count >= 8) {
      throw new HttpsError("resource-exhausted", "Too many questions. Please wait a minute and try again.");
    }
    if (!current && goldenAiLimits.size >= 2000) {
      throw new HttpsError("resource-exhausted", "The assistant is busy. Please try again shortly.");
    }
    goldenAiLimits.set(key, current
      ? { ...current, count: current.count + 1 }
      : { count: 1, expiresAt: now + 60000 });
    try {
      const result = await answerGoldenAi({ prompt: request.data.prompt,
        projectId: process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT,
        apiKey: GEMINI_API_KEY.value(),
        payoutsEnabled: process.env.GCLOUD_PROJECT === "golden-eagle-marketplace" &&
          process.env.ESCROW_LIVE_PAYOUTS_ENABLED === "true" });
      if (result.error) throw new HttpsError(result.error, result.message);
      return result;
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("Golden AI assistant request failed.");
      throw new HttpsError("unavailable", "The assistant is temporarily unavailable. Please try again.");
    }
  }
);

function requireQuizAdmin(request) {
  const auth = requireVerifiedUser(request);
  if (!isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "Quiz administrator access is required.");
  }
  return auth;
}

exports.getFootballMatches = onCall(async request => {
  const requestedFixtureId = request.data?.fixtureId;
  if (requestedFixtureId !== undefined && requestedFixtureId !== null) {
    const detailNowMs = Date.now();
    const fixtureId = Number(requestedFixtureId);
    if (!Number.isSafeInteger(fixtureId) || fixtureId < 1) {
      throw new HttpsError("invalid-argument", "Choose a valid fixture.");
    }
    const detailCacheRef = db.collection("football_cache").doc(`fixture_${fixtureId}`);
    const detailCache = await detailCacheRef.get();
    const detailCachedData = detailCache.data() || {};
    const cachedStatus = String(detailCachedData.fixture?.status?.short || "");
    const cachedIsLive = ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"]
      .includes(cachedStatus);
    const detailCachedAtMs = Number(detailCachedData.fetchedAtMs || 0);
    const detailTtlMs = cachedIsLive ? 60 * 1000 : 15 * 60 * 1000;
    if (detailCache.exists && detailCachedAtMs > 0 &&
        detailCachedAtMs + detailTtlMs > detailNowMs) {
      return { ...detailCachedData, cached: true, stale: false };
    }
    const listCache = await db.collection("football_cache").doc("matches").get();
    const listData = listCache.data() || {};
    const listFixture = Array.isArray(listData.matches)
      ? listData.matches.find(match => Number(match.id) === fixtureId)
      : null;
    const quotaBackoffActive = Number(listData.quotaBackoffUntilMs || 0) > detailNowMs;
    const apiKey = typeof process.env.FOOTBALL_API_KEY === "string"
      ? process.env.FOOTBALL_API_KEY.trim()
      : "";
    let detail = {
      fixtureId,
      fixture: listFixture || detailCachedData.fixture || null,
      events: [],
      statistics: [],
      lineups: [],
      fallback: !listFixture,
      providerError: ""
    };
    if (apiKey && !quotaBackoffActive) {
      const paths = [
        `/fixtures?id=${fixtureId}`,
        `/fixtures/events?fixture=${fixtureId}`,
        `/fixtures/statistics?fixture=${fixtureId}`,
        `/fixtures/lineups?fixture=${fixtureId}`
      ];
      const responses = await Promise.allSettled(paths.map(async path => {
        const response = await fetch(`https://v3.football.api-sports.io${path}`, {
          headers: { "x-apisports-key": apiKey },
          signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) {
          throw new Error(`Football details returned HTTP ${response.status}.`);
        }
        return response.json();
      }));
      const [fixtureResult, eventsResult, statisticsResult, lineupsResult] = responses;
      const providerFixture = fixtureResult.status === "fulfilled"
        ? cleanFootballFixture(fixtureResult.value.response?.[0])
        : null;
      if (providerFixture) {
        detail.fixture = providerFixture;
        const rawFixture = fixtureResult.value.response?.[0];
        detail.fixture.referee = String(rawFixture?.fixture?.referee || "");
        detail.fallback = false;
      }
      if (eventsResult.status === "fulfilled") {
        detail.events = (Array.isArray(eventsResult.value.response)
          ? eventsResult.value.response : []).slice(0, 100).map(event => ({
          time: event.time?.elapsed ?? null,
          extra: event.time?.extra ?? null,
          type: String(event.type || ""),
          detail: String(event.detail || ""),
          team: String(event.team?.name || ""),
          player: String(event.player?.name || ""),
          assist: String(event.assist?.name || "")
        }));
      }
      if (statisticsResult.status === "fulfilled") {
        detail.statistics = (Array.isArray(statisticsResult.value.response)
          ? statisticsResult.value.response : []).map(team => ({
          team: String(team.team?.name || ""),
          teamId: Number(team.team?.id) || 0,
          values: (team.statistics || []).map(stat => ({
            type: String(stat.type || ""),
            value: typeof stat.value === "number" || typeof stat.value === "string"
              ? stat.value : null
          }))
        }));
      }
      if (lineupsResult.status === "fulfilled") {
        detail.lineups = (Array.isArray(lineupsResult.value.response)
          ? lineupsResult.value.response : []).map(team => ({
          team: String(team.team?.name || ""),
          teamId: Number(team.team?.id) || 0,
          formation: String(team.formation || ""),
          startXI: (team.startXI || []).map(row => ({
            name: String(row.player?.name || ""),
            number: Number(row.player?.number) || null,
            position: String(row.player?.pos || "")
          })),
          substitutes: (team.substitutes || []).map(row => ({
            name: String(row.player?.name || ""),
            number: Number(row.player?.number) || null,
            position: String(row.player?.pos || "")
          }))
        }));
      }
      const failedDetailRequests = responses.filter(result => result.status === "rejected");
      if (failedDetailRequests.length) {
        detail.providerError = failedDetailRequests.map(result => result.reason?.message)
          .filter(Boolean).join(" ");
        logger.warn("Football selected fixture detail was partially unavailable.", {
          fixtureId,
          message: detail.providerError
        });
      }
    } else {
      detail.providerError = quotaBackoffActive
        ? String(listData.providerError || "Football provider quota backoff is active.")
        : "Football provider is not configured.";
    }
    if (!detail.fixture && detailCache.exists) {
      return { ...detailCachedData, cached: true, stale: true };
    }
    if (!detail.events.length && detail.fixture && detail.fixture.espnEventId) {
      try {
        const summary = await fetchEspnMatchSummary(detail.fixture);
        if (summary) {
          detail.events = summary.events;
          detail.statistics = detail.statistics.length
            ? detail.statistics : summary.statistics;
          detail.lineups = detail.lineups.length ? detail.lineups : summary.lineups;
        }
      } catch (error) {
        logger.warn("Football selected fixture summary fallback failed.", {
          fixtureId, message: error.message
        });
      }
    }
    const isLive = ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"]
      .includes(detail.fixture?.status?.short);
    const fetchedAtMs = Date.now();
    const payload = {
      ...detail,
      eventsAvailable: detail.events.length > 0,
      statisticsAvailable: detail.statistics.length > 0,
      lineupsAvailable: detail.lineups.length > 0,
      scorePresent: (Number(detail.fixture?.goals?.home) || 0) +
        (Number(detail.fixture?.goals?.away) || 0) > 0,
      fetchedAtMs,
      expiresAtMs: fetchedAtMs + (isLive ? 60 * 1000 : 15 * 60 * 1000),
      updatedAt: FieldValue.serverTimestamp()
    };
    await detailCacheRef.set(payload);
    return { ...payload, cached: false, stale: false };
  }
  const now = Date.now();
  const today = lagosFootballDate();
  const cacheRef = db.collection("football_cache").doc("matches");
  const cached = await cacheRef.get();
  const cachedData = cached.data() || {};
  const cachedMatches = cached.exists && Array.isArray(cached.data().matches)
    ? cached.data().matches
    : [];
  const cachedQuotaError = cached.exists &&
    /daily request limit/i.test(String(cachedData.providerError || ""));
  const legacyQuotaCache = cachedQuotaError && !cachedData.quotaBackoffDate &&
    lagosFootballDate(new Date(Number(cachedData.fetchedAtMs) || 0)) === today;
  const staleQuotaMarker = cachedQuotaError && Boolean(cachedData.quotaBackoffDate) &&
    cachedData.quotaBackoffDate !== today;
  const quotaBackoffActive = (cachedQuotaError || Boolean(cachedData.quotaBackoffUntilMs)) &&
    cachedData.quotaBackoffDate === today &&
    Number(cachedData.quotaBackoffUntilMs || 0) > now;
  const staleKickoff = hasStaleKickoffMatch(cachedMatches, now);
  const cachedHasActiveMatches = cachedMatches.some(match =>
    ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"].includes(match.status?.short)
  );
  const cachedActiveRefreshDue = cachedHasActiveMatches &&
    Number(cachedData.fetchedAtMs || 0) <= now - 30 * 1000;
  if (cachedMatches.length > 0 && Number.isSafeInteger(cached.data().expiresAtMs) &&
      cached.data().expiresAtMs > now && !legacyQuotaCache && !staleQuotaMarker &&
      !staleKickoff && !cachedActiveRefreshDue) {
    return {
      matches: cached.data().matches,
      cached: true,
      fallback: cached.data().fallback === true,
      providerError: typeof cached.data().providerError === "string"
        ? cached.data().providerError
        : "",
      fetchedAtMs: cached.data().fetchedAtMs || 0
    };
  }
  const apiKey = typeof process.env.FOOTBALL_API_KEY === "string"
    ? process.env.FOOTBALL_API_KEY.trim()
    : "";
  let matches = fallbackFootballMatches();
  let fallback = true;
  let providerError = "";
  let provider = "fallback";
  let quotaBackoffDate = "";
  let quotaBackoffUntilMs = 0;
  if (quotaBackoffActive) {
    providerError = String(cachedData.providerError || "API-Football daily request limit reached.");
    quotaBackoffDate = cachedData.quotaBackoffDate;
    quotaBackoffUntilMs = Number(cachedData.quotaBackoffUntilMs);
  }
  const tryTheSportsDb = async () => {
    try {
      const secondaryMatches = await fetchPublicFootballFixtures(today);
      if (secondaryMatches.length > 0) {
        matches = secondaryMatches;
        fallback = false;
        provider = "public-football-feeds";
        return true;
      }
      logger.warn("Public football feeds returned no supported fixtures.", { date: today });
    } catch (error) {
      logger.error("Public football fallback failed.", { message: error.message });
    }
    return false;
  };
  if (quotaBackoffActive || legacyQuotaCache) {
    providerError = String(cachedData.providerError || "API-Football daily request limit reached.");
    quotaBackoffDate = today;
    quotaBackoffUntilMs = Number(cachedData.quotaBackoffUntilMs) > now
      ? Number(cachedData.quotaBackoffUntilMs)
      : footballQuotaResetMs(now);
    await tryTheSportsDb();
  } else if (apiKey) {
    try {
      const providerMatches = await fetchFootballFixtures(apiKey);
      if (providerMatches.length === 0) {
        logger.warn("API-Football returned no fixtures for live, today, or tomorrow.");
        await tryTheSportsDb();
      } else {
        matches = providerMatches;
        fallback = false;
        provider = "api-football";
      }
    } catch (error) {
      logger.error("Football score refresh failed; serving cached or fallback data.", {
        message: error.message
      });
      if (cachedMatches.length > 0) {
        matches = cachedMatches;
        fallback = cached.data().fallback === true;
      }
      if (error.code === "provider-quota") {
        providerError = error.message;
        quotaBackoffDate = today;
        quotaBackoffUntilMs = footballQuotaResetMs(now);
        await tryTheSportsDb();
      }
    }
  } else {
    await tryTheSportsDb();
  }
  if (fallback && cachedMatches.length > 0 && provider !== "public-football-feeds") {
    matches = cachedMatches;
    fallback = cachedData.fallback === true;
    provider = String(cachedData.provider || "cache");
  }
  if (matches.length === 0) {
    matches = fallbackFootballMatches();
    fallback = true;
    provider = "fallback";
  }
  if (apiKey && !quotaBackoffActive && provider === "api-football") {
    const activeMatches = matches.filter(match =>
      ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"].includes(match.status?.short) &&
      Number.isSafeInteger(Number(match.id))
    );
    const eventResponses = await Promise.allSettled(activeMatches.map(async match => {
      const response = await fetch(
        `https://v3.football.api-sports.io/fixtures/events?fixture=${encodeURIComponent(match.id)}`,
        { headers: { "x-apisports-key": apiKey }, signal: AbortSignal.timeout(12000) }
      );
      if (!response.ok) throw new Error(`Football events returned HTTP ${response.status}.`);
      const payload = await response.json();
      return {
        fixtureId: Number(match.id),
        events: (Array.isArray(payload.response) ? payload.response : [])
          .slice(0, 100).map(event => ({
            time: event.time?.elapsed ?? null,
            extra: event.time?.extra ?? null,
            type: String(event.type || ""),
            detail: String(event.detail || ""),
            team: String(event.team?.name || ""),
            player: String(event.player?.name || ""),
            assist: String(event.assist?.name || "")
          }))
      };
    }));
    const eventsByFixture = new Map(eventResponses
      .filter(result => result.status === "fulfilled")
      .map(result => [result.value.fixtureId, result.value.events]));
    matches = matches.map(match => {
      const events = eventsByFixture.get(Number(match.id));
      return events ? { ...match, events, eventsAvailable: true } : match;
    });
    eventResponses.filter(result => result.status === "rejected")
      .forEach(result => logger.warn("Football active events refresh failed.", {
        message: result.reason?.message
      }));
  }
  const fetchedAtMs = now;
  const hasLiveMatches = matches.some(match =>
    ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"].includes(match.status?.short)
  );
  const listCacheMs = hasLiveMatches
    ? FOOTBALL_LIST_LIVE_CACHE_MS
    : FOOTBALL_LIST_CACHE_MS;
  await cacheRef.set({
    matches,
    fallback,
    providerError,
    provider,
    quotaBackoffDate,
    quotaBackoffUntilMs,
    fetchedAtMs,
    expiresAtMs: fetchedAtMs + listCacheMs,
    updatedAt: FieldValue.serverTimestamp()
  });
  return {
    matches, cached: false, fallback, providerError, provider, fetchedAtMs
  };
});

exports.deleteFootballHighlight = onCall(async request => {
  const auth = requireQuizAdmin(request);
  const highlightId = request.data?.highlightId;
  if (typeof highlightId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(highlightId)) {
    throw new HttpsError("invalid-argument", "Choose a valid football highlight.");
  }
  await db.collection("football_highlights").doc(highlightId).delete();
  await db.collection("adminSecurityAudit").doc().create({
    action: "delete-football-highlight",
    actorUid: auth.uid,
    targetUid: highlightId,
    createdAt: FieldValue.serverTimestamp()
  });
  return { deleted: true };
});

exports.findFootballHighlight = onCall(
  { timeoutSeconds: 30 },
  async request => {
    const fixtureIdNumber = Number(request.data?.fixtureId);
    if (!Number.isSafeInteger(fixtureIdNumber) || fixtureIdNumber < 1) {
      throw new HttpsError("invalid-argument", "Choose a valid fixture.");
    }
    const listCache = await db.collection("football_cache").doc("matches").get();
    const fixture = Array.isArray(listCache.data()?.matches)
      ? listCache.data().matches.find(match =>
        Number(match.id) === fixtureIdNumber)
      : null;
    if (!fixture) {
      throw new HttpsError("invalid-argument", "Choose a fixture from the current match list.");
    }
    const fixtureId = String(fixtureIdNumber);
    const homeTeam = String(fixture.teams?.home?.name || "").trim().slice(0, 100);
    const awayTeam = String(fixture.teams?.away?.name || "").trim().slice(0, 100);
    const leagueName = String(fixture.league?.name || "").trim().slice(0, 140);
    const status = String(fixture.status?.short || "").trim().toUpperCase();
    if (!leagueName || !homeTeam || !awayTeam) {
      throw new HttpsError("failed-precondition", "Fixture highlight details are unavailable.");
    }
    const normalizedKey = `${fixtureId || "league"}|${homeTeam}|${awayTeam}|${leagueName}`
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}|]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 360);
    const cacheId = crypto.createHash("sha256").update(normalizedKey).digest("hex");
    const cacheRef = db.collection("football_highlight_cache").doc(cacheId);
    const cached = await cacheRef.get();
    const cachedData = cached.data();
    const nowMs = Date.now();
    if (cached.exists && Number(cachedData.expiresAtMs || 0) > nowMs) {
      return {
        video: cachedData.video || null,
        source: cachedData.source || "youtube-cache",
        query: cachedData.query || "",
        cached: true,
        available: Boolean(cachedData.video?.videoId),
        message: cachedData.message || ""
      };
    }
    const apiKey = typeof process.env.YOUTUBE_API_KEY === "string"
      ? process.env.YOUTUBE_API_KEY.trim()
      : "";
    if (!apiKey) {
      return {
        video: null, source: "unconfigured", query: "", cached: false,
        available: false, message: "Official video lookup is not configured yet."
      };
    }
    const matchStarted = !["NS", "TBD", "PST"].includes(status);
    const searches = matchStarted
      ? [`${homeTeam} vs ${awayTeam} official highlights`, `${leagueName} highlights`]
      : [`${leagueName} highlights`];
    let video = null;
    let matchedQuery = "";
    let providerMessage = "";
    for (const query of searches) {
      const url = new URL("https://www.googleapis.com/youtube/v3/search");
      url.search = new URLSearchParams({
        part: "snippet",
        type: "video",
        videoEmbeddable: "true",
        maxResults: "3",
        q: query,
        key: apiKey
      }).toString();
      const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const reason = String(payload?.error?.errors?.[0]?.reason || "");
        if (response.status === 403 && /quota/i.test(reason)) {
          providerMessage = "Official video quota is currently unavailable. Please try again later.";
        } else {
          providerMessage = "Official video is temporarily unavailable. Please try again later.";
        }
        logger.warn("YouTube football highlight search failed.", {
          status: response.status, reason
        });
        break;
      }
      const payload = await response.json();
      const item = (Array.isArray(payload.items) ? payload.items : []).find(result =>
        /^[A-Za-z0-9_-]{11}$/.test(String(result.id?.videoId || ""))
      );
      if (item) {
        video = {
          videoId: String(item.id.videoId),
          title: String(item.snippet?.title || query),
          channelTitle: String(item.snippet?.channelTitle || ""),
          thumbnail: String(item.snippet?.thumbnails?.high?.url ||
            item.snippet?.thumbnails?.medium?.url ||
            item.snippet?.thumbnails?.default?.url || "")
        };
        matchedQuery = query;
        break;
      }
    }
    if (!video && !providerMessage) {
      providerMessage = "No official or embeddable highlight video is available yet.";
    }
    const payload = {
      normalizedKey,
      fixtureId,
      homeTeam,
      awayTeam,
      leagueName,
      status,
      video,
      source: video ? "youtube" : "youtube-unavailable",
      query: matchedQuery,
      message: providerMessage,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + 6 * 60 * 60 * 1000,
      updatedAt: FieldValue.serverTimestamp()
    };
    await cacheRef.set(payload);
    return {
      video, source: payload.source, query: matchedQuery, cached: false,
      available: Boolean(video), message: providerMessage
    };
  }
);

exports.getMatchLiveDetails = onCall(async request => {
  const fixtureId = Number(request.data?.fixtureId);
  if (!Number.isSafeInteger(fixtureId) || fixtureId < 1) {
    throw new HttpsError("invalid-argument", "Choose a valid fixture.");
  }
  const cacheRef = db.collection("football_cache").doc(`fixture_${fixtureId}`);
  const cache = await cacheRef.get();
  const nowMs = Date.now();
  const cachedFixture = cache.data()?.fixture;
  const cachedScore = (Number(cachedFixture?.goals?.home) || 0) +
    (Number(cachedFixture?.goals?.away) || 0);
  const needsEventRetry = cachedScore > 0 &&
    !cache.data()?.events?.length;
  if (cache.exists && cache.data().expiresAtMs > nowMs &&
      !hasStaleKickoffMatch([cachedFixture], nowMs) && !needsEventRetry) {
    return { ...cache.data(), cached: true };
  }
  const listCache = await db.collection("football_cache").doc("matches").get();
  const listFixture = listCache.exists && Array.isArray(listCache.data().matches)
    ? listCache.data().matches.find(match => Number(match.id) === fixtureId)
    : null;
  const quotaBackoffActive = listCache.exists &&
    Number(listCache.data().quotaBackoffUntilMs || 0) > nowMs;
  const apiKey = typeof process.env.FOOTBALL_API_KEY === "string"
    ? process.env.FOOTBALL_API_KEY.trim()
    : "";
  let details = {
    fixtureId, fixture: listFixture || null, events: [], statistics: [], lineups: [],
    fallback: !listFixture
  };
  if (apiKey && !quotaBackoffActive) {
    try {
      const base = "https://v3.football.api-sports.io";
      const paths = [
        `/fixtures?id=${fixtureId}`,
        `/fixtures/events?fixture=${fixtureId}`,
        `/fixtures/statistics?fixture=${fixtureId}`,
        `/fixtures/lineups?fixture=${fixtureId}`
      ];
      const responses = await Promise.all(paths.map(path => fetch(base + path, {
        headers: { "x-apisports-key": apiKey }, signal: AbortSignal.timeout(12000)
      })));
      if (responses.some(response => !response.ok)) throw new Error("Football details unavailable.");
      const [fixtureData, eventData, statsData, lineupData] =
        await Promise.all(responses.map(response => response.json()));
      details = {
        fixtureId,
        fixture: cleanFootballFixture(fixtureData.response?.[0]),
        events: (eventData.response || []).slice(0, 100).map(event => ({
          time: event.time?.elapsed ?? null,
          extra: event.time?.extra ?? null,
          type: String(event.type || ""),
          detail: String(event.detail || ""),
          team: String(event.team?.name || ""),
          player: String(event.player?.name || ""),
          assist: String(event.assist?.name || "")
        })),
        statistics: (statsData.response || []).map(team => ({
          team: String(team.team?.name || ""),
          values: (team.statistics || []).map(stat => ({
            type: String(stat.type || ""),
            value: typeof stat.value === "number" || typeof stat.value === "string" ? stat.value : null
          }))
        })),
        lineups: (lineupData.response || []).map(team => ({
          team: String(team.team?.name || ""),
          formation: String(team.formation || ""),
          startXI: (team.startXI || []).map(row => String(row.player?.name || "")),
          substitutes: (team.substitutes || []).map(row => String(row.player?.name || ""))
        })),
        fallback: false
      };
    } catch (error) {
      logger.error("Football detail refresh failed.", { fixtureId, message: error.message });
      if (cache.exists && !needsEventRetry) {
        return { ...cache.data(), cached: true, stale: true };
      }
    }
  }
  if (!details.fixture || details.fallback || hasStaleKickoffMatch([details.fixture], nowMs)) {
    try {
      const publicMatches = await fetchPublicFootballFixtures();
      const publicFixture = publicMatches.find(match =>
        Number(match.id) === fixtureId ||
        listFixture && normalizeFootballName(match.teams?.home?.name) ===
          normalizeFootballName(listFixture.teams?.home?.name) &&
          normalizeFootballName(match.teams?.away?.name) ===
          normalizeFootballName(listFixture.teams?.away?.name));
      if (publicFixture) {
        details = { ...details, fixture: publicFixture, fallback: false };
      }
    } catch (error) {
      logger.error("Public football detail refresh failed.", {
        fixtureId, message: error.message
      });
    }
  }
  if (!details.events.length && details.fixture) {
    if (apiKey && !quotaBackoffActive) {
      try {
        const response = await fetch(
          `https://v3.football.api-sports.io/fixtures/events?fixture=${fixtureId}`,
          { headers: { "x-apisports-key": apiKey }, signal: AbortSignal.timeout(12000) }
        );
        if (response.ok) {
          const eventPayload = await response.json();
          details.events = (eventPayload.response || []).slice(0, 100).map(event => ({
            time: event.time?.elapsed ?? null,
            extra: event.time?.extra ?? null,
            type: String(event.type || ""),
            detail: String(event.detail || ""),
            team: String(event.team?.name || ""),
            player: String(event.player?.name || ""),
            assist: String(event.assist?.name || "")
          }));
        }
      } catch (error) {
        logger.warn("Football event-only refresh failed.", {
          fixtureId, message: error.message
        });
      }
    }
  }
  if (!details.events.length && details.fixture) {
    try {
      const summary = await fetchEspnMatchSummary(details.fixture);
      if (summary) {
        details = {
          ...details,
          events: summary.events,
          statistics: details.statistics.length ? details.statistics : summary.statistics,
          lineups: details.lineups.length ? details.lineups : summary.lineups,
          fallback: false
        };
      }
    } catch (error) {
      logger.error("ESPN football timeline refresh failed.", {
        fixtureId, message: error.message
      });
    }
  }
  const isLive = details.fixture &&
    ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"].includes(details.fixture.status?.short);
  const detailCacheMs = isLive ? FOOTBALL_LIVE_DETAIL_CACHE_MS : FOOTBALL_DETAIL_CACHE_MS;
  const payload = {
    ...details,
    eventsAvailable: details.events.length > 0,
    scorePresent: (Number(details.fixture?.goals?.home) || 0) +
      (Number(details.fixture?.goals?.away) || 0) > 0,
    fetchedAtMs: Date.now(),
    expiresAtMs: Date.now() + detailCacheMs,
    updatedAt: FieldValue.serverTimestamp()
  };
  await cacheRef.set(payload);
  if (details.fixture?.status?.short === "FT") {
    await settleFootballChallenges(details.fixture);
  }
  return { ...payload, cached: false };
});

exports.castFootballPrediction = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const fixtureId = Number(request.data?.fixtureId);
  const choice = request.data?.choice;
  if (!Number.isSafeInteger(fixtureId) || fixtureId < 1 ||
      !["home", "draw", "away"].includes(choice)) {
    throw new HttpsError("invalid-argument", "Choose a valid match prediction.");
  }
  const cache = await db.collection("football_cache").doc(`fixture_${fixtureId}`).get();
  const fixture = cache.data()?.fixture;
  if (fixture && !["NS", "TBD", "PST"].includes(fixture.status?.short)) {
    throw new HttpsError("failed-precondition", "Predictions close when the match starts.");
  }
  const voteRef = db.collection("match_polls").doc(String(fixtureId))
    .collection("votes").doc(auth.uid);
  const existing = await voteRef.get();
  await voteRef.set({
    choice,
    createdAt: existing.data()?.createdAt || FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return { predicted: true, choice };
});

async function footballChallengeFixture(fixtureId) {
  const detail = await db.collection("football_cache").doc(`fixture_${fixtureId}`).get();
  if (detail.exists && Number(detail.data().fixture?.id) === fixtureId) {
    return detail.data().fixture;
  }
  const list = await db.collection("football_cache").doc("matches").get();
  return list.exists && Array.isArray(list.data().matches)
    ? list.data().matches.find(match => Number(match.id) === fixtureId) || null
    : null;
}

function validateFootballChallengeFixture(fixture) {
  if (!fixture || !FOOTBALL_ACTIVE_MATCH_STATUSES.has(fixture.status?.short)) {
    throw new HttpsError("failed-precondition",
      "Challenges are available only before or during a match.");
  }
}

function footballChallengeStake(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > FOOTBALL_CHALLENGE_MAX_POINTS) {
    throw new HttpsError("invalid-argument",
      `Stake between 1 and ${FOOTBALL_CHALLENGE_MAX_POINTS} Fan Points.`);
  }
  return value;
}

function footballChallengeChoice(value) {
  if (!FOOTBALL_CHALLENGE_CHOICES.has(value)) {
    throw new HttpsError("invalid-argument", "Choose Home Win, Draw, or Away Win.");
  }
  return value;
}

async function footballFanPointsProfile(uid) {
  const statsRef = db.collection("footballPredictionStats").doc(uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(statsRef);
    const data = snapshot.data() || {};
    const starterAlreadyClaimed = data.starterGrantClaimed === true ||
      data.starterPointsGranted === true;
    const points = Number.isSafeInteger(data.points) ? data.points : 0;
    if (starterAlreadyClaimed) {
      if (data.starterGrantClaimed === true && Number.isSafeInteger(data.points)) return;
      transaction.set(statsRef, {
        points,
        starterGrantClaimed: true,
        correct: Number.isSafeInteger(data.correct) ? data.correct : 0,
        streak: Number.isSafeInteger(data.streak) ? data.streak : 0,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return;
    }
    transaction.set(statsRef, {
      points: points + 100,
      starterGrantClaimed: true,
      starterPointsGranted: true,
      correct: Number.isSafeInteger(data.correct) ? data.correct : 0,
      streak: Number.isSafeInteger(data.streak) ? data.streak : 0,
      ...(!snapshot.exists ? { createdAt: FieldValue.serverTimestamp() } : {}),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
  return statsRef;
}

exports.getFootballFanPoints = onCall(async request => {
  try {
    const auth = requireVerifiedUser(request);
    const ref = await footballFanPointsProfile(auth.uid);
    const snapshot = await ref.get();
    const data = snapshot.data() || {};
    return {
      points: Number.isSafeInteger(data.points) ? data.points : 100,
      availableFanPoints: Number.isSafeInteger(data.points) ? data.points : 100,
      streak: Number.isSafeInteger(data.streak) ? data.streak : 0
    };
  } catch (error) {
    footballCallableError(error, "Loading football Fan Points");
  }
});

function footballCallableError(error, operation) {
  if (error instanceof HttpsError) throw error;
  logger.error(`${operation} failed.`, { message: error?.message, code: error?.code });
  throw new HttpsError("internal",
    "Football Fan Challenges are temporarily unavailable. Please try again.");
}

exports.createFootballChallenge = onCall(async request => {
  try {
    const auth = requireVerifiedUser(request);
    const fixtureId = Number(request.data?.fixtureId);
    if (!Number.isSafeInteger(fixtureId) || fixtureId < 1) {
      throw new HttpsError("invalid-argument", "Choose a valid match.");
    }
    const choice = footballChallengeChoice(request.data?.choice);
    const stake = footballChallengeStake(request.data?.stake);
    const requestedId = request.data?.challengeId;
    if (typeof requestedId !== "string" ||
        !/^[A-Za-z0-9_-]{10,128}$/.test(requestedId)) {
      throw new HttpsError("invalid-argument", "A valid challenge ID is required.");
    }
    const [fixture, profileSnapshot] = await Promise.all([
      footballChallengeFixture(fixtureId),
      db.collection("users").doc(auth.uid).get()
    ]);
    const displayName = String(profileSnapshot.data()?.name ||
      request.auth?.token?.name || auth.token?.email || "Fan").trim().slice(0, 120);
    const challengeRef = db.collection("footballChallenges").doc(requestedId);
    const transactionResult = await db.runTransaction(async transaction => {
      const statsRef = db.collection("footballPredictionStats").doc(auth.uid);
      const [existingChallenge, stats] = await Promise.all([
        transaction.get(challengeRef), transaction.get(statsRef)
      ]);
      if (existingChallenge.exists) {
        const existing = existingChallenge.data();
        if (existing.creatorUid !== auth.uid ||
            existing.fixtureId !== fixtureId ||
            existing.creatorChoice !== choice ||
            existing.stake !== stake) {
          throw new HttpsError("already-exists",
            "This challenge ID does not match the requested challenge.");
        }
        if (!["OPEN", "ACTIVE", "LOCKED", "MATCHED", "SETTLED"].includes(
          String(existing.status || "").toUpperCase()
        )) {
          throw new HttpsError("failed-precondition",
            "This challenge request has already been completed.");
        }
        return { created: false };
      }
      validateFootballChallengeFixture(fixture);
      const current = stats.data() || {};
      const missing = !stats.exists || !Number.isSafeInteger(current.points);
      const starterAlreadyClaimed = current.starterGrantClaimed === true ||
        current.starterPointsGranted === true;
      const points = (Number.isSafeInteger(current.points) ? current.points : 0) +
        (starterAlreadyClaimed ? 0 : 100);
      if (points < stake) {
        throw new HttpsError("failed-precondition",
          "You do not have enough Fan Points for this challenge.");
      }
      transaction.set(statsRef, {
        points: points - stake,
        starterGrantClaimed: true,
        starterPointsGranted: true,
        ...((missing || !Number.isSafeInteger(current.correct)) ? { correct: 0 } : {}),
        ...((missing || !Number.isSafeInteger(current.streak)) ? { streak: 0 } : {}),
        ...(missing ? { createdAt: FieldValue.serverTimestamp() } : {}),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.create(challengeRef, {
        fixtureId,
        homeTeam: String(fixture.teams?.home?.name || "Home").slice(0, 120),
        awayTeam: String(fixture.teams?.away?.name || "Away").slice(0, 120),
        kickoffAt: String(fixture.date || "").slice(0, 40),
        creatorUid: auth.uid,
        creatorName: displayName,
        creatorChoice: choice,
        opponentUid: null,
        opponentName: null,
        opponentChoice: null,
        stake,
        pool: stake,
        status: "OPEN",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return { created: true };
    });
    return {
      challengeId: challengeRef.id,
      created: transactionResult.created,
      stake,
      choice
    };
  } catch (error) {
    footballCallableError(error, "Creating football challenge");
  }
});

exports.joinFootballChallenge = onCall(async request => {
  try {
    const auth = requireVerifiedUser(request);
    const challengeId = request.data?.challengeId;
    const choice = footballChallengeChoice(request.data?.choice);
    if (typeof challengeId !== "string" ||
        !/^[A-Za-z0-9_-]{10,128}$/.test(challengeId)) {
      throw new HttpsError("invalid-argument", "Choose a valid fan challenge.");
    }
    const challengeRef = db.collection("footballChallenges").doc(challengeId);
    const initial = await challengeRef.get();
    if (!initial.exists) throw new HttpsError("not-found", "This fan challenge no longer exists.");
    const initialData = initial.data();
    if (initialData.opponentUid === auth.uid &&
        initialData.opponentChoice === choice &&
        ["ACTIVE", "LOCKED", "MATCHED", "SETTLED"].includes(
          String(initialData.status || "").toUpperCase()
        )) {
      return { challengeId, joined: false, choice, alreadyJoined: true };
    }
    const fixture = await footballChallengeFixture(Number(initial.data().fixtureId));
    validateFootballChallengeFixture(fixture);
    const profile = await db.collection("users").doc(auth.uid).get();
    const displayName = String(profile.data()?.name ||
      auth.token?.name || auth.token?.email || "Fan").trim().slice(0, 120);
    await db.runTransaction(async transaction => {
      const statsRef = db.collection("footballPredictionStats").doc(auth.uid);
      const [challenge, stats] = await Promise.all([
        transaction.get(challengeRef), transaction.get(statsRef)
      ]);
      if (!challenge.exists) {
        throw new HttpsError("not-found", "This fan challenge no longer exists.");
      }
      const data = challenge.data();
      const status = String(data.status || "").toUpperCase();
      if (data.opponentUid === auth.uid && data.opponentChoice === choice &&
          ["ACTIVE", "LOCKED", "MATCHED", "SETTLED"].includes(status)) {
        return;
      }
      if (status !== "OPEN" ||
          challenge.data().opponentUid !== null) {
        throw new HttpsError("failed-precondition", "This challenge has already been claimed.");
      }
      if (data.creatorUid === auth.uid) {
        throw new HttpsError("failed-precondition", "You cannot accept your own challenge.");
      }
      if (choice === data.creatorChoice) {
        throw new HttpsError("failed-precondition",
          "That prediction side is already locked. Choose a different result.");
      }
      const stake = footballChallengeStake(data.stake);
      const current = stats.data() || {};
      const missing = !stats.exists || !Number.isSafeInteger(current.points);
      const starterAlreadyClaimed = current.starterGrantClaimed === true ||
        current.starterPointsGranted === true;
      const points = (Number.isSafeInteger(current.points) ? current.points : 0) +
        (starterAlreadyClaimed ? 0 : 100);
      if (points < stake) {
        throw new HttpsError("failed-precondition",
          "You do not have enough Fan Points for this challenge.");
      }
      transaction.set(statsRef, {
        points: points - stake,
        starterGrantClaimed: true,
        starterPointsGranted: true,
        ...((missing || !Number.isSafeInteger(current.correct)) ? { correct: 0 } : {}),
        ...((missing || !Number.isSafeInteger(current.streak)) ? { streak: 0 } : {}),
        ...(missing ? { createdAt: FieldValue.serverTimestamp() } : {}),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.update(challengeRef, {
        opponentUid: auth.uid,
        opponentName: displayName,
        opponentChoice: choice,
        pool: stake * 2,
        status: "MATCHED",
        matchedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    });
    return { challengeId, joined: true, choice };
  } catch (error) {
    footballCallableError(error, "Joining football challenge");
  }
});

exports.listFootballChallenges = onCall(async request => {
  try {
    const auth = requireVerifiedUser(request);
    const fixtureId = Number(request.data?.fixtureId);
    if (!Number.isSafeInteger(fixtureId) || fixtureId < 1) {
      throw new HttpsError("invalid-argument", "Choose a valid match.");
    }
    const fixture = await footballChallengeFixture(fixtureId);
    if (fixture?.status?.short === "FT") {
      await settleFootballChallenges(fixture);
    }
    await footballFanPointsProfile(auth.uid);
    const [challengeSnapshot, leaderboardSnapshot] = await Promise.all([
      db.collection("footballChallenges")
        .where("fixtureId", "==", fixtureId)
        .orderBy("createdAt", "desc")
        .limit(100).get(),
      db.collection("footballPredictorLeaderboard")
        .orderBy("pointsWon", "desc").limit(20).get()
    ]);
    const challenges = challengeSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
      createdAt: doc.data().createdAt?.toDate?.()?.toISOString() || null,
      updatedAt: doc.data().updatedAt?.toDate?.()?.toISOString() || null,
      matchedAt: doc.data().matchedAt?.toDate?.()?.toISOString() || null,
      settledAt: doc.data().settledAt?.toDate?.()?.toISOString() || null
    }));
    const leaderboard = leaderboardSnapshot.docs.map(doc => {
      const data = doc.data();
      return {
        uid: doc.id,
        displayName: String(data.displayName || "Fan").slice(0, 120),
        pointsWon: Number.isSafeInteger(data.pointsWon) ? data.pointsWon : 0,
        wins: Number.isSafeInteger(data.wins) ? data.wins : 0,
        challenges: Number.isSafeInteger(data.challenges) ? data.challenges : 0
      };
    });
    const stats = await db.collection("footballPredictionStats").doc(auth.uid).get();
    return {
      challenges,
      leaderboard,
      fanPoints: Number.isSafeInteger(stats.data()?.points) ? stats.data().points : 100,
      availableFanPoints: Number.isSafeInteger(stats.data()?.points) ? stats.data().points : 100
    };
  } catch (error) {
    footballCallableError(error, "Listing football challenges");
  }
});

exports.verifyFootballVipPayment = onCall({ secrets: [FLW_SECRET_KEY] }, async request => {
  const auth = requireVerifiedUser(request);
  const input = request.data || {};
  if (Object.keys(input).some(key => !["plan", "transactionId", "txRef"].includes(key))) {
    throw new HttpsError("invalid-argument", "Send only the VIP payment details.");
  }
  const plan = FOOTBALL_VIP_PLANS[input.plan];
  const transactionId = String(input.transactionId || "");
  const txRef = String(input.txRef || "");
  if (!plan || !/^\d{1,18}$/.test(transactionId) ||
      !/^vip_(7d|30d)_[A-Za-z0-9_-]{1,128}_[a-z0-9]+_[a-z0-9]+$/.test(txRef) ||
      txRef.length > 220 || !txRef.startsWith(`vip_${input.plan}_${auth.uid}_`)) {
    throw new HttpsError("invalid-argument", "The VIP payment details are invalid.");
  }
  const paymentResponse = await fetch(
    `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
    {
      headers: { Authorization: `Bearer ${FLW_SECRET_KEY.value()}` },
      signal: AbortSignal.timeout(15000)
    }
  );
  let verification;
  try {
    verification = await paymentResponse.json();
  } catch (error) {
    logger.error("Flutterwave VIP verification returned invalid JSON.", {
      uid: auth.uid, transactionId
    });
    throw new HttpsError("unavailable", "The payment provider response was invalid.");
  }
  const payment = verification?.data;
  const paymentEmail = String(payment?.customer?.email || "").trim().toLowerCase();
  const accountEmail = String(auth.token.email || "").trim().toLowerCase();
  if (!paymentResponse.ok || verification.status !== "success" ||
      payment?.status !== "successful" || payment.currency !== "NGN" ||
      Math.round(Number(payment.amount) * 100) !== plan.amount * 100 ||
      payment.tx_ref !== txRef || !accountEmail || paymentEmail !== accountEmail) {
    logger.warn("Flutterwave VIP payment did not match the requested plan.", {
      uid: auth.uid, transactionId, txRef
    });
    throw new HttpsError("failed-precondition",
      "The payment could not be verified against this Matchday VIP plan.");
  }
  const transactionRef = db.collection("footballVipTransactions").doc(txRef);
  const userRef = db.collection("users").doc(auth.uid);
  const statsRef = db.collection("footballPredictionStats").doc(auth.uid);
  let expiresAtMs = 0;
  const vipGrant = await db.runTransaction(async transaction => {
    const [transactionSnapshot, userSnapshot, statsSnapshot] =
      await Promise.all([
        transaction.get(transactionRef),
        transaction.get(userRef),
        transaction.get(statsRef)
      ]);
    if (transactionSnapshot.exists) {
      if (transactionSnapshot.data()?.uid !== auth.uid) {
        throw new HttpsError("already-exists",
          "This payment reference belongs to another account.");
      }
      expiresAtMs = timestampMillis(userSnapshot.data()?.vipExpiresAt);
      return {
        granted: false,
        fanPoints: Number.isSafeInteger(statsSnapshot.data()?.points)
          ? statsSnapshot.data().points
          : 100
      };
    }
    if (!userSnapshot.exists) {
      throw new HttpsError("failed-precondition", "Complete your Golden Eagle profile first.");
    }
    const previousExpiry = timestampMillis(userSnapshot.data().vipExpiresAt);
    const startsAtMs = Math.max(Date.now(), previousExpiry);
    expiresAtMs = startsAtMs + plan.durationMs;
    const stats = statsSnapshot.data() || {};
    const starterAlreadyClaimed = stats.starterGrantClaimed === true ||
      stats.starterPointsGranted === true;
    const currentPoints = (Number.isSafeInteger(stats.points) ? stats.points : 0) +
      (starterAlreadyClaimed ? 0 : 100);
    const fanPoints = currentPoints + 50;
    transaction.create(transactionRef, {
      uid: auth.uid,
      plan: input.plan,
      amount: plan.amount,
      currency: "NGN",
      transactionId,
      txRef,
      fanPointsGranted: 50,
      verifiedAt: FieldValue.serverTimestamp()
    });
    transaction.set(userRef, {
      vipActive: true,
      vipTier: input.plan,
      vipExpiresAt: Timestamp.fromMillis(expiresAtMs),
      vipTxRef: txRef,
      vipActivatedAt: FieldValue.serverTimestamp(),
      lastVipFanPointsGrantTxRef: txRef,
      lastVipFanPointsGrantAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(statsRef, {
      points: fanPoints,
      starterGrantClaimed: true,
      starterPointsGranted: true,
      correct: Number.isSafeInteger(stats.correct) ? stats.correct : 0,
      streak: Number.isSafeInteger(stats.streak) ? stats.streak : 0,
      lastVipFanPointsGrantTxRef: txRef,
      lastVipFanPointsGrantAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...(!statsSnapshot.exists ? { createdAt: FieldValue.serverTimestamp() } : {})
    }, { merge: true });
    return { granted: true, fanPoints };
  });
  logger.info("Matchday VIP payment verified.", { uid: auth.uid, plan: input.plan, transactionId });
  return {
    vipActive: true,
    vipTier: input.plan,
    vipExpiresAtMs: expiresAtMs,
    fanPoints: vipGrant.fanPoints,
    fanPointsGranted: vipGrant.granted ? 50 : 0
  };
});

async function footballRecipientsForMatch(matchId) {
  const pins = await db.collectionGroup("pinnedMatches")
    .where("matchId", "==", String(matchId)).get();
  const userIds = [...new Set(pins.docs.map(document => document.ref.parent.parent.id))];
  const eligible = await Promise.all(userIds.map(async uid => {
    const userRef = db.collection("users").doc(uid);
    const profile = await userRef.get();
    const user = profile.data() || {};
    if (user.vipActive === true && timestampMillis(user.vipExpiresAt) > Date.now()) return uid;
    const firstPin = await userRef.collection("pinnedMatches")
      .orderBy("pinnedAt", "asc").limit(1).get();
    return firstPin.docs[0]?.data().matchId === String(matchId) ? uid : null;
  }));
  return eligible.filter(Boolean);
}

async function sendFootballPush(uid, title, body, link, eventId, preferenceKey) {
  const { getMessaging } = require("firebase-admin/messaging");
  const prefs = await db.collection("users").doc(uid)
    .collection("footballAlertPrefs").doc("preferences").get();
  if (!prefs.exists || prefs.data().pushEnabled !== true ||
      (preferenceKey && prefs.data()[preferenceKey] !== true)) return;
  const tokens = await db.collection("users").doc(uid).collection("fcmTokens").get();
  const validTokens = tokens.docs.map(document => document.data().token)
    .filter(token => typeof token === "string" && token.length <= 4096);
  if (!validTokens.length) return;
  const response = await getMessaging().sendEachForMulticast({
    tokens: validTokens,
    notification: { title, body },
    webpush: { fcmOptions: { link }, notification: { tag: eventId, renotify: true } },
    data: { eventId, url: link }
  });
  await Promise.all(response.responses.map(async (result, index) => {
    if (result.success) return;
    if (["messaging/registration-token-not-registered",
      "messaging/invalid-registration-token"].includes(result.error?.code || "")) {
      await tokens.docs[index].ref.delete();
    }
  }));
}

async function queueFootballEmail(uid, title, body, eventId, preferenceKey) {
  const prefs = await db.collection("users").doc(uid)
    .collection("footballAlertPrefs").doc("preferences").get();
  if (!prefs.exists || prefs.data().emailEnabled !== true ||
      (preferenceKey && prefs.data()[preferenceKey] !== true)) return;
  const user = await getAuth().getUser(uid);
  if (!user.email) return;
  try {
    await db.collection("footballEmailQueue").doc(
      crypto.createHash("sha256").update(`${eventId}:${uid}`).digest("hex")
    ).create({
      uid,
      email: user.email,
      subject: `Golden Eagle Football: ${title}`,
      text: body,
      status: "pending",
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (error) {
    if (error.code !== 6 && error.code !== "already-exists") throw error;
  }
}

async function processFootballEmailQueue() {
  const nodemailer = require("nodemailer");
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.FOOTBALL_EMAIL_FROM;
  const queue = await db.collection("footballEmailQueue")
    .where("status", "==", "pending").limit(50).get();
  if (queue.empty) return;
  if (!host || !user || !pass || !from) {
    logger.warn("Football email delivery is waiting for SMTP configuration.");
    return;
  }
  const transport = nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
  await Promise.all(queue.docs.map(async document => {
    const data = document.data();
    try {
      await transport.sendMail({ from, to: data.email, subject: data.subject, text: data.text });
      await document.ref.update({ status: "sent", sentAt: FieldValue.serverTimestamp() });
    } catch (error) {
      await document.ref.update({
        status: "failed",
        error: String(error.message || "Email delivery failed.").slice(0, 300),
        failedAt: FieldValue.serverTimestamp()
      });
    }
  }));
}

async function deliverFootballAlert(eventId, fixture, title, body, preferenceKey) {
  const recipients = await footballRecipientsForMatch(fixture.id);
  await Promise.all(recipients.flatMap(uid => [
    sendFootballPush(uid, title, body, `https://goldeneaglegsm.com/football.html?fixture=${fixture.id}`, eventId, preferenceKey),
    queueFootballEmail(uid, title, body, eventId, preferenceKey),
    db.collection("users").doc(uid).collection("notifications").doc(eventId).set({
      type: "football",
      title,
      message: body,
      fixtureId: fixture.id,
      createdAt: FieldValue.serverTimestamp()
    }, { merge: true })
  ]));
}

exports.onFootballAlert = onSchedule("every 1 minutes", async () => {
  const cache = await db.collection("football_cache").doc("matches").get();
  const live = cache.exists && Array.isArray(cache.data().matches)
    ? cache.data().matches
    : [];
  if (live.length === 0) {
    await processFootballEmailQueue();
    return;
  }
  const stateRef = db.collection("football_alert_state").doc("matches");
  const previousSnapshot = await stateRef.get();
  const previous = previousSnapshot.data()?.fixtures || {};
  for (const fixture of live) {
    await db.collection("football_cache").doc(`fixture_${fixture.id}`).set({
      fixtureId: fixture.id,
      fixture,
      fetchedAtMs: Date.now(),
      expiresAtMs: Date.now() + FOOTBALL_LIST_LIVE_CACHE_MS,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    const old = previous[String(fixture.id)];
    const kickoff = Date.parse(fixture.date);
    const now = Date.now();
    if (fixture.status?.short === "NS" && kickoff > now &&
        kickoff <= now + FOOTBALL_ALERT_WINDOW_MS && old?.kickoffSent !== true) {
      await deliverFootballAlert(
        `football:${fixture.id}:kickoff`,
        fixture,
        "Match starts soon",
        `${fixture.teams.home.name} vs ${fixture.teams.away.name} starts within 15 minutes.`,
        "kickoffEnabled"
      );
    }
    if (old && (fixture.goals.home !== old.home || fixture.goals.away !== old.away)) {
      await deliverFootballAlert(
        `football:${fixture.id}:score:${fixture.goals.home}-${fixture.goals.away}`,
        fixture,
        "Goal update",
        `${fixture.teams.home.name} ${fixture.goals.home ?? 0}-${fixture.goals.away ?? 0} ${fixture.teams.away.name}`,
        "goalEnabled"
      );
    }
    previous[String(fixture.id)] = {
      home: fixture.goals.home,
      away: fixture.goals.away,
      status: fixture.status?.short,
      kickoffSent: old?.kickoffSent === true ||
        (fixture.status?.short === "NS" && kickoff > now && kickoff <= now + FOOTBALL_ALERT_WINDOW_MS)
    };
  }
  await stateRef.set({ fixtures: previous, updatedAt: FieldValue.serverTimestamp() });
  await processFootballEmailQueue();
});

exports.onFootballChatReply = onDocumentCreated(
  "match_chats/{matchId}/messages/{messageId}",
  async event => {
    const data = event.data?.data();
    if (!data?.replyTo?.id) return;
    const parent = await db.collection("match_chats").doc(event.params.matchId)
      .collection("messages").doc(data.replyTo.id).get();
    const recipientUid = parent.data()?.authorId;
    if (!recipientUid || recipientUid === data.authorId) return;
    const title = "New football chat reply";
    const body = `${data.authorName || "A fan"} replied to your match comment.`;
    const link = `https://goldeneaglegsm.com/football.html?fixture=${encodeURIComponent(event.params.matchId)}`;
    await Promise.all([
      sendFootballPush(recipientUid, title, body, link, event.id, "replyEnabled"),
      queueFootballEmail(recipientUid, title, body, event.id, "replyEnabled"),
      db.collection("users").doc(recipientUid).collection("notifications").doc(event.id).set({
        type: "football_reply",
        title,
        message: body,
        fixtureId: event.params.matchId,
        createdAt: Timestamp.now()
      }, { merge: true })
    ]);
  }
);

async function settleFootballChallenges(fixture) {
  if (!Number.isSafeInteger(fixture?.id) || fixture.status?.short !== "FT" ||
      !Number.isInteger(fixture.goals?.home) || !Number.isInteger(fixture.goals?.away)) return;
  const outcome = fixture.goals.home === fixture.goals.away
    ? "draw"
    : fixture.goals.home > fixture.goals.away ? "home" : "away";
  const challenges = await db.collection("footballChallenges")
    .where("fixtureId", "==", fixture.id).get();
  await Promise.all(challenges.docs.map(challengeSnapshot => db.runTransaction(
    async transaction => {
      const challengeRef = db.collection("footballChallenges").doc(challengeSnapshot.id);
      const challenge = await transaction.get(challengeRef);
      const challengeStatus = String(challenge.exists ? challenge.data().status : "")
        .toUpperCase();
      if (!challenge.exists ||
          !["OPEN", "ACTIVE", "LOCKED", "MATCHED"].includes(challengeStatus)) return;
      const data = challenge.data();
      const stake = footballChallengeStake(data.stake);
      const creatorStatsRef = db.collection("footballPredictionStats").doc(data.creatorUid);
      const creatorLeaderboardRef =
        db.collection("footballPredictorLeaderboard").doc(data.creatorUid);
      const creatorStats = await transaction.get(creatorStatsRef);
      if (!data.opponentUid) {
        if (data.pool !== stake) {
          throw new HttpsError("failed-precondition",
            "An open fan challenge needs reconciliation.");
        }
        transaction.set(creatorStatsRef, {
          points: (Number.isSafeInteger(creatorStats.data()?.points)
            ? creatorStats.data().points : 0) + stake,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.update(challengeRef, {
          status: "SETTLED",
          settlement: "UNMATCHED_REFUND",
          winningChoice: outcome,
          settledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        return;
      }
      if (typeof data.opponentUid !== "string" || data.creatorChoice === data.opponentChoice ||
          !FOOTBALL_CHALLENGE_CHOICES.has(data.creatorChoice) ||
          !FOOTBALL_CHALLENGE_CHOICES.has(data.opponentChoice) ||
          data.pool !== stake * 2) {
        throw new HttpsError("failed-precondition",
          "A matched fan challenge needs reconciliation.");
      }
      const opponentStatsRef = db.collection("footballPredictionStats").doc(data.opponentUid);
      const opponentLeaderboardRef =
        db.collection("footballPredictorLeaderboard").doc(data.opponentUid);
      const [opponentStats, creatorLeaderboard, opponentLeaderboard] = await Promise.all([
        transaction.get(opponentStatsRef),
        transaction.get(creatorLeaderboardRef),
        transaction.get(opponentLeaderboardRef)
      ]);
      const winnerUid = data.creatorChoice === outcome
        ? data.creatorUid
        : data.opponentChoice === outcome ? data.opponentUid : null;
      const creatorBalance = Number.isSafeInteger(creatorStats.data()?.points)
        ? creatorStats.data().points : 0;
      const opponentBalance = Number.isSafeInteger(opponentStats.data()?.points)
        ? opponentStats.data().points : 0;
      if (!winnerUid) {
        transaction.set(creatorStatsRef, {
          points: creatorBalance + stake,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.set(opponentStatsRef, {
          points: opponentBalance + stake,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.update(challengeRef, {
          status: "SETTLED",
          settlement: "VOID_REFUND",
          winningChoice: outcome,
          settledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        return;
      }
      const winnerIsCreator = winnerUid === data.creatorUid;
      transaction.set(winnerIsCreator ? creatorStatsRef : opponentStatsRef, {
        points: (winnerIsCreator ? creatorBalance : opponentBalance) + data.pool,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      const updateLeaderboard = (snapshot, displayName, won) => {
        const current = snapshot.data() || {};
        return {
          displayName,
          pointsWon: (Number.isSafeInteger(current.pointsWon) ? current.pointsWon : 0) +
            (won ? data.pool : 0),
          wins: (Number.isSafeInteger(current.wins) ? current.wins : 0) + (won ? 1 : 0),
          challenges: (Number.isSafeInteger(current.challenges) ? current.challenges : 0) + 1,
          updatedAt: FieldValue.serverTimestamp()
        };
      };
      transaction.set(creatorLeaderboardRef,
        updateLeaderboard(creatorLeaderboard, data.creatorName,
          winnerIsCreator), { merge: true });
      transaction.set(opponentLeaderboardRef,
        updateLeaderboard(opponentLeaderboard, data.opponentName,
          !winnerIsCreator), { merge: true });
      transaction.update(challengeRef, {
        status: "SETTLED",
        settlement: "PAID_FAN_POINTS",
        winningChoice: outcome,
        winnerUid,
        settledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  )));
}

exports.awardFootballPredictionPoints = onSchedule("every 5 minutes", async () => {
  const caches = await db.collection("football_cache").get();
  const challengeSnapshot = await db.collection("footballChallenges").get();
  const activeChallenges = challengeSnapshot.docs.filter(doc =>
    ["OPEN", "ACTIVE", "LOCKED", "MATCHED"].includes(
      String(doc.data().status || "").toUpperCase()
    )
  );
  const finishedFixtures = new Map();
  for (const result of caches.docs) {
    const fixture = result.data();
    if (Number.isSafeInteger(fixture.fixture?.id) &&
        fixture.fixture?.status?.short === "FT" &&
        Number.isInteger(fixture.fixture?.goals?.home) &&
        Number.isInteger(fixture.fixture?.goals?.away)) {
      finishedFixtures.set(Number(fixture.fixture.id), fixture.fixture);
    }
  }
  for (const challenge of activeChallenges) {
    const fixtureId = Number(challenge.data().fixtureId);
    if (finishedFixtures.has(fixtureId)) continue;
    const detail = await db.collection("football_cache")
      .doc(`fixture_${fixtureId}`).get();
    const fixture = detail.data()?.fixture;
    if (fixture?.status?.short === "FT" &&
        Number.isInteger(fixture.goals?.home) &&
        Number.isInteger(fixture.goals?.away)) {
      finishedFixtures.set(fixtureId, fixture);
    }
  }
  for (const [fixtureId, fixture] of finishedFixtures) {
    await settleFootballChallenges(fixture);
    const outcome = fixture.goals.home === fixture.goals.away
      ? "draw"
      : fixture.goals.home > fixture.goals.away ? "home" : "away";
    const votes = await db.collection("match_polls").doc(String(fixtureId))
      .collection("votes").get();
    await Promise.all(votes.docs.map(vote => db.runTransaction(async transaction => {
      const awardRef = db.collection("footballPredictionStats").doc(vote.id);
      const existingSnapshot = await transaction.get(awardRef);
      const key = `fixture_${fixtureId}`;
      const existing = existingSnapshot.data() || {};
      if (existing.resolved?.[key]) return;
      const correct = vote.data().choice === outcome;
      transaction.set(awardRef, {
        correct: (existing.correct || 0) + (correct ? 1 : 0),
        points: (existing.points || 0) + (correct ? 10 : 0),
        streak: correct ? (existing.streak || 0) + 1 : 0,
        resolved: { ...(existing.resolved || {}), [key]: true },
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    })));
  }
});

function accountWalletRef(uid) {
  return db.collection("quizWallets").doc(uid);
}

function dailyQuizUsageRef(uid, dayKey) {
  return db.collection("quizDailyUsage").doc(`${uid}_${dayKey}`);
}

function quizRewardWeekKey(nowMs) {
  const date = new Date(nowMs);
  const dayOffset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayOffset);
  return date.toISOString().slice(0, 10);
}

function isFreeHateRewardDay(nowMs) {
  const day = new Date(nowMs).getUTCDay();
  return day === 0 || day === 3;
}

function normalizeDirectoryValue(value) {
  return typeof value === "string" ? value.trim().toLowerCase().slice(0, 1000) : "";
}

function memberSearchTokens(values) {
  const tokens = new Set();
  values.forEach(value => {
    normalizeDirectoryValue(value)
      .split(/[^a-z0-9@.+_-]+/)
      .filter(word => word.length >= 2)
      .forEach(word => {
        const maxLength = Math.min(word.length, 32);
        for (let length = 2; length <= maxLength; length += 1) {
          tokens.add(word.slice(0, length));
        }
      });
  });
  return [...tokens];
}

function redactEmailAddresses(value) {
  return value.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "email hidden");
}

function searchableMember(uid, profile) {
  if (!profile || !["Buyer", "Vendor"].includes(profile.role)) return null;
  const rawName = typeof profile.name === "string" ? profile.name.slice(0, 120) : "";
  const name = rawName && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawName)
    ? redactEmailAddresses(rawName)
    : "Marketplace member";
  return {
    uid,
    name,
    role: profile.role,
    location: typeof profile.location === "string"
      ? redactEmailAddresses(profile.location.slice(0, 160))
      : "",
    description: typeof profile.description === "string"
      ? redactEmailAddresses(profile.description.slice(0, 1000))
      : "",
    profilePhotoPath: typeof profile.profilePhotoPath === "string" ? profile.profilePhotoPath : ""
  };
}

async function writeMemberDirectory(uid, profile) {
  const member = searchableMember(uid, profile);
  const directoryRef = db.collection("memberDirectory").doc(uid);
  if (!member) {
    await directoryRef.delete();
    return;
  }
  const directoryData = {
    ...member,
    searchTokens: memberSearchTokens([
      member.name,
      member.role,
      member.location,
      member.description
    ]),
    updatedAt: FieldValue.serverTimestamp()
  };
  const existing = await directoryRef.get();
  const previous = existing.data() || {};
  const unchanged = existing.exists &&
    previous.name === directoryData.name &&
    previous.role === directoryData.role &&
    previous.location === directoryData.location &&
    previous.description === directoryData.description &&
    previous.profilePhotoPath === directoryData.profilePhotoPath &&
    JSON.stringify(previous.searchTokens) === JSON.stringify(directoryData.searchTokens);
  if (!unchanged) await directoryRef.set(directoryData);
}

exports.syncMemberDirectory = onDocumentWritten("users/{userId}", async event => {
  const snapshot = event.data?.after;
  if (!snapshot?.exists) {
    await db.collection("memberDirectory").doc(event.params.userId).delete();
    return;
  }
  await writeMemberDirectory(event.params.userId, snapshot.data());
});

exports.ensureMyMemberDirectoryEntry = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const profileSnapshot = await db.collection("users").doc(auth.uid).get();
  if (!profileSnapshot.exists) {
    throw new HttpsError("failed-precondition", "Complete your account profile before searching for members.");
  }
  await writeMemberDirectory(auth.uid, profileSnapshot.data());
  return { indexed: true };
});

exports.searchMarketplaceMembers = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const query = typeof request.data?.query === "string" ? request.data.query.trim() : "";
  if (query.length < 2 || query.length > 120) {
    throw new HttpsError("invalid-argument", "Enter at least 2 characters and no more than 120.");
  }

  const now = Date.now();
  const limitRef = db.collection("memberSearchLimits").doc(auth.uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(limitRef);
    const current = snapshot.data() || {};
    const withinWindow = Number.isInteger(current.windowStartMs) &&
      now >= current.windowStartMs && now - current.windowStartMs < 60_000;
    const requestCount = withinWindow && Number.isInteger(current.requestCount)
      ? current.requestCount
      : 0;
    if (requestCount >= 30) {
      throw new HttpsError("resource-exhausted", "Too many member searches. Please wait a minute and try again.");
    }
    transaction.set(limitRef, {
      windowStartMs: withinWindow ? current.windowStartMs : now,
      requestCount: requestCount + 1,
      updatedAt: FieldValue.serverTimestamp()
    });
  });

  const results = new Map();
  const emailQuery = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(query);
  if (emailQuery) {
    try {
      const user = await getAuth().getUserByEmail(query.toLowerCase());
      if (user.uid !== auth.uid) {
        const profileSnapshot = await db.collection("users").doc(user.uid).get();
        if (profileSnapshot.exists) {
          const member = searchableMember(user.uid, profileSnapshot.data());
          if (member) results.set(user.uid, member);
        }
      }
    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        logger.error("Marketplace member email lookup failed.", { error });
        throw new HttpsError("internal", "Member search could not be completed. Please try again.");
      }
    }
  } else {
    const terms = [...new Set(normalizeDirectoryValue(query)
      .split(/\s+/)
      .filter(term => term.length >= 2)
      .map(term => term.slice(0, 32))
      .slice(0, 5))];
    const matches = await Promise.all(terms.map(term =>
      db.collection("memberDirectory")
        .where("searchTokens", "array-contains", term)
        .limit(40)
        .get()
    ));
    const matchingIds = matches.length
      ? matches[0].docs
        .filter(document => matches.every(snapshot => snapshot.docs.some(match => match.id === document.id)))
        .map(document => document.id)
      : [];
    matchingIds.forEach(uid => {
      if (uid === auth.uid) return;
      const document = matches[0].docs.find(match => match.id === uid);
      if (!document) return;
      const member = searchableMember(uid, document.data());
      if (member) results.set(uid, member);
    });
  }

  return {
    members: [...results.values()].slice(0, 20)
  };
});

exports.recordProfileView = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const profileUid = request.data?.profileUid;
  if (typeof profileUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(profileUid) ||
      profileUid === auth.uid) {
    return { recorded: false };
  }
  const [viewer, target] = await Promise.all([
    db.collection("users").doc(auth.uid).get(),
    db.collection("users").doc(profileUid).get()
  ]);
  if (!viewer.exists || !target.exists) {
    throw new HttpsError("not-found", "This profile could not be found.");
  }
  await db.collection("users").doc(profileUid).collection("profileViews").doc(auth.uid).set({
    viewerUid: auth.uid,
    viewerName: typeof viewer.data().name === "string" ? viewer.data().name.slice(0, 120) : "Marketplace member",
    viewerRole: viewer.data().role === "Vendor" ? "Vendor" : "Buyer",
    viewedAt: FieldValue.serverTimestamp()
  });
  return { recorded: true };
});

exports.listProfileViewers = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const snapshot = await db.collection("users").doc(auth.uid).collection("profileViews")
    .orderBy("viewedAt", "desc")
    .limit(50)
    .get();
  return {
    viewers: snapshot.docs.map(document => ({
      uid: document.id,
      name: document.data().viewerName,
      role: document.data().viewerRole,
      viewedAtMs: timestampMillis(document.data().viewedAt)
    }))
  };
});

exports.quickFollowMember = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const memberUid = request.data?.memberUid;
  if (typeof memberUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(memberUid) ||
      memberUid === auth.uid) {
    throw new HttpsError("invalid-argument", "Choose a valid member to follow.");
  }
  const [viewerSnapshot, memberSnapshot] = await Promise.all([
    db.collection("users").doc(auth.uid).get(),
    db.collection("users").doc(memberUid).get()
  ]);
  if (!viewerSnapshot.exists || !memberSnapshot.exists ||
      !["Buyer", "Vendor"].includes(memberSnapshot.data().role)) {
    throw new HttpsError("not-found", "This member could not be found.");
  }
  const followRef = db.collection("users").doc(auth.uid)
    .collection("following").doc(memberUid);
  const followerRef = db.collection("users").doc(memberUid)
    .collection("followers").doc(auth.uid);
  const added = await db.runTransaction(async transaction => {
    const [followSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(followRef),
      transaction.get(followerRef)
    ]);
    if (followSnapshot.exists && followerSnapshot.exists) return false;
    const timestamp = FieldValue.serverTimestamp();
    transaction.set(followRef, {
      memberUid,
      memberName: String(memberSnapshot.data().name || "Marketplace member").slice(0, 120),
      memberRole: memberSnapshot.data().role,
      createdAt: timestamp
    }, { merge: true });
    transaction.set(followerRef, {
      followerUid: auth.uid,
      followerName: String(viewerSnapshot.data().name || "Marketplace member").slice(0, 120),
      followerRole: viewerSnapshot.data().role === "Vendor" ? "Vendor" : "Buyer",
      createdAt: timestamp
    }, { merge: true });
    return true;
  });
  return { followed: true, alreadyFollowing: !added, memberUid };
});

async function sumOwnedItemLikes(itemsCollection, statsCollection, ownerUid) {
  const items = await db.collection(itemsCollection)
    .where("ownerUid", "==", ownerUid)
    .get();
  const statsRefs = items.docs.map(document =>
    db.collection(statsCollection).doc(document.id)
  );
  let likes = 0;
  for (let offset = 0; offset < statsRefs.length; offset += 300) {
    const statsSnapshots = await db.getAll(...statsRefs.slice(offset, offset + 300));
    statsSnapshots.forEach(snapshot => {
      const count = snapshot.data()?.likes;
      if (Number.isSafeInteger(count) && count > 0) likes += count;
    });
  }
  return likes;
}

exports.getPublicProfileStats = onCall(async request => {
  requireVerifiedUser(request);
  const profileUid = request.data?.profileUid;
  if (typeof profileUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(profileUid)) {
    throw new HttpsError("invalid-argument", "Choose a valid member profile.");
  }

  const profileSnapshot = await db.collection("users").doc(profileUid).get();
  if (!profileSnapshot.exists) {
    throw new HttpsError("not-found", "This member profile is no longer available.");
  }

  const [followersCountSnapshot, followingCountSnapshot, communityLikes, productLikes,
    quizAttemptsSnapshot, walletSnapshot] = await Promise.all([
    db.collection("users").doc(profileUid).collection("followers").count().get(),
    db.collection("users").doc(profileUid).collection("following").count().get(),
    sumOwnedItemLikes("communityPosts", "communityPostStats", profileUid),
    sumOwnedItemLikes("products", "productDiscussionStats", profileUid),
    db.collection("quizAttempts").where("uid", "==", profileUid)
      .select("status", "awardedLikes").get(),
    db.collection("quizWallets").doc(profileUid).get()
  ]);
  const quizLikesEarned = quizAttemptsSnapshot.docs.reduce((total, attempt) => {
    const data = attempt.data();
    return data.status === "submitted" && Number.isSafeInteger(data.awardedLikes) && data.awardedLikes > 0
      ? total + data.awardedLikes
      : total;
  }, 0);

  return {
    followersCount: followersCountSnapshot.data().count,
    followingCount: followingCountSnapshot.data().count,
    likesReceived: communityLikes + productLikes,
    quizLikesEarned,
    quizLikesAvailable: normalizedWallet(walletSnapshot.data()).likes,
    followersPrivate: profileSnapshot.data().followersPrivate === true,
    followingPrivate: profileSnapshot.data().followingPrivate === true
  };
});

function normalizedWallet(data = {}) {
  return {
    likes: Number.isInteger(data.likes) && data.likes >= 0 ? data.likes : 0,
    loves: Number.isInteger(data.loves) && data.loves >= 0 ? data.loves : 0,
    hates: Number.isInteger(data.hates) && data.hates >= 0 ? data.hates : 0,
    coins: typeof data.coins === "number" &&
      data.coins >= 0 &&
      Number.isSafeInteger(data.coins * 2)
      ? data.coins
      : 0
  };
}

const LIVE_GIFTS = Object.freeze({
  golden_heart: { name: "Golden Heart", emoji: "❤️", cost: 1, points: 1, vendorShare: 0.5 },
  eagle_clap: { name: "Eagle Clap", emoji: "👏", cost: 5, points: 5, vendorShare: 2.5 },
  vip_crown: { name: "VIP Crown", emoji: "👑", cost: 20, points: 20, vendorShare: 10 },
  golden_eagle_trophy: { name: "Golden Eagle Trophy", emoji: "🏆", cost: 50, points: 50, vendorShare: 25 }
});

exports.sendLiveGift = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const streamId = String(request.data?.streamId || "");
  const giftId = String(request.data?.giftId || "");
  const targetRole = request.data?.targetRole === "cohost" ? "cohost" : "host";
  const gift = LIVE_GIFTS[giftId];
  const clientRequestId = String(request.data?.requestId || "");
  if (!/^live_[A-Za-z0-9_-]{20,64}$/.test(streamId) ||
      !gift ||
      !/^[A-Za-z0-9_-]{20,80}$/.test(clientRequestId)) {
    throw new HttpsError("invalid-argument", "Choose a valid live gift.");
  }
  const streamRef = db.collection("liveStreams").doc(streamId);
  const senderWalletRef = db.collection("quizWallets").doc(auth.uid);
  const giftRef = streamRef.collection("gifts").doc(clientRequestId);
  let result = null;
  await db.runTransaction(async transaction => {
    const giftSnapshot = await transaction.get(giftRef);
    if (giftSnapshot.exists) {
      const duplicate = giftSnapshot.data();
      result = {
        duplicate: true,
        senderCoinsRemaining: null,
        points: duplicate.points,
        gift: duplicate.gift
      };
      return;
    }
    const [streamSnapshot, senderProfileSnapshot, senderWalletSnapshot] =
      await Promise.all([
        transaction.get(streamRef),
        transaction.get(db.collection("users").doc(auth.uid)),
        transaction.get(senderWalletRef)
      ]);
    if (!streamSnapshot.exists || streamSnapshot.data().status !== "live") {
      throw new HttpsError("failed-precondition", "This live stream is no longer active.");
    }
    const stream = streamSnapshot.data();
    const hostUid = String(stream.hostUid || "");
    if (hostUid === auth.uid) {
      throw new HttpsError("failed-precondition", "Hosts cannot send gifts to their own live.");
    }
    const targetUid = targetRole === "cohost"
      ? String(stream.cohostUid || "")
      : hostUid;
    if (!targetUid || (targetRole === "cohost" && targetUid === auth.uid)) {
      throw new HttpsError("failed-precondition", "Choose an active gift recipient.");
    }
    const [recipientProfileSnapshot, recipientWalletSnapshot] = await Promise.all([
      transaction.get(db.collection("users").doc(targetUid)),
      transaction.get(db.collection("quizWallets").doc(targetUid))
    ]);
    if (!senderProfileSnapshot.exists || !recipientProfileSnapshot.exists ||
        recipientProfileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("failed-precondition", "The gift recipient is not an active vendor.");
    }
    const senderWallet = normalizedWallet(senderWalletSnapshot.data());
    if (senderWallet.coins < gift.cost) {
      throw new HttpsError(
        "failed-precondition",
        `This gift costs ${gift.cost} Golden Coin${gift.cost === 1 ? "" : "s"}.`
      );
    }
    const recipientWallet = normalizedWallet(recipientWalletSnapshot.data());
    const senderCoins = senderWallet.coins - gift.cost;
    const recipientCoins = recipientWallet.coins + gift.vendorShare;
    const authorName = String(
      senderProfileSnapshot.data().name || auth.token?.name || "Live viewer"
    ).slice(0, 120);
    const recipientName = String(
      recipientProfileSnapshot.data().name || "Vendor"
    ).slice(0, 120);
    transaction.set(senderWalletRef, {
      ...senderWallet,
      coins: senderCoins,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(db.collection("quizWallets").doc(targetUid), {
      ...recipientWallet,
      coins: recipientCoins,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(giftRef, {
      requestId: clientRequestId,
      streamId,
      senderUid: auth.uid,
      senderName: authorName,
      recipientUid: targetUid,
      recipientName,
      targetRole,
      gift: {
        id: giftId,
        name: gift.name,
        emoji: gift.emoji,
        cost: gift.cost
      },
      points: gift.points,
      vendorShare: gift.vendorShare,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(streamRef.collection("comments").doc(`gift_${clientRequestId}`), {
      authorUid: auth.uid,
      authorName,
      text: `${gift.emoji} sent ${gift.name} (${gift.cost} coins)`,
      gift: {
        id: giftId,
        name: gift.name,
        emoji: gift.emoji,
        cost: gift.cost,
        targetRole
      },
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(streamRef, {
      heartCount: FieldValue.increment(gift.points),
      updatedAt: FieldValue.serverTimestamp()
    });
    result = {
      duplicate: false,
      senderCoinsRemaining: senderCoins,
      recipientCoinsRemaining: recipientCoins,
      points: gift.points,
      gift: { id: giftId, ...gift }
    };
  });
  if (result?.duplicate) {
    const senderWalletSnapshot = await senderWalletRef.get();
    result.senderCoinsRemaining = normalizedWallet(senderWalletSnapshot.data()).coins;
  }
  return { sent: true, ...result };
});

function quizLikeRewardAmount(finalQuestion, perfect, rewardEligible, likeRewardEligible) {
  return finalQuestion && rewardEligible && likeRewardEligible
    ? QUIZ_LIKE_REWARD
    : 0;
}

function requireProductReactionTarget(productSnapshot, uid) {
  if (!productSnapshot.exists) {
    throw new HttpsError("not-found", "This product listing could not be found.");
  }
  const product = productSnapshot.data();
  if (typeof product.ownerUid !== "string" || !product.ownerUid) {
    throw new HttpsError("failed-precondition", "This product listing has no valid owner.");
  }
  if (product.ownerUid === uid) {
    throw new HttpsError("permission-denied", "You cannot react to your own product listing.");
  }
  return product;
}

exports.claimDailyCheckIn = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const day = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
  const walletRef = accountWalletRef(auth.uid);
  const profileRef = db.collection("users").doc(auth.uid);
  return db.runTransaction(async transaction => {
    const [profile, wallet] = await Promise.all([
      transaction.get(profileRef), transaction.get(walletRef)
    ]);
    if (!profile.exists || !["Buyer", "Vendor"].includes(profile.data().role)) {
      throw new HttpsError("failed-precondition", "Complete your marketplace profile before checking in.");
    }
    const data = wallet.data() || {};
    if (wallet.exists && data.coins !== undefined &&
        (typeof data.coins !== "number" || data.coins < 0 || !Number.isSafeInteger(data.coins * 2))) {
      throw new HttpsError("failed-precondition", "Your coin balance needs reconciliation.");
    }
    if (wallet.exists && data.hates !== undefined &&
        (!Number.isSafeInteger(data.hates) || data.hates < 0)) {
      throw new HttpsError("failed-precondition", "Your Hate balance needs reconciliation.");
    }
    const normalized = normalizedWallet(data);
    const coins = normalized.coins;
    const hates = normalized.hates;
    if (typeof data.dailyCheckInDay === "string" && data.dailyCheckInDay >= day) {
      return { awarded: false, coinsRemaining: coins, hatesRemaining: hates, day };
    }
    if (!Number.isSafeInteger((coins + 5) * 2) ||
        !Number.isSafeInteger(hates + 5)) {
      throw new HttpsError("failed-precondition", "Your daily wallet balance needs reconciliation.");
    }
    transaction.set(walletRef, { coins: coins + 5, hates: hates + 5, dailyCheckInDay: day,
      dailyCheckInAt: FieldValue.serverTimestamp() }, { merge: true });
    return {
      awarded: true,
      coinsRemaining: coins + 5,
      hatesRemaining: hates + 5,
      day
    };
  });
});

function profileIsChatReady(uid, profile) {
  const photoPrefix = `profile-photos/${uid}/`;
  const photoName = typeof profile?.profilePhotoPath === "string" &&
    profile.profilePhotoPath.startsWith(photoPrefix)
    ? profile.profilePhotoPath.slice(photoPrefix.length)
    : "";
  return typeof profile?.name === "string" && profile.name.trim().length > 0 &&
    /^[A-Za-z0-9_-]+$/.test(photoName) &&
    typeof profile.location === "string" && profile.location.trim().length > 0 &&
    ["Woman", "Man", "Non-binary", "Prefer not to say"].includes(profile.gender) &&
    ["Under 18", "18-24", "25-34", "35-44", "45-54", "55+"].includes(profile.ageRange) &&
    (profile.role !== "Vendor" ||
      (typeof profile.description === "string" && profile.description.trim().length > 0));
}

exports.getReferralInfo = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const userProfileSnapshot = await db.collection("users").doc(auth.uid).get();
  if (!userProfileSnapshot.exists ||
      !["Buyer", "Vendor"].includes(userProfileSnapshot.data().role)) {
    throw new HttpsError("failed-precondition", "Complete your marketplace profile before creating a referral link.");
  }

  const referralProfileRef = db.collection("referralProfiles").doc(auth.uid);
  let referralCode = null;
  for (let attempt = 0; attempt < 5 && !referralCode; attempt += 1) {
    const candidateCode = crypto.randomBytes(6).toString("hex").toUpperCase();
    let codeCollision = false;
    await db.runTransaction(async transaction => {
      referralCode = null;
      codeCollision = false;
      const profileSnapshot = await transaction.get(referralProfileRef);
      if (profileSnapshot.exists) {
        const existingCode = profileSnapshot.data().code;
        if (typeof existingCode !== "string" || !/^[A-F0-9]{12}$/.test(existingCode)) {
          throw new HttpsError("internal", "Your saved referral link could not be verified.");
        }
        const existingCodeSnapshot = await transaction.get(
          db.collection("referralCodes").doc(existingCode)
        );
        if (!existingCodeSnapshot.exists || existingCodeSnapshot.data().uid !== auth.uid) {
          throw new HttpsError("internal", "Your saved referral link could not be verified.");
        }
        referralCode = existingCode;
        return;
      }

      const candidateRef = db.collection("referralCodes").doc(candidateCode);
      const candidateSnapshot = await transaction.get(candidateRef);
      if (candidateSnapshot.exists) {
        codeCollision = true;
        return;
      }
      transaction.create(referralProfileRef, {
        uid: auth.uid,
        code: candidateCode,
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.create(candidateRef, {
        uid: auth.uid,
        createdAt: FieldValue.serverTimestamp()
      });
      referralCode = candidateCode;
    });
    if (!referralCode && !codeCollision) {
      throw new HttpsError("internal", "A referral link could not be created.");
    }
  }

  if (!referralCode) {
    throw new HttpsError("unavailable", "A unique referral link could not be created. Try again.");
  }
  const referralUrl = new URL(PAYMENT_REDIRECT_URL);
  referralUrl.searchParams.set("ref", referralCode);
  return {
    referralCode,
    referralLink: referralUrl.toString(),
    referrerBonusCoins: REFERRER_REFERRAL_BONUS,
    referredUserBonusCoins: REFERRED_USER_REFERRAL_BONUS
  };
});

exports.recordReferralSignup = onCall(async request => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Create an account before attaching a referral link.");
  }
  const referralCode = typeof request.data?.referralCode === "string"
    ? request.data.referralCode.trim().toUpperCase()
    : "";
  if (!/^[A-F0-9]{12}$/.test(referralCode)) {
    throw new HttpsError("invalid-argument", "This referral link is invalid.");
  }

  const attributionRef = db.collection("referralAttributions").doc(auth.uid);
  const existingAttribution = await attributionRef.get();
  if (existingAttribution.exists) {
    if (existingAttribution.data().referralCode !== referralCode) {
      throw new HttpsError("already-exists", "A referral link is already attached to this account.");
    }
    return { attributed: true, duplicate: true };
  }

  const referralCodeRef = db.collection("referralCodes").doc(referralCode);
  const [referredAuthUser, referralCodeSnapshot] = await Promise.all([
    getAuth().getUser(auth.uid),
    referralCodeRef.get()
  ]);
  if (!referralCodeSnapshot.exists) {
    throw new HttpsError("not-found", "This referral link is no longer valid.");
  }
  const referrerUid = referralCodeSnapshot.data().uid;
  if (typeof referrerUid !== "string" || referrerUid === auth.uid) {
    throw new HttpsError("permission-denied", "You cannot refer your own account.");
  }

  const creationTimeMs = Date.parse(referredAuthUser.metadata.creationTime);
  if (!Number.isFinite(creationTimeMs) ||
      creationTimeMs > Date.now() ||
      Date.now() - creationTimeMs > REFERRAL_ATTRIBUTION_WINDOW_MS) {
    throw new HttpsError(
      "failed-precondition",
      "A referral link can only be attached to a newly created account."
    );
  }

  const [referrerProfileSnapshot, referrerAuthUser] = await Promise.all([
    db.collection("users").doc(referrerUid).get(),
    getAuth().getUser(referrerUid).catch(error => {
      if (error.code === "auth/user-not-found") {
        throw new HttpsError("failed-precondition", "This referral link is no longer active.");
      }
      throw error;
    })
  ]);
  if (!referrerProfileSnapshot.exists ||
      !["Buyer", "Vendor"].includes(referrerProfileSnapshot.data().role) ||
      referrerAuthUser.disabled) {
    throw new HttpsError("failed-precondition", "This referral link is no longer active.");
  }
  const referredEmail = referredAuthUser.email?.trim().toLowerCase();
  const referrerEmail = referrerAuthUser.email?.trim().toLowerCase();
  const sameEmail = Boolean(referredEmail && referrerEmail && referredEmail === referrerEmail);
  const samePhone = Boolean(
    referredAuthUser.phoneNumber &&
    referrerAuthUser.phoneNumber &&
    referredAuthUser.phoneNumber === referrerAuthUser.phoneNumber
  );
  if (sameEmail || samePhone) {
    throw new HttpsError("permission-denied", "You cannot refer your own account.");
  }

  let duplicate = false;
  await db.runTransaction(async transaction => {
    duplicate = false;
    const [attributionSnapshot, currentCodeSnapshot] = await Promise.all([
      transaction.get(attributionRef),
      transaction.get(referralCodeRef)
    ]);
    if (attributionSnapshot.exists) {
      if (attributionSnapshot.data().referralCode !== referralCode) {
        throw new HttpsError("already-exists", "A referral link is already attached to this account.");
      }
      duplicate = true;
      return;
    }
    if (!currentCodeSnapshot.exists || currentCodeSnapshot.data().uid !== referrerUid) {
      throw new HttpsError("not-found", "This referral link is no longer valid.");
    }
    transaction.create(attributionRef, {
      referredUid: auth.uid,
      referrerUid,
      referralCode,
      status: "pending",
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { attributed: true, duplicate };
});

async function qualifyReferral(uid) {
  const profileRef = db.collection("users").doc(uid);
  const attributionRef = db.collection("referralAttributions").doc(uid);
  const awardRef = db.collection("referralAwards").doc(uid);
  const [initialAttributionSnapshot, initialProfileSnapshot] = await Promise.all([
    attributionRef.get(),
    profileRef.get()
  ]);
  if (!initialAttributionSnapshot.exists) {
    return { eligible: false, awarded: false };
  }
  if (initialAttributionSnapshot.data().status === "qualified") {
    return { eligible: true, awarded: false, duplicate: true };
  }
  if (!initialProfileSnapshot.exists ||
      !["Buyer", "Vendor"].includes(initialProfileSnapshot.data().role) ||
      !profileIsChatReady(uid, initialProfileSnapshot.data())) {
    return { eligible: true, awarded: false, profileComplete: false };
  }
  const photoPath = initialProfileSnapshot.data().profilePhotoPath;
  try {
    const [metadata] = await getStorage().bucket().file(photoPath).getMetadata();
    if (!/^image\/(jpeg|png|webp|gif)$/.test(metadata.contentType || "") ||
        !Number.isFinite(Number(metadata.size)) ||
        Number(metadata.size) <= 0 || Number(metadata.size) > 5 * 1024 * 1024) {
      return { eligible: true, awarded: false, profileComplete: false };
    }
  } catch (error) {
    if (error.code === 404) {
      return { eligible: true, awarded: false, profileComplete: false };
    }
    throw error;
  }

  let result = { eligible: true, awarded: false };
  await db.runTransaction(async transaction => {
    result = { eligible: true, awarded: false };
    const [profileSnapshot, attributionSnapshot, awardSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(attributionRef),
      transaction.get(awardRef)
    ]);
    if (!attributionSnapshot.exists) {
      result = { eligible: false, awarded: false };
      return;
    }
    const attribution = attributionSnapshot.data();
    const referrerUid = attribution.referrerUid;
    if (typeof referrerUid !== "string" || referrerUid === uid) {
      throw new HttpsError("failed-precondition", "The referral record could not be verified.");
    }
    if (awardSnapshot.exists || attribution.status === "qualified") {
      result = { eligible: true, awarded: false, duplicate: true };
      return;
    }
    if (attribution.status !== "pending") {
      throw new HttpsError("failed-precondition", "The referral is not awaiting qualification.");
    }
    if (!profileSnapshot.exists || !["Buyer", "Vendor"].includes(profileSnapshot.data().role) ||
        !profileIsChatReady(uid, profileSnapshot.data()) ||
        profileSnapshot.data().profilePhotoPath !== photoPath) {
      result = { eligible: true, awarded: false, profileComplete: false };
      return;
    }

    const referrerProfileRef = db.collection("users").doc(referrerUid);
    const referrerWalletRef = accountWalletRef(referrerUid);
    const referredWalletRef = accountWalletRef(uid);
    const [referrerProfileSnapshot, referrerWalletSnapshot, referredWalletSnapshot] =
      await Promise.all([
        transaction.get(referrerProfileRef),
        transaction.get(referrerWalletRef),
        transaction.get(referredWalletRef)
      ]);
    if (!referrerProfileSnapshot.exists ||
        !["Buyer", "Vendor"].includes(referrerProfileSnapshot.data().role)) {
      throw new HttpsError("failed-precondition", "The referring member's account could not be verified.");
    }

    const referrerWallet = normalizedWallet(referrerWalletSnapshot.data());
    const referredWallet = normalizedWallet(referredWalletSnapshot.data());
    const referredCoinsRemaining = referredWallet.coins + REFERRED_USER_REFERRAL_BONUS;
    if (!Number.isSafeInteger((referrerWallet.coins + REFERRER_REFERRAL_BONUS) * 2) ||
        !Number.isSafeInteger(referredCoinsRemaining * 2)) {
      throw new HttpsError("failed-precondition", "The referral wallet balances could not be updated.");
    }
    transaction.set(referrerWalletRef, {
      ...referrerWallet,
      coins: referrerWallet.coins + REFERRER_REFERRAL_BONUS,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(referredWalletRef, {
      ...referredWallet,
      coins: referredCoinsRemaining,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(awardRef, {
      referrerUid,
      referredUid: uid,
      referralCode: attribution.referralCode,
      referrerBonusCoins: REFERRER_REFERRAL_BONUS,
      referredUserBonusCoins: REFERRED_USER_REFERRAL_BONUS,
      awardedAt: FieldValue.serverTimestamp()
    });
    transaction.update(attributionRef, {
      status: "qualified",
      qualifiedAt: FieldValue.serverTimestamp()
    });
    result = {
      eligible: true,
      awarded: true,
      referrerBonusCoins: REFERRER_REFERRAL_BONUS,
      referredUserBonusCoins: REFERRED_USER_REFERRAL_BONUS,
      referredCoinsRemaining
    };
  });
  return result;
}

exports.completeReferralQualification = onCall(async request => {
  const auth = requireVerifiedUser(request);
  return qualifyReferral(auth.uid);
});

async function qualifyReferralForVerifiedAccount(uid) {
  const attribution = await db.collection("referralAttributions").doc(uid).get();
  if (!attribution.exists || attribution.data().status !== "pending") return;
  const user = await getAuth().getUser(uid);
  if (!user.disabled && (user.emailVerified || user.phoneNumber)) {
    await qualifyReferral(uid);
  }
}

exports.processReferralProfileCompletion = onDocumentWritten(
  { document: "users/{userId}", retry: true },
  async event => {
    if (!event.data?.after.exists) return;
    await qualifyReferralForVerifiedAccount(event.params.userId);
  }
);

exports.processReferralAttribution = onDocumentCreated(
  { document: "referralAttributions/{userId}", retry: true },
  async event => {
    if (!event.data) return;
    await qualifyReferralForVerifiedAccount(event.params.userId);
  }
);

function addOneUtcCalendarMonth(date) {
  const result = new Date(date);
  const originalDay = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + 1);
  const lastDayOfMonth = new Date(Date.UTC(
    result.getUTCFullYear(),
    result.getUTCMonth() + 1,
    0
  )).getUTCDate();
  result.setUTCDate(Math.min(originalDay, lastDayOfMonth));
  return result;
}

function timestampMillis(value) {
  if (typeof value?.toMillis === "function") return value.toMillis();
  return value instanceof Date ? value.getTime() : 0;
}

function isReactionUndoable(reaction, now) {
  const createdAtMs = timestampMillis(reaction?.createdAt);
  return createdAtMs > 0
    && createdAtMs <= now
    && now < createdAtMs + REACTION_UNDO_WINDOW_MS;
}

async function markPurchaseFailed(purchaseRef, purchase, txRef) {
  await db.runTransaction(async transaction => {
    const purchaseSnapshot = await transaction.get(purchaseRef);
    if (!purchaseSnapshot.exists || purchaseSnapshot.data().status !== "pending") return;
    let usageSnapshot = null;
    let usageRef = null;
    if (purchase.product === "quizPlayPack") {
      usageRef = dailyQuizUsageRef(purchase.uid, purchase.quizDayKey);
      usageSnapshot = await transaction.get(usageRef);
    }
    transaction.update(purchaseRef, { status: "failed" });
    if (usageSnapshot?.data()?.extraPackPurchaseRef === txRef) {
      transaction.set(usageRef, {
        extraPackPurchaseRef: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
  });
}

function shuffle(values) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

async function ensureDefaultQuizQuestion() {
  const questionsRef = db.collection("quizQuestions");
  const defaultQuestionRef = questionsRef.doc("default-gsm-basics");
  await db.runTransaction(async transaction => {
    const existingQuestions = await transaction.get(questionsRef.limit(1));
    if (!existingQuestions.empty) return;

    transaction.create(defaultQuestionRef, {
      question: "Which component stores electrical energy to power a mobile phone when it is unplugged?",
      options: ["Battery", "SIM card", "Antenna", "Speaker"],
      correctOption: 0,
      enabled: true,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
}

async function ensurePurchaseIsVerified(txRef, transactionId, secretKey) {
  if (typeof txRef !== "string" || typeof transactionId !== "string") {
    throw new HttpsError("invalid-argument", "The payment reference is incomplete.");
  }
  const purchaseRef = db.collection("walletPurchases").doc(txRef);
  const purchaseSnapshot = await purchaseRef.get();
  if (!purchaseSnapshot.exists) {
    throw new HttpsError("not-found", "The payment reference was not found.");
  }
  const purchase = purchaseSnapshot.data();
  const response = await fetch(
    `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
    { headers: { Authorization: `Bearer ${secretKey}` } }
  );
  const verification = await response.json();
  const payment = verification.data;
  if (!response.ok || verification.status !== "success" ||
      payment?.status !== "successful" ||
      payment.tx_ref !== txRef ||
      payment.currency !== purchase.currency ||
      Math.round(Number(payment.amount) * 100) !== Math.round(purchase.amount * 100) ||
      String(payment.customer?.email || "").toLowerCase() !== purchase.email.toLowerCase()) {
    logger.warn("Flutterwave payment did not match the pending purchase.", { txRef });
    throw new HttpsError("failed-precondition", "The payment could not be verified against this purchase.");
  }

  await db.runTransaction(async transaction => {
    const currentPurchaseSnapshot = await transaction.get(purchaseRef);
    if (!currentPurchaseSnapshot.exists) {
      throw new HttpsError("not-found", "The payment reference was not found.");
    }
    const currentPurchase = currentPurchaseSnapshot.data();
    if (currentPurchase.status === "paid") return;
    if (currentPurchase.status !== "pending") {
      throw new HttpsError("failed-precondition", "This purchase is no longer pending.");
    }

    const walletRef = accountWalletRef(currentPurchase.uid);
    const walletSnapshot = await transaction.get(walletRef);
    const wallet = normalizedWallet(walletSnapshot.data());
    const update = {
      ...wallet,
      updatedAt: FieldValue.serverTimestamp()
    };

    if (currentPurchase.product === "lovePack") update.loves += PURCHASES.lovePack.loves;
    if (currentPurchase.product === "hatePack") update.hates += PURCHASES.hatePack.hates;
    if (currentPurchase.product === "chatCoins12") update.coins += PURCHASES.chatCoins12.coins;
    if (currentPurchase.product === "chatCoins50") update.coins += PURCHASES.chatCoins50.coins;
    if (currentPurchase.product === "chatCoins350") update.coins += PURCHASES.chatCoins350.coins;

    if (currentPurchase.product === "quizPlayPack") {
      const usageRef = dailyQuizUsageRef(currentPurchase.uid, currentPurchase.quizDayKey);
      const usageSnapshot = await transaction.get(usageRef);
      if (!usageSnapshot.exists ||
          usageSnapshot.data().extraPackPurchaseRef !== txRef ||
          usageSnapshot.data().extraPackPurchased === true) {
        throw new HttpsError("failed-precondition", "This weekly quiz-play purchase is no longer available.");
      }
      transaction.set(usageRef, {
        extraPackPurchased: true,
        extraPackPurchaseRef: FieldValue.delete(),
        extraPackGrantedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    transaction.set(walletRef, update, { merge: true });
    transaction.update(purchaseRef, {
      status: "paid",
      flutterwaveTransactionId: transactionId,
      verifiedAt: FieldValue.serverTimestamp()
    });
  });

  return { verified: true, product: purchase.product };
}

exports.beginWalletPurchase = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const product = request.data?.product;
    const purchaseDetails = typeof product === "string" &&
      Object.prototype.hasOwnProperty.call(PURCHASES, product)
      ? PURCHASES[product]
      : null;
    const verifiedEmail = auth.token.email_verified === true &&
      typeof auth.token.email === "string"
      ? auth.token.email.trim()
      : "";
    const checkoutEmail = typeof request.data?.checkoutEmail === "string"
      ? request.data.checkoutEmail.trim()
      : "";
    const email = verifiedEmail || checkoutEmail;
    if (!purchaseDetails) {
      throw new HttpsError("invalid-argument", "Choose a valid wallet package.");
    }
    if (product === "lovePack") {
      throw new HttpsError("failed-precondition", "Love credit purchases are no longer available.");
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new HttpsError("failed-precondition", "Enter an email address for your Flutterwave receipt.");
    }

    const txRef = `wallet-${crypto.randomUUID()}`;
    const purchaseRef = db.collection("walletPurchases").doc(txRef);
    const now = Date.now();
    const quizDayKey = quizRewardWeekKey(now);
    const purchaseData = {
      uid: auth.uid,
      email,
      product,
      amount: purchaseDetails.amount,
      currency: purchaseDetails.currency,
      status: "pending",
      createdAt: FieldValue.serverTimestamp()
    };
    if (product === "quizPlayPack") {
      purchaseData.quizDayKey = quizDayKey;
      const usageRef = dailyQuizUsageRef(auth.uid, quizDayKey);
      let existingCheckoutUrl = null;
      await db.runTransaction(async transaction => {
        const usageSnapshot = await transaction.get(usageRef);
        const usage = usageSnapshot.data() || {};
        if (usage.extraPackPurchased === true) {
          throw new HttpsError("failed-precondition", "You have already purchased this week's extra quiz plays.");
        }
        if (typeof usage.extraPackPurchaseRef === "string") {
          const existingPurchaseRef = db.collection("walletPurchases").doc(usage.extraPackPurchaseRef);
          const existingPurchase = await transaction.get(existingPurchaseRef);
          if (existingPurchase.exists &&
              existingPurchase.data().status === "pending" &&
              typeof existingPurchase.data().checkoutUrl === "string") {
            existingCheckoutUrl = existingPurchase.data().checkoutUrl;
            return;
          }
          if (existingPurchase.exists && existingPurchase.data().status === "pending") {
            throw new HttpsError("failed-precondition", "Your weekly quiz-play checkout is starting. Please try again shortly.");
          }
        }
        transaction.create(purchaseRef, purchaseData);
        transaction.set(usageRef, {
          extraPackPurchaseRef: txRef,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      });
      if (existingCheckoutUrl) return { checkoutUrl: existingCheckoutUrl };
    } else {
      await purchaseRef.create(purchaseData);
    }

    try {
      const response = await fetch("https://api.flutterwave.com/v3/payments", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${FLW_SECRET_KEY.value()}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          tx_ref: txRef,
          amount: purchaseDetails.amount,
          currency: purchaseDetails.currency,
          redirect_url: PAYMENT_REDIRECT_URL,
          customer: {
            email,
            name: typeof auth.token.name === "string" ? auth.token.name : "Marketplace member"
          },
          customizations: {
            title: product.startsWith("chatCoins") ? "Golden Chat coins" : "Golden Eagle wallet",
            description: product === "quizPlayPack"
              ? "Three extra GSM quiz plays for this week"
              : product.startsWith("chatCoins")
                ? `${purchaseDetails.coins} Golden Chat coins`
                : "Marketplace reaction credits"
          }
        }),
        signal: AbortSignal.timeout(15000)
      });
      const checkout = await response.json();
      const checkoutUrl = checkout.data?.link;
      const parsedCheckoutUrl = typeof checkoutUrl === "string" ? new URL(checkoutUrl) : null;
      if (!response.ok || checkout.status !== "success" ||
          !parsedCheckoutUrl ||
          parsedCheckoutUrl.protocol !== "https:" ||
          parsedCheckoutUrl.hostname !== "checkout.flutterwave.com") {
        logger.error("Flutterwave checkout could not be initialized.", {
          txRef,
          status: response.status
        });
        await markPurchaseFailed(purchaseRef, purchaseData, txRef);
        throw new HttpsError("unavailable", "Flutterwave could not start checkout.");
      }
      await purchaseRef.update({ checkoutUrl });
      return { checkoutUrl, txRef };
    } catch (error) {
      if (!(error instanceof HttpsError)) {
        await markPurchaseFailed(purchaseRef, purchaseData, txRef);
        logger.error("Unable to initialize Flutterwave checkout.", { txRef, error });
      }
      throw error instanceof HttpsError
        ? error
        : new HttpsError("unavailable", "Payment checkout could not be started.");
    }
  }
);

exports.verifyWalletPayment = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const txRef = request.data?.txRef;
    const transactionId = request.data?.transactionId;
    const expectedProduct = request.data?.expectedProduct;
    if (typeof txRef !== "string" || !txRef.startsWith("wallet-")) {
      throw new HttpsError("invalid-argument", "The payment reference is invalid.");
    }
    if (expectedProduct !== undefined && expectedProduct !== "goldenChatCoins") {
      throw new HttpsError("invalid-argument", "The requested payment type is invalid.");
    }
    const purchaseSnapshot = await db.collection("walletPurchases").doc(txRef).get();
    if (!purchaseSnapshot.exists || purchaseSnapshot.data().uid !== auth.uid) {
      throw new HttpsError("not-found", "This payment does not belong to your account.");
    }
    if (expectedProduct === "goldenChatCoins" &&
        !["chatCoins12", "chatCoins50", "chatCoins350"].includes(purchaseSnapshot.data().product)) {
      throw new HttpsError("failed-precondition", "This receipt is not for a Golden Chat coin purchase.");
    }
    return ensurePurchaseIsVerified(txRef, transactionId, FLW_SECRET_KEY.value());
  }
);

exports.flutterwaveWalletWebhook = onRequest(
  { secrets: [FLW_SECRET_KEY, FLW_SECRET_HASH], invoker: "public" },
  async (request, response) => {
    if (request.method && request.method !== "POST") {
      response.status(405).send("Method not allowed.");
      return;
    }
    if (!webhookSignatureIsValid(request)) {
      response.status(401).send("Invalid webhook signature.");
      return;
    }
    const txRef = request.body?.data?.tx_ref;
    const transactionId = request.body?.data?.id;
    if (typeof txRef === "string" && txRef.startsWith("cash-wallet-funding-")) {
      try {
        const payment = await verifyFlutterwaveWebhookTransaction(String(transactionId || ""), txRef);
        const result = await fulfillWalletFundingWebhook(payment, String(transactionId || ""), txRef);
        response.status(200).send(result.handled ? "Wallet funding processed." : "Ignored reference.");
      } catch (error) {
        logger.error("Flutterwave wallet funding webhook failed.", {
          txRef, transactionId, message: error.message
        });
        response.status(200).send("Wallet funding acknowledged for reconciliation.");
      }
      return;
    }
    if (process.env.GCLOUD_PROJECT === "golden-eagle-marketplace" ||
        process.env.ESCROW_LIVE_WEBHOOK_ENABLED === "true") {
      try {
        if (await routeEscrowWebhookEvent(request.body, FLW_SECRET_KEY.value())) {
          response.status(200).send("Escrow event processed.");
          return;
        }
      } catch (error) {
        logger.error("Flutterwave escrow webhook requires reconciliation.", { txRef, error });
        response.status(500).send("Escrow event requires reconciliation.");
        return;
      }
    }
    try {
      if (typeof txRef !== "string" || !txRef.startsWith("wallet-")) {
        response.status(200).send("Ignored reference.");
        return;
      }
      await ensurePurchaseIsVerified(
        txRef,
        String(transactionId || ""),
        FLW_SECRET_KEY.value()
      );
      response.status(200).send("Payment verified.");
    } catch (error) {
      logger.error("Flutterwave webhook payment verification failed.", { txRef, error });
      response.status(error instanceof HttpsError ? 400 : 500).send("Payment verification failed.");
    }
  }
);

function webhookSignatureIsValid(request) {
  const configuredHash = FLW_SECRET_HASH.value();
  if (typeof configuredHash !== "string" || !configuredHash) return false;
  const verifHash = String(request.get("verif-hash") || "");
  if (verifHash) {
    const supplied = Buffer.from(verifHash);
    const expected = Buffer.from(configuredHash);
    return supplied.length === expected.length &&
      crypto.timingSafeEqual(supplied, expected);
  }
  const signature = String(request.get("flutterwave-signature") || "")
    .replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(signature)) return false;
  const rawBody = Buffer.isBuffer(request.rawBody)
    ? request.rawBody
    : Buffer.from(JSON.stringify(request.body || {}));
  const expected = crypto.createHmac("sha256", configuredHash)
    .update(rawBody).digest("hex");
  const supplied = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return supplied.length === expectedBuffer.length &&
    crypto.timingSafeEqual(supplied, expectedBuffer);
}

async function verifyFlutterwaveWebhookTransaction(transactionId, txRef) {
  if (!/^\d{1,32}$/.test(transactionId) || typeof txRef !== "string" ||
      txRef.length > 300) {
    throw new HttpsError("invalid-argument", "The webhook transaction details are invalid.");
  }
  const response = await fetch(
    `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
    {
      headers: { Authorization: `Bearer ${FLW_SECRET_KEY.value()}` },
      signal: AbortSignal.timeout(15000)
    }
  );
  const verification = await response.json();
  const payment = verification?.data;
  if (!response.ok || verification.status !== "success" ||
      String(payment?.id || "") !== transactionId ||
      payment?.status !== "successful" || payment?.tx_ref !== txRef) {
    throw new HttpsError("failed-precondition",
      "The webhook payment could not be re-verified.");
  }
  return payment;
}

async function reconcileFlutterwaveWalletInflows(uid) {
  const walletRef = db.collection("cashWallets").doc(uid);
  const walletSnapshot = await walletRef.get();
  const wallet = walletSnapshot.data();
  if (!walletSnapshot.exists || wallet?.status !== "ACTIVE" ||
      typeof wallet.fundingTxRef !== "string") {
    throw new HttpsError("failed-precondition", "Activate your NGN wallet before refreshing inflows.");
  }
  const account = await getAuth().getUser(uid);
  const email = String(account.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("failed-precondition", "A valid account email is required to reconcile inflows.");
  }
  const refs = [wallet.fundingTxRef, wallet.flwRef, wallet.orderRef]
    .filter(value => typeof value === "string" && value);
  const accountNumber = String(wallet.accountNumber || "");
  const today = new Date();
  const fromDate = new Date(today.getTime() - 31 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const toDate = today.toISOString().slice(0, 10);
  const url = new URL("https://api.flutterwave.com/v3/transactions");
  url.search = new URLSearchParams({
    from: fromDate,
    to: toDate,
    customer_email: email,
    status: "successful",
    currency: "NGN",
    page: "1"
  }).toString();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${FLW_SECRET_KEY.value()}` },
    signal: AbortSignal.timeout(20000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status !== "success") {
    throw new HttpsError("unavailable",
      "Flutterwave inflow reconciliation is temporarily unavailable. Retry shortly.");
  }
  const transactions = Array.isArray(payload.data) ? payload.data : [];
  const matchingTokens = [accountNumber, ...refs].filter(Boolean);
  const candidates = transactions.filter(transaction => {
    if (transaction.status !== "successful" || transaction.currency !== "NGN" ||
        !/^\d{1,32}$/.test(String(transaction.id || ""))) return false;
    if (refs.includes(String(transaction.tx_ref || ""))) return true;
    if (!matchingTokens.length) return false;
    const serialized = JSON.stringify(transaction).toLowerCase();
    return matchingTokens.some(token => serialized.includes(String(token).toLowerCase()));
  });
  let credited = 0;
  for (const candidate of candidates) {
    const transactionId = String(candidate.id);
    const payment = await verifyFlutterwaveWebhookTransaction(
      transactionId, String(candidate.tx_ref || wallet.fundingTxRef)
    );
    const matchesWallet = refs.includes(String(payment.tx_ref || "")) ||
      matchingTokens.some(token =>
        JSON.stringify(payment).toLowerCase().includes(String(token).toLowerCase()));
    if (!matchesWallet) continue;
    const result = await fulfillWalletFundingWebhook(
      payment, transactionId, wallet.fundingTxRef
    );
    if (result.handled && !result.duplicate) credited += 1;
  }
  const refreshed = await walletRef.get();
  return {
    checked: transactions.length,
    matched: candidates.length,
    credited,
    wallet: safeWalletView(refreshed.data())
  };
}

exports.reconcileWalletFunding = onCall(
  { secrets: [FLW_SECRET_KEY], timeoutSeconds: 45 },
  async request => {
    const auth = requireVerifiedUser(request);
    return reconcileFlutterwaveWalletInflows(auth.uid);
  }
);

function parseFootballVipTxRef(txRef) {
  const match = /^vip_(7d|30d)_(.+)_([0-9]+)_([a-z0-9]+)$/.exec(txRef);
  return match ? { planId: match[1], uid: match[2] } : null;
}

async function fulfillFootballVipWebhook(payment, transactionId, txRef) {
  const parsed = parseFootballVipTxRef(txRef);
  const plan = FOOTBALL_VIP_PLANS[parsed?.planId];
  if (!parsed || !plan || payment.currency !== "NGN" ||
      Math.round(Number(payment.amount) * 100) !== plan.amount * 100) {
    throw new HttpsError("failed-precondition", "The VIP webhook payment does not match a plan.");
  }
  const account = await getAuth().getUser(parsed.uid);
  if (!account.email ||
      String(payment.customer?.email || "").toLowerCase() !== account.email.toLowerCase()) {
    throw new HttpsError("failed-precondition", "The VIP payment email does not match the account.");
  }
  const transactionRef = db.collection("footballVipTransactions").doc(txRef);
  const userRef = db.collection("users").doc(parsed.uid);
  const statsRef = db.collection("footballPredictionStats").doc(parsed.uid);
  let duplicate = false;
  await db.runTransaction(async transaction => {
    const [usedPayment, userSnapshot, statsSnapshot] =
      await Promise.all([
        transaction.get(transactionRef),
        transaction.get(userRef),
        transaction.get(statsRef)
      ]);
    if (usedPayment.exists) {
      duplicate = true;
      return;
    }
    if (!userSnapshot.exists) {
      throw new HttpsError("failed-precondition", "The VIP account profile is missing.");
    }
    const expiresAtMs = Math.max(Date.now(),
      timestampMillis(userSnapshot.data().vipExpiresAt)) + plan.durationMs;
    const stats = statsSnapshot.data() || {};
    const starterAlreadyClaimed = stats.starterGrantClaimed === true ||
      stats.starterPointsGranted === true;
    const currentPoints = (Number.isSafeInteger(stats.points) ? stats.points : 0) +
      (starterAlreadyClaimed ? 0 : 100);
    transaction.create(transactionRef, {
      uid: parsed.uid,
      plan: parsed.planId,
      amount: plan.amount,
      currency: "NGN",
      transactionId,
      txRef,
      fanPointsGranted: 50,
      verifiedAt: FieldValue.serverTimestamp()
    });
    transaction.set(userRef, {
      vipActive: true,
      vipTier: parsed.planId,
      vipExpiresAt: Timestamp.fromMillis(expiresAtMs),
      vipTxRef: txRef,
      vipActivatedAt: FieldValue.serverTimestamp(),
      lastVipFanPointsGrantTxRef: txRef,
      lastVipFanPointsGrantAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(statsRef, {
      points: currentPoints + 50,
      starterGrantClaimed: true,
      starterPointsGranted: true,
      correct: Number.isSafeInteger(stats.correct) ? stats.correct : 0,
      streak: Number.isSafeInteger(stats.streak) ? stats.streak : 0,
      lastVipFanPointsGrantTxRef: txRef,
      lastVipFanPointsGrantAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...(!statsSnapshot.exists ? { createdAt: FieldValue.serverTimestamp() } : {})
    }, { merge: true });
  });
  return { kind: "vip", duplicate };
}

async function parseMarketplaceBoostTxRef(txRef) {
  const match = /^boost_(.+)_([A-Za-z0-9_-]+)_([0-9]+)_([a-z0-9]+)$/.exec(txRef);
  if (!match) return null;
  const prefix = match[1] + "_" + match[2];
  const parts = prefix.split("_");
  for (let index = 1; index < parts.length; index += 1) {
    const productId = parts.slice(0, index).join("_");
    const uid = parts.slice(index).join("_");
    const product = await db.collection("products").doc(productId).get();
    if (product.exists && product.data().ownerUid === uid) {
      return { productId, uid };
    }
  }
  return null;
}

async function fulfillMarketplaceBoostWebhook(payment, transactionId, txRef) {
  const parsed = await parseMarketplaceBoostTxRef(txRef);
  if (!parsed || payment.currency !== "NGN" ||
      !Number.isFinite(Number(payment.amount)) ||
      Number(payment.amount) < PAID_PRODUCT_BOOST_AMOUNT) {
    throw new HttpsError("failed-precondition",
      "The marketplace boost webhook payment is invalid.");
  }
  const account = await getAuth().getUser(parsed.uid);
  if (!account.email ||
      String(payment.customer?.email || "").toLowerCase() !== account.email.toLowerCase()) {
    throw new HttpsError("failed-precondition",
      "The boost payment email does not match the vendor.");
  }
  const paymentRef = db.collection("marketplaceBoostPayments").doc(txRef);
  const productRef = db.collection("products").doc(parsed.productId);
  let duplicate = false;
  await db.runTransaction(async transaction => {
    const [usedPayment, productSnapshot] =
      await Promise.all([transaction.get(paymentRef), transaction.get(productRef)]);
    if (usedPayment.exists) {
      duplicate = true;
      return;
    }
    if (!productSnapshot.exists || productSnapshot.data().ownerUid !== parsed.uid) {
      throw new HttpsError("failed-precondition", "The boosted listing no longer belongs to the vendor.");
    }
    const boostExpiresAtMs = Math.max(Date.now(),
      timestampMillis(productSnapshot.data().boostExpiresAt)) +
      PAID_PRODUCT_BOOST_DURATION_MS;
    const boostExpiresAt = Timestamp.fromMillis(boostExpiresAtMs);
    transaction.create(paymentRef, {
      uid: parsed.uid,
      productId: parsed.productId,
      txRef,
      transactionId,
      amount: Number(payment.amount),
      currency: "NGN",
      verifiedAt: FieldValue.serverTimestamp()
    });
    transaction.update(productRef, {
      boosted: true,
      boostExpiresAt,
      boostedUntil: boostExpiresAt,
      boostedBy: parsed.uid,
      boostedAt: FieldValue.serverTimestamp()
    });
  });
  return { kind: "boost", duplicate };
}

function walletOperationId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{20,128}$/.test(value)) {
    throw new HttpsError("invalid-argument", "A valid operation ID is required.");
  }
  return value;
}

function walletAmountKobo(value) {
  return escrowAmountKobo(value);
}

function walletTransferKey() {
  const key = FLW_SECRET_KEY.value();
  if (typeof key !== "string" || !/^FLWSECK-[A-Za-z0-9._-]+$/.test(key) ||
      key.startsWith("FLWSECK_TEST-")) {
    throw new HttpsError("failed-precondition",
      "Configure a live Flutterwave wallet secret key for withdrawals.");
  }
  return key;
}

function walletBalance(snapshot) {
  const balanceKobo = snapshot.exists ? snapshot.data()?.balanceKobo : 0;
  if (!Number.isSafeInteger(balanceKobo) || balanceKobo < 0) {
    throw new HttpsError("failed-precondition", "The cash wallet ledger needs reconciliation.");
  }
  return balanceKobo;
}

function walletFundingTxRef(uid) {
  const digest = crypto.createHash("sha256").update(uid).digest("hex");
  return `cash-wallet-funding-${digest.slice(0, 40)}`;
}

function safeWalletView(wallet) {
  return {
    accountNumber: wallet.accountNumber,
    bankName: wallet.bankName,
    accountName: wallet.accountName,
    flwRef: wallet.flwRef,
    orderRef: wallet.orderRef,
    accountReference: wallet.orderRef || wallet.flwRef || wallet.fundingTxRef || "",
    pinSet: wallet.pinSet === true,
    currency: "NGN",
    balanceKobo: Number.isSafeInteger(wallet.balanceKobo) ? wallet.balanceKobo : 0,
    status: wallet.status
  };
}

async function walletLedgerForUser(uid) {
  const snapshot = await db.collection("walletLedger")
    .where("uid", "==", uid)
    .orderBy("createdAt", "desc")
    .limit(25)
    .get();
  return snapshot.docs.map(doc => {
    const entry = doc.data();
    const createdAt = entry.createdAt?.toDate?.();
    return {
      id: doc.id,
      type: typeof entry.type === "string" ? entry.type : "ACTIVITY",
      amountKobo: Number.isSafeInteger(entry.amountKobo) ? entry.amountKobo : 0,
      balanceAfterKobo: Number.isSafeInteger(entry.balanceAfterKobo)
        ? entry.balanceAfterKobo : null,
      txRef: typeof entry.txRef === "string" ? entry.txRef : null,
      buyerId: typeof entry.buyerId === "string" ? entry.buyerId : null,
      buyerName: typeof entry.buyerName === "string" ? entry.buyerName : null,
      orderId: typeof entry.orderId === "string" ? entry.orderId : null,
      pickupCode: typeof entry.pickupCode === "string" ? entry.pickupCode : null,
      withdrawalId: typeof entry.withdrawalId === "string" ? entry.withdrawalId : null,
      createdAt: createdAt instanceof Date && !Number.isNaN(createdAt.getTime())
        ? createdAt.toISOString() : null
    };
  });
}

async function fetchNigerianBanks(secret) {
  const response = await fetch("https://api.flutterwave.com/v3/banks/NG", {
    headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not load Nigerian banks.");
  const result = await response.json();
  if (result.status !== "success" || !Array.isArray(result.data)) {
    throw new HttpsError("unavailable", "Flutterwave returned an invalid bank list.");
  }
  const banks = result.data.filter(bank => typeof bank?.code === "string" &&
    /^\d{3,6}$/.test(bank.code) && typeof bank.name === "string" &&
    bank.name.trim() && bank.name.length <= 200)
    .map(bank => ({ code: bank.code, name: bank.name.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!banks.length) throw new HttpsError("unavailable", "Flutterwave returned no supported banks.");
  return banks;
}

function committedPinFailure(result) {
  if (result.valid) return null;
  if (result.locked) {
    return new HttpsError("failed-precondition",
      `Wallet PIN is temporarily locked. Try again after ${new Date(result.lockedUntilMs).toISOString()}.`);
  }
  return new HttpsError("permission-denied", "The wallet PIN is incorrect.");
}

async function verifyWalletPin(uid, pin) {
  try {
    assertPin(pin);
  } catch (error) {
    throw new HttpsError("invalid-argument", "Wallet PIN must contain 4 to 6 digits.");
  }
  const ref = db.collection("walletPins").doc(uid);
  const result = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new HttpsError("failed-precondition", "Set a wallet PIN first.");
    const attempt = walletPinAttempt(snapshot.data(), pin);
    if (attempt.changed) transaction.update(ref, {
      failedAttempts: attempt.record.failedAttempts,
      lockedUntilMs: attempt.record.lockedUntilMs,
      updatedAt: FieldValue.serverTimestamp()
    });
    return attempt;
  });
  const failure = committedPinFailure(result);
  if (failure) throw failure;
  return true;
}

function requireWalletPinInput(pin) {
  try {
    return assertPin(pin);
  } catch (error) {
    throw new HttpsError("invalid-argument", "Wallet PIN must contain 4 to 6 digits.");
  }
}

exports.getWalletOverview = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const [wallet, ledger] = await Promise.all([
    db.collection("cashWallets").doc(auth.uid).get(),
    walletLedgerForUser(auth.uid)
  ]);
  if (!wallet.exists) {
    return {
      exists: false,
      status: "NOT_CREATED",
      currency: "NGN",
      balanceKobo: 0,
      pinSet: false,
      ledger
    };
  }
  return { exists: true, ...safeWalletView(wallet.data()), ledger };
});

exports.getWalletBanks = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    requireVerifiedUser(request);
    return { banks: await fetchNigerianBanks(FLW_SECRET_KEY.value()) };
  }
);

async function resolveFlutterwaveBankAccount(bankCode, accountNumber, secret) {
  if (!/^\d{3,6}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) {
    throw new HttpsError("invalid-argument",
      "Enter a valid Nigerian bank code and 10-digit account number.");
  }
  const response = await fetch("https://api.flutterwave.com/v3/accounts/resolve", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ account_bank: bankCode, account_number: accountNumber }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => ({}));
  const diagnostic = providerTransferDiagnostic(
    response.status, result, "Flutterwave could not verify the bank account."
  );
  const accountName = String(result.data?.account_name || "").trim().replace(/\s+/g, " ");
  if (!response.ok || result.status !== "success" ||
      String(result.data?.account_number || "") !== accountNumber ||
      !accountName || accountName.length > 200) {
    logger.error("Flutterwave wallet beneficiary resolution failed.", {
      providerHttpStatus: diagnostic.providerHttpStatus,
      providerStatus: diagnostic.providerStatus,
      providerErrorCode: diagnostic.providerErrorCode,
      providerErrorMessage: diagnostic.providerErrorMessage
    });
    if (/IP whitelisting|whitelist(?:ed|ing)? IP|access this service/i
      .test(diagnostic.providerErrorMessage)) {
      throw new HttpsError("unavailable",
        "Bank account verification is temporarily unavailable while Flutterwave enables " +
        "the approved static IP. Please try again after the allowlist is confirmed.");
    }
    throw new HttpsError("failed-precondition",
      diagnostic.providerErrorMessage || "Flutterwave could not verify this bank account.");
  }
  return { bankCode, accountNumber, accountName };
}

exports.resolveWalletBeneficiary = onCall(
  {
    secrets: [FLW_SECRET_KEY],
    timeoutSeconds: 30,
    vpcConnector: "fw-connector",
    vpcConnectorEgressSettings: "ALL_TRAFFIC"
  },
  async request => {
    requireVerifiedUser(request);
    return resolveFlutterwaveBankAccount(
      String(request.data?.bankCode || ""),
      String(request.data?.accountNumber || ""),
      walletTransferKey()
    );
  }
);

exports.createUserWallet = onCall(
  { secrets: [FLW_SECRET_KEY], timeoutSeconds: 40 },
  async request => {
    const auth = requireVerifiedUser(request);
    const identifierType = request.data?.bvn !== undefined
      ? "bvn"
      : request.data?.nin !== undefined ? "nin" : null;
    const identifier = identifierType ? String(request.data[identifierType] || "").trim() : "";
    if (!identifierType || !/^\d{11}$/.test(identifier) ||
        (request.data?.bvn !== undefined && request.data?.nin !== undefined)) {
      throw new HttpsError("invalid-argument", "Provide either an 11-digit BVN or an 11-digit NIN.");
    }
    const [profileSnapshot, authUser] = await Promise.all([
      db.collection("users").doc(auth.uid).get(),
      getAuth().getUser(auth.uid)
    ]);
    if (!profileSnapshot.exists) throw new HttpsError("failed-precondition", "Complete your profile first.");
    const profile = profileSnapshot.data();
    const requestedAccountName = typeof request.data?.legalName === "string"
      ? request.data.legalName.trim().replace(/\s+/g, " ") : "";
    const accountName = requestedAccountName ||
      String(profile.accountName || profile.name || authUser.displayName || "").trim();
    const email = String(auth.token.email || authUser.email || profile.email || "").trim().toLowerCase();
    const requestedPhone = request.data?.phoneNumber ?? request.data?.phonenumber ??
      request.data?.phone ?? "";
    const phone = normalizeNigerianPhone(requestedPhone) ||
      normalizeNigerianPhone(auth.token.phone_number || authUser.phoneNumber ||
        profile.phoneNumber || profile.phonenumber || profile.phone || "");
    if (!accountName || accountName.length > 160 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !phone) {
      throw new HttpsError("failed-precondition",
        "A legal name, valid email, and valid Nigerian phone number are required for a static account.");
    }
    await profileSnapshot.ref.set({
      phoneNumber: phone,
      phonenumber: phone,
      phone,
      accountName,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    const names = accountName.split(/\s+/);
    const txRef = walletFundingTxRef(auth.uid);
    const walletRef = db.collection("cashWallets").doc(auth.uid);
    const mappingRef = db.collection("walletFundingRefs").doc(txRef);
    const existing = await db.runTransaction(async transaction => {
      const [wallet, mapping] = await Promise.all([
        transaction.get(walletRef), transaction.get(mappingRef)
      ]);
      if (wallet.exists && wallet.data().status === "ACTIVE") return safeWalletView(wallet.data());
      if (mapping.exists && mapping.data().uid !== auth.uid) {
        throw new HttpsError("failed-precondition", "The wallet funding reference needs reconciliation.");
      }
      transaction.set(walletRef, {
        balanceKobo: wallet.exists && Number.isSafeInteger(wallet.data().balanceKobo)
          ? wallet.data().balanceKobo : 0,
        currency: "NGN", status: "INITIALIZING", fundingTxRef: txRef,
        pinSet: wallet.exists && wallet.data().pinSet === true,
        createdAt: wallet.exists ? wallet.data().createdAt || FieldValue.serverTimestamp()
          : FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(mappingRef, {
        uid: auth.uid, txRef, createdAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return null;
    });
    if (existing) return existing;

    const response = await fetch("https://api.flutterwave.com/v3/virtual-account-numbers", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${FLW_SECRET_KEY.value()}`,
        "Content-Type": "application/json",
        "Idempotency-Key": txRef
      },
      body: JSON.stringify({
        is_permanent: true,
        tx_ref: txRef,
        email,
        phonenumber: phone,
        firstname: names[0],
        lastname: names.slice(1).join(" ") || names[0],
        narration: `Golden Eagle wallet ${accountName}`,
        [identifierType]: identifier
      }),
      signal: AbortSignal.timeout(20000)
    });
    const result = await response.json();
    const account = result.data || {};
    if (!response.ok || result.status !== "success" ||
        !/^\d{10}$/.test(String(account.account_number || "")) ||
        typeof account.bank_name !== "string" ||
        typeof account.flw_ref !== "string" ||
        typeof account.order_ref !== "string") {
      await walletRef.set({ status: "INITIALIZATION_FAILED",
        updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      logger.error("Flutterwave static account creation failed.", {
        uid: auth.uid, txRef, status: response.status
      });
      throw new HttpsError("unavailable", "Flutterwave could not create the static account. Retry safely.");
    }
    const saved = {
      balanceKobo: 0, currency: "NGN", status: "ACTIVE",
      fundingTxRef: txRef,
      accountNumber: String(account.account_number),
      bankName: account.bank_name,
      accountName,
      flwRef: account.flw_ref,
      orderRef: account.order_ref,
      updatedAt: FieldValue.serverTimestamp()
    };
    await db.runTransaction(async transaction => {
      const wallet = await transaction.get(walletRef);
      const current = wallet.data() || {};
      transaction.set(walletRef, {
        ...saved,
        balanceKobo: Number.isSafeInteger(current.balanceKobo) ? current.balanceKobo : 0,
        pinSet: current.pinSet === true
      }, { merge: true });
    });
    const completed = await walletRef.get();
    return safeWalletView(completed.data());
  }
);

exports.setWalletPin = onCall(async request => {
  const auth = requireVerifiedUser(request);
  let newPin;
  try {
    newPin = assertPin(request.data?.newPin);
  } catch (error) {
    throw new HttpsError("invalid-argument", "Wallet PIN must contain 4 to 6 digits.");
  }
  const pinRef = db.collection("walletPins").doc(auth.uid);
  const walletRef = db.collection("cashWallets").doc(auth.uid);
  const result = await db.runTransaction(async transaction => {
    const [snapshot, wallet] = await Promise.all([
      transaction.get(pinRef), transaction.get(walletRef)
    ]);
    if (!wallet.exists) {
      throw new HttpsError("failed-precondition", "Create your wallet before setting a PIN.");
    }
    if (!snapshot.exists) {
      transaction.create(pinRef, {
        ...hashWalletPin(newPin), failedAttempts: 0, lockedUntilMs: 0,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
      });
      transaction.update(walletRef, {
        pinSet: true, pinConfiguredAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return { valid: true, created: true };
    }
    const currentPin = request.data?.currentPin;
    if (typeof currentPin !== "string") {
      throw new HttpsError("invalid-argument", "Enter the current wallet PIN.");
    }
    requireWalletPinInput(currentPin);
    const attempt = walletPinAttempt(snapshot.data(), currentPin);
    if (!attempt.valid) {
      if (attempt.changed) transaction.update(pinRef, {
        failedAttempts: attempt.record.failedAttempts,
        lockedUntilMs: attempt.record.lockedUntilMs,
        updatedAt: FieldValue.serverTimestamp()
      });
      return attempt;
    }
    transaction.set(pinRef, {
      ...hashWalletPin(newPin), failedAttempts: 0, lockedUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.update(walletRef, {
      pinSet: true, pinConfiguredAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { valid: true, created: false };
  });
  const failure = committedPinFailure(result);
  if (failure) throw failure;
  return { configured: true, created: result.created === true };
});

exports.payWithWallet = onCall(async request => {
  const auth = requireVerifiedUser(request);
  requireWalletPinInput(request.data?.pin);
  const operationId = walletOperationId(request.data?.operationId);
  const txRef = request.data?.txRef;
  if (typeof txRef !== "string" || !/^escrow-[0-9a-f-]{36}$/i.test(txRef)) {
    throw new HttpsError("invalid-argument", "Choose a valid escrow payment.");
  }
  const expectedKobo = walletAmountKobo(request.data?.expectedAmount);
  const operationRef = db.collection("walletPayments").doc(
    crypto.createHash("sha256").update(`${auth.uid}\0${operationId}`).digest("hex")
  );
  const outcome = await db.runTransaction(async transaction => {
    const pinRef = db.collection("walletPins").doc(auth.uid);
    const walletRef = db.collection("cashWallets").doc(auth.uid);
    const pendingRef = db.collection("escrowPendingPayments").doc(txRef);
    const orderRef = db.collection("escrowOrders").doc(txRef);
    const transactionRef = db.collection("escrowPaymentTransactions").doc(operationRef.id);
    const [operation, pin, wallet, pending, order, claim] = await Promise.all([
      transaction.get(operationRef), transaction.get(pinRef), transaction.get(walletRef),
      transaction.get(pendingRef), transaction.get(orderRef), transaction.get(transactionRef)
    ]);
    if (!pin.exists) throw new HttpsError("failed-precondition", "Set a wallet PIN first.");
    const attempt = walletPinAttempt(pin.data(), request.data?.pin);
    if (!attempt.valid) {
      if (attempt.changed) transaction.update(pinRef, {
        failedAttempts: attempt.record.failedAttempts,
        lockedUntilMs: attempt.record.lockedUntilMs,
        updatedAt: FieldValue.serverTimestamp()
      });
      return attempt;
    }
    if (operation.exists) {
      if (operation.data().txRef !== txRef ||
          operation.data().amountKobo !== expectedKobo) {
        throw new HttpsError("already-exists", "This payment operation ID was already used.");
      }
      return { valid: true, alreadyPaid: true };
    }
    if (attempt.changed) transaction.update(pinRef, {
      failedAttempts: 0, lockedUntilMs: 0, updatedAt: FieldValue.serverTimestamp()
    });
    if (!wallet.exists || !pending.exists || !orderSnapshotIsAbsent(order) || claim.exists) {
      throw new HttpsError("failed-precondition", "The wallet payment needs reconciliation.");
    }
    const payment = pending.data();
    const availableKobo = walletBalance(wallet);
    if (payment.buyerUid !== auth.uid || payment.status !== "PENDING" ||
        payment.reservationStatus !== "HELD" ||
        payment.paymentMethod === "FLUTTERWAVE" ||
        !Number.isSafeInteger(payment.reservationExpiresAtMs) ||
        payment.reservationExpiresAtMs <= Date.now() ||
        escrowAmountKobo(payment.totalPaid) !== expectedKobo ||
        availableKobo < expectedKobo || payment.currency !== "NGN") {
      throw new HttpsError("failed-precondition",
        "The owned escrow payment is unavailable, expired, changed, or exceeds your balance.");
    }
    if (payment.voucherCode) {
      throw new HttpsError("failed-precondition",
        "Voucher escrow checkout must be paid through Flutterwave.");
    }
    transaction.update(walletRef, {
      balanceKobo: availableKobo - expectedKobo,
      updatedAt: FieldValue.serverTimestamp()
    });
    const orderData = {
      buyerUid: payment.buyerUid, vendorUid: payment.vendorUid,
      ...(Array.isArray(payment.items) ? { items: payment.items } : {}),
      productId: payment.productId, productTitle: payment.productTitle,
      productPrice: payment.productPrice, platformFee: payment.platformFee,
      ...(payment.fulfillment ? {
        fulfillment: payment.fulfillment, fulfillmentFee: payment.fulfillmentFee
      } : {}),
      totalPaid: payment.totalPaid, currency: "NGN",
      paymentMethod: "CASH_WALLET", walletOperationId: operationRef.id,
      status: "HELD_IN_ESCROW", createdAt: FieldValue.serverTimestamp()
    };
    transaction.create(orderRef, orderData);
    transaction.create(transactionRef, {
      txRef, paymentMethod: "CASH_WALLET", operationId,
      uid: auth.uid, createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(operationRef, {
      uid: auth.uid, operationId, txRef, amountKobo: expectedKobo,
      status: "PAID", createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(db.collection("walletLedger").doc(`payment-${operationRef.id}`), {
      uid: auth.uid, type: "ESCROW_PAYMENT", amountKobo: -expectedKobo,
      balanceAfterKobo: availableKobo - expectedKobo, txRef, operationId,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(pendingRef, {
      status: "VERIFIED", reservationStatus: "CONSUMED",
      paymentMethod: "CASH_WALLET", walletOperationId: operationRef.id,
      verifiedAt: FieldValue.serverTimestamp()
    });
    return { valid: true, alreadyPaid: false };
  });
  const failure = committedPinFailure(outcome);
  if (failure) throw failure;
  return { paid: true, txRef, alreadyPaid: outcome.alreadyPaid === true, amountKobo: expectedKobo };
});

function orderSnapshotIsAbsent(snapshot) {
  return !snapshot.exists;
}

async function failCashWalletWithdrawal(withdrawalRef, withdrawalId, amountKobo,
    providerHttpStatus = 0, diagnostic = null) {
  const withdrawal = await withdrawalRef.get();
  if (!withdrawal.exists) return false;
  const data = withdrawal.data();
  await db.runTransaction(async transaction => {
    const [current, wallet] = await Promise.all([
      transaction.get(withdrawalRef),
      transaction.get(db.collection("cashWallets").doc(data.uid))
    ]);
    if (!current.exists || ["PAID", "FAILED"].includes(current.data().status)) return;
    if (current.data().status !== "INITIATING" ||
        current.data().amountKobo !== amountKobo) {
      throw new HttpsError("failed-precondition", "The wallet withdrawal needs reconciliation.");
    }
    const balanceKobo = walletBalance(wallet);
    transaction.update(db.collection("cashWallets").doc(data.uid), {
      balanceKobo: balanceKobo + amountKobo,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(withdrawalRef, {
      status: "FAILED",
      providerHttpStatus,
      ...(diagnostic ? {
        providerErrorStatus: diagnostic.providerStatus,
        providerErrorCode: diagnostic.providerErrorCode,
        providerErrorMessage: diagnostic.providerErrorMessage,
        providerErrorAt: FieldValue.serverTimestamp()
      } : {}),
      failedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.create(
      db.collection("walletLedger").doc(`withdrawal-${withdrawalId}-restore`),
      {
        uid: data.uid,
        type: "WITHDRAWAL_RESTORE",
        amountKobo,
        balanceAfterKobo: balanceKobo + amountKobo,
        withdrawalId,
        operationId: current.data().operationId,
        createdAt: FieldValue.serverTimestamp()
      }
    );
  });
  return true;
}

exports.withdrawFromWallet = onCall(
  {
    secrets: [FLW_SECRET_KEY],
    timeoutSeconds: 45,
    vpcConnector: "fw-connector",
    vpcConnectorEgressSettings: "ALL_TRAFFIC"
  },
  async request => {
    const auth = requireVerifiedUser(request);
    requireWalletPinInput(request.data?.pin);
    const flutterwaveKey = walletTransferKey();
    const operationId = walletOperationId(request.data?.operationId);
    const amountKobo = walletAmountKobo(request.data?.amount);
    const bankCode = String(request.data?.bankCode || "");
    const accountNumber = String(request.data?.accountNumber || "");
    const beneficiaryName = String(request.data?.beneficiaryName || "").trim();
    if (!/^\d{3,6}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber) ||
        !beneficiaryName || beneficiaryName.length > 200) {
      throw new HttpsError("invalid-argument", "Enter valid bank and beneficiary details.");
    }
    const resolvedBeneficiary = await resolveFlutterwaveBankAccount(
      bankCode, accountNumber, flutterwaveKey
    );
    if (resolvedBeneficiary.accountName.toLowerCase() !==
        beneficiaryName.toLowerCase().replace(/\s+/g, " ")) {
      throw new HttpsError("failed-precondition",
        "The beneficiary name no longer matches the verified account. Re-enter the account details.");
    }
    const withdrawalId = crypto.createHash("sha256")
      .update(`${auth.uid}\0${operationId}`).digest("hex");
    const reference = `ge_w_${withdrawalId.slice(0, 35)}`;
    if (reference.length > 64 || !/^[A-Za-z0-9_-]+$/.test(reference)) {
      throw new HttpsError("internal", "The wallet transfer reference is invalid.");
    }
    const withdrawalRef = db.collection("cashWalletWithdrawals").doc(withdrawalId);
    const referenceRef = db.collection("walletWithdrawalRefs").doc(reference);
    const walletRef = db.collection("cashWallets").doc(auth.uid);
    const pinRef = db.collection("walletPins").doc(auth.uid);
    const reserved = await db.runTransaction(async transaction => {
      const [withdrawal, wallet, pin] = await Promise.all([
        transaction.get(withdrawalRef), transaction.get(walletRef), transaction.get(pinRef)
      ]);
      if (!pin.exists) throw new HttpsError("failed-precondition", "Set a wallet PIN first.");
      const attempt = walletPinAttempt(pin.data(), request.data?.pin);
      if (!attempt.valid) {
        if (attempt.changed) transaction.update(pinRef, {
          failedAttempts: attempt.record.failedAttempts,
          lockedUntilMs: attempt.record.lockedUntilMs,
          updatedAt: FieldValue.serverTimestamp()
        });
        return attempt;
      }
      if (withdrawal.exists) return {
        valid: true, duplicate: true, status: withdrawal.data().status
      };
      if (attempt.changed) transaction.update(pinRef, {
        failedAttempts: 0, lockedUntilMs: 0, updatedAt: FieldValue.serverTimestamp()
      });
      const balanceKobo = walletBalance(wallet);
      if (balanceKobo < amountKobo) {
        throw new HttpsError("failed-precondition", "Your cash wallet balance is too low.");
      }
      transaction.update(walletRef, {
        balanceKobo: balanceKobo - amountKobo,
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(withdrawalRef, {
        uid: auth.uid, operationId, amountKobo, withdrawalId, reference,
        bankCode, accountLastFour: accountNumber.slice(-4),
        beneficiaryName: resolvedBeneficiary.accountName,
        status: "INITIATING", createdAt: FieldValue.serverTimestamp()
      });
      transaction.create(referenceRef, {
        uid: auth.uid, withdrawalId, createdAt: FieldValue.serverTimestamp()
      });
      transaction.create(db.collection("walletLedger").doc(`withdrawal-${withdrawalId}-debit`), {
        uid: auth.uid, type: "WITHDRAWAL_RESERVE", amountKobo: -amountKobo,
        balanceAfterKobo: balanceKobo - amountKobo,
        withdrawalId, operationId, createdAt: FieldValue.serverTimestamp()
      });
      return { valid: true, duplicate: false };
    });
    const failure = committedPinFailure(reserved);
    if (failure) throw failure;
    if (reserved.duplicate) return {
      withdrawalId, status: reserved.status, alreadyRequested: true
    };
    let transfer;
    let responseStatus = 0;
    let definitiveFailure = false;
    let providerDiagnostic = null;
    let outboundEgressIp = "unavailable";
    try {
      const egressResponse = await fetch("https://api.ipify.org?format=json", {
        signal: AbortSignal.timeout(5000)
      });
      const egress = await egressResponse.json().catch(() => ({}));
      if (egressResponse.ok && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(egress.ip || ""))) {
        outboundEgressIp = String(egress.ip);
      }
      logger.info("Flutterwave wallet withdrawal outbound egress.", {
        withdrawalId,
        ipv4: outboundEgressIp
      });
      const response = await fetch("https://api.flutterwave.com/v3/transfers", {
        method: "POST",
        headers: { Authorization: `Bearer ${flutterwaveKey}`,
          "Content-Type": "application/json", "Idempotency-Key": reference },
        body: JSON.stringify({
          account_bank: bankCode,
          account_number: accountNumber,
          beneficiary_name: resolvedBeneficiary.accountName,
          amount: amountKobo / 100,
          currency: "NGN",
          debit_currency: "NGN",
          reference,
          narration: "Golden Eagle wallet withdrawal"
        }),
        signal: AbortSignal.timeout(20000)
      });
      responseStatus = response.status;
      const { body, rawText } = await readProviderTransferResponse(response);
      if (response.status >= 400) {
        logger.error("Flutterwave wallet transfer rejected response.", {
          withdrawalId,
          outboundEgressIp,
          providerHttpStatus: response.status,
          providerResponse: sanitizeFlutterwaveResponseBody(body, rawText)
        });
      }
      providerDiagnostic = providerTransferDiagnostic(
        responseStatus, body, `Flutterwave rejected the withdrawal (HTTP ${responseStatus}).`
      );
      transfer = body.data;
      definitiveFailure = response.status >= 400 && response.status < 500;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (body.status !== "success" || String(transfer?.reference || "") !== reference ||
          !/^\d{1,32}$/.test(String(transfer?.id || "")) ||
          !["NEW", "PENDING", "SUCCESSFUL", "FAILED"].includes(transfer?.status)) {
        throw new Error("Invalid provider transfer response.");
      }
      definitiveFailure = transfer.status === "FAILED";
    } catch (error) {
      if (definitiveFailure) {
        await failCashWalletWithdrawal(
          withdrawalRef, withdrawalId, amountKobo, responseStatus, providerDiagnostic
        );
        const diagnostic = providerDiagnostic || providerTransferDiagnostic(
          responseStatus, null, "Flutterwave rejected the withdrawal."
        );
        logger.error("Flutterwave cash wallet withdrawal rejected.", {
          withdrawalId,
          providerHttpStatus: diagnostic.providerHttpStatus,
          providerErrorStatus: diagnostic.providerStatus,
          providerErrorCode: diagnostic.providerErrorCode,
          providerErrorMessage: diagnostic.providerErrorMessage
        });
        const clientMessage = walletWithdrawalRejectionMessage(diagnostic);
        throw new HttpsError("failed-precondition",
          clientMessage +
          ` (HTTP ${diagnostic.providerHttpStatus}` +
          `${diagnostic.providerErrorCode !== "unknown"
            ? `, ${diagnostic.providerErrorCode}` : ""}).`);
      }
      logger.error("Flutterwave cash wallet withdrawal is uncertain.", {
        withdrawalId,
        providerHttpStatus: responseStatus,
        providerErrorStatus: providerDiagnostic?.providerStatus || "unknown",
        providerErrorCode: providerDiagnostic?.providerErrorCode || "unknown",
        providerErrorMessage: providerDiagnostic?.providerErrorMessage ||
          sanitizeProviderDiagnostic(error.message)
      });
      await withdrawalRef.set({ status: "PENDING_RECONCILIATION",
        providerHttpStatus: responseStatus,
        ...(providerDiagnostic ? {
          providerErrorStatus: providerDiagnostic.providerStatus,
          providerErrorCode: providerDiagnostic.providerErrorCode,
          providerErrorMessage: providerDiagnostic.providerErrorMessage,
          providerErrorAt: FieldValue.serverTimestamp()
        } : {}),
        updatedAt: FieldValue.serverTimestamp() },
      { merge: true });
      throw new HttpsError("unavailable",
        "Withdrawal status is uncertain. Contact support; do not retry this operation.");
    }
    if (transfer.status === "FAILED") {
      await failCashWalletWithdrawal(
        withdrawalRef, withdrawalId, amountKobo, responseStatus, providerDiagnostic
      );
      throw new HttpsError("failed-precondition",
        walletWithdrawalRejectionMessage(providerDiagnostic ||
          providerTransferDiagnostic(responseStatus, null, "The transfer status is failed.")));
    }
    await withdrawalRef.update({
      status: transfer.status === "SUCCESSFUL" ? "PAID" : "PENDING",
      providerTransferId: String(transfer.id),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { withdrawalId, status: transfer.status === "SUCCESSFUL" ? "PAID" : "PENDING",
      alreadyRequested: false };
  }
);

async function reconcileCashWalletWithdrawal(withdrawalId, transferId, secret) {
  if (!/^[a-f0-9]{64}$/.test(withdrawalId) || !/^\d{1,32}$/.test(transferId)) {
    throw new HttpsError("invalid-argument", "The cash wallet transfer is invalid.");
  }
  const withdrawalRef = db.collection("cashWalletWithdrawals").doc(withdrawalId);
  const withdrawalSnapshot = await withdrawalRef.get();
  if (!withdrawalSnapshot.exists) {
    throw new HttpsError("not-found", "Cash wallet withdrawal not found.");
  }
  const withdrawal = withdrawalSnapshot.data();
  if (withdrawal.providerTransferId &&
      String(withdrawal.providerTransferId) !== transferId) {
    throw new HttpsError("failed-precondition", "The wallet transfer ID does not match.");
  }
  const response = await fetch(
    `https://api.flutterwave.com/v3/transfers/${encodeURIComponent(transferId)}`,
    { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000) }
  );
  const result = await response.json();
  const transfer = result.data;
  if (!response.ok || result.status !== "success" ||
      String(transfer?.id || "") !== transferId ||
      String(transfer?.reference || "") !== withdrawal.reference ||
      transfer?.currency !== "NGN" ||
      Math.abs(Number(transfer.amount) * 100 - withdrawal.amountKobo) > 0.00001) {
    throw new HttpsError("failed-precondition", "Flutterwave could not verify the wallet transfer.");
  }
  const status = String(transfer.status || "").toUpperCase();
  return db.runTransaction(async transaction => {
    const [current, wallet] = await Promise.all([
      transaction.get(withdrawalRef),
      transaction.get(db.collection("cashWallets").doc(withdrawal.uid))
    ]);
    if (!current.exists) throw new HttpsError("not-found", "Cash wallet withdrawal not found.");
    const state = current.data();
    if (state.status === "PAID") return { withdrawalId, status: "PAID", duplicate: true };
    if (state.status === "FAILED") return { withdrawalId, status: "FAILED", duplicate: true };
    if (state.reference !== withdrawal.reference || state.amountKobo !== withdrawal.amountKobo) {
      throw new HttpsError("failed-precondition", "The wallet withdrawal changed during reconciliation.");
    }
    if (status === "SUCCESSFUL") {
      transaction.update(withdrawalRef, {
        status: "PAID",
        providerTransferId: transferId,
        completedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return { withdrawalId, status: "PAID", duplicate: false };
    }
    if (status === "FAILED") {
      if (!wallet.exists) throw new HttpsError("failed-precondition", "Cash wallet not found.");
      const balanceKobo = walletBalance(wallet) + state.amountKobo;
      transaction.update(db.collection("cashWallets").doc(withdrawal.uid), {
        balanceKobo, updatedAt: FieldValue.serverTimestamp()
      });
      transaction.update(withdrawalRef, {
        status: "FAILED",
        providerTransferId: transferId,
        failedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(
        db.collection("walletLedger").doc(`withdrawal-${withdrawalId}-restore`),
        {
          uid: withdrawal.uid,
          type: "WITHDRAWAL_RESTORE",
          amountKobo: state.amountKobo,
          balanceAfterKobo: balanceKobo,
          withdrawalId,
          operationId: state.operationId,
          createdAt: FieldValue.serverTimestamp()
        }
      );
      return { withdrawalId, status: "FAILED", duplicate: false };
    }
    transaction.update(withdrawalRef, {
      status: "PENDING",
      providerTransferId: transferId,
      updatedAt: FieldValue.serverTimestamp()
    });
    return { withdrawalId, status: "PENDING", duplicate: false };
  });
}

async function fulfillWalletFundingWebhook(payment, transactionId, txRef) {
  if (!/^cash-wallet-funding-[a-f0-9]{40}$/.test(txRef) ||
      !/^\d{1,32}$/.test(transactionId) ||
      payment.currency !== "NGN" || payment.status !== "successful") {
    return { handled: false };
  }
  const amountKobo = Math.round(Number(payment.amount) * 100);
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0 ||
      Math.abs(Number(payment.amount) * 100 - amountKobo) > 0.00001) {
    throw new HttpsError("failed-precondition", "The static account funding amount is invalid.");
  }
  const mappingRef = db.collection("walletFundingRefs").doc(txRef);
  const processedRef = db.collection("walletProcessedTransactions").doc(transactionId);
  const ledgerRef = db.collection("walletLedger").doc(`funding-${transactionId}`);
  const outcome = await db.runTransaction(async transaction => {
    const [mapping, processed] = await Promise.all([
      transaction.get(mappingRef), transaction.get(processedRef)
    ]);
    if (processed.exists) {
      if (processed.data().txRef !== txRef) {
        throw new HttpsError("failed-precondition", "A Flutterwave transaction reference is duplicated.");
      }
      return { duplicate: true };
    }
    if (!mapping.exists) return { handled: false };
    const uid = mapping.data().uid;
    if (typeof uid !== "string" || !uid) {
      throw new HttpsError("failed-precondition", "The wallet funding reference needs reconciliation.");
    }
    const walletRef = db.collection("cashWallets").doc(uid);
    const wallet = await transaction.get(walletRef);
    if (!wallet.exists || wallet.data().fundingTxRef !== txRef ||
        wallet.data().status !== "ACTIVE") {
      throw new HttpsError("failed-precondition", "The static account wallet is not active.");
    }
    const balanceKobo = walletBalance(wallet);
    const updatedKobo = balanceKobo + amountKobo;
    if (!Number.isSafeInteger(updatedKobo)) {
      throw new HttpsError("failed-precondition", "The wallet balance exceeds its supported limit.");
    }
    transaction.update(walletRef, {
      balanceKobo: updatedKobo, updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(mappingRef, {
      lastProcessedTransactionId: transactionId, lastFundedAt: FieldValue.serverTimestamp()
    });
    transaction.create(processedRef, {
      uid, txRef, transactionId, amountKobo, createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(ledgerRef, {
      uid, type: "STATIC_ACCOUNT_FUNDING", amountKobo,
      balanceAfterKobo: updatedKobo, transactionId, txRef,
      createdAt: FieldValue.serverTimestamp()
    });
    return { duplicate: false };
  });
  if (outcome.handled === false) return outcome;
  return { handled: true, ...outcome };
}

exports.flutterwaveWebhook = onRequest(
  { secrets: [FLW_SECRET_KEY, FLW_SECRET_HASH], invoker: "public" },
  async (request, response) => {
    if (request.method !== "POST") {
      response.status(405).send("Method not allowed.");
      return;
    }
    if (!webhookSignatureIsValid(request)) {
      response.status(401).send("Invalid webhook signature.");
      return;
    }
    const event = String(request.body?.event || "");
    if (!["charge.completed", "charge.succeeded",
      "transfer.completed", "transfer.failed"].includes(event)) {
      response.status(200).send("Ignored event.");
      return;
    }
    const data = request.body?.data || {};
    if (event === "transfer.completed" || event === "transfer.failed") {
      try {
        const handled = await routeEscrowWebhookEvent(request.body, FLW_SECRET_KEY.value());
        if (handled) {
          response.status(200).send("Transfer event processed.");
          return;
        }
      } catch (error) {
        logger.error("Flutterwave transfer webhook failed.", {
          transferId: String(data.id || ""), reference: String(data.reference || "")
        });
        response.status(error instanceof HttpsError ? 400 : 500)
          .send("Transfer event requires reconciliation.");
        return;
      }
      response.status(200).send("Unrecognized transfer reference.");
      return;
    }
    const transactionId = String(data.id || "");
    const txRef = String(data.tx_ref || "");
    try {
      const payment = await verifyFlutterwaveWebhookTransaction(transactionId, txRef);
      let result;
      if (txRef.startsWith("cash-wallet-funding-")) {
        result = await fulfillWalletFundingWebhook(payment, transactionId, txRef);
      } else if (txRef.startsWith("vip_")) {
        result = await fulfillFootballVipWebhook(payment, transactionId, txRef);
      } else if (txRef.startsWith("boost_")) {
        result = await fulfillMarketplaceBoostWebhook(payment, transactionId, txRef);
      } else if (txRef.startsWith("pickup-")) {
        result = await fulfillPickupTransferWebhook(payment, transactionId, txRef);
      } else if (txRef.startsWith("escrow-")) {
        result = await verifyEscrowTransaction(
          txRef, transactionId, FLW_SECRET_KEY.value(), payment
        );
      } else {
        response.status(200).send("Unrecognized transaction reference.");
        return;
      }
      logger.info("Flutterwave webhook payment processed.", {
        transactionId, txRef, kind: result?.kind || "escrow",
        duplicate: result?.duplicate || result?.alreadyVerified || false
      });
      response.status(200).send("Event processed.");
    } catch (error) {
      logger.error("Flutterwave webhook verification failed.", {
        transactionId, txRef, message: error.message
      });
      if (txRef.startsWith("cash-wallet-funding-")) {
        response.status(200).send("Wallet funding acknowledged for reconciliation.");
        return;
      }
      response.status(error instanceof HttpsError ? 400 : 500)
        .send("Event requires reconciliation.");
    }
  }
);

async function fulfillPickupTransferWebhook(payment, transactionId, txRef) {
  if (!/^pickup-[A-Za-z0-9_-]{1,80}$/.test(txRef) ||
      !/^\d{1,32}$/.test(transactionId) ||
      payment?.status !== "successful" ||
      payment?.currency !== "NGN" ||
      payment?.tx_ref !== txRef) {
    throw new HttpsError("failed-precondition", "The pickup payment details are invalid.");
  }
  const orderRef = db.collection("escrowOrders").doc(txRef);
  const processedRef = db.collection("pickupTransferPayments").doc(transactionId);
  const outcome = await db.runTransaction(async transaction => {
    const [orderSnapshot, processed] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(processedRef)
    ]);
    if (processed.exists) {
      if (processed.data().txRef !== txRef) {
        throw new HttpsError("failed-precondition",
          "A Flutterwave pickup transaction reference is duplicated.");
      }
      return { kind: "pickup_transfer", duplicate: true, status: "paid_transfer" };
    }
    if (!orderSnapshot.exists) return { handled: false };
    const order = orderSnapshot.data();
    if (order.paymentMethod !== "pickup_transfer" ||
        order.paymentStatus === "cancelled_unpaid") {
      throw new HttpsError("failed-precondition", "The pickup order is not payable.");
    }
    if (order.paymentStatus === "paid_transfer") {
      if (order.providerTransactionId === transactionId) {
        return { kind: "pickup_transfer", duplicate: true, status: "paid_transfer" };
      }
      throw new HttpsError("failed-precondition", "The pickup order was paid by another transaction.");
    }
    if (order.paymentStatus !== "pending_pickup_transfer" ||
        order.orderStatus !== "awaiting_pickup" ||
        !Number.isSafeInteger(order.pickupExpiresAtMs) ||
        order.pickupExpiresAtMs <= Date.now()) {
      throw new HttpsError("failed-precondition", "The pickup payment window has expired.");
    }
    const amountKobo = Math.round(Number(payment.amount) * 100);
    const totalKobo = escrowAmountKobo(order.totalPaid);
    const platformFeeKobo = escrowAmountKobo(order.platformFee, true);
    const vendorNetKobo = totalKobo - platformFeeKobo;
    if (!Number.isSafeInteger(amountKobo) || amountKobo < totalKobo ||
        !Number.isSafeInteger(vendorNetKobo) || vendorNetKobo <= 0) {
      throw new HttpsError("failed-precondition",
        "The pickup transfer amount does not match the reserved order.");
    }
    const walletRef = db.collection("cashWallets").doc(order.vendorUid);
    const codeRef = db.collection("pickupTransferCodes").doc(order.pickupCode);
    const [wallet, code] = await Promise.all([
      transaction.get(walletRef),
      transaction.get(codeRef)
    ]);
    const testUnactivatedVendor = order.testPickupWalletBypass === true;
    if ((!wallet.exists || wallet.data().status !== "ACTIVE") &&
        !testUnactivatedVendor) {
      throw new HttpsError("failed-precondition", "The vendor wallet needs reconciliation.");
    }
    if (!code.exists || code.data().orderId !== txRef ||
        code.data().status !== "ACTIVE") {
      throw new HttpsError("failed-precondition", "The pickup code mapping needs reconciliation.");
    }
    const balanceAfterKobo = testUnactivatedVendor &&
      (!wallet.exists || wallet.data().status !== "ACTIVE")
      ? null
      : walletBalance(wallet) + vendorNetKobo;
    if (balanceAfterKobo !== null && !Number.isSafeInteger(balanceAfterKobo)) {
      throw new HttpsError("failed-precondition", "The vendor wallet balance is invalid.");
    }
    if (order.voucherCode) {
      const redemptionRef = voucherPairRef("voucherRedemptions", order.voucherCode, order.buyerUid);
      const redemption = await transaction.get(redemptionRef);
      if (!redemption.exists || redemption.data().txRef !== txRef ||
          redemption.data().status !== "RESERVED") {
        throw new HttpsError("failed-precondition", "The pickup voucher needs reconciliation.");
      }
      transaction.update(redemptionRef, { status: "CONSUMED" });
    }
    if (balanceAfterKobo !== null) {
      transaction.update(walletRef, {
        balanceKobo: balanceAfterKobo, updatedAt: FieldValue.serverTimestamp()
      });
    }
    transaction.update(orderRef, {
      status: "READY_FOR_PICKUP",
      orderStatus: "ready_for_pickup",
      paymentStatus: "paid_transfer",
      providerTransactionId: transactionId,
      providerAmount: Number(payment.amount),
      platformFeeNGN: platformFeeKobo / 100,
      vendorNetNGN: vendorNetKobo / 100,
      ...(testUnactivatedVendor ? {
        testUnactivatedVendor: true,
        vendorWalletCreditStatus: "recorded_without_wallet_credit"
      } : {}),
      pickupTransferVerifiedAt: FieldValue.serverTimestamp(),
      paidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(codeRef, {
      status: "VERIFIED",
      verifiedAt: FieldValue.serverTimestamp(),
      providerTransactionId: transactionId
    });
    transaction.create(processedRef, {
      txRef, orderId: txRef, transactionId,
      buyerUid: order.buyerUid, buyerName: order.buyerName || "",
      vendorUid: order.vendorUid, pickupCode: order.pickupCode,
      amountKobo, platformFeeKobo, vendorNetKobo,
      createdAt: FieldValue.serverTimestamp()
    });
    if (balanceAfterKobo !== null) {
      transaction.create(db.collection("walletLedger").doc(`pickup-${transactionId}`), {
        uid: order.vendorUid,
        type: "PICKUP_TRANSFER_CREDIT",
        amountKobo: vendorNetKobo,
        balanceAfterKobo,
        buyerId: order.buyerUid,
        buyerName: order.buyerName || "",
        orderId: txRef,
        pickupCode: order.pickupCode,
        providerTransactionId: transactionId,
        txRef,
        platformFeeKobo,
        createdAt: FieldValue.serverTimestamp()
      });
    }
    return {
      kind: "pickup_transfer",
      duplicate: false,
      status: "paid_transfer",
      orderId: txRef
    };
  });
  return outcome.handled === false ? { handled: false } : outcome;
}

async function expirePickupTransferOrder(orderId, nowMs = Date.now()) {
  if (typeof orderId !== "string" ||
      !/^pickup-[A-Za-z0-9_-]{1,80}$/i.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid pickup order.");
  }
  const orderRef = db.collection("escrowOrders").doc(orderId);
  return db.runTransaction(async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists) throw new HttpsError("not-found", "Pickup order not found.");
    const order = orderSnapshot.data();
    if (order.paymentStatus !== "pending_pickup_transfer" ||
        order.orderStatus !== "awaiting_pickup") return { expired: false, status: order.orderStatus };
    if (!Number.isSafeInteger(order.pickupExpiresAtMs) || order.pickupExpiresAtMs > nowMs) {
      return { expired: false, status: order.orderStatus };
    }
    await cancelPickupTransferInTransaction(
      transaction,
      orderRef,
      order,
      "Pickup window expired without bank transfer payment"
    );
    return { expired: true, status: "cancelled" };
  });
}

async function restorePickupTransferStockInTransaction(transaction, orderRef, order) {
  const items = Array.isArray(order.items) && order.items.length
    ? order.items
    : [{ productId: order.productId, quantity: 1 }];
  const productRefs = items.map(item => db.collection("products").doc(item.productId));
  const productSnapshots = await Promise.all(productRefs.map(ref => transaction.get(ref)));
  const redemptionRef = order.voucherCode
    ? voucherPairRef("voucherRedemptions", order.voucherCode, order.buyerUid)
    : null;
  const redemption = redemptionRef ? await transaction.get(redemptionRef) : null;
  items.forEach((item, index) => {
    const product = productSnapshots[index];
    if (!product.exists || product.data().ownerUid !== order.vendorUid) {
      throw new HttpsError("failed-precondition", "Pickup stock needs reconciliation.");
    }
    const restored = product.data().stock + item.quantity;
    if (!Number.isSafeInteger(product.data().stock) || product.data().stock < 0 ||
        !Number.isSafeInteger(restored)) {
      throw new HttpsError("failed-precondition", "Pickup stock needs reconciliation.");
    }
    transaction.update(productRefs[index], { stock: restored });
  });
  if (redemption?.exists && redemption.data().txRef === orderRef.id &&
      redemption.data().status === "RESERVED") {
    transaction.update(redemptionRef, { status: "RELEASED" });
  }
}

async function cancelPickupTransferInTransaction(transaction, orderRef, order, reason) {
  await restorePickupTransferStockInTransaction(transaction, orderRef, order);
  transaction.update(orderRef, {
    status: "CANCELLED",
    orderStatus: "cancelled",
    paymentStatus: "cancelled_unpaid",
    cancellationReason: reason,
    stockRestoredAt: FieldValue.serverTimestamp(),
    cancelledAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  if (typeof order.pickupCode === "string") {
    transaction.update(db.collection("pickupTransferCodes").doc(order.pickupCode), {
      status: "CANCELLED", updatedAt: FieldValue.serverTimestamp()
    });
  }
}

exports.cancelPickupOrder = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const orderId = String(request.data?.orderId || "");
  const reason = String(request.data?.reason || "").trim();
  if (!/^pickup-[A-Za-z0-9_-]{1,80}$/i.test(orderId) || reason.length > 500) {
    throw new HttpsError("invalid-argument", "Choose a valid pickup order and cancellation reason.");
  }
  const orderRef = db.collection("escrowOrders").doc(orderId);
  const result = await db.runTransaction(async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists) {
      throw new HttpsError("not-found", "Pickup order not found.");
    }
    const order = orderSnapshot.data();
    const buyerUid = order.buyerUid || order.buyerId;
    if (order.paymentMethod !== "pickup_transfer" || buyerUid !== auth.uid) {
      throw new HttpsError("permission-denied", "Only the buyer can cancel this pickup order.");
    }
    if (!["awaiting_pickup", "ready_for_pickup"].includes(order.orderStatus) ||
        ["completed", "picked_up", "released"].includes(order.orderStatus) ||
        order.status === "RELEASED") {
      throw new HttpsError("failed-precondition",
        "This pickup order has already been completed or handed over.");
    }
    const paymentStatus = order.paymentStatus;
    if (!["pending_pickup_transfer", "paid_transfer"].includes(paymentStatus)) {
      throw new HttpsError("failed-precondition",
        "This pickup order is not in a cancellable payment state.");
    }
    const refundAmountKobo = paymentStatus === "paid_transfer"
      ? escrowAmountKobo(order.totalPaid)
      : 0;
    const vendorNetKobo = paymentStatus === "paid_transfer"
      ? escrowAmountKobo(order.vendorNetNGN, true)
      : 0;
    const walletRef = paymentStatus === "paid_transfer"
      ? db.collection("cashWallets").doc(order.vendorUid)
      : null;
    const wallet = walletRef ? await transaction.get(walletRef) : null;
    await restorePickupTransferStockInTransaction(transaction, orderRef, order);
    const codeRef = typeof order.pickupCode === "string"
      ? db.collection("pickupTransferCodes").doc(order.pickupCode)
      : null;
    if (codeRef) {
      transaction.update(codeRef, {
        status: "CANCELLED",
        cancelledBy: auth.uid,
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    const cancellationBase = {
      status: "CANCELLED",
      orderStatus: "cancelled",
      cancelledBy: "buyer",
      cancelledByUid: auth.uid,
      cancellationReason: reason || "Cancelled by buyer before pickup handover",
      stockRestoredAt: FieldValue.serverTimestamp(),
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };
    if (paymentStatus === "pending_pickup_transfer") {
      transaction.update(orderRef, {
        ...cancellationBase,
        paymentStatus: "cancelled_by_buyer"
      });
      return {
        status: "cancelled_by_buyer",
        refunded: false,
        refundAmountNGN: 0
      };
    }
    let reversalKobo = 0;
    let reversalStatus = "recorded_without_wallet_credit";
    if (order.testUnactivatedVendor !== true &&
        wallet.exists && wallet.data().status === "ACTIVE" &&
        Number.isSafeInteger(wallet.data().balanceKobo) &&
        wallet.data().balanceKobo >= vendorNetKobo && vendorNetKobo > 0) {
      reversalKobo = vendorNetKobo;
      const balanceAfterKobo = wallet.data().balanceKobo - reversalKobo;
      transaction.update(walletRef, {
        balanceKobo: balanceAfterKobo,
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(db.collection("walletLedger").doc(`pickup-cancel-${orderId}`), {
        uid: order.vendorUid,
        type: "PICKUP_TRANSFER_REVERSAL",
        amountKobo: -reversalKobo,
        balanceAfterKobo,
        buyerId: buyerUid,
        buyerName: order.buyerName || "",
        orderId,
        pickupCode: order.pickupCode || null,
        createdAt: FieldValue.serverTimestamp()
      });
      reversalStatus = "reversed";
    } else if (order.testUnactivatedVendor === true) {
      reversalStatus = "recorded_without_wallet_credit";
    } else {
      reversalStatus = "manual_reconciliation_required";
    }
    transaction.update(orderRef, {
      ...cancellationBase,
      paymentStatus: "refund_pending",
      refundAmountNGN: refundAmountKobo / 100,
      refundRequestedAt: FieldValue.serverTimestamp(),
      vendorWalletReversalStatus: reversalStatus,
      vendorWalletReversalKobo: reversalKobo,
      vendorWalletOutstandingKobo: Math.max(0, vendorNetKobo - reversalKobo)
    });
    return {
      status: "refund_pending",
      refunded: false,
      refundAmountNGN: refundAmountKobo / 100,
      vendorWalletReversalStatus: reversalStatus
    };
  });
  return result;
});

async function cancelPickupTransferAccountFailure(orderId) {
  const orderRef = db.collection("escrowOrders").doc(orderId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists || snapshot.data().paymentStatus !== "pending_pickup_transfer") return;
    await cancelPickupTransferInTransaction(
      transaction, orderRef, snapshot.data(), "Dynamic bank account could not be created"
    );
  });
}

async function createPickupTransferAccount(order, secret) {
  const response = await fetch("https://api.flutterwave.com/v3/virtual-account-numbers", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      "Idempotency-Key": order.txRef
    },
    body: JSON.stringify({
      is_permanent: false,
      amount: order.totalPaid,
      tx_ref: order.txRef,
      email: order.email,
      phonenumber: order.buyerPhone,
      narration: `${order.buyerName} ${order.pickupCode}`.slice(0, 100)
    }),
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json().catch(() => ({}));
  const account = result.data || {};
  if (!response.ok || result.status !== "success" ||
      !/^\d{10}$/.test(String(account.account_number || "")) ||
      typeof account.bank_name !== "string" || !account.bank_name.trim()) {
    logger.error("Flutterwave pickup virtual account creation failed.", {
      txRef: order.txRef, providerHttpStatus: response.status,
      providerStatus: result.status, providerMessage: result.message
    });
    throw new HttpsError("unavailable",
      "A temporary transfer account could not be created. No payment was taken; try again.");
  }
  return {
    virtualAccountNumber: String(account.account_number),
    virtualAccountBankName: account.bank_name.trim(),
    virtualAccountFlwRef: typeof account.flw_ref === "string" ? account.flw_ref : null,
    virtualAccountOrderRef: typeof account.order_ref === "string" ? account.order_ref : null
  };
}

async function attachPickupTransferAccount(orderId, account) {
  const orderRef = db.collection("escrowOrders").doc(orderId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists || snapshot.data().paymentStatus !== "pending_pickup_transfer") {
      throw new HttpsError("failed-precondition", "The pickup order is no longer active.");
    }
    transaction.update(orderRef, {
      ...account,
      virtualAccountCreatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(db.collection("pickupTransferCodes").doc(snapshot.data().pickupCode), {
      txRef: orderId,
      virtualAccountNumber: account.virtualAccountNumber,
      virtualAccountBankName: account.virtualAccountBankName,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
}

exports.expireUnpaidPickupTransfers = onSchedule(
  { schedule: "every 5 minutes", timeoutSeconds: 540 },
  async () => {
    const cutoff = Date.now();
    let cursor = null;
    let cancelled = 0;
    while (true) {
      let query = db.collection("escrowOrders")
        .where("paymentStatus", "==", "pending_pickup_transfer")
        .orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const batch = await query.get();
      if (batch.empty) break;
      for (const document of batch.docs) {
        if (!Number.isSafeInteger(document.data().pickupExpiresAtMs) ||
            document.data().pickupExpiresAtMs > cutoff) continue;
        const result = await expirePickupTransferOrder(document.id, cutoff);
        if (result.expired) cancelled += 1;
      }
      cursor = batch.docs[batch.docs.length - 1];
      if (batch.docs.length < 100) break;
    }
    return { cancelled };
  }
);

async function sendPickupExpiryEmail({ to, subject, text }) {
  const nodemailer = require("nodemailer");
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.PICKUP_EMAIL_FROM || process.env.FOOTBALL_EMAIL_FROM;
  if (!host || !user || !pass || !from) {
    throw new Error("Pickup reminder SMTP configuration is incomplete.");
  }
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, auth: { user, pass }
  });
  await transport.sendMail({ from, to, subject, text });
}

function pickupExpiryReminderText(order, expiresAtMs) {
  const station = escrowFulfillment.stations.find(item =>
    item.id === order.fulfillment?.stationId);
  const stationAddress = station?.label ||
    order.fulfillment?.stationName || "Your selected pickup station";
  const items = Array.isArray(order.items) && order.items.length
    ? order.items.map(item =>
      `${item.productTitle || item.productId} x${item.quantity || 1}`).join(", ")
    : `${order.productTitle || "Marketplace order"} x1`;
  return [
    `Hello ${order.buyerName || "buyer"},`,
    "",
    "This is a reminder that your Golden Eagle pickup order expires within 24 hours.",
    `Pickup code: ${order.pickupCode}`,
    `Order: ${order.productTitle || items}`,
    `Items: ${items}`,
    `Exact transfer amount: NGN ${Number(order.totalPaid).toLocaleString("en-NG", {
      minimumFractionDigits: 2, maximumFractionDigits: 2
    })}`,
    `Pickup station: ${stationAddress}`,
    `Expiration: ${new Date(expiresAtMs).toISOString()}`,
    "",
    "This pickup accepts bank transfer only. No cash is accepted.",
    "Transfer the exact amount to the temporary account shown in your order before the deadline. " +
      "Unpaid orders are cancelled automatically after expiration.",
    "",
    "Golden Eagle Marketplace"
  ].join("\n");
}

async function sendPickupExpiryReminder(document, nowMs) {
  const order = document.data();
  const expiresAtMs = Number(order.pickupExpiresAtMs);
  if (order.expiryReminderSent === true ||
      order.paymentStatus !== "pending_pickup_transfer" ||
      order.orderStatus !== "awaiting_pickup" ||
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs <= nowMs ||
      expiresAtMs > nowMs + 24 * 60 * 60 * 1000) {
    return false;
  }
  const buyerEmail = String(order.buyerEmail || order.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail) ||
      !order.pickupCode || !Number.isFinite(Number(order.totalPaid))) {
    logger.warn("Pickup expiry reminder needs reconciliation.", {
      orderId: document.id,
      hasEmail: Boolean(buyerEmail),
      pickupCode: Boolean(order.pickupCode)
    });
    return false;
  }
  const claimed = await db.runTransaction(async transaction => {
    const latest = await transaction.get(document.ref);
    if (!latest.exists || latest.data().expiryReminderSent === true ||
        latest.data().expiryReminderClaimedAtMs > Date.now() - 15 * 60 * 1000) {
      return false;
    }
    transaction.update(document.ref, { expiryReminderClaimedAtMs: Date.now() });
    return true;
  });
  if (!claimed) return false;
  try {
    await sendPickupExpiryEmail({
      to: buyerEmail,
      subject: `Pickup transfer expires soon — ${order.pickupCode}`,
      text: pickupExpiryReminderText(order, expiresAtMs)
    });
    await document.ref.update({
      expiryReminderSent: true,
      expiryReminderSentAt: FieldValue.serverTimestamp(),
      expiryReminderClaimedAtMs: FieldValue.delete()
    });
    return true;
  } catch (error) {
    await document.ref.update({
      expiryReminderClaimedAtMs: FieldValue.delete(),
      expiryReminderLastError: String(error.message || "Email delivery failed.").slice(0, 300)
    });
    logger.error("Pickup expiry reminder delivery failed.", {
      orderId: document.id, message: error.message
    });
    return false;
  }
}

exports.remindUnpaidPickupTransfers = onSchedule(
  { schedule: "every 1 hours", timeZone: "Africa/Lagos", timeoutSeconds: 540 },
  async () => {
    const nowMs = Date.now();
    let cursor = null;
    let reminded = 0;
    while (true) {
      let query = db.collection("escrowOrders")
        .where("paymentStatus", "==", "pending_pickup_transfer")
        .orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const batch = await query.get();
      if (batch.empty) break;
      for (const document of batch.docs) {
        if (await sendPickupExpiryReminder(document, nowMs)) reminded += 1;
      }
      cursor = batch.docs[batch.docs.length - 1];
      if (batch.docs.length < 100) break;
    }
    return { reminded };
  }
);

exports.checkPickupTransferExpiry = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const orderId = request.data?.orderId;
  const order = await db.collection("escrowOrders").doc(String(orderId || "")).get();
  if (!order.exists ||
      ![order.data().buyerUid, order.data().vendorUid].includes(auth.uid) &&
      !isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "You cannot check this pickup order.");
  }
  return expirePickupTransferOrder(String(orderId));
});

exports.verifyPickupTransferByCode = onCall(async request => {
  const auth = requireVerifiedUser(request);
  if (!isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  const pickupCode = String(request.data?.pickupCode || "").trim().toUpperCase();
  if (!/^GE-PU-[A-F0-9]{10}$/.test(pickupCode)) {
    throw new HttpsError("invalid-argument", "Enter a valid pickup code.");
  }
  const codeRef = db.collection("pickupTransferCodes").doc(pickupCode);
  return db.runTransaction(async transaction => {
    const code = await transaction.get(codeRef);
    if (!code.exists ||
        !/^pickup-[A-Za-z0-9_-]{1,80}$/i.test(String(code.data().orderId || ""))) {
      throw new HttpsError("not-found", "Pickup code not found.");
    }
    const orderRef = db.collection("escrowOrders").doc(code.data().orderId);
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists) throw new HttpsError("not-found", "Pickup order not found.");
    const order = orderSnapshot.data();
    if (order.pickupCode !== pickupCode) {
      throw new HttpsError("failed-precondition", "The pickup code needs reconciliation.");
    }
    return {
      status: order.paymentStatus,
      orderStatus: order.orderStatus,
      verified: order.paymentStatus === "paid_transfer",
      buyerName: order.buyerName || null,
      amountNGN: Number(order.totalPaid) || null,
      orderId: code.data().orderId
    };
  });
});

function escrowAmountKobo(amount, allowZero = false) {
  if (typeof amount !== "number" || !Number.isFinite(amount) ||
      amount < 0 || (!allowZero && amount === 0)) {
    throw new HttpsError("failed-precondition", "The order has an invalid monetary amount.");
  }
  const kobo = Math.round(amount * 100);
  if (!Number.isSafeInteger(kobo) || Math.abs(amount * 100 - kobo) > 0.00001 ||
      (!allowZero && kobo === 0)) {
    throw new HttpsError("failed-precondition", "The order has an invalid monetary amount.");
  }
  return kobo;
}

function requireEscrowAdmin(request) {
  const auth = requireVerifiedUser(request);
  if (!isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  return auth;
}

function normalizeKycName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLocaleUpperCase("en");
}

function validKycStoragePath(value, uid, allowPdf = false) {
  const extensions = allowPdf ? "jpg|jpeg|png|webp|pdf" : "jpg|jpeg|png|webp";
  return typeof value === "string" &&
    new RegExp(`^vendor_kyc/${uid}/[A-Za-z0-9_-]+\\.(${extensions})$`).test(value);
}

exports.getVendorVerificationStatus = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const [snapshot, profile] = await Promise.all([
    db.collection("vendor_verifications").doc(auth.uid).get(),
    db.collection("users").doc(auth.uid).get()
  ]);
  if (!snapshot.exists) {
    const legacyVerified = profile.exists &&
      (profile.data().isVerified === true || profile.data().kycStatus === "approved");
    if (legacyVerified) {
      await db.collection("verifiedDealers").doc(auth.uid).set({
        kycVerified: true,
        isVerified: true,
        kycStatus: "approved",
        restoredAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return { status: "approved", submitted: false };
    }
    return { status: "unverified", submitted: false };
  }
  const data = snapshot.data();
  if (data.kycStatus === "approved") {
    await db.collection("verifiedDealers").doc(auth.uid).set({
      kycVerified: true,
      isVerified: true,
      kycStatus: "approved",
      restoredAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
  return {
    status: data.kycStatus || "unverified",
    submitted: true,
    submittedAt: data.submittedAt?.toDate?.()?.toISOString?.() || null,
    rejectionReason: data.rejectionReason || "",
    verifiedAt: data.verifiedAt?.toDate?.()?.toISOString?.() || null
  };
});

exports.submitVendorVerification = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const [profileSnapshot, walletSnapshot, payoutSnapshot] = await Promise.all([
    db.collection("users").doc(auth.uid).get(),
    db.collection("cashWallets").doc(auth.uid).get(),
    db.collection("escrowVendorBankAccounts").doc(auth.uid).get()
  ]);
  if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
    throw new HttpsError("permission-denied", "Only vendors can submit verification.");
  }
  const data = request.data || {};
  const legalName = String(data.legalName || "").trim().replace(/\s+/g, " ");
  const nin = String(data.nin || "").replace(/\s/g, "");
  const businessName = String(data.businessName || "").trim().replace(/\s+/g, " ");
  const street = String(data.street || "").trim();
  const market = String(data.market || "").trim();
  const city = String(data.city || "").trim();
  const state = String(data.state || "").trim();
  const whatsapp = normalizeNigerianPhone(data.whatsapp);
  const cacNumber = String(data.cacNumber || "").trim().toUpperCase();
  const paths = {
    idPhotoPath: data.idPhotoPath,
    selfiePhotoPath: data.selfiePhotoPath,
    shopPhotoPath: data.shopPhotoPath,
    cacDocumentPath: data.cacDocumentPath || null
  };
  if (!legalName || legalName.length > 160 ||
      !/^\d{11}$/.test(nin) ||
      !businessName || businessName.length > 160 ||
      !street || street.length > 240 ||
      !market || market.length > 160 ||
      !city || city.length > 100 ||
      !state || state.length > 100 ||
      !whatsapp || cacNumber.length > 80 ||
      data.agreementAccepted !== true ||
      !validKycStoragePath(paths.idPhotoPath, auth.uid) ||
      !validKycStoragePath(paths.selfiePhotoPath, auth.uid) ||
      !validKycStoragePath(paths.shopPhotoPath, auth.uid) ||
      (paths.cacDocumentPath !== null &&
        !validKycStoragePath(paths.cacDocumentPath, auth.uid, true))) {
    throw new HttpsError("invalid-argument", "Complete every required verification field.");
  }
  if (!walletSnapshot.exists || walletSnapshot.data().status !== "ACTIVE" ||
      !normalizeKycName(walletSnapshot.data().accountName)) {
    throw new HttpsError("failed-precondition",
      "Activate your Golden Eagle bank account before submitting verification.");
  }
  const walletNameMatches = normalizeKycName(walletSnapshot.data().accountName) ===
    normalizeKycName(legalName);
  const payoutNameMatches = !payoutSnapshot.exists ||
    normalizeKycName(payoutSnapshot.data().accountName) === normalizeKycName(legalName);
  if (!walletNameMatches || !payoutNameMatches) {
    throw new HttpsError("failed-precondition",
      "Your bank account name must match your full legal ID name.");
  }
  const existing = await db.collection("vendor_verifications").doc(auth.uid).get();
  if (existing.exists && ["pending", "approved"].includes(existing.data().kycStatus)) {
    return { status: existing.data().kycStatus, alreadySubmitted: true };
  }
  await db.collection("vendor_verifications").doc(auth.uid).set({
    uid: auth.uid,
    email: String(auth.token.email || "").toLowerCase(),
    phoneNumber: normalizeNigerianPhone(auth.token.phone_number || profileSnapshot.data().phoneNumber),
    legalName,
    nin,
    ...paths,
    businessName,
    shopAddress: { street, market, city, state },
    whatsapp,
    cacNumber: cacNumber || null,
    bankName: walletSnapshot.data().bankName || null,
    bankAccountName: walletSnapshot.data().accountName,
    bankNameMatches: true,
    payoutAccountName: payoutSnapshot.exists ? payoutSnapshot.data().accountName : null,
    agreementAccepted: true,
    kycStatus: "pending",
    submittedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    rejectionReason: null
  });
  await db.collection("users").doc(auth.uid).set({
    kycStatus: "pending",
    kycSubmittedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return { status: "pending", alreadySubmitted: false };
});

exports.listVendorVerifications = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const status = ["pending", "approved", "rejected"].includes(request.data?.status)
    ? request.data.status : "pending";
  const snapshot = await db.collection("vendor_verifications")
    .where("kycStatus", "==", status).limit(100).get();
  return {
    adminUid: auth.uid,
    submissions: snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        uid: doc.id,
        email: data.email || "",
        phoneNumber: data.phoneNumber || "",
        legalName: data.legalName || "",
        nin: data.nin || "",
        businessName: data.businessName || "",
        shopAddress: data.shopAddress || {},
        whatsapp: data.whatsapp || "",
        cacNumber: data.cacNumber || "",
        bankAccountName: data.bankAccountName || "",
        payoutAccountName: data.payoutAccountName || "",
        bankNameMatches: data.bankNameMatches === true,
        idPhotoPath: data.idPhotoPath || "",
        selfiePhotoPath: data.selfiePhotoPath || "",
        shopPhotoPath: data.shopPhotoPath || "",
        cacDocumentPath: data.cacDocumentPath || null,
        kycStatus: data.kycStatus || status,
        rejectionReason: data.rejectionReason || "",
        submittedAt: data.submittedAt?.toDate?.()?.toISOString?.() || null
      };
    })
  };
});

exports.reviewVendorVerification = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const uid = String(request.data?.uid || "");
  const decision = request.data?.decision;
  const note = String(request.data?.note || "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      !["approve", "reject"].includes(decision) ||
      (decision === "reject" && (!note || note.length > 1000))) {
    throw new HttpsError("invalid-argument", "Choose a valid verification review.");
  }
  const verificationRef = db.collection("vendor_verifications").doc(uid);
  const userRef = db.collection("users").doc(uid);
  return db.runTransaction(async transaction => {
    const [verification, profile] = await Promise.all([
      transaction.get(verificationRef),
      transaction.get(userRef)
    ]);
    if (!verification.exists || verification.data().kycStatus !== "pending" ||
        !profile.exists || profile.data().role !== "Vendor") {
      throw new HttpsError("failed-precondition",
        "Only a pending vendor verification can be reviewed.");
    }
    const approved = decision === "approve";
    transaction.update(verificationRef, {
      kycStatus: approved ? "approved" : "rejected",
      reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: auth.uid,
      rejectionReason: approved ? null : note,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(userRef, {
      isVerified: approved,
      kycStatus: approved ? "approved" : "rejected",
      kycReviewedAt: FieldValue.serverTimestamp(),
      verifiedAt: approved ? FieldValue.serverTimestamp() : null,
      verificationRejectionReason: approved ? null : note,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.set(db.collection("verifiedDealers").doc(uid), {
      kycVerified: approved,
      isVerified: approved,
      kycStatus: approved ? "approved" : "rejected",
      kycReviewedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { uid, status: approved ? "approved" : "rejected" };
  });
});

function validGroupId(groupId) {
  return typeof groupId === "string" && /^group_[a-f0-9]{32}$/.test(groupId);
}

function groupRef(groupId) {
  return db.collection("communityGroups").doc(groupId);
}

const COMMUNITY_GROUP_CHAT_COSTS = { text: 1, image: 2, video: 4, voice: 3 };
const COMMUNITY_GROUP_MEDIA_RESERVATION_MS = 10 * 60 * 1000;

function communityGroupWallet(uid) {
  const data = uid ? db.collection("quizWallets").doc(uid) : null;
  return data;
}

function normalizedCommunityGroupWallet(data = {}) {
  return {
    likes: Number.isInteger(data.likes) && data.likes >= 0 ? data.likes : 0,
    loves: Number.isInteger(data.loves) && data.loves >= 0 ? data.loves : 0,
    hates: Number.isInteger(data.hates) && data.hates >= 0 ? data.hates : 0,
    coins: typeof data.coins === "number" && data.coins >= 0 &&
      Number.isSafeInteger(data.coins * 2) ? data.coins : 0
  };
}

function communityGroupMediaReservationRef(groupId, messageId) {
  return db.collection("communityGroupMediaReservations")
    .doc(groupId)
    .collection("messages")
    .doc(messageId);
}

async function requireGroupMember(groupId, uid, requireAdmin = false) {
  if (!validGroupId(groupId)) throw new HttpsError("invalid-argument", "Choose a valid group.");
  const [group, membership] = await Promise.all([
    groupRef(groupId).get(),
    groupRef(groupId).collection("members").doc(uid).get()
  ]);
  if (!group.exists || !membership.exists ||
      membership.data().status !== "approved") {
    throw new HttpsError("permission-denied", "Join approval is required for this group.");
  }
  if (requireAdmin && membership.data().role !== "admin") {
    throw new HttpsError("permission-denied", "Group administrator access is required.");
  }
  return { group, membership };
}

exports.createCommunityGroup = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const profile = await db.collection("users").doc(auth.uid).get();
  if (!profile.exists) throw new HttpsError("failed-precondition", "Complete your profile first.");
  const name = String(request.data?.name || "").trim().replace(/\s+/g, " ");
  const description = String(request.data?.description || "").trim();
  const type = request.data?.type === "vendor" ? "vendor" : "general";
  const category = String(request.data?.category || "").trim().slice(0, 80);
  if (!name || name.length > 80 || !description || description.length > 500 ||
      (type === "vendor" && profile.data().role !== "Vendor")) {
    throw new HttpsError("invalid-argument",
      "Enter a valid group name and description. Vendor groups require a Vendor account.");
  }
  const groupId = `group_${crypto.randomBytes(16).toString("hex")}`;
  const ref = groupRef(groupId);
  await ref.set({
    groupId, name, description, type, category,
    creatorUid: auth.uid,
    creatorName: String(profile.data().name || "Marketplace member").slice(0, 120),
    locked: false,
    membersCount: 1,
    pendingCount: 0,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  await ref.collection("members").doc(auth.uid).set({
    uid: auth.uid,
    name: String(profile.data().name || "Marketplace member").slice(0, 120),
    role: "admin", status: "approved",
    joinedAt: FieldValue.serverTimestamp()
  });
  return { groupId };
});

exports.requestCommunityGroupJoin = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const [group, membership, profile] = await Promise.all([
    groupRef(groupId).get(),
    groupRef(groupId).collection("members").doc(auth.uid).get(),
    db.collection("users").doc(auth.uid).get()
  ]);
  if (!validGroupId(groupId) || !group.exists || !profile.exists) {
    throw new HttpsError("not-found", "This community group is unavailable.");
  }
  if (membership.exists) {
    return { status: membership.data().status, alreadyRequested: true };
  }
  await groupRef(groupId).collection("members").doc(auth.uid).set({
    uid: auth.uid,
    name: String(profile.data().name || "Marketplace member").slice(0, 120),
    role: "member", status: "pending",
    requestedAt: FieldValue.serverTimestamp()
  });
  await groupRef(groupId).set({
    pendingCount: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return { status: "pending", alreadyRequested: false };
});

exports.reviewCommunityGroupMember = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const uid = String(request.data?.uid || "");
  const decision = request.data?.decision;
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      !["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Choose a valid member review.");
  }
  await requireGroupMember(groupId, auth.uid, true);
  const ref = groupRef(groupId);
  const memberRef = ref.collection("members").doc(uid);
  await db.runTransaction(async transaction => {
    const member = await transaction.get(memberRef);
    if (!member.exists || member.data().status !== "pending") {
      throw new HttpsError("failed-precondition", "Only pending requests can be reviewed.");
    }
    const group = await transaction.get(ref);
    if (decision === "approve") {
      transaction.update(memberRef, {
        status: "approved", approvedAt: FieldValue.serverTimestamp(),
        approvedBy: auth.uid
      });
      transaction.update(ref, {
        pendingCount: Math.max(0, Number(group.data().pendingCount) - 1),
        membersCount: Number(group.data().membersCount) + 1,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.update(memberRef, {
        status: "rejected", rejectedAt: FieldValue.serverTimestamp(),
        rejectedBy: auth.uid
      });
      transaction.update(ref, {
        pendingCount: Math.max(0, Number(group.data().pendingCount) - 1),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });
  return { status: decision === "approve" ? "approved" : "rejected" };
});

exports.manageCommunityGroup = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const action = request.data?.action;
  const targetUid = String(request.data?.uid || "");
  const { group } = await requireGroupMember(groupId, auth.uid, true);
  if (!["lock", "unlock", "promote", "demote", "remove"].includes(action) ||
      (["promote", "demote", "remove"].includes(action) &&
        !/^[A-Za-z0-9_-]{1,128}$/.test(targetUid))) {
    throw new HttpsError("invalid-argument", "Choose a valid group action.");
  }
  if (action === "lock" || action === "unlock") {
    await groupRef(groupId).update({
      locked: action === "lock",
      lockedBy: auth.uid,
      lockedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { action };
  }
  if (targetUid === auth.uid && action === "demote") {
    throw new HttpsError("failed-precondition", "You cannot demote your own admin role.");
  }
  if (targetUid === group.data().creatorUid && action !== "promote") {
    throw new HttpsError("failed-precondition", "The group creator cannot be removed or demoted.");
  }
  const targetRef = groupRef(groupId).collection("members").doc(targetUid);
  const target = await targetRef.get();
  if (!target.exists || target.data().status !== "approved") {
    throw new HttpsError("not-found", "Approved group member not found.");
  }
  if (action === "remove") {
    await targetRef.delete();
    await groupRef(groupId).update({
      membersCount: Math.max(0, Number(group.data().membersCount) - 1),
      updatedAt: FieldValue.serverTimestamp()
    });
  } else {
    await targetRef.update({
      role: action === "promote" ? "admin" : "member",
      updatedAt: FieldValue.serverTimestamp()
    });
  }
  return { action, uid: targetUid };
});

exports.sendCommunityGroupMessage = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const messageId = request.data?.messageId === undefined
    ? crypto.randomBytes(10).toString("hex")
    : request.data?.messageId;
  const type = request.data?.type || "text";
  const text = String(request.data?.text || "").trim();
  const mediaPath = String(request.data?.mediaPath || "");
  if (!validGroupId(groupId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId) ||
      !["text", "image", "video", "voice"].includes(type) ||
      (type === "text" && (!text || text.length > 2000)) ||
      (type !== "text" && (!mediaPath || text.length > 500))) {
    throw new HttpsError("invalid-argument", "The group chat message is invalid.");
  }
  let mediaMetadata = null;
  let reservation = null;
  const reservationRef = type === "text"
    ? null
    : communityGroupMediaReservationRef(groupId, messageId);
  if (type !== "text") {
    const reservationSnapshot = await reservationRef.get();
    reservation = reservationSnapshot.exists ? reservationSnapshot.data() : null;
    if (!reservation || reservation.uid !== auth.uid ||
        reservation.groupId !== groupId ||
        reservation.messageId !== messageId ||
        reservation.type !== type ||
        reservation.status !== "pending" ||
        reservation.expiresAtMs <= Date.now() ||
        reservation.mediaPath !== mediaPath) {
      throw new HttpsError("failed-precondition", "The group media reservation expired. Prepare the media again.");
    }
    try {
      const [metadata] = await getStorage().bucket().file(mediaPath).getMetadata();
      const size = Number(metadata.size);
      const contentType = metadata.contentType || "";
      const validImage = type === "image" &&
        /^image\/(jpeg|png|webp|gif)$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_IMAGE_BYTES;
      const validVoice = type === "voice" &&
        /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav)(;.*)?$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_VOICE_BYTES;
      const validVideo = type === "video" &&
        /^video\/(mp4|webm|quicktime)$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_VIDEO_BYTES;
      if (!validImage && !validVoice && !validVideo) {
        throw new HttpsError("invalid-argument", "The uploaded group chat media type or size is not allowed.");
      }
      mediaMetadata = { contentType, size };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.warn("Group chat media could not be verified.", { groupId, messageId, error });
      throw new HttpsError("failed-precondition", "Upload the group chat media again before sending.");
    }
  }
  const profile = await db.collection("users").doc(auth.uid).get();
  const messageRef = groupRef(groupId).collection("messages").doc(messageId);
  const walletRef = communityGroupWallet(auth.uid);
  const cost = COMMUNITY_GROUP_CHAT_COSTS[type];
  let coinsRemaining = 0;
  let duplicate = false;
  await db.runTransaction(async transaction => {
    const messageSnapshot = await transaction.get(messageRef);
    if (messageSnapshot.exists) {
      if (messageSnapshot.data().senderUid !== auth.uid) {
        throw new HttpsError("already-exists", "This group message ID is already in use.");
      }
      duplicate = true;
      return;
    }
    const [groupSnapshot, memberSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(groupRef(groupId)),
      transaction.get(groupRef(groupId).collection("members").doc(auth.uid)),
      transaction.get(walletRef)
    ]);
    if (!groupSnapshot.exists || !memberSnapshot.exists ||
        memberSnapshot.data().status !== "approved") {
      throw new HttpsError("permission-denied", "Join approval is required for this group.");
    }
    if (groupSnapshot.data().locked === true) {
      throw new HttpsError("failed-precondition", "This group chat is locked by an administrator.");
    }
    const wallet = normalizedCommunityGroupWallet(walletSnapshot.data());
    if (type === "text" && wallet.coins < cost) {
      throw new HttpsError(
        "failed-precondition",
        `This group message costs ${cost} Golden Coin. Top up before sending it.`
      );
    }
    if (type !== "text") {
      const reservationSnapshot = await transaction.get(reservationRef);
      const currentReservation = reservationSnapshot.data();
      if (!reservationSnapshot.exists ||
          currentReservation.uid !== auth.uid ||
          currentReservation.type !== type ||
          currentReservation.status !== "pending" ||
          currentReservation.mediaPath !== mediaPath ||
          currentReservation.expiresAtMs <= Date.now()) {
        throw new HttpsError("failed-precondition", "The group media reservation expired. Prepare the media again.");
      }
    }
    if (type === "text") {
      transaction.set(walletRef, {
        ...wallet,
        coins: wallet.coins - cost,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    } else {
      transaction.delete(reservationRef);
    }
    transaction.create(messageRef, {
      senderUid: auth.uid,
      senderName: String(profile.data()?.name || "Marketplace member").slice(0, 120),
      type,
      text,
      mediaPath: mediaPath || "",
      mediaContentType: mediaMetadata?.contentType || "",
      mediaSize: mediaMetadata?.size || 0,
      coinCost: cost,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(groupRef(groupId), {
      lastMessage: (type === "text" ? text : type === "voice" ? "Voice note" :
        type === "video" ? "Video clip" : "Photo").slice(0, 180),
      lastMessageType: type,
      lastMessageAt: FieldValue.serverTimestamp()
    });
    coinsRemaining = wallet.coins - (type === "text" ? cost : 0);
  });
  if (duplicate) {
    coinsRemaining = normalizedCommunityGroupWallet((await walletRef.get()).data()).coins;
  }
  return { sent: true, duplicate, messageId, coinsRemaining };
});

exports.reserveCommunityGroupMedia = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const messageId = String(request.data?.messageId || "");
  const type = request.data?.type;
  const extension = String(request.data?.extension || "").toLowerCase();
  const allowedExtensions = {
    image: ["jpg", "jpeg", "png", "webp", "gif"],
    video: ["mp4", "webm", "mov"],
    voice: ["webm", "mp4"]
  };
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(messageId) ||
      !["image", "video", "voice"].includes(type) ||
      !allowedExtensions[type].includes(extension)) {
    throw new HttpsError("invalid-argument", "The group media reservation is invalid.");
  }
  const group = await requireGroupMember(groupId, auth.uid);
  if (group.group.data().locked === true) {
    throw new HttpsError("failed-precondition", "This group chat is locked by an administrator.");
  }
  const reservationRef = communityGroupMediaReservationRef(groupId, messageId);
  const walletRef = communityGroupWallet(auth.uid);
  const cost = COMMUNITY_GROUP_CHAT_COSTS[type];
  const now = Date.now();
  const mediaPath = `community-group-media/${groupId}/${auth.uid}/${messageId}.${extension}`;
  let coinsRemaining = 0;
  await db.runTransaction(async transaction => {
    const [groupSnapshot, memberSnapshot, reservationSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(groupRef(groupId)),
      transaction.get(groupRef(groupId).collection("members").doc(auth.uid)),
      transaction.get(reservationRef),
      transaction.get(walletRef)
    ]);
    if (!groupSnapshot.exists || !memberSnapshot.exists ||
        memberSnapshot.data().status !== "approved") {
      throw new HttpsError("permission-denied", "Join approval is required for this group.");
    }
    if (groupSnapshot.data().locked === true) {
      throw new HttpsError("failed-precondition", "This group chat is locked by an administrator.");
    }
    const wallet = normalizedCommunityGroupWallet(walletSnapshot.data());
    if (reservationSnapshot.exists) {
      const current = reservationSnapshot.data();
      if (current.uid !== auth.uid || current.type !== type ||
          current.mediaPath !== mediaPath || current.status !== "pending" ||
          current.expiresAtMs <= now) {
        throw new HttpsError("failed-precondition", "This group media reservation expired. Prepare the media again.");
      }
      coinsRemaining = wallet.coins;
      return;
    }
    if (wallet.coins < cost) {
      throw new HttpsError("failed-precondition",
        `This group ${type === "voice" ? "voice note" : type} costs ${cost} Golden Coins.`);
    }
    const expiresAtMs = now + COMMUNITY_GROUP_MEDIA_RESERVATION_MS;
    transaction.set(walletRef, {
      ...wallet,
      coins: wallet.coins - cost,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(reservationRef, {
      uid: auth.uid,
      groupId,
      messageId,
      type,
      cost,
      mediaPath,
      status: "pending",
      expiresAtMs,
      expiresAt: new Date(expiresAtMs),
      createdAt: FieldValue.serverTimestamp()
    });
    coinsRemaining = wallet.coins - cost;
  });
  return { reserved: true, cost, mediaPath, coinsRemaining };
});

exports.cancelCommunityGroupMediaReservation = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const messageId = String(request.data?.messageId || "");
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(messageId)) {
    throw new HttpsError("invalid-argument", "The group media reservation ID is invalid.");
  }
  const reservationRef = communityGroupMediaReservationRef(groupId, messageId);
  const walletRef = communityGroupWallet(auth.uid);
  let mediaPath = "";
  await db.runTransaction(async transaction => {
    const reservationSnapshot = await transaction.get(reservationRef);
    if (!reservationSnapshot.exists ||
        reservationSnapshot.data().uid !== auth.uid ||
        reservationSnapshot.data().status !== "pending") return;
    const reservation = reservationSnapshot.data();
    const walletSnapshot = await transaction.get(walletRef);
    const wallet = normalizedCommunityGroupWallet(walletSnapshot.data());
    transaction.set(walletRef, {
      ...wallet,
      coins: wallet.coins + reservation.cost,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.delete(reservationRef);
    mediaPath = reservation.mediaPath || "";
  });
  if (mediaPath) {
    try {
      await getStorage().bucket().file(mediaPath).delete({ ignoreNotFound: true });
    } catch (error) {
      logger.warn("Cancelled group chat media could not be removed from Storage.", {
        groupId, messageId, error
      });
    }
  }
  return { cancelled: Boolean(mediaPath) };
});

exports.startCommunityGroupCall = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const callId = String(request.data?.callId || "");
  const type = request.data?.type;
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(callId) ||
      !["voice", "video"].includes(type)) {
    throw new HttpsError("invalid-argument", "Choose a valid group call.");
  }
  const group = await requireGroupMember(groupId, auth.uid);
  if (group.group.data().locked === true) {
    throw new HttpsError("failed-precondition", "This group chat is locked by an administrator.");
  }
  const callRef = groupRef(groupId).collection("calls").doc(callId);
  await db.runTransaction(async transaction => {
    const [currentGroup, membership, existing] = await Promise.all([
      transaction.get(groupRef(groupId)),
      transaction.get(groupRef(groupId).collection("members").doc(auth.uid)),
      transaction.get(callRef)
    ]);
    if (!currentGroup.exists || !membership.exists ||
        membership.data().status !== "approved") {
      throw new HttpsError("permission-denied", "Join approval is required for this group.");
    }
    if (currentGroup.data().locked === true) {
      throw new HttpsError("failed-precondition", "This group chat is locked by an administrator.");
    }
    if (existing.exists) {
      if (existing.data().hostUid === auth.uid && existing.data().status === "active") return;
      throw new HttpsError("already-exists", "This group call ID is already in use.");
    }
    transaction.create(callRef, {
      callId, groupId, hostUid: auth.uid, type, status: "active",
      participantCount: 1,
      cameraCount: type === "video" ? 1 : 0,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(callRef.collection("participants").doc(auth.uid), {
      uid: auth.uid,
      status: "joined",
      cameraEnabled: type === "video",
      joinedAt: FieldValue.serverTimestamp()
    });
  });
  return { callId, groupId, status: "active" };
});

exports.joinCommunityGroupCall = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const callId = String(request.data?.callId || "");
  const requestedVideo = request.data?.videoEnabled === true;
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(callId)) {
    throw new HttpsError("invalid-argument", "Choose a valid group call.");
  }
  const callRef = groupRef(groupId).collection("calls").doc(callId);
  const participantsRef = callRef.collection("participants");
  let videoEnabled = false;
  await db.runTransaction(async transaction => {
    const [call, membership, participants] = await Promise.all([
      transaction.get(callRef),
      transaction.get(groupRef(groupId).collection("members").doc(auth.uid)),
      transaction.get(participantsRef.where("status", "==", "joined"))
    ]);
    if (!membership.exists || membership.data().status !== "approved") {
      throw new HttpsError("permission-denied", "Join approval is required for this group.");
    }
    if (!call.exists || call.data().status !== "active") {
      throw new HttpsError("not-found", "This group call is no longer active.");
    }
    const activeParticipants = participants.docs.filter(doc => doc.id !== auth.uid);
    const existing = participants.docs.find(doc => doc.id === auth.uid);
    const activeCameras = activeParticipants.filter(doc =>
      doc.data().cameraEnabled === true).length;
    videoEnabled = call.data().type === "video" &&
      requestedVideo &&
      activeCameras < 6;
    transaction.set(participantsRef.doc(auth.uid), {
      uid: auth.uid,
      status: "joined",
      cameraEnabled: videoEnabled,
      joinedAt: existing?.data()?.joinedAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.update(callRef, {
      participantCount: activeParticipants.length + 1,
      cameraCount: activeCameras + (videoEnabled ? 1 : 0),
      updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { callId, groupId, joined: true, videoEnabled };
});

exports.leaveCommunityGroupCall = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const callId = String(request.data?.callId || "");
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(callId)) {
    throw new HttpsError("invalid-argument", "Choose a valid group call.");
  }
  const participantRef = groupRef(groupId).collection("calls").doc(callId)
    .collection("participants").doc(auth.uid);
  await db.runTransaction(async transaction => {
    const callRef = groupRef(groupId).collection("calls").doc(callId);
    const [call, activeParticipants] = await Promise.all([
      transaction.get(callRef),
      transaction.get(callRef.collection("participants")
        .where("status", "==", "joined"))
    ]);
    if (!call.exists) return;
    const remaining = activeParticipants.docs.filter(doc => doc.id !== auth.uid);
    const participant = activeParticipants.docs.find(doc => doc.id === auth.uid);
    if (participant) {
      transaction.delete(participantRef);
    }
    if (remaining.length === 0) {
      transaction.update(callRef, {
        status: "ended",
        participantCount: 0,
        cameraCount: 0,
        endedAt: FieldValue.serverTimestamp(),
        endedBy: auth.uid,
        updatedAt: FieldValue.serverTimestamp()
      });
      return;
    }
    transaction.update(callRef, {
      participantCount: remaining.length,
      cameraCount: remaining.filter(doc =>
        doc.data().cameraEnabled === true).length,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { callId, left: true };
});

exports.endCommunityGroupCall = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const callId = String(request.data?.callId || "");
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(callId)) {
    throw new HttpsError("invalid-argument", "Choose a valid group call.");
  }
  const { membership } = await requireGroupMember(groupId, auth.uid);
  const callRef = groupRef(groupId).collection("calls").doc(callId);
  const call = await callRef.get();
  if (!call.exists) return { ended: true, alreadyEnded: true };
  if (call.data().hostUid !== auth.uid && membership.data().role !== "admin") {
    throw new HttpsError("permission-denied", "Only the call host or a group administrator can end this call.");
  }
  await callRef.update({ status: "ended", endedAt: FieldValue.serverTimestamp(), endedBy: auth.uid });
  return { ended: true, alreadyEnded: false };
});

exports.createCommunityGroupPost = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const text = String(request.data?.text || "").trim().slice(0, 2000);
  const media = Array.isArray(request.data?.media) ? request.data.media.slice(0, 10) : [];
  if (!media.length || media.some(item =>
    !item || !["image", "video"].includes(item.type) ||
    typeof item.path !== "string" ||
    !new RegExp(`^community-group-media/${groupId}/${auth.uid}/[A-Za-z0-9_.-]+$`).test(item.path))) {
    throw new HttpsError("invalid-argument", "Choose valid group photos or videos.");
  }
  const { group } = await requireGroupMember(groupId, auth.uid);
  const profile = await db.collection("users").doc(auth.uid).get();
  const postRef = groupRef(groupId).collection("posts").doc();
  await postRef.set({
    groupId, ownerUid: auth.uid,
    ownerName: String(profile.data()?.name || "Marketplace member").slice(0, 120),
    groupName: group.data().name,
    text, media, likesCount: 0, commentsCount: 0,
    createdAt: FieldValue.serverTimestamp()
  });
  return { postId: postRef.id };
});

exports.addCommunityGroupComment = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const postId = String(request.data?.postId || "");
  const text = String(request.data?.text || "").trim().slice(0, 1000);
  const voicePath = String(request.data?.voicePath || "");
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(postId) ||
      (!text && !voicePath) ||
      (voicePath && !new RegExp(
        `^community-group-media/${groupId}/${auth.uid}/voice_[A-Za-z0-9_-]+\\.(webm|mp4)$`
      ).test(voicePath))) {
    throw new HttpsError("invalid-argument", "Enter a valid group comment.");
  }
  await requireGroupMember(groupId, auth.uid);
  const profile = await db.collection("users").doc(auth.uid).get();
  const postRef = groupRef(groupId).collection("posts").doc(postId);
  const post = await postRef.get();
  if (!post.exists) throw new HttpsError("not-found", "Group post not found.");
  const commentRef = postRef.collection("comments").doc();
  await commentRef.set({
    authorUid: auth.uid,
    authorName: String(profile.data()?.name || "Marketplace member").slice(0, 120),
    text, voicePath: voicePath || "",
    createdAt: FieldValue.serverTimestamp()
  });
  await postRef.update({ commentsCount: FieldValue.increment(1) });
  return { commentId: commentRef.id };
});

exports.toggleCommunityGroupPostLike = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const postId = String(request.data?.postId || "");
  if (!validGroupId(groupId) || !/^[A-Za-z0-9_-]{20}$/.test(postId)) {
    throw new HttpsError("invalid-argument", "Choose a valid group post.");
  }
  const postRef = groupRef(groupId).collection("posts").doc(postId);
  const likeRef = postRef.collection("likes").doc(auth.uid);
  return db.runTransaction(async transaction => {
    const [post, like] = await Promise.all([
      transaction.get(postRef), transaction.get(likeRef)
    ]);
    if (!post.exists) throw new HttpsError("not-found", "Group post not found.");
    if (like.exists) {
      transaction.delete(likeRef);
      transaction.update(postRef, {
        likesCount: Math.max(0, Number(post.data().likesCount) - 1)
      });
      return { liked: false };
    }
    transaction.create(likeRef, {
      uid: auth.uid, createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(postRef, {
      likesCount: Number(post.data().likesCount) + 1
    });
    return { liked: true };
  });
});

exports.deleteCommunityGroupContent = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const groupId = String(request.data?.groupId || "");
  const type = request.data?.type;
  const id = String(request.data?.id || "");
  await requireGroupMember(groupId, auth.uid, true);
  const postId = String(request.data?.postId || "");
  const ref = type === "post"
    ? groupRef(groupId).collection("posts").doc(id)
    : type === "comment"
      ? groupRef(groupId).collection("posts").doc(postId).collection("comments").doc(id)
      : groupRef(groupId).collection("messages").doc(id);
  if (!["post", "message", "comment"].includes(type) ||
      !/^[A-Za-z0-9_-]{20}$/.test(id) ||
      (type === "comment" && !/^[A-Za-z0-9_-]{20}$/.test(postId))) {
    throw new HttpsError("invalid-argument", "Choose valid group content.");
  }
  const snapshot = await ref.get();
  if (!snapshot.exists) return { deleted: true, alreadyDeleted: true };
  await ref.delete();
  return { deleted: true, alreadyDeleted: false };
});

exports.getEscrowAdminMetrics = onCall(async request => {
  requireEscrowAdmin(request);
  const day = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
  const orders = db.collection("escrowOrders");
  const statuses = ["HELD_IN_ESCROW", "SHIPPED", "DISPUTED", "AUTO_REFUND_REQUIRED",
    "REFUND_INITIATING", "REFUND_PENDING", "REFUNDED", "RELEASED"];
  const methods = ["delivery", "pickup"];
  const activeOrders = orders.where("status", "in", ["HELD_IN_ESCROW", "SHIPPED", "DISPUTED",
    "AUTO_REFUND_REQUIRED", "REFUND_INITIATING", "REFUND_PENDING"]);
  const active = activeOrders.aggregate({ count: AggregateField.count(), total: AggregateField.sum("totalPaid") }).get();
  const activeCount = activeOrders.count().get();
  const checkIns = db.collection("quizWallets").where("dailyCheckInDay", "==", day).count().get();
  const breakdown = methods.flatMap(method => statuses.map(async status => {
    const result = await orders.where("fulfillment.method", "==", method)
      .where("status", "==", status).count().get();
    return { method, status, count: result.data().count };
  }));
  const [activeResult, activeCountResult, checkInResult, ...fulfillment] =
    await Promise.all([active, activeCount, checkIns, ...breakdown]);
  const count = checkInResult.data().count;
  const amount = activeResult.data().total;
  if (!Number.isSafeInteger(activeCountResult.data().count) || activeCountResult.data().count < 0 ||
      activeCountResult.data().count !== activeResult.data().count ||
      !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(count * 5) ||
      typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    throw new HttpsError("failed-precondition", "Dashboard metrics require reconciliation.");
  }
  return { day, activeOrders: activeCountResult.data().count, activeTotal: amount,
    dailyCheckIns: count, dailyCoins: count * 5, fulfillment };
});

exports.listEscrowAdminQueue = onCall(async request => {
  requireEscrowAdmin(request);
  const queues = {
    disputes: { collection: "escrowOrders", statuses: ["DISPUTED"] },
    refunds: { collection: "escrowRefunds", statuses: ["INITIATING", "PENDING"] },
    payouts: { collection: "escrowWithdrawals", statuses: ["INITIATING", "PENDING"] }
  };
  const kind = request.data?.kind;
  const cursor = request.data?.cursor;
  if (!Object.hasOwn(queues, kind) ||
      (cursor != null && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(cursor)))) {
    throw new HttpsError("invalid-argument", "Choose a valid queue and cursor.");
  }
  const queue = queues[kind];
  let query = db.collection(queue.collection).where("status", "in", queue.statuses)
    .orderBy(FieldPath.documentId()).limit(51);
  if (cursor) query = query.startAfter(cursor);
  const snapshot = await query.get();
  const page = snapshot.docs.slice(0, 50);
  const items = page.map(doc => {
    const data = doc.data();
    if (kind === "disputes") return { id: doc.id, status: data.status, productTitle: data.productTitle,
      buyerUid: data.buyerUid, vendorUid: data.vendorUid, disputeReason: data.disputeReason,
      productPrice: data.productPrice, totalPaid: data.totalPaid, transactionId: data.transactionId,
      dispatched: !!data.shippedAt, fulfillmentMethod: data.fulfillment?.method || "legacy" };
    if (kind === "refunds") return { id: doc.id, status: data.status, amountKobo: data.amountKobo,
      transactionId: data.transactionId, providerRefundId: data.providerRefundId || null,
      mode: data.mode || "automatic-or-test", initiatedBy: data.initiatedBy };
    return { id: doc.id, status: data.status, vendorUid: data.vendorUid, grossKobo: data.grossKobo,
      netKobo: data.netKobo, bankLastFour: data.bankLastFour, providerTransferId: data.providerTransferId || null };
  });
  return { items, nextCursor: snapshot.docs.length > 50 ? page[page.length - 1].id : null };
});

function escrowStoredBalance(snapshot, field) {
  if (!snapshot.exists) return 0;
  const value = snapshot.data()?.[field];
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpsError("failed-precondition", "The escrow ledger needs reconciliation.");
  }
  return value;
}

function escrowSandboxKey() {
  const key = FLW_SECRET_KEY.value();
  const projectId = process.env.GCLOUD_PROJECT;
  if (typeof key !== "string" || !key.startsWith("FLWSECK_TEST-") ||
      !projectId || projectId === "golden-eagle-marketplace" ||
      projectId !== process.env.ESCROW_TEST_PROJECT_ID) {
    throw new HttpsError("failed-precondition", "Escrow checkout requires a separate configured test project and Flutterwave test key.");
  }
  return key;
}

function escrowPaymentKey() {
  if (process.env.GCLOUD_PROJECT !== "golden-eagle-marketplace") {
    return escrowSandboxKey();
  }
  const key = FLW_SECRET_KEY.value();
  if (typeof key !== "string" || !/^FLWSECK-\S+$/.test(key)) {
    throw new HttpsError("failed-precondition", "Configure a live Flutterwave wallet secret key for escrow checkout.");
  }
  return key;
}

function vendorPayoutsEnabled() {
  return process.env.GCLOUD_PROJECT !== "golden-eagle-marketplace" ||
    process.env.ESCROW_LIVE_PAYOUTS_ENABLED === "true";
}

function vendorPayoutKey(requireEnabled = true) {
  if (requireEnabled && !vendorPayoutsEnabled()) {
    throw new HttpsError("failed-precondition", "Live vendor payouts are not enabled yet.");
  }
  return escrowPaymentKey();
}

function escrowCheckoutRedirectUrl() {
  if (process.env.GCLOUD_PROJECT === "golden-eagle-marketplace") {
    return PAYMENT_REDIRECT_URL;
  }
  let url;
  try {
    url = new URL(process.env.ESCROW_TEST_REDIRECT_URL);
  } catch (error) {
    throw new HttpsError("failed-precondition", "Configure an escrow test redirect URL.");
  }
  if (url.protocol !== "https:" || url.hostname === "goldenphoneshop.github.io" ||
      url.username || url.password) {
    throw new HttpsError("failed-precondition", "Escrow test checkout requires a separate HTTPS test site.");
  }
  return url.href;
}

function voucherCode(value) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z0-9_-]{4,32}$/.test(code)) {
    throw new HttpsError("invalid-argument", "Enter a voucher code of 4 to 32 letters, numbers, underscores or hyphens.");
  }
  return code;
}

function voucherPairRef(collection, code, uid) {
  const id = crypto.createHash("sha256").update(`${code}\0${uid}`).digest("hex");
  return db.collection(collection).doc(id);
}

exports.createStoreVoucher = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const code = voucherCode(request.data?.code);
  const scope = request.data?.scope;
  const type = request.data?.type;
  const value = request.data?.value;
  if (!["platform", "store"].includes(scope) || !["fixed", "percent"].includes(type) ||
      typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new HttpsError("invalid-argument", "Choose a valid voucher scope, type and discount.");
  }
  const units = Math.round(value * 100);
  if (!Number.isSafeInteger(units) || units < 1 || Math.abs(value * 100 - units) > 0.00001 ||
      (type === "percent" && units > 10000)) {
    throw new HttpsError("invalid-argument", "Enter a valid discount with at most two decimal places.");
  }
  const profile = await db.collection("users").doc(auth.uid).get();
  const isAdmin = isOwnerAdmin(auth);
  if (!isAdmin && (!profile.exists || profile.data().role !== "Vendor")) {
    throw new HttpsError("permission-denied", "Only vendors and administrators can create vouchers.");
  }
  if (scope === "platform" && !isAdmin) {
    throw new HttpsError("permission-denied", "Only administrators can create platform vouchers.");
  }
  const vendorUid = scope === "store" ? (isAdmin ? request.data?.vendorUid : auth.uid) : null;
  if (scope === "store") {
    if (typeof vendorUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(vendorUid)) {
      throw new HttpsError("invalid-argument", "Choose a valid vendor.");
    }
    const vendor = await db.collection("users").doc(vendorUid).get();
    if (!vendor.exists || vendor.data().role !== "Vendor") {
      throw new HttpsError("failed-precondition", "Choose an existing vendor.");
    }
  }
  const ref = db.collection("storeVouchers").doc(code);
  const now = Date.now();
  await db.runTransaction(async transaction => {
    const existing = await transaction.get(ref);
    if (existing.exists) throw new HttpsError("already-exists", "This voucher code is already in use.");
    transaction.create(ref, { code, scope, vendorUid, type, units, createdBy: auth.uid,
      expiresAtMs: now + 30 * 24 * 60 * 60 * 1000, createdAt: FieldValue.serverTimestamp() });
  });
  return { code, expiresAtMs: now + 30 * 24 * 60 * 60 * 1000 };
});

exports.setPlatformVoucherOptIn = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const code = voucherCode(request.data?.code);
  if (typeof request.data?.enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose whether to participate.");
  }
  const profileRef = db.collection("users").doc(auth.uid);
  const voucherRef = db.collection("storeVouchers").doc(code);
  const optInRef = voucherPairRef("voucherOptIns", code, auth.uid);
  await db.runTransaction(async transaction => {
    const [profile, voucher] = await Promise.all([transaction.get(profileRef), transaction.get(voucherRef)]);
    if (!profile.exists || profile.data().role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only vendors can opt in.");
    }
    if (!voucher.exists || voucher.data().scope !== "platform" ||
        voucher.data().expiresAtMs <= Date.now()) {
      throw new HttpsError("failed-precondition", "This platform voucher is unavailable.");
    }
    transaction.set(optInRef, { code, vendorUid: auth.uid, enabled: request.data.enabled,
      updatedAt: FieldValue.serverTimestamp() });
  });
  return { enabled: request.data.enabled };
});

exports.getPlatformVoucher = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const code = voucherCode(request.data?.code);
  const [profile, voucher] = await Promise.all([
    db.collection("users").doc(auth.uid).get(),
    db.collection("storeVouchers").doc(code).get()
  ]);
  if (!profile.exists || profile.data().role !== "Vendor") {
    throw new HttpsError("permission-denied", "Only vendors can view platform voucher terms.");
  }
  if (!voucher.exists || voucher.data().scope !== "platform" || voucher.data().expiresAtMs <= Date.now()) {
    throw new HttpsError("failed-precondition", "This platform voucher is unavailable.");
  }
  const { type, units, expiresAtMs } = voucher.data();
  return { code, type, value: units / 100, expiresAtMs };
});

async function readVoucherPrice(transaction, code, buyerUid, listing, priceKobo) {
  const ref = db.collection("storeVouchers").doc(code);
  const redemptionRef = voucherPairRef("voucherRedemptions", code, buyerUid);
  const optInRef = voucherPairRef("voucherOptIns", code, listing.ownerUid);
  const [voucher, redemption, optIn] = await Promise.all([
    transaction.get(ref), transaction.get(redemptionRef), transaction.get(optInRef)
  ]);
  if (!voucher.exists || !Number.isSafeInteger(voucher.data().expiresAtMs) ||
      voucher.data().expiresAtMs <= Date.now() ||
      (voucher.data().scope === "store" && voucher.data().vendorUid !== listing.ownerUid) ||
      (voucher.data().scope === "platform" && (!optIn.exists || optIn.data().enabled !== true)) ||
      !["store", "platform"].includes(voucher.data().scope)) {
    throw new HttpsError("failed-precondition", "This voucher is not available for this product.");
  }
  if (redemption.exists && redemption.data().status !== "RELEASED") {
    throw new HttpsError("failed-precondition", "This voucher has already been used or is reserved for another checkout.");
  }
  const { type, units } = voucher.data();
  if (!Number.isSafeInteger(units) || units <= 0 ||
      !["fixed", "percent"].includes(type) || (type === "percent" && units > 10000)) {
    throw new HttpsError("failed-precondition", "This voucher needs reconciliation.");
  }
  const discountKobo = type === "fixed" ? units
    : Number((BigInt(priceKobo) * BigInt(units) + 5000n) / 10000n);
  if (discountKobo <= 0 || priceKobo - discountKobo < 10000) {
    throw new HttpsError("failed-precondition", "This discount cannot be applied to this product.");
  }
  return { discountKobo, redemptionRef };
}

exports.quoteStoreVoucher = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const code = voucherCode(request.data?.code);
  const productId = request.data?.productId;
  if (typeof productId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(productId)) {
    throw new HttpsError("invalid-argument", "Choose a valid product.");
  }
  return db.runTransaction(async transaction => {
    const [buyer, product] = await Promise.all([
      transaction.get(db.collection("users").doc(auth.uid)),
      transaction.get(db.collection("products").doc(productId))
    ]);
    if (!buyer.exists || buyer.data().role !== "Buyer") {
      throw new HttpsError("permission-denied", "Only buyers can use vouchers.");
    }
    if (!product.exists || !product.data().ownerUid || product.data().ownerUid === auth.uid ||
        !Number.isSafeInteger(product.data().stock) || product.data().stock < 1) {
      throw new HttpsError("failed-precondition", "This product is not available.");
    }
    const priceKobo = escrowAmountKobo(product.data().price);
    const { discountKobo } = await readVoucherPrice(transaction, code, auth.uid, product.data(), priceKobo);
    const discountedPrice = (priceKobo - discountKobo) / 100;
    return { code, originalPrice: priceKobo / 100, discount: discountKobo / 100,
      productPrice: discountedPrice, platformFee: calculateEscrowFee(discountedPrice) };
  });
});

async function initiateMultiItemEscrowCheckout(request, auth, secret, redirectUrl) {
  const requestedPaymentMethod = request.data?.paymentMethod;
  if (requestedPaymentMethod !== undefined &&
      !["FLUTTERWAVE", "CASH_WALLET", "PICKUP_TRANSFER"].includes(requestedPaymentMethod)) {
    throw new HttpsError("invalid-argument", "Choose a valid escrow payment method.");
  }
  const useCashWallet = requestedPaymentMethod === "CASH_WALLET";
  const usePickupTransfer = requestedPaymentMethod === "PICKUP_TRANSFER";
  const requestedItems = request.data?.items;
  if (!Array.isArray(requestedItems) || requestedItems.length < 1 || requestedItems.length > 20) {
    throw new HttpsError("invalid-argument", "Select between 1 and 20 products.");
  }
  const normalizedItems = requestedItems.map(item => {
    if (!item || typeof item.productId !== "string" ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(item.productId) ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
      throw new HttpsError("invalid-argument", "Each cart item needs a valid product and quantity.");
    }
    return {
      productId: item.productId,
      quantity: item.quantity,
      expectedPriceKobo: escrowAmountKobo(item.expectedPrice)
    };
  });
  if (new Set(normalizedItems.map(item => item.productId)).size !== normalizedItems.length) {
    throw new HttpsError("invalid-argument", "Combine duplicate cart items before checkout.");
  }
  const buyer = await db.collection("users").doc(auth.uid).get();
  if (!buyer.exists || buyer.data().role !== "Buyer") {
    throw new HttpsError("permission-denied", "Only buyers can use escrow checkout.");
  }
  const buyerName = usePickupTransfer
    ? String(request.data?.buyerName || buyer.data().accountName ||
      buyer.data().name || auth.token.name || "").trim().replace(/\s+/g, " ").slice(0, 160)
    : "";
  const buyerPhone = usePickupTransfer
    ? normalizeNigerianPhone(request.data?.checkoutPhone || request.data?.phoneNumber ||
      buyer.data().phoneNumber || buyer.data().phonenumber || buyer.data().phone || "")
    : "";
  if (usePickupTransfer && (!buyerName || !buyerPhone)) {
    throw new HttpsError("invalid-argument",
      "Enter the buyer name and a valid Nigerian phone number for pickup transfer.");
  }
  const productRefs = normalizedItems.map(item => db.collection("products").doc(item.productId));
  const productSnapshots = await db.getAll(...productRefs);
  const listingItems = normalizedItems.map((item, index) => {
    const snapshot = productSnapshots[index];
    const listing = snapshot.data();
    if (!snapshot.exists || typeof listing?.ownerUid !== "string" ||
        listing.ownerUid === auth.uid || !Number.isSafeInteger(listing.stock) ||
        listing.stock < item.quantity || typeof listing.title !== "string" ||
        !listing.title.trim()) {
      throw new HttpsError("failed-precondition", "A selected product is unavailable or its stock changed.");
    }
    const unitPriceKobo = escrowAmountKobo(listing.price);
    if (unitPriceKobo !== item.expectedPriceKobo) {
      throw new HttpsError("failed-precondition", "A selected product price changed. Review the cart.");
    }
    return {
      productId: item.productId,
      quantity: item.quantity,
      ownerUid: listing.ownerUid,
      title: listing.title,
      unitPriceKobo,
      linePriceKobo: unitPriceKobo * item.quantity
    };
  });
  const vendorUid = listingItems[0].ownerUid;
  if (listingItems.some(item => item.ownerUid !== vendorUid)) {
    throw new HttpsError(
      "failed-precondition",
      "Checkout products from one vendor at a time. Separate products from other vendors."
    );
  }
  const [vendor, vendorWallet] = await Promise.all([
    db.collection("users").doc(vendorUid).get(),
    db.collection("cashWallets").doc(vendorUid).get()
  ]);
  if (!vendor.exists || vendor.data().role !== "Vendor") {
    throw new HttpsError("failed-precondition", "This cart does not have an eligible vendor.");
  }
  const testPickupWalletBypass = usePickupTransfer &&
    (!vendorWallet.exists || vendorWallet.data().status !== "ACTIVE") &&
    await isPickupWalletTestVendor(vendorUid, vendor.data());
  if (usePickupTransfer &&
      (!vendorWallet.exists || vendorWallet.data().status !== "ACTIVE") &&
      !testPickupWalletBypass) {
    throw new HttpsError("failed-precondition",
      "This vendor must activate a Golden Eagle Wallet before pickup transfers are available.");
  }
  const selected = request.data?.fulfillment;
  let fulfillment;
  let fulfillmentFee;
  if (selected?.method === "pickup") {
    const station = escrowFulfillment.stations.find(item => item.id === selected.stationId);
    if (!station) throw new HttpsError("invalid-argument", "Choose a valid pickup station.");
    fulfillment = { method: "pickup", stationId: station.id, stationName: station.label };
    fulfillmentFee = 0;
  } else if (selected?.method === "delivery") {
    const field = (name, max, required = true) => {
      const value = typeof selected[name] === "string" ? selected[name].trim() : "";
      if ((required && !value) || value.length > max) {
        throw new HttpsError("invalid-argument", `Enter a valid ${name}.`);
      }
      return value;
    };
    const phone = field("phone", 25);
    if (!/^\+?[0-9][0-9 ()-]{6,23}[0-9]$/.test(phone) ||
        phone.replace(/\D/g, "").length < 8) {
      throw new HttpsError("invalid-argument", "Enter a valid phone number.");
    }
    fulfillment = { method: "delivery", address: field("address", 200), city: field("city", 100),
      state: field("state", 100), phone, landmark: field("landmark", 200, false) };
    fulfillmentFee = escrowFulfillment.homeDeliveryFee;
  } else {
    throw new HttpsError("invalid-argument", "Choose a fulfillment method.");
  }
  if (usePickupTransfer && selected.method !== "pickup") {
    throw new HttpsError("failed-precondition",
      "Pay at Pickup is available only with pickup-station fulfillment.");
  }
  const email = auth.token.email_verified === true && typeof auth.token.email === "string"
    ? auth.token.email.trim()
    : typeof request.data?.checkoutEmail === "string" ? request.data.checkoutEmail.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new HttpsError("invalid-argument", "Enter an email address for your payment receipt.");
  }
  const txRef = usePickupTransfer ? pickupTransferTxRef() : `escrow-${crypto.randomUUID()}`;
  const pendingRef = db.collection("escrowPendingPayments").doc(txRef);
  const pickupOrderRef = db.collection("escrowOrders").doc(txRef);
  const pickupFields = usePickupTransfer ? pickupTransferOrderFields() : null;
  const pickupCodeRef = usePickupTransfer
    ? db.collection("pickupTransferCodes").doc(pickupFields.pickupCode)
    : null;
  const fulfillmentKobo = escrowAmountKobo(fulfillmentFee, true);
  const pricing = await db.runTransaction(async transaction => {
    const currentSnapshots = await Promise.all(productRefs.map(ref => transaction.get(ref)));
    const reservedItems = listingItems.map((item, index) => {
      const current = currentSnapshots[index];
      if (!current.exists || current.data().ownerUid !== item.ownerUid ||
          escrowAmountKobo(current.data().price) !== item.unitPriceKobo ||
          current.data().title !== item.title ||
          !Number.isSafeInteger(current.data().stock) || current.data().stock < item.quantity) {
        throw new HttpsError("failed-precondition", "A selected listing changed or is out of stock.");
      }
      transaction.update(productRefs[index], { stock: current.data().stock - item.quantity });
      return {
        productId: item.productId,
        productTitle: item.title,
        quantity: item.quantity,
        unitPrice: item.unitPriceKobo / 100,
        productPrice: item.linePriceKobo / 100
      };
    });
    const productKobo = reservedItems.reduce((total, item) =>
      total + escrowAmountKobo(item.productPrice), 0);
    const feeKobo = reservedItems.reduce((total, item) =>
      total + escrowAmountKobo(calculateEscrowFee(item.productPrice), true), 0);
    const totalKobo = productKobo + feeKobo + fulfillmentKobo;
    if (!Number.isSafeInteger(totalKobo)) {
      throw new HttpsError("failed-precondition", "The cart total is too large.");
    }
    const pendingData = {
      buyerUid: auth.uid,
      vendorUid,
      items: reservedItems,
      productId: reservedItems.length === 1 ? reservedItems[0].productId : null,
      productTitle: reservedItems.map(item => item.productTitle).join(", ").slice(0, 500),
      productPrice: productKobo / 100,
      platformFee: feeKobo / 100,
      fulfillment,
      fulfillmentFee,
      totalPaid: totalKobo / 100,
      currency: "NGN",
      email,
      buyerEmail: email,
      ...(usePickupTransfer ? {
        buyerName,
        buyerPhone,
        ...(testPickupWalletBypass ? {
          testPickupWalletBypass: true,
          vendorEmail: PICKUP_TEST_VENDOR_EMAIL
        } : {})
      } : {}),
      status: "PENDING",
      paymentMethod: usePickupTransfer ? "pickup_transfer"
        : useCashWallet ? "CASH_WALLET" : "FLUTTERWAVE",
      reservationStatus: "HELD",
      reservationExpiresAtMs: Date.now() + 15 * 60 * 1000,
      createdAt: FieldValue.serverTimestamp()
    };
    if (usePickupTransfer) {
      transaction.create(pickupOrderRef, {
        ...pendingData,
        status: "AWAITING_PICKUP",
        orderStatus: "awaiting_pickup",
        paymentStatus: "pending_pickup_transfer",
        reservationStatus: "HELD",
        ...pickupFields,
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.create(pickupCodeRef, {
        orderId: txRef, buyerUid: auth.uid, vendorUid,
        expiresAtMs: pickupFields.pickupExpiresAtMs,
        status: "ACTIVE",
        createdAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.create(pendingRef, pendingData);
    }
    return { productKobo, feeKobo, totalKobo };
  });
  if (usePickupTransfer) {
    let account;
    try {
      account = await createPickupTransferAccount({
        txRef,
        totalPaid: pricing.totalKobo / 100,
        email,
        buyerPhone,
        buyerName,
        pickupCode: pickupFields.pickupCode
      }, secret);
      await attachPickupTransferAccount(txRef, account);
    } catch (error) {
      await cancelPickupTransferAccountFailure(txRef);
      throw error;
    }
    return {
      checkoutUrl: null,
      txRef,
      pickupCode: pickupFields.pickupCode,
      ...account,
      buyerName,
      exactAmountNGN: pricing.totalKobo / 100,
      pickupWindowDays: pickupFields.pickupWindowDays,
      pickupExpiresAtMs: pickupFields.pickupExpiresAtMs,
      productPrice: pricing.productKobo / 100,
      platformFee: pricing.feeKobo / 100,
      fulfillmentFee,
      totalPaid: pricing.totalKobo / 100
    };
  }
  if (useCashWallet) {
    return {
      checkoutUrl: null,
      txRef,
      productPrice: pricing.productKobo / 100,
      platformFee: pricing.feeKobo / 100,
      fulfillmentFee,
      totalPaid: pricing.totalKobo / 100
    };
  }
  const response = await fetch("https://api.flutterwave.com/v3/payments", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      tx_ref: txRef,
      amount: pricing.totalKobo / 100,
      currency: "NGN",
      redirect_url: redirectUrl,
      customer: { email },
      meta: { fulfillment, fulfillmentFee, itemCount: listingItems.reduce((sum, item) => sum + item.quantity, 0) },
      configurations: { session_duration: 15 },
      customizations: { title: "Golden Eagle multi-item escrow checkout" }
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    logger.error("Escrow cart checkout initialization failed.", { txRef, status: response.status });
    throw new HttpsError("unavailable", "Flutterwave could not start checkout.");
  }
  const checkout = await response.json();
  const checkoutUrl = new URL(checkout.data?.link || "");
  if (checkout.status !== "success" || checkoutUrl.protocol !== "https:" ||
      checkoutUrl.hostname !== "checkout.flutterwave.com") {
    throw new HttpsError("unavailable", "Flutterwave returned an invalid checkout link.");
  }
  return {
    checkoutUrl: checkoutUrl.href,
    txRef,
    productPrice: pricing.productKobo / 100,
    platformFee: pricing.feeKobo / 100,
    fulfillmentFee,
    totalPaid: pricing.totalKobo / 100
  };
}

exports.initiateEscrowCheckout = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const requestedPaymentMethod = request.data?.paymentMethod;
    if (requestedPaymentMethod !== undefined &&
        !["FLUTTERWAVE", "CASH_WALLET", "PICKUP_TRANSFER"].includes(requestedPaymentMethod)) {
      throw new HttpsError("invalid-argument", "Choose a valid escrow payment method.");
    }
    const useCashWallet = requestedPaymentMethod === "CASH_WALLET";
    const usePickupTransfer = requestedPaymentMethod === "PICKUP_TRANSFER";
    const secret = escrowPaymentKey();
    const redirectUrl = escrowCheckoutRedirectUrl();
    if (Array.isArray(request.data?.items)) {
      return initiateMultiItemEscrowCheckout(request, auth, secret, redirectUrl);
    }
    const productId = request.data?.productId;
    if (typeof productId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(productId)) {
      throw new HttpsError("invalid-argument", "Choose a valid product.");
    }
    const [buyer, product] = await Promise.all([
      db.collection("users").doc(auth.uid).get(),
      db.collection("products").doc(productId).get()
    ]);
    if (!buyer.exists || buyer.data()?.role !== "Buyer") {
      throw new HttpsError("permission-denied", "Only buyers can use escrow checkout.");
    }
    if (!product.exists) throw new HttpsError("not-found", "This product is no longer available.");
    const listing = product.data();
    if (typeof listing.ownerUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(listing.ownerUid) ||
        typeof listing.title !== "string" || !listing.title.trim() ||
        listing.ownerUid === auth.uid ||
        !Number.isSafeInteger(listing.stock) || listing.stock < 1) {
      throw new HttpsError("failed-precondition", "This listing is not available for checkout.");
    }
    const [vendor, vendorWallet] = await Promise.all([
      db.collection("users").doc(listing.ownerUid).get(),
      db.collection("cashWallets").doc(listing.ownerUid).get()
    ]);
    if (!vendor.exists || vendor.data()?.role !== "Vendor") {
      throw new HttpsError("failed-precondition", "This listing does not have an eligible vendor.");
    }
    const testPickupWalletBypass = usePickupTransfer &&
      (!vendorWallet.exists || vendorWallet.data().status !== "ACTIVE") &&
      await isPickupWalletTestVendor(listing.ownerUid, vendor.data());
    if (usePickupTransfer &&
        (!vendorWallet.exists || vendorWallet.data().status !== "ACTIVE") &&
        !testPickupWalletBypass) {
      throw new HttpsError("failed-precondition",
        "This vendor must activate a Golden Eagle Wallet before pickup transfers are available.");
    }
    const priceKobo = escrowAmountKobo(listing.price);
    if (escrowAmountKobo(request.data?.expectedPrice) !== priceKobo) {
      throw new HttpsError("failed-precondition", "The product price changed. Review it before checkout.");
    }
    const code = request.data?.voucherCode ? voucherCode(request.data.voucherCode) : null;
    if (useCashWallet && code) {
      throw new HttpsError("failed-precondition",
        "Voucher escrow checkout must be paid through Flutterwave.");
    }
    const expectedDiscountKobo = code ? escrowAmountKobo(request.data?.expectedDiscount, true) : 0;
    const selected = request.data?.fulfillment;
    let fulfillment;
    let fulfillmentFee;
    if (selected?.method === "pickup") {
      const station = escrowFulfillment.stations.find(item => item.id === selected.stationId);
      if (!station) throw new HttpsError("invalid-argument", "Choose a valid pickup station.");
      fulfillment = { method: "pickup", stationId: station.id, stationName: station.label };
      fulfillmentFee = 0;
    } else if (selected?.method === "delivery") {
      const field = (name, max, required = true) => {
        const value = typeof selected[name] === "string" ? selected[name].trim() : "";
        if ((required && !value) || value.length > max) {
          throw new HttpsError("invalid-argument", `Enter a valid ${name}.`);
        }
        return value;
      };
      const phone = field("phone", 25);
      if (!/^\+?[0-9][0-9 ()-]{6,23}[0-9]$/.test(phone) ||
          phone.replace(/\D/g, "").length < 8) {
        throw new HttpsError("invalid-argument", "Enter a valid phone number.");
      }
      fulfillment = { method: "delivery", address: field("address", 200), city: field("city", 100),
        state: field("state", 100), phone, landmark: field("landmark", 200, false) };
      fulfillmentFee = escrowFulfillment.homeDeliveryFee;
    } else {
      throw new HttpsError("invalid-argument", "Choose a fulfillment method.");
    }
    if (usePickupTransfer && selected.method !== "pickup") {
      throw new HttpsError("failed-precondition",
        "Pay at Pickup is available only with pickup-station fulfillment.");
    }
    const fulfillmentKobo = escrowAmountKobo(fulfillmentFee, true);
    const email = auth.token.email_verified === true && typeof auth.token.email === "string"
      ? auth.token.email.trim()
      : typeof request.data?.checkoutEmail === "string" ? request.data.checkoutEmail.trim() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new HttpsError("invalid-argument", "Enter an email address for your payment receipt.");
    }
    const buyerName = usePickupTransfer
      ? String(request.data?.buyerName || buyer.data().accountName ||
        buyer.data().name || auth.token.name || "").trim().replace(/\s+/g, " ").slice(0, 160)
      : "";
    const buyerPhone = usePickupTransfer
      ? normalizeNigerianPhone(request.data?.checkoutPhone || request.data?.phoneNumber ||
        buyer.data().phoneNumber || buyer.data().phonenumber || buyer.data().phone || "")
      : "";
    if (usePickupTransfer && (!buyerName || !buyerPhone)) {
      throw new HttpsError("invalid-argument",
        "Enter the buyer name and a valid Nigerian phone number for pickup transfer.");
    }
    const txRef = usePickupTransfer ? pickupTransferTxRef() : `escrow-${crypto.randomUUID()}`;
    const pendingRef = db.collection("escrowPendingPayments").doc(txRef);
    const pickupOrderRef = db.collection("escrowOrders").doc(txRef);
    const pickupFields = usePickupTransfer ? pickupTransferOrderFields() : null;
    const pickupCodeRef = usePickupTransfer
      ? db.collection("pickupTransferCodes").doc(pickupFields.pickupCode)
      : null;
    const productRef = db.collection("products").doc(productId);
    const pricing = await db.runTransaction(async transaction => {
      const current = await transaction.get(productRef);
      if (!current.exists || current.data().ownerUid !== listing.ownerUid ||
          current.data().price !== listing.price || current.data().title !== listing.title ||
          !Number.isSafeInteger(current.data().stock) || current.data().stock < 1) {
        throw new HttpsError("failed-precondition", "This listing changed or is out of stock. Review it again.");
      }
      const voucher = code ? await readVoucherPrice(transaction, code, auth.uid, current.data(), priceKobo) : null;
      const discountKobo = voucher ? voucher.discountKobo : 0;
      if (discountKobo !== expectedDiscountKobo) {
        throw new HttpsError("failed-precondition", "The voucher discount changed. Review it again.");
      }
      const productKobo = priceKobo - discountKobo;
      if (productKobo < 10000) {
        throw new HttpsError("failed-precondition", "The product price must be at least NGN 100 so it can be refunded after dispatch.");
      }
      const feeKobo = escrowAmountKobo(calculateEscrowFee(productKobo / 100), true);
      const totalKobo = productKobo + feeKobo + fulfillmentKobo;
      if (!Number.isSafeInteger(totalKobo)) {
        throw new HttpsError("failed-precondition", "The product total is too large.");
      }
      transaction.update(productRef, { stock: current.data().stock - 1 });
      if (voucher) {
        transaction.set(voucher.redemptionRef, { code, buyerUid: auth.uid, txRef, status: "RESERVED" });
      }
      const pendingData = {
        buyerUid: auth.uid,
        vendorUid: listing.ownerUid,
        productId,
        productTitle: listing.title,
        productPrice: productKobo / 100,
        ...(code ? { voucherCode: code, originalProductPrice: priceKobo / 100,
          discount: discountKobo / 100 } : {}),
        platformFee: feeKobo / 100,
        fulfillment,
        fulfillmentFee,
        totalPaid: totalKobo / 100,
        currency: "NGN",
        email,
        buyerEmail: email,
        ...(usePickupTransfer ? {
          buyerName,
          buyerPhone,
          ...(testPickupWalletBypass ? {
            testPickupWalletBypass: true,
            vendorEmail: PICKUP_TEST_VENDOR_EMAIL
          } : {})
        } : {}),
        status: "PENDING",
        paymentMethod: usePickupTransfer ? "pickup_transfer"
          : useCashWallet ? "CASH_WALLET" : "FLUTTERWAVE",
        reservationStatus: "HELD",
        reservationExpiresAtMs: Date.now() + 15 * 60 * 1000,
        createdAt: FieldValue.serverTimestamp()
      };
      if (usePickupTransfer) {
        transaction.create(pickupOrderRef, {
          ...pendingData,
          items: [{ productId, productTitle: listing.title, quantity: 1,
            unitPrice: productKobo / 100, productPrice: productKobo / 100 }],
          status: "AWAITING_PICKUP",
          orderStatus: "awaiting_pickup",
          paymentStatus: "pending_pickup_transfer",
          ...pickupFields,
          createdAt: FieldValue.serverTimestamp()
        });
        transaction.create(pickupCodeRef, {
          orderId: txRef, buyerUid: auth.uid, vendorUid: listing.ownerUid,
          expiresAtMs: pickupFields.pickupExpiresAtMs,
          status: "ACTIVE",
          createdAt: FieldValue.serverTimestamp()
        });
      } else {
        transaction.create(pendingRef, pendingData);
      }
      return { productKobo, feeKobo, totalKobo, discountKobo };
    });
    const { productKobo, feeKobo, totalKobo, discountKobo } = pricing;
    if (usePickupTransfer) {
      let account;
      try {
        account = await createPickupTransferAccount({
          txRef,
          totalPaid: totalKobo / 100,
          email,
          buyerPhone,
          buyerName,
          pickupCode: pickupFields.pickupCode
        }, secret);
        await attachPickupTransferAccount(txRef, account);
      } catch (error) {
        await cancelPickupTransferAccountFailure(txRef);
        throw error;
      }
      return {
        checkoutUrl: null, txRef,
        pickupCode: pickupFields.pickupCode,
        ...account,
        buyerName,
        exactAmountNGN: totalKobo / 100,
        pickupWindowDays: pickupFields.pickupWindowDays,
        pickupExpiresAtMs: pickupFields.pickupExpiresAtMs,
        productPrice: productKobo / 100, originalProductPrice: priceKobo / 100,
        discount: discountKobo / 100, platformFee: feeKobo / 100,
        fulfillmentFee, totalPaid: totalKobo / 100
      };
    }
    if (useCashWallet) {
      return { checkoutUrl: null, txRef, productPrice: productKobo / 100,
        originalProductPrice: priceKobo / 100, discount: discountKobo / 100,
        platformFee: feeKobo / 100, fulfillmentFee, totalPaid: totalKobo / 100 };
    }
    const response = await fetch("https://api.flutterwave.com/v3/payments", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_ref: txRef,
        amount: totalKobo / 100,
        currency: "NGN",
        redirect_url: redirectUrl,
        customer: { email },
        meta: { fulfillment, fulfillmentFee },
        configurations: { session_duration: 15 },
        customizations: { title: "Golden Eagle escrow checkout" }
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      logger.error("Escrow checkout initialization failed.", { txRef, status: response.status });
      throw new HttpsError("unavailable", "Flutterwave could not start checkout.");
    }
    const checkout = await response.json();
    let checkoutUrl;
    try {
      checkoutUrl = new URL(checkout.data?.link);
    } catch (error) {
      logger.error("Flutterwave returned an invalid escrow checkout URL.", { txRef });
      throw new HttpsError("unavailable", "Flutterwave returned an invalid checkout link.");
    }
    if (checkout.status !== "success" || checkoutUrl.protocol !== "https:" ||
        checkoutUrl.hostname !== "checkout.flutterwave.com") {
      throw new HttpsError("unavailable", "Flutterwave returned an invalid checkout link.");
    }
    return { checkoutUrl: checkoutUrl.href, txRef, productPrice: productKobo / 100,
      originalProductPrice: priceKobo / 100, discount: discountKobo / 100,
      platformFee: feeKobo / 100, fulfillmentFee, totalPaid: totalKobo / 100 };
  }
);

async function verifyEscrowTransaction(txRef, transactionId, secret, verifiedPayment = null) {
  if (typeof txRef !== "string" || !/^escrow-[0-9a-f-]{36}$/i.test(txRef) ||
      typeof transactionId !== "string" || !/^\d{1,32}$/.test(transactionId)) {
    throw new HttpsError("invalid-argument", "The payment reference is invalid.");
  }
  const pendingRef = db.collection("escrowPendingPayments").doc(txRef);
  const pendingSnapshot = await pendingRef.get();
  if (!pendingSnapshot.exists) throw new HttpsError("not-found", "Escrow payment not found.");
  const pending = pendingSnapshot.data();
  let verification = null;
  let payment = verifiedPayment;
  if (!payment) {
    const response = await fetch(
      `https://api.flutterwave.com/v3/transactions/${transactionId}/verify`,
      { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000) }
    );
    if (!response.ok) {
      throw new HttpsError("unavailable", "Flutterwave could not verify the payment.");
    }
    verification = await response.json();
    payment = verification.data;
  }
  if ((!verification || verification.status === "success") && payment?.status === "failed" &&
      String(payment.id) === transactionId && payment.tx_ref === txRef) {
    await releaseExpiredEscrowStock(txRef, Date.now(), true);
    return { orderId: txRef, status: "FAILED" };
  }
  const paidKobo = Number(payment?.amount) * 100;
  const expectedKobo = escrowAmountKobo(pending.totalPaid);
  if (verification && verification.status !== "success" || payment?.status !== "successful" ||
      String(payment.id) !== transactionId || payment.tx_ref !== txRef || payment.currency !== "NGN" ||
      !Number.isFinite(paidKobo) || Math.abs(paidKobo - expectedKobo) > 0.00001 ||
      String(payment.customer?.email || "").toLowerCase() !== pending.email.toLowerCase()) {
    throw new HttpsError("failed-precondition", "The payment could not be verified against this order.");
  }
  const orderRef = db.collection("escrowOrders").doc(txRef);
  const transactionRef = db.collection("escrowPaymentTransactions").doc(transactionId);
  const result = await db.runTransaction(async transaction => {
    const [current, order, claim] = await Promise.all([
      transaction.get(pendingRef), transaction.get(orderRef), transaction.get(transactionRef)
    ]);
    if (!current.exists) throw new HttpsError("not-found", "Escrow payment not found.");
    const data = current.data();
    if (data.status === "VERIFIED" && data.transactionId === transactionId && order.exists &&
        claim.exists && claim.data().txRef === txRef) {
      return { orderId: txRef, alreadyVerified: true, status: order.data().status,
        needsRefund: order.data().status === "AUTO_REFUND_REQUIRED" };
    }
    if (data.status !== "PENDING" || order.exists || claim.exists ||
        data.totalPaid !== pending.totalPaid || data.buyerUid !== pending.buyerUid) {
      throw new HttpsError("failed-precondition", "The escrow payment needs reconciliation.");
    }
    const redemptionRef = data.voucherCode ? voucherPairRef("voucherRedemptions", data.voucherCode, data.buyerUid) : null;
    const redemption = redemptionRef ? await transaction.get(redemptionRef) : null;
    if (redemptionRef && !redemption.exists) {
      throw new HttpsError("failed-precondition", "The voucher payment needs reconciliation.");
    }
    const voucherAvailable = !redemptionRef || redemption.data().status === "RELEASED" ||
      (redemption.data().status === "RESERVED" && redemption.data().txRef === txRef);
    let needsRefund = false;
    if (data.reservationStatus === "RELEASED") {
      const reservationItems = Array.isArray(data.items) && data.items.length
        ? data.items
        : [{ productId: data.productId, quantity: 1 }];
      const productRefs = reservationItems.map(item => db.collection("products").doc(item.productId));
      const productSnapshots = await Promise.all(productRefs.map(ref => transaction.get(ref)));
      const stockAvailable = voucherAvailable && reservationItems.every((item, index) => {
        const product = productSnapshots[index];
        return product.exists && product.data().ownerUid === data.vendorUid &&
          Number.isSafeInteger(product.data().stock) && product.data().stock >= item.quantity;
      });
      if (stockAvailable) {
        reservationItems.forEach((item, index) => transaction.update(productRefs[index], {
          stock: productSnapshots[index].data().stock - item.quantity
        }));
      } else {
        needsRefund = true;
      }
    } else if (data.reservationStatus !== "HELD") {
      throw new HttpsError("failed-precondition", "The stock reservation needs reconciliation.");
    } else if (!voucherAvailable || (redemptionRef &&
        (redemption.data().status !== "RESERVED" || redemption.data().txRef !== txRef))) {
      throw new HttpsError("failed-precondition", "The voucher reservation needs reconciliation.");
    }
    if (redemptionRef && !needsRefund) {
      transaction.set(redemptionRef, { code: data.voucherCode, buyerUid: data.buyerUid,
        txRef, status: "USED", usedAt: FieldValue.serverTimestamp() });
    } else if (redemptionRef && redemption.data().status === "RESERVED" && redemption.data().txRef === txRef) {
      transaction.update(redemptionRef, { status: "RELEASED" });
    }
    transaction.create(orderRef, {
      buyerUid: data.buyerUid,
      vendorUid: data.vendorUid,
      ...(Array.isArray(data.items) ? { items: data.items } : {}),
      productId: data.productId,
      productTitle: data.productTitle,
      productPrice: data.productPrice,
      ...(data.voucherCode ? { voucherCode: data.voucherCode, originalProductPrice: data.originalProductPrice,
        discount: data.discount } : {}),
      platformFee: data.platformFee,
      ...(data.fulfillment ? { fulfillment: data.fulfillment, fulfillmentFee: data.fulfillmentFee } : {}),
      totalPaid: data.totalPaid,
      currency: data.currency,
      transactionId,
      status: needsRefund ? "AUTO_REFUND_REQUIRED" : "HELD_IN_ESCROW",
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(transactionRef, { txRef, createdAt: FieldValue.serverTimestamp() });
    transaction.update(pendingRef, {
      status: "VERIFIED", reservationStatus: needsRefund ? "REFUND_NEEDED" : "CONSUMED",
      transactionId, verifiedAt: FieldValue.serverTimestamp()
    });
    return { orderId: txRef, alreadyVerified: false,
      status: needsRefund ? "AUTO_REFUND_REQUIRED" : "HELD_IN_ESCROW", needsRefund };
  });
  if (result.needsRefund) {
    const refund = await startEscrowRefund(txRef, secret, "automatic", "AUTO_REFUND_REQUIRED");
    result.status = refund.status;
  }
  return { orderId: result.orderId, alreadyVerified: result.alreadyVerified, status: result.status };
}

exports.verifyEscrowPayment = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const secret = escrowPaymentKey();
    const txRef = request.data?.txRef;
    if (typeof txRef !== "string" || !/^escrow-[0-9a-f-]{36}$/i.test(txRef)) {
      throw new HttpsError("invalid-argument", "The payment reference is invalid.");
    }
    const pending = await db.collection("escrowPendingPayments").doc(txRef).get();
    if (!pending.exists || pending.data().buyerUid !== auth.uid) {
      throw new HttpsError("not-found", "This payment does not belong to your account.");
    }
    const result = await verifyEscrowTransaction(txRef, request.data?.transactionId, secret);
    if (result.status === "FAILED") {
      throw new HttpsError("failed-precondition", "Flutterwave reports that this payment attempt failed. Check your order before retrying.");
    }
    return result;
  }
);

async function releaseExpiredEscrowStock(txRef, now, paymentFailed = false) {
  const pendingRef = db.collection("escrowPendingPayments").doc(txRef);
  return db.runTransaction(async transaction => {
    const pending = await transaction.get(pendingRef);
    if (!pending.exists || pending.data().status !== "PENDING" ||
        pending.data().reservationStatus !== "HELD" ||
        (!paymentFailed && pending.data().reservationExpiresAtMs > now)) return false;
    const data = pending.data();
    const reservationItems = Array.isArray(data.items) && data.items.length
      ? data.items
      : [{ productId: data.productId, quantity: 1 }];
    const productRefs = reservationItems.map(item => db.collection("products").doc(item.productId));
    const products = await Promise.all(productRefs.map(ref => transaction.get(ref)));
    const redemptionRef = data.voucherCode ? voucherPairRef("voucherRedemptions", data.voucherCode, data.buyerUid) : null;
    const redemption = redemptionRef ? await transaction.get(redemptionRef) : null;
    if (redemptionRef && (!redemption.exists || redemption.data().status !== "RESERVED" ||
        redemption.data().txRef !== txRef)) {
      throw new HttpsError("failed-precondition", "The voucher reservation needs reconciliation.");
    }
    reservationItems.forEach((item, index) => {
      const product = products[index];
      if (product.exists && product.data().ownerUid === data.vendorUid) {
        const restored = product.data().stock + item.quantity;
        if (!Number.isSafeInteger(product.data().stock) || product.data().stock < 0 ||
            !Number.isSafeInteger(restored)) {
          throw new HttpsError("failed-precondition", "The product stock needs reconciliation.");
        }
        transaction.update(productRefs[index], { stock: restored });
      } else {
        logger.error("Escrow reservation product no longer exists.", { txRef, productId: item.productId });
      }
    });
    if (redemptionRef) transaction.update(redemptionRef, { status: "RELEASED" });
    transaction.update(pendingRef, {
      reservationStatus: "RELEASED", reservationReleasedAt: FieldValue.serverTimestamp()
    });
    return true;
  });
}

exports.reconcileExpiredEscrowPayments = onSchedule(
  { schedule: "every 5 minutes", secrets: [FLW_SECRET_KEY], timeoutSeconds: 540 },
  async () => {
    const secret = escrowPaymentKey();
    const now = Date.now();
    let cursor = null;
    while (true) {
      let query = db.collection("escrowPendingPayments")
        .where("reservationStatus", "in", ["HELD", "RELEASED", "REFUND_NEEDED"])
        .orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const batch = await query.get();
      if (batch.empty) break;
      for (const doc of batch.docs) {
        const data = doc.data();
        if (data.reservationStatus === "REFUND_NEEDED" && data.status === "VERIFIED") {
          try {
            await startEscrowRefund(doc.id, secret, "automatic", "AUTO_REFUND_REQUIRED");
          } catch (error) {
            logger.error("Escrow automatic refund recovery failed.", { txRef: doc.id, error: error.message });
          }
          continue;
        }
        if (data.status !== "PENDING" || !Number.isSafeInteger(data.reservationExpiresAtMs) ||
            data.reservationExpiresAtMs > now) continue;
        try {
          await releaseExpiredEscrowStock(doc.id, now);
          const queryString = new URLSearchParams({ tx_ref: doc.id });
          const response = await fetch(`https://api.flutterwave.com/v3/transactions/verify_by_reference?${queryString}`, {
            headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
          });
          if (!response.ok) {
            logger.error("Escrow payment lookup failed.", { txRef: doc.id, status: response.status });
            continue;
          }
          const result = await response.json();
          if (result.status !== "success") {
            logger.error("Escrow payment lookup was not successful.", { txRef: doc.id });
            continue;
          }
          if (result.data?.status === "successful") {
            await verifyEscrowTransaction(doc.id, String(result.data.id || ""), secret);
          }
        } catch (error) {
          logger.error("Escrow payment recovery failed.", { txRef: doc.id, error: error.message });
        }
      }
      cursor = batch.docs[batch.docs.length - 1];
      if (batch.docs.length < 100) break;
    }
  }
);

exports.flutterwaveEscrowTestWebhook = onRequest(
  { secrets: [FLW_SECRET_KEY, FLW_SECRET_HASH] },
  async (request, response) => {
    if (request.method !== "POST") {
      response.status(405).send("Method not allowed.");
      return;
    }
    const secretHash = FLW_SECRET_HASH.value();
    const received = request.get("verif-hash");
    if (typeof secretHash !== "string" || !secretHash ||
        typeof received !== "string") {
      response.status(401).send("Invalid webhook signature.");
      return;
    }
    const expectedBuffer = Buffer.from(secretHash);
    const receivedBuffer = Buffer.from(received);
    if (expectedBuffer.length !== receivedBuffer.length ||
        !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
      response.status(401).send("Invalid webhook signature.");
      return;
    }
    let secret;
    try {
      secret = escrowSandboxKey();
    } catch (error) {
      logger.error("Escrow test webhook is not configured for a test environment.");
      response.status(503).send("Escrow test environment unavailable.");
      return;
    }
    try {
      await routeEscrowWebhookEvent(request.body, secret);
      response.status(200).send("Event processed.");
    } catch (error) {
      logger.error("Escrow test webhook verification failed.", { code: error.code || "unknown" });
      response.status(500).send("Event requires reconciliation.");
    }
  }
);

async function routeEscrowWebhookEvent(body, secret) {
  const event = body?.event;
  const data = body?.data || body;
  if ((event === "charge.completed" || event === "charge.succeeded") &&
      typeof data?.tx_ref === "string" && data.tx_ref.startsWith("pickup-")) {
    const payment = await verifyFlutterwaveWebhookTransaction(
      String(data.id || ""), data.tx_ref
    );
    await fulfillPickupTransferWebhook(payment, String(data.id || ""), data.tx_ref);
    return true;
  }
  if ((event === "charge.completed" || event === "charge.failed") &&
      typeof data?.tx_ref === "string" && data.tx_ref.startsWith("escrow-")) {
    await verifyEscrowTransaction(data.tx_ref, String(data.id || ""), secret);
    return true;
  }
  if (event === "transfer.completed" && typeof data?.reference === "string" &&
      /^escrow-payout-[a-f0-9]{64}$/.test(data.reference)) {
    const withdrawalId = data.reference.slice("escrow-payout-".length);
    const snapshot = await db.collection("escrowWithdrawals").doc(withdrawalId).get();
    const transferId = String(data.id || "");
    if (!snapshot.exists || !/^\d{1,32}$/.test(transferId) ||
        (snapshot.data().providerTransferId && snapshot.data().providerTransferId !== transferId)) {
      throw new HttpsError("failed-precondition", "The transfer needs reconciliation.");
    }
    await checkEscrowWithdrawalStatus(withdrawalId, snapshot.data().vendorUid, secret, transferId);
    return true;
  }
  if ((event === "transfer.completed" || event === "transfer.failed") &&
      typeof data?.reference === "string" &&
      /^ge_w_[A-Za-z0-9_-]{35}$/.test(data.reference)) {
    const mapping = await db.collection("walletWithdrawalRefs").doc(data.reference).get();
    if (!mapping.exists || !/^[a-f0-9]{64}$/.test(String(mapping.data()?.withdrawalId || ""))) {
      logger.warn("Flutterwave wallet transfer reference is not mapped.", {
        reference: data.reference
      });
      return false;
    }
    await reconcileCashWalletWithdrawal(mapping.data().withdrawalId, String(data.id || ""), secret);
    return true;
  }
  const rawRefund = !event && data && Object.hasOwn(data, "TransactionId") &&
    Object.hasOwn(data, "AmountRefunded") && Object.hasOwn(data, "id");
  if (event === "refund.completed" || rawRefund) {
    const transactionId = String(data?.transaction_id || data?.tx_id || data?.TransactionId || "");
    if (!/^\d{1,32}$/.test(transactionId)) {
      throw new HttpsError("invalid-argument", "The refund transaction ID is invalid.");
    }
    const claim = await db.collection("escrowPaymentTransactions").doc(transactionId).get();
    if (!claim.exists) return false;
    const orderId = claim.data().txRef;
    const refund = await db.collection("escrowRefunds").doc(orderId).get();
    const refundId = String(data.id || "");
    if (!refund.exists || !/^\d{1,32}$/.test(refundId) ||
        (refund.data().providerRefundId && refund.data().providerRefundId !== refundId)) {
      throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
    }
    await checkEscrowRefundStatus(orderId, secret, refundId);
    return true;
  }
  return false;
}

async function findVendorPayoutQuote(netKobo, quoteFeeKobo) {
  const maxNetKobo = 2147483647 * 100;
  if (!Number.isSafeInteger(netKobo) || netKobo < 200000 ||
      netKobo > maxNetKobo || netKobo % 100 !== 0) {
    throw new HttpsError("invalid-argument", "Withdraw a whole-naira amount between NGN 2,000 and NGN 2,147,483,647.");
  }
  const commissionRate = netKobo < 1000000 ? 15
    : netKobo < 5000000 ? 25
      : netKobo < 20000000 ? 35 : 50;
  const baseFeeKobo = 50000;
  const commissionKobo = Math.round(netKobo * commissionRate / 1000);
  const providerFeeKobo = await quoteFeeKobo(netKobo / 100);
  if (!Number.isSafeInteger(providerFeeKobo) || providerFeeKobo < 0) {
    throw new HttpsError("unavailable", "Flutterwave returned an invalid transfer fee.");
  }
  const debitedKobo = baseFeeKobo + commissionKobo + providerFeeKobo + netKobo;
  if (!Number.isSafeInteger(debitedKobo)) {
    throw new HttpsError("failed-precondition", "The payout amount needs reconciliation.");
  }
  return {
    grossKobo: debitedKobo,
    baseFeeKobo,
    commissionKobo,
    providerFeeKobo,
    netKobo,
    retainedBalanceKobo: 0,
    debitedKobo
  };
}

async function fetchVendorTransferFee(secret, netNaira) {
  const query = new URLSearchParams({ amount: String(netNaira), currency: "NGN", type: "account" });
  const response = await fetch(`https://api.flutterwave.com/v3/transfers/fee?${query}`, {
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    logger.error("Flutterwave transfer fee quote failed.", { status: response.status });
    throw new HttpsError("unavailable", "Flutterwave could not quote the transfer fee.");
  }
  const quote = await response.json();
  const fees = Array.isArray(quote.data) ? quote.data.filter(item =>
    item && item.currency === "NGN" && item.fee_type === "value") : [];
  const rawFee = fees.length === 1 ? fees[0].fee : null;
  const fee = typeof rawFee === "number" ||
    (typeof rawFee === "string" && /^\d+(\.\d+)?$/.test(rawFee))
    ? Number(rawFee) : NaN;
  if (quote.status !== "success" || !Number.isFinite(fee) || fee < 0 ||
      !Number.isSafeInteger(Math.ceil(fee * 100))) {
    throw new HttpsError("unavailable", "Flutterwave returned an invalid transfer fee.");
  }
  return Math.ceil(fee * 100 - 0.00000001);
}

function sanitizeProviderDiagnostic(value, fallback = "Flutterwave transfer request was rejected.") {
  const text = typeof value === "string" ? value : fallback;
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/FLWSECK(?:_TEST)?-[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 500) || fallback;
}

async function readProviderTransferResponse(response) {
  if (typeof response.text === "function") {
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch (error) {
        body = null;
      }
    }
    return { body, rawText: text, rawTextLength: text.length };
  }
  return { body: await response.json(), rawText: "", rawTextLength: 0 };
}

function sanitizeFlutterwaveResponseBody(body, rawText = "") {
  const cloned = typeof body === "object" && body !== null
    ? JSON.parse(JSON.stringify(body))
    : null;
  const redact = value => {
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== "object") return value;
    const safe = {};
    for (const [key, item] of Object.entries(value)) {
      if (/account_number|authorization|secret|token|pin|bvn|nin/i.test(key)) {
        safe[key] = "[REDACTED]";
      } else {
        safe[key] = redact(item);
      }
    }
    return safe;
  };
  if (cloned) return redact(cloned);
  return sanitizeProviderDiagnostic(rawText, "No parseable provider response body.");
}

function providerTransferDiagnostic(status, body, fallback) {
  const providerStatus = typeof body?.status === "string"
    ? sanitizeProviderDiagnostic(body.status, "unknown")
    : "unknown";
  const rawCode = body?.code || body?.error?.code || body?.data?.code || body?.data?.error_code;
  const providerErrorCode = rawCode === undefined || rawCode === null
    ? "unknown"
    : sanitizeProviderDiagnostic(String(rawCode), "unknown");
  const candidate = body?.message || body?.error?.message || body?.data?.message || fallback;
  return {
    providerHttpStatus: Number.isSafeInteger(status) ? status : 0,
    providerStatus,
    providerErrorCode,
    providerErrorMessage: sanitizeProviderDiagnostic(candidate, fallback)
  };
}

function walletWithdrawalRejectionMessage(diagnostic) {
  const providerMessage = String(diagnostic?.providerErrorMessage || "");
  if (/IP whitelisting|whitelist(?:ed|ing)? IP|access this service/i.test(providerMessage)) {
    return "Wallet withdrawals are temporarily unavailable while Flutterwave enables the " +
      "approved static IP. No money was sent, and the reserved amount has been returned to " +
      "your wallet. Please try again after the IP allowlist is confirmed.";
  }
  return `Flutterwave rejected the withdrawal: ${providerMessage || "The transfer was rejected."}`;
}

async function saveProviderTransferDiagnostic(ref, diagnostic) {
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists || snapshot.data().status !== "INITIATING") return;
    transaction.update(ref, {
      providerHttpStatus: diagnostic.providerHttpStatus,
      providerErrorStatus: diagnostic.providerStatus,
      providerErrorCode: diagnostic.providerErrorCode,
      providerErrorMessage: diagnostic.providerErrorMessage,
      providerErrorAt: FieldValue.serverTimestamp()
    });
  });
}

async function failRejectedProviderTransfer(ref, vendorUid, diagnostic) {
  const balanceRef = db.collection("vendorPayoutBalances").doc(vendorUid);
  await db.runTransaction(async transaction => {
    const [snapshot, balanceSnapshot] = await Promise.all([
      transaction.get(ref),
      transaction.get(balanceRef)
    ]);
    if (!snapshot.exists || snapshot.data().status !== "INITIATING" ||
        snapshot.data().providerTransferId) {
      return false;
    }
    const payout = snapshot.data();
    const debit = payout.debitedKobo;
    const restored = escrowStoredBalance(balanceSnapshot, "availableKobo") + debit;
    const parts = ["netKobo", "baseFeeKobo", "commissionKobo", "providerFeeKobo"]
      .map(field => payout[field]);
    if (!balanceSnapshot.exists || !Number.isSafeInteger(debit) || debit <= 0 ||
        parts.some(value => !Number.isSafeInteger(value) || value < 0) ||
        parts.reduce((sum, value) => sum + value, 0) !== debit ||
        !Number.isSafeInteger(restored)) {
      throw new HttpsError("failed-precondition", "The payout ledger needs reconciliation.");
    }
    transaction.set(balanceRef, {
      availableKobo: restored,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.update(ref, {
      status: "FAILED",
      providerHttpStatus: diagnostic.providerHttpStatus,
      providerErrorStatus: diagnostic.providerStatus,
      providerErrorMessage: diagnostic.providerErrorMessage,
      providerErrorAt: FieldValue.serverTimestamp(),
      refundedAt: FieldValue.serverTimestamp()
    });
    return true;
  });
}

exports.getVendorPayoutQuote = onCall(
  { secrets: [FLW_SECRET_KEY], timeoutSeconds: 120 },
  async request => {
    const auth = requireVerifiedUser(request);
    const secret = vendorPayoutKey();
    const netKobo = escrowAmountKobo(request.data?.amount);
    const [profile, balance] = await Promise.all([
      db.collection("users").doc(auth.uid).get(),
      db.collection("vendorPayoutBalances").doc(auth.uid).get()
    ]);
    if (!profile.exists || profile.data()?.role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only vendors can request a payout quote.");
    }
    const quote = await findVendorPayoutQuote(netKobo, netNaira =>
      fetchVendorTransferFee(secret, netNaira));
    if (quote.debitedKobo > escrowStoredBalance(balance, "availableKobo")) {
      throw new HttpsError("failed-precondition", "Your releasable payout balance is too low.");
    }
    return quote;
  }
);

exports.getVendorPayoutBanks = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const secret = vendorPayoutKey();
    const profile = await db.collection("users").doc(auth.uid).get();
    if (!profile.exists || profile.data()?.role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only vendors can access payout banks.");
    }
    return { banks: await fetchNigerianBanks(secret) };
  }
);

exports.saveVendorBankAccount = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const secret = vendorPayoutKey();
    const bankCode = request.data?.bankCode;
    const accountNumber = request.data?.accountNumber;
    if (typeof bankCode !== "string" || !/^\d{3,6}$/.test(bankCode) ||
        typeof accountNumber !== "string" || !/^\d{10}$/.test(accountNumber)) {
      throw new HttpsError("invalid-argument", "Enter a valid Nigerian bank code and account number.");
    }
    const profileRef = db.collection("users").doc(auth.uid);
    const profile = await profileRef.get();
    if (!profile.exists || profile.data()?.role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only vendors can register payout accounts.");
    }
    const response = await fetch("https://api.flutterwave.com/v3/accounts/resolve", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account_bank: bankCode, account_number: accountNumber }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not verify the bank account.");
    const result = await response.json();
    const name = result.data?.account_name;
    if (result.status !== "success" || result.data?.account_number !== accountNumber ||
        typeof name !== "string" || !name.trim() || name.length > 200) {
      throw new HttpsError("failed-precondition", "Flutterwave could not verify the bank account.");
    }
    const version = crypto.randomUUID();
    const bankRef = db.collection("escrowVendorBankAccounts").doc(auth.uid);
    await db.runTransaction(async transaction => {
      const currentProfile = await transaction.get(profileRef);
      if (!currentProfile.exists || currentProfile.data()?.role !== "Vendor") {
        throw new HttpsError("permission-denied", "Only vendors can register payout accounts.");
      }
      transaction.set(bankRef, {
        bankCode, accountNumber, accountName: name.trim(), version,
        updatedAt: FieldValue.serverTimestamp()
      });
    });
    return { bankCode, lastFour: accountNumber.slice(-4), accountName: name.trim(), version };
  }
);

exports.getVendorBankAccount = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const profile = await db.collection("users").doc(auth.uid).get();
    if (!profile.exists || profile.data()?.role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only vendors can view payout accounts.");
    }
    if (!vendorPayoutsEnabled()) return { configured: false, payoutsEnabled: false };
    vendorPayoutKey();
    const snapshot = await db.collection("escrowVendorBankAccounts").doc(auth.uid).get();
    if (!snapshot.exists) return { configured: false, payoutsEnabled: true };
    const account = snapshot.data();
    if (typeof account.bankCode !== "string" || !/^\d{3,6}$/.test(account.bankCode) ||
        typeof account.accountNumber !== "string" || !/^\d{10}$/.test(account.accountNumber) ||
        typeof account.accountName !== "string" || typeof account.version !== "string") {
      throw new HttpsError("failed-precondition", "The payout account needs reconciliation.");
    }
    return { configured: true, payoutsEnabled: true, bankCode: account.bankCode, lastFour: account.accountNumber.slice(-4),
      accountName: account.accountName, version: account.version };
  }
);

exports.requestVendorWithdrawal = onCall(
  { secrets: [FLW_SECRET_KEY], timeoutSeconds: 120 },
  async request => {
    const auth = requireVerifiedUser(request);
    const operationId = request.data?.operationId;
    if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{20,128}$/.test(operationId)) {
      throw new HttpsError("invalid-argument", "A valid withdrawal request ID is required.");
    }
    const netKobo = escrowAmountKobo(request.data?.amount);
    const withdrawalId = crypto.createHash("sha256").update(`${auth.uid}\0${operationId}`).digest("hex");
    const withdrawalRef = db.collection("escrowWithdrawals").doc(withdrawalId);
    const prior = await withdrawalRef.get();
    if (prior.exists) return { withdrawalId, status: prior.data().status, alreadyRequested: true };
    const secret = vendorPayoutKey();
    const bankRef = db.collection("escrowVendorBankAccounts").doc(auth.uid);
    const bankSnapshot = await bankRef.get();
    if (!bankSnapshot.exists || bankSnapshot.data().version !== request.data?.bankVersion) {
      throw new HttpsError("failed-precondition", "Confirm the current payout bank account before withdrawing.");
    }
    const bank = bankSnapshot.data();
    if (!/^\d{3,6}$/.test(bank.bankCode || "") || !/^\d{10}$/.test(bank.accountNumber || "")) {
      throw new HttpsError("failed-precondition", "The payout bank account needs reconciliation.");
    }
    const quote = await findVendorPayoutQuote(netKobo, netNaira => fetchVendorTransferFee(secret, netNaira));
    const expected = request.data?.quote;
    const fields = ["grossKobo", "baseFeeKobo", "commissionKobo", "providerFeeKobo",
      "netKobo", "retainedBalanceKobo", "debitedKobo"];
    if (!expected || fields.some(field => expected[field] !== quote[field])) {
      throw new HttpsError("failed-precondition", "The payout quote changed. Review the new fees before confirming.");
    }
    const profileRef = db.collection("users").doc(auth.uid);
    const balanceRef = db.collection("vendorPayoutBalances").doc(auth.uid);
    const reference = `escrow-payout-${withdrawalId}`;
    const reserved = await db.runTransaction(async transaction => {
      const [profile, balance, currentBank, existing] = await Promise.all([
        transaction.get(profileRef), transaction.get(balanceRef),
        transaction.get(bankRef), transaction.get(withdrawalRef)
      ]);
      if (existing.exists) return false;
      if (!profile.exists || profile.data()?.role !== "Vendor") {
        throw new HttpsError("permission-denied", "Only vendors can withdraw.");
      }
      if (!currentBank.exists || currentBank.data().version !== bank.version) {
        throw new HttpsError("failed-precondition", "The payout bank account changed. Review it again.");
      }
      const availableKobo = escrowStoredBalance(balance, "availableKobo");
      if (availableKobo < quote.debitedKobo) {
        throw new HttpsError("failed-precondition", "Your releasable payout balance is too low.");
      }
      transaction.set(balanceRef, {
        availableKobo: availableKobo - quote.debitedKobo,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.create(withdrawalRef, {
        vendorUid: auth.uid, reference, bankVersion: bank.version,
        bankLastFour: bank.accountNumber.slice(-4), ...quote,
        status: "INITIATING", createdAt: FieldValue.serverTimestamp()
      });
      return true;
    });
    if (!reserved) {
      const existing = await withdrawalRef.get();
      return { withdrawalId, status: existing.data().status, alreadyRequested: true };
    }
    let result;
    try {
      const response = await fetch("https://api.flutterwave.com/v3/transfers", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          account_bank: bank.bankCode, account_number: bank.accountNumber,
          amount: quote.netKobo / 100, currency: "NGN", debit_currency: "NGN",
          reference, narration: "Escrow vendor payout"
        }),
        signal: AbortSignal.timeout(15000)
      });
      const parsed = await readProviderTransferResponse(response);
      result = parsed.body;
      if (!response.ok) {
        const diagnostic = providerTransferDiagnostic(
          response.status,
          result,
          "Flutterwave did not return a transfer response body."
        );
        await saveProviderTransferDiagnostic(withdrawalRef, diagnostic);
        logger.error("Flutterwave transfer request rejected.", {
          withdrawalId,
          providerHttpStatus: diagnostic.providerHttpStatus,
          providerStatus: diagnostic.providerStatus,
          providerMessage: diagnostic.providerErrorMessage
        });
        if (response.status >= 400 && response.status < 500) {
          await failRejectedProviderTransfer(withdrawalRef, auth.uid, diagnostic);
        }
        throw new Error(`Transfer request returned HTTP ${response.status}.`);
      }
    } catch (error) {
      logger.error("Escrow payout requires reconciliation.", { withdrawalId, error: error.message });
      throw new HttpsError("unavailable", "Payout status is uncertain. Contact support; do not retry.");
    }
    const transfer = result.data;
    const transferId = String(transfer?.id || "");
    const transferFee = transfer?.fee;
    if (result.status !== "success" || !/^\d{1,32}$/.test(transferId) ||
        transfer.reference !== reference || transfer.currency !== "NGN" ||
        Number(transfer.amount) !== quote.netKobo / 100 ||
        (transfer.status !== "FAILED" && (typeof transferFee !== "number" ||
          !Number.isFinite(transferFee) ||
          Math.ceil(transferFee * 100 - 0.00000001) !== quote.providerFeeKobo)) ||
        !["NEW", "PENDING", "SUCCESSFUL", "FAILED"].includes(transfer.status)) {
      const diagnostic = providerTransferDiagnostic(
        200,
        result,
        "Flutterwave returned an invalid or incomplete transfer response."
      );
      await saveProviderTransferDiagnostic(withdrawalRef, diagnostic);
      logger.error("Flutterwave transfer response needs reconciliation.", {
        withdrawalId,
        providerHttpStatus: diagnostic.providerHttpStatus,
        providerStatus: diagnostic.providerStatus,
        providerMessage: diagnostic.providerErrorMessage
      });
      throw new HttpsError("unavailable", "Payout status is uncertain. Contact support; do not retry.");
    }
    await db.runTransaction(async transaction => {
      const current = await transaction.get(withdrawalRef);
      if (!current.exists) {
        throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
      }
      if (["PENDING", "PAID", "FAILED"].includes(current.data().status) &&
          current.data().providerTransferId === transferId) return;
      if (current.data().status !== "INITIATING") {
        throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
      }
      transaction.update(withdrawalRef, {
        status: "PENDING", providerTransferId: transferId,
        updatedAt: FieldValue.serverTimestamp()
      });
    });
    if (transfer.status === "FAILED") {
      await checkEscrowWithdrawalStatus(withdrawalId, auth.uid, secret, transferId);
    }
    const current = await withdrawalRef.get();
    return { withdrawalId, status: current.data().status, alreadyRequested: false };
  }
);

async function checkEscrowWithdrawalStatus(withdrawalId, vendorUid, secret, notifiedTransferId) {
    if (typeof withdrawalId !== "string" || !/^[a-f0-9]{64}$/.test(withdrawalId)) {
      throw new HttpsError("invalid-argument", "Choose a valid payout.");
    }
    const withdrawalRef = db.collection("escrowWithdrawals").doc(withdrawalId);
    const snapshot = await withdrawalRef.get();
    if (!snapshot.exists || snapshot.data().vendorUid !== vendorUid) {
      throw new HttpsError("not-found", "Payout not found.");
    }
    const withdrawal = snapshot.data();
    if (["PAID", "FAILED"].includes(withdrawal.status)) {
      if (notifiedTransferId && notifiedTransferId !== withdrawal.providerTransferId) {
        throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
      }
      return { status: withdrawal.status };
    }
    const transferId = withdrawal.providerTransferId || notifiedTransferId;
    if (!["INITIATING", "PENDING"].includes(withdrawal.status) ||
        !/^\d{1,32}$/.test(transferId || "") ||
        (notifiedTransferId && withdrawal.providerTransferId &&
          notifiedTransferId !== withdrawal.providerTransferId)) {
      throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
    }
    const response = await fetch(`https://api.flutterwave.com/v3/transfers/${transferId}`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not check the payout.");
    const result = await response.json();
    const transfer = result.data;
    const fee = transfer?.fee;
    if (result.status !== "success" || String(transfer?.id) !== transferId ||
        transfer.reference !== withdrawal.reference || transfer.currency !== "NGN" ||
        Number(transfer.amount) !== withdrawal.netKobo / 100) {
      throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
    }
    if (!["NEW", "PENDING", "SUCCESSFUL", "FAILED"].includes(transfer.status)) {
      throw new HttpsError("failed-precondition", "The payout did not complete and requires support review.");
    }
    if (transfer.status !== "FAILED" &&
        (typeof fee !== "number" || !Number.isFinite(fee) ||
        Math.ceil(fee * 100 - 0.00000001) !== withdrawal.providerFeeKobo)) {
      throw new HttpsError("failed-precondition", "The payout fee needs reconciliation.");
    }
    const revenueRef = db.collection("escrowPlatformAccounting").doc("withdrawalRevenue");
    const balanceRef = db.collection("vendorPayoutBalances").doc(vendorUid);
    await db.runTransaction(async transaction => {
      const [current, revenue, balance] = await Promise.all([
        transaction.get(withdrawalRef), transaction.get(revenueRef), transaction.get(balanceRef)
      ]);
      if (!current.exists || current.data().vendorUid !== vendorUid ||
          current.data().reference !== withdrawal.reference ||
          (current.data().providerTransferId && current.data().providerTransferId !== transferId)) {
        throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
      }
      if (["PAID", "FAILED"].includes(current.data().status)) {
        if (["SUCCESSFUL", "FAILED"].includes(transfer.status) &&
            (current.data().status === "PAID") !== (transfer.status === "SUCCESSFUL")) {
          throw new HttpsError("failed-precondition", "The payout status changed and needs reconciliation.");
        }
        return;
      }
      if (!["INITIATING", "PENDING"].includes(current.data().status)) {
        throw new HttpsError("failed-precondition", "The payout needs reconciliation.");
      }
      if (transfer.status !== "SUCCESSFUL") {
        if (transfer.status === "FAILED") {
          const debit = current.data().debitedKobo;
          const parts = ["netKobo", "baseFeeKobo", "commissionKobo", "providerFeeKobo"]
            .map(field => current.data()[field]);
          const restored = escrowStoredBalance(balance, "availableKobo") + debit;
          if (!balance.exists || !Number.isSafeInteger(debit) || debit <= 0 ||
              parts.some(value => !Number.isSafeInteger(value) || value < 0) ||
              parts.reduce((sum, value) => sum + value, 0) !== debit ||
              !Number.isSafeInteger(restored)) {
            throw new HttpsError("failed-precondition", "The payout ledger needs reconciliation.");
          }
          transaction.set(balanceRef, { availableKobo: restored,
            updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          transaction.update(withdrawalRef, {
            status: "FAILED", providerTransferId: transferId,
            refundedAt: FieldValue.serverTimestamp()
          });
          return;
        }
        transaction.update(withdrawalRef, {
          status: "PENDING", providerTransferId: transferId, updatedAt: FieldValue.serverTimestamp()
        });
        return;
      }
      const retainedKobo = escrowStoredBalance(revenue, "retainedKobo") +
        withdrawal.baseFeeKobo + withdrawal.commissionKobo;
      if (!Number.isSafeInteger(retainedKobo)) {
        throw new HttpsError("failed-precondition", "The payout ledger needs reconciliation.");
      }
      transaction.set(revenueRef, { retainedKobo, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      transaction.update(withdrawalRef, {
        status: "PAID", providerTransferId: transferId, completedAt: FieldValue.serverTimestamp()
      });
    });
    const updated = await withdrawalRef.get();
    return { status: updated.data().status };
}

exports.checkVendorWithdrawal = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    const secret = vendorPayoutKey(false);
    return checkEscrowWithdrawalStatus(request.data?.withdrawalId, auth.uid, secret);
  }
);

exports.adminCheckVendorWithdrawal = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    requireEscrowAdmin(request);
    const secret = vendorPayoutKey(false);
    const withdrawalId = request.data?.withdrawalId;
    if (typeof withdrawalId !== "string" || !/^[a-f0-9]{64}$/.test(withdrawalId)) {
      throw new HttpsError("invalid-argument", "Choose a valid payout.");
    }
    const snapshot = await db.collection("escrowWithdrawals").doc(withdrawalId).get();
    if (!snapshot.exists) throw new HttpsError("not-found", "Payout not found.");
    const withdrawal = snapshot.data();
    if (!Number.isSafeInteger(withdrawal.grossKobo) || withdrawal.grossKobo < 200000) {
      throw new HttpsError("failed-precondition", "The payout is below the NGN 2,000 minimum or needs reconciliation.");
    }
    return checkEscrowWithdrawalStatus(withdrawalId, withdrawal.vendorUid, secret);
  }
);

exports.reconcileEscrowWithdrawal = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    if (!isOwnerAdmin(auth)) {
      throw new HttpsError("permission-denied", "Administrator access is required.");
    }
    const secret = vendorPayoutKey(false);
    const withdrawalId = request.data?.withdrawalId;
    const transferId = request.data?.transferId;
    if (typeof withdrawalId !== "string" || !/^[a-f0-9]{64}$/.test(withdrawalId) ||
        typeof transferId !== "string" || !/^\d{1,32}$/.test(transferId)) {
      throw new HttpsError("invalid-argument", "Provide a valid withdrawal and Flutterwave transfer ID.");
    }
    const ref = db.collection("escrowWithdrawals").doc(withdrawalId);
    const snapshot = await ref.get();
    if (!snapshot.exists) throw new HttpsError("not-found", "Withdrawal not found.");
    const withdrawal = snapshot.data();
    if (!Number.isSafeInteger(withdrawal.grossKobo) || withdrawal.grossKobo < 200000) {
      throw new HttpsError("failed-precondition", "The payout is below the NGN 2,000 minimum or needs reconciliation.");
    }
    if (withdrawal.status !== "INITIATING") {
      throw new HttpsError("failed-precondition", "Only an uncertain withdrawal can be reconciled here.");
    }
    const response = await fetch(`https://api.flutterwave.com/v3/transfers/${transferId}`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not verify the transfer.");
    const result = await response.json();
    const transfer = result.data;
    if (result.status !== "success" || String(transfer?.id) !== transferId ||
        transfer.reference !== withdrawal.reference || transfer.currency !== "NGN" ||
        Number(transfer.amount) !== withdrawal.netKobo / 100 ||
        (transfer.status !== "FAILED" && (typeof transfer.fee !== "number" ||
          !Number.isFinite(transfer.fee) ||
          Math.ceil(transfer.fee * 100 - 0.00000001) !== withdrawal.providerFeeKobo)) ||
        !["NEW", "PENDING", "SUCCESSFUL", "FAILED"].includes(transfer.status)) {
      throw new HttpsError("failed-precondition", "The transfer does not match the reserved withdrawal.");
    }
    await db.runTransaction(async transaction => {
      const current = await transaction.get(ref);
      if (!current.exists || current.data().status !== "INITIATING" ||
          current.data().reference !== withdrawal.reference) {
        throw new HttpsError("failed-precondition", "The withdrawal changed. Review it again.");
      }
      transaction.update(ref, {
        status: "PENDING", providerTransferId: transferId,
        reconciledBy: auth.uid, updatedAt: FieldValue.serverTimestamp()
      });
    });
    return { status: "PENDING" };
  }
);

async function updateEscrowOrder(request, action) {
  const auth = requireVerifiedUser(request);
  const orderId = request.data?.orderId;
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid escrow order.");
  }
  if (action === "resolve" && !isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim() : "";
  if (action === "dispute" && (!reason || reason.length > 2000)) {
    throw new HttpsError("invalid-argument", "Provide a dispute reason of up to 2,000 characters.");
  }
  if (action === "resolve" && request.data?.decision !== "release") {
    throw new HttpsError("failed-precondition", "Automated refunds are not available yet.");
  }

  const orderRef = db.collection("escrowOrders").doc(orderId);
  const currentOrder = await orderRef.get();
  if (currentOrder.exists &&
      currentOrder.data().paymentStatus === "pending_pickup_transfer" &&
      Number(currentOrder.data().pickupExpiresAtMs) <= Date.now()) {
    await expirePickupTransferOrder(orderId);
  }
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "Escrow order not found.");
    const order = snapshot.data();
    if ((action === "ship" && order.vendorUid !== auth.uid) ||
        (["confirm", "dispute"].includes(action) && order.buyerUid !== auth.uid)) {
      throw new HttpsError("permission-denied", "You cannot update this escrow order.");
    }

    if (action === "ship") {
      if (order.status === "SHIPPED") return { status: "SHIPPED", alreadyUpdated: true };
      if (order.status !== "HELD_IN_ESCROW") {
        throw new HttpsError("failed-precondition", "Only a held order can be marked shipped.");
      }
      transaction.update(orderRef, { status: "SHIPPED", shippedAt: FieldValue.serverTimestamp() });
      return { status: "SHIPPED", alreadyUpdated: false };
    }

    if (action === "dispute") {
      if (order.status === "DISPUTED") return { status: "DISPUTED", alreadyUpdated: true };
      if (!["HELD_IN_ESCROW", "SHIPPED"].includes(order.status)) {
        throw new HttpsError("failed-precondition", "This order cannot be disputed.");
      }
      transaction.update(orderRef, {
        status: "DISPUTED",
        disputeReason: reason,
        disputedAt: FieldValue.serverTimestamp()
      });
      return { status: "DISPUTED", alreadyUpdated: false };
    }

    if (order.status === "RELEASED") return { status: "RELEASED", alreadyUpdated: true };
    const requiredStatus = action === "confirm" ? "SHIPPED" : "DISPUTED";
    if (order.status !== requiredStatus) {
      throw new HttpsError("failed-precondition", "This order is not ready to release.");
    }
    if (typeof order.vendorUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(order.vendorUid) ||
        order.vendorUid === order.buyerUid) {
      throw new HttpsError("failed-precondition", "The order has an invalid vendor.");
    }
    const productKobo = escrowAmountKobo(order.productPrice);
    const feeKobo = escrowAmountKobo(order.platformFee, true);
    const fulfillmentKobo = order.fulfillment ? escrowAmountKobo(order.fulfillmentFee, true) : 0;
    const totalKobo = escrowAmountKobo(order.totalPaid);
    if (!Number.isSafeInteger(productKobo + feeKobo + fulfillmentKobo) ||
        productKobo + feeKobo + fulfillmentKobo !== totalKobo) {
      throw new HttpsError("failed-precondition", "The order amount needs reconciliation.");
    }
    const balanceRef = db.collection("vendorPayoutBalances").doc(order.vendorUid);
    const revenueRef = db.collection("escrowPlatformAccounting").doc("revenue");
    const releaseRef = db.collection("escrowReleases").doc(orderId);
    const [balanceSnapshot, revenueSnapshot, releaseSnapshot] = await Promise.all([
      transaction.get(balanceRef),
      transaction.get(revenueRef),
      transaction.get(releaseRef)
    ]);
    if (releaseSnapshot.exists) {
      throw new HttpsError("failed-precondition", "The order release needs reconciliation.");
    }
    const balanceKobo = escrowStoredBalance(balanceSnapshot, "availableKobo") + productKobo;
    const revenueKobo = escrowStoredBalance(revenueSnapshot, "retainedKobo") + feeKobo + fulfillmentKobo;
    if (!Number.isSafeInteger(balanceKobo) || !Number.isSafeInteger(revenueKobo)) {
      throw new HttpsError("failed-precondition", "The escrow ledger needs reconciliation.");
    }
    transaction.set(balanceRef, { availableKobo: balanceKobo, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    transaction.set(revenueRef, { retainedKobo: revenueKobo, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    transaction.create(releaseRef, {
      vendorUid: order.vendorUid,
      productKobo,
      feeKobo,
      fulfillmentKobo,
      releasedBy: auth.uid,
      releasedAt: FieldValue.serverTimestamp()
    });
    transaction.update(orderRef, {
      status: "RELEASED",
      releasedBy: auth.uid,
      releasedAt: FieldValue.serverTimestamp()
    });
    return { status: "RELEASED", alreadyUpdated: false };
  });
}

async function initiateEscrowRefund(request) {
  const auth = requireVerifiedUser(request);
  if (!isOwnerAdmin(auth)) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  const secret = escrowSandboxKey();
  const orderId = request.data?.orderId;
  return startEscrowRefund(orderId, secret, auth.uid, "DISPUTED");
}

exports.prepareManualEscrowRefund = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const orderId = request.data?.orderId;
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid escrow order.");
  }
  const orderRef = db.collection("escrowOrders").doc(orderId);
  const refundRef = db.collection("escrowRefunds").doc(orderId);
  return db.runTransaction(async transaction => {
    const [orderSnapshot, refundSnapshot] = await Promise.all([
      transaction.get(orderRef), transaction.get(refundRef)
    ]);
    if (!orderSnapshot.exists) throw new HttpsError("not-found", "Escrow order not found.");
    const order = orderSnapshot.data();
    if (refundSnapshot.exists) {
      const refund = refundSnapshot.data();
      if (refund.mode === "MANUAL" && refund.status === "REFUNDED" &&
          order.status === "REFUNDED" && order.paymentMethod === "CASH_WALLET") {
        return { orderId, transactionId: refund.transactionId, amountKobo: refund.amountKobo,
          alreadyPrepared: true, walletRefunded: true };
      }
      if (refund.mode === "MANUAL" && ["INITIATING", "PENDING"].includes(refund.status) &&
          ["REFUND_INITIATING", "REFUND_PENDING"].includes(order.status)) {
        return { orderId, transactionId: refund.transactionId, amountKobo: refund.amountKobo, alreadyPrepared: true };
      }
      throw new HttpsError("failed-precondition", "This refund already exists or needs reconciliation.");
    }
    const cashWalletPayment = order.paymentMethod === "CASH_WALLET";
    if (order.status !== "DISPUTED" ||
        (!cashWalletPayment && (typeof order.transactionId !== "string" ||
          !/^\d{1,32}$/.test(order.transactionId)))) {
      throw new HttpsError("failed-precondition", "Only a disputed order with a verified payment can be prepared.");
    }
    const productKobo = escrowAmountKobo(order.productPrice);
    const feeKobo = escrowAmountKobo(order.platformFee, true);
    const fulfillmentKobo = order.fulfillment ? escrowAmountKobo(order.fulfillmentFee, true) : 0;
    const totalKobo = escrowAmountKobo(order.totalPaid);
    if (!Number.isSafeInteger(productKobo + feeKobo + fulfillmentKobo) ||
        productKobo + feeKobo + fulfillmentKobo !== totalKobo) {
      throw new HttpsError("failed-precondition", "The order amount needs reconciliation.");
    }
    const amountKobo = order.fulfillment && order.shippedAt ? productKobo : totalKobo;
    if (!cashWalletPayment && amountKobo < 10000) {
      throw new HttpsError("failed-precondition", "Flutterwave's minimum refund is NGN 100; contact support.");
    }
    if (cashWalletPayment) {
      const walletRef = db.collection("cashWallets").doc(order.buyerUid);
      const revenueRef = db.collection("escrowPlatformAccounting").doc("revenue");
      const [wallet, revenue] =
        await Promise.all([transaction.get(walletRef), transaction.get(revenueRef)]);
      const balanceKobo = walletBalance(wallet) + amountKobo;
      const retainedKobo = totalKobo - amountKobo;
      const retainedBalanceKobo = escrowStoredBalance(revenue, "retainedKobo") + retainedKobo;
      if (!Number.isSafeInteger(balanceKobo) || !Number.isSafeInteger(retainedBalanceKobo)) {
        throw new HttpsError("failed-precondition", "The cash wallet ledger needs reconciliation.");
      }
      transaction.create(refundRef, { orderId,
        transactionId: order.transactionId || order.walletOperationId, amountKobo,
        retainedKobo, mode: "MANUAL", status: "REFUNDED",
        initiatedBy: auth.uid, createdAt: FieldValue.serverTimestamp() });
      transaction.update(walletRef, { balanceKobo, updatedAt: FieldValue.serverTimestamp() });
      if (retainedKobo > 0) {
        transaction.set(revenueRef, {
          retainedKobo: retainedBalanceKobo, updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      transaction.create(db.collection("walletLedger").doc(`escrow-refund-${orderId}`), {
        uid: order.buyerUid, type: "ESCROW_REFUND", amountKobo,
        balanceAfterKobo: balanceKobo, txRef: orderId,
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.update(orderRef, { status: "REFUNDED",
        refundedAt: FieldValue.serverTimestamp() });
      return { orderId, transactionId: order.walletOperationId, amountKobo,
        alreadyPrepared: false, walletRefunded: true };
    }
    transaction.create(refundRef, { orderId, transactionId: order.transactionId, amountKobo,
      retainedKobo: totalKobo - amountKobo, mode: "MANUAL", status: "INITIATING",
      initiatedBy: auth.uid, createdAt: FieldValue.serverTimestamp() });
    transaction.update(orderRef, { status: "REFUND_INITIATING",
      refundRequestedAt: FieldValue.serverTimestamp() });
    return { orderId, transactionId: order.transactionId, amountKobo, alreadyPrepared: false };
  });
});

exports.verifyManualEscrowRefund = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireEscrowAdmin(request);
    const orderId = request.data?.orderId;
    const refundId = request.data?.refundId;
    if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId) ||
        typeof refundId !== "string" || !/^\d{1,32}$/.test(refundId)) {
      throw new HttpsError("invalid-argument", "Provide a valid order and Flutterwave refund ID.");
    }
    const snapshot = await db.collection("escrowRefunds").doc(orderId).get();
    if (!snapshot.exists || snapshot.data().mode !== "MANUAL") {
      throw new HttpsError("failed-precondition", "Prepare a manual refund before verifying it.");
    }
    return checkEscrowRefundStatus(orderId, escrowPaymentKey(), refundId, auth.uid);
  }
);

async function startEscrowRefund(orderId, secret, initiatedBy, requiredStatus) {
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid escrow order.");
  }
  const orderRef = db.collection("escrowOrders").doc(orderId);
  const refundRef = db.collection("escrowRefunds").doc(orderId);
  const details = await db.runTransaction(async transaction => {
    const pendingRef = db.collection("escrowPendingPayments").doc(orderId);
    const [orderSnapshot, refundSnapshot, pendingSnapshot] = await Promise.all([
      transaction.get(orderRef), transaction.get(refundRef),
      ...(initiatedBy === "automatic" ? [transaction.get(pendingRef)] : [])
    ]);
    if (!orderSnapshot.exists) throw new HttpsError("not-found", "Escrow order not found.");
    const order = orderSnapshot.data();
    if (order.status !== requiredStatus || refundSnapshot.exists) {
      throw new HttpsError("failed-precondition", "This refund is not available or needs reconciliation.");
    }
    if (initiatedBy === "automatic" &&
        (!pendingSnapshot.exists || pendingSnapshot.data().reservationStatus !== "REFUND_NEEDED")) {
      throw new HttpsError("failed-precondition", "The automatic refund needs reconciliation.");
    }
    const cashWalletPayment = order.paymentMethod === "CASH_WALLET";
    if (!cashWalletPayment && (typeof order.transactionId !== "string" ||
        !/^\d{1,32}$/.test(order.transactionId))) {
      throw new HttpsError("failed-precondition", "The payment needs reconciliation before refund.");
    }
    const amountKobo = initiatedBy !== "automatic" && order.fulfillment && order.shippedAt
      ? escrowAmountKobo(order.productPrice) : escrowAmountKobo(order.totalPaid);
    if (!cashWalletPayment && amountKobo < 10000) {
      throw new HttpsError("failed-precondition", "Flutterwave's minimum refund is NGN 100; contact support.");
    }
    if (cashWalletPayment) {
      const walletRef = db.collection("cashWallets").doc(order.buyerUid);
      const revenueRef = db.collection("escrowPlatformAccounting").doc("revenue");
      const [wallet, revenue] =
        await Promise.all([transaction.get(walletRef), transaction.get(revenueRef)]);
      const balanceKobo = walletBalance(wallet) + amountKobo;
      const retainedKobo = escrowAmountKobo(order.totalPaid) - amountKobo;
      const retainedBalanceKobo = escrowStoredBalance(revenue, "retainedKobo") + retainedKobo;
      if (!Number.isSafeInteger(balanceKobo) || !Number.isSafeInteger(retainedBalanceKobo)) {
        throw new HttpsError("failed-precondition", "The cash wallet ledger needs reconciliation.");
      }
      transaction.create(refundRef, {
        orderId, transactionId: order.walletOperationId, amountKobo,
        retainedKobo, status: "REFUNDED", initiatedBy, createdAt: FieldValue.serverTimestamp()
      });
      transaction.update(walletRef, { balanceKobo, updatedAt: FieldValue.serverTimestamp() });
      if (retainedKobo > 0) {
        transaction.set(revenueRef, {
          retainedKobo: retainedBalanceKobo, updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      transaction.create(db.collection("walletLedger").doc(`escrow-refund-${orderId}`), {
        uid: order.buyerUid, type: "ESCROW_REFUND", amountKobo,
        balanceAfterKobo: balanceKobo, txRef: orderId,
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.update(orderRef, { status: "REFUNDED",
        refundedAt: FieldValue.serverTimestamp() });
      if (initiatedBy === "automatic") {
        transaction.update(pendingRef, { reservationStatus: "CONSUMED" });
      }
      return { walletRefunded: true, status: "REFUNDED", amountKobo };
    }
    transaction.create(refundRef, {
      orderId, transactionId: order.transactionId, amountKobo,
      retainedKobo: escrowAmountKobo(order.totalPaid) - amountKobo,
      status: "INITIATING", initiatedBy, createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(orderRef, {
      status: "REFUND_INITIATING", refundRequestedAt: FieldValue.serverTimestamp()
    });
    if (initiatedBy === "automatic") {
      transaction.update(pendingRef, { reservationStatus: "CONSUMED" });
    }
    return { transactionId: order.transactionId, amountKobo };
  });
  if (details.walletRefunded) return { status: details.status };

  let refund;
  try {
    const response = await fetch(
      `https://api.flutterwave.com/v3/transactions/${details.transactionId}/refund`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: details.amountKobo / 100, comments: "Escrow dispute refund" }),
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!response.ok) throw new Error(`Refund request returned HTTP ${response.status}.`);
    refund = await response.json();
  } catch (error) {
    logger.error("Escrow test refund requires reconciliation.", { orderId, error: error.message });
    throw new HttpsError("unavailable", "Refund status is uncertain. Contact an administrator; do not retry.");
  }
  const data = refund.data;
  const refundId = String(data?.id || "");
  const amountKobo = Number(data?.amount_refunded) * 100;
  if (refund.status !== "success" || !/^\d{1,32}$/.test(refundId) ||
      String(data?.tx_id || data?.transaction_id || "") !== details.transactionId ||
      !Number.isFinite(amountKobo) || Math.abs(amountKobo - details.amountKobo) > 0.00001) {
    logger.error("Escrow test refund response needs reconciliation.", { orderId });
    throw new HttpsError("unavailable", "Refund status is uncertain. Contact an administrator; do not retry.");
  }
  const status = await db.runTransaction(async transaction => {
    const [orderSnapshot, refundSnapshot] = await Promise.all([
      transaction.get(orderRef), transaction.get(refundRef)
    ]);
    if (!orderSnapshot.exists || !refundSnapshot.exists) {
      throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
    }
    if (refundSnapshot.data().providerRefundId === refundId &&
        ((refundSnapshot.data().status === "PENDING" && orderSnapshot.data().status === "REFUND_PENDING") ||
         (refundSnapshot.data().status === "REFUNDED" && orderSnapshot.data().status === "REFUNDED"))) {
      return orderSnapshot.data().status;
    }
    if (
        orderSnapshot.data().status !== "REFUND_INITIATING" ||
        refundSnapshot.data().status !== "INITIATING") {
      throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
    }
    transaction.update(refundRef, {
      status: "PENDING", providerRefundId: refundId,
      providerStatus: typeof data.status === "string" ? data.status : "unknown",
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.update(orderRef, { status: "REFUND_PENDING" });
    return "REFUND_PENDING";
  });
  return { status };
}

async function checkEscrowRefundStatus(orderId, secret, notifiedRefundId, verifiedBy) {
    if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
      throw new HttpsError("invalid-argument", "Choose a valid escrow order.");
    }
    const orderRef = db.collection("escrowOrders").doc(orderId);
    const refundRef = db.collection("escrowRefunds").doc(orderId);
    const refundSnapshot = await refundRef.get();
    if (!refundSnapshot.exists) throw new HttpsError("not-found", "Refund not found.");
    const refund = refundSnapshot.data();
    if (refund.status === "REFUNDED") {
      if (notifiedRefundId && notifiedRefundId !== refund.providerRefundId) {
        throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
      }
      return { status: "REFUNDED" };
    }
    const refundId = refund.providerRefundId || notifiedRefundId;
    if (!["INITIATING", "PENDING"].includes(refund.status) ||
        !/^\d{1,32}$/.test(refundId || "") ||
        (notifiedRefundId && refund.providerRefundId && refund.providerRefundId !== notifiedRefundId)) {
      throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
    }
    const response = await fetch(`https://api.flutterwave.com/v3/refunds/${refundId}`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not check the refund.");
    const result = await response.json();
    const data = result.data || result;
    const returnedAmount = Number(data.amount_refunded) * 100;
    if (String(data.id) !== refundId ||
        String(data.transaction_id || data.tx_id || "") !== refund.transactionId ||
        !Number.isFinite(returnedAmount) || Math.abs(returnedAmount - refund.amountKobo) > 0.00001 ||
        typeof data.status !== "string") {
      throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
    }
    const finalStatuses = ["completed-bank-transfer", "completed-momo", "completed-mpgs",
      "completed-offline", "completed-preauth"];
    const isFinal = finalStatuses.includes(data.status);
    const status = await db.runTransaction(async transaction => {
      const revenueRef = db.collection("escrowPlatformAccounting").doc("revenue");
      const [orderSnapshot, current, revenueSnapshot] = await Promise.all([
        transaction.get(orderRef), transaction.get(refundRef), transaction.get(revenueRef)
      ]);
      if (!orderSnapshot.exists || !current.exists ||
          !["INITIATING", "PENDING", "REFUNDED"].includes(current.data().status) ||
          current.data().transactionId !== refund.transactionId ||
          current.data().amountKobo !== refund.amountKobo ||
          (current.data().providerRefundId && current.data().providerRefundId !== refundId)) {
        throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
      }
      if (current.data().status === "REFUNDED" && orderSnapshot.data().status === "REFUNDED") return "REFUNDED";
      if (!["REFUND_INITIATING", "REFUND_PENDING"].includes(orderSnapshot.data().status)) {
        throw new HttpsError("failed-precondition", "The refund needs reconciliation.");
      }
      if (isFinal && current.data().retainedKobo) {
        const retainedKobo = current.data().retainedKobo;
        const revenueKobo = escrowStoredBalance(revenueSnapshot, "retainedKobo") + retainedKobo;
        if (!Number.isSafeInteger(retainedKobo) || retainedKobo < 0 || !Number.isSafeInteger(revenueKobo)) {
          throw new HttpsError("failed-precondition", "The refund ledger needs reconciliation.");
        }
        transaction.set(revenueRef, { retainedKobo: revenueKobo, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      transaction.update(refundRef, {
        status: isFinal ? "REFUNDED" : "PENDING", providerRefundId: refundId,
        providerStatus: data.status, updatedAt: FieldValue.serverTimestamp(),
        ...(verifiedBy ? { verifiedBy } : {}),
        ...(isFinal ? { completedAt: FieldValue.serverTimestamp() } : {})
      });
      transaction.update(orderRef, isFinal
        ? { status: "REFUNDED", refundedAt: FieldValue.serverTimestamp() }
        : { status: "REFUND_PENDING" });
      return isFinal ? "REFUNDED" : "REFUND_PENDING";
    });
    return { status, providerStatus: data.status };
}

exports.checkEscrowRefund = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    if (!isOwnerAdmin(auth)) {
      throw new HttpsError("permission-denied", "Administrator access is required.");
    }
    const secret = escrowSandboxKey();
    return checkEscrowRefundStatus(request.data?.orderId, secret);
  }
);

exports.reconcileEscrowRefund = onCall(
  { secrets: [FLW_SECRET_KEY] },
  async request => {
    const auth = requireVerifiedUser(request);
    if (!isOwnerAdmin(auth)) {
      throw new HttpsError("permission-denied", "Administrator access is required.");
    }
    const secret = escrowSandboxKey();
    const orderId = request.data?.orderId;
    const refundId = request.data?.refundId;
    if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId) ||
        typeof refundId !== "string" || !/^\d{1,32}$/.test(refundId)) {
      throw new HttpsError("invalid-argument", "Provide a valid order and Flutterwave refund ID.");
    }
    const orderRef = db.collection("escrowOrders").doc(orderId);
    const refundRef = db.collection("escrowRefunds").doc(orderId);
    const snapshot = await refundRef.get();
    if (!snapshot.exists) throw new HttpsError("not-found", "Refund not found.");
    const refund = snapshot.data();
    if (refund.status !== "INITIATING") {
      throw new HttpsError("failed-precondition", "Only an uncertain refund can be reconciled here.");
    }
    const response = await fetch(`https://api.flutterwave.com/v3/refunds/${refundId}`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new HttpsError("unavailable", "Flutterwave could not verify the refund.");
    const result = await response.json();
    const data = result.data || result;
    const amountKobo = Number(data.amount_refunded) * 100;
    if (String(data.id) !== refundId ||
        String(data.transaction_id || data.tx_id || "") !== refund.transactionId ||
        !Number.isFinite(amountKobo) || Math.abs(amountKobo - refund.amountKobo) > 0.00001 ||
        typeof data.status !== "string") {
      throw new HttpsError("failed-precondition", "The refund does not match the reserved payment.");
    }
    await db.runTransaction(async transaction => {
      const [current, order] = await Promise.all([transaction.get(refundRef), transaction.get(orderRef)]);
      if (!current.exists || current.data().status !== "INITIATING" ||
          current.data().transactionId !== refund.transactionId ||
          !order.exists || order.data().status !== "REFUND_INITIATING") {
        throw new HttpsError("failed-precondition", "The refund changed. Review it again.");
      }
      transaction.update(refundRef, {
        status: "PENDING", providerRefundId: refundId, providerStatus: data.status,
        reconciledBy: auth.uid, updatedAt: FieldValue.serverTimestamp()
      });
      transaction.update(orderRef, { status: "REFUND_PENDING" });
    });
    return { status: "REFUND_PENDING" };
  }
);

exports.markOrderShipped = onCall(request => updateEscrowOrder(request, "ship"));
exports.confirmDeliveryAndRelease = onCall(request => updateEscrowOrder(request, "confirm"));
exports.openEscrowDispute = onCall(request => updateEscrowOrder(request, "dispute"));
exports.resolveEscrowDispute = onCall(
  { secrets: [FLW_SECRET_KEY] },
  request => request.data?.decision === "refund"
    ? initiateEscrowRefund(request)
    : updateEscrowOrder(request, "resolve")
);

exports.getOrCreateGoldenChat = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const otherUid = request.data?.otherUid;
  const productId = request.data?.productId || "";
  if (typeof otherUid !== "string" || otherUid === auth.uid ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(otherUid) ||
      (productId && (typeof productId !== "string" ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(productId)))) {
    throw new HttpsError("invalid-argument", "Choose a valid marketplace member and listing.");
  }

  const [myProfileSnapshot, otherProfileSnapshot] = await Promise.all([
    db.collection("users").doc(auth.uid).get(),
    db.collection("users").doc(otherUid).get()
  ]);
  if (!myProfileSnapshot.exists || !otherProfileSnapshot.exists) {
    throw new HttpsError("not-found", "One of these marketplace profiles could not be found.");
  }
  const myProfile = myProfileSnapshot.data();
  const otherProfile = otherProfileSnapshot.data();
  if (!profileIsChatReady(auth.uid, myProfile) || !profileIsChatReady(otherUid, otherProfile)) {
    throw new HttpsError("failed-precondition", "Both members must complete their profiles before starting Golden Chat.");
  }
  if (![myProfile.role, otherProfile.role].every(role => ["Buyer", "Vendor"].includes(role))) {
    throw new HttpsError("failed-precondition", "Only Buyers and Vendors can use Golden Chat.");
  }
  if (productId && myProfile.role === otherProfile.role) {
    throw new HttpsError("failed-precondition", "Product-linked chats require a Buyer and a Vendor. Start a general chat from the member profile instead.");
  }

  const vendorUid = myProfile.role === "Vendor" ? auth.uid : otherUid;
  let product = null;
  if (productId) {
    const productSnapshot = await db.collection("products").doc(productId).get();
    if (!productSnapshot.exists || productSnapshot.data().ownerUid !== vendorUid) {
      throw new HttpsError("not-found", "This Vendor listing could not be found.");
    }
    const productData = productSnapshot.data();
    product = {
      id: productId,
      title: typeof productData.title === "string" ? productData.title.slice(0, 160) : "Marketplace listing",
      stock: Number.isInteger(productData.stock) ? Math.max(0, productData.stock) : 0,
      price: Number.isFinite(productData.price) ? productData.price : 0,
      vendorUid
    };
  }

  const participantIds = [auth.uid, otherUid].sort();
  const chatKey = `${participantIds.join(":")}:${productId || "general"}`;
  const chatId = `chat_${crypto.createHash("sha256").update(chatKey).digest("hex").slice(0, 40)}`;
  const chatRef = db.collection("goldenChats").doc(chatId);
  const walletRef = accountWalletRef(auth.uid);
  const memberName = profile => typeof profile.name === "string" &&
    profile.name.trim() &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.name.trim())
    ? profile.name.trim().slice(0, 120)
    : "Marketplace member";
  const participants = {
    [auth.uid]: {
      name: memberName(myProfile),
      role: myProfile.role
    },
    [otherUid]: {
      name: memberName(otherProfile),
      role: otherProfile.role
    }
  };
  let created = false;
  await db.runTransaction(async transaction => {
    const chatSnapshot = await transaction.get(chatRef);
    if (chatSnapshot.exists) {
      if (!chatSnapshot.data().participantIds?.includes(auth.uid)) {
        throw new HttpsError("permission-denied", "You cannot access this conversation.");
      }
      return;
    }
    const walletSnapshot = await transaction.get(walletRef);
    if (normalizedWallet(walletSnapshot.data()).coins < 1) {
      throw new HttpsError(
        "failed-precondition",
        "You need at least 1 available Golden Chat coin to start a new conversation. Starting is free; sent messages still use coins."
      );
    }
    transaction.create(chatRef, {
      participantIds,
      participants,
      unreadCounts: {
        [participantIds[0]]: 0,
        [participantIds[1]]: 0
      },
      product,
      productId: productId || null,
      lastMessage: product ? `Product enquiry: ${product.title}` : "Conversation started",
      lastMessageType: "system",
      lastMessageAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      createdBy: auth.uid
    });
    created = true;
  });
  return { chatId, created, product, other: participants[otherUid] };
});

exports.publishMarketplaceProduct = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const profileRef = db.collection("users").doc(auth.uid);
  const data = request.data?.product;
  const suppliedFields = [
    "id", "title", "category", "price", "stock", "imageUrl", "imageUrls", "videoUrl",
    "shortDesc", "fullDesc", "vendorName", "vendorLocation", "vendorContact", "rating",
    "createdAt", "marketplace", "isMarketSquareOnly"
  ];
  if (!data || typeof data !== "object" ||
      Object.keys(data).some(key => !suppliedFields.includes(key))) {
    throw new HttpsError("invalid-argument", "Submit a valid product listing.");
  }
  const productId = data.id;
  if (typeof productId !== "string" || !/^prod-[A-Za-z0-9_-]{1,160}$/.test(productId)) {
    throw new HttpsError("invalid-argument", "The product ID is invalid.");
  }
  const phoneFields = [
    "title", "shortDesc", "fullDesc", "vendorName", "vendorLocation", "vendorContact"
  ];
  try {
    assertNoPhoneNumbers(data, phoneFields);
  } catch (error) {
    if (!(error instanceof HttpsError)) throw error;
    const violation = await recordPostingViolation(auth, "product-listing", productId);
    throw new HttpsError(
      "permission-denied",
      `Contact details are prohibited. Warning ${violation.warningCount}: posting is restricted for one week.`
    );
  }
  await assertCanPublish(auth);
  const profileSnapshot = await profileRef.get();
  if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
    throw new HttpsError("permission-denied", "Only approved Vendors can publish products.");
  }
  if (typeof data.title !== "string" || !data.title.trim() || data.title.length > 160 ||
      typeof data.category !== "string" || !data.category.trim() || data.category.length > 120 ||
      typeof data.price !== "number" || !Number.isFinite(data.price) || data.price <= 0 ||
      !Number.isSafeInteger(data.stock) || data.stock < 0 ||
      typeof data.shortDesc !== "string" || data.shortDesc.length > 500 ||
      typeof data.fullDesc !== "string" || data.fullDesc.length > 3000 ||
      typeof data.vendorName !== "string" || data.vendorName.length > 120 ||
      typeof data.vendorLocation !== "string" || data.vendorLocation.length > 200 ||
      typeof data.vendorContact !== "string" || data.vendorContact.length > 80 ||
      typeof data.rating !== "number" || !Number.isFinite(data.rating) ||
      typeof data.createdAt !== "string" ||
      (typeof data.marketplace !== "undefined" &&
        data.marketplace !== "market_square") ||
      (typeof data.isMarketSquareOnly !== "undefined" &&
        typeof data.isMarketSquareOnly !== "boolean") ||
      typeof data.imageUrl !== "string" ||
      !Array.isArray(data.imageUrls) ||
      data.imageUrls.length > 20 ||
      data.imageUrls.some(url => typeof url !== "string" || url.length > 2048) ||
      typeof data.videoUrl !== "string" || data.videoUrl.length > 2048 ||
      (!data.imageUrl && data.imageUrls.length === 0 && !data.videoUrl)) {
    throw new HttpsError("invalid-argument", "Complete every required product field.");
  }
  const productRef = db.collection("products").doc(productId);
  await productRef.create({
    ...data,
    vendorName: profileSnapshot.data().name || data.vendorName,
    vendorContact: "In-app chat only",
    ownerUid: auth.uid
  });
  return { productId, published: true };
});

exports.deleteOwnedMarketplaceContent = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { kind, itemId } = request.data || {};
  if (!["product", "communityPost"].includes(kind) ||
      typeof itemId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(itemId)) {
    throw new HttpsError("invalid-argument", "Choose valid content to delete.");
  }
  const parentRef = kind === "product"
    ? db.collection("products").doc(itemId)
    : db.collection("communityPosts").doc(itemId);
  const snapshot = await parentRef.get();
  if (!snapshot.exists || snapshot.data().ownerUid !== auth.uid) {
    throw new HttpsError("permission-denied", "You can only delete your own content.");
  }
  await parentRef.delete();
  if (kind === "product") {
    await Promise.all([
      db.recursiveDelete(db.collection("productDiscussions").doc(itemId)),
      db.collection("productDiscussionStats").doc(itemId).delete()
    ]);
    const bucket = getStorage().bucket();
    const [files] = await bucket.getFiles({ prefix: `products/${auth.uid}/${itemId}/` });
    await Promise.all(files.map(file => file.delete({ ignoreNotFound: true })));
  } else {
    await db.recursiveDelete(parentRef);
    await db.collection("communityPostStats").doc(itemId).delete();
  }
  await db.collection("adminSecurityAudit").doc().create({
    action: `delete-${kind}`,
    actorUid: auth.uid,
    targetUid: auth.uid,
    itemId,
    createdAt: FieldValue.serverTimestamp()
  });
  return { deleted: true, kind, itemId };
});

exports.boostProductListing = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { productId, operationId } = request.data || {};
  if (typeof productId !== "string" ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(productId) ||
      typeof operationId !== "string" ||
      !/^[A-Za-z0-9_-]{20}$/.test(operationId)) {
    throw new HttpsError("invalid-argument", "Choose a valid product to boost.");
  }

  const profileRef = db.collection("users").doc(auth.uid);
  const productRef = db.collection("products").doc(productId);
  const walletRef = accountWalletRef(auth.uid);
  const purchaseRef = profileRef.collection("productBoostPurchases").doc(operationId);
  let boostedUntilMs = 0;
  let coinsRemaining = 0;
  let duplicate = false;

  await db.runTransaction(async transaction => {
    const [profileSnapshot, productSnapshot, walletSnapshot, purchaseSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(productRef),
      transaction.get(walletRef),
      transaction.get(purchaseRef)
    ]);
    if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only Vendors can boost product listings.");
    }
    if (!productSnapshot.exists) {
      throw new HttpsError("not-found", "This product listing could not be found.");
    }
    const product = productSnapshot.data();
    if (product.ownerUid !== auth.uid) {
      throw new HttpsError("permission-denied", "You can only boost your own product listings.");
    }

    const wallet = normalizedWallet(walletSnapshot.data());
    coinsRemaining = wallet.coins;
    if (purchaseSnapshot.exists) {
      const purchase = purchaseSnapshot.data();
      if (purchase.productId !== productId || purchase.uid !== auth.uid) {
        throw new HttpsError("already-exists", "This boost request ID was already used.");
      }
      boostedUntilMs = typeof product.boostedUntil?.toMillis === "function"
        ? product.boostedUntil.toMillis()
        : product.boostedUntil instanceof Date
          ? product.boostedUntil.getTime()
          : 0;
      if (!Number.isSafeInteger(boostedUntilMs) || boostedUntilMs <= 0) {
        throw new HttpsError("failed-precondition", "The product boost expiry could not be verified.");
      }
      duplicate = true;
      return;
    }
    if (wallet.coins < PRODUCT_BOOST_COST) {
      throw new HttpsError(
        "failed-precondition",
        `Boosting a listing costs ${PRODUCT_BOOST_COST} coins. Add coins to your Golden Chat wallet and try again.`
      );
    }

    const currentBoostUntilMs = typeof product.boostedUntil?.toMillis === "function"
      ? product.boostedUntil.toMillis()
      : product.boostedUntil instanceof Date
        ? product.boostedUntil.getTime()
        : 0;
    boostedUntilMs = Math.max(Date.now(), currentBoostUntilMs) + PRODUCT_BOOST_DURATION_MS;
    coinsRemaining = wallet.coins - PRODUCT_BOOST_COST;
    const boostedUntil = new Date(boostedUntilMs);
    transaction.update(productRef, { boostedUntil });
    transaction.set(walletRef, {
      ...wallet,
      coins: coinsRemaining,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(purchaseRef, {
      uid: auth.uid,
      productId,
      cost: PRODUCT_BOOST_COST,
      boostedUntil,
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return {
    boosted: true,
    duplicate,
    productId,
    boostedUntilMs,
    coinsRemaining,
    cost: PRODUCT_BOOST_COST
  };
});

exports.verifyMarketplaceBoostPayment = onCall({ secrets: [FLW_SECRET_KEY] }, async request => {
  const auth = requireVerifiedUser(request);
  const input = request.data || {};
  if (Object.keys(input).some(key =>
    !["productId", "transactionId", "txRef"].includes(key))) {
    throw new HttpsError("invalid-argument", "Send only listing boost payment details.");
  }
  const productId = String(input.productId || "");
  const transactionId = String(input.transactionId || "");
  const txRef = String(input.txRef || "");
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(productId) ||
      !/^\d{1,18}$/.test(transactionId) ||
      !new RegExp(`^boost_${productId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_` +
        `${auth.uid}_[a-z0-9]+_[a-z0-9]+$`).test(txRef) ||
      txRef.length > 300) {
    throw new HttpsError("invalid-argument", "The listing boost payment details are invalid.");
  }
  const productRef = db.collection("products").doc(productId);
  const paymentRef = db.collection("marketplaceBoostPayments").doc(txRef);
  const existingPayment = await paymentRef.get();
  if (existingPayment.exists) {
    throw new HttpsError("already-exists", "This payment reference has already been used.");
  }
  const profile = await db.collection("users").doc(auth.uid).get();
  if (!profile.exists || profile.data().role !== "Vendor") {
    throw new HttpsError("permission-denied", "Only Vendors can feature product listings.");
  }
  const product = await productRef.get();
  if (!product.exists || product.data().ownerUid !== auth.uid) {
    throw new HttpsError("permission-denied", "You can only feature your own product listings.");
  }
  const response = await fetch(
    `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
    {
      headers: { Authorization: `Bearer ${FLW_SECRET_KEY.value()}` },
      signal: AbortSignal.timeout(15000)
    }
  );
  let verification;
  try {
    verification = await response.json();
  } catch (error) {
    logger.error("Flutterwave listing boost verification returned invalid JSON.", {
      uid: auth.uid, transactionId
    });
    throw new HttpsError("unavailable", "The payment provider response was invalid.");
  }
  const payment = verification?.data;
  const accountEmail = String(auth.token.email || "").trim().toLowerCase();
  if (!response.ok || verification.status !== "success" ||
      payment?.status !== "successful" || payment.currency !== "NGN" ||
      !Number.isFinite(Number(payment.amount)) ||
      Number(payment.amount) < PAID_PRODUCT_BOOST_AMOUNT ||
      payment.tx_ref !== txRef ||
      String(payment.customer?.email || "").trim().toLowerCase() !== accountEmail) {
    logger.warn("Flutterwave listing boost payment did not match.", {
      uid: auth.uid, productId, transactionId, txRef
    });
    throw new HttpsError("failed-precondition", "The listing boost payment could not be verified.");
  }
  let boostExpiresAtMs = 0;
  await db.runTransaction(async transaction => {
    const [paymentSnapshot, productSnapshot] =
      await Promise.all([transaction.get(paymentRef), transaction.get(productRef)]);
    if (paymentSnapshot.exists) {
      throw new HttpsError("already-exists", "This payment reference has already been used.");
    }
    if (!productSnapshot.exists || productSnapshot.data().ownerUid !== auth.uid) {
      throw new HttpsError("permission-denied", "This listing is no longer owned by your account.");
    }
    const currentExpiry = timestampMillis(productSnapshot.data().boostExpiresAt);
    boostExpiresAtMs = Math.max(Date.now(), currentExpiry) + PAID_PRODUCT_BOOST_DURATION_MS;
    const boostExpiresAt = Timestamp.fromMillis(boostExpiresAtMs);
    transaction.create(paymentRef, {
      uid: auth.uid,
      productId,
      txRef,
      transactionId,
      amount: Number(payment.amount),
      currency: "NGN",
      verifiedAt: FieldValue.serverTimestamp()
    });
    transaction.update(productRef, {
      boosted: true,
      boostExpiresAt,
      boostedUntil: boostExpiresAt,
      boostedBy: auth.uid,
      boostedAt: FieldValue.serverTimestamp()
    });
  });
  return { boosted: true, productId, boostExpiresAtMs };
});

exports.sendStockAlertToFollowers = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { productId, operationId } = request.data || {};
  if (typeof productId !== "string" ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(productId) ||
      typeof operationId !== "string" ||
      !/^[A-Za-z0-9_-]{20}$/.test(operationId)) {
    throw new HttpsError("invalid-argument", "Choose a valid product for the stock alert.");
  }

  const profileRef = db.collection("users").doc(auth.uid);
  const productRef = db.collection("products").doc(productId);
  const walletRef = accountWalletRef(auth.uid);
  const broadcastRef = profileRef.collection("stockAlertBroadcasts").doc(operationId);
  const followersQuery = profileRef.collection("followers").limit(1);
  let duplicate = false;
  let coinsRemaining = 0;

  await db.runTransaction(async transaction => {
    const [profileSnapshot, productSnapshot, walletSnapshot, broadcastSnapshot, followersSnapshot] =
      await Promise.all([
        transaction.get(profileRef),
        transaction.get(productRef),
        transaction.get(walletRef),
        transaction.get(broadcastRef),
        transaction.get(followersQuery)
      ]);

    if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only Vendors can send stock alerts.");
    }
    const profile = profileSnapshot.data();
    if (typeof profile.name !== "string" || !profile.name.trim()) {
      throw new HttpsError("failed-precondition", "Complete your Vendor profile before sending a stock alert.");
    }

    const wallet = normalizedWallet(walletSnapshot.data());
    coinsRemaining = wallet.coins;
    if (broadcastSnapshot.exists) {
      const previousBroadcast = broadcastSnapshot.data();
      if (previousBroadcast.productId !== productId || previousBroadcast.uid !== auth.uid) {
        throw new HttpsError("already-exists", "This stock alert request ID was already used.");
      }
      duplicate = true;
      return;
    }

    if (!productSnapshot.exists) {
      throw new HttpsError("not-found", "This product listing could not be found.");
    }
    const product = productSnapshot.data();
    if (product.ownerUid !== auth.uid) {
      throw new HttpsError("permission-denied", "You can only send stock alerts for your own listings.");
    }
    if (!Number.isSafeInteger(product.stock) || product.stock <= 0) {
      throw new HttpsError("failed-precondition", "Add available stock before sending a stock alert.");
    }
    if (followersSnapshot.empty) {
      throw new HttpsError("failed-precondition", "You need at least one follower to send a stock alert.");
    }
    if (wallet.coins < STOCK_ALERT_COST) {
      throw new HttpsError(
        "failed-precondition",
        `Sending a stock alert costs ${STOCK_ALERT_COST} Golden Chat coins. Add coins to your wallet and try again.`
      );
    }

    coinsRemaining = wallet.coins - STOCK_ALERT_COST;
    transaction.set(walletRef, {
      ...wallet,
      coins: coinsRemaining,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(broadcastRef, {
      uid: auth.uid,
      productId,
      productTitle: typeof product.title === "string" ? product.title.trim().slice(0, 160) : "Marketplace listing",
      vendorName: profile.name.trim().slice(0, 120),
      stock: product.stock,
      cost: STOCK_ALERT_COST,
      status: "pending",
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return {
    sent: true,
    queued: !duplicate,
    duplicate,
    productId,
    coinsRemaining,
    cost: STOCK_ALERT_COST
  };
});

exports.deliverStockAlertNotifications = onDocumentCreated(
  {
    document: "users/{vendorUid}/stockAlertBroadcasts/{broadcastId}",
    memory: "1GiB",
    timeoutSeconds: 540,
    retry: true
  },
  async event => {
    const broadcastSnapshot = event.data;
    if (!broadcastSnapshot?.exists) return;
    const broadcast = broadcastSnapshot.data();
    const { vendorUid, broadcastId } = event.params;
    if (broadcast.status !== "pending" ||
        broadcast.uid !== vendorUid ||
        typeof broadcast.productId !== "string" ||
        typeof broadcast.productTitle !== "string" ||
        typeof broadcast.vendorName !== "string" ||
        !Number.isSafeInteger(broadcast.stock) ||
        broadcast.stock <= 0) {
      logger.error("Stock alert broadcast data is invalid.", { vendorUid, broadcastId });
      throw new Error("Stock alert broadcast data is invalid.");
    }

    const followersRef = db.collection("users").doc(vendorUid).collection("followers");
    const notificationId = crypto.createHash("sha256")
      .update(`${vendorUid}:${broadcastId}`)
      .digest("hex");
    let cursor = null;
    let recipientCount = 0;
    while (true) {
      let followersQuery = followersRef
        .orderBy(FieldPath.documentId())
        .limit(STOCK_ALERT_PAGE_SIZE);
      if (cursor) followersQuery = followersQuery.startAfter(cursor);
      const followersSnapshot = await followersQuery.get();
      if (followersSnapshot.empty) break;

      const batch = db.batch();
      let pageRecipientCount = 0;
      for (const followerSnapshot of followersSnapshot.docs) {
        if (followerSnapshot.id === vendorUid) continue;
        const notificationRef = db.collection("users")
          .doc(followerSnapshot.id)
          .collection("notifications")
          .doc(notificationId);
        batch.set(notificationRef, {
          type: "stock_alert",
          title: "In-stock alert",
          message: `${broadcast.vendorName} has ${broadcast.productTitle} in stock (${broadcast.stock} available).`,
          vendorUid,
          vendorName: broadcast.vendorName,
          productId: broadcast.productId,
          productTitle: broadcast.productTitle,
          stock: broadcast.stock,
          createdAt: broadcast.createdAt
        }, { merge: true });
        recipientCount += 1;
        pageRecipientCount += 1;
      }
      if (pageRecipientCount > 0) await batch.commit();
      cursor = followersSnapshot.docs[followersSnapshot.docs.length - 1];
      if (followersSnapshot.size < STOCK_ALERT_PAGE_SIZE) break;
    }

    await broadcastSnapshot.ref.update({
      status: "sent",
      recipientCount,
      deliveredAt: FieldValue.serverTimestamp()
    });
  }
);

exports.listVendorApplications = onCall(async request => {
  requireEscrowAdmin(request);
  const snapshot = await db.collection("vendorApplications")
    .where("status", "==", "pending")
    .limit(50)
    .get();
  return {
    items: snapshot.docs.map(document => ({
      uid: document.id,
      name: document.data().name,
      status: document.data().status
    }))
  };
});

exports.listRestrictedAccounts = onCall(async request => {
  requireEscrowAdmin(request);
  const snapshot = await db.collection("accountSanctions")
    .where("ownerReviewRequired", "==", true)
    .limit(50)
    .get();
  return {
    items: snapshot.docs.map(document => ({
      uid: document.id,
      warningCount: document.data().warningCount || 0,
      restrictedUntilMs: timestampMillis(document.data().restrictedUntil),
      permanent: document.data().permanent === true
    }))
  };
});

exports.adminConfirmPermanentRestriction = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const uid = request.data?.uid;
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      uid === OWNER_ADMIN_UID || uid === PERMANENT_VERIFIED_DEALER_UID) {
    throw new HttpsError("invalid-argument", "Choose a valid restricted account.");
  }
  const sanctionRef = db.collection("accountSanctions").doc(uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(sanctionRef);
    if (!snapshot.exists || snapshot.data().ownerReviewRequired !== true ||
        snapshot.data().warningCount < 3) {
      throw new HttpsError(
        "failed-precondition",
        "The account must have three recorded warnings before permanent restriction."
      );
    }
    transaction.set(sanctionRef, {
      permanent: true,
      permanentAt: FieldValue.serverTimestamp(),
      reviewedBy: auth.uid
    }, { merge: true });
    transaction.create(db.collection("adminSecurityAudit").doc(), {
      action: "permanent-account-restriction-approved",
      actorUid: auth.uid,
      targetUid: uid,
      warningCount: snapshot.data().warningCount,
      createdAt: FieldValue.serverTimestamp()
    });
  });
  await getAuth().updateUser(uid, { disabled: true });
  return { uid, restricted: true };
});

exports.adminSetVendorApproval = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const { uid, approved } = request.data || {};
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      typeof approved !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose a valid vendor application.");
  }
  const profileRef = db.collection("users").doc(uid);
  const applicationRef = db.collection("vendorApplications").doc(uid);
  await db.runTransaction(async transaction => {
    const [profileSnapshot, applicationSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(applicationRef)
    ]);
    if (!profileSnapshot.exists || !applicationSnapshot.exists) {
      throw new HttpsError("not-found", "This vendor application could not be found.");
    }
    if (uid === PERMANENT_VERIFIED_DEALER_UID && approved !== true) {
      throw new HttpsError(
        "failed-precondition",
        "The permanent verified account cannot be removed from the Vendor role."
      );
    }
    transaction.set(profileRef, {
      role: approved ? "Vendor" : "Buyer",
      ...(approved ? {} : {
        verifiedDealerUntil: FieldValue.delete(),
        verifiedDealerAutoRenew: FieldValue.delete(),
        verifiedDealerRenewalDueAt: FieldValue.delete(),
        verifiedDealerAutoRenewPaused: FieldValue.delete()
      })
    }, { merge: true });
    transaction.set(applicationRef, {
      status: approved ? "approved" : "rejected",
      reviewedBy: auth.uid,
      reviewedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    if (!approved) transaction.delete(db.collection("verifiedDealers").doc(uid));
    transaction.create(db.collection("adminSecurityAudit").doc(), {
      action: approved ? "approve-vendor" : "reject-vendor",
      targetUid: uid,
      actorUid: auth.uid,
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { uid, approved };
});

exports.adminSetVerifiedDealerBadge = onCall(async request => {
  const auth = requireEscrowAdmin(request);
  const { uid, enabled } = request.data || {};
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      typeof enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose a valid verified dealer request.");
  }
  const profileRef = db.collection("users").doc(uid);
  const publicBadgeRef = db.collection("verifiedDealers").doc(uid);
  let verifiedUntilMs = null;
  if (uid === PERMANENT_VERIFIED_DEALER_UID) {
    const userRecord = await getAuth().getUser(uid);
    if (!enabled || userRecord.email?.toLowerCase() !== PERMANENT_VERIFIED_DEALER_EMAIL) {
      throw new HttpsError(
        "permission-denied",
        "This permanent verification marker is bound to the exact approved account and cannot be revoked."
      );
    }
  }
  await db.runTransaction(async transaction => {
    const profileSnapshot = await transaction.get(profileRef);
    if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("failed-precondition", "Approve this account as a Vendor first.");
    }
    if (uid === PERMANENT_VERIFIED_DEALER_UID) {
      verifiedUntilMs = null;
      transaction.set(profileRef, {
        permanentVerifiedDealer: true,
        verifiedDealerAutoRenew: false,
        verifiedDealerRenewalDueAt: FieldValue.delete(),
        verifiedDealerAutoRenewPaused: false
      }, { merge: true });
      transaction.set(publicBadgeRef, {
        permanent: true,
        approvedBy: auth.uid,
        boundEmail: PERMANENT_VERIFIED_DEALER_EMAIL,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else if (enabled) {
      const verifiedUntil = addOneUtcCalendarMonth(new Date());
      verifiedUntilMs = verifiedUntil.getTime();
      transaction.set(profileRef, {
        verifiedDealerUntil: verifiedUntil,
        verifiedDealerAutoRenew: false,
        verifiedDealerRenewalDueAt: FieldValue.delete(),
        verifiedDealerAutoRenewPaused: false
      }, { merge: true });
      transaction.set(publicBadgeRef, {
        verifiedUntil,
        approvedBy: auth.uid,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.set(profileRef, {
        verifiedDealerUntil: FieldValue.delete(),
        verifiedDealerAutoRenew: FieldValue.delete(),
        verifiedDealerRenewalDueAt: FieldValue.delete(),
        verifiedDealerAutoRenewPaused: FieldValue.delete()
      }, { merge: true });
      transaction.delete(publicBadgeRef);
    }
    transaction.create(db.collection("adminSecurityAudit").doc(), {
      action: enabled ? "grant-dealer-badge" : "revoke-dealer-badge",
      targetUid: uid,
      actorUid: auth.uid,
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { uid, enabled, verifiedUntilMs };
});

exports.purchaseVerifiedDealerBadge = onCall(async request => {
  requireVerifiedUser(request);
  throw new HttpsError(
    "permission-denied",
    "Dealer verification badges are granted only after owner review. Contact support."
  );
  const auth = requireVerifiedUser(request);
  const profileRef = db.collection("users").doc(auth.uid);
  const walletRef = accountWalletRef(auth.uid);
  const publicBadgeRef = db.collection("verifiedDealers").doc(auth.uid);
  const now = Date.now();
  let verifiedUntilMs = 0;
  let coinsRemaining = 0;
  let alreadyActive = false;

  await db.runTransaction(async transaction => {
    const [profileSnapshot, walletSnapshot, publicBadgeSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(walletRef),
      transaction.get(publicBadgeRef)
    ]);
    if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only Vendors can purchase a Verified Dealer Badge.");
    }

    const profile = profileSnapshot.data();
    const wallet = normalizedWallet(walletSnapshot.data());
    const currentBadgeExpiryMs = timestampMillis(profile.verifiedDealerUntil);
    coinsRemaining = wallet.coins;
    if (currentBadgeExpiryMs > now) {
      const publicBadge = publicBadgeSnapshot.data();
      const publicBadgeExpiryMs = timestampMillis(publicBadge?.verifiedUntil);
      verifiedUntilMs = currentBadgeExpiryMs;
      alreadyActive = true;
      if (!publicBadgeSnapshot.exists || publicBadgeExpiryMs !== currentBadgeExpiryMs) {
        transaction.set(publicBadgeRef, {
          verifiedUntil: new Date(currentBadgeExpiryMs),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      if (profile.verifiedDealerAutoRenew === true
        && timestampMillis(profile.verifiedDealerRenewalDueAt) !== currentBadgeExpiryMs) {
        transaction.set(profileRef, {
          verifiedDealerRenewalDueAt: new Date(currentBadgeExpiryMs)
        }, { merge: true });
      }
      return;
    }
    if (wallet.coins < VERIFIED_DEALER_BADGE_COST) {
      throw new HttpsError(
        "failed-precondition",
        `You don’t have enough Golden Chat coins. The badge costs ${VERIFIED_DEALER_BADGE_COST} coins per calendar month. Buy Golden Coins and try again.`
      );
    }

    const verifiedUntil = addOneUtcCalendarMonth(new Date(now));
    verifiedUntilMs = verifiedUntil.getTime();
    coinsRemaining = wallet.coins - VERIFIED_DEALER_BADGE_COST;
    transaction.set(profileRef, {
      verifiedDealerUntil: verifiedUntil,
      verifiedDealerRenewalDueAt: profile.verifiedDealerAutoRenew === true
        ? verifiedUntil
        : FieldValue.delete(),
      verifiedDealerAutoRenewPaused: false
    }, { merge: true });
    transaction.set(publicBadgeRef, {
      verifiedUntil,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(walletRef, {
      ...wallet,
      coins: coinsRemaining,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });

  return {
    purchased: !alreadyActive,
    alreadyActive,
    verifiedUntilMs,
    coinsRemaining,
    cost: alreadyActive ? 0 : VERIFIED_DEALER_BADGE_COST
  };
});

exports.setVerifiedDealerAutoRenew = onCall(async request => {
  requireVerifiedUser(request);
  throw new HttpsError(
    "permission-denied",
    "Dealer verification is managed by the owner and is not automatically renewed."
  );
  const auth = requireVerifiedUser(request);
  const enabled = request.data?.enabled;
  if (typeof enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose whether automatic badge renewal is enabled.");
  }

  const profileRef = db.collection("users").doc(auth.uid);
  const walletRef = accountWalletRef(auth.uid);
  const publicBadgeRef = db.collection("verifiedDealers").doc(auth.uid);
  let renewed = false;
  let verifiedUntilMs = 0;
  let coinsRemaining = null;
  await db.runTransaction(async transaction => {
    renewed = false;
    verifiedUntilMs = 0;
    coinsRemaining = null;
    const profileSnapshot = await transaction.get(profileRef);
    if (!profileSnapshot.exists || profileSnapshot.data().role !== "Vendor") {
      throw new HttpsError("permission-denied", "Only Vendors can change badge renewal settings.");
    }

    const profile = profileSnapshot.data();
    const badgeExpiryMs = timestampMillis(profile.verifiedDealerUntil);
    const badgeIsExpired = badgeExpiryMs <= Date.now();
    if (enabled && badgeIsExpired && profile.verifiedDealerAutoRenewPaused !== true) {
      throw new HttpsError(
        "failed-precondition",
        "Purchase or renew your Verified Dealer Badge before enabling automatic renewal."
      );
    }

    if (enabled && badgeIsExpired) {
      const renewalRef = profileRef.collection("verifiedDealerRenewals")
        .doc(`${badgeExpiryMs}-reenable`);
      const [walletSnapshot, renewalSnapshot] = await Promise.all([
        transaction.get(walletRef),
        transaction.get(renewalRef)
      ]);
      if (renewalSnapshot.exists) {
        throw new HttpsError("failed-precondition", "This badge renewal has already been processed.");
      }

      const wallet = normalizedWallet(walletSnapshot.data());
      if (wallet.coins < VERIFIED_DEALER_BADGE_COST) {
        throw new HttpsError(
          "failed-precondition",
          `Add at least ${VERIFIED_DEALER_BADGE_COST} coins before re-enabling automatic renewal.`
        );
      }

      const now = Date.now();
      const verifiedUntil = addOneUtcCalendarMonth(new Date(now));
      verifiedUntilMs = verifiedUntil.getTime();
      coinsRemaining = wallet.coins - VERIFIED_DEALER_BADGE_COST;
      renewed = true;
      transaction.set(profileRef, {
        verifiedDealerUntil: verifiedUntil,
        verifiedDealerAutoRenew: true,
        verifiedDealerRenewalDueAt: verifiedUntil,
        verifiedDealerAutoRenewPaused: false
      }, { merge: true });
      transaction.set(publicBadgeRef, {
        verifiedUntil,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(walletRef, {
        ...wallet,
        coins: coinsRemaining,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.create(renewalRef, {
        status: "renewed-after-pause",
        cost: VERIFIED_DEALER_BADGE_COST,
        badgeExpiredAt: new Date(badgeExpiryMs),
        verifiedUntil,
        processedAt: FieldValue.serverTimestamp()
      });
      return;
    }

    verifiedUntilMs = badgeExpiryMs;
    transaction.set(profileRef, {
      verifiedDealerAutoRenew: enabled,
      verifiedDealerRenewalDueAt: enabled
        ? new Date(badgeExpiryMs)
        : FieldValue.delete(),
      verifiedDealerAutoRenewPaused: false
    }, { merge: true });
  });

  return { enabled, renewed, verifiedUntilMs, coinsRemaining };
});

exports.processVerifiedDealerBadgeRenewals = onSchedule("every 10 minutes", async () => {
  return { renewed: 0, pausedForInsufficientCoins: 0, skipped: 0 };
  const nowMs = Date.now();
  const query = db.collection("users")
    .where("verifiedDealerRenewalDueAt", "<=", new Date(nowMs))
    .orderBy("verifiedDealerRenewalDueAt")
    .orderBy(FieldPath.documentId())
    .limit(100);
  let cursor = null;
  let renewed = 0;
  let pausedForInsufficientCoins = 0;
  let skipped = 0;

  while (true) {
    let pageQuery = query;
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;

    const outcomes = await Promise.all(page.docs.map(async profileDocument => {
      const profileRef = profileDocument.ref;
      const uid = profileDocument.id;
      const initialExpiryMs = timestampMillis(profileDocument.data().verifiedDealerRenewalDueAt);
      if (initialExpiryMs <= 0 || initialExpiryMs > nowMs) return "skipped";

      const walletRef = accountWalletRef(uid);
      const publicBadgeRef = db.collection("verifiedDealers").doc(uid);
      const renewalRef = profileRef.collection("verifiedDealerRenewals").doc(String(initialExpiryMs));
      let outcome = "skipped";

      await db.runTransaction(async transaction => {
        outcome = "skipped";
        const [profileSnapshot, walletSnapshot, renewalSnapshot] = await Promise.all([
          transaction.get(profileRef),
          transaction.get(walletRef),
          transaction.get(renewalRef)
        ]);
        if (!profileSnapshot.exists || renewalSnapshot.exists) return;

        const profile = profileSnapshot.data();
        const dueAtMs = timestampMillis(profile.verifiedDealerUntil);
        const renewalDueMs = timestampMillis(profile.verifiedDealerRenewalDueAt);
        const processedAt = Date.now();
        if (profile.role !== "Vendor"
          || profile.verifiedDealerAutoRenew !== true
          || dueAtMs <= 0
          || renewalDueMs !== dueAtMs
          || dueAtMs > processedAt) {
          return;
        }

        const wallet = normalizedWallet(walletSnapshot.data());
        if (wallet.coins < VERIFIED_DEALER_BADGE_COST) {
          transaction.set(profileRef, {
            verifiedDealerAutoRenew: false,
            verifiedDealerRenewalDueAt: FieldValue.delete(),
            verifiedDealerAutoRenewPaused: true
          }, { merge: true });
          transaction.create(renewalRef, {
            status: "insufficient-coins",
            requiredCoins: VERIFIED_DEALER_BADGE_COST,
            availableCoins: wallet.coins,
            badgeExpiredAt: new Date(dueAtMs),
            processedAt: FieldValue.serverTimestamp()
          });
          outcome = "paused";
          return;
        }

        const verifiedUntil = addOneUtcCalendarMonth(new Date(processedAt));
        const coinsRemaining = wallet.coins - VERIFIED_DEALER_BADGE_COST;
        transaction.set(profileRef, {
          verifiedDealerUntil: verifiedUntil,
          verifiedDealerRenewalDueAt: verifiedUntil,
          verifiedDealerAutoRenewPaused: false
        }, { merge: true });
        transaction.set(publicBadgeRef, {
          verifiedUntil,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.set(walletRef, {
          ...wallet,
          coins: coinsRemaining,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.create(renewalRef, {
          status: "renewed",
          cost: VERIFIED_DEALER_BADGE_COST,
          badgeExpiredAt: new Date(dueAtMs),
          verifiedUntil,
          processedAt: FieldValue.serverTimestamp()
        });
        outcome = "renewed";
      });

      return outcome;
    }));

    for (const outcome of outcomes) {
      if (outcome === "renewed") renewed += 1;
      else if (outcome === "paused") pausedForInsufficientCoins += 1;
      else skipped += 1;
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < 100) break;
  }

  logger.info("Processed Verified Dealer Badge renewals.", {
    renewed,
    pausedForInsufficientCoins,
    skipped
  });
});

function goldenChatMediaReservationRef(chatId, messageId) {
  return db.collection("goldenChatMediaReservations")
    .doc(chatId)
    .collection("messages")
    .doc(messageId);
}

exports.reserveGoldenChatMedia = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { chatId, messageId, type } = request.data || {};
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId) ||
      !["image", "video", "voice"].includes(type)) {
    throw new HttpsError("invalid-argument", "The chat-media reservation is invalid.");
  }
  const chatRef = db.collection("goldenChats").doc(chatId);
  const reservationRef = goldenChatMediaReservationRef(chatId, messageId);
  const walletRef = accountWalletRef(auth.uid);
  const cost = CHAT_ACTION_COSTS[type];
  const now = Date.now();
  let coinsRemaining = 0;
  await db.runTransaction(async transaction => {
    const [chatSnapshot, reservationSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(chatRef),
      transaction.get(reservationRef),
      transaction.get(walletRef)
    ]);
    if (!chatSnapshot.exists || !chatSnapshot.data().participantIds?.includes(auth.uid)) {
      throw new HttpsError("permission-denied", "You are not a participant in this conversation.");
    }
    const wallet = normalizedWallet(walletSnapshot.data());
    if (reservationSnapshot.exists) {
      const reservation = reservationSnapshot.data();
      if (reservation.uid !== auth.uid || reservation.type !== type ||
          reservation.status !== "pending" || reservation.expiresAtMs <= now) {
        throw new HttpsError("failed-precondition", "This media reservation expired. Prepare the media again.");
      }
      coinsRemaining = wallet.coins;
      return;
    }
    if (wallet.coins < cost) {
      const mediaName = type === "voice" ? "voice note" : type === "video" ? "video clip" : "photo";
      throw new HttpsError(
        "failed-precondition",
        `A ${mediaName} costs ${cost} coins. Top up your Golden Chat wallet to send it.`
      );
    }
    const expiresAtMs = now + CHAT_MEDIA_RESERVATION_MS;
    transaction.set(walletRef, {
      ...wallet,
      coins: wallet.coins - cost,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(reservationRef, {
      uid: auth.uid,
      chatId,
      messageId,
      type,
      cost,
      status: "pending",
      expiresAtMs,
      expiresAt: new Date(expiresAtMs),
      createdAt: FieldValue.serverTimestamp()
    });
    coinsRemaining = wallet.coins - cost;
  });
  return { reserved: true, cost, coinsRemaining };
});

exports.cancelGoldenChatMediaReservation = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { chatId, messageId } = request.data || {};
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId)) {
    throw new HttpsError("invalid-argument", "The media reservation ID is invalid.");
  }
  const reservationRef = goldenChatMediaReservationRef(chatId, messageId);
  const walletRef = accountWalletRef(auth.uid);
  let cancelled = false;
  await db.runTransaction(async transaction => {
    const reservationSnapshot = await transaction.get(reservationRef);
    if (!reservationSnapshot.exists ||
        reservationSnapshot.data().uid !== auth.uid ||
        reservationSnapshot.data().status !== "pending") return;
    const reservation = reservationSnapshot.data();
    const walletSnapshot = await transaction.get(walletRef);
    const wallet = normalizedWallet(walletSnapshot.data());
    transaction.set(walletRef, {
      ...wallet,
      coins: wallet.coins + reservation.cost,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.delete(reservationRef);
    cancelled = true;
  });
  if (cancelled) {
    try {
      await getStorage().bucket()
        .file(`golden-chat-media/${chatId}/${auth.uid}/${messageId}`)
        .delete({ ignoreNotFound: true });
    } catch (error) {
      logger.warn("Cancelled Golden Chat media could not be removed from Storage.", {
        chatId,
        messageId,
        error
      });
    }
  }
  return { cancelled };
});

exports.sendGoldenChatMessage = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const chatId = request.data?.chatId;
  const messageId = request.data?.messageId;
  const type = request.data?.type;
  const text = typeof request.data?.text === "string" ? request.data.text.trim() : "";
  const mediaPath = request.data?.mediaPath;
  const replyToMessageId = request.data?.replyToMessageId;
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId) ||
      (replyToMessageId !== undefined && (typeof replyToMessageId !== "string" ||
        !/^[A-Za-z0-9_-]{20}$/.test(replyToMessageId) || replyToMessageId === messageId)) ||
      !["text", "image", "video", "voice"].includes(type) ||
      (type === "text" && (!text || text.length > 2000)) ||
      (type !== "text" && (typeof mediaPath !== "string" ||
        mediaPath !== `golden-chat-media/${chatId}/${auth.uid}/${messageId}` ||
        text.length > 500))) {
    throw new HttpsError("invalid-argument", "The chat message is invalid.");
  }

  let mediaMetadata = null;
  if (type !== "text") {
    try {
      const [metadata] = await getStorage().bucket().file(mediaPath).getMetadata();
      const size = Number(metadata.size);
      const contentType = metadata.contentType || "";
      const validImage = type === "image" &&
        /^image\/(jpeg|png|webp|gif)$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_IMAGE_BYTES;
      const validVoice = type === "voice" &&
        /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav)(;.*)?$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_VOICE_BYTES;
      const validVideo = type === "video" &&
        /^video\/(mp4|webm|quicktime)$/.test(contentType) &&
        size > 0 && size <= MAX_CHAT_VIDEO_BYTES;
      if (!validImage && !validVoice && !validVideo) {
        throw new HttpsError("invalid-argument", "The uploaded chat media type or size is not allowed.");
      }
      mediaMetadata = { contentType, size };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.warn("Golden Chat media could not be verified.", { chatId, messageId, error });
      throw new HttpsError("failed-precondition", "Upload the chat media again before sending.");
    }
  }

  const cost = CHAT_ACTION_COSTS[type];
  const chatRef = db.collection("goldenChats").doc(chatId);
  const messageRef = chatRef.collection("messages").doc(messageId);
  const reservationRef = type === "text"
    ? null
    : goldenChatMediaReservationRef(chatId, messageId);
  const walletRef = accountWalletRef(auth.uid);
  let coinsRemaining = 0;
  let duplicate = false;
  await db.runTransaction(async transaction => {
    const messageSnapshot = await transaction.get(messageRef);
    if (messageSnapshot.exists) {
      if (messageSnapshot.data().senderUid !== auth.uid) {
        throw new HttpsError("already-exists", "This message ID is already in use.");
      }
      duplicate = true;
      return;
    }
    const [chatSnapshot, reservationSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(chatRef),
      reservationRef ? transaction.get(reservationRef) : Promise.resolve(null),
      transaction.get(walletRef)
    ]);
    if (!chatSnapshot.exists || !chatSnapshot.data().participantIds?.includes(auth.uid)) {
      throw new HttpsError("permission-denied", "You are not a participant in this conversation.");
    }
    const chat = chatSnapshot.data();
    const recipientUid = chat.participantIds.find(uid => uid !== auth.uid);
    if (!recipientUid) {
      throw new HttpsError("failed-precondition", "This conversation does not have a valid recipient.");
    }
    let replyTo = null;
    if (replyToMessageId) {
      const parentSnapshot = await transaction.get(chatRef.collection("messages").doc(replyToMessageId));
      if (!parentSnapshot.exists) {
        throw new HttpsError("not-found", "The message you are replying to is no longer available.");
      }
      const parent = parentSnapshot.data();
      const parentText = typeof parent.text === "string" ? parent.text.trim() : "";
      const mediaLabel = parent.type === "image" ? "Photo"
        : parent.type === "video" ? "Video clip"
          : parent.type === "voice" ? "Voice note" : "Message";
      replyTo = {
        messageId: replyToMessageId,
        senderName: typeof parent.senderName === "string" ? parent.senderName.slice(0, 120) : "Marketplace member",
        preview: (parentText || mediaLabel).slice(0, 200)
      };
    }
    const [senderProfileSnapshot, recipientProfileSnapshot] = await Promise.all([
      transaction.get(db.collection("users").doc(auth.uid)),
      transaction.get(db.collection("users").doc(recipientUid))
    ]);
    const senderRole = senderProfileSnapshot.data()?.role;
    const recipientRole = recipientProfileSnapshot.data()?.role;
    if (!["Buyer", "Vendor"].includes(senderRole) ||
        !["Buyer", "Vendor"].includes(recipientRole)) {
      throw new HttpsError("failed-precondition", "Member roles could not be verified for this conversation.");
    }
    const vendorShareRef = ["text", "voice"].includes(type) &&
      senderRole === "Buyer" &&
      recipientRole === "Vendor"
      ? accountWalletRef(recipientUid)
      : null;
    const vendorWalletSnapshot = vendorShareRef
      ? await transaction.get(vendorShareRef)
      : null;
    const vendorWallet = normalizedWallet(vendorWalletSnapshot?.data());
    const wallet = normalizedWallet(walletSnapshot.data());
    if (type === "text") {
      if (wallet.coins < cost) {
        throw new HttpsError(
          "failed-precondition",
          `This message costs ${cost} coin. Top up your Golden Chat wallet to send it.`
        );
      }
    } else {
      const reservation = reservationSnapshot?.data();
      if (!reservationSnapshot?.exists ||
          reservation.uid !== auth.uid ||
          reservation.chatId !== chatId ||
          reservation.messageId !== messageId ||
          reservation.type !== type ||
          reservation.status !== "pending" ||
          reservation.expiresAtMs <= Date.now()) {
        throw new HttpsError("failed-precondition", "The media reservation expired. Please prepare the media again.");
      }
    }
    const senderName = chat.participants?.[auth.uid]?.name || "Marketplace member";
    const preview = type === "text"
      ? text.slice(0, 180)
      : type === "image" ? "Photo" : type === "video" ? "Video clip" : "Voice note";
    const message = {
      senderUid: auth.uid,
      senderName,
      type,
      text,
      mediaPath: mediaPath || "",
      mediaContentType: mediaMetadata?.contentType || "",
      mediaSize: mediaMetadata?.size || 0,
      coinCost: cost,
      createdAt: FieldValue.serverTimestamp()
    };
    if (replyTo) message.replyTo = replyTo;
    if (type === "text") {
      transaction.set(walletRef, {
        ...wallet,
        coins: wallet.coins - cost,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    } else if (reservationRef) {
      transaction.delete(reservationRef);
    }
    if (vendorShareRef) {
      transaction.set(vendorShareRef, {
        ...vendorWallet,
        coins: vendorWallet.coins + cost / 2,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    transaction.create(messageRef, message);
    const unreadCounts = chat.unreadCounts && typeof chat.unreadCounts === "object"
      ? chat.unreadCounts
      : {};
    const recipientUnreadCount = Number.isSafeInteger(unreadCounts[recipientUid]) &&
      unreadCounts[recipientUid] >= 0
      ? unreadCounts[recipientUid]
      : 0;
    transaction.update(chatRef, {
      lastMessage: preview,
      lastMessageType: type,
      lastMessageAt: FieldValue.serverTimestamp(),
      lastMessageId: messageId,
      unreadCounts: {
        ...unreadCounts,
        [recipientUid]: Math.min(Number.MAX_SAFE_INTEGER, recipientUnreadCount + 1)
      }
    });
    coinsRemaining = wallet.coins - (type === "text" ? cost : 0);
  });
  if (duplicate) {
    const walletSnapshot = await walletRef.get();
    coinsRemaining = normalizedWallet(walletSnapshot.data()).coins;
  }
  return { sent: true, duplicate, messageId, coinsRemaining };
});

exports.deleteGoldenChatMessage = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { chatId, messageId } = request.data || {};
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId)) {
    throw new HttpsError("invalid-argument", "Choose a valid Golden Chat message.");
  }
  const chatRef = db.collection("goldenChats").doc(chatId);
  const messageRef = chatRef.collection("messages").doc(messageId);
  const [chat, message] = await Promise.all([chatRef.get(), messageRef.get()]);
  if (!chat.exists || !chat.data().participantIds?.includes(auth.uid)) {
    throw new HttpsError("permission-denied", "You are not a participant in this conversation.");
  }
  if (!message.exists) return { deleted: true, alreadyDeleted: true };
  if (message.data().senderUid !== auth.uid) {
    throw new HttpsError("permission-denied", "You can only delete your own messages.");
  }
  await messageRef.delete();
  const latest = await chatRef.collection("messages")
    .orderBy("createdAt", "desc").limit(1).get();
  if (chat.data().lastMessageId === messageId) {
    if (latest.empty) {
      await chatRef.set({
        lastMessage: "",
        lastMessageType: "",
        lastMessageId: "",
        lastMessageAt: FieldValue.delete()
      }, { merge: true });
    } else {
      const next = latest.docs[0];
      const data = next.data();
      await chatRef.set({
        lastMessage: String(data.text || (data.type === "voice" ? "Voice note" : "Media")),
        lastMessageType: String(data.type || "text"),
        lastMessageId: next.id,
        lastMessageAt: data.createdAt || FieldValue.serverTimestamp()
      }, { merge: true });
    }
  }
  return { deleted: true, alreadyDeleted: false };
});

exports.editGoldenChatMessage = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { chatId, messageId } = request.data || {};
  const text = typeof request.data?.text === "string" ? request.data.text.trim() : "";
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId) ||
      !text || text.length > 2000) {
    throw new HttpsError("invalid-argument", "Enter valid Golden Chat message text.");
  }
  const chatRef = db.collection("goldenChats").doc(chatId);
  const messageRef = chatRef.collection("messages").doc(messageId);
  const [chat, message] = await Promise.all([chatRef.get(), messageRef.get()]);
  if (!chat.exists || !chat.data().participantIds?.includes(auth.uid)) {
    throw new HttpsError("permission-denied", "You are not a participant in this conversation.");
  }
  if (!message.exists) {
    throw new HttpsError("not-found", "This message is no longer available.");
  }
  if (message.data().senderUid !== auth.uid || message.data().type !== "text") {
    throw new HttpsError("permission-denied", "You can only edit your own text messages.");
  }
  if (message.data().text === text) return { edited: false, unchanged: true };
  await messageRef.update({
    text,
    edited: true,
    editedAt: FieldValue.serverTimestamp()
  });
  if (chat.data().lastMessageId === messageId) {
    await chatRef.update({
      lastMessage: text.slice(0, 180),
      lastMessageType: "text"
    });
  }
  return { edited: true, unchanged: false };
});

exports.markGoldenChatRead = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { chatId, messageId } = request.data || {};
  if (typeof chatId !== "string" || !/^chat_[a-f0-9]{40}$/.test(chatId) ||
      typeof messageId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(messageId)) {
    throw new HttpsError("invalid-argument", "The conversation read marker is invalid.");
  }

  const chatRef = db.collection("goldenChats").doc(chatId);
  const messageRef = chatRef.collection("messages").doc(messageId);
  let markedRead = false;
  await db.runTransaction(async transaction => {
    markedRead = false;
    const [chatSnapshot, messageSnapshot] = await Promise.all([
      transaction.get(chatRef),
      transaction.get(messageRef)
    ]);
    if (!chatSnapshot.exists || !chatSnapshot.data().participantIds?.includes(auth.uid)) {
      throw new HttpsError("permission-denied", "You are not a participant in this conversation.");
    }
    if (!messageSnapshot.exists) {
      throw new HttpsError("not-found", "The latest conversation message could not be found.");
    }
    const chat = chatSnapshot.data();
    if (chat.lastMessageId !== messageId) return;
    const unreadCounts = chat.unreadCounts && typeof chat.unreadCounts === "object"
      ? chat.unreadCounts
      : {};
    if (!Number.isSafeInteger(unreadCounts[auth.uid]) || unreadCounts[auth.uid] <= 0) return;
    transaction.update(chatRef, {
      unreadCounts: {
        ...unreadCounts,
        [auth.uid]: 0
      }
    });
    markedRead = true;
  });
  return { markedRead };
});

exports.refundExpiredGoldenChatMedia = onSchedule("every 10 minutes", async () => {
  const now = Date.now();
  const expired = await db.collectionGroup("messages")
    .where("expiresAtMs", "<=", now)
    .limit(100)
    .get();
  await Promise.all(expired.docs.map(async reservationDoc => {
    const chatId = reservationDoc.ref.parent.parent?.id;
    const messageId = reservationDoc.id;
    if (!chatId || !/^chat_[a-f0-9]{40}$/.test(chatId)) return;
    let refundedUid = null;
    await db.runTransaction(async transaction => {
      const currentSnapshot = await transaction.get(reservationDoc.ref);
      if (!currentSnapshot.exists ||
          currentSnapshot.data().expiresAtMs > now) return;
      const reservation = currentSnapshot.data();
      const walletRef = accountWalletRef(reservation.uid);
      const walletSnapshot = await transaction.get(walletRef);
      const wallet = normalizedWallet(walletSnapshot.data());
      transaction.set(walletRef, {
        ...wallet,
        coins: wallet.coins + reservation.cost,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.delete(reservationDoc.ref);
      refundedUid = reservation.uid;
    });
    if (refundedUid) {
      try {
        await getStorage().bucket()
          .file(`golden-chat-media/${chatId}/${refundedUid}/${messageId}`)
          .delete({ ignoreNotFound: true });
      } catch (error) {
        logger.warn("Expired Golden Chat media could not be removed from Storage.", {
          chatId,
          messageId,
          error
        });
      }
    }
  }));
});

exports.getDailyQuizStatus = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const nowMs = Date.now();
  const weekKey = quizRewardWeekKey(nowMs);
  const usageSnapshot = await dailyQuizUsageRef(auth.uid, weekKey).get();
  const usage = usageSnapshot.data() || {};
  const freeRewardAttemptsUsed = Number.isInteger(usage.freeRewardAttemptsStarted) &&
    usage.freeRewardAttemptsStarted >= 0 ? usage.freeRewardAttemptsStarted : 0;
  const paidRewardAttemptsUsed = Number.isInteger(usage.paidRewardAttemptsStarted) &&
    usage.paidRewardAttemptsStarted >= 0 ? usage.paidRewardAttemptsStarted : 0;
  const rewardAttemptsUsed = freeRewardAttemptsUsed + paidRewardAttemptsUsed;
  const extraPackPurchased = usage.extraPackPurchased === true;
  const rewardAttemptsLimit = FREE_DAILY_REWARD_PLAYS +
    (extraPackPurchased ? PAID_DAILY_REWARD_PLAYS : 0);
  return {
    freeRewardDayAvailable: isFreeHateRewardDay(nowMs),
    freeRewardAttemptsUsed,
    paidRewardAttemptsUsed,
    rewardAttemptsUsed,
    rewardAttemptsLimit,
    rewardAttemptsRemaining: Math.max(0, rewardAttemptsLimit - rewardAttemptsUsed),
    extraPackPurchased,
    extraPackInProgress: typeof usage.extraPackPurchaseRef === "string"
  };
});

exports.startTimedQuiz = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const mode = request.data?.mode || "reward";
  if (!["reward", "practice"].includes(mode)) {
    throw new HttpsError("invalid-argument", "Choose reward play or free practice.");
  }
  await ensureDefaultQuizQuestion();
  const questionsSnapshot = await db.collection("quizQuestions")
    .where("enabled", "==", true)
    .get();
  if (questionsSnapshot.empty) {
    return {
      ready: false,
      reason: "no-enabled-questions",
      questionCount: 0
    };
  }
  const now = Date.now();
  const enabledQuestions = questionsSnapshot.docs;
  const attemptRef = db.collection("quizAttempts").doc();
  const weeklyKey = quizRewardWeekKey(now);
  const freeRewardDayAvailable = isFreeHateRewardDay(now);
  const usageRef = dailyQuizUsageRef(auth.uid, weeklyKey);
  const cycleRef = db.collection("quizQuestionCycles").doc(auth.uid);
  const historyCollection = cycleRef.collection("questions");
  let rewardAttemptsRemaining = null;
  let preparedQuestions = [];
  let questionCount = 0;
  let questionCycle = 1;
  let likeRewardEligible = false;

  await db.runTransaction(async transaction => {
    let rewardEligible = false;
    let rewardAttemptsUsed = 0;
    let freeRewardAttemptsUsed = 0;
    let paidRewardAttemptsUsed = 0;
    let extraPackPurchased = false;
    const cycleSnapshot = await transaction.get(cycleRef);
    questionCycle = Number.isInteger(cycleSnapshot.data()?.cycle) &&
      cycleSnapshot.data().cycle > 0
      ? cycleSnapshot.data().cycle
      : 1;
    const historySnapshot = await transaction.get(
      historyCollection.where("cycle", "==", questionCycle)
    );
    let usageSnapshot = null;
    if (mode === "reward") {
      usageSnapshot = await transaction.get(usageRef);
      const usage = usageSnapshot.data() || {};
      freeRewardAttemptsUsed = Number.isInteger(usage.freeRewardAttemptsStarted) &&
        usage.freeRewardAttemptsStarted >= 0 ? usage.freeRewardAttemptsStarted : 0;
      paidRewardAttemptsUsed = Number.isInteger(usage.paidRewardAttemptsStarted) &&
        usage.paidRewardAttemptsStarted >= 0 ? usage.paidRewardAttemptsStarted : 0;
      rewardAttemptsUsed = freeRewardAttemptsUsed + paidRewardAttemptsUsed;
      extraPackPurchased = usage.extraPackPurchased === true;
      likeRewardEligible = freeRewardDayAvailable &&
        freeRewardAttemptsUsed < FREE_DAILY_REWARD_PLAYS;
      if (likeRewardEligible) {
        freeRewardAttemptsUsed += 1;
      } else if (extraPackPurchased &&
          paidRewardAttemptsUsed < PAID_DAILY_REWARD_PLAYS) {
        paidRewardAttemptsUsed += 1;
        likeRewardEligible = true;
      } else if (!freeRewardDayAvailable &&
          freeRewardAttemptsUsed < FREE_DAILY_REWARD_PLAYS &&
          !extraPackPurchased) {
        throw new HttpsError(
          "failed-precondition",
          "Free Hate reward quizzes are available only on Sundays and Wednesdays (UTC). Buy 3 extra Hate-reward plays or continue with free practice."
        );
      } else {
        throw new HttpsError(
          "resource-exhausted",
          extraPackPurchased
            ? "You have used all 5 reward plays for this week. Free practice remains unlimited."
            : "Your 2 free weekly Hate reward plays are used. Buy 3 extra plays for ₦1,000 or continue with free practice."
        );
      }
      rewardEligible = true;
      rewardAttemptsUsed += 1;
      rewardAttemptsRemaining = FREE_DAILY_REWARD_PLAYS -
        freeRewardAttemptsUsed +
        (extraPackPurchased ? PAID_DAILY_REWARD_PLAYS - paidRewardAttemptsUsed : 0);
    }
    const usedQuestionIds = new Set(historySnapshot.docs.map(document => document.id));
    let unseenQuestions = enabledQuestions.filter(document => !usedQuestionIds.has(document.id));
    if (unseenQuestions.length === 0) {
      questionCycle += 1;
      unseenQuestions = enabledQuestions;
    }
    const selected = shuffle(unseenQuestions).slice(0, QUIZ_QUESTION_COUNT);
    questionCount = selected.length;
    preparedQuestions = selected.map(document => {
      const question = document.data();
      const options = shuffle(question.options.map((text, index) => ({ text, index })));
      return {
        question: question.question,
        options: options.map(option => option.text),
        correctOption: options.findIndex(option => option.index === question.correctOption)
      };
    });
    transaction.create(attemptRef, {
      uid: auth.uid,
      questionIds: selected.map(document => document.id),
      questions: preparedQuestions.map(({ question, options }) => ({ question, options })),
      correctOptions: preparedQuestions.map(question => question.correctOption),
      questionCount,
      questionCycle,
      answers: [],
      currentIndex: 0,
      createdAtMs: now,
      currentDeadlineMs: now + QUIZ_SECONDS_PER_QUESTION * 1000,
      status: "started",
      dayKey: weeklyKey,
      rewardEligible,
      likeRewardEligible
    });
    transaction.set(cycleRef, {
      cycle: questionCycle,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(historyCollection.doc(selected[0].id), {
      cycle: questionCycle,
      seenAt: FieldValue.serverTimestamp()
    });
    if (rewardEligible) {
      transaction.set(usageRef, {
        freeRewardAttemptsStarted: freeRewardAttemptsUsed,
        paidRewardAttemptsStarted: paidRewardAttemptsUsed,
        rewardAttemptsStarted: freeRewardAttemptsUsed + paidRewardAttemptsUsed,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
  });

  return {
    ready: true,
    attemptId: attemptRef.id,
    rewardEligible: mode === "reward",
    likeRewardEligible,
    rewardAttemptsRemaining,
    question: {
      question: preparedQuestions[0].question,
      options: preparedQuestions[0].options
    },
    questionCount,
    questionCycle,
    questionIndex: 0,
    durationSeconds: QUIZ_SECONDS_PER_QUESTION
  };
});

exports.cancelTimedQuiz = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const attemptId = request.data?.attemptId;
  if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(attemptId)) {
    throw new HttpsError("invalid-argument", "The quiz attempt ID is invalid.");
  }
  const attemptRef = db.collection("quizAttempts").doc(attemptId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(attemptRef);
    if (!snapshot.exists || snapshot.data().uid !== auth.uid) {
      throw new HttpsError("not-found", "This quiz attempt could not be found.");
    }
    const attempt = snapshot.data();
    if (attempt.status === "submitted") {
      return { cancelled: false, complete: true };
    }
    if (attempt.status !== "started") {
      return { cancelled: true, complete: false };
    }
    transaction.update(attemptRef, {
      status: "abandoned",
      abandonedAt: FieldValue.serverTimestamp()
    });
    return { cancelled: true, complete: false };
  });
});

exports.submitTimedQuiz = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const attemptId = request.data?.attemptId;
  const questionIndex = request.data?.questionIndex;
  const answer = request.data?.answer;
  if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(attemptId) ||
      !Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= QUIZ_QUESTION_COUNT ||
      !Number.isInteger(answer) || answer < -1 || answer > 3) {
    throw new HttpsError("invalid-argument", "The quiz submission is invalid.");
  }

  const attemptRef = db.collection("quizAttempts").doc(attemptId);
  const now = Date.now();
  const walletRef = accountWalletRef(auth.uid);
  let result = null;

  await db.runTransaction(async transaction => {
    const attemptSnapshot = await transaction.get(attemptRef);
    if (!attemptSnapshot.exists || attemptSnapshot.data().uid !== auth.uid) {
      throw new HttpsError("not-found", "This quiz attempt could not be found.");
    }
    const attempt = attemptSnapshot.data();
    const questionCount = Number.isInteger(attempt.questionCount)
      ? attempt.questionCount
      : QUIZ_QUESTION_COUNT;
    if (questionIndex >= questionCount) {
      throw new HttpsError("invalid-argument", "This question is not part of the quiz.");
    }
    if (attempt.status === "submitted") {
      result = {
        complete: true,
        perfect: attempt.perfect === true,
        awardedLikes: Number.isInteger(attempt.awardedLikes) ? attempt.awardedLikes : 0,
        awardedHates: Number.isInteger(attempt.awardedHates) ? attempt.awardedHates : 0,
        rewardEligible: attempt.rewardEligible === true,
        questionCount,
        wasCorrect: attempt.answers[questionIndex] === attempt.correctOptions[questionIndex],
        correctOption: attempt.correctOptions[questionIndex]
      };
      return;
    }
    if (attempt.status !== "started") {
      throw new HttpsError("failed-precondition", "This quiz was exited and cannot earn a reward.");
    }
    if (attempt.currentIndex > questionIndex) {
      const previousAnswer = attempt.answers[questionIndex];
      result = {
        complete: false,
        question: attempt.questions[attempt.currentIndex],
        questionIndex: attempt.currentIndex,
        durationSeconds: Math.max(1, Math.ceil((attempt.currentDeadlineMs - now) / 1000)),
        wasCorrect: previousAnswer === attempt.correctOptions[questionIndex],
        correctOption: attempt.correctOptions[questionIndex],
        questionCount
      };
      return;
    }
    if (attempt.currentIndex !== questionIndex) {
      throw new HttpsError("failed-precondition", "This answer is out of sequence.");
    }

    const recordedAnswer = now <= attempt.currentDeadlineMs ? answer : -1;
    const answers = [...attempt.answers, recordedAnswer];
    const nextIndex = questionIndex + 1;
    const wasCorrect = recordedAnswer === attempt.correctOptions[questionIndex];
    const finalQuestion = nextIndex >= questionCount;
    const perfect = finalQuestion && answers.every((submittedAnswer, index) =>
      submittedAnswer === attempt.correctOptions[index]);
    const rewardEligible = attempt.rewardEligible === true;
    const likeReward = typeof attempt.likeRewardEligible === "boolean"
      ? attempt.likeRewardEligible
      : rewardEligible && perfect;
    const awardedHates = quizLikeRewardAmount(
      finalQuestion,
      perfect,
      rewardEligible,
      likeReward
    );
    const awardedLikes = 0;
    let wallet = null;
    if (awardedHates > 0) {
      const walletSnapshot = await transaction.get(walletRef);
      wallet = normalizedWallet(walletSnapshot.data());
    }
    const historyCollection = db.collection("quizQuestionCycles")
      .doc(auth.uid)
      .collection("questions");
    const currentQuestionId = attempt.questionIds?.[questionIndex];
    if (typeof currentQuestionId === "string" && Number.isInteger(attempt.questionCycle)) {
      transaction.set(historyCollection.doc(currentQuestionId), {
        cycle: attempt.questionCycle,
        seenAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    if (!finalQuestion) {
      const currentDeadlineMs = now + QUIZ_SECONDS_PER_QUESTION * 1000;
      const nextQuestionId = attempt.questionIds?.[nextIndex];
      if (typeof nextQuestionId === "string" && Number.isInteger(attempt.questionCycle)) {
        transaction.set(historyCollection.doc(nextQuestionId), {
          cycle: attempt.questionCycle,
          seenAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      transaction.update(attemptRef, {
        answers,
        currentIndex: nextIndex,
        currentDeadlineMs
      });
      result = {
        complete: false,
        question: attempt.questions[nextIndex],
        questionIndex: nextIndex,
        durationSeconds: QUIZ_SECONDS_PER_QUESTION,
        wasCorrect,
        correctOption: attempt.correctOptions[questionIndex],
        questionCount
      };
      return;
    }

    if (awardedHates > 0 && wallet) {
      transaction.set(walletRef, {
        ...wallet,
        hates: wallet.hates + awardedHates,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    transaction.update(attemptRef, {
      status: "submitted",
      answers,
      perfect,
      rewardEligible,
      likeRewardEligible: likeReward,
      awardedLikes,
      awardedHates,
      submittedAt: FieldValue.serverTimestamp()
    });
    result = {
      complete: true,
      perfect,
      awardedLikes,
      awardedHates,
      rewardEligible,
      likeRewardEligible: likeReward,
      questionCount,
      wasCorrect,
      correctOption: attempt.correctOptions[questionIndex]
    };
  });

  return result;
});

exports.toggleCommunityCommentLike = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { postId, commentId } = request.data || {};
  const validDocumentId = value =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!validDocumentId(postId) || !validDocumentId(commentId)) {
    throw new HttpsError("invalid-argument", "Choose a valid community comment.");
  }

  const postRef = db.collection("communityPosts").doc(postId);
  const commentRef = postRef.collection("comments").doc(commentId);
  const likeRef = commentRef.collection("likes").doc(auth.uid);
  let result;
  await db.runTransaction(async transaction => {
    const [postSnapshot, commentSnapshot, likeSnapshot] = await Promise.all([
      transaction.get(postRef),
      transaction.get(commentRef),
      transaction.get(likeRef)
    ]);
    if (!postSnapshot.exists || !commentSnapshot.exists) {
      throw new HttpsError("not-found", "This community comment is no longer available.");
    }
    if (commentSnapshot.data().authorUid === auth.uid) {
      throw new HttpsError("failed-precondition", "You cannot like your own comment.");
    }

    const currentCount = Number.isSafeInteger(commentSnapshot.data().likesCount) &&
      commentSnapshot.data().likesCount > 0
      ? commentSnapshot.data().likesCount
      : 0;
    const liked = !likeSnapshot.exists;
    const likesCount = Math.max(0, currentCount + (liked ? 1 : -1));
    if (liked) {
      transaction.create(likeRef, {
        userUid: auth.uid,
        createdAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.delete(likeRef);
    }
    transaction.update(commentRef, { likesCount });
    result = { liked, likesCount };
  });
  return result;
});

exports.toggleCommunityPostLike = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { postId } = request.data || {};
  if (typeof postId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(postId)) {
    throw new HttpsError("invalid-argument", "Choose a valid community post.");
  }

  const postRef = db.collection("communityPosts").doc(postId);
  const likeRef = postRef.collection("likes").doc(auth.uid);
  const statsRef = db.collection("communityPostStats").doc(postId);
  const walletRef = accountWalletRef(auth.uid);
  let result;
  await db.runTransaction(async transaction => {
    const [postSnapshot, likeSnapshot, statsSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(postRef),
      transaction.get(likeRef),
      transaction.get(statsRef),
      transaction.get(walletRef)
    ]);
    if (!postSnapshot.exists) {
      throw new HttpsError("not-found", "This community post is no longer available.");
    }

    const currentCount = Number.isSafeInteger(statsSnapshot.data()?.likes) &&
      statsSnapshot.data().likes >= 0
      ? statsSnapshot.data().likes
      : 0;
    const wallet = normalizedWallet(walletSnapshot.data());
    if (likeSnapshot.exists) {
      const existing = likeSnapshot.data();
      const now = Date.now();
      const legacyPaidLike = existing.walletSpent === 1;
      if (Number(existing.walletSpent) === 0 || legacyPaidLike) {
        if (!isReactionUndoable(existing, now)) {
          result = {
            liked: true,
            alreadyLiked: true,
            likesCount: currentCount,
            likesRemaining: wallet.likes
          };
          return;
        }
        const likesCount = Math.max(0, currentCount - 1);
        transaction.delete(likeRef);
        transaction.set(statsRef, {
          likes: likesCount,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        if (legacyPaidLike) {
          transaction.set(walletRef, {
            ...wallet,
            likes: wallet.likes + 1,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
        }
        result = {
          liked: false,
          removed: true,
          likesCount,
          likesRemaining: wallet.likes + (legacyPaidLike ? 1 : 0)
        };
        return;
      }
      result = {
        liked: true,
        alreadyLiked: true,
        likesCount: currentCount,
        likesRemaining: wallet.likes
      };
      return;
    }

    const likesCount = currentCount + 1;
    const now = Date.now();
    transaction.create(likeRef, {
      userUid: auth.uid,
      walletSpent: 0,
      createdAt: new Date(now)
    });
    transaction.set(statsRef, {
      likes: likesCount,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    result = {
      liked: true,
      alreadyLiked: false,
      removed: false,
      likesCount,
      likesRemaining: wallet.likes
    };
  });
  return result;
});

exports.applyProductReaction = onCall(async request => {
  const auth = requireVerifiedUser(request);
  const { productId, type } = request.data || {};
  if (typeof productId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(productId) ||
      !["like", "love", "hate"].includes(type)) {
    throw new HttpsError("invalid-argument", "Choose a valid product and reaction.");
  }

  const reactionRef = db.collection("productDiscussions").doc(productId)
    .collection("reactions").doc(auth.uid);
  const productRef = db.collection("products").doc(productId);
  const walletRef = accountWalletRef(auth.uid);
  const statsRef = db.collection("productDiscussionStats").doc(productId);
  let removed = false;
  let result = null;
  await db.runTransaction(async transaction => {
    const [productSnapshot, reactionSnapshot, walletSnapshot, statsSnapshot] = await Promise.all([
      transaction.get(productRef),
      transaction.get(reactionRef),
      transaction.get(walletRef),
      transaction.get(statsRef)
    ]);
    requireProductReactionTarget(productSnapshot, auth.uid);
    const wallet = normalizedWallet(walletSnapshot.data());
    const existing = reactionSnapshot.exists ? reactionSnapshot.data() : null;
    const now = Date.now();
    const stats = statsSnapshot.data() || {};
    const counts = {
      likes: Number.isSafeInteger(stats.likes) && stats.likes >= 0 ? stats.likes : 0,
      loves: Number.isSafeInteger(stats.loves) && stats.loves >= 0 ? stats.loves : 0,
      hates: Number.isSafeInteger(stats.hates) && stats.hates >= 0 ? stats.hates : 0
    };
    if (existing?.type === "like" || existing?.type === "hate") {
      const balanceKey = `${existing.type}s`;
      const canUndo = isReactionUndoable(existing, now) &&
        (existing.type === "like" || existing.walletSpent === balanceKey);
      if (type !== existing.type) {
        throw new HttpsError(
          "failed-precondition",
          canUndo
            ? `Tap the same ${existing.type === "like" ? "Like" : "Hate"} again within 10 seconds to undo it; reactions cannot be switched.`
            : `This Product ${existing.type === "like" ? "Like" : "Hate"} is permanent and cannot be changed.`
        );
      }
      if (canUndo) {
        if (existing.walletSpent === balanceKey) {
          wallet[balanceKey] += 1;
        }
        counts[balanceKey] = Math.max(0, counts[balanceKey] - 1);
        transaction.delete(reactionRef);
        transaction.set(walletRef, {
          ...wallet,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.set(statsRef, {
          ...counts,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        removed = true;
        result = {
          removed: true,
          liked: false,
          hated: false,
          likesRemaining: wallet.likes,
          hatesRemaining: wallet.hates
        };
        return;
      }
      result = {
        removed: false,
        liked: existing.type === "like",
        hated: existing.type === "hate",
        alreadyApplied: true,
        permanent: true,
        likesRemaining: wallet.likes,
        hatesRemaining: wallet.hates
      };
      return;
    }
    if (type === "love") {
      if (existing?.type !== "love") {
        throw new HttpsError("failed-precondition", "Love reactions are no longer available.");
      }
      if (existing.walletSpent && ["likes", "loves", "hates"].includes(existing.walletSpent)) {
        wallet[existing.walletSpent] += 1;
        transaction.set(walletRef, { ...wallet, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      transaction.delete(reactionRef);
      removed = true;
      result = { removed: true };
      return;
    }
    const balanceKey = `${type}s`;
    if (existing?.type === type) {
      if (existing.walletSpent && ["likes", "loves", "hates"].includes(existing.walletSpent)) {
        wallet[existing.walletSpent] += 1;
        transaction.set(walletRef, { ...wallet, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      transaction.delete(reactionRef);
      removed = true;
      result = { removed: true };
      return;
    }

    if (existing?.walletSpent && ["likes", "loves", "hates"].includes(existing.walletSpent)) {
      wallet[existing.walletSpent] += 1;
    }
    if (existing?.type === "love") {
      counts.loves = Math.max(0, counts.loves - 1);
    }
    if (type !== "like" && wallet[balanceKey] < 1) {
      throw new HttpsError(
        "failed-precondition",
        `Add ${type} credits in the reaction store before using this reaction.`
      );
    }
    if (type !== "like") wallet[balanceKey] -= 1;
    counts[balanceKey] += 1;
    transaction.set(reactionRef, {
      type,
      walletSpent: type === "like" ? 0 : balanceKey,
      createdAt: new Date(now),
      counterManaged: true,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.set(walletRef, { ...wallet, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    transaction.set(statsRef, {
      ...counts,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    result = {
      removed: false,
      liked: type === "like",
      hated: type === "hate",
      likesRemaining: wallet.likes,
      hatesRemaining: wallet.hates
    };
  });
  return result || { removed };
});

exports.adminListQuizQuestions = onCall(async request => {
  requireQuizAdmin(request);
  const snapshot = await db.collection("quizQuestions").orderBy("question").get();
  return {
    questions: snapshot.docs.map(document => ({ id: document.id, ...document.data() }))
  };
});

exports.adminSaveQuizQuestion = onCall(async request => {
  requireQuizAdmin(request);
  const { questionId, question, options, correctOption, enabled } = request.data || {};
  if (typeof question !== "string" || !question.trim() || question.length > 400 ||
      !Array.isArray(options) || options.length !== 4 ||
      options.some(option => typeof option !== "string" || !option.trim() || option.length > 160) ||
      !Number.isInteger(correctOption) || correctOption < 0 || correctOption > 3 ||
      typeof enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Enter a question, four answers, and one correct answer.");
  }
  const ref = typeof questionId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(questionId)
    ? db.collection("quizQuestions").doc(questionId)
    : db.collection("quizQuestions").doc();
  await ref.set({
    question: question.trim(),
    options: options.map(option => option.trim()),
    correctOption,
    enabled,
    updatedAt: FieldValue.serverTimestamp()
  });
  return { id: ref.id };
});

exports.adminDeleteQuizQuestion = onCall(async request => {
  requireQuizAdmin(request);
  const questionId = request.data?.questionId;
  if (typeof questionId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(questionId)) {
    throw new HttpsError("invalid-argument", "The quiz question ID is invalid.");
  }
  await db.collection("quizQuestions").doc(questionId).delete();
  return { deleted: true };
});

exports.updateProductReactionCounts = onDocumentWritten(
  "productDiscussions/{productId}/reactions/{userId}",
  async event => {
    const beforeData = event.data?.before.exists ? event.data.before.data() : null;
    const afterData = event.data?.after.exists ? event.data.after.data() : null;
    if (beforeData?.counterManaged === true || afterData?.counterManaged === true) return;

    const before = beforeData?.type || null;
    const after = afterData?.type || null;
    if (before === after) return;

    const productId = event.params.productId;
    const statsRef = db.collection("productDiscussionStats").doc(productId);
    const processedRef = db.collection("_reactionEvents").doc(event.id);

    await db.runTransaction(async transaction => {
      const processed = await transaction.get(processedRef);
      if (processed.exists) return;

      const statsSnapshot = await transaction.get(statsRef);
      const stats = statsSnapshot.exists ? statsSnapshot.data() : {};
      let likes = Number.isInteger(stats.likes) ? stats.likes : 0;
      let loves = Number.isInteger(stats.loves) ? stats.loves : 0;
      let hates = Number.isInteger(stats.hates) ? stats.hates : 0;

      if (before === "like") likes = Math.max(0, likes - 1);
      if (before === "love") loves = Math.max(0, loves - 1);
      if (before === "hate") hates = Math.max(0, hates - 1);
      if (after === "like") likes += 1;
      if (after === "love") loves += 1;
      if (after === "hate") hates += 1;

      transaction.set(statsRef, {
        likes,
        loves,
        hates,
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(processedRef, {
        processedAt: FieldValue.serverTimestamp()
      });
    });

    logger.info("Updated product discussion reaction counts.", { productId });
  }
);

exports.deleteProductVoiceComment = onDocumentDeleted(
  "productDiscussions/{productId}/comments/{commentId}",
  async event => {
    const voicePath = event.data?.data().voicePath;
    if (!voicePath) return;

    await getStorage().bucket().file(voicePath).delete({ ignoreNotFound: true });
    logger.info("Deleted voice recording for removed product comment.", {
      productId: event.params.productId,
      commentId: event.params.commentId
    });
  }
);

exports.deleteCommunityCommentVoice = onDocumentDeleted(
  "communityPosts/{postId}/comments/{commentId}",
  async event => {
    const comment = event.data?.data();
    const voicePath = comment?.voicePath;
    if (!voicePath) return;

    const expectedPath =
      `community-comment-voice/${event.params.postId}/${event.params.commentId}/${comment.authorUid}/voice`;
    if (voicePath !== expectedPath) {
      logger.warn("Skipped cleanup for an unexpected community voice path.", {
        postId: event.params.postId,
        commentId: event.params.commentId
      });
      return;
    }

    await getStorage().bucket().file(voicePath).delete({ ignoreNotFound: true });
    logger.info("Deleted voice recording for removed community comment.", {
      postId: event.params.postId,
      commentId: event.params.commentId
    });
  }
);

exports.deleteGoldenChatMessageMedia = onDocumentDeleted(
  "goldenChats/{chatId}/messages/{messageId}",
  async event => {
    const message = event.data?.data();
    const mediaPath = message?.mediaPath;
    if (!mediaPath) return;
    const expectedPath =
      `golden-chat-media/${event.params.chatId}/${message.senderUid}/${event.params.messageId}`;
    if (mediaPath !== expectedPath) {
      logger.warn("Skipped cleanup for an unexpected Golden Chat media path.", {
        chatId: event.params.chatId,
        messageId: event.params.messageId
      });
      return;
    }
    await getStorage().bucket().file(mediaPath).delete({ ignoreNotFound: true });
  }
);

exports.deleteMatchChatVoice = onDocumentDeleted(
  "match_chats/{matchId}/messages/{messageId}",
  async event => {
    const message = event.data?.data();
    const voicePath = message?.voicePath;
    if (!voicePath) return;
    const expectedPattern = new RegExp(
      `^match_voice_notes/${event.params.matchId}/${message.authorId}_[0-9]+\\.(webm|mp4)$`
    );
    if (!expectedPattern.test(voicePath)) {
      logger.warn("Skipped cleanup for an unexpected match voice note path.", {
        matchId: event.params.matchId,
        messageId: event.params.messageId
      });
      return;
    }
    await getStorage().bucket().file(voicePath).delete({ ignoreNotFound: true });
  }
);

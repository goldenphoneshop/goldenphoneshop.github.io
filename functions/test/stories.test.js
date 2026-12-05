const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..", "..");
const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const marketSquareHtml = fs.readFileSync(path.join(root, "market-square.html"), "utf8");
const firestoreRules = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
const storageRules = fs.readFileSync(path.join(root, "storage.rules"), "utf8");

function setupStoryFunction() {
  const documents = new Map();
  class Ref {
    constructor(key) { this.key = key; }
    async get() {
      const value = documents.get(this.key);
      return { exists: value !== undefined, data: () => value };
    }
    async create(value) { assert.equal(documents.has(this.key), false); documents.set(this.key, value); }
    async set(value) { documents.set(this.key, value); }
    collection(name) { return new Collection(`${this.key}/${name}`); }
  }
  class Collection {
    constructor(key) { this.key = key; }
    doc(id) { return new Ref(`${this.key}/${id}`); }
  }
  const metadata = { contentType: "image/jpeg", size: 123456 };
  const deleted = [];
  class HttpsError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const functions = {};
  const now = 1760000000000;
  class Timestamp {
    constructor(ms) { this.ms = ms; }
    toMillis() { return this.ms; }
    static now() { return new Timestamp(now); }
    static fromMillis(ms) { return new Timestamp(ms); }
  }
  const context = {
    exports: functions,
    onCall: handler => handler,
    onSchedule: (_options, handler) => handler,
    requireVerifiedUser: request => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Sign in.");
      return request.auth;
    },
    HttpsError,
    Timestamp,
    FieldValue: { serverTimestamp: () => "timestamp" },
    getStorage: () => ({ bucket: () => ({ file: mediaPath => ({
      getMetadata: async () => [metadata],
      delete: async () => deleted.push(mediaPath)
    }) }) }),
    db: { collection: name => new Collection(name) },
    STORY_DURATION_MS: 86400000,
    STORY_MAX_IMAGE_BYTES: 10 * 1024 * 1024,
    STORY_MAX_VIDEO_BYTES: 100 * 1024 * 1024,
    logger: { info() {} }
  };
  const start = source.indexOf("exports.createUserStory = onCall");
  const end = source.indexOf("const PAID_PRODUCT_BOOST_AMOUNT", start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), context);
  documents.set("users/buyer", { role: "Buyer", name: "Ada Buyer" });
  return { documents, functions, metadata, deleted };
}

test("story creation verifies uploaded media and stores a 24-hour archive entry", async () => {
  const { documents, functions } = setupStoryFunction();
  const storyId = `story_${"a".repeat(32)}`;
  const result = await functions.createUserStory({
    auth: { uid: "buyer", token: {} },
    data: {
      storyId,
      mediaPath: `stories/buyer/${storyId}.jpg`,
      type: "image",
      caption: "Matchday",
      musicLabel: "Original audio"
    }
  });
  const story = documents.get(`users/buyer/stories/${storyId}`);
  assert.equal(story.ownerUid, "buyer");
  assert.equal(story.type, "image");
  assert.equal(story.expired, false);
  assert.equal(documents.get("activeStories/buyer").storyId, storyId);
  assert.equal(story.expiresAt.toMillis() - story.createdAt.toMillis(), 86400000);
  assert.equal(result.expiresAtMs, story.expiresAt.toMillis());
});

test("story creation rejects another user's path and oversized videos", async () => {
  const { metadata, functions, deleted } = setupStoryFunction();
  const storyId = `story_${"b".repeat(32)}`;
  await assert.rejects(() => functions.createUserStory({
    auth: { uid: "buyer", token: {} },
    data: { storyId, mediaPath: `stories/other/${storyId}.jpg`, type: "image" }
  }), error => error.code === "invalid-argument");
  metadata.contentType = "video/mp4";
  metadata.size = 101 * 1024 * 1024;
  await assert.rejects(() => functions.createUserStory({
    auth: { uid: "buyer", token: {} },
    data: { storyId, mediaPath: `stories/buyer/${storyId}.mp4`, type: "video" }
  }), error => error.code === "invalid-argument");
  assert.equal(deleted.length, 1);
});

test("story UI and rules preserve live rings while archiving expired stories", () => {
  assert.match(html, /id="storyComposerModal"/);
  assert.match(html, /id="storyViewerModal"/);
  assert.match(html, /data-account-section="stories"/);
  assert.match(html, /story-avatar-ring/);
  assert.match(html, /where\('expiresAt', '>', firebase\.firestore\.Timestamp\.now\(\)\)/);
  assert.match(html, /openUserStories/);
  assert.match(marketSquareHtml, /id="marketStoryStrip"/);
  assert.match(marketSquareHtml, /data-story-owner/);
  assert.match(firestoreRules, /match \/stories\/\{storyId\}/);
  assert.match(firestoreRules, /allow write: if false/);
  assert.match(storageRules, /match \/stories\/\{userId\}\/\{fileName\}/);
  assert.match(storageRules, /request\.resource\.size <= 100 \* 1024 \* 1024/);
  assert.match(source, /exports\.expireUserStories = onSchedule/);
  assert.match(source, /expired: true/);
});

test("all composers share music selection, muted video, and soundtrack playback", () => {
  for (const picker of [
    "storyMusicPicker", "communityMusicPicker", "productMusicPicker", "groupMusicPicker"
  ]) assert.match(html, new RegExp(`id="${picker}"`));
  assert.match(html, /function renderMusicPicker/);
  assert.match(html, /function preparePostMusicTrack/);
  assert.match(html, /Mute Original Video Sound/);
  assert.match(html, /togglePostMusic/);
  assert.match(html, /musicTrack: music\.musicTrack/);
  assert.match(html, /muteOriginalAudio === true/);
  assert.match(marketSquareHtml, /id="marketProductMusicPicker"/);
  assert.match(marketSquareHtml, /prepareMarketMusic/);
  assert.match(marketSquareHtml, /toggleMarketMusic/);
  assert.match(firestoreRules, /function validMusicTrack/);
  assert.match(firestoreRules, /affectedKeys\(\)\.hasOnly\(\['musicTrack'\]\)/);
  assert.match(storageRules, /match \/post-music\/\{userId\}\/\{fileName\}/);
  assert.match(storageRules, /request\.resource\.size <= 25 \* 1024 \* 1024/);
});

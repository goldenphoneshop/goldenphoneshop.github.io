const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function setup() {
  const documents = new Map();
  class Collection {
    constructor(key) { this.key = key; this.id = key.split("/").at(-1); }
    doc(id) { return new Reference(`${this.key}/${id}`); }
  }
  class Reference extends Collection {
    async get() {
      const value = documents.get(this.key);
      return { exists: value !== undefined, data: () => value };
    }
    async set(value, options) {
      documents.set(this.key, options?.merge ? { ...documents.get(this.key), ...value } : value);
      return this;
    }
    async update(value) { documents.set(this.key, { ...documents.get(this.key), ...value }); }
    async delete() { documents.delete(this.key); }
    collection(name) { return new Collection(`${this.key}/${name}`); }
  }
  const db = {
    collection: name => new Collection(name),
    async runTransaction(handler) {
      const writes = [];
      const transaction = {
        get: ref => ref.get(),
        set: (ref, data, options) => writes.push(() =>
          documents.set(ref.key, options?.merge ? { ...documents.get(ref.key), ...data } : data)),
        update: (ref, data) => writes.push(() =>
          documents.set(ref.key, { ...documents.get(ref.key), ...data })),
        delete: ref => writes.push(() => documents.delete(ref.key)),
        create: (ref, data) => writes.push(() => {
          assert.equal(documents.has(ref.key), false);
          documents.set(ref.key, data);
        })
      };
      const result = await handler(transaction);
      writes.forEach(write => write());
      return result;
    }
  };
  class HttpsError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const start = source.indexOf("function validGroupId");
  const end = source.indexOf("exports.getEscrowAdminMetrics", start);
  assert.ok(start >= 0 && end > start);
  const context = {
    db, exports: {}, HttpsError, onCall: handler => handler,
    requireVerifiedUser: request => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Sign in.");
      return request.auth;
    },
    crypto: require("node:crypto"),
    FieldValue: {
      serverTimestamp: () => "timestamp",
      increment: value => value
    }
  };
  vm.runInNewContext(source.slice(start, end), context);
  documents.set("users/owner", { name: "Owner", role: "Vendor" });
  documents.set("users/buyer", { name: "Buyer", role: "Buyer" });
  documents.set("users/outsider", { name: "Outsider", role: "Buyer" });
  return { documents, functions: context.exports };
}

test("group creation and join approval preserve pending member boundaries", async () => {
  const { documents, functions } = setup();
  const created = await functions.createCommunityGroup({
    auth: { uid: "owner" },
    data: { name: "Phone Vendors", description: "Verified phone sellers", type: "vendor" }
  });
  assert.match(created.groupId, /^group_[a-f0-9]{32}$/);
  assert.equal(documents.get(`communityGroups/${created.groupId}/members/owner`).role, "admin");
  const requested = await functions.requestCommunityGroupJoin({
    auth: { uid: "buyer" }, data: { groupId: created.groupId }
  });
  assert.equal(requested.status, "pending");
  await functions.reviewCommunityGroupMember({
    auth: { uid: "owner" },
    data: { groupId: created.groupId, uid: "buyer", decision: "approve" }
  });
  assert.equal(
    documents.get(`communityGroups/${created.groupId}/members/buyer`).status,
    "approved"
  );
});

test("only approved admins can lock groups or promote members", async () => {
  const { documents, functions } = setup();
  const groupId = `group_${"a".repeat(32)}`;
  documents.set(`communityGroups/${groupId}`, {
    name: "Community", creatorUid: "owner", locked: false,
    membersCount: 2, pendingCount: 0
  });
  documents.set(`communityGroups/${groupId}/members/owner`, {
    uid: "owner", status: "approved", role: "admin"
  });
  documents.set(`communityGroups/${groupId}/members/buyer`, {
    uid: "buyer", status: "approved", role: "member"
  });
  await assert.rejects(
    () => functions.manageCommunityGroup({
      auth: { uid: "buyer" }, data: { groupId, action: "lock" }
    }),
    error => error.code === "permission-denied"
  );
  await functions.manageCommunityGroup({
    auth: { uid: "owner" }, data: { groupId, action: "lock" }
  });
  assert.equal(documents.get(`communityGroups/${groupId}`).locked, true);
  await functions.manageCommunityGroup({
    auth: { uid: "owner" }, data: { groupId, uid: "buyer", action: "promote" }
  });
  assert.equal(
    documents.get(`communityGroups/${groupId}/members/buyer`).role,
    "admin"
  );
});

test("locked group chat rejects approved members without charging anything", async () => {
  const { documents, functions } = setup();
  const groupId = `group_${"b".repeat(32)}`;
  documents.set(`communityGroups/${groupId}`, { locked: true, name: "Locked" });
  documents.set(`communityGroups/${groupId}/members/buyer`, {
    uid: "buyer", status: "approved", role: "member"
  });
  await assert.rejects(
    () => functions.sendCommunityGroupMessage({
      auth: { uid: "buyer" }, data: { groupId, text: "Hello group" }
    }),
    error => error.code === "failed-precondition"
  );
  assert.equal(
    [...documents.keys()].some(key => key.includes(`${groupId}/messages/`)),
    false
  );
});

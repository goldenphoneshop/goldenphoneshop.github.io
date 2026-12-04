const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
const marketSquareHtml = fs.readFileSync(
  path.join(__dirname, '..', '..', 'market-square.html'),
  'utf8'
);
function extract(start, end) {
  const first = html.indexOf(start);
  const last = html.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return html.slice(first, last);
}

test('Golden Chat layout uses full-width idle, contacts, and active states', () => {
  assert.match(html, /#chatPage:not\(\.chat-conversation-open\) #chatThreadPane[\s\S]*display: none/);
  assert.match(html, /#chatPage:not\(\.chat-conversation-open\) #chatLayoutGrid[\s\S]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(html, /#chatPage\.chat-contacts-open #chatLayoutGrid[\s\S]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(html, /syncGoldenChatLayoutState\(\)/);
  assert.match(html, /closeChatContactsModal\(\);[\s\S]*syncGoldenChatLayoutState\(\)/);
  assert.match(html, /id="chatConversationList"/);
  assert.match(html, /id="chatThreadPane"/);
  assert.match(html, /#chatPage #chatLayoutSection[\s\S]*border-left: 0[\s\S]*border-right: 0/);
  assert.match(html, /<main id="chatPage" class="hidden flex-1 w-full max-w-none">/);
  assert.match(html, /scroll-behavior: smooth/);
});

test('Football Hub is in the always-visible header action row', () => {
  const headerActions = html.slice(
    html.indexOf('<!-- Action Navigation Buttons -->'),
    html.indexOf('<!-- Auth Navigation Section -->')
  );
  assert.match(headerActions, /href="\.\/football\.html"/);
  assert.match(headerActions, /Football Hub/);
  assert.match(html, /inline-flex h-10 flex-shrink-0[\s\S]*Football Hub/);
});

test('chat header loads partner avatar and wallpaper settings live in App Settings', () => {
  assert.match(html, /id="chatPartnerAvatar"/);
  assert.match(html, /loadGoldenChatPartnerAvatar\(otherUid/);
  assert.doesNotMatch(html, /chatThreadSubtitle[^>]*>[^<]*Messages charged to sender only/);
  const chatHeader = html.slice(
    html.indexOf('<div id="chatThreadPane"'),
    html.indexOf('id="chatEscrowWarning"')
  );
  assert.doesNotMatch(chatHeader, /goldenChatWallpaperInput/);
  const settings = html.slice(
    html.indexOf('<section id="appSettingsSection"'),
    html.indexOf('<section id="quizAdminSection"')
  );
  assert.match(settings, /id="goldenChatWallpaperInput"/);
  assert.match(settings, /clearChatWallpaper/);
  assert.match(settings, /data-chat-wallpaper="midnight-gold"/);
  assert.match(settings, /data-chat-wallpaper="emerald-peace"/);
  assert.match(settings, /data-chat-wallpaper="royal-blue"/);
  assert.match(html, /setSystemChatWallpaper/);
});

test('Community Groups integrates directory, approval, admin controls, chat and posts', () => {
  assert.match(html, /id="communityGroupsPage"/);
  assert.match(html, /Community Peace & Respect Rule/);
  assert.match(html, /id="communityGroupAdminPanel"/);
  assert.match(html, /requestCommunityGroupJoin/);
  assert.match(html, /sendCommunityGroupMessage/);
  assert.match(html, /publishCommunityGroupPost/);
  assert.match(html, /addCommunityGroupComment/);
  assert.match(html, /toggleCommunityGroupPostLike/);
  const backend = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  for (const name of [
    'createCommunityGroup', 'requestCommunityGroupJoin', 'reviewCommunityGroupMember',
    'manageCommunityGroup', 'sendCommunityGroupMessage', 'createCommunityGroupPost',
    'addCommunityGroupComment', 'toggleCommunityGroupPostLike', 'deleteCommunityGroupContent'
  ]) assert.match(backend, new RegExp(`exports\\.${name}`));
});

test('community group profile pictures render everywhere and upload only through admin UI', () => {
  assert.match(html, /id="communityGroupCreatePhoto"/);
  assert.match(html, /id="communityGroupHeaderAvatar"/);
  assert.match(html, /id="communityGroupPhotoButton"[\s\S]*Change Group Photo/);
  assert.match(html, /renderCommunityGroupAvatar\(selectedCommunityGroup/);
  assert.match(html, /group_avatars\/\$\{groupId\}\/avatar/);
  assert.match(html, /5 \* 1024 \* 1024/);
  assert.match(html, /selectedCommunityGroupMembership\?\.role === 'admin'/);
  assert.match(html, /groupPhotoURL: selectedCommunityGroup\.groupPhotoURL/);
  assert.match(html, /loadCommunityGroupPhoto\(post\.groupId\)/);
  assert.match(marketSquareHtml, /id="marketCommunityGroups"/);
  assert.match(marketSquareHtml, /groupPhotoURL/);
});

test('group profile photo rules restrict Firestore metadata and Storage writes to admins', () => {
  const firestoreRules = fs.readFileSync(
    path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8'
  );
  const storageRules = fs.readFileSync(
    path.join(__dirname, '..', '..', 'storage.rules'), 'utf8'
  );
  assert.match(firestoreRules, /allow update: if groupAdmin\(groupId\)/);
  assert.match(firestoreRules, /'groupPhotoURL'/);
  assert.match(firestoreRules, /'groupPhotoUpdatedAt'/);
  assert.match(firestoreRules, /group_avatars\/' \+ groupId \+ '\/avatar/);
  assert.match(storageRules, /match \/group_avatars\/\{groupId\}\/\{fileName\}/);
  assert.match(storageRules, /allow create, update: if groupAdmin\(groupId\)/);
  assert.match(storageRules, /request\.resource\.size <= 5 \* 1024 \* 1024/);
  assert.match(storageRules, /image\/\(jpeg\|png\|webp\|gif\)/);
});

test('feed uses a Groups pill and active chat exposes a close control', () => {
  assert.doesNotMatch(html, /id="productCountBadge"/);
  assert.match(html, /onclick="openCommunityGroupsPage\(\)"[^>]*>[\s\S]*Groups/);
  assert.match(html, /onclick="closeActiveGoldenChat\(\)"[^>]*aria-label="Close active chat"/);
  assert.match(html, /function closeActiveGoldenChat\(\)/);
  assert.match(html, /syncGoldenChatLayoutState\(\);[\s\S]*renderGoldenChatListFromCurrent\(\)/);
});

test('group mirrors, chat profile links, and draggable AI launcher are wired', () => {
  assert.match(html, /groupPostId/);
  assert.match(html, /Join this group to comment or drop voice notes/);
  assert.match(html, /openActiveChatPartnerProfile/);
  assert.match(html, /aria-label="Open chat partner profile"/);
  assert.match(html, /data-chat-partner-profile onclick="handleActiveChatPartnerProfile\(event\)"/);
  assert.match(html, /onpointerup="handleActiveChatPartnerProfile\(event\)"/);
  assert.match(html, /ontouchend="handleActiveChatPartnerProfile\(event\)"/);
  assert.match(html, /openAccountPage\('profile'\);[\s\S]*openMemberProfile\(uid\)/);
  assert.match(html, /profileReturnChatContext/);
  assert.match(html, /returnToProfileOriginChat/);
  assert.match(html, /accountPageHeader/);
  assert.match(html, /accountPageNavigation/);
  assert.match(html, /id="goldenAiLauncher"/);
  assert.match(html, /initializeGoldenAiLauncherDrag/);
  assert.match(html, /goldenEagle_aiButtonTop/);
});

test('own text message menu exposes Edit while More owns Delete, Report, and Translate', () => {
  assert.match(html, /canEdit = own && message\.type === 'text'/);
  assert.match(html, /data-message-action="edit"[\s\S]*>Edit</);
  assert.doesNotMatch(html, /data-message-action="delete"/);
  assert.match(html, /data-more-action="delete"/);
  assert.match(html, /data-more-action="report"/);
  assert.match(html, /data-more-action="translate"/);
  assert.match(html, /id="chatMessageEditForm"/);
  assert.match(html, /editGoldenChatMessage/);
  assert.match(html, /message\.edited === true/);
});

function node() {
  return {
    children: [], events: {}, textContent: '', value: '', scrollTop: 0,
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    setAttribute() {},
    addEventListener(event, callback) { this.events[event] = callback; }
  };
}

test('opening a contact leaves the searchable people list open and at its scroll position', () => {
  const nodes = {
    chatContactsList: node(), chatContactsSearch: node(), chatContactsStatus: node()
  };
  const opened = [];
  let closed = false;
  const context = {
    document: { getElementById: id => nodes[id], createElement: node },
    goldenChatContacts: { following: [{ uid: 'member', name: 'Ada', role: 'Buyer' }], followers: [] },
    activeChatContactsTab: 'following',
    startGoldenChat: uid => opened.push(uid),
    closeChatContactsModal: () => { closed = true; }
  };
  vm.runInNewContext(extract('function renderChatContacts()', 'function openChatPage('), context);
  context.renderChatContacts();
  nodes.chatContactsList.scrollTop = 123;
  nodes.chatContactsList.children[0].children[2].events.click();
  assert.deepEqual(opened, ['member']);
  assert.equal(closed, false);
  assert.equal(nodes.chatContactsList.scrollTop, 123);
});

test('the most recently chosen contact wins if requests finish out of order', async () => {
  const pending = new Map();
  const selected = [];
  const context = {
    currentUser: { uid: 'self' },
    chatSending: false,
    goldenChatOpenRevision: 0,
    firebaseFunctions: { httpsCallable: () => ({ otherUid }) => new Promise(resolve => pending.set(otherUid, resolve)) },
    firebaseFirestore: { collection: () => ({ doc: id => ({ get: async () => ({
      exists: true, id, data: () => ({ participantIds: ['self', id] })
    }) }) }) },
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    selectGoldenChat: id => selected.push(id),
    showToast: message => { throw new Error(message); },
    console
  };
  vm.runInNewContext(extract('async function startGoldenChat(', 'function getGoldenChatUnreadCount('), context);
  const first = context.startGoldenChat('first');
  const second = context.startGoldenChat('second');
  pending.get('second')({ data: { chatId: 'second' } });
  await second;
  pending.get('first')({ data: { chatId: 'first' } });
  await first;
  assert.deepEqual(selected, ['second']);
});

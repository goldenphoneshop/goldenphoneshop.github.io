const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "..", "..", "football.html"), "utf8");
const marketplaceHtml = fs.readFileSync(path.join(__dirname, "..", "..", "index.html"), "utf8");
const marketSquareHtml = fs.readFileSync(
  path.join(__dirname, "..", "..", "market-square.html"), "utf8"
);
const rules = fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8");
const storageRules = fs.readFileSync(
  path.join(__dirname, "..", "..", "storage.rules"), "utf8"
);
const manifest = JSON.parse(fs.readFileSync(
  path.join(__dirname, "..", "..", "manifest.json"), "utf8"
));
const serviceWorker = fs.readFileSync(
  path.join(__dirname, "..", "..", "sw.js"), "utf8"
);
const assetLinks = JSON.parse(fs.readFileSync(
  path.join(__dirname, "..", "..", ".well-known", "assetlinks.json"), "utf8"
));

test("football fixtures use sanitized fallback and provider fields", () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const context = { Date, fetch: async () => { throw new Error("unexpected"); }, AbortSignal, Number, String };
  vm.runInNewContext(source.slice(start, end), context);
  const fallback = context.fallbackFootballMatches();
  assert.equal(fallback.length, 1);
  const match = context.cleanFootballFixture({
    fixture: { id: 42, date: "2026-11-25T18:00:00Z", status: { short: "1H", elapsed: 12 },
      venue: { name: "Stadium" } },
    league: { name: "League", country: "Country", logo: "https://example.test/league.png" },
    teams: {
      home: { id: 1, name: "Home", logo: "https://example.test/home.png" },
      away: { id: 2, name: "Away", logo: "https://example.test/away.png" }
    },
    goals: { home: 1, away: 0 }
  });
  assert.equal(match.id, 42);
  assert.equal(match.status.elapsed, 12);
  assert.equal(match.status.extra, null);
  assert.equal(match.goals.home, 1);
});

test("football fixture sync requests the full UTC and Lagos day window", async () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const urls = [];
  const errors = [];
  const context = {
    Date, Intl, Number, String, Object, Map, Array, Set, AbortSignal,
    logger: { error: (message, fields) => errors.push({ message, fields }) },
    fetch: async url => {
      urls.push(url);
      return {
        ok: true,
        json: async () => ({
          errors: { plan: "limited" },
          response: []
        })
      };
    }
  };
  vm.runInNewContext(source.slice(start, end), context);
  const fixtures = await context.fetchFootballFixtures("server-only-key");
  assert.equal(fixtures.length, 0);
  assert.ok(urls.length >= 4);
  assert.match(urls[0], /date=\d{4}-\d{2}-\d{2}$/);
  assert.equal(urls.at(-1), "https://v3.football.api-sports.io/fixtures?live=all");
  assert.equal(errors.length, urls.length);
  assert.ok(errors.every(error => error.fields.errors.plan === "limited"));
});

test("football quota fallback merges full public league feeds", async () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const urls = [];
  const context = {
    Date, Intl, Number, String, Object, Array, AbortSignal,
    logger: { error: () => {}, warn: () => {} },
    fetch: async url => {
      urls.push(url);
      if (url.includes("site.api.espn.com")) {
        return {
          ok: true,
          json: async () => ({
            events: url.includes("/eng.1/") ? [{
              id: "9001", date: "2026-11-27T18:30:00Z",
              competitions: [{
                status: { type: { state: "pre", description: "Scheduled" } },
                venue: { fullName: "Emirates Stadium" },
                competitors: [
                  { homeAway: "home", score: "0",
                    team: { id: "10", displayName: "Arsenal", logo: "arsenal.png" } },
                  { homeAway: "away", score: "0",
                    team: { id: "20", displayName: "Chelsea", logo: "chelsea.png" } }
                ]
              }]
            }] : []
          })
        };
      }
      const events = url.includes("eventsnextleague")
        ? []
        : [
          {
            idEvent: "777", idHomeTeam: "10", idAwayTeam: "20",
            strHomeTeam: "Arsenal", strAwayTeam: "Chelsea",
            strHomeTeamBadge: "https://example.test/arsenal.png",
            strAwayTeamBadge: "https://example.test/chelsea.png",
            strLeague: "English Premier League",
            strCountry: "England", strVenue: "Emirates Stadium",
            dateEvent: "2026-11-27", strTime: "17:30:00",
            strTimestamp: "2026-11-27T17:30:00", strStatus: "Not Started",
            intHomeScore: null, intAwayScore: null
          },
          {
            idEvent: "778", strHomeTeam: "Other", strAwayTeam: "Other FC",
            strLeague: "Community Sunday League",
            dateEvent: "2026-11-27", strTime: "20:00:00"
          }
        ];
      return {
        ok: true,
        json: async () => ({ events })
      };
    }
  };
  vm.runInNewContext(source.slice(start, end), context);
  const fixtures = await context.fetchPublicFootballFixtures("2026-11-27");
  assert.equal(fixtures.length, 2);
  const premierLeague = fixtures.find(fixture => fixture.id === 777);
  assert.equal(premierLeague.league.name, "English Premier League");
  assert.equal(premierLeague.goals.home, 0);
  assert.equal(premierLeague.espnEventId, 9001);
  assert.equal(premierLeague.espnLeagueCode, "eng.1");
  assert.equal(fixtures.find(fixture => fixture.id === 778).league.name,
    "Community Sunday League");
  assert.equal(urls.filter(url => url.includes("eventsnextleague.php")).length, 6);
  assert.equal(urls.filter(url => url.includes("site.api.espn.com")).length, 14);
  for (const code of ["eng.2", "eng.3", "eng.4", "eng.fa", "eng.league_cup", "eng.w.1"]) {
    assert.ok(urls.some(url => url.includes(`/${code}/scoreboard`)), code);
  }
  assert.ok(urls.filter(url => url.includes("eventsday.php")).length >= 3);
  assert.ok(urls.some(url => /eventsday\.php\?d=2026-11-27&s=Soccer$/.test(url)));
  assert.ok(urls.some(url => /scoreboard\?dates=\d{8}-\d{8}&limit=1000$/.test(url)));
  assert.equal(fixtures[0].league.name, "English Premier League");
});

test("football timestamps use explicit UTC and bypass stale kickoff entries", () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const context = {
    Date, Intl, Number, String, Object, Map, Array, Set, AbortSignal
  };
  vm.runInNewContext(source.slice(start, end), context);
  assert.equal(context.normalizeFootballTimestamp("2026-11-27 18:30:00"),
    "2026-11-27T18:30:00.000Z");
  assert.equal(context.hasStaleKickoffMatch([{
    date: "2026-11-27T12:00:00Z", status: { short: "NS" }
  }], Date.parse("2026-11-27T12:30:00Z")), true);
  assert.equal(context.hasStaleKickoffMatch([{
    date: "2026-11-27T12:00:00Z", status: { short: "1H" }
  }], Date.parse("2026-11-27T12:30:00Z")), false);
  const event = context.cleanEspnEvent({
    clock: { displayValue: "63'" },
    text: "Goal for the home team",
    team: { displayName: "Arsenal" },
    participant: { athlete: { displayName: "Saka" } }
  });
  assert.equal(event.time, 63);
  assert.equal(event.player, "Saka");
  assert.equal(event.team, "Arsenal");
  const cleaned = context.cleanFootballFixture({
    fixture: { id: 99, status: { short: "1H", elapsed: 45, extra: 2 } },
    league: {}, teams: {}, goals: {}
  });
  assert.equal(cleaned.status.extra, 2);
});

test("football detail fallback requests ESPN summary timeline", async () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const urls = [];
  const context = {
    Date, Intl, Number, String, Object, Array, AbortSignal,
    fetch: async url => {
      urls.push(url);
      return {
        ok: true,
        json: async () => ({
          keyEvents: [{
            clock: { displayValue: "72'" },
            type: { text: "Goal" },
            text: "Goal — Arsenal",
            team: { displayName: "Arsenal" },
            participant: { athlete: { displayName: "Bukayo Saka" } }
          }],
          boxscore: { teams: [] }
        })
      };
    }
  };
  vm.runInNewContext(source.slice(start, end), context);
  const summary = await context.fetchEspnMatchSummary({
    espnEventId: 9001, espnLeagueCode: "eng.1"
  });
  assert.equal(summary.events.length, 1);
  assert.equal(summary.events[0].type, "Goal");
  assert.equal(summary.events[0].time, 72);
  assert.match(urls[0], /\/eng\.1\/summary\?event=9001$/);
});

test("football client contains no provider key and uses privacy-enhanced embeds", () => {
  assert.doesNotMatch(html, /x-apisports-key|FLWSECK|sk_(live|test)_/i);
  assert.match(html, /https:\/\/www\.youtube-nocookie\.com\/embed\//);
  assert.match(html, /match_chats/);
  assert.match(html, /match_polls/);
  assert.match(html, /OWNER_UID = "LROHsLUXfEPnC6bDmSvy3vcRnNE3"/);
  assert.equal((html.match(/id="livePitch"/g) || []).length, 1);
  assert.doesNotMatch(html, /id="officialVideo"/);
  assert.match(html, /id="livePitch" class="pitch stage-pitch hidden"/);
  assert.doesNotMatch(html,
    /No official stream or highlight is linked to this fixture/);
  assert.match(html, /animateLiveBall/);
  assert.match(html, /id="prematchCard"/);
  assert.match(html,
    /Kickoff upcoming — live goals, cards, and stats will appear here once play starts\./);
  assert.match(html,
    /Match underway — waiting for first key event\./);
  assert.match(html, /data-stage-tab="video"/);
  assert.match(html, /FLWPUBK-a1db7868a4f3726099f8c23ce5fd3e57-X/);
  assert.match(html, /verifyFootballVipPayment/);
  assert.match(html, /currency: "NGN"/);
  assert.doesNotMatch(html, /FLW_SECRET_KEY|FLWSECK/);
  assert.match(source,
    /exports\.verifyFootballVipPayment = onCall\(\{ secrets: \[FLW_SECRET_KEY\] \}/);
  assert.match(source, /footballVipTransactions/);
  assert.match(source, /payment\?\.status !== "successful"/);
  assert.match(source, /payment\.tx_ref !== txRef/);
  assert.match(source, /fanPointsGranted: 50/);
  assert.match(source, /lastVipFanPointsGrantTxRef: txRef/);
  assert.match(source, /points: currentPoints \+ 50/);
  assert.match(html, /fanPointsGranted === 50/);
  assert.match(html, /await loadPredictionPoints\(\)/);
  assert.match(rules, /'vipActive',\s*\n\s*'vipTier',\s*\n\s*'vipExpiresAt'/);
  assert.match(rules, /affectedKeys\(\)\.hasAny\(\[/);
  assert.match(rules, /match \/footballVipTransactions\/\{txRef\}/);
  assert.match(marketplaceHtml, /FLWPUBK-a1db7868a4f3726099f8c23ce5fd3e57-X/);
  assert.match(marketplaceHtml, /buyMarketplaceProductBoost/);
  assert.match(marketplaceHtml, /amount: 1500/);
  assert.match(marketplaceHtml, /currency: 'NGN'/);
  assert.match(marketplaceHtml, /verifyMarketplaceBoostPayment/);
  assert.match(marketplaceHtml, /hasPaidProductBoost/);
  assert.match(source, /verifyMarketplaceBoostPayment = onCall\(\{ secrets: \[FLW_SECRET_KEY\] \}/);
  assert.match(source, /Number\(payment\.amount\) < PAID_PRODUCT_BOOST_AMOUNT/);
  assert.match(source, /payment\.currency !== "NGN"/);
  assert.match(source, /boostExpiresAt/);
  assert.doesNotMatch(source, /FLUTTERWAVE_SECRET_KEY/);
  assert.match(rules, /match \/marketplaceBoostPayments\/\{txRef\}/);
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.background_color, "#0b1120");
  assert.equal(manifest.theme_color, "#f59e0b");
  assert.ok(manifest.icons.some(icon =>
    icon.sizes === "512x512" && icon.purpose === "maskable"));
  assert.match(html, /rel="manifest" href="\/manifest\.json"/);
  assert.match(marketplaceHtml, /rel="manifest" href="\/manifest\.json"/);
  assert.match(marketplaceHtml, /serviceWorker\.register/);
  assert.match(marketplaceHtml, /register\(['"]\/sw\.js['"]/);
  assert.match(html, /register\(["']\/sw\.js["']/);
  assert.match(marketplaceHtml, /openRecentlyViewedPage[\s\S]{0,220}Sign in to view/);
  assert.match(marketplaceHtml, /deleteGoldenChatMessage/);
  assert.match(marketplaceHtml, /setChatWallpaper/);
  assert.match(marketplaceHtml, /chatEscrowWarning/);
  assert.match(marketplaceHtml,
    /Never transfer money to a vendor’s personal bank account or wallet/);
  assert.match(marketplaceHtml,
    /immediate restriction and permanent account loss after owner review/);
  assert.match(marketplaceHtml, /acknowledgeChatEscrowWarning/);
  assert.match(marketplaceHtml, /Pay only through Golden Eagle Escrow Protection/);
  assert.match(marketplaceHtml, /showGoldenChatMessageMenu/);
  assert.match(marketplaceHtml, /data-message-action="forward"/);
  assert.match(marketplaceHtml, /data-more-action="report"/);
  assert.match(html, /showFanMessageMenu/);
  assert.match(html, /reportFanMessage/);
  assert.match(html, /translate\.google\.com/);
  assert.match(html, /id="disciplineStrip"/);
  assert.match(html, /inferPossessionSide/);
  assert.match(html, /renderDisciplineStrip/);
  assert.match(html, /ball-meta/);
  assert.match(html, /attack-arrow/);
  assert.match(html, /id="pitchHud"/);
  assert.match(html, /pitch-hud-clock/);
  assert.match(html, /function matchClock/);
  assert.match(html, /status\.extra/);
  assert.match(html, /All England/);
  assert.match(html, /Serie A/);
  assert.match(html, /Bundesliga/);
  assert.match(html, /Test Live Stage \(Demo Match\)/);
  assert.match(html, /demoMatchActive/);
  assert.match(html, /data-fixture-card/);
  assert.match(html, /discipline-card/);
  assert.match(rules, /match \/match_reports\/\{reportId\}/);
  assert.doesNotMatch(marketplaceHtml, /id="productCamera(Photo|Video)"/);
  assert.doesNotMatch(marketplaceHtml, /id="communityCamera(Photo|Video)"/);
  assert.doesNotMatch(marketplaceHtml, /id="chatCameraPhoto"/);
  assert.doesNotMatch(marketplaceHtml, /id="chatCameraVideo"/);
  assert.doesNotMatch(marketplaceHtml, /id="productCameraChooser"/);
  assert.match(marketplaceHtml, /id="postMediaAddMore"/);
  assert.match(marketplaceHtml, /function renderProductMediaSelection/);
  assert.match(marketplaceHtml, /id="postMediaFiles" type="file" accept="image\/\*,video\/\*" multiple/);
  assert.doesNotMatch(marketplaceHtml, /id="communityCameraChooser"/);
  assert.match(marketplaceHtml, /id="communityPostAddMore"/);
  assert.match(marketplaceHtml, /function removeCommunityMedia/);
  assert.match(marketplaceHtml, /id="communityPostFiles" type="file" accept="image\/\*,video\/\*" multiple/);
  assert.match(marketplaceHtml, /ALL GOLDEN EAGLE MARKET SQUARE/);
  assert.match(marketplaceHtml, /market-square\.html/);
  assert.match(marketSquareHtml, /publishMarketplaceProduct/);
  assert.match(marketSquareHtml, /MARKET_CATEGORIES/);
  assert.match(marketSquareHtml, /index\.html\?productId=/);
  assert.match(marketSquareHtml, /Golden Eagle Escrow Protection/);
  assert.match(marketSquareHtml, /PHONE_CATEGORIES/);
  assert.doesNotMatch(marketSquareHtml, /id="cameraChooser"/);
  assert.match(marketSquareHtml, /id="addMoreMedia"/);
  assert.match(marketSquareHtml, /card\.className="media-preview-card"/);
  assert.match(marketSquareHtml, /id="media" type="file" accept="image\/\*,video\/\*" multiple/);
  assert.match(marketplaceHtml, /reply.*emoji|reactions/);
  assert.match(html, /deleteMatchMessage/);
  assert.match(html, /replyWithEmoji/);
  assert.match(html, /fanChatWallpaperInput/);
  assert.match(source, /exports\.deleteGoldenChatMessage = onCall/);
  assert.match(source, /deleteGoldenChatMessageMedia/);
  assert.match(source, /deleteMatchChatVoice/);
  assert.match(rules, /request\.auth\.uid == resource\.data\.authorId/);
  assert.match(serviceWorker, /addEventListener\("install"/);
  assert.match(serviceWorker, /addEventListener\("fetch"/);
  assert.equal(assetLinks[0].target.package_name, "com.goldeneaglegsm.twa");
  assert.deepEqual(assetLinks[0].target.sha256_cert_fingerprints, [
    "D7:29:16:FC:BD:52:0F:A3:6F:23:67:C0:8C:F2:9D:36:" +
      "DD:94:FD:AC:D1:85:A2:08:41:20:8D:A1:12:88:44:64"
  ]);
});

test("official Football Hub highlights are public without a VIP checkout UI", () => {
  assert.match(html, /id="vipModal" class="modal" hidden aria-hidden="true"/);
  assert.match(html,
    /#upgradeVipButton,#vipModal,#stageVipPrompt\{display:none!important\}/);
  assert.match(html, /id="upgradeVipButton"[^>]*hidden/);
  assert.doesNotMatch(html,
    /Signed-in non-VIP members will still need Matchday VIP/);
  assert.match(html,
    /function renderOfficialVideoAccess\(\) \{\s*return false;\s*\}/);
  const officialSubscription = html.slice(
    html.indexOf("function subscribeOfficialVideos"),
    html.indexOf("function scorebatSeason")
  );
  assert.doesNotMatch(officialSubscription, /!currentAuthUser/);
  const officialPlayback = html.slice(
    html.indexOf("async function playOfficialVideo"),
    html.indexOf("async function checkOfficialYouTubeEmbed")
  );
  assert.doesNotMatch(officialPlayback, /!isFootballVip|showStageVipPrompt/);
  const matchPlayback = html.slice(
    html.indexOf("async function openMatch"),
    html.indexOf("function matchClock")
  );
  assert.doesNotMatch(matchPlayback, /!isFootballVip|showStageVipPrompt/);
  const pinning = html.slice(
    html.indexOf("async function togglePin"),
    html.indexOf("async function syncPinnedMatches")
  );
  assert.doesNotMatch(pinning, /!isFootballVip|openVipModal/);
  assert.match(rules,
    /match \/footballOfficialVideos\/\{videoId\} \{\s*allow read: if true;/);
  assert.match(rules, /match \/footballVipTransactions\/\{txRef\}/);
  assert.match(source,
    /exports\.verifyFootballVipPayment = onCall\(\{ secrets: \[FLW_SECRET_KEY\] \}/);
});

test("Football Hub highlight playback stays in-app with synced mute controls", () => {
  const playback = html.slice(
    html.indexOf("async function playOfficialVideo"),
    html.indexOf("async function publishOfficialVideo")
  );
  const soundControls = html.slice(
    html.indexOf("function officialVideoSoundControllable"),
    html.indexOf("function showStageVipPrompt")
  );
  const fallback = html.slice(
    html.indexOf("function showOfficialVideoEmbedFallback"),
    html.indexOf("async function playOfficialVideo")
  );
  assert.doesNotMatch(playback, /window\.open/);
  assert.match(playback,
    /allow="autoplay; encrypted-media; fullscreen; picture-in-picture"/);
  assert.match(playback,
    /referrerpolicy="strict-origin-when-cross-origin"/);
  assert.match(playback, /configureOfficialHighlightIframe\(\)/);
  assert.match(playback,
    /officialStageYouTubePlayer\.isMuted|setOfficialVideoMuted|unMute\(\)/);
  assert.match(soundControls, /officialStageVideo\.querySelector\("video"\)/);
  assert.match(soundControls, /officialStageYouTubePlayer\.isMuted/);
  assert.match(soundControls, /officialStageYouTubePlayer\.mute\?\.\(\)/);
  assert.match(soundControls, /officialStageYouTubePlayer\.unMute\?\.\(\)/);
  assert.match(fallback, /Embed restricted by uploader/);
  assert.doesNotMatch(fallback, /Open on YouTube|youtube\.com\/watch/);
  assert.doesNotMatch(fallback, /window\.open/);
  assert.match(playback, /markOfficialVideoWatched/);
  assert.match(playback, /sandbox="allow-scripts allow-same-origin allow-presentation allow-fullscreen"/);
  assert.match(html, /OFFICIAL_VIDEO_WATCH_STORAGE_PREFIX/);
  assert.match(html, /watchedOfficialVideoIds\.has\(video\.id\)/);
  assert.match(html, /Previously watched today/);
  assert.match(html, /function officialVideoCanReplay\(video\) \{\s*return Boolean\(officialVideoDirectUrl\(video\)\);\s*\}/);
  assert.match(html, /syncFootballVendorChrome/);
  assert.match(html, /header-notifications/);
  assert.match(html, /refreshOfficialVideosForNewDay/);
  assert.match(html, /footballOfficialVideoDays/);
  assert.match(rules, /match \/footballOfficialVideoDays\/\{day\}/);
  assert.match(html,
    /\.stage-shell\{margin:0!important;padding:0!important;border-radius:0!important\}/);
  assert.match(html, /\.tv-stage\{margin-top:0!important;border-radius:0!important\}/);
  assert.match(html, /body\.vendor-account \.top \.header-cart\{display:none!important\}/);
});

test("football channels provide responsive directory, creation, and member controls", () => {
 assert.match(html, /id="channelsTab"/);
 assert.match(html, /id="channelsView"/);
 assert.match(html, /id="channelDirectory"/);
 assert.match(html, /class="match-detail-fan-chat"/);
 assert.doesNotMatch(html, /class="match-fan-chat"/);
 assert.match(html, /openMatchFanChat/);
 assert.match(html, /data-stage-tab="chat"/);
 assert.match(html, /id="createChannelForm"/);
 assert.match(html, /id="newChannelJoinMode"/);
 assert.match(html, /resizeFootballChannelImage/);
 assert.match(html, /toggleFootballChannelMembership/);
 assert.match(html, /publishFootballChannelPost/);
 assert.match(html, /youtube-nocookie\.com\/embed/);
 assert.match(html, /toggleFootballChannelReaction/);
 assert.match(html, /postFootballChannelComment/);
 assert.match(html, /sendFootballChannelChat/);
 assert.match(html, /channel-detail\.channel-chat-overlay\{position:fixed;inset:0/);
 assert.match(html, /height:100dvh/);
 assert.match(html, /class="channel-chat-header"/);
 assert.match(html, /id="channelChatAlertButton"/);
 assert.match(html, /id="channelChatMenuButton"/);
 assert.match(html, /data-channel-card=/);
 assert.match(html, /Channel info/);
 assert.match(html, /id="channelShareModal"/);
 assert.match(html, /Unfollow channel/);
 assert.doesNotMatch(
   html.slice(html.indexOf("function renderFootballChannelDetail"), html.indexOf("function channelChatShellMenuOutside")),
   />Leave channel<|>Back to channels</
 );
 assert.match(html, /data-channel-share-post/);
 assert.match(html, /data-channel-inline-video/);
 assert.match(html, /muted autoplay playsinline/);
 assert.match(html, /function channelPostVideoUrl/);
 assert.match(html, /data\?\.mediaUrl/);
 assert.match(html, /data\?\.attachmentUrl/);
 assert.match(html, /channelAttachmentMime/);
 assert.match(html, /storedContentType !== contentType/);
 assert.match(html, /Video unavailable/);
 assert.match(html, /data-channel-video-retry/);
 assert.match(html, /channelHttpsMediaUrl\(item\.url\)/);
 assert.match(html, /channelVideoObserver = new IntersectionObserver/);
 assert.match(html, /intersectionRatio >= 0\.5/);
 assert.match(html, /addEventListener\("scroll", checkChannelInlineVideosOnScroll/);
 assert.match(html, /video\.pause\(\)/);
 assert.match(html, /video\.currentTime = 0/);
 assert.match(html, /channel-media-picker\{display:grid!important/);
 assert.match(html, /aria-label="Add photos or videos"><span aria-hidden="true">📎<\/span>/);
 assert.match(html, /football-channel-media\/\$\{selectedFootballChannel\.id\}\/\$\{currentUser\.uid\}/);
 assert.match(rules,
   /firestore\.get\([^)]+footballChannels[\s\S]*creatorUid == request\.auth\.uid/);
 assert.match(rules, /mp4\|webm\|mov/);
 assert.match(html, /id="channelMediaViewer"/);
 assert.match(html, /channelMediaScrubber/);
 assert.match(html, /channelMediaSpeed/);
 assert.match(html, /channelMediaSave/);
 assert.match(html, /stagePanels\.fan-chat-overlay/);
 assert.match(html, /#chatPanel\.fan-chat-surface #chatForm button\[type="submit"\]/);
 assert.doesNotMatch(html, /id="fanChatWallpaperButton"/);
 assert.match(html, /id="fanChatHeaderWallpaperButton"/);
 assert.match(html, /height:100dvh/);
 assert.match(html, /id="fanChatPhotoInput"/);
 assert.match(html, /fan-sender-avatar/);
 assert.match(html, /id="fanPhotoViewer"/);
 assert.match(html, /id="fanChatVoicePreview"/);
 assert.match(html, /stageFanChatVoice/);
 assert.match(html, /data-fan-audio-path/);
 assert.match(html, /data-fan-like-message/);
 assert.match(html, /toggleFanChatLike/);
 assert.match(html, /data-fan-reply-toggle/);
 assert.match(html, /fanChatReplyThreadHtml/);
 assert.match(html, /fan-reply-banner/);
 assert.match(html, /Replying to \$\{escapeHtml\(name\)\}/);
 assert.match(html, /collection\("replies"\)\.add/);
 assert.match(html, /data-action="share"/);
 assert.match(html, /data-action="report"/);
 assert.match(html, /showFanChatToast/);
 assert.doesNotMatch(html, /data-fan-reply-input/);
 assert.doesNotMatch(html, /data-fan-reply-send/);
 assert.match(html, /fan-audio-speed/);
 assert.match(html, /data-fan-audio-speed/);
 assert.doesNotMatch(html, /id="sendFanChatVoice"/);
 assert.match(html, /data-fan-own-menu/);
 assert.match(html, /data-replace-fan-attachment/);
 assert.match(html, /data-remove-fan-attachment/);
 assert.match(rules, /'text', 'voicePath', 'edited', 'editedAt', 'editedBy'/);
 assert.match(rules, /match \/likes\/\{userId\}/);
 assert.match(rules, /match \/replies\/\{replyId\}/);
 assert.match(html, /fanChatFollowingIds/);
 assert.match(html, /fanChatFollowerIds/);
 assert.match(html, /fanChatRelationshipLabel/);
 assert.match(html, /data-fan-follow-uid/);
 assert.match(html, /Send failed:/);
 assert.match(html, /Your signed-in account is unavailable/);
 assert.match(html, /accept="image\/\*"/);
 assert.match(html, /Pictures only: choose a JPG, PNG, WebP, or GIF image\. Videos are not supported\./);
 assert.match(html, /parseFanChatMessage/);
 assert.match(html, /__FAN_IMAGE__:/);
 assert.match(html, /community-media\/\$\{currentUser\.uid\}\/\$\{selectedMatch\.id\}/);
 assert.doesNotMatch(
   html.slice(html.indexOf("function renderFootballChannelDetail"), html.indexOf("function subscribeFootballChannelContent")),
   /channel-detail-head|channel-detail-info/
 );
 assert.match(rules, /match \/footballChannels\/\{channelId\}/);
 assert.match(rules, /joinedFootballChannel\(channelId\)/);
 assert.match(rules, /footballChannelAdmin\(channelId\)/);
 assert.match(rules, /match \/messages\/\{messageId\}/);
 assert.match(rules, /match \/reactions\/\{uid\}/);
 assert.match(rules, /match \/comments\/\{commentId\}/);
});

test("football channel attachment storage is restricted to channel admins", () => {
  assert.match(storageRules, /match \/football-channel-media\/\{channelId\}\/\{userId\}\/\{fileName\}/);
  assert.match(storageRules, /request\.auth\.uid == userId/);
  assert.match(storageRules, /memberPath\)\.data\.status == 'joined'/);
  assert.match(storageRules, /memberPath\)\.data\.role == 'admin'/);
  assert.match(storageRules, /creatorUid == userId/);
  assert.match(storageRules, /request\.resource\.size <= 50 \* 1024 \* 1024/);
});

function challengeHarness(initialDocuments = new Map()) {
  const documents = new Map(initialDocuments);
  let nextId = 1;
  let queue = Promise.resolve();
  function snapshot(key) {
    const value = documents.get(key);
    return { id: key.split("/").slice(1).join("/"), key,
      exists: value !== undefined, data: () => value };
  }
  function query(name, filters) {
    let maximum = Infinity;
    return {
      where(field, operator, value) {
        return query(name, [...filters, { field, operator, value }]);
      },
      orderBy() { return this; },
      limit(value) { maximum = value; return this; },
      async get() {
        const docs = [...documents.entries()]
          .filter(([key, value]) => key.startsWith(`${name}/`) && filters.every(filter =>
            filter.operator === "==" && value?.[filter.field] === filter.value))
          .slice(0, maximum)
          .map(([key]) => snapshot(key));
        return { docs, empty: docs.length === 0 };
      }
    };
  }
  const db = {
    collection(name) {
      return {
        where: (field, operator, value) => query(name, [{ field, operator, value }]),
        orderBy: () => query(name, []),
        doc(id) {
          const actualId = id || `challenge-${nextId++}`;
          const key = `${name}/${actualId}`;
          return {
            id: actualId, key,
            get: async () => snapshot(key),
            set: async data => documents.set(key, data)
          };
        }
      };
    },
    runTransaction(callback) {
      const run = queue.then(async () => {
        const writes = [];
        const transaction = {
          get: async ref => snapshot(ref.key),
          set(ref, data, options) {
            writes.push(() => documents.set(ref.key,
              options?.merge ? { ...documents.get(ref.key), ...data } : data));
          },
          create(ref, data) {
            writes.push(() => {
              assert.equal(documents.has(ref.key), false);
              documents.set(ref.key, data);
            });
          },
          update(ref, data) {
            writes.push(() => {
              assert.ok(documents.has(ref.key));
              documents.set(ref.key, { ...documents.get(ref.key), ...data });
            });
          }
        };
        const result = await callback(transaction);
        writes.forEach(write => write());
        return result;
      });
      queue = run.catch(() => {});
      return run;
    }
  };
  class HttpsError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const functions = {};
  const context = {
    db, HttpsError, exports: functions, onCall: handler => handler,
    FieldValue: { serverTimestamp: () => "timestamp" },
    FOOTBALL_CHALLENGE_MAX_POINTS: 1000,
    FOOTBALL_CHALLENGE_CHOICES: new Set(["home", "draw", "away"]),
    FOOTBALL_ACTIVE_MATCH_STATUSES: new Set([
      "NS", "TBD", "PST", "1H", "2H", "HT", "ET", "BT", "P", "LIVE"
    ]),
    requireVerifiedUser: request => {
      if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Sign in.");
      return request.auth;
    },
    Number, String, Set, Date
  };
  const start = source.indexOf("async function footballChallengeFixture");
  const end = source.indexOf("\nexports.verifyFootballVipPayment", start);
  vm.runInNewContext(source.slice(start, end), context);
  return { context, documents, functions };
}

test("1v1 Fan Point challenge atomically locks one opponent and a distinct side", async () => {
  const { documents, functions } = challengeHarness(new Map([
    ["football_cache/matches", { matches: [{
      id: 101, date: "2026-12-01T18:00:00Z", status: { short: "NS" },
      teams: { home: { name: "Home" }, away: { name: "Away" } }
    }] }],
    ["users/creator", { name: "Creator" }],
    ["users/one", { name: "One" }],
    ["users/two", { name: "Two" }],
    ["footballPredictionStats/creator", { points: 25, starterGrantClaimed: true }],
    ["footballPredictionStats/one", { points: 25, starterGrantClaimed: true }],
    ["footballPredictionStats/two", { points: 25, starterGrantClaimed: true }]
  ]));
  const created = await functions.createFootballChallenge({
    auth: { uid: "creator", token: {} },
    data: {
      fixtureId: 101,
      challengeId: "challenge_create_once_101",
      choice: "home",
      stake: 10
    }
  });
  assert.equal(documents.get("footballPredictionStats/creator").points, 15);
  const duplicate = await functions.createFootballChallenge({
    auth: { uid: "creator", token: {} },
    data: {
      fixtureId: 101,
      challengeId: "challenge_create_once_101",
      choice: "home",
      stake: 10
    }
  });
  assert.equal(duplicate.created, false);
  assert.equal(documents.get("footballPredictionStats/creator").points, 15);
  await assert.rejects(functions.joinFootballChallenge({
    auth: { uid: "one", token: {} },
    data: { challengeId: created.challengeId, choice: "home" }
  }), error => error.code === "failed-precondition");
  assert.equal(documents.get("footballPredictionStats/one").points, 25);
  const attempts = await Promise.allSettled([
    functions.joinFootballChallenge({
      auth: { uid: "one", token: {} },
      data: { challengeId: created.challengeId, choice: "away" }
    }),
    functions.joinFootballChallenge({
      auth: { uid: "two", token: {} },
      data: { challengeId: created.challengeId, choice: "draw" }
    })
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter(result => result.status === "rejected").length, 1);
  const challenge = documents.get(`footballChallenges/${created.challengeId}`);
  assert.equal(challenge.status, "MATCHED");
  assert.notEqual(challenge.opponentChoice, challenge.creatorChoice);
  assert.equal(challenge.pool, 20);
  const joined = attempts[0].status === "fulfilled" ? "one" : "two";
  const joinedChoice = challenge.opponentUid === "one" ? "away" : "draw";
  const duplicateJoin = await functions.joinFootballChallenge({
    auth: { uid: joined, token: {} },
    data: { challengeId: created.challengeId, choice: joinedChoice }
  });
  assert.equal(duplicateJoin.alreadyJoined, true);
  assert.equal(documents.get(`footballPredictionStats/${joined}`).points, 15);
});

test("new football fan receives 100 starter points and can create a challenge", async () => {
  const { documents, functions } = challengeHarness(new Map([
    ["football_cache/matches", { matches: [{
      id: 202, date: "2026-12-01T18:00:00Z", status: { short: "NS" },
      teams: { home: { name: "Home" }, away: { name: "Away" } }
    }] }],
    ["users/newfan", { name: "New Fan" }]
  ]));
  await functions.createFootballChallenge({
    auth: { uid: "newfan", token: {} },
    data: {
      fixtureId: 202,
      challengeId: "challenge_newfan_once_202",
      choice: "home",
      stake: 10
    }
  });
  const profile = documents.get("footballPredictionStats/newfan");
  assert.equal(profile.points, 90);
  assert.equal(profile.starterGrantClaimed, true);
  assert.equal(profile.starterPointsGranted, true);
  assert.equal(profile.correct, 0);
});

test("legacy football profile receives its starter grant once", async () => {
  const { documents, functions } = challengeHarness(new Map([
    ["footballPredictionStats/legacy", {
      points: 0, correct: 3, streak: 2, resolved: { fixture_1: true }
    }]
  ]));
  const first = await functions.getFootballFanPoints({
    auth: { uid: "legacy", token: {} }
  });
  assert.equal(first.availableFanPoints, 100);
  assert.equal(first.points, 100);
  const second = await functions.getFootballFanPoints({
    auth: { uid: "legacy", token: {} }
  });
  assert.equal(second.availableFanPoints, 100);
  const profile = documents.get("footballPredictionStats/legacy");
  assert.equal(profile.starterGrantClaimed, true);
  assert.equal(profile.correct, 3);
  assert.equal(profile.resolved.fixture_1, true);
});

test("spent starter grant is not awarded again", async () => {
  const { documents, functions } = challengeHarness(new Map([
    ["footballPredictionStats/spent", {
      points: 0, starterGrantClaimed: true, correct: 8
    }]
  ]));
  const result = await functions.getFootballFanPoints({
    auth: { uid: "spent", token: {} }
  });
  assert.equal(result.availableFanPoints, 0);
  assert.equal(documents.get("footballPredictionStats/spent").points, 0);
});

test("full-time challenge settlement awards the pool once and is idempotent", async () => {
  const { context, documents } = challengeHarness(new Map([
    ["footballChallenges/challenge-1", {
      fixtureId: 101, creatorUid: "creator", creatorName: "Creator", creatorChoice: "home",
      opponentUid: "opponent", opponentName: "Opponent", opponentChoice: "away",
      stake: 10, pool: 20, status: "MATCHED"
    }],
    ["footballPredictionStats/creator", { points: 5 }],
    ["footballPredictionStats/opponent", { points: 30 }]
  ]));
  const start = source.indexOf("async function settleFootballChallenges");
  const end = source.indexOf("\nexports.awardFootballPredictionPoints", start);
  vm.runInNewContext(source.slice(start, end), context);
  const fixture = { id: 101, status: { short: "FT" },
    goals: { home: 2, away: 1 } };
  await context.settleFootballChallenges(fixture);
  assert.equal(documents.get("footballPredictionStats/creator").points, 25);
  assert.equal(documents.get("footballPredictionStats/opponent").points, 30);
  assert.equal(documents.get("footballPredictorLeaderboard/creator").pointsWon, 20);
  assert.equal(documents.get("footballPredictorLeaderboard/creator").wins, 1);
  await context.settleFootballChallenges(fixture);
  assert.equal(documents.get("footballPredictionStats/creator").points, 25);
  assert.equal(documents.get("footballPredictorLeaderboard/creator").wins, 1);
});

test("full-time challenge settlement refunds unmatched and uncovered outcomes", async () => {
  const { context, documents } = challengeHarness(new Map([
    ["footballChallenges/open", {
      fixtureId: 101, creatorUid: "creator", creatorName: "Creator", creatorChoice: "home",
      opponentUid: null, opponentChoice: null, stake: 7, pool: 7, status: "OPEN"
    }],
    ["footballChallenges/void", {
      fixtureId: 101, creatorUid: "creator2", creatorName: "Creator2", creatorChoice: "home",
      opponentUid: "opponent", opponentName: "Opponent", opponentChoice: "away",
      stake: 5, pool: 10, status: "MATCHED"
    }],
    ["footballPredictionStats/creator", { points: 2 }],
    ["footballPredictionStats/creator2", { points: 3 }],
    ["footballPredictionStats/opponent", { points: 4 }]
  ]));
  const start = source.indexOf("async function settleFootballChallenges");
  const end = source.indexOf("\nexports.awardFootballPredictionPoints", start);
  vm.runInNewContext(source.slice(start, end), context);
  await context.settleFootballChallenges({
    id: 101, status: { short: "FT" }, goals: { home: 1, away: 1 }
  });
  assert.equal(documents.get("footballChallenges/open").settlement, "UNMATCHED_REFUND");
  assert.equal(documents.get("footballPredictionStats/creator").points, 9);
  assert.equal(documents.get("footballChallenges/void").settlement, "VOID_REFUND");
  assert.equal(documents.get("footballPredictionStats/creator2").points, 8);
  assert.equal(documents.get("footballPredictionStats/opponent").points, 9);
});

test("full-time settlement reconciles a legacy locked challenge once", async () => {
  const { context, documents } = challengeHarness(new Map([
    ["footballChallenges/legacy-locked", {
      fixtureId: 101, creatorUid: "creator", creatorName: "Creator", creatorChoice: "draw",
      opponentUid: "opponent", opponentName: "Opponent", opponentChoice: "away",
      stake: 10, pool: 20, status: "LOCKED"
    }],
    ["footballPredictionStats/creator", { points: 0 }],
    ["footballPredictionStats/opponent", { points: 0 }]
  ]));
  const start = source.indexOf("async function settleFootballChallenges");
  const end = source.indexOf("\nexports.awardFootballPredictionPoints", start);
  vm.runInNewContext(source.slice(start, end), context);
  const fixture = { id: 101, status: { short: "FT" },
    goals: { home: 2, away: 2 } };
  await context.settleFootballChallenges(fixture);
  assert.equal(documents.get("footballChallenges/legacy-locked").status, "SETTLED");
  assert.equal(documents.get("footballPredictionStats/creator").points, 20);
  await context.settleFootballChallenges(fixture);
  assert.equal(documents.get("footballPredictionStats/creator").points, 20);
});

test("Football 1v1 challenge UI and rules are server-only and cash-free", () => {
  assert.match(html, /data-stage-tab="challenges"/);
  assert.match(html, /1-on-1 Match Prediction Challenge/);
  assert.match(html, /No cash, wallet balance, purchase, or payout is involved/);
  assert.match(html, /createFootballChallenge/);
  assert.match(html, /joinFootballChallenge/);
  assert.match(html, /listFootballChallenges/);
  assert.match(html, /Top Fan Predictors/);
  assert.doesNotMatch(html, /cashWallets|payWithWallet|withdrawFromWallet|Flutterwave.*challenge/i);
  assert.match(source, /exports\.createFootballChallenge = onCall/);
  assert.match(source, /exports\.joinFootballChallenge = onCall/);
  assert.match(source, /choice === data\.creatorChoice/);
  assert.match(source, /settleFootballChallenges/);
  assert.match(source, /UNMATCHED_REFUND/);
  assert.match(source, /VOID_REFUND/);
  assert.match(source, /needsEventRetry/);
  assert.match(source, /fixtures\/events\?fixture=/);
  assert.match(source, /eventsAvailable: details\.events\.length > 0/);
  assert.match(source, /getFootballFanPoints/);
  assert.match(source, /fixtures\/events\?fixture=\$\{encodeURIComponent\(match\.id\)\}/);
  assert.match(source, /eventsByFixture/);
  assert.match(source, /cachedActiveRefreshDue/);
  assert.match(html, /Scorer details unavailable for this league/);
  assert.match(html, /Card feed unavailable for this competition/);
  assert.match(html, /getFootballFanPoints/);
  assert.match(html, /availableFanPoints/);
  assert.match(html, /function mergeServerFixture/);
  assert.match(html, /Math\.min\(serverExtra, 15\)/);
  assert.match(html, /Math\.min\(serverExtra, 15\)/);
  assert.match(html, /Math\.min\(status\.extra, 15\)/);
  assert.doesNotMatch(html, /Math\.ceil\(\(elapsedSeconds - threshold/);
  assert.match(rules, /match \/footballChallenges\/\{challengeId\}/);
  assert.match(rules, /match \/footballPredictorLeaderboard\/\{uid\}/);
  const challengeRule = rules.slice(
    rules.indexOf("match /footballChallenges/"),
    rules.indexOf("function validUserProfile", rules.indexOf("match /footballChallenges/"))
  );
  assert.match(challengeRule, /allow create, update, delete: if false/);
});

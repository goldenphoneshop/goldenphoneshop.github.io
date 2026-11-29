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
  assert.equal(match.goals.home, 1);
});

test("football fixture sync requests one daily feed and logs provider errors", async () => {
  const start = source.indexOf("function fallbackFootballMatches");
  const end = source.indexOf("function containsPhoneNumber", start);
  const urls = [];
  const errors = [];
  const context = {
    Date, Intl, Number, String, Object, Map, Array, AbortSignal,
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
  assert.equal(urls.length, 1);
  assert.match(urls[0], /date=\d{4}-\d{2}-\d{2}$/);
  assert.doesNotMatch(urls[0], /live=all/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].fields.errors.plan, "limited");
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
  assert.equal(urls.filter(url => url.includes("site.api.espn.com")).length, 8);
  assert.match(urls.find(url => url.includes("eventsday.php")),
    /eventsday\.php\?d=2026-11-27&s=Soccer$/);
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
  assert.match(html, /id="vipModal"/);
  assert.match(html, /FLWPUBK-a1db7868a4f3726099f8c23ce5fd3e57-X/);
  assert.match(html, /verifyFootballVipPayment/);
  assert.match(html, /currency: "NGN"/);
  assert.doesNotMatch(html, /FLW_SECRET_KEY|FLWSECK/);
  assert.match(source,
    /exports\.verifyFootballVipPayment = onCall\(\{ secrets: \[FLW_SECRET_KEY\] \}/);
  assert.match(source, /footballVipTransactions/);
  assert.match(source, /payment\?\.status !== "successful"/);
  assert.match(source, /payment\.tx_ref !== txRef/);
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
  assert.match(html, /discipline-card/);
  assert.match(rules, /match \/match_reports\/\{reportId\}/);
  assert.match(marketplaceHtml, /id="productCameraPhoto"[^>]+capture="environment"/);
  assert.match(marketplaceHtml, /id="productCameraVideo"[^>]+capture="environment"/);
  assert.match(marketplaceHtml, /id="communityCameraPhoto"[^>]+capture="environment"/);
  assert.match(marketplaceHtml, /id="communityCameraVideo"[^>]+capture="environment"/);
  assert.doesNotMatch(marketplaceHtml, /id="chatCameraPhoto"/);
  assert.doesNotMatch(marketplaceHtml, /id="chatCameraVideo"/);
  assert.match(marketplaceHtml, /id="productCameraChooser"/);
  assert.match(marketplaceHtml, /id="communityCameraChooser"/);
  assert.match(marketplaceHtml, /ALL GOLDEN EAGLE MARKET SQUARE/);
  assert.match(marketplaceHtml, /market-square\.html/);
  assert.match(marketSquareHtml, /publishMarketplaceProduct/);
  assert.match(marketSquareHtml, /MARKET_CATEGORIES/);
  assert.match(marketSquareHtml, /index\.html\?productId=/);
  assert.match(marketSquareHtml, /Golden Eagle Escrow Protection/);
  assert.match(marketSquareHtml, /PHONE_CATEGORIES/);
  assert.match(marketSquareHtml, /id="cameraChooser"/);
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

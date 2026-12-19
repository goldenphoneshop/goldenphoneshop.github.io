(function () {
  "use strict";
  const liveOpeners = new Set();

  const rtcConfig = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  };

  function escapeHtml(value) {
    return String(value || "").replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[char]));
  }

  function css() {
    return `
      .ge-live-strip{display:flex;align-items:center;gap:.65rem;width:100%;overflow:hidden;border:1px solid rgba(245,200,76,.28);border-radius:.9rem;background:linear-gradient(90deg,rgba(245,200,76,.12),rgba(8,13,22,.94));padding:.55rem .7rem}
      .ge-live-title{display:flex;align-items:center;gap:.4rem;flex:0 0 auto;color:#ffd700;font-size:.72rem;font-weight:900;text-transform:uppercase;letter-spacing:.08em}
      .ge-live-dot{width:.5rem;height:.5rem;border-radius:50%;background:#ef4444;box-shadow:0 0 0 0 rgba(239,68,68,.55);animation:ge-live-pulse 1.4s infinite}
      @keyframes ge-live-pulse{70%{box-shadow:0 0 0 7px rgba(239,68,68,0)}100%{box-shadow:0 0 0 0 rgba(239,68,68,0)}}
      .ge-live-list{display:flex;min-width:0;flex:1;gap:.5rem;overflow-x:auto;scrollbar-width:none}
      .ge-live-list::-webkit-scrollbar{display:none}
      .ge-live-item{display:flex;align-items:center;gap:.45rem;flex:0 0 auto;border:1px solid rgba(255,255,255,.09);border-radius:999px;background:rgba(4,9,16,.72);padding:.3rem .55rem .3rem .32rem;color:#fff}
      .ge-live-avatar{display:grid;width:2rem;height:2rem;place-items:center;overflow:hidden;border:2px solid #ffd700;border-radius:50%;background:#1f2937;color:#ffd700;font-size:.7rem;font-weight:900}
      .ge-live-avatar img{width:100%;height:100%;object-fit:cover}
      .ge-live-copy strong{display:block;max-width:105px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.68rem}
      .ge-live-copy span{display:block;color:#cbd5e1;font-size:.58rem}
      .ge-live-join{border:0;border-radius:999px;background:linear-gradient(135deg,#ef4444,#dc2626);padding:.35rem .55rem;color:#fff;font-size:.6rem;font-weight:1000}
      .ge-live-copy b{display:inline-block;animation:ge-live-label 1.1s ease-in-out infinite alternate}
      @keyframes ge-live-label{from{opacity:.55}to{opacity:1}}
      .ge-live-go{flex:0 0 auto;border:0;border-radius:999px;background:linear-gradient(135deg,#ffd700,#f59e0b);padding:.48rem .75rem;color:#111827;font-size:.68rem;font-weight:1000}
      .ge-live-studio,.ge-live-viewer{position:fixed;inset:0;z-index:950;display:flex;flex-direction:column;background:#02040a;color:#fff;overscroll-behavior:none}
      .ge-live-stage{position:relative;display:flex;min-height:0;flex:1;align-items:center;justify-content:center;overflow:hidden;background:#05070d}
      .ge-live-stage video{width:100%;height:100%;object-fit:cover;transition:filter .18s ease}
      .ge-live-stage.filter-warm video{filter:sepia(.18) saturate(1.2) contrast(1.04)}
      .ge-live-stage.filter-cool video{filter:saturate(1.1) contrast(1.08) hue-rotate(8deg)}
      .ge-live-stage.filter-vivid video{filter:saturate(1.55) contrast(1.12)}
      .ge-live-stage.filter-bw video{filter:grayscale(1) contrast(1.12)}
      .ge-live-backdrop{position:absolute;inset:0;z-index:1;pointer-events:none}
      .ge-live-stage.bg-blur .ge-live-backdrop{background:linear-gradient(#0004,#0001,#0008);backdrop-filter:blur(4px)}
      .ge-live-stage.bg-golden .ge-live-backdrop{background:radial-gradient(circle at 20% 20%,rgba(255,215,0,.22),transparent 34%),linear-gradient(135deg,rgba(255,215,0,.12),rgba(13,122,88,.14),rgba(6,11,20,.4))}
      .ge-live-camera-off{position:absolute;inset:0;z-index:2;display:none;align-items:center;justify-content:center;background:linear-gradient(135deg,#1f2937,#080d16)}
      .ge-live-camera-off.visible{display:flex}
      .ge-live-camera-off span{display:grid;width:7rem;height:7rem;place-items:center;overflow:hidden;border:3px solid #ffd700;border-radius:50%;background:linear-gradient(135deg,#ffd700,#b45309);color:#111827;font-size:2.5rem;font-weight:1000}
      .ge-live-camera-off img{width:100%;height:100%;object-fit:cover}
      .ge-live-top{position:absolute;left:0;right:0;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:max(.75rem,env(safe-area-inset-top)) .85rem 1.5rem;background:linear-gradient(#000d,transparent)}
      .ge-live-top-badge{display:inline-flex;align-items:center;gap:.35rem;border-radius:999px;background:#dc2626;padding:.32rem .55rem;font-size:.66rem;font-weight:1000}
      .ge-live-viewers{border-radius:999px;background:#0008;padding:.32rem .55rem;font-size:.68rem;font-weight:800}
      .ge-live-end,.ge-live-share{border:1px solid #ef444480;border-radius:.7rem;background:#2a080dcc;padding:.48rem .7rem;color:#fecaca;font-size:.72rem;font-weight:900}
      .ge-live-share{border-color:#ffffff3d;background:#0009;color:#fff}
      .ge-live-share-sheet{position:fixed;inset:0;z-index:980;display:flex;align-items:flex-end;justify-content:center;background:#000b;padding:.75rem;backdrop-filter:blur(8px)}
      .ge-live-share-card{width:min(100%,430px);max-height:min(86dvh,650px);overflow:auto;border:1px solid #ffd70055;border-radius:1rem;background:#080d16f7;box-shadow:0 20px 60px #000c;color:#fff}
      .ge-live-share-head{display:flex;align-items:center;justify-content:space-between;gap:.6rem;border-bottom:1px solid #ffffff18;padding:.8rem 1rem}
      .ge-live-share-head strong{font-size:.82rem;color:#ffd700}
      .ge-live-share-head button{border:0;background:transparent;color:#fff;font-size:1.1rem}
      .ge-live-share-body{padding:.85rem}
      .ge-live-share-label{margin:0 0 .6rem;color:#94a3b8;font-size:.62rem;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
      .ge-live-share-friend{display:flex;align-items:center;gap:.65rem;border:1px solid #ffffff14;border-radius:.75rem;background:#111827;padding:.55rem}
      .ge-live-share-friend+.ge-live-share-friend{margin-top:.45rem}
      .ge-live-share-friend-avatar{display:grid;width:38px;height:38px;flex:0 0 38px;place-items:center;overflow:hidden;border:1px solid #ffd70066;border-radius:50%;background:#1f2937;color:#ffd700;font-size:.72rem;font-weight:900}
      .ge-live-share-friend-avatar img{width:100%;height:100%;object-fit:cover;border-radius:50%}
      .ge-live-share-friend-copy{min-width:0;flex:1}
      .ge-live-share-friend-copy strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.72rem}
      .ge-live-share-friend-copy span{color:#94a3b8;font-size:.58rem}
      .ge-live-share-send,.ge-live-share-copy,.ge-live-share-external{border:0;border-radius:.65rem;padding:.5rem .7rem;font-size:.66rem;font-weight:900}
      .ge-live-share-send,.ge-live-share-external{background:#ffd700;color:#111827}
      .ge-live-share-copy{border:1px solid #ffd70066;background:#ffd70012;color:#ffd700}
      .ge-live-share-actions{display:flex;gap:.5rem;border-top:1px solid #ffffff18;padding:.75rem 1rem}
      .ge-live-share-actions button{flex:1}
      .ge-live-share-empty{border:1px solid #ffffff14;border-radius:.75rem;padding:.8rem;color:#94a3b8;font-size:.67rem;text-align:center}
      .ge-live-close{border:0;border-radius:50%;background:#0009;width:2.25rem;height:2.25rem;color:#fff;font-size:1.1rem}
      .ge-live-controls{position:relative;z-index:6;border-top:1px solid #ffffff1c;background:#080d16f2;padding:.65rem max(.75rem,env(safe-area-inset-right)) calc(.7rem + env(safe-area-inset-bottom)) max(.75rem,env(safe-area-inset-left))}
      .ge-live-control-row{display:flex;align-items:center;justify-content:center;gap:.55rem;overflow-x:auto}
      .ge-live-control{display:grid;min-width:3.25rem;height:3.15rem;place-items:center;border:1px solid #ffffff1f;border-radius:.8rem;background:#111827;color:#fff;font-size:.95rem}
      .ge-live-control span{display:block;margin-top:.18rem;font-size:.52rem;font-weight:800}
      .ge-live-control.active{border-color:rgba(255,215,0,.65);background:rgba(255,215,0,.13);color:#ffd700}
      .ge-live-options{display:grid;grid-template-columns:1fr 1fr minmax(0,1.4fr);gap:.5rem;margin-top:.6rem}
      .ge-live-options select{min-width:0;width:100%;border:1px solid #ffffff1f;border-radius:.65rem;background:#111827;color:#fff;padding:.55rem;font-size:.68rem}
      .ge-live-product{position:absolute;left:.75rem;right:.75rem;bottom:5.8rem;z-index:6;display:flex;align-items:center;gap:.55rem;border:1px solid rgba(255,215,0,.45);border-radius:.85rem;background:rgba(8,13,22,.9);padding:.55rem;backdrop-filter:blur(10px)}
      .ge-live-product img{width:3rem;height:3rem;border-radius:.6rem;object-fit:cover}
      .ge-live-product-copy{min-width:0;flex:1}
      .ge-live-product-copy strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.72rem}
      .ge-live-product-copy span{color:#ffd700;font-size:.65rem;font-weight:900}
      .ge-live-product button{border:0;border-radius:.65rem;background:#ffd700;padding:.5rem .7rem;color:#111827;font-size:.66rem;font-weight:900}
      .ge-live-status{min-height:1rem;margin-top:.35rem;color:#cbd5e1;font-size:.62rem;text-align:center}
      .ge-live-viewer .ge-live-product{bottom:1rem}
      .ge-live-match-bar{position:absolute;left:.65rem;right:.65rem;top:3.6rem;z-index:6;display:flex;align-items:center;justify-content:space-between;gap:.45rem;border:1px solid #ffd70055;border-radius:.8rem;background:#05070dd9;padding:.4rem .65rem;backdrop-filter:blur(8px);font-size:.68rem;font-weight:900}
      .ge-live-match-score{color:#ffd700;font-variant-numeric:tabular-nums}
      .ge-live-stage.match-mode{display:grid;grid-template-columns:1fr 1fr}
      .ge-live-stage.match-mode>video{width:100%;height:100%;min-width:0;object-fit:cover}
      .ge-live-cohost-video{display:none;position:relative!important;z-index:0;width:100%!important;height:100%!important;border-left:2px solid #ffd70088;background:#030712;object-fit:cover}
      .ge-live-stage.match-mode .ge-live-cohost-video{display:block}
      .ge-live-stage.match-mode .ge-live-backdrop{z-index:1}
      .ge-live-chat{position:absolute;left:.65rem;right:.65rem;bottom:4.9rem;z-index:7;max-width:360px}
      .ge-live-comments{display:flex;max-height:150px;flex-direction:column;gap:.25rem;overflow-y:auto;mask-image:linear-gradient(transparent,black 22%,black);padding-top:1.6rem;scrollbar-width:none}
      .ge-live-comment{align-self:flex-start;max-width:92%;border-radius:999px;background:#0009;padding:.3rem .55rem;color:#fff;font-size:.66rem;backdrop-filter:blur(4px)}
      .ge-live-comment strong{color:#ffd700}
      .ge-live-chat-form{display:flex;gap:.35rem;margin-top:.35rem}
      .ge-live-chat-form input{min-width:0;flex:1;border:1px solid #ffffff24;border-radius:999px;background:#05070dcc;color:#fff;padding:.55rem .7rem;font-size:.7rem}
      .ge-live-chat-form button,.ge-live-reaction-button{border:0;border-radius:999px;background:#ffd700;padding:.5rem .7rem;color:#111827;font-size:.72rem;font-weight:900}
      .ge-live-request-button{border:1px solid #ffd70088;border-radius:999px;background:#111827e8;padding:.5rem .65rem;color:#ffd700;font-size:.66rem;font-weight:900}
      .ge-live-request-panel{position:absolute;left:.65rem;right:.65rem;bottom:5rem;z-index:14;display:none;max-height:min(48vh,360px);overflow:auto;border:1px solid #ffd70055;border-radius:1rem;background:#080d16f5;padding:.65rem;box-shadow:0 18px 50px #000b;backdrop-filter:blur(12px)}
      .ge-live-request-panel.open{display:block}
      .ge-live-request-panel-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:.5rem}
      .ge-live-request-item{display:flex;align-items:center;gap:.55rem;border-top:1px solid #ffffff12;padding:.55rem 0}
      .ge-live-request-avatar{display:grid;width:2.35rem;height:2.35rem;flex:0 0 auto;place-items:center;overflow:hidden;border:1px solid #ffd70066;border-radius:50%;background:#172033;color:#ffd700;font-weight:900}
      .ge-live-request-avatar img{width:100%;height:100%;object-fit:cover}
      .ge-live-request-copy{min-width:0;flex:1}
      .ge-live-request-copy strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.7rem}
      .ge-live-request-copy span{color:#94a3b8;font-size:.58rem}
      .ge-live-request-actions{display:flex;gap:.3rem}
      .ge-live-request-actions button{border:0;border-radius:.55rem;padding:.4rem .5rem;font-size:.58rem;font-weight:900}
      .ge-live-request-accept{background:#ffd700;color:#111827}
      .ge-live-request-decline{border:1px solid #ef444455!important;background:#2a080dcc;color:#fecaca}
      .ge-live-request-count{position:absolute;right:-.35rem;top:-.35rem;display:none;min-width:1.1rem;height:1.1rem;place-items:center;border-radius:999px;background:#ef4444;color:#fff;font-size:.52rem;font-weight:1000}
      .ge-live-request-count.visible{display:grid}
      .ge-live-gift-tray{position:absolute;left:.65rem;right:.65rem;bottom:4.9rem;z-index:12;display:none;border:1px solid #ffd70055;border-radius:1rem;background:#080d16f5;padding:.65rem;box-shadow:0 16px 50px #000b;backdrop-filter:blur(12px)}
      .ge-live-gift-tray.open{display:block}
      .ge-live-gift-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:.5rem}
      .ge-live-gift-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.4rem}
      .ge-live-gift-option{min-width:0;border:1px solid #ffffff1c;border-radius:.75rem;background:#111827;padding:.55rem .3rem;color:#fff;text-align:center}
      .ge-live-gift-option span{display:block;font-size:1.35rem}
      .ge-live-gift-option strong{display:block;margin-top:.2rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.58rem}
      .ge-live-gift-option small{display:block;margin-top:.1rem;color:#ffd700;font-size:.56rem;font-weight:900}
      .ge-live-gift-option:disabled{opacity:.45}
      .ge-live-gift-toast{position:fixed;left:50%;top:22%;z-index:999;min-width:220px;transform:translate(-50%,-50%);border:1px solid #ffd70080;border-radius:1rem;background:linear-gradient(135deg,#231a08f2,#080d16f2);padding:.8rem 1rem;color:#fff;text-align:center;box-shadow:0 0 50px #ffd70044;animation:ge-gift-toast 2.4s ease-out forwards}
      .ge-live-gift-toast span{display:block;font-size:2.4rem}
      .ge-live-gift-toast strong{display:block;color:#ffd700;font-size:.78rem}
      @keyframes ge-gift-toast{0%{opacity:0;transform:translate(-50%,-20%) scale(.65)}12%{opacity:1;transform:translate(-50%,-50%) scale(1.08)}75%{opacity:1;transform:translate(-50%,-50%) scale(1)}100%{opacity:0;transform:translate(-50%,-90%) scale(.95)}}
      .ge-live-countdown{position:absolute;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:#0008;color:#fff;font-size:clamp(5rem,24vw,10rem);font-weight:1000;text-shadow:0 8px 30px #000;pointer-events:none}
      .ge-live-countdown.visible{display:flex;animation:ge-countdown-pop .85s ease-in-out}
      .ge-live-countdown.live-now{font-size:clamp(2rem,9vw,4rem);color:#ffd700}
      @keyframes ge-countdown-pop{0%{opacity:0;transform:scale(.55)}25%{opacity:1;transform:scale(1.1)}100%{opacity:1;transform:scale(1)}}
      .ge-live-reaction-tools{position:absolute;right:.7rem;bottom:5.2rem;z-index:8;display:grid;gap:.4rem}
      .ge-live-heart-counter{display:grid;place-items:center;border-radius:999px;background:#000b;padding:.35rem .55rem;color:#fff;font-size:.68rem;font-weight:900}
      .ge-live-heart-burst{position:fixed;z-index:999;pointer-events:none;font-size:1.8rem;animation:ge-heart-rise 1.25s ease-out forwards;text-shadow:0 2px 8px #000}
      @keyframes ge-heart-rise{0%{opacity:0;transform:translate(-50%,0) scale(.55)}15%{opacity:1}100%{opacity:0;transform:translate(-50%,-150px) scale(1.35) rotate(18deg)}}
      .ge-live-unmute{position:absolute;left:50%;top:50%;z-index:12;transform:translate(-50%,-50%);border:1px solid #ffd70088;border-radius:999px;background:#000c;padding:.7rem 1rem;color:#fff;font-size:.78rem;font-weight:900}
      @media(max-width:640px){.ge-live-strip{border-radius:.75rem;padding:.45rem}.ge-live-options{grid-template-columns:1fr 1fr}.ge-live-options select:last-child{grid-column:1/-1}.ge-live-product{bottom:5.3rem}.ge-live-title{font-size:.62rem}.ge-live-copy strong{max-width:88px}}
    `;
  }

  function init(options) {
    const { auth, db, firestore, storage, functions, mountSelector, getUser, getProfile, getProducts, openProduct, openAuth,
      getLiveShareFriends, sendLiveShareToFriend } = options;
    if (!mountSelector || !auth || !db) return;
    if (document.getElementById(`ge-live-style-${mountSelector.replace(/\W/g, "")}`)) return;
    const style = document.createElement("style");
    style.id = `ge-live-style-${mountSelector.replace(/\W/g, "")}`;
    style.textContent = css();
    document.head.appendChild(style);

    let user = null;
    let profile = getProfile?.() || {};
    let liveUnsubscribe = null;
    let hostProfileUnsubscribe = null;
    let liveDocs = [];
    let liveExpiryTimer = 0;
    let streamId = "";
    let localStream = null;
    let outgoingStream = null;
    let liveCanvas = null;
    let liveCanvasFrame = 0;
    let streamFacing = "user";
    let hostPeers = new Map();
    let viewerPeers = new Map();
    let viewerUnsubscribe = null;
    let viewerHeartbeat = 0;
    let hostViewerCleanupTimer = 0;
    let hostHeartbeatTimer = 0;
    let activeViewerDoc = null;
    let activeViewerUnsubscribes = [];
    let currentPinnedProductId = "";
    let activeFilter = "Clean";
    let activeBackground = "None";
    let currentStreamRef = null;
    let currentStreamId = "";
    let cohostStream = null;
    let cohostUid = "";
    let cohostName = "";
    let cohostInviteUid = "";
    let matchMode = false;
    let matchStartedAt = 0;
    let matchTimer = 0;
    let offersUnsubscribe = null;
    let hostIceUnsubscribe = null;
    let liveCommentsUnsubscribe = null;
    let liveHeartsUnsubscribe = null;
    let liveGiftsUnsubscribe = null;
    let joinRequestsUnsubscribe = null;
    let ownJoinRequestUnsubscribe = null;
    let matchScore = { host: 0, cohost: 0 };
    let liveHeartScore = { host: 0, cohost: 0 };
    let liveGiftScore = { host: 0, cohost: 0 };
    let audioContext = null;
    let mixedAudioDestination = null;
    let localAudioSource = null;
    let cohostAudioSource = null;
    let activeLiveRole = "viewer";
    let activeCohostAccepted = false;
    let activeViewerStreamRef = null;
    let countdownCancelled = false;
    let countdownTimer = 0;
    let cancelCountdownWait = null;
    let liveStreamHostUid = "";
    const pendingHostIce = new Map();
    const pendingViewerIceByUser = new Map();
    const giftRequestKeys = new Map();
    const liveVendorAvatarCache = new Map();
    const liveVendorAvatarLoads = new Map();

    const mount = document.querySelector(mountSelector);
    if (!mount) return;
    liveOpeners.clear();
    liveOpeners.add(watchStream);
    mount.className = `${mount.className || ""} ge-live-strip-mount`.trim();

    function vendorCanGoLive() {
      return String(profile?.role || getUser()?.role || "") === "Vendor" &&
        (auth.currentUser?.emailVerified === true || Boolean(auth.currentUser?.phoneNumber));
    }

    function livePhotoUrl(record = {}) {
      return [
        record?.photoURL,
        record?.photoUrl,
        record?.avatarUrl,
        record?.avatar,
        record?.profilePhoto,
        record?.profilePic,
        record?.picture,
        record?.imageUrl,
        record?.image,
        record?.userAvatar,
        record?.authorAvatar,
        record?.hostAvatarUrl,
        record?.hostPhotoUrl,
        record?.hostPhoto,
        record?.vendorAvatarUrl
      ].map(value => String(value || "").trim()).find(value =>
        /^https:\/\//i.test(value)
      ) || "";
    }

    function avatarHtml(url, name, options = {}) {
      const safe = /^https:\/\//i.test(String(url || ""));
      const uid = String(options.uid || "");
      const streamId = String(options.streamId || "");
      const attributes = [
        uid ? `data-ge-live-avatar-uid="${escapeHtml(uid)}"` : "",
        streamId ? `data-ge-live-avatar-stream="${escapeHtml(streamId)}"` : ""
      ].filter(Boolean).join(" ");
      return safe
        ? `<img ${attributes} src="${escapeHtml(url)}" alt="${escapeHtml(name)} profile photo" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span data-ge-live-avatar-fallback style="display:none">${escapeHtml(String(name || "V").charAt(0).toUpperCase())}</span>`
        : `<span data-ge-live-avatar-fallback ${attributes}>${escapeHtml(String(name || "V").charAt(0).toUpperCase())}</span>`;
    }

    function liveTimestampMs(value) {
      return value?.toMillis?.() ||
        (value?.seconds ? value.seconds * 1000 : Date.parse(value || "")) ||
        0;
    }

    function renderStrip() {
      mount.innerHTML = `
        <section class="ge-live-strip" aria-label="Live marketplace streams">
          <div class="ge-live-title"><span class="ge-live-dot"></span>Live</div>
          <div class="ge-live-list">
            ${liveDocs.length ? liveDocs.map(stream => `
              <div role="button" tabindex="0" class="ge-live-item" data-ge-live-watch="${escapeHtml(stream.id)}">
                <span class="ge-live-avatar">${avatarHtml(livePhotoUrl(stream), stream.hostName, { uid: stream.hostUid || stream.hostId || stream.vendorId || stream.uid, streamId: stream.id })}</span>
                <span class="ge-live-copy"><strong>${escapeHtml(stream.hostName || "Vendor live")}</strong><span><b style="color:#f87171">LIVE</b> · ${Number(stream.viewerCount) || 0} watching</span></span>
                <button type="button" class="ge-live-join" data-ge-live-join="${escapeHtml(stream.id)}">Join Live</button>
              </div>`).join("") : `<span style="color:#94a3b8;font-size:.67rem;white-space:nowrap">No vendors are live right now.</span>`}
          </div>
          ${vendorCanGoLive() ? '<button type="button" class="ge-live-go" data-ge-live-go>Go Live</button>' : ""}
        </section>`;
      mount.querySelector("[data-ge-live-go]")?.addEventListener("click", startHost);
      mount.querySelectorAll("[data-ge-live-watch]").forEach(card => {
        card.addEventListener("click", event => {
          if (event.target.closest("[data-ge-live-join]")) return;
          watchStream(card.dataset.geLiveWatch);
        });
        card.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            watchStream(card.dataset.geLiveWatch);
          }
        });
      });
      mount.querySelectorAll("[data-ge-live-join]").forEach(button =>
        button.addEventListener("click", event => {
          event.stopPropagation();
          watchStream(button.dataset.geLiveJoin);
        }));
      hydrateLiveVendorAvatars();
    }

    function pruneEndedLiveStreams() {
      const now = Date.now();
      const active = liveDocs.filter(stream => {
        if (String(stream.status || "live") !== "live") return false;
        const heartbeatMs = liveTimestampMs(
          stream.lastHeartbeatAt || stream.startedAt || stream.createdAt
        );
        return heartbeatMs > 0 && now - heartbeatMs <= 45000;
      });
      if (active.length === liveDocs.length) return;
      liveDocs = active;
      renderStrip();
    }

    async function resolveLiveVendorAvatar(stream) {
      const uid = String(
        stream?.hostUid ||
        stream?.hostId ||
        stream?.vendorId ||
        stream?.uid ||
        ""
      );
      const embeddedUrl = livePhotoUrl(stream);
      if (!uid) return { uid, url: embeddedUrl };
      const cached = liveVendorAvatarCache.get(uid);
      if (cached && Date.now() - cached.loadedAt < 60000) return cached;
      if (liveVendorAvatarLoads.has(uid)) return liveVendorAvatarLoads.get(uid);
      const request = (async () => {
        let url = embeddedUrl;
        let record = stream || {};
        try {
          const snapshot = await db.collection("users").doc(uid).get();
          if (snapshot.exists) record = { ...record, ...snapshot.data() };
        } catch (error) {
          console.warn("Unable to load live vendor avatar profile.", error);
        }
        url = livePhotoUrl(record) || url;
        const photoPath = [
          record.profilePhotoPath,
          record.photoPath
        ].find(value =>
          typeof value === "string" &&
          /^profile-photos\/[^/]+\/[A-Za-z0-9_-]+$/.test(value) &&
          value.split("/")[1] === uid
        );
        if (photoPath && storage?.ref) {
          try { url = await storage.ref(photoPath).getDownloadURL(); }
          catch (error) {
            console.warn("Unable to resolve stored live vendor avatar.", error);
          }
        }
        const resolved = { uid, url, loadedAt: Date.now() };
        liveVendorAvatarCache.set(uid, resolved);
        return resolved;
      })();
      liveVendorAvatarLoads.set(uid, request);
      try {
        return await request;
      } finally {
        liveVendorAvatarLoads.delete(uid);
      }
    }

    function hydrateLiveVendorAvatars() {
      liveDocs.forEach(stream => {
        const streamId = String(stream.id || "");
        const uid = String(
          stream.hostUid || stream.hostId || stream.vendorId || stream.uid || ""
        );
        resolveLiveVendorAvatar(stream).then(({ url }) => {
          if (!url || !streamId) return;
          mount.querySelectorAll(
            `[data-ge-live-avatar-stream="${CSS.escape(streamId)}"]`
          ).forEach(target => {
            const avatar = target.closest(".ge-live-avatar") || target;
            let image = avatar.querySelector("img");
            let fallback = avatar.querySelector("[data-ge-live-avatar-fallback]");
            if (!image) {
              image = document.createElement("img");
              image.alt = `${stream.hostName || "Vendor"} profile photo`;
              image.style.cssText =
                "width:100%;height:100%;object-fit:cover;border-radius:50%;display:block";
              avatar.prepend(image);
            }
            image.onload = () => {
              image.style.display = "block";
              if (fallback) fallback.style.display = "none";
            };
            image.onerror = () => {
              image.style.display = "none";
              if (fallback) fallback.style.display = "grid";
            };
            image.src = url;
          });
        }).catch(error =>
          console.warn("Unable to render live vendor avatar.", error)
        );
      });
    }

    async function endPreviousHostStreams() {
      if (!user?.uid) return;
      const [byHostId, byHostUid] = await Promise.all([
        db.collection("liveStreams")
        .where("hostId", "==", user.uid)
        .where("status", "==", "live")
          .get(),
        db.collection("liveStreams")
          .where("hostUid", "==", user.uid)
          .where("status", "==", "live")
          .get()
      ]);
      const staleDocs = new Map();
      [...byHostId.docs, ...byHostUid.docs].forEach(doc => staleDocs.set(doc.id, doc));
      await Promise.all([...staleDocs.values()].map(doc =>
        doc.ref.update({
          status: "ended",
          lastHeartbeatAt: firestore.FieldValue.serverTimestamp(),
          endedAt: firestore.FieldValue.serverTimestamp(),
          updatedAt: firestore.FieldValue.serverTimestamp()
        }).catch(error => console.warn("Could not end an older live stream.", error))
      ));
    }

    function closeLayer(id) {
      const node = document.getElementById(id);
      if (node) node.remove();
    }

    function profilePhoto() {
      return livePhotoUrl(profile) || livePhotoUrl(user);
    }

    async function acquireCamera() {
      const next = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: streamFacing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: { echoCancellation: true, noiseSuppression: true }
      });
      if (localStream) localStream.getTracks().forEach(track => track.stop());
      localStream = next;
      return next;
    }

    async function createOutgoingStream(video) {
      if (!HTMLCanvasElement.prototype.captureStream || !localStream) {
        outgoingStream = localStream;
        return;
      }
      if (liveCanvasFrame) cancelAnimationFrame(liveCanvasFrame);
      liveCanvasFrame = 0;
      outgoingStream?.getVideoTracks().forEach(track => track.stop());
      liveCanvas = document.createElement("canvas");
      liveCanvas.width = 960;
      liveCanvas.height = 960;
      const context = liveCanvas.getContext("2d");
      const draw = () => {
        if (!localStream || !liveCanvas || !context) return;
        context.clearRect(0, 0, liveCanvas.width, liveCanvas.height);
        const filters = {
          Clean: "none",
          "Warm Gold": "sepia(18%) saturate(120%) contrast(104%)",
          "Cool Studio": "saturate(110%) contrast(108%) hue-rotate(8deg)",
          Vivid: "saturate(155%) contrast(112%)",
          "B&W": "grayscale(100%) contrast(112%)"
        };
        context.filter = filters[activeFilter] || "none";
        if (matchMode && drawCoHostVideo(context, liveCanvas.width / 2, liveCanvas.width / 2, liveCanvas.height)) {
          const ratio = Math.max(
            (liveCanvas.width / 2) / Math.max(1, video.videoWidth),
            liveCanvas.height / Math.max(1, video.videoHeight)
          );
          const width = video.videoWidth * ratio;
          const height = video.videoHeight * ratio;
          context.drawImage(
            video,
            (liveCanvas.width / 2 - width) / 2,
            (liveCanvas.height - height) / 2,
            width,
            height
          );
          context.strokeStyle = "rgba(255,215,0,.85)";
          context.lineWidth = 4;
          context.beginPath();
          context.moveTo(liveCanvas.width / 2, 0);
          context.lineTo(liveCanvas.width / 2, liveCanvas.height);
          context.stroke();
        } else {
          const ratio = Math.max(
            liveCanvas.width / Math.max(1, video.videoWidth),
            liveCanvas.height / Math.max(1, video.videoHeight)
          );
          const width = video.videoWidth * ratio;
          const height = video.videoHeight * ratio;
          context.drawImage(
            video,
            (liveCanvas.width - width) / 2,
            (liveCanvas.height - height) / 2,
            width,
            height
          );
        }
        context.filter = "none";
        if (activeBackground === "Studio Blur") {
          context.fillStyle = "rgba(2,4,10,.12)";
          context.fillRect(0, 0, liveCanvas.width, liveCanvas.height);
        }
        if (activeBackground === "Golden Eagle Backdrop") {
          const gradient = context.createLinearGradient(0, 0, liveCanvas.width, liveCanvas.height);
          gradient.addColorStop(0, "rgba(255,215,0,.16)");
          gradient.addColorStop(1, "rgba(5,150,105,.15)");
          context.fillStyle = gradient;
          context.fillRect(0, 0, liveCanvas.width, liveCanvas.height);
        }
        liveCanvasFrame = requestAnimationFrame(draw);
      };
      draw();
      const captured = liveCanvas.captureStream(24);
      await setupAudioMixer();
      if (mixedAudioDestination) captured.addTrack(mixedAudioDestination.stream.getAudioTracks()[0]);
      outgoingStream = captured;
    }

    async function setupAudioMixer() {
      if (!localStream?.getAudioTracks().length) return;
      if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        mixedAudioDestination = audioContext.createMediaStreamDestination();
      }
      if (audioContext.state === "suspended") await audioContext.resume().catch(() => {});
      try { localAudioSource?.disconnect(); } catch (error) {}
      localAudioSource = audioContext.createMediaStreamSource(localStream);
      localAudioSource.connect(mixedAudioDestination);
    }

    async function connectCohostAudio() {
      if (!audioContext || !mixedAudioDestination || !cohostStream?.getAudioTracks().length) return;
      try { cohostAudioSource?.disconnect(); } catch (error) {}
      cohostAudioSource = audioContext.createMediaStreamSource(cohostStream);
      cohostAudioSource.connect(mixedAudioDestination);
      cohostAudioSource.connect(audioContext.destination);
    }

    function drawCoHostVideo(context, x, width, height) {
      const video = document.getElementById("geLiveCohostVideo");
      if (!video?.srcObject || !video.videoWidth) return false;
      context.drawImage(video, x, 0, width, height);
      return true;
    }

    function bindHostStage(video) {
      video.srcObject = localStream;
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.play().catch(() => {});
    }

    function hostControlsHtml() {
      const products = (getProducts?.() || []).filter(product =>
        product.ownerUid === user?.uid && Number(product.stock) > 0 && !product.showcase
      );
      return `
        <div class="ge-live-studio" id="geLiveStudio" role="dialog" aria-modal="true" aria-label="Vendor live studio">
          <div class="ge-live-stage" id="geLiveStage">
            <video id="geLiveHostVideo"></video><video id="geLiveCohostVideo" class="ge-live-cohost-video" autoplay playsinline></video><div class="ge-live-backdrop"></div><div class="ge-live-countdown" data-ge-live-countdown></div>
            <div class="ge-live-camera-off" id="geLiveCameraOff"><span>${avatarHtml(profilePhoto(), profile?.name || user?.displayName || "V")}</span></div>
            <div class="ge-live-top"><div style="display:flex;gap:.45rem;align-items:center"><span class="ge-live-top-badge" data-ge-live-status-badge><i class="fa-solid fa-circle"></i> PREVIEW</span><span class="ge-live-viewers" data-ge-live-count>0 watching</span></div><div style="display:flex;gap:.4rem"><button type="button" class="ge-live-share" data-ge-share-live aria-label="Share live stream">Share</button><button type="button" class="ge-live-end" data-ge-live-end>Cancel</button></div></div>
            <div class="ge-live-chat" style="bottom:.7rem"><div class="ge-live-comments" data-ge-live-comments></div></div>
            <div class="ge-live-reaction-tools" style="bottom:.7rem"><span class="ge-live-heart-counter" data-ge-live-hearts>❤️ 0</span></div>
            <div class="ge-live-request-panel" data-ge-live-request-panel>
              <div class="ge-live-request-panel-head"><strong style="font-size:.72rem;color:#ffd700">Join Live Requests</strong><button type="button" data-ge-close-requests style="border:0;background:transparent;color:#fff">×</button></div>
              <div data-ge-live-request-list></div>
            </div>
            <div id="geLivePinnedProduct"></div>
          </div>
          <div class="ge-live-controls">
            <div class="ge-live-control-row">
              <button class="ge-live-control" type="button" data-ge-control="camera" aria-label="Switch camera"><div><i class="fa-solid fa-camera-rotate"></i><span>Flip</span></div></button>
              <button class="ge-live-control active" type="button" data-ge-control="mic" aria-pressed="true" aria-label="Mute microphone"><div><i class="fa-solid fa-microphone"></i><span>Mic</span></div></button>
              <button class="ge-live-control active" type="button" data-ge-control="video" aria-pressed="true" aria-label="Turn camera off"><div><i class="fa-solid fa-video"></i><span>Camera</span></div></button>
              <button class="ge-live-control" type="button" data-ge-control="match" aria-label="Open live requests" style="position:relative"><div><i class="fa-solid fa-user-plus"></i><span>Requests</span></div><b class="ge-live-request-count" data-ge-live-request-count>0</b></button>
            </div>
            <div class="ge-live-options">
              <select data-ge-filter aria-label="Live filter">${["Clean", "Warm Gold", "Cool Studio", "Vivid", "B&W"].map(value => `<option>${value}</option>`).join("")}</select>
              <select data-ge-background aria-label="Background mode">${["None", "Studio Blur", "Golden Eagle Backdrop"].map(value => `<option>${value}</option>`).join("")}</select>
              <select data-ge-product aria-label="Pin product"><option value="">Pin a product…</option>${products.map(product => `<option value="${escapeHtml(product.id)}">${escapeHtml(product.title)}</option>`).join("")}</select>
            </div>
            <div class="ge-live-status" data-ge-live-status>Starting secure live preview…</div>
          </div>
        </div>`;
    }

    async function replaceOutgoingMedia() {
      for (const peer of hostPeers.values()) {
        for (const sender of peer.getSenders()) {
          const replacement = sender.track?.kind === "audio"
            ? outgoingStream?.getAudioTracks()[0]
            : outgoingStream?.getVideoTracks()[0];
          if (replacement) await sender.replaceTrack(replacement);
        }
      }
    }

    async function startHost() {
      if (!vendorCanGoLive() || !user) {
        if (!user) openAuth?.();
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
        alert("Live video is not supported in this browser. Try a current Chrome or Safari.");
        return;
      }
      if (document.getElementById("geLiveStudio")) return;
      liveStreamHostUid = user.uid;
      document.body.insertAdjacentHTML("beforeend", hostControlsHtml());
      const studio = document.getElementById("geLiveStudio");
      const status = studio.querySelector("[data-ge-live-status]");
      const stage = document.getElementById("geLiveStage");
      studio.querySelector("[data-ge-live-end]").onclick = () => endHost(false);
      try {
        countdownCancelled = false;
        await acquireCamera();
        const hostVideo = document.getElementById("geLiveHostVideo");
        bindHostStage(hostVideo);
        await hostVideo.play().catch(() => {});
        await createOutgoingStream(hostVideo);
        await runHostCountdown(studio);
        if (countdownCancelled || !localStream) return;
        await endPreviousHostStreams();
        streamId = `live_${crypto.randomUUID().replace(/-/g, "").slice(0, 32)}`;
        const streamRef = db.collection("liveStreams").doc(streamId);
        currentStreamRef = streamRef;
        currentStreamId = streamId;
        await streamRef.set({
          streamId,
          hostUid: user.uid,
          hostId: user.uid,
          hostName: profile?.name || user.displayName || user.email?.split("@")[0] || "Vendor",
          hostAvatarUrl: profilePhoto(),
          status: "live",
          viewerCount: 0,
          pinnedProduct: null,
          cohostUid: "",
          cohostName: "",
          cohostAvatarUrl: "",
          cohostInviteUid: "",
          matchMode: "off",
          matchStartedAt: null,
          heartCount: 0,
          startedAt: firestore.FieldValue.serverTimestamp(),
          lastHeartbeatAt: firestore.FieldValue.serverTimestamp(),
          updatedAt: firestore.FieldValue.serverTimestamp()
        });
        status.textContent = "Live now — buyers can join from the Live bar.";
        studio.querySelector("[data-ge-live-status-badge]").innerHTML =
          '<i class="fa-solid fa-circle"></i> LIVE NOW';
        studio.querySelector("[data-ge-live-end]").textContent = "End Live";
        subscribeHostViewers(streamRef);
        subscribeLiveInteractions(streamRef, true);
        subscribeHostJoinRequests(streamRef);
        bindHostControls(studio, streamRef);
        startHostHeartbeat(streamRef);
      } catch (error) {
        if (error?.name === "AbortError" || countdownCancelled) {
          await endHost(false);
          return;
        }
        console.error("Live studio could not start.", error);
        status.textContent = `${error?.message || "Camera or microphone access failed."} You can end the preview and try again.`;
        const endButton = studio.querySelector("[data-ge-live-end]");
        if (endButton) endButton.textContent = "Close Preview";
      }
    }

    async function runHostCountdown(studio) {
      const overlay = studio.querySelector("[data-ge-live-countdown]");
      const status = studio.querySelector("[data-ge-live-status]");
      overlay.classList.add("visible");
      for (const value of ["3", "2", "1"]) {
        if (countdownCancelled) {
          overlay.classList.remove("visible");
          throw new DOMException("Countdown cancelled.", "AbortError");
        }
        overlay.textContent = value;
        overlay.classList.remove("visible");
        void overlay.offsetWidth;
        overlay.classList.add("visible");
        await new Promise((resolve, reject) => {
          cancelCountdownWait = () =>
            reject(new DOMException("Countdown cancelled.", "AbortError"));
          countdownTimer = window.setTimeout(() => {
            countdownTimer = 0;
            cancelCountdownWait = null;
            countdownCancelled
              ? reject(new DOMException("Countdown cancelled.", "AbortError"))
              : resolve();
          }, 1000);
        });
      }
      overlay.textContent = "LIVE NOW";
      overlay.classList.add("live-now");
      status.textContent = "LIVE NOW";
      setTimeout(() => overlay.classList.remove("visible"), 1200);
    }

    function subscribeHostViewers(streamRef) {
      viewerUnsubscribe?.();
      offersUnsubscribe?.();
      hostIceUnsubscribe?.();
      viewerUnsubscribe = streamRef.collection("viewers").onSnapshot(async snapshot => {
        const now = Date.now();
        const visible = snapshot.docs.filter(doc => {
          const data = doc.data();
          const active = data.activeAt?.toMillis?.() || Date.parse(data.activeAt || "") || 0;
          return data.active !== false && (!active || now - active < 45000);
        });
        window.clearInterval(hostViewerCleanupTimer);
        hostViewerCleanupTimer = window.setInterval(() => {
          streamRef.collection("viewers").get().then(snapshot => {
            const now = Date.now();
            const activeDocs = snapshot.docs.filter(doc => {
              const data = doc.data();
              const activeAt = data.activeAt?.toMillis?.() ||
                Date.parse(data.activeAt || "") || 0;
              return data.active !== false && activeAt && now - activeAt < 45000;
            });
            streamRef.update({
              viewerCount: activeDocs.length,
              updatedAt: firestore.FieldValue.serverTimestamp()
            }).catch(() => {});
            snapshot.docs.forEach(doc => {
              const data = doc.data();
              const activeAt = data.activeAt?.toMillis?.() ||
                Date.parse(data.activeAt || "") || 0;
              if (data.active === false || (activeAt && now - activeAt >= 45000)) {
                doc.ref.delete().catch(() => {});
              }
            });
          }).catch(() => {});
        }, 15000);
        streamRef.update({
          viewerCount: visible.length,
          updatedAt: firestore.FieldValue.serverTimestamp()
        }).catch(() => {});
        const count = document.querySelector("#geLiveStudio [data-ge-live-count]");
        if (count) count.textContent = `${visible.length} watching`;
        const cohostDoc = snapshot.docs.find(doc =>
          doc.data().active !== false && doc.data().role === "cohost"
        );
        if (!cohostDoc && cohostUid) {
          const departingUid = cohostUid;
          hostPeers.get(departingUid)?.close();
          hostPeers.delete(departingUid);
          cohostUid = "";
          cohostName = "";
          cohostStream = null;
          matchMode = false;
          matchStartedAt = 0;
          document.getElementById("geLiveStage")?.classList.remove("match-mode");
          updateMatchUi();
          document.getElementById("geLiveMatchBar")?.remove();
          const cohostVideo = document.getElementById("geLiveCohostVideo");
          if (cohostVideo) cohostVideo.srcObject = null;
          streamRef.update({
            cohostUid: "",
            cohostName: "",
            cohostAvatarUrl: "",
            cohostInviteUid: "",
            matchMode: "off",
            matchStartedAt: null,
            updatedAt: firestore.FieldValue.serverTimestamp()
          }).catch(() => {});
        }
      });
      offersUnsubscribe = streamRef.collection("offers").onSnapshot(async snapshot => {
        for (const doc of snapshot.docs) {
          const data = doc.data();
          let peer = hostPeers.get(doc.id);
          const offerSdp = String(data.offer?.sdp || "");
          if (peer && peer.__offerSdp && peer.__offerSdp !== offerSdp) {
            peer.close();
            hostPeers.delete(doc.id);
            pendingHostIce.delete(doc.id);
            peer = null;
          }
          if (!peer) {
            peer = new RTCPeerConnection(rtcConfig);
            peer.__offerSdp = offerSdp;
            peer.__role = data.role || "viewer";
            outgoingStream?.getTracks().forEach(track => peer.addTrack(track, outgoingStream));
            peer.onicecandidate = event => {
              if (!event.candidate) return;
              streamRef.collection("iceCandidates").add({
                fromUid: user.uid,
                toUid: data.peerUid,
                candidate: event.candidate.toJSON(),
                createdAt: firestore.FieldValue.serverTimestamp()
              }).catch(() => {});
            };
            peer.ontrack = event => {
              if (peer.__role !== "cohost") return;
              cohostStream = event.streams[0];
              const video = document.getElementById("geLiveCohostVideo");
              if (video) {
                video.srcObject = cohostStream;
                video.play().catch(() => {});
              }
              cohostUid = data.peerUid;
              cohostName = data.peerName || "Co-Host";
              matchMode = true;
              document.getElementById("geLiveStage")?.classList.add("match-mode");
              connectCohostAudio();
              startMatchUi();
              streamRef.update({
                cohostUid,
                cohostName,
                cohostAvatarUrl: data.peerAvatarUrl || "",
                cohostInviteUid: "",
                matchMode: "live",
                matchStartedAt: firestore.FieldValue.serverTimestamp(),
                updatedAt: firestore.FieldValue.serverTimestamp()
              }).catch(() => {});
            };
            peer.onconnectionstatechange = () => {
              if (peer.connectionState === "failed") {
                peer.close();
                hostPeers.delete(doc.id);
                pendingHostIce.delete(data.peerUid);
              } else if (peer.connectionState === "closed") {
                peer.close();
                hostPeers.delete(doc.id);
              }
            };
            hostPeers.set(doc.id, peer);
            try {
              await peer.setRemoteDescription(data.offer);
              const answer = await peer.createAnswer();
              await peer.setLocalDescription(answer);
              await streamRef.collection("answers").doc(data.peerUid).set({
                peerUid: data.peerUid,
                hostUid: user.uid,
                answer,
                createdAt: firestore.FieldValue.serverTimestamp()
              });
            } catch (error) {
              console.warn("Could not connect a live viewer.", error);
            }
          }
          const pending = pendingHostIce.get(data.peerUid) || [];
          if (peer.currentRemoteDescription) {
            for (const candidate of pending.splice(0)) {
              try { await peer.addIceCandidate(candidate); }
              catch (error) { pending.push(candidate); }
            }
          }
          pendingHostIce.set(data.peerUid, pending);
        }
        for (const [viewerId, peer] of hostPeers) {
          if (!snapshot.docs.some(doc => doc.id === viewerId)) {
            peer.close();
            hostPeers.delete(viewerId);
          }
        }
      });
      hostIceUnsubscribe = streamRef.collection("iceCandidates")
        .where("toUid", "==", user.uid)
        .onSnapshot(snapshot => {
          snapshot.docChanges().forEach(async change => {
            if (change.type !== "added") return;
            const data = change.doc.data();
            const peer = hostPeers.get(data.fromUid);
            if (!data.candidate) return;
            if (!peer?.currentRemoteDescription) {
              pendingHostIce.set(data.fromUid, [
                ...(pendingHostIce.get(data.fromUid) || []),
                data.candidate
              ]);
              return;
            }
            peer.addIceCandidate(data.candidate).catch(() => {
              pendingHostIce.set(data.fromUid, [
                ...(pendingHostIce.get(data.fromUid) || []),
                data.candidate
              ]);
            });
          });
        });
    }

    function viewerAvatar() {
        return String(profile?.photoURL || profile?.avatarUrl ||
          profile?.profilePicture || user?.photoURL || "");
    }

    async function toggleOwnJoinRequest(streamRef) {
        if (!user || !streamRef) return;
        const ref = streamRef.collection("joinRequests").doc(user.uid);
        const snapshot = await ref.get();
        if (snapshot.exists && snapshot.data().status === "pending") {
          await ref.delete();
          return;
        }
        if (snapshot.exists) await ref.delete();
        await ref.set({
          uid: user.uid,
          name: viewerProfileName(),
          avatar: viewerAvatar(),
          status: "pending",
          createdAt: firestore.FieldValue.serverTimestamp()
        });
    }

    function subscribeOwnJoinRequest(streamRef, button) {
        ownJoinRequestUnsubscribe?.();
        if (!user || !button) return;
        let acceptedHandled = false;
        ownJoinRequestUnsubscribe = streamRef.collection("joinRequests")
          .doc(user.uid).onSnapshot(async snapshot => {
            const request = snapshot.data();
            const pending = snapshot.exists && request?.status === "pending";
            const declined = snapshot.exists && request?.status === "declined";
            button.textContent = pending ? "Requested..." :
              declined ? "Declined — Retry" : "Request Live";
            button.classList.toggle("active", pending);
            if (!snapshot.exists) return;
            if (snapshot.exists && request?.status === "accepted" &&
                activeLiveRole !== "cohost" && !acceptedHandled) {
              acceptedHandled = true;
              const join = window.confirm(
                "The host accepted your request. Join the live discussion now?"
              );
              if (!join) {
                await streamRef.collection("joinRequests").doc(user.uid).delete().catch(() => {});
                return;
              }
              const streamId = streamRef.id;
              closeViewer();
              setTimeout(() => watchStream(streamId, true, true), 250);
            }
          }, error => console.warn("Your live request could not load.", error));
    }

    function formatMatchTime(milliseconds) {
      const seconds = Math.max(0, Math.floor(milliseconds / 1000));
      return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    }

    function updateMatchUi() {
      const stage = document.getElementById("geLiveStage") || document.getElementById("geLiveViewerStage");
      if (!stage) return;
      let bar = stage.querySelector("#geLiveMatchBar");
      if (!matchMode) {
        bar?.remove();
        stage.classList.remove("match-mode");
        const matchButton = document.querySelector('#geLiveStudio [data-ge-control="match"]');
        if (matchButton) {
          matchButton.classList.remove("active");
          matchButton.innerHTML =
            '<div><i class="fa-solid fa-user-plus"></i><span>Match</span></div>';
        }
        window.clearInterval(matchTimer);
        matchTimer = 0;
        return;
      }
      stage.classList.add("match-mode");
      if (!bar) {
        bar = document.createElement("div");
        bar.id = "geLiveMatchBar";
        bar.className = "ge-live-match-bar";
        stage.appendChild(bar);
      }
      const elapsed = formatMatchTime(Date.now() - matchStartedAt);
      bar.innerHTML = `<span>${escapeHtml(profile?.name || user?.displayName || "Host")} <b class="ge-live-match-score">${matchScore.host}</b></span><span>${elapsed}</span><span><b class="ge-live-match-score">${matchScore.cohost}</b> ${escapeHtml(cohostName || "Co-Host")}</span>`;
    }

    function startMatchUi() {
      if (!matchStartedAt) matchStartedAt = Date.now();
      matchMode = true;
      const matchButton = document.querySelector('#geLiveStudio [data-ge-control="match"]');
      if (matchButton) {
        matchButton.classList.add("active");
        matchButton.innerHTML =
          '<div><i class="fa-solid fa-user-xmark"></i><span>Remove Co-Host</span></div>';
      }
      updateMatchUi();
      window.clearInterval(matchTimer);
      matchTimer = window.setInterval(updateMatchUi, 1000);
    }

    function spawnHeartBurst(x, y, emoji = "❤️") {
      const heart = document.createElement("span");
      heart.className = "ge-live-heart-burst";
      heart.textContent = emoji;
      heart.style.left = `${x}px`;
      heart.style.top = `${y}px`;
      document.body.appendChild(heart);
      setTimeout(() => heart.remove(), 1300);
    }

    function subscribeLiveInteractions(streamRef, hostView = false) {
      liveCommentsUnsubscribe?.();
      liveHeartsUnsubscribe?.();
      liveGiftsUnsubscribe?.();
      liveCommentsUnsubscribe = streamRef.collection("comments")
        .orderBy("createdAt", "asc").limitToLast(30)
        .onSnapshot(snapshot => {
          const target = document.querySelector("#geLiveStudio [data-ge-live-comments],#geLiveViewer [data-ge-live-comments]");
          if (!target) return;
          target.innerHTML = snapshot.docs.map(doc => {
            const comment = doc.data();
            const giftClass = comment.gift ? ' style="border:1px solid #ffd70066;background:linear-gradient(90deg,#7c4a03cc,#111827dd);color:#fff2b8"' : '';
            return `<div class="ge-live-comment"${giftClass}><strong>${escapeHtml(comment.authorName || "Viewer")}:</strong> ${escapeHtml(comment.text || "")}</div>`;
          }).join("");
          target.scrollTop = target.scrollHeight;
        });
      liveHeartsUnsubscribe = streamRef.collection("hearts")
        .orderBy("createdAt", "desc")
        .onSnapshot(snapshot => {
          let hostScore = 0;
          let cohostScore = 0;
          snapshot.docs.forEach(doc => {
            const heart = doc.data();
            const points = Number(heart.points) === 10 ? 10 : 1;
            if (Number(heart.points) !== 1) return;
            if (heart.targetRole === "cohost") cohostScore += points;
            else hostScore += points;
          });
          liveHeartScore = { host: hostScore, cohost: cohostScore };
          matchScore = {
            host: liveHeartScore.host + liveGiftScore.host,
            cohost: liveHeartScore.cohost + liveGiftScore.cohost
          };
          document.querySelectorAll("[data-ge-live-hearts]").forEach(node => {
            node.textContent =
              `❤️ ${hostScore + cohostScore + liveGiftScore.host + liveGiftScore.cohost}`;
          });
          if (matchMode) updateMatchUi();
        });
      liveGiftsUnsubscribe = streamRef.collection("gifts")
        .orderBy("createdAt", "desc")
        .onSnapshot(snapshot => {
          let hostScore = 0;
          let cohostScore = 0;
          snapshot.docs.forEach(doc => {
            const gift = doc.data();
            const points = Number(gift.points) > 0 ? Number(gift.points) : 0;
            if (gift.targetRole === "cohost") cohostScore += points;
            else hostScore += points;
          });
          liveGiftScore = { host: hostScore, cohost: cohostScore };
          matchScore = {
            host: liveHeartScore.host + liveGiftScore.host,
            cohost: liveHeartScore.cohost + liveGiftScore.cohost
          };
          const newest = snapshot.docChanges().find(change => change.type === "added")?.doc.data();
          if (newest?.gift?.emoji) {
            spawnLiveGiftToast(
              newest.gift.emoji,
              `${newest.senderName || "Viewer"} sent ${newest.gift.name || "a gift"}!`
            );
          }
          document.querySelectorAll("[data-ge-live-hearts]").forEach(node =>
            node.textContent =
              `❤️ ${hostScore + cohostScore + liveHeartScore.host + liveHeartScore.cohost}`);
          if (matchMode) updateMatchUi();
        });
    }

    async function sendLiveComment(streamRef, input) {
      const text = input.value.trim();
      if (!user || !text) return;
      input.disabled = true;
      try {
        await streamRef.collection("comments").add({
          authorUid: user.uid,
          authorName: viewerProfileName(),
          text: text.slice(0, 300),
          createdAt: firestore.FieldValue.serverTimestamp()
        });
        input.value = "";
      } catch (error) {
        console.warn("Live comment could not be sent.", error);
      } finally {
        input.disabled = false;
        input.focus();
      }
    }

    async function sendLiveHeart(streamRef, targetRole = "host", points = 1, x = innerWidth / 2, y = innerHeight / 2) {
      if (!user || !streamRef) return;
      spawnHeartBurst(x, y, points === 10 ? "🎁" : "❤️");
      try {
        await streamRef.collection("hearts").add({
          viewerUid: user.uid,
          targetRole: targetRole === "cohost" ? "cohost" : "host",
          targetUid: targetRole === "cohost" ? cohostUid : liveStreamHostUid,
          points: points === 10 ? 10 : 1,
          createdAt: firestore.FieldValue.serverTimestamp()
        });
      } catch (error) {
        console.warn("Live heart could not be sent.", error);
      }
    }

    async function sendGoldenLiveGift(streamRef, giftId, targetRole = "host") {
      if (!user || !streamRef || !functions) return;
      const retryKey = `${streamRef.id}:${giftId}:${targetRole}`;
      const requestId = giftRequestKeys.get(retryKey) ||
        `gift_${crypto.randomUUID().replace(/-/g, "")}`;
      giftRequestKeys.set(retryKey, requestId);
      const options = document.querySelectorAll("[data-ge-send-gift]");
      options.forEach(button => { button.disabled = true; });
      try {
        const result = await functions.httpsCallable("sendLiveGift")({
          streamId: streamRef.id,
          giftId,
          targetRole,
          requestId
        });
        giftRequestKeys.delete(retryKey);
        const gift = result.data?.gift || {};
        spawnLiveGiftToast(
          gift.emoji || "🎁",
          `${viewerProfileName()} sent ${gift.name || "a gift"}!`
        );
        const rawRemaining = result.data?.senderCoinsRemaining;
        const remaining = Number(rawRemaining);
        if (rawRemaining !== null && rawRemaining !== undefined &&
            Number.isFinite(remaining)) {
          document.querySelectorAll("[data-chat-coin-balance],[data-wallet-coin-balance]")
            .forEach(node => { node.textContent = remaining.toLocaleString(); });
        }
        document.querySelector("[data-ge-live-gift-tray]")?.classList.remove("open");
      } catch (error) {
        console.warn("Live gift could not be sent.", error);
        alert(error?.message || "The gift could not be sent.");
      } finally {
        options.forEach(button => { button.disabled = false; });
      }
    }

    function spawnLiveGiftToast(emoji, text) {
      document.querySelector(".ge-live-gift-toast")?.remove();
      const toast = document.createElement("div");
      toast.className = "ge-live-gift-toast";
      toast.innerHTML = `<span>${escapeHtml(emoji)}</span><strong>${escapeHtml(text)}</strong>`;
      document.body.appendChild(toast);
      setTimeout(() => toast.remove(), 2500);
    }

    function bindViewerInteractions(viewer, streamRef) {
      const stage = viewer.querySelector("#geLiveViewerStage");
      const form = viewer.querySelector("[data-ge-live-comment-form]");
      form.onsubmit = event => {
        event.preventDefault();
        sendLiveComment(streamRef, form.querySelector("input"));
      };
      const heartButton = viewer.querySelector("[data-ge-live-heart]");
      const giftButton = viewer.querySelector("[data-ge-live-gift]");
      heartButton.onclick = event => sendLiveHeart(
        streamRef,
        matchMode && cohostUid && event.clientX > innerWidth / 2 ? "cohost" : "host",
        1,
        event.clientX || innerWidth / 2,
        event.clientY || innerHeight / 2
      );
      const tray = viewer.querySelector("[data-ge-live-gift-tray]");
      const requestButton = viewer.querySelector("[data-ge-live-request]");
      subscribeOwnJoinRequest(streamRef, requestButton);
      requestButton.onclick = () => toggleOwnJoinRequest(streamRef);
      giftButton.onclick = () => tray.classList.toggle("open");
      tray.querySelector("[data-ge-close-gift-tray]").onclick = () =>
        tray.classList.remove("open");
      tray.querySelectorAll("[data-ge-send-gift]").forEach(button => {
        button.onclick = () => sendGoldenLiveGift(
          streamRef,
          button.dataset.geSendGift,
          matchMode && cohostUid && lastTapX > innerWidth / 2 ? "cohost" : "host"
        );
      });
      let lastTap = 0;
      let lastX = 0;
      let lastY = 0;
      let lastTapX = innerWidth / 2;
      stage.addEventListener("dblclick", event => {
        if (event.target.closest("button,input,form")) return;
        const targetRole = matchMode && cohostUid && event.clientX > innerWidth / 2
          ? "cohost" : "host";
        sendLiveHeart(streamRef, targetRole, 1, event.clientX, event.clientY);
        sendLiveHeart(streamRef, targetRole, 1, event.clientX + 18, event.clientY - 8);
      });
      stage.addEventListener("pointerup", event => {
        if (event.pointerType === "mouse" || event.target.closest("button,input,form")) return;
        const now = Date.now();
        const distance = Math.hypot(event.clientX - lastX, event.clientY - lastY);
        lastTapX = event.clientX;
        if (now - lastTap < 340 && distance < 80) {
          const targetRole = matchMode && cohostUid && event.clientX > innerWidth / 2
            ? "cohost" : "host";
          sendLiveHeart(streamRef, targetRole, 1, event.clientX, event.clientY);
          sendLiveHeart(streamRef, targetRole, 1, event.clientX + 18, event.clientY - 8);
          lastTap = 0;
        } else {
          lastTap = now;
          lastX = event.clientX;
          lastY = event.clientY;
        }
      });
    }

    function bindHostControls(studio, streamRef) {
      const stage = studio.querySelector("#geLiveStage");
      const cameraOff = studio.querySelector("#geLiveCameraOff");
      const micButton = studio.querySelector('[data-ge-control="mic"]');
      const videoButton = studio.querySelector('[data-ge-control="video"]');
      studio.querySelector('[data-ge-control="camera"]').onclick = async () => {
        const button = studio.querySelector('[data-ge-control="camera"]');
        button.disabled = true;
        try {
          streamFacing = streamFacing === "user" ? "environment" : "user";
          const oldAudioEnabled = localStream?.getAudioTracks()[0]?.enabled !== false;
          const oldVideoEnabled = localStream?.getVideoTracks()[0]?.enabled !== false;
          await acquireCamera();
          localStream.getAudioTracks()[0] && (localStream.getAudioTracks()[0].enabled = oldAudioEnabled);
          localStream.getVideoTracks()[0] && (localStream.getVideoTracks()[0].enabled = oldVideoEnabled);
          bindHostStage(studio.querySelector("#geLiveHostVideo"));
          await createOutgoingStream(studio.querySelector("#geLiveHostVideo"));
          await replaceOutgoingMedia();
        } catch (error) {
          alert(error?.message || "The other camera is unavailable.");
        } finally {
          button.disabled = false;
        }
      };
      micButton.onclick = () => {
        const track = localStream?.getAudioTracks()[0];
        if (!track) return;
        track.enabled = !track.enabled;
        micButton.classList.toggle("active", track.enabled);
        micButton.setAttribute("aria-pressed", String(track.enabled));
        micButton.innerHTML = `<div><i class="fa-solid fa-microphone${track.enabled ? "" : "-slash"}"></i><span>${track.enabled ? "Mic" : "Muted"}</span></div>`;
      };
      videoButton.onclick = () => {
        const track = localStream?.getVideoTracks()[0];
        if (!track) return;
        track.enabled = !track.enabled;
        videoButton.classList.toggle("active", track.enabled);
        videoButton.setAttribute("aria-pressed", String(track.enabled));
        cameraOff.classList.toggle("visible", !track.enabled);
        videoButton.innerHTML = `<div><i class="fa-solid fa-video${track.enabled ? "" : "-slash"}"></i><span>${track.enabled ? "Camera" : "Off"}</span></div>`;
      };
      studio.querySelector('[data-ge-control="match"]').onclick = async () => {
        if (matchMode && cohostUid) {
          await removeCoHost(streamRef);
          return;
        }
        studio.querySelector("[data-ge-live-request-panel]").classList.toggle("open");
      };
      studio.querySelector("[data-ge-close-requests]").onclick = () =>
        studio.querySelector("[data-ge-live-request-panel]").classList.remove("open");
      studio.querySelector("[data-ge-filter]").onchange = event => {
        activeFilter = event.target.value;
        stage.classList.remove("filter-warm", "filter-cool", "filter-vivid", "filter-bw");
        const className = {
          "Warm Gold": "filter-warm",
          "Cool Studio": "filter-cool",
          "Vivid": "filter-vivid",
          "B&W": "filter-bw"
        }[activeFilter];
        if (className) stage.classList.add(className);
      };
      studio.querySelector("[data-ge-background]").onchange = event => {
        activeBackground = event.target.value;
        stage.classList.remove("bg-blur", "bg-golden");
        if (event.target.value === "Studio Blur") stage.classList.add("bg-blur");
        if (event.target.value === "Golden Eagle Backdrop") stage.classList.add("bg-golden");
      };
      studio.querySelector("[data-ge-product]").onchange = event => {
        const product = (getProducts?.() || []).find(item =>
          item.id === event.target.value && item.ownerUid === user.uid
        );
        currentPinnedProductId = product?.id || "";
        const pinned = product ? {
          id: product.id,
          title: product.title || "Product",
          price: Number(product.price) || 0,
          imageUrl: product.imageUrl || product.imageUrls?.[0] || ""
        } : null;
        streamRef.update({
          pinnedProduct: pinned,
          updatedAt: firestore.FieldValue.serverTimestamp()
        }).catch(() => {});
        renderPinnedProduct(studio.querySelector("#geLivePinnedProduct"), pinned, true);
      };
      studio.querySelector("[data-ge-live-end]").onclick = () => endHost(true);
      studio.querySelector("[data-ge-share-live]").onclick = () =>
        shareLiveStream(streamRef.id);
      let lastHostTap = 0;
      let hostTapX = 0;
      let hostTapY = 0;
      stage.addEventListener("dblclick", event => {
        if (!streamRef || event.target.closest("button,select,input")) return;
        sendLiveHeart(
          streamRef,
          matchMode && cohostUid && event.clientX > innerWidth / 2 ? "cohost" : "host",
          1,
          event.clientX,
          event.clientY
        );
      });
      stage.addEventListener("pointerup", event => {
        if (event.pointerType === "mouse" || event.target.closest("button,select,input")) return;
        const now = Date.now();
        if (now - lastHostTap < 340 &&
            Math.hypot(event.clientX - hostTapX, event.clientY - hostTapY) < 80) {
          sendLiveHeart(
            streamRef,
            matchMode && cohostUid && event.clientX > innerWidth / 2 ? "cohost" : "host",
            1,
            event.clientX,
            event.clientY
          );
          lastHostTap = 0;
        } else {
          lastHostTap = now;
          hostTapX = event.clientX;
          hostTapY = event.clientY;
        }
      });
    }

    function subscribeHostJoinRequests(streamRef) {
      joinRequestsUnsubscribe?.();
      const studio = document.getElementById("geLiveStudio");
      joinRequestsUnsubscribe = streamRef.collection("joinRequests")
        .onSnapshot(snapshot => {
          const pending = snapshot.docs.filter(doc =>
            doc.data().status === "pending"
          );
          if (cohostInviteUid && !snapshot.docs.some(doc =>
            doc.id === cohostInviteUid && doc.data().status === "accepted"
          ) && !cohostUid) {
            cohostInviteUid = "";
            streamRef.update({
              cohostInviteUid: "",
              matchMode: "off",
              updatedAt: firestore.FieldValue.serverTimestamp()
            }).catch(() => {});
          }
          const count = pending.length;
          const badge = studio?.querySelector("[data-ge-live-request-count]");
          if (badge) {
            badge.textContent = String(count);
            badge.classList.toggle("visible", count > 0);
          }
          const list = studio?.querySelector("[data-ge-live-request-list]");
          if (!list) return;
          list.innerHTML = pending.length ? pending.map(doc => {
            const request = doc.data();
            const name = request.name || "Viewer";
            return `<div class="ge-live-request-item">
              <span class="ge-live-request-avatar">${avatarHtml(request.avatar || "", name)}</span>
              <span class="ge-live-request-copy"><strong>${escapeHtml(name)}</strong><span>Wants to join the live discussion</span></span>
              <span class="ge-live-request-actions">
                <button type="button" class="ge-live-request-accept" data-ge-accept-request="${escapeHtml(doc.id)}">Bring Up</button>
                <button type="button" class="ge-live-request-decline" data-ge-decline-request="${escapeHtml(doc.id)}">Decline</button>
              </span>
            </div>`;
          }).join("") : '<p style="margin:.7rem 0;color:#94a3b8;font-size:.65rem">No pending join requests.</p>';
          list.querySelectorAll("[data-ge-accept-request]").forEach(button =>
            button.onclick = () => handleJoinRequest(streamRef, button.dataset.geAcceptRequest, "accepted"));
          list.querySelectorAll("[data-ge-decline-request]").forEach(button =>
            button.onclick = () => handleJoinRequest(streamRef, button.dataset.geDeclineRequest, "declined"));
        }, error => console.warn("Join request queue could not load.", error));
    }

    async function handleJoinRequest(streamRef, uid, status) {
      const requestRef = streamRef.collection("joinRequests").doc(uid);
      try {
        if (status === "accepted") {
          if (cohostUid) {
            document.querySelector("#geLiveStudio [data-ge-live-status]").textContent =
              "Remove the current co-host before bringing another viewer up.";
            return;
          }
          const snapshot = await requestRef.get();
          if (!snapshot.exists || snapshot.data().status !== "pending") return;
          await streamRef.update({
            cohostInviteUid: uid,
            matchMode: "invite",
            updatedAt: firestore.FieldValue.serverTimestamp()
          });
          cohostInviteUid = uid;
          await requestRef.update({
            status: "accepted",
            acceptedAt: firestore.FieldValue.serverTimestamp()
          });
        } else {
          await requestRef.update({
            status: "declined",
            declinedAt: firestore.FieldValue.serverTimestamp()
          });
        }
      } catch (error) {
        console.warn("Join request could not be updated.", error);
      }
    }

    async function removeCoHost(streamRef) {
      const removingUid = cohostUid;
      if (removingUid) {
        streamRef.collection("viewers").doc(removingUid).delete().catch(() => {});
        hostPeers.get(removingUid)?.close();
        hostPeers.delete(removingUid);
      }
      cohostUid = "";
      cohostName = "";
      cohostInviteUid = "";
      cohostStream = null;
      matchMode = false;
      matchStartedAt = 0;
      window.clearInterval(matchTimer);
      matchTimer = 0;
      document.getElementById("geLiveStage")?.classList.remove("match-mode");
      const matchButton = document.querySelector('#geLiveStudio [data-ge-control="match"]');
      if (matchButton) {
        matchButton.classList.remove("active");
        matchButton.innerHTML =
          '<div><i class="fa-solid fa-user-plus"></i><span>Match</span></div>';
      }
      const cohostVideo = document.getElementById("geLiveCohostVideo");
      if (cohostVideo) cohostVideo.srcObject = null;
      try { cohostAudioSource?.disconnect(); } catch (error) {}
      cohostAudioSource = null;
      document.getElementById("geLiveMatchBar")?.remove();
      await streamRef.update({
        cohostUid: "",
        cohostName: "",
        cohostAvatarUrl: "",
        cohostInviteUid: "",
        matchMode: "off",
        matchStartedAt: null,
        updatedAt: firestore.FieldValue.serverTimestamp()
      }).catch(() => {});
    }

    function renderPinnedProduct(target, product, hostView = false) {
      if (!target) return;
      if (!product) {
        target.replaceChildren();
        return;
      }
      target.innerHTML = `<div class="ge-live-product">${product.imageUrl ? `<img src="${escapeHtml(product.imageUrl)}" alt="">` : ""}<div class="ge-live-product-copy"><strong>${escapeHtml(product.title || "Pinned product")}</strong><span>₦${Number(product.price || 0).toLocaleString()}</span></div><button type="button">View / Buy</button></div>`;
      target.querySelector("button").onclick = event => {
        event.stopPropagation();
        if (!hostView) closeViewer();
        openProduct?.(product.id);
      };
    }

    async function endHost(markEnded = true) {
      countdownCancelled = true;
      window.clearTimeout(countdownTimer);
      countdownTimer = 0;
      cancelCountdownWait?.();
      cancelCountdownWait = null;
      window.clearInterval(hostHeartbeatTimer);
      hostHeartbeatTimer = 0;
      const endingStreamId = streamId;
      localStream?.getTracks().forEach(track => track.stop());
      try {
        if (markEnded && endingStreamId) {
          const endedFields = {
            status: "ended",
            viewerCount: 0,
            lastHeartbeatAt: firestore.FieldValue.serverTimestamp(),
            endedAt: firestore.FieldValue.serverTimestamp(),
            updatedAt: firestore.FieldValue.serverTimestamp()
          };
          const streamRef = db.collection("liveStreams").doc(endingStreamId);
          try {
            await streamRef.update(endedFields);
          } catch (firstError) {
            console.warn("Could not mark live ended on the first attempt.", firstError);
            await new Promise(resolve => setTimeout(resolve, 300));
            await streamRef.update(endedFields);
          }
          liveDocs = liveDocs.filter(stream => stream.id !== endingStreamId);
          renderStrip();
        }
      } catch (error) {
        console.error("Live stream could not be marked ended.", error);
        liveDocs = liveDocs.filter(stream => stream.id !== endingStreamId);
        renderStrip();
        alert("Your live window closed, but its status could not sync. Reopen this page to retry if the Live badge remains.");
      } finally {
        viewerUnsubscribe?.();
        viewerUnsubscribe = null;
        window.clearInterval(hostViewerCleanupTimer);
        hostViewerCleanupTimer = 0;
        offersUnsubscribe?.();
        offersUnsubscribe = null;
        hostIceUnsubscribe?.();
        hostIceUnsubscribe = null;
        liveCommentsUnsubscribe?.();
        liveHeartsUnsubscribe?.();
        liveGiftsUnsubscribe?.();
        liveCommentsUnsubscribe = liveHeartsUnsubscribe = liveGiftsUnsubscribe = null;
        joinRequestsUnsubscribe?.();
        joinRequestsUnsubscribe = null;
        window.clearInterval(matchTimer);
        matchTimer = 0;
        hostPeers.forEach(peer => peer.close());
        hostPeers.clear();
        pendingHostIce.clear();
        localStream?.getTracks().forEach(track => track.stop());
        localStream = null;
        if (liveCanvasFrame) cancelAnimationFrame(liveCanvasFrame);
        liveCanvasFrame = 0;
        outgoingStream?.getTracks().forEach(track => track.stop());
        outgoingStream = null;
        liveCanvas = null;
        try { localAudioSource?.disconnect(); } catch (error) {}
        try { cohostAudioSource?.disconnect(); } catch (error) {}
        localAudioSource = cohostAudioSource = null;
        audioContext?.close().catch(() => {});
        audioContext = null;
        mixedAudioDestination = null;
        cohostStream = null;
        cohostUid = cohostName = cohostInviteUid = "";
        matchMode = false;
        streamId = "";
        currentStreamRef = null;
        currentStreamId = "";
        countdownCancelled = true;
        closeLayer("geLiveStudio");
      }
    }

    async function shareLiveStream(streamId) {
      if (!streamId) return;
      const url = new URL(location.href);
      url.search = "";
      url.hash = "";
      url.searchParams.set("liveStreamId", streamId);
      const shareData = {
        title: "Join my Golden Eagle live stream",
        text: "Watch and chat with me live on Golden Eagle.",
        url: url.toString()
      };
      const vendorName = String(
        liveDocs.find(stream => stream.id === streamId)?.hostName ||
        profile?.name ||
        user?.displayName ||
        "Golden Eagle Vendor"
      );
      document.getElementById("geLiveShareSheet")?.remove();
      const sheet = document.createElement("div");
      sheet.id = "geLiveShareSheet";
      sheet.className = "ge-live-share-sheet";
      sheet.setAttribute("role", "dialog");
      sheet.setAttribute("aria-modal", "true");
      sheet.setAttribute("aria-label", "Share live stream");
      sheet.innerHTML = `
        <section class="ge-live-share-card">
          <header class="ge-live-share-head"><strong>Share Live Stream</strong><button type="button" data-ge-live-share-close aria-label="Close share sheet">×</button></header>
          <div class="ge-live-share-body">
            <p class="ge-live-share-label">Send to Golden Chat Friends</p>
            <div data-ge-live-share-friends><p class="ge-live-share-empty">Loading recent friends…</p></div>
          </div>
          <footer class="ge-live-share-actions">
            <button type="button" class="ge-live-share-copy" data-ge-live-share-copy>Copy Link</button>
            <button type="button" class="ge-live-share-external" data-ge-live-share-external>External Share</button>
          </footer>
        </section>`;
      document.body.appendChild(sheet);
      const close = () => sheet.remove();
      sheet.querySelector("[data-ge-live-share-close]").onclick = close;
      sheet.onclick = event => { if (event.target === sheet) close(); };
      sheet.querySelector("[data-ge-live-share-copy]").onclick = async () => {
        try {
          await navigator.clipboard.writeText(shareData.url);
          close();
          alert("Live stream link copied.");
        } catch (error) {
          window.prompt("Copy this live stream link:", shareData.url);
        }
      };
      sheet.querySelector("[data-ge-live-share-external]").onclick = async () => {
        if (navigator.share) {
          try {
            await navigator.share(shareData);
            close();
            return;
          } catch (error) {
            if (error.name === "AbortError") return;
          }
        }
        try {
          await navigator.clipboard.writeText(shareData.url);
          close();
          alert("Live stream link copied.");
        } catch (error) {
          window.prompt("Copy this live stream link:", shareData.url);
        }
      };
      const list = sheet.querySelector("[data-ge-live-share-friends]");
      if (typeof getLiveShareFriends !== "function" ||
          typeof sendLiveShareToFriend !== "function") {
        list.innerHTML = '<p class="ge-live-share-empty">Open this stream in Golden Eagle Marketplace to send it to a Golden Chat friend.</p>';
        return;
      }
      try {
        const friends = await getLiveShareFriends();
        if (!sheet.isConnected) return;
        if (!Array.isArray(friends) || !friends.length) {
          list.innerHTML = '<p class="ge-live-share-empty">No recent Golden Chat friends yet.</p>';
          return;
        }
        list.replaceChildren();
        friends.forEach(friend => {
          const row = document.createElement("div");
          row.className = "ge-live-share-friend";
          const avatar = document.createElement("span");
          avatar.className = "ge-live-share-friend-avatar";
          const initial = String(friend.name || "M").trim().charAt(0).toUpperCase() || "M";
          avatar.textContent = initial;
          if (/^https:\/\//i.test(String(friend.photoUrl || ""))) {
            const image = document.createElement("img");
            image.src = friend.photoUrl;
            image.alt = `${friend.name || "Friend"} profile photo`;
            image.onerror = () => {
              image.remove();
              avatar.textContent = initial;
            };
            avatar.replaceChildren(image);
          }
          const copy = document.createElement("span");
          copy.className = "ge-live-share-friend-copy";
          copy.innerHTML = `<strong>${escapeHtml(friend.name || "Marketplace member")}</strong><span>${escapeHtml(friend.role || "Golden Chat friend")}</span>`;
          const send = document.createElement("button");
          send.type = "button";
          send.className = "ge-live-share-send";
          send.textContent = "Send";
          send.onclick = async () => {
            send.disabled = true;
            send.textContent = "Sending…";
            try {
              await sendLiveShareToFriend({
                chatId: friend.chatId,
                otherUid: friend.uid,
                streamId,
                vendorName,
                url: shareData.url
              });
              send.textContent = "Sent";
              setTimeout(close, 450);
            } catch (error) {
              console.error("Unable to share live stream to friend.", error);
              send.disabled = false;
              send.textContent = "Retry";
            }
          };
          row.append(avatar, copy, send);
          list.appendChild(row);
        });
      } catch (error) {
        console.error("Unable to load live share friends.", error);
        list.innerHTML = '<p class="ge-live-share-empty">Golden Chat friends could not load. Use Copy Link instead.</p>';
      }
    }

    function viewerProfileName() {
      return profile?.name || user?.displayName || user?.email?.split("@")[0] || "Viewer";
    }

    async function watchStream(id, forceViewer = false, forceCohost = false) {
      if (!user) {
        openAuth?.();
        return;
      }
      if (!window.RTCPeerConnection) {
        alert("Live viewing is not supported in this browser.");
        return;
      }
      closeViewer();
      activeLiveRole = "viewer";
      const requestedStreamRef = db.collection("liveStreams").doc(id);
      let invited = false;
      try {
        const streamSnapshot = await requestedStreamRef.get();
        if (!streamSnapshot.exists || streamSnapshot.data().status !== "live") {
          alert("This live has ended.");
          return;
        }
        invited = forceCohost ||
          (!forceViewer && streamSnapshot.data().cohostInviteUid === user.uid);
        liveStreamHostUid = streamSnapshot.data().hostUid || "";
        if (forceCohost) {
          activeLiveRole = "cohost";
        } else if (invited) {
          const accepts = window.confirm("The host invited you as a Match Co-Host. Join the split-screen live?");
          if (accepts) activeLiveRole = "cohost";
        }
      } catch (error) {
        alert(error?.message || "This live could not be opened.");
        return;
      }
      document.body.insertAdjacentHTML("beforeend", `
        <div class="ge-live-viewer" id="geLiveViewer" role="dialog" aria-modal="true" aria-label="Live stream">
          <div class="ge-live-stage" id="geLiveViewerStage">
            <video id="geLiveViewerVideo" autoplay playsinline></video><div class="ge-live-backdrop"></div>
            <div class="ge-live-top"><div><span class="ge-live-top-badge"><i class="fa-solid fa-circle"></i> LIVE</span><span class="ge-live-viewers" data-ge-live-viewer-host></span></div><div style="display:flex;gap:.4rem"><button type="button" class="ge-live-share" data-ge-share-live>Share</button><button type="button" class="ge-live-end" data-ge-leave-match style="display:none">Leave Match</button><button type="button" class="ge-live-close" aria-label="Close live stream">&times;</button></div></div>
            <div id="geLiveViewerPinned"></div>
            <div class="ge-live-gift-tray" data-ge-live-gift-tray>
              <div class="ge-live-gift-head"><strong style="font-size:.7rem;color:#ffd700">Send a Golden Gift</strong><button type="button" data-ge-close-gift-tray style="border:0;background:transparent;color:#fff">×</button></div>
              <div class="ge-live-gift-grid">
                ${[
                  ["golden_heart","❤️","Golden Heart",1],
                  ["eagle_clap","👏","Eagle Clap",5],
                  ["vip_crown","👑","VIP Crown",20],
                  ["golden_eagle_trophy","🏆","Golden Eagle Trophy",50]
                ].map(([id,emoji,name,cost]) => `<button type="button" class="ge-live-gift-option" data-ge-send-gift="${id}"><span>${emoji}</span><strong>${name}</strong><small>${cost} coin${cost===1?"":"s"}</small></button>`).join("")}
              </div>
            </div>
            <div class="ge-live-chat">
              <div class="ge-live-comments" data-ge-live-comments></div>
              <form class="ge-live-chat-form" data-ge-live-comment-form><input maxlength="300" placeholder="Say something…" aria-label="Live comment"><button type="submit">Send</button></form>
            </div>
            <div class="ge-live-reaction-tools">
              <button type="button" class="ge-live-request-button" data-ge-live-request>Request Live</button>
              <button type="button" class="ge-live-reaction-button" data-ge-live-heart aria-label="Send heart">❤️</button>
              <button type="button" class="ge-live-reaction-button" data-ge-live-gift aria-label="Open gift tray">🎁</button>
              <span class="ge-live-heart-counter" data-ge-live-hearts>❤️ 0</span>
            </div>
            <button type="button" class="ge-live-unmute" data-ge-live-unmute style="display:none"><i class="fa-solid fa-volume-high"></i> Tap to play live audio</button>
          </div>
        </div>`);
      const viewer = document.getElementById("geLiveViewer");
      viewer.querySelector(".ge-live-close").onclick = closeViewer;
      viewer.querySelector("[data-ge-share-live]").onclick = () => shareLiveStream(id);
      viewer.querySelector("[data-ge-leave-match]").onclick = async () => {
        const returningStreamId = id;
        await currentStreamRef?.collection("joinRequests").doc(user.uid).delete().catch(() => {});
        closeViewer();
        setTimeout(() => watchStream(returningStreamId, true), 600);
      };
      const peer = new RTCPeerConnection(rtcConfig);
      if (activeLiveRole === "cohost") {
        try {
          localStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: "user" }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: { echoCancellation: true, noiseSuppression: true }
          });
        } catch (error) {
          closeViewer();
          alert(error?.message || "Camera and microphone permission are required to join as co-host.");
          return;
        }
        localStream.getTracks().forEach(track => peer.addTrack(track, localStream));
        const selfView = document.createElement("video");
        selfView.className = "absolute bottom-20 right-3 z-10 h-36 w-24 rounded-xl border border-gold/60 bg-black object-cover";
        selfView.srcObject = localStream;
        selfView.muted = true;
        selfView.playsInline = true;
        selfView.autoplay = true;
        viewer.querySelector("#geLiveViewerStage").appendChild(selfView);
        selfView.play().catch(() => {});
      } else {
        peer.addTransceiver("video", { direction: "recvonly" });
        peer.addTransceiver("audio", { direction: "recvonly" });
      }
      viewerPeers.set(id, peer);
      const viewerId = user.uid;
      const streamRef = db.collection("liveStreams").doc(id);
      currentStreamRef = streamRef;
      currentStreamId = id;
      activeViewerStreamRef = streamRef;
      activeViewerDoc = streamRef.collection("viewers").doc(viewerId);
      const pendingViewerIce = [];
      let viewerDocReady = false;
      peer.ontrack = event => {
        const video = viewer.querySelector("#geLiveViewerVideo");
        if (video && !video.srcObject) {
          video.srcObject = event.streams[0];
          video.muted = true;
          video.play().catch(() => {
            const unmute = viewer.querySelector("[data-ge-live-unmute]");
            unmute.style.display = "block";
            unmute.onclick = () => {
              video.muted = false;
              video.play().then(() => { unmute.style.display = "none"; }).catch(() => {});
            };
          });
          const unmute = viewer.querySelector("[data-ge-live-unmute]");
          unmute.style.display = "block";
          unmute.onclick = () => {
            video.muted = false;
            video.play().then(() => { unmute.style.display = "none"; }).catch(() => {});
          };
        }
      };
      peer.onicecandidate = event => {
        if (!event.candidate) return;
        if (activeViewerDoc && viewerDocReady) {
          streamRef.collection("iceCandidates").add({
            fromUid: user.uid,
            toUid: activeLiveRole === "cohost" ? String(liveStreamHostUid) : String(liveStreamHostUid),
            candidate: event.candidate.toJSON(),
            createdAt: firestore.FieldValue.serverTimestamp()
          }).catch(() => {});
        } else pendingViewerIce.push(event.candidate.toJSON());
      };
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await activeViewerDoc.delete().catch(() => {});
      await activeViewerDoc.set({
        viewerUid: user.uid,
        viewerName: viewerProfileName(),
        active: true,
        role: activeLiveRole,
        viewerAvatarUrl: profilePhoto(),
        activeAt: firestore.FieldValue.serverTimestamp(),
        createdAt: firestore.FieldValue.serverTimestamp()
      });
      viewerDocReady = true;
      await streamRef.collection("offers").doc(user.uid).set({
        peerUid: user.uid,
        peerName: viewerProfileName(),
        peerAvatarUrl: profilePhoto(),
        role: activeLiveRole,
        offer,
        createdAt: firestore.FieldValue.serverTimestamp()
      });
      if (pendingViewerIce.length) {
        await Promise.all(pendingViewerIce.map(candidate =>
          streamRef.collection("iceCandidates").add({
            fromUid: user.uid,
            toUid: liveStreamHostUid,
            candidate,
            createdAt: firestore.FieldValue.serverTimestamp()
          })
        )).catch(() => {});
      }
      const streamListener = streamRef.onSnapshot(snapshot => {
        if (!snapshot.exists || snapshot.data().status !== "live") return closeViewer();
        const data = snapshot.data();
        const hostName = viewer.querySelector("[data-ge-live-viewer-host]");
        if (hostName) hostName.textContent = `${data.hostName || "Vendor"} · ${data.viewerCount || 0} watching`;
        renderPinnedProduct(viewer.querySelector("#geLiveViewerPinned"), data.pinnedProduct, false);
        liveStreamHostUid = data.hostUid || liveStreamHostUid;
        cohostUid = data.cohostUid || "";
        cohostName = data.cohostName || "";
        matchMode = data.matchMode === "live" && Boolean(cohostUid);
        matchStartedAt = data.matchStartedAt?.toMillis?.() || matchStartedAt || Date.now();
        if (matchMode) startMatchUi();
        else updateMatchUi();
        const leaveMatch = viewer.querySelector("[data-ge-leave-match]");
        leaveMatch.style.display = activeLiveRole === "cohost" ? "block" : "none";
        const requestButton = viewer.querySelector("[data-ge-live-request]");
        if (requestButton) requestButton.style.display =
          activeLiveRole === "cohost" ? "none" : "";
        if (activeLiveRole === "cohost" && data.cohostUid === user.uid) {
          activeCohostAccepted = true;
        } else if (activeLiveRole === "cohost" && activeCohostAccepted) {
          const returningStreamId = id;
          closeViewer();
          setTimeout(() => watchStream(returningStreamId, true), 400);
        }
      });
      const answerListener = streamRef.collection("answers").doc(user.uid).onSnapshot(async snapshot => {
        const answer = snapshot.data()?.answer;
        if (answer && !peer.currentRemoteDescription) {
          await peer.setRemoteDescription(answer).catch(() => {});
          const queued = pendingViewerIceByUser.get(user.uid) || [];
          pendingViewerIceByUser.delete(user.uid);
          for (const candidate of queued) {
            await peer.addIceCandidate(candidate).catch(() => {
              pendingViewerIceByUser.set(user.uid, [
                ...(pendingViewerIceByUser.get(user.uid) || []),
                candidate
              ]);
            });
          }
        }
      });
      const iceListener = streamRef.collection("iceCandidates")
        .where("toUid", "==", user.uid)
        .onSnapshot(snapshot => {
          snapshot.docChanges().forEach(async change => {
            if (change.type !== "added") return;
            const candidate = change.doc.data().candidate;
            if (!candidate) return;
            if (!peer.currentRemoteDescription) {
              pendingViewerIceByUser.set(user.uid, [
                ...(pendingViewerIceByUser.get(user.uid) || []),
                candidate
              ]);
              return;
            }
            peer.__addedHostIce ||= new Set();
          const key = JSON.stringify(candidate);
            if (peer.__addedHostIce.has(key)) return;
          try {
            await peer.addIceCandidate(candidate);
            peer.__addedHostIce.add(key);
          } catch (error) {
            console.warn("Host ICE candidate was deferred.", error);
          }
          });
        });
      activeViewerUnsubscribes = [streamListener, answerListener, iceListener];
      subscribeLiveInteractions(streamRef, false);
      bindViewerInteractions(viewer, streamRef);
      viewerHeartbeat = window.setInterval(() => {
        activeViewerDoc?.update({ activeAt: firestore.FieldValue.serverTimestamp() }).catch(() => {});
      }, 15000);
    }

    function closeViewer() {
      window.clearInterval(viewerHeartbeat);
      viewerHeartbeat = 0;
      activeViewerUnsubscribes.forEach(unsubscribe => unsubscribe());
      activeViewerUnsubscribes = [];
      if (activeViewerDoc) {
        const viewerDoc = activeViewerDoc;
        viewerDoc.update({ active: false, activeAt: firestore.FieldValue.serverTimestamp() })
          .then(() => viewerDoc.delete().catch(() => {}))
          .catch(() => {});
      }
      if (activeViewerStreamRef && user) {
        activeViewerStreamRef.collection("offers").doc(user.uid).delete().catch(() => {});
        activeViewerStreamRef.collection("answers").doc(user.uid).delete().catch(() => {});
      }
      ownJoinRequestUnsubscribe?.();
      ownJoinRequestUnsubscribe = null;
      activeViewerDoc = null;
      activeViewerStreamRef = null;
      viewerPeers.forEach(peer => peer.close());
      viewerPeers.clear();
      pendingViewerIceByUser.delete(user?.uid);
      if (activeLiveRole === "cohost" && localStream) {
        localStream.getTracks().forEach(track => track.stop());
        localStream = null;
      }
      liveCommentsUnsubscribe?.();
      liveHeartsUnsubscribe?.();
      liveGiftsUnsubscribe?.();
      liveCommentsUnsubscribe = liveHeartsUnsubscribe = liveGiftsUnsubscribe = null;
      window.clearInterval(matchTimer);
      matchTimer = 0;
      matchMode = false;
      cohostUid = cohostName = "";
      activeCohostAccepted = false;
      liveHeartScore = { host: 0, cohost: 0 };
      liveGiftScore = { host: 0, cohost: 0 };
      matchScore = { host: 0, cohost: 0 };
      closeLayer("geLiveViewer");
    }

    auth.onAuthStateChanged(current => {
      user = current || null;
      profile = getProfile?.() || {};
      hostProfileUnsubscribe?.();
      hostProfileUnsubscribe = null;
      if (user) {
        hostProfileUnsubscribe = db.collection("users").doc(user.uid).onSnapshot(snapshot => {
          profile = snapshot.exists ? snapshot.data() || {} : {};
          renderStrip();
        });
      } else renderStrip();
    });

    liveUnsubscribe = db.collection("liveStreams").where("status", "==", "live")
      .limit(50).onSnapshot(snapshot => {
        const now = Date.now();
        const newestByHost = new Map();
        snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
          .filter(stream => {
            const heartbeatMs = liveTimestampMs(
              stream.lastHeartbeatAt || stream.startedAt || stream.createdAt
            );
            return heartbeatMs > 0 && now - heartbeatMs <= 45000;
          })
          .sort((left, right) => {
            const leftMs = liveTimestampMs(
              left.lastHeartbeatAt || left.startedAt || left.createdAt
            );
            const rightMs = liveTimestampMs(
              right.lastHeartbeatAt || right.startedAt || right.createdAt
            );
            return rightMs - leftMs;
          })
          .forEach(stream => {
            const hostId = String(stream.hostId || stream.hostUid || "");
            if (hostId && !newestByHost.has(hostId)) newestByHost.set(hostId, stream);
          });
        liveDocs = [...newestByHost.values()].slice(0, 20);
        renderStrip();
      }, error => {
        console.error("Live streams could not load.", error);
        liveDocs = [];
        renderStrip();
      });

    function startHostHeartbeat(streamRef) {
      window.clearInterval(hostHeartbeatTimer);
      const beat = () => streamRef.update({
        lastHeartbeatAt: firestore.FieldValue.serverTimestamp(),
        updatedAt: firestore.FieldValue.serverTimestamp()
      }).catch(error => console.warn("Live heartbeat failed.", error));
      beat();
      hostHeartbeatTimer = window.setInterval(beat, 15000);
    }

    function emergencyEndHost() {
      countdownCancelled = true;
      localStream?.getTracks().forEach(track => track.stop());
      if (!streamId) return;
      const endingStreamId = streamId;
      liveDocs = liveDocs.filter(stream => stream.id !== endingStreamId);
      renderStrip();
      db.collection("liveStreams").doc(endingStreamId).update({
        status: "ended",
        viewerCount: 0,
        lastHeartbeatAt: firestore.FieldValue.serverTimestamp(),
        endedAt: firestore.FieldValue.serverTimestamp(),
        updatedAt: firestore.FieldValue.serverTimestamp()
      }).catch(() => {});
    }

    window.clearInterval(liveExpiryTimer);
    liveExpiryTimer = window.setInterval(pruneEndedLiveStreams, 10000);
    window.addEventListener("focus", pruneEndedLiveStreams);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") pruneEndedLiveStreams();
    });

    window.addEventListener("pagehide", () => {
      closeViewer();
      emergencyEndHost();
      window.clearInterval(liveExpiryTimer);
      liveUnsubscribe?.();
      hostProfileUnsubscribe?.();
    });
    window.addEventListener("beforeunload", emergencyEndHost);

    renderStrip();
    const deferredLiveId = new URLSearchParams(location.search).get("liveStreamId");
    if (deferredLiveId) {
      const waitForAuth = auth.onAuthStateChanged(current => {
        if (!current) return;
        waitForAuth();
        watchStream(deferredLiveId, true);
      });
    }
  }

  window.GoldenEagleLive = {
    init,
    open(streamId) {
      liveOpeners.forEach(openLive => openLive(streamId, true));
    }
  };
})();

(function initGoldenWalletModule(global) {
    "use strict";

    let options = null;
    let modal = null;
    let paymentRequest = null;

    const money = kobo => new Intl.NumberFormat("en-NG", {
        style: "currency",
        currency: "NGN",
        maximumFractionDigits: 2
    }).format((Number(kobo) || 0) / 100);

    function operationId() {
        if (global.crypto?.randomUUID) return `wallet_${global.crypto.randomUUID()}`;
        const bytes = new Uint8Array(16);
        global.crypto.getRandomValues(bytes);
        return `wallet_${Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("")}`;
    }

    function user() {
        return options?.getUser?.() || null;
    }

    async function call(name, data) {
        const functions = options?.getFunctions?.();
        if (!functions?.httpsCallable) throw new Error("Wallet services are not available.");
        return (await functions.httpsCallable(name)(data)).data;
    }

    function setStatus(element, message, tone = "muted") {
        if (!element) return;
        element.textContent = message;
        element.dataset.tone = tone;
    }

    function requireSignedIn() {
        if (user()) return true;
        options?.onSignIn?.();
        return false;
    }

    function normalizeNigerianPhone(value) {
        const digits = String(value || "").replace(/\D/g, "");
        const local = digits.length === 11 && /^0(?:70|80|81|90|91)\d{8}$/.test(digits)
            ? digits : "";
        const international = digits.length === 13 && /^234(?:70|80|81|90|91)\d{8}$/.test(digits)
            ? `+${digits}` : "";
        return local || international;
    }

    function showModal() {
        if (!requireSignedIn()) return false;
        if (!modal) throw new Error("Wallet UI is not initialized.");
        modal.hidden = false;
        modal.querySelector(".ge-wallet-card").focus();
        return true;
    }

    function closeModal(cancelPayment = true) {
        if (!modal) return;
        modal.hidden = true;
        clearSensitiveInputs();
        if (cancelPayment && paymentRequest) {
            paymentRequest.reject(new Error("Wallet payment cancelled."));
            paymentRequest = null;
        }
    }

    function clearSensitiveInputs() {
        if (!modal) return;
        modal.querySelectorAll("[data-sensitive]").forEach(input => {
            input.value = "";
        });
    }

    function setPaymentPrompt(request) {
        paymentRequest = request;
        modal.querySelector("#geWalletPaymentPrompt").hidden = false;
        modal.querySelector("#geWalletPaymentSummary").textContent =
            `Pay ${money(request.expectedKobo)} from your Golden Eagle Wallet.`;
        modal.querySelector("#geWalletPinForPayment").focus();
    }

    function hidePaymentPrompt() {
        modal.querySelector("#geWalletPaymentPrompt").hidden = true;
        modal.querySelector("#geWalletPaymentStatus").textContent = "";
    }

    function renderLedger(entries) {
        const target = modal.querySelector("#geWalletLedger");
        if (!Array.isArray(entries) || !entries.length) {
            target.textContent = "No wallet activity yet.";
            return;
        }
        target.replaceChildren(...entries.map(entry => {
            const row = document.createElement("li");
            const positive = Number(entry.amountKobo) >= 0;
            const title = document.createElement("span");
            const activity = String(entry.type || "ACTIVITY").replaceAll("_", " ");
            title.textContent = entry.type === "PICKUP_TRANSFER_CREDIT"
                ? `${activity} · ${entry.buyerName || "Buyer"}`
                : activity;
            const amount = document.createElement("strong");
            amount.textContent = `${positive ? "+" : ""}${money(entry.amountKobo)}`;
            amount.className = positive ? "ge-wallet-credit" : "ge-wallet-debit";
            const time = document.createElement("small");
            const date = Date.parse(entry.createdAt || "");
            const paymentMeta = entry.type === "PICKUP_TRANSFER_CREDIT"
                ? `Order ${entry.orderId || "Unavailable"} · ${entry.pickupCode || "No pickup code"} · `
                : "";
            time.textContent = paymentMeta + (Number.isFinite(date)
                ? new Date(date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
                : "Pending timestamp");
            row.append(title, amount, time);
            return row;
        }));
    }

    function renderWallet(wallet) {
        const exists = wallet?.exists === true && wallet.status === "ACTIVE";
        modal.querySelector("#geWalletBalance").textContent = money(wallet?.balanceKobo);
        modal.querySelector("#geWalletPinState").textContent =
            wallet?.pinSet ? "Transaction PIN is configured" : "Transaction PIN is not configured";
        modal.querySelector("#geWalletActivation").hidden = exists;
        modal.querySelector("#geWalletDetails").hidden = !exists;
        modal.querySelector("#geWalletTools").hidden = !exists;
        if (exists) {
            modal.querySelector("#geWalletAccountNumber").textContent = wallet.accountNumber || "Unavailable";
            modal.querySelector("#geWalletBankName").textContent = wallet.bankName || "Unavailable";
            modal.querySelector("#geWalletAccountName").textContent = wallet.accountName || "Unavailable";
            modal.querySelector("#geWalletCurrentPinField").hidden = wallet.pinSet !== true;
            modal.querySelector("#geWalletNewPin").autocomplete = wallet.pinSet ? "new-password" : "new-password";
        }
        renderLedger(wallet?.ledger);
    }

    async function loadBanks() {
        const select = modal.querySelector("#geWalletBank");
        if (select.dataset.loaded === "true") return;
        select.replaceChildren(new Option("Loading banks…", ""));
        try {
            const result = await call("getWalletBanks", {});
            if (!Array.isArray(result.banks) || !result.banks.length) {
                throw new Error("No Nigerian banks are currently available.");
            }
            select.replaceChildren(new Option("Choose your bank", ""));
            result.banks.forEach(bank => select.add(new Option(bank.name, bank.code)));
            select.dataset.loaded = "true";
        } catch (error) {
            select.replaceChildren(new Option("Banks could not load", ""));
            setStatus(modal.querySelector("#geWalletWithdrawalStatus"), error.message, "error");
        }
    }

    async function refresh(reconcileFunding = false) {
        if (!showModal()) return;
        const status = modal.querySelector("#geWalletStatus");
        setStatus(status, reconcileFunding ? "Checking for verified bank transfers…" : "Loading your wallet…");
        try {
            let wallet = await call("getWalletOverview", {});
            let credited = 0;
            if (reconcileFunding && wallet?.exists === true && wallet.status === "ACTIVE") {
                const result = await call("reconcileWalletFunding", {});
                credited = Number(result.credited) || 0;
                wallet = result.wallet || await call("getWalletOverview", {});
            }
            renderWallet(wallet);
            if (wallet?.exists !== true) {
                const profile = await options?.getProfile?.();
                const savedPhone = profile?.phoneNumber || profile?.phonenumber || profile?.phone || "";
                const phoneInput = modal.querySelector("#geWalletPhone");
                if (phoneInput && !phoneInput.value) phoneInput.value = savedPhone;
            }
            setStatus(status, wallet.exists
                ? credited > 0
                    ? `${credited} verified transfer${credited === 1 ? "" : "s"} credited to your wallet.`
                    : "Wallet connected securely. No new verified transfers found."
                : "Activate your wallet to receive your dedicated NGN account.", "ok");
            if (wallet.exists && wallet.status === "ACTIVE") void loadBanks();
        } catch (error) {
            setStatus(status, error.message || "Wallet could not load.", "error");
        }
    }

    async function activate(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const submit = form.querySelector("button[type=submit]");
        const identifierType = form.querySelector("#geWalletIdentifierType").value;
        const identifier = form.querySelector("#geWalletIdentifier").value.trim();
        const legalName = form.querySelector("#geWalletLegalName").value.trim().replace(/\s+/g, " ");
        const phoneNumber = normalizeNigerianPhone(form.querySelector("#geWalletPhone").value);
        const email = String(user()?.email || "").trim().toLowerCase();
        if (!legalName || !phoneNumber ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
            !/^\d{11}$/.test(identifier) ||
            !["bvn", "nin"].includes(identifierType)) {
            setStatus(modal.querySelector("#geWalletActivationStatus"),
                "Enter your legal name, valid account email, a valid Nigerian phone number, and an 11-digit BVN or NIN.", "error");
            return;
        }
        const payload = { legalName, phoneNumber };
        payload[identifierType] = identifier;
        form.querySelector("#geWalletIdentifier").value = "";
        submit.disabled = true;
        setStatus(modal.querySelector("#geWalletActivationStatus"), "Creating your virtual account securely…");
        try {
            await call("createUserWallet", payload);
            await refresh();
            options?.onSuccess?.("Golden Eagle Wallet activated.");
        } catch (error) {
            setStatus(modal.querySelector("#geWalletActivationStatus"),
                error.message || "Wallet activation failed.", "error");
        } finally {
            submit.disabled = false;
        }
    }

    async function savePin(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const newPinInput = form.querySelector("#geWalletNewPin");
        const currentPinInput = form.querySelector("#geWalletCurrentPin");
        const payload = { newPin: newPinInput.value };
        if (currentPinInput.value) payload.currentPin = currentPinInput.value;
        newPinInput.value = "";
        currentPinInput.value = "";
        try {
            await call("setWalletPin", payload);
            setStatus(modal.querySelector("#geWalletPinStatus"), "Transaction PIN saved.", "ok");
            await refresh();
        } catch (error) {
            setStatus(modal.querySelector("#geWalletPinStatus"),
                error.message || "The Transaction PIN could not be saved.", "error");
        }
    }

    async function withdraw(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const pinInput = form.querySelector("#geWalletWithdrawalPin");
        const amount = Number(form.querySelector("#geWalletWithdrawalAmount").value);
        const bankCode = String(form.querySelector("#geWalletBank").value || "").trim();
        const accountNumber = String(form.querySelector("#geWalletWithdrawalAccount").value || "")
            .replace(/\D/g, "");
        const beneficiaryInput = form.querySelector("#geWalletBeneficiary");
        const beneficiaryName = String(beneficiaryInput.value || "").trim();
        const pin = String(pinInput.value || "").trim();
        if (!Number.isFinite(amount) || amount <= 0 ||
            !/^\d{3,6}$/.test(bankCode) ||
            !/^\d{10}$/.test(accountNumber) ||
            !beneficiaryName || beneficiaryName.length > 200 ||
            !/^\d{4,6}$/.test(pin)) {
            setStatus(modal.querySelector("#geWalletWithdrawalStatus"),
                "Enter a valid amount, bank, 10-digit account number, beneficiary name, and 4–6 digit PIN.", "error");
            return;
        }
        if (beneficiaryInput.dataset.verifiedAccount !== `${bankCode}:${accountNumber}`) {
            setStatus(modal.querySelector("#geWalletWithdrawalStatus"),
                "Verify the account number so the recipient name appears before withdrawing.", "error");
            return;
        }
        const payload = {
            pin,
            operationId: operationId(),
            amount,
            bankCode,
            accountNumber,
            beneficiaryName
        };
        pinInput.value = "";
        setStatus(modal.querySelector("#geWalletWithdrawalStatus"), "Verifying PIN and transfer…");
        try {
            const result = await call("withdrawFromWallet", payload);
            setStatus(modal.querySelector("#geWalletWithdrawalStatus"),
                result.status === "PAID"
                    ? `Withdrawal sent successfully to ${beneficiaryName}.`
                    : `Withdrawal submitted securely to ${beneficiaryName}. Status: ${result.status}.`,
                "ok");
            await refresh();
        } catch (error) {
            setStatus(modal.querySelector("#geWalletWithdrawalStatus"),
                error.message || "Withdrawal could not be started.", "error");
        }
    }

    let beneficiaryResolveTimer = null;
    let beneficiaryResolveVersion = 0;
    async function resolveBeneficiary() {
        const bankCode = modal.querySelector("#geWalletBank").value.trim();
        const accountInput = modal.querySelector("#geWalletWithdrawalAccount");
        const accountNumber = accountInput.value.replace(/\D/g, "");
        const nameInput = modal.querySelector("#geWalletBeneficiary");
        const status = modal.querySelector("#geWalletBeneficiaryStatus");
        const version = ++beneficiaryResolveVersion;
        nameInput.value = "";
        delete nameInput.dataset.verifiedAccount;
        if (!/^\d{3,6}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) {
            setStatus(status, "Enter the bank and 10-digit account number to show the account name.");
            return;
        }
        setStatus(status, "Verifying recipient account name…");
        try {
            const result = await call("resolveWalletBeneficiary", { bankCode, accountNumber });
            if (version !== beneficiaryResolveVersion) return;
            nameInput.value = result.accountName;
            nameInput.dataset.verifiedAccount = `${bankCode}:${accountNumber}`;
            setStatus(status, `Verified recipient: ${result.accountName}`, "ok");
        } catch (error) {
            if (version !== beneficiaryResolveVersion) return;
            setStatus(status, error.message || "The recipient account could not be verified.", "error");
        }
    }
    function scheduleBeneficiaryResolution() {
        clearTimeout(beneficiaryResolveTimer);
        beneficiaryResolveTimer = setTimeout(resolveBeneficiary, 450);
    }

    async function copyAccountNumber() {
        const number = modal.querySelector("#geWalletAccountNumber").textContent.trim();
        if (!/^\d{10}$/.test(number)) return;
        try {
            await global.navigator.clipboard.writeText(number);
            options?.onSuccess?.("Wallet account number copied.");
        } catch (error) {
            const input = document.createElement("textarea");
            input.value = number;
            input.style.position = "fixed";
            input.style.opacity = "0";
            document.body.append(input);
            input.select();
            document.execCommand("copy");
            input.remove();
            options?.onSuccess?.("Wallet account number copied.");
        }
    }

    function requestPayment(txRef, expectedKobo) {
        if (!requireSignedIn()) return Promise.reject(new Error("Sign in to use your wallet."));
        if (!Number.isSafeInteger(expectedKobo) || expectedKobo <= 0) {
            return Promise.reject(new Error("The escrow total is invalid."));
        }
        if (!showModal()) return Promise.reject(new Error("Sign in to use your wallet."));
        hidePaymentPrompt();
        return new Promise((resolve, reject) => {
            setPaymentPrompt({ txRef, expectedKobo, resolve, reject });
        });
    }

    async function submitPayment(event) {
        event.preventDefault();
        if (!paymentRequest) return;
        const request = paymentRequest;
        const pinInput = modal.querySelector("#geWalletPinForPayment");
        const payload = {
            pin: pinInput.value,
            operationId: operationId(),
            txRef: request.txRef,
            expectedAmount: request.expectedKobo / 100
        };
        pinInput.value = "";
        setStatus(modal.querySelector("#geWalletPaymentStatus"), "Verifying PIN and balance…");
        try {
            const result = await call("payWithWallet", payload);
            hidePaymentPrompt();
            clearSensitiveInputs();
            paymentRequest = null;
            closeModal(false);
            request.resolve(result);
        } catch (error) {
            setStatus(modal.querySelector("#geWalletPaymentStatus"),
                error.message || "Wallet payment failed. Review your PIN and balance.", "error");
        }
    }

    async function payReservedEscrow(data) {
        if (!data || typeof data.txRef !== "string") {
            throw new Error("The escrow reservation is missing.");
        }
        const expectedKobo = Math.round(Number(data.totalPaid) * 100);
        return requestPayment(data.txRef, expectedKobo);
    }

    function buildModal() {
        const wrapper = document.createElement("div");
        wrapper.id = "geWalletModal";
        wrapper.className = "ge-wallet-modal";
        wrapper.hidden = true;
        wrapper.innerHTML = `
            <section class="ge-wallet-card" role="dialog" aria-modal="true" aria-labelledby="geWalletTitle" tabindex="-1">
                <header>
                    <div><p class="ge-wallet-kicker">NGN CASH WALLET</p><h2 id="geWalletTitle">Golden Eagle Wallet</h2></div>
                    <button type="button" class="ge-wallet-close" data-wallet-close aria-label="Close wallet">×</button>
                </header>
                <p class="ge-wallet-safety">Bank funding and withdrawals are verified by Flutterwave. BVN/NIN and PIN details are submitted directly to secure Cloud Functions and are never stored in browser storage.</p>
                <div class="ge-wallet-balance-row">
                    <div><span>Available balance</span><strong id="geWalletBalance">₦0.00</strong><small id="geWalletPinState">Wallet not loaded</small></div>
                    <button type="button" id="geWalletRefresh">Refresh</button>
                </div>
                <p id="geWalletStatus" class="ge-wallet-status" role="status" aria-live="polite"></p>
                <section id="geWalletActivation" class="ge-wallet-section" hidden>
                    <h3>Activate your wallet</h3>
                    <p>Flutterwave requires your legal account name, valid Nigerian phone number, and an 11-digit BVN or NIN to create a permanent NGN virtual account. Identity details are never saved in this browser.</p>
                    <form id="geWalletActivationForm">
                        <label>Legal account name<input id="geWalletLegalName" required maxlength="160" autocomplete="name"></label>
                        <label>Phone number<input id="geWalletPhone" required type="tel" inputmode="tel" autocomplete="tel" maxlength="17" placeholder="e.g. 08012345678 or +2348012345678" pattern="(?:0(?:70|80|81|90|91)[0-9]{8}|\\+?234(?:70|80|81|90|91)[0-9]{8})"></label>
                        <div class="ge-wallet-grid">
                            <label>Identity type<select id="geWalletIdentifierType"><option value="bvn">BVN</option><option value="nin">NIN</option></select></label>
                            <label>BVN / NIN<input id="geWalletIdentifier" required data-sensitive type="password" inputmode="numeric" pattern="[0-9]{11}" minlength="11" maxlength="11" autocomplete="off"></label>
                        </div>
                        <button class="ge-wallet-primary" type="submit">Activate NGN wallet</button>
                        <p id="geWalletActivationStatus" class="ge-wallet-status" role="status"></p>
                    </form>
                </section>
                <section id="geWalletDetails" class="ge-wallet-section" hidden>
                    <div class="ge-wallet-section-title"><h3>Fund this account</h3><span>Dedicated NGN account</span></div>
                    <p class="ge-wallet-muted">Send NGN to this account. Completed transfers are credited only after provider verification.</p>
                    <dl class="ge-wallet-account">
                        <div><dt>Account Number</dt><dd><span id="geWalletAccountNumber">—</span><button type="button" id="geWalletCopyAccount">Copy</button></dd></div>
                        <div><dt>Bank Name</dt><dd id="geWalletBankName">—</dd></div>
                        <div><dt>Account Name</dt><dd id="geWalletAccountName">—</dd></div>
                    </dl>
                </section>
                <div id="geWalletTools" hidden>
                    <section class="ge-wallet-section">
                        <h3>Transaction PIN</h3>
                        <form id="geWalletPinForm">
                            <div class="ge-wallet-grid">
                                <label id="geWalletCurrentPinField" hidden>Current PIN<input id="geWalletCurrentPin" data-sensitive type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password"></label>
                                <label>New 4–6 digit PIN<input id="geWalletNewPin" data-sensitive required type="password" inputmode="numeric" pattern="[0-9]{4,6}" minlength="4" maxlength="6" autocomplete="new-password"></label>
                            </div>
                            <button class="ge-wallet-secondary" type="submit">Save Transaction PIN</button>
                            <p id="geWalletPinStatus" class="ge-wallet-status" role="status"></p>
                        </form>
                    </section>
                    <section class="ge-wallet-section">
                        <h3>Withdraw to your bank</h3>
                        <form id="geWalletWithdrawalForm">
                            <div class="ge-wallet-grid">
                                <label>Amount (NGN)<input id="geWalletWithdrawalAmount" required type="number" min="1" step="0.01"></label>
                                <label>Bank<select id="geWalletBank" required><option value="">Loading banks…</option></select></label>
                            </div>
                            <div class="ge-wallet-grid">
                                <label>10-digit account number<input id="geWalletWithdrawalAccount" required data-sensitive inputmode="numeric" pattern="[0-9]{10}" maxlength="10" autocomplete="off"></label>
                                <label>Verified account name<input id="geWalletBeneficiary" required maxlength="200" readonly autocomplete="off" placeholder="Appears after account verification"></label>
                            </div>
                            <p id="geWalletBeneficiaryStatus" class="ge-wallet-status" role="status">Enter the bank and account number to verify the recipient.</p>
                            <label>Transaction PIN<input id="geWalletWithdrawalPin" data-sensitive required type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password"></label>
                            <button class="ge-wallet-secondary" type="submit">Withdraw securely</button>
                            <p id="geWalletWithdrawalStatus" class="ge-wallet-status" role="status"></p>
                        </form>
                    </section>
                </div>
                <section id="geWalletPaymentPrompt" class="ge-wallet-section ge-wallet-payment" hidden>
                    <h3>Pay with Golden Eagle Wallet</h3>
                    <p id="geWalletPaymentSummary"></p>
                    <form id="geWalletPaymentForm">
                        <label>Transaction PIN<input id="geWalletPinForPayment" data-sensitive required type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password"></label>
                        <div class="ge-wallet-actions">
                            <button class="ge-wallet-primary" type="submit">Confirm escrow payment</button>
                            <button class="ge-wallet-secondary" type="button" data-wallet-cancel-payment>Cancel</button>
                        </div>
                        <p id="geWalletPaymentStatus" class="ge-wallet-status" role="status"></p>
                    </form>
                </section>
                <section class="ge-wallet-section">
                    <div class="ge-wallet-section-title"><h3>Recent activity</h3><span>Last 25 entries</span></div>
                    <ol id="geWalletLedger" class="ge-wallet-ledger"><li>No wallet activity yet.</li></ol>
                </section>
            </section>`;
        modal = wrapper;
        document.body.append(modal);
        modal.addEventListener("click", event => {
            if (event.target === modal) closeModal();
        });
        modal.querySelector("[data-wallet-close]").onclick = () => closeModal();
        modal.querySelector("#geWalletRefresh").onclick = () => refresh(true);
        modal.querySelector("#geWalletCopyAccount").onclick = copyAccountNumber;
        modal.querySelector("#geWalletActivationForm").onsubmit = activate;
        modal.querySelector("#geWalletPinForm").onsubmit = savePin;
        modal.querySelector("#geWalletWithdrawalForm").onsubmit = withdraw;
        modal.querySelector("#geWalletBank").addEventListener("change", scheduleBeneficiaryResolution);
        modal.querySelector("#geWalletWithdrawalAccount").addEventListener("input", scheduleBeneficiaryResolution);
        modal.querySelector("#geWalletPaymentForm").onsubmit = submitPayment;
        modal.querySelector("[data-wallet-cancel-payment]").onclick = () => closeModal();
        document.addEventListener("keydown", event => {
            if (event.key === "Escape" && !modal.hidden) closeModal();
        });
    }

    function addStyles() {
        const style = document.createElement("style");
        style.textContent = `
            .ge-wallet-modal{position:fixed;inset:0;z-index:110;overflow:auto;padding:1rem;background:rgba(0,0,0,.86);backdrop-filter:blur(8px)}
            .ge-wallet-card{width:min(720px,100%);margin:1.5rem auto;border:1px solid #3b465d;border-radius:1.25rem;background:#111a2a;color:#f8fafc;padding:1.25rem;box-shadow:0 30px 80px rgba(0,0,0,.55)}
            .ge-wallet-card header,.ge-wallet-section-title,.ge-wallet-balance-row,.ge-wallet-actions,.ge-wallet-card dd{display:flex;align-items:center;justify-content:space-between;gap:.75rem}
            .ge-wallet-card h2{margin:.1rem 0 0;font-size:1.5rem}.ge-wallet-card h3{margin:0;font-size:1rem}.ge-wallet-kicker{margin:0;color:#f59e0b;font-size:.68rem;font-weight:900;letter-spacing:.14em}
            .ge-wallet-close,.ge-wallet-card button{border:1px solid #334155;border-radius:.7rem;background:#182235;color:#e5e7eb;padding:.55rem .8rem;font:inherit;font-weight:700;cursor:pointer}
            .ge-wallet-close{font-size:1.5rem;line-height:1;padding:.25rem .65rem}.ge-wallet-primary{border-color:#f59e0b!important;background:#f59e0b!important;color:#111827!important}.ge-wallet-secondary{color:#fbbf24!important;border-color:#92400e!important}
            .ge-wallet-safety{margin:.8rem 0;color:#d8dee9;background:#0b1120;border:1px solid #334155;border-radius:.8rem;padding:.8rem;font-size:.78rem;line-height:1.5}
            .ge-wallet-balance-row{border-radius:1rem;background:linear-gradient(135deg,#33240b,#182235);border:1px solid rgba(245,158,11,.45);padding:1rem}
            .ge-wallet-balance-row span,.ge-wallet-balance-row small{display:block;color:#cbd5e1;font-size:.75rem}.ge-wallet-balance-row strong{display:block;color:#fff;font-size:1.8rem;margin:.2rem 0}
            .ge-wallet-section{margin-top:1rem;border:1px solid #29364d;border-radius:1rem;background:#0b1120;padding:1rem}.ge-wallet-section p{color:#aeb9ca;font-size:.78rem;line-height:1.5}.ge-wallet-section-title span{color:#fbbf24;font-size:.68rem;font-weight:800}
            .ge-wallet-section label{display:block;margin:.65rem 0;color:#d7dee9;font-size:.75rem;font-weight:700}.ge-wallet-section input,.ge-wallet-section select{display:block;width:100%;margin-top:.3rem;border:1px solid #334155;border-radius:.65rem;background:#111827;color:#fff;padding:.65rem;box-sizing:border-box;font:inherit}
            .ge-wallet-grid{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}.ge-wallet-account{margin:.8rem 0 0}.ge-wallet-account>div{border-top:1px solid #29364d;padding:.65rem 0}.ge-wallet-account dt{color:#94a3b8;font-size:.7rem}.ge-wallet-account dd{margin:.2rem 0 0;color:#fff;font-weight:800}.ge-wallet-muted{color:#94a3b8}
            .ge-wallet-status{min-height:1.1rem!important;margin:.65rem 0 0!important;font-size:.75rem!important}.ge-wallet-status[data-tone=error]{color:#fca5a5}.ge-wallet-status[data-tone=ok]{color:#86efac}.ge-wallet-status[data-tone=muted]{color:#94a3b8}
            .ge-wallet-ledger{list-style:none;margin:.75rem 0 0;padding:0}.ge-wallet-ledger li{display:grid;grid-template-columns:1fr auto;gap:.2rem .75rem;border-top:1px solid #29364d;padding:.7rem 0;font-size:.78rem}.ge-wallet-ledger small{grid-column:1/-1;color:#94a3b8}.ge-wallet-credit{color:#86efac}.ge-wallet-debit{color:#fca5a5}
            .ge-wallet-payment{border-color:rgba(245,158,11,.6);background:rgba(120,53,15,.16)}.ge-wallet-actions{justify-content:flex-end;flex-wrap:wrap}.ge-wallet-card [hidden]{display:none!important}
            @media(max-width:560px){.ge-wallet-card{padding:1rem}.ge-wallet-grid{grid-template-columns:1fr}.ge-wallet-balance-row{align-items:flex-start}.ge-wallet-balance-row strong{font-size:1.45rem}}
        `;
        document.head.append(style);
    }

    global.GoldenWallet = {
        init(settings) {
            options = settings || {};
            if (!modal) {
                addStyles();
                buildModal();
            }
        },
        open: refresh,
        async payReservedEscrow(data) {
            if (!showModal()) throw new Error("Sign in to use your wallet.");
            await refresh();
            return payReservedEscrow(data);
        }
    };
})(window);

    const API_URL = "https://script.google.com/macros/s/AKfycbzvobWMdW_reX803Sn0lldJZF0VfSVkr0tWI1oDAr8urJK3hZ0964mAcxqaq1W27VA-Jg/exec";

    // 管理端以 Firebase Auth 驗證；預約資料改由 Apps Script 寫入 Sheets 並排入 Firestore outbox。
    // 會員端預約只經 Apps Script；會員端不直接讀寫 Firestore。
    const FUYU_FIREBASE_CONFIG = {
      apiKey: "AIzaSyAP2Ic0J2FFilB4w9lnsR8XWeh3Aqghvpw",
      authDomain: "fuyu-bded0.firebaseapp.com",
      projectId: "fuyu-bded0",
      storageBucket: "fuyu-bded0.firebasestorage.app",
      messagingSenderId: "490747794171",
      appId: "1:490747794171:web:f71852f325e33cb69e165e",
      measurementId: "G-X7ZWRLGJ41"
    };
    let fuyuFirebaseApp = null;
    let fuyuFirebaseDb = null;
    let fuyuFirebaseAuth = null;
    let fuyuFirebaseInitPromise = null;
    const loadedExternalScripts_ = new Map();
    function loadExternalScriptOnce_(src) {
      if (loadedExternalScripts_.has(src)) return loadedExternalScripts_.get(src);
      const promise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error("必要元件載入失敗，請確認網路連線後重試。"));
        document.head.appendChild(script);
      });
      loadedExternalScripts_.set(src, promise);
      promise.catch(() => loadedExternalScripts_.delete(src));
      return promise;
    }
    async function ensureFirebaseInitialized_() {
      if (fuyuFirebaseAuth && fuyuFirebaseDb) return;
      if (!fuyuFirebaseInitPromise) {
        fuyuFirebaseInitPromise = (async () => {
          try {
            await loadExternalScriptOnce_("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
            await loadExternalScriptOnce_("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js");
            await loadExternalScriptOnce_("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js");
            if (!window.firebase) throw new Error("Firebase SDK 載入失敗");
            fuyuFirebaseApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(FUYU_FIREBASE_CONFIG);
            fuyuFirebaseDb = firebase.firestore();
            fuyuFirebaseAuth = firebase.auth();
            window.fuyuFirebase = { app: fuyuFirebaseApp, db: fuyuFirebaseDb, auth: fuyuFirebaseAuth, ready: true };
          } catch (firebaseErr) {
            fuyuFirebaseInitPromise = null;
            window.fuyuFirebase = { ready: false, error: String(firebaseErr && firebaseErr.message || firebaseErr) };
            console.error("[Firebase] 初始化失敗", firebaseErr);
            throw firebaseErr;
          }
        })();
      }
      return fuyuFirebaseInitPromise;
    }

    const ADMIN_LOCAL_CACHE_KEY = "fuyu_admin_snapshot_cache_v4";
    const LOGIN_READ_API_ACTIONS_ = new Set(["verifyAdminAndLoadAll", "getAdminDeltaSync", "loadPendingBookingRequestsAdmin", "loadAdminBookingsRangeAdmin", "getCustomerPortalHistory", "getCustomerPortalSignature"]);
    let loginReadDiagnostics_ = null;
    const adminFirestoreLoaded_ = { customers: false, catalog: false, blockedSlots: false };
    const adminFirestoreLoadedAt_ = { customers: 0, catalog: 0, blockedSlots: 0 };
    const ADMIN_FIRESTORE_CACHE_TTL_MS = 30000;
    let pendingRequestsLoadedAt_ = 0;
    let pendingRequestsPromise_ = null;
    const PENDING_REQUESTS_TTL_MS = 30000;
    const adminFirestorePromises_ = { customers: null, catalog: null, blockedSlots: null };
    const blockedDateReadPromises_ = {};
    const bookingRangeReadPromises_ = Object.create(null);
    let blockedSlotsCollectionKnownEmpty_ = null;
    let blockedDateLoadingGeneration_ = 0;
    let adminFirestoreSessionGeneration_ = 0;
    let managementSubTabGeneration_ = 0;
    let managementSubTabLoadCount_ = 0;
    function loginPerfNow_() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
    function beginLoginReadDiagnostics_() {
      loginReadDiagnostics_ = { startedAt: loginPerfNow_(), startedWall: new Date().toISOString(), events: [], server: null };
    }
    function recordLoginReadMetric_(kind, name, durationMs, documents, ok) {
      if (!loginReadDiagnostics_) return;
      const hasDocumentCount = documents !== null && documents !== undefined && documents !== "" && Number.isFinite(Number(documents));
      loginReadDiagnostics_.events.push({ kind, name, durationMs: Math.round(Math.max(0, durationMs || 0)), documents: hasDocumentCount ? Number(documents) : null, ok: ok !== false });
    }
    function readMetricDocumentCount_(value) {
      if (value && typeof value.size === "number") return value.size;
      if (value && typeof value.exists === "boolean") return value.exists ? 1 : 0;
      if (Array.isArray(value)) return value.length;
      return null;
    }
    async function measureLoginRead_(name, operation, documentCountResolver) {
      if (!loginReadDiagnostics_) return operation();
      const startedAt = loginPerfNow_();
      try {
        const result = await operation();
        const documents = typeof documentCountResolver === "function" ? documentCountResolver(result) : readMetricDocumentCount_(result);
        recordLoginReadMetric_("Firestore", name, loginPerfNow_() - startedAt, documents, true);
        return result;
      } catch (err) {
        let documents = null;
        if (typeof documentCountResolver === "function") {
          try { documents = documentCountResolver(undefined); } catch (_) {}
        }
        recordLoginReadMetric_("Firestore", name, loginPerfNow_() - startedAt, documents, false);
        throw err;
      }
    }
    async function measureLoginStage_(name, operation) {
      if (!loginReadDiagnostics_) return operation();
      const startedAt = loginPerfNow_();
      let succeeded = false;
      try {
        const result = await operation();
        succeeded = true;
        return result;
      } finally {
        recordLoginReadMetric_("Stage", name, loginPerfNow_() - startedAt, null, succeeded);
      }
    }
    function finishLoginReadDiagnostics_() {
      if (!loginReadDiagnostics_) return null;
      const run = loginReadDiagnostics_;
      const output = { startedAt: run.startedWall, totalMs: Math.round(loginPerfNow_() - run.startedAt), events: run.events.slice(), server: run.server || null };
      const grouped = {};
      output.events.filter(x => x.kind !== "Stage").forEach(x => {
        const key = x.kind + "|" + x.name;
        const row = grouped[key] || (grouped[key] = { source: x.kind, name: x.name, calls: 0, totalMs: 0, maxMs: 0, documents: 0, failed: 0 });
        row.calls++; row.totalMs += x.durationMs; row.maxMs = Math.max(row.maxMs, x.durationMs);
        if (x.documents !== null) row.documents += x.documents;
        if (!x.ok) row.failed++;
      });
      output.summary = Object.keys(grouped).map(k => {
        const row = grouped[k]; row.avgMs = Math.round(row.totalMs / Math.max(1, row.calls)); return row;
      });
      window.__fuyuLoginReadDiagnostics = output;
      try {
        console.groupCollapsed(`[馥語效能] 管理員登入讀取 ${output.totalMs} ms`);
        console.table(output.summary);
        console.table(output.events.filter(x => x.kind === "Stage"));
        if (output.server) console.table(output.server.sheetReads || []);
        console.groupEnd();
      } catch (_) {}
      loginReadDiagnostics_ = null;
      return output;
    }
    function loginReadDiagnosticToast_(diagnostics) {
      if (!diagnostics) return "";
      const api = diagnostics.summary.filter(x => x.source === "Apps Script");
      const fs = diagnostics.summary.filter(x => x.source === "Firestore");
      const apiCalls = api.reduce((n, x) => n + x.calls, 0);
      const fsCalls = fs.reduce((n, x) => n + x.calls, 0);
      return `讀取 ${((diagnostics.totalMs || 0) / 1000).toFixed(1)} 秒｜Apps Script ${apiCalls} 次｜Firestore ${fsCalls} 次（細項見瀏覽器主控台）`;
    }
    const SALON_OPEN_MIN_DEFAULT = 10 * 60;
    const SALON_CLOSE_MIN_DEFAULT = 21 * 60;
    function getSalonOpenCloseMinutes() {
      const ss = (state.siteSettings) || (state.portalData && state.portalData.siteSettings) || {};
      const openMin = timeToMinutes(ss.openTime || "10:00");
      const closeMin = timeToMinutes(ss.closeTime || "21:00");
      return {
        openMin: (Number.isFinite(openMin) ? openMin : SALON_OPEN_MIN_DEFAULT),
        closeMin: (Number.isFinite(closeMin) && closeMin > 0 ? closeMin : SALON_CLOSE_MIN_DEFAULT)
      };
    }
    function getSalonOpenMin() { return getSalonOpenCloseMinutes().openMin; }
    function getSalonCloseMin() { return getSalonOpenCloseMinutes().closeMin; }

    const QUESTION_CONFIG = {
      pastHairRemoval: [
        "無", "刀片刮毛", "拔毛夾", "除毛膏", "熱蠟除毛", "日式除毛", "雷射除毛", "電動美體刀"
      ],
      sensitiveTypes: [
        "光敏感", "有服用A酸", "熱敏感", "食物敏感", "彩妝品敏感", "酒精敏感", "無"
      ],
      yesNo: ["是", "否"]
    };

    const LOCKED_RULE_CONDITIONS = {
      birthday: "當月壽星於當月 1 號自動發放（限當月使用）",
      new_customer: "首次完成填寫諮詢表與同意書自動發放"
    };

    const state = {
      isAdmin: false,
      adminPassword: "",
      adminFirebaseUser: null,
      dataVersion: "",
      snapshotMeta: null,
      bookingRangeLoaded: {}, // key: from|to
      lastSyncAt: "",
      inFlightActions: {},
      pendingBookingRequests: null,
      pendingBookingRequestSyncResult: null,
      pendingBookingRequestSyncVersion: "",
      webAppUrl: "",
      catalog: [],
      selectedCatalogCategory: "ALL",
      customers: [],
      selectedCustomerId: "", // 純前端會員清單選取狀態，不寫入資料庫
      analytics: null,
      bookings: [],
      transactions: [],
      expenses: [],
      packages: [],
      packageCatalog: [],
      tagCatalog: [],
      operationLogs: [],
      blockedSlots: [],
      consultations: [],
      consultationLogs: [],
      coupons: [],
      couponRules: {},
      financeSubTab: "income",
      financePayBreakdownOpen: false,
      financePeriodMode: "month",
      financeReport: null,
      financeReportKey: "",
      financeReportPromise: null,
      financeReportLoadingKey: "",
      financeReportToken: 0,
      finListLimits: { income: 40, expense: 40, topup: 40, packages: 40 },
      _finPeriodKey: "",
      expenseFormOpen: false,
      custHistoryLimit: 20,
      custNoticeExpanded: false,
      calYear: new Date().getFullYear(),
      calMonth: new Date().getMonth(),
      blockedCalYear: new Date().getFullYear(),
      blockedCalMonth: new Date().getMonth(),
      selectedDate: formatTodayStr(),
      portalCid: "",
      portalForceRebind: false,
      portalInviteToken: "",
      portalLineUserId: "",
      portalLineDisplayName: "",
      portalLineIdToken: "",
      portalData: null,
      portalHistoryLoaded: false,
      portalHistoryPromise: null,
      portalSignatureLoaded: false,
      portalSignaturePromise: null,
      portalOnboardingRequired: false,
      portalOnboardingNoticeReadToEnd: false,
      portalOnboardingNoticeAccepted: false,
      portalOnboardingFormInitialized: false,
      isEditingConsultation: false,
      activeCustomerCatalogCategory: "",
      selectedCustomerServiceIds: [],
      activeAdminBookingCategory: "",
      selectedAdminBookingServiceIds: [],
      consultQuestions: [],
      qAnswers: {
        pastHairRemoval: [],
        firstTimeWaxing: "",
        sensitiveTypes: [],
        isPregnant: "",
        isSickOrLowImmunity: "",
        isMenstruating: "",
        isOilyOrAcneArea: ""
      }
    };


    function bindMoneyInputs(root) {
      const scope = root || document;
      scope.querySelectorAll('input[type="number"], input.money-input').forEach(el => {
        if (el.dataset.moneyBound === "1") return;
        el.dataset.moneyBound = "1";
        el.setAttribute("inputmode", "decimal");
        el.addEventListener("input", () => {
          const cleaned = String(el.value || "").replace(/[^0-9.]/g, "");
          // 只留一個小數點
          const parts = cleaned.split(".");
          el.value = parts.length <= 1 ? cleaned : (parts[0] + "." + parts.slice(1).join("").replace(/\./g, ""));
        });
        el.addEventListener("keypress", (ev) => {
          const ch = ev.key;
          if (ch.length === 1 && !/[0-9.]/.test(ch)) ev.preventDefault();
        });
      });
    }

    function formatTodayStr() {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }

    function formatNowTimeStr() {
      const d = new Date();
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    }

    function safeNumber(val, fallback = 0) {
      if (val === null || val === undefined || val === "") return fallback;
      const s = String(val).trim();
      if (!s || ["null", "undefined", "nan"].includes(s.toLowerCase())) return fallback;
      const n = Number(s);
      return Number.isFinite(n) ? n : fallback;
    }
    function safeMoney(val, fallback = 0) {
      return Math.round(safeNumber(val, fallback));
    }

    function sanitizeLineDisplayName(raw) {
      if (!raw) return "";
      const s = String(raw).trim();
      if (!s) return "";
      if (/GMT[+-]\d{4}|台北標準時間|Invalid Date/i.test(s)) return "";
      if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}/.test(s)) return "";
      return s;
    }

    function isAnniversaryCoupon(cp) {
      if (!cp) return false;
      const combined = `${cp.title || ""} ${cp.type || ""} ${cp.note || ""}`;
      return /週年慶|周年慶/.test(combined);
    }

    function getVisibleCoupons(list = state.coupons) {
      return (list || []).filter(cp => !isAnniversaryCoupon(cp));
    }

    function showToast(msg, isError = false, level = "") {
      const box = document.getElementById("toastBox");
      const inner = document.getElementById("toastInner");
      if (!box || !inner) return;
      const tone = level || (isError ? "error" : "success");
      const styles = {
        success: "bg-emerald-700", info: "bg-[#6a7885]", warning: "bg-amber-700",
        error: "bg-[#b42318]", audit: "bg-[#9a4d16]"
      };
      inner.textContent = msg;
      inner.dataset.level = tone;
      inner.setAttribute("role", tone === "error" || tone === "audit" ? "alert" : "status");
      inner.setAttribute("aria-live", tone === "error" || tone === "audit" ? "assertive" : "polite");
      inner.className = `px-4 py-3 rounded-2xl shadow-2xl text-sm font-bold text-white border border-white/15 text-center sm:text-left ${styles[tone] || styles.info}`;
      box.classList.remove("hidden");
      clearTimeout(showToast._timer);
      showToast._timer = setTimeout(() => box.classList.add("hidden"), tone === "error" || tone === "audit" ? 5200 : 3400);
    }

    function setLoading(show, text = "資料處理中...") {
      document.getElementById("loadingText").textContent = text;
      document.getElementById("loadingOverlay").classList.toggle("hidden", !show);
    }

    // 防止連點／重送鎖定輔助
    function setButtonBusy(btnEl, busy, busyLabel = "處理中...") {
      if (!btnEl) return;
      if (busy) {
        if (!btnEl.dataset.origHtml) {
          btnEl.dataset.origHtml = btnEl.innerHTML;
          btnEl.dataset.origDisabled = btnEl.disabled ? "1" : "0";
        }
        btnEl.disabled = true;
        btnEl.setAttribute("aria-busy", "true");
        btnEl.classList.add("is-busy");
        btnEl.innerHTML = `<span class="btn-busy-spinner" aria-hidden="true"></span><span>${esc(busyLabel)}</span>`;
      } else {
        btnEl.disabled = btnEl.dataset.origDisabled === "1";
        btnEl.removeAttribute("aria-busy");
        btnEl.classList.remove("is-busy");
        if (btnEl.dataset.origHtml) {
          btnEl.innerHTML = btnEl.dataset.origHtml;
          delete btnEl.dataset.origHtml;
        }
        delete btnEl.dataset.origDisabled;
      }
    }

    // 依操作類型動態設定逾時時間（讀取/增量檢查 25s，寫入與全量快照 55s）
    function getTimeoutForAction(action) {
      const fastActions = ["getAdminDeltaSync", "getSignatureDataAdmin", "getCustomerPortalData", "getCustomerPortalHistory", "getCustomerPortalSignature"];
      return fastActions.indexOf(action) !== -1 ? 25000 : 55000;
    }

    function newClientOperationId(prefix = "OP") {
      return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function stableApiValue_(value) {
      if (Array.isArray(value)) return value.map(stableApiValue_);
      if (!value || typeof value !== "object") return value;
      const out = {};
      Object.keys(value).sort().forEach(key => {
        if (["password", "firebaseIdToken", "lineIdToken", "operationId"].includes(key)) return;
        out[key] = stableApiValue_(value[key]);
      });
      return out;
    }

    function stableApiSignature_(value) {
      const text = JSON.stringify(stableApiValue_(value || {}));
      // Two independent 32-bit FNV-style hashes keep localStorage keys short.
      let h1 = 2166136261, h2 = 0x9e3779b9;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 ^= c; h1 = Math.imul(h1, 16777619);
        h2 ^= c + ((i & 255) << 8); h2 = Math.imul(h2, 2246822519);
      }
      return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16) + text.length.toString(16);
    }

    const IDEMPOTENT_CLIENT_ACTIONS_ = new Set([
      "settleBookingAdmin", "revertBookingSettlementAdmin", "addTopUpAdmin", "refundTopUpAdmin",
      "transferBalanceAdmin", "savePackageAdmin", "usePackageSessionAdmin", "issueCouponAdmin",
      "issueCouponToAllAdmin", "voidCouponAdmin", "deleteCouponAdmin", "addExpenseAdmin", "deleteExpenseAdmin"
    ]);

    const MUTATING_CLIENT_ACTIONS_ = new Set([
      "saveConsultationQuestionsAdmin", "saveSiteSettingsAdmin", "quickUpdateBookingStatus",
      "settleBookingAdmin", "revertBookingSettlementAdmin", "saveBookingAdmin", "deleteBookingAdmin",
      "saveCustomerAdmin", "deleteCustomerAdmin", "resetCustomerLineBindingAdmin", "createCustomerPortalLinkAdmin",
      "toggleConsultationVisibilityAdmin", "addTopUpAdmin", "refundTopUpAdmin", "transferBalanceAdmin",
      "issueCouponAdmin", "issueCouponToAllAdmin", "voidCouponAdmin", "deleteCouponAdmin", "saveCouponRuleAdmin",
      "addExpenseAdmin", "deleteExpenseAdmin", "saveCatalogItemAdmin", "deleteCatalogItemAdmin",
      "saveBlockedSlotAdmin", "deleteBlockedSlotAdmin", "savePackageAdmin", "usePackageSessionAdmin",
      "deletePackageAdmin", "savePackageCatalogItemAdmin", "saveTagCatalogAdmin", "renameTagCatalogAdmin",
      "deletePackageCatalogItemAdmin", "mirrorBookingToCustomerPortalAdmin", "deleteBookingPortalMirrorAdmin",
      "logFirebaseCustomerOperation", "logFirebaseOperation", "rebindCustomerLineSelf",
      "submitCustomerConsultation", "submitConsultation", "submitConsultationAndRegister",
      "submitCustomerBookingRequest", "requestCustomerBookingChange"
    ]);

    function getOrCreateClientOperationId_(action, requestBody) {
      const signature = stableApiSignature_({ action: action, body: requestBody });
      const storageKey = "fuyu_pending_api_operation_v1:" + action + ":" + signature;
      try {
        const stored = localStorage.getItem(storageKey);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && parsed.id && (!parsed.createdAt || Date.now() - parsed.createdAt < 7 * 24 * 60 * 60 * 1000)) {
            return { id: parsed.id, storageKey: storageKey };
          }
          localStorage.removeItem(storageKey);
        }
        const id = newClientOperationId("FUYU");
        localStorage.setItem(storageKey, JSON.stringify({ id: id, createdAt: Date.now() }));
        return { id: id, storageKey: storageKey };
      } catch (_) {
        // Private browsing／儲存空間受限時退回記憶體操作識別碼；本次頁面仍可防止重送。
        if (!window.__fuyuVolatileOperationIds) window.__fuyuVolatileOperationIds = Object.create(null);
        if (!window.__fuyuVolatileOperationIds[storageKey]) window.__fuyuVolatileOperationIds[storageKey] = newClientOperationId("FUYU");
        return { id: window.__fuyuVolatileOperationIds[storageKey], storageKey: "", memoryKey: storageKey };
      }
    }

    async function apiPost(payload) {
      const originalPayload = payload && typeof payload === "object" ? payload : {};
      const actionKey = String(originalPayload.action || "req");
      const measureApiRead = !!(loginReadDiagnostics_ && LOGIN_READ_API_ACTIONS_.has(actionKey));
      const apiReadStartedAt = measureApiRead ? loginPerfNow_() : 0;
      const customerAuthActions = [
        "getCustomerPortalData", "getCustomerPortalHistory", "getCustomerPortalSignature", "rebindCustomerLineSelf",
        "submitCustomerConsultation", "submitConsultation", "submitConsultationAndRegister", "submitCustomerBookingRequest",
        "requestCustomerBookingChange"
      ];
      if (state.portalLineIdToken && customerAuthActions.indexOf(actionKey) !== -1) {
        payload = {
          ...originalPayload,
          lineIdToken: state.portalLineIdToken,
          ...(originalPayload.payload && typeof originalPayload.payload === "object"
            ? { payload: { ...originalPayload.payload, lineIdToken: state.portalLineIdToken } }
            : {})
        };
      } else {
        payload = { ...originalPayload };
      }

      const isWriteAction = MUTATING_CLIENT_ACTIONS_.has(actionKey);
      let pendingOperation = null;
      if (IDEMPOTENT_CLIENT_ACTIONS_.has(actionKey)) {
        pendingOperation = getOrCreateClientOperationId_(actionKey, payload);
        payload.operationId = pendingOperation.id;
        if (payload.payload && typeof payload.payload === "object") {
          payload.payload = { ...payload.payload, operationId: pendingOperation.id };
        }
      }

      const requestSignature = stableApiSignature_({ action: actionKey, body: payload });
      const inflightKey = actionKey + ":" + requestSignature;
      if (isWriteAction && state.inFlightActions[inflightKey]) {
        const dupErr = new Error("相同操作正在處理，請稍候勿重複點擊");
        dupErr.code = "IN_FLIGHT";
        throw dupErr;
      }
      if (isWriteAction) state.inFlightActions[inflightKey] = true;

      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timeoutMs = getTimeoutForAction(actionKey);
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      const firebaseAdminActions = ["verifyAdminAndLoadAll", "getAdminDeltaSync", "getCustomerPortalPreviewDataAdmin", "saveSiteSettingsAdmin", "saveConsultationQuestionsAdmin", "getSignatureDataAdmin", "loadAdminBookingsRangeAdmin", "loadPendingBookingRequestsAdmin", "mirrorBookingToCustomerPortalAdmin", "deleteBookingPortalMirrorAdmin", "getFinanceReportAdmin", "getAdminActivityAdmin", "quickUpdateBookingStatus", "settleBookingAdmin", "revertBookingSettlementAdmin", "saveBookingAdmin", "deleteBookingAdmin", "saveCustomerAdmin", "deleteCustomerAdmin", "resetCustomerLineBindingAdmin", "createCustomerPortalLinkAdmin", "toggleConsultationVisibilityAdmin", "addTopUpAdmin", "refundTopUpAdmin", "transferBalanceAdmin", "issueCouponAdmin", "issueCouponToAllAdmin", "voidCouponAdmin", "deleteCouponAdmin", "saveCouponRuleAdmin", "addExpenseAdmin", "deleteExpenseAdmin", "saveCatalogItemAdmin", "deleteCatalogItemAdmin", "saveBlockedSlotAdmin", "deleteBlockedSlotAdmin", "savePackageAdmin", "usePackageSessionAdmin", "deletePackageAdmin", "savePackageCatalogItemAdmin", "saveTagCatalogAdmin", "renameTagCatalogAdmin", "deletePackageCatalogItemAdmin", "logFirebaseCustomerOperation", "logFirebaseOperation"];
      try {
        // Token 取得放在 try/finally 內，確保驗證失敗、逾時或網路錯誤都會清除忙碌狀態。
        if (firebaseAdminActions.indexOf(actionKey) !== -1 && fuyuFirebaseAuth && fuyuFirebaseAuth.currentUser) {
          payload.firebaseIdToken = await fuyuFirebaseAuth.currentUser.getIdToken(false);
        }
        const res = await fetch(API_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(payload),
          signal: ctrl ? ctrl.signal : undefined
        });
        let data;
        try {
          data = await res.json();
        } catch (_) {
          const parseErr = new Error("伺服器回應異常，請稍後重新整理確認操作狀態");
          parseErr.code = "BAD_RESPONSE";
          throw parseErr;
        }
        if (!res.ok || (data && (data.ok === false || data.error))) {
          const err = new Error(data && (data.error || data.message) || ("伺服器回應 HTTP " + res.status));
          err.code = data && data.code || (res.status >= 500 ? "HTTP_SERVER_ERROR" : "HTTP_ERROR");
          throw err;
        }
        if (pendingOperation && pendingOperation.storageKey) {
          try { localStorage.removeItem(pendingOperation.storageKey); } catch (_) {}
        }
        if (pendingOperation && !pendingOperation.storageKey && pendingOperation.memoryKey && window.__fuyuVolatileOperationIds) {
          delete window.__fuyuVolatileOperationIds[pendingOperation.memoryKey];
        }
        if (measureApiRead) {
          const requestCount = Array.isArray(data && data.requests) ? data.requests.length : null;
          recordLoginReadMetric_("Apps Script", actionKey, loginPerfNow_() - apiReadStartedAt, requestCount, true);
        }
        return data;
      } catch (netErr) {
        if (measureApiRead) recordLoginReadMetric_("Apps Script", actionKey, loginPerfNow_() - apiReadStartedAt, null, false);
        if (netErr && netErr.code) throw netErr;
        const converted = new Error(netErr && netErr.name === "AbortError"
          ? "連線逾時。系統會保留本次操作識別碼；請先同步並核對結果，再重試，避免重複入帳。"
          : "網路或登入驗證失敗，請檢查網路／重新登入後再試；本次操作識別碼已保留。 ");
        converted.code = netErr && netErr.name === "AbortError" ? "NETWORK_TIMEOUT" : "NETWORK_ERROR";
        throw converted;
      } finally {
        if (timer) clearTimeout(timer);
        if (isWriteAction) delete state.inFlightActions[inflightKey];
      }
    }

    function getFrontendBaseUrl() {
      const cur = window.location.href.split("?")[0];
      if (cur && cur.indexOf("script.google.com") === -1) {
        return cur;
      }
      if (state.webAppUrl && state.webAppUrl.indexOf("script.google.com") === -1) {
        return state.webAppUrl.split("?")[0];
      }
      return cur;
    }

    /* ==================== 諮詢表「高風險／特殊狀況」紅旗警示標籤 ==================== */
    function getConsultationRiskBadges(cons) {
      if (!cons) return [];
      const badges = [];
      const sens = String(cons.sensitiveTypes || "");
      if (sens.indexOf("有服用A酸") !== -1) {
        badges.push({ icon: "⚠️", label: "服用A酸", tone: "bg-red-100 text-red-800 border-red-300" });
      }
      if (sens.indexOf("光敏感") !== -1) {
        badges.push({ icon: "☀️", label: "光敏感", tone: "bg-amber-100 text-amber-900 border-amber-300" });
      }
      if (sens.indexOf("熱敏感") !== -1) {
        badges.push({ icon: "🌡️", label: "熱敏感", tone: "bg-orange-100 text-orange-800 border-orange-300" });
      }
      if (String(cons.isPregnant || "").trim() === "是") {
        badges.push({ icon: "🤰", label: "懷孕中", tone: "bg-rose-100 text-rose-800 border-rose-300" });
      }
      if (String(cons.isMenstruating || "").trim() === "是") {
        badges.push({ icon: "🩸", label: "生理期", tone: "bg-pink-100 text-pink-800 border-pink-300" });
      }
      if (String(cons.isSickOrLowImmunity || "").trim() === "是") {
        badges.push({ icon: "🩺", label: "免疫力低", tone: "bg-purple-100 text-purple-800 border-purple-300" });
      }
      if (String(cons.isOilyOrAcneArea || "").trim() === "是") {
        badges.push({ icon: "🫧", label: "易出油/痘痘", tone: "bg-yellow-100 text-yellow-900 border-yellow-300" });
      }
      return badges;
    }

    function renderRiskBadgesHtml(cons, compact = false) {
      const badges = getConsultationRiskBadges(cons);
      if (badges.length === 0) return "";
      return badges.map(b => `
        <span class="inline-flex items-center gap-0.5 ${compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"} rounded-full font-extrabold border ${b.tone}">
          <span>${b.icon}</span><span>${esc(b.label)}</span>
        </span>
      `).join("");
    }

    /* ==================== 後台最後同步時間 ==================== */
    function updateLastSyncDisplay(label) {
      state.lastSyncAt = label || formatNowTimeStr();
      state.lastSyncEpoch = Date.now();
      const badge = document.getElementById("lastSyncBadge");
      const txt = document.getElementById("lastSyncTimeText");
      if (badge && txt) {
        badge.classList.remove("hidden");
        txt.textContent = state.lastSyncAt ? `已更新 ${state.lastSyncAt}` : "未更新";
        badge.classList.remove("sync-stale");
        badge.title = `最後同步：${state.lastSyncAt}${state.dataVersion ? ` · 資料版本 ${state.dataVersion}` : ""}`;
      }
      if (!updateLastSyncDisplay._timer) updateLastSyncDisplay._timer = setInterval(() => {
        const b = document.getElementById("lastSyncBadge");
        if (!b || !state.lastSyncEpoch) return;
        const stale = Date.now() - state.lastSyncEpoch > 5 * 60 * 1000;
        b.classList.toggle("sync-stale", stale);
        b.title = stale ? `資料可能不是最新（超過 5 分鐘未同步），建議重新同步。最後同步：${state.lastSyncAt}` : `最後同步：${state.lastSyncAt}${state.dataVersion ? ` · 資料版本 ${state.dataVersion}` : ""}`;
      }, 30000);
    }

    // 必須在 liff.init() 完成後讀取網址；LIFF SDK 會自行把 liff.state 還原成原始路徑／參數。
    // 這裡保留 liff.state fallback，兼容部分 LINE 版本或特殊轉址情況，但不主動改寫網址。
    function getCustomerRouteParams() {
      const direct = new URLSearchParams(window.location.search || "");
      const restored = new URLSearchParams();
      const rawState = direct.get("liff.state") || "";

      if (rawState) {
        try {
          const nested = new URLSearchParams(String(rawState).replace(/^[?#]/, ""));
          nested.forEach((value, key) => {
            if (!restored.has(key)) restored.set(key, value);
          });
        } catch (_) {}
      }

      // 明確網址參數優先；缺少時才採用 liff.state 內的參數。
      const get = (key) => direct.has(key) ? direct.get(key) : restored.get(key);
      const mode = get("mode") || "";
      const cid = get("cid") || "";
      return {
        cid,
        rebind: get("rebind") === "1",
        invite: get("invite") || "",
        mode,
        isCustomer: mode === "customer" || !!cid
      };
    }

    window.addEventListener("DOMContentLoaded", async () => {
      document.getElementById("exp_date").value = formatTodayStr();
      document.getElementById("blk_date").value = formatTodayStr();
      document.getElementById("cb_date").value = formatTodayStr();
      document.getElementById("cb_date").min = formatTodayStr();
      document.getElementById("financeMonthPicker").value = formatTodayStr().slice(0, 7);
      initSignaturePad();
      renderConsultationQuestionnaire();

      // LIFF 入口會先把附加參數暫存在 liff.state。
      // 若偵測到 LIFF state，先完成 SDK 初始化，再讀取還原後的 mode／cid，避免過早分流。
      const initialParams = new URLSearchParams(window.location.search || "");
      const hasCustomerRouteHint =
        initialParams.get("mode") === "customer" ||
        initialParams.has("cid") ||
        initialParams.has("liff.state");

      if (hasCustomerRouteHint && initialParams.has("liff.state")) {
        try {
          await ensureLiffInitialized();
        } catch (err) {
          console.error("[馥語美學] LIFF 入口初始化失敗：", err);
          showAdminLoginPage();
          showToast(err && err.message ? err.message : "LINE 入口初始化失敗，請重新從 LINE 連結開啟。", true);
          return;
        }
      }

      const route = getCustomerRouteParams();
      const cidParam = route.cid;
      const rebindParam = route.rebind;
      state.portalInviteToken = route.invite || "";
      const portalMode = route.isCustomer;
      // 店家端已改用 Firebase Authentication，不再讀取或保存舊版管理密碼。

      if (cidParam || portalMode) {
        state.portalCid = cidParam;
        state.portalForceRebind = rebindParam;
        await initCustomerPortal();
      } else {
        showAdminLoginPage();
      }
    });

    function showAdminLoginPage() {
      document.getElementById("adminView").classList.add("hidden");
          try { const _w = document.getElementById("adminMainNavWrap"); if (_w) _w.classList.add("hidden"); } catch (_) {}
      document.getElementById("customerView").classList.add("hidden");
      document.getElementById("adminHeaderActions").classList.add("hidden");
      document.getElementById("adminLoginPage").classList.remove("hidden");
      document.getElementById("modeSubtitle").textContent = "管理員登入";
      setTimeout(() => document.getElementById("adminEmailInput").focus(), 50);
    }

    function toggleAdminPasswordVisibility() {
      const input = document.getElementById("adminPasswordInput");
      const button = document.getElementById("toggleAdminPasswordBtn");
      if (!input || !button) return;
      const showPassword = input.type === "password";
      input.type = showPassword ? "text" : "password";
      button.textContent = showPassword ? "隱藏" : "顯示";
      button.setAttribute("aria-pressed", showPassword ? "true" : "false");
      button.setAttribute("aria-label", showPassword ? "隱藏密碼" : "顯示密碼");
    }

    async function handleAdminLogin(e) {
      e.preventDefault();
      const email = document.getElementById("adminEmailInput").value.trim();
      const pass = document.getElementById("adminPasswordInput").value;
      if (!email || !pass) return;
      const btn = document.getElementById("adminLoginSubmitBtn");
      beginLoginReadDiagnostics_();
      try {
        setButtonBusy(btn, true, "驗證 Firebase 登入中...");
        setLoading(true, "載入登入元件並驗證 Firebase 帳號...");
        await ensureFirebaseInitialized_();
        await loginWithFirebase(email, pass);
        const diagnostics = finishLoginReadDiagnostics_();
        const readSummary = loginReadDiagnosticToast_(diagnostics);
        const requestSync = state.pendingBookingRequestSyncResult || { synced: 0, failed: 0 };
        if (requestSync.failed) showToast(`已登入，但客戶異動申請同步失敗；請確認 Apps Script 已更新部署。${readSummary}`, true);
        else if (requestSync.synced) showToast(`已登入並同步 ${requestSync.synced} 筆客戶異動申請。${readSummary}`);
        else showToast(`已登入馥語美學後台。${readSummary}`);
      } catch (err) {
        const diagnostics = finishLoginReadDiagnostics_();
        const readSummary = loginReadDiagnosticToast_(diagnostics);
        showToast(`${firebaseAuthErrorMessage(err)}${readSummary ? "。" + readSummary : ""}`, true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    function firebaseAuthErrorMessage(err) {
      const code = String(err && err.code || "");
      const map = { "auth/invalid-credential": "Email 或密碼錯誤", "auth/invalid-login-credentials": "Email 或密碼錯誤", "auth/user-not-found": "找不到此 Firebase 帳號", "auth/wrong-password": "Email 或密碼錯誤", "auth/too-many-requests": "登入嘗試過多，請稍後再試", "auth/network-request-failed": "網路連線失敗，請稍後再試" };
      return map[code] || (err && err.message) || "Firebase 登入失敗";
    }

    async function loginWithFirebase(email, pass) {
      if (!fuyuFirebaseAuth) throw new Error("Firebase 尚未初始化，請重新整理頁面");
      const cred = await measureLoginStage_("Firebase Auth 登入", () => fuyuFirebaseAuth.signInWithEmailAndPassword(email, pass));
      const snap = await measureLoginStage_("Apps Script 管理員快照", () => apiPost({ action: "verifyAdminAndLoadAll" }));
      if (loginReadDiagnostics_ && snap && snap.readDiagnostics) loginReadDiagnostics_.server = snap.readDiagnostics;
      state.isAdmin = true;
      state.adminFirebaseUser = cred.user;
      state.adminPassword = "";
      sessionStorage.removeItem("fuyu_admin_pass");
      await measureLoginStage_("套用管理員快照", async () => applyAdminSnapshot(snap));
      document.getElementById("adminLoginPage").classList.add("hidden");
      document.getElementById("customerView").classList.add("hidden");
      document.getElementById("adminView").classList.remove("hidden");
      try { const _w = document.getElementById("adminMainNavWrap"); if (_w) _w.classList.remove("hidden"); } catch (_) {}
      document.getElementById("adminHeaderActions").classList.remove("hidden");
      document.getElementById("modeSubtitle").textContent = "管理員模式（Firebase）";
      switchAdminTab("home");

      // 快照已經包含可用資料；次要的 Firestore 同步在背景更新，不阻擋進入後台。
      Promise.allSettled([
        syncInitialBookingsFromFirestore_(),
        syncPendingBookingRequestsToFirestore_(Array.isArray(snap && snap.pendingRequests) ? snap.pendingRequests : undefined)
      ]).then((results) => {
        const failed = results.some((r) => r.status === "rejected" || (r.status === "fulfilled" && r.value && r.value.failed));
        if (failed) showToast("已登入；部分即時資料同步失敗，請稍後使用同步功能重試", true);
      });
    }

    // 增量刷新（比對 dataVersion，資料未變動時免下載完整快照；forceRefresh=true 時強制重載試算表）
    async function refreshAdminData(forceRefresh = false, silent = false) {
      if (!state.adminPassword && !state.adminFirebaseUser) return;
      try {
        if (!silent) {
          setLoading(true, forceRefresh ? "重新讀取完整資料..." : "檢查更新中...");
        }
        const res = await apiPost({
          action: "getAdminDeltaSync",
          password: state.adminPassword,
          clientVersion: forceRefresh ? "" : (state.dataVersion || ""),
          forceRefresh: !!forceRefresh
        });
        if (res && res.unchanged) {
          let requestSync = state.pendingBookingRequestSyncResult || { synced: 0, failed: 0 };
          if (requestSync.failed || !Array.isArray(state.pendingBookingRequests)) {
            requestSync = await syncPendingBookingRequestsToFirestore_(Array.isArray(state.pendingBookingRequests) ? state.pendingBookingRequests : undefined);
          }
          updateLastSyncDisplay(formatNowTimeStr());
          if (!silent) {
            if (requestSync.failed) showToast("一般資料已是最新，但客戶異動申請同步失敗；請確認 Apps Script 已更新部署", true);
            else if (requestSync.queued) showToast(`${requestSync.queued} 筆客戶異動由 Apps Script 佇列處理`);
            else showToast("已是最新，無需更新");
          }
          return;
        }
        applyAdminSnapshot(res);
        const syncTasks = [syncInitialBookingsFromFirestore_(forceRefresh)];
        if (adminFirestoreLoaded_.customers) syncTasks.push(syncCustomersFromFirestore_(forceRefresh));
        if (adminFirestoreLoaded_.catalog) syncTasks.push(syncCatalogFromFirestore_(forceRefresh));
        if (adminFirestoreLoaded_.blockedSlots) syncTasks.push(syncBlockedSlotsFromFirestore_(forceRefresh));
        await Promise.all(syncTasks);
        const requestSync = await syncPendingBookingRequestsToFirestore_(Array.isArray(res && res.pendingRequests) ? res.pendingRequests : undefined);
        if (!silent) {
          if (requestSync.failed) showToast("一般資料已更新，但客戶異動申請同步失敗；請確認 Apps Script 已更新部署", true);
          else if (requestSync.queued) showToast(`${requestSync.queued} 筆客戶異動由 Apps Script 佇列處理`);
          else showToast(forceRefresh ? "已重整完成" : "已是最新");
        }
      } catch (err) {
        if (!silent) showToast(err.message || "同步失敗", true);
      } finally {
        if (!silent) setLoading(false);
      }
    }

    async function logoutAdmin() {
      try { if (fuyuFirebaseAuth) await fuyuFirebaseAuth.signOut(); } catch (_) {}
      state.isAdmin = false;
      state.adminFirebaseUser = null;
      state.adminPassword = "";
      state.dataVersion = "";
      adminFirestoreSessionGeneration_++;
      Object.keys(adminFirestoreLoaded_).forEach(key => { adminFirestoreLoaded_[key] = false; adminFirestoreLoadedAt_[key] = 0; adminFirestorePromises_[key] = null; });
      sessionStorage.removeItem("fuyu_admin_pass");
      try { localStorage.removeItem(ADMIN_LOCAL_CACHE_KEY); } catch (_) {}
      if (document.getElementById("adminEmailInput")) document.getElementById("adminEmailInput").value = "";
      document.getElementById("adminPasswordInput").value = "";
      showAdminLoginPage();
    }

    function getCustomerCompletedBookings(cust) {
      if (!cust) return [];
      return state.bookings
        .filter(b =>
          b.status === "已完成" &&
          (
            (b.customerId && String(b.customerId) === String(cust.id)) ||
            (!b.customerId && String(b.customerName || "").trim() === String(cust.name || "").trim())
          )
        )
        .sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`));
    }

    function getCustomerEffectiveVisitCount(cust) {
      if (!cust) return 0;
      const completedCount = getCustomerCompletedBookings(cust).length;
      const storedCount = safeNumber(cust.visitCount, 0);
      return Math.max(completedCount, storedCount);
    }

    
    function mergeBookingsIntoState(extraBookings) {
      const map = {};
      (state.bookings || []).forEach(b => { if (b && b.id) map[String(b.id)] = b; });
      (extraBookings || []).forEach(b => { if (b && b.id) map[String(b.id)] = b; });
      state.bookings = Object.keys(map).map(k => map[k]);
    }

    function isDateInSnapshotWindow(dateStr) {
      const meta = state.snapshotMeta;
      if (!meta || !meta.bookingFrom || !meta.bookingTo) return true; // 舊快取無 meta 時不擋
      const d = String(dateStr || "").trim();
      if (!d) return true;
      return d >= meta.bookingFrom && d <= meta.bookingTo;
    }

    async function writeBookingToFirestore_(payload, previousBooking) {
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) throw new Error("Firebase 登入狀態已失效，請重新登入");
      const id = String(payload.id || ("BK" + Date.now() + Math.random().toString(36).slice(2, 7))).trim();
      const booking = bookingForFirestore_({
        ...payload, id,
        createdAt: String((previousBooking && previousBooking.createdAt) || new Date().toISOString())
      });
      delete booking.forceBlocked;
      payload.id = id;
      const bookingIdInput = document.getElementById("bk_id");
      if (bookingIdInput) bookingIdInput.value = id;
      const clientRequestStartedAt = loginPerfNow_();
      const result = await apiPost({ action: "saveBookingAdmin", payload: booking });
      if (result && result.performance) {
        console.info("[馥語美學] 預約儲存效能", {
          clientRoundTripMs: Math.round(loginPerfNow_() - clientRequestStartedAt),
          server: result.performance
        });
      }
      applyBookingSaveResult(result);
      // GAS saveBookingAdmin 已在同一筆寫入請求中留下永久操作紀錄；
      // applyBookingSaveResult 已更新並重繪相關畫面，不再重複 renderHomeTab。
      return result.booking || booking;
    }

    async function deleteBookingFromFirestore_(booking, syncCustomerPortal = true) {
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) throw new Error("Firebase 登入狀態已失效，請重新登入");
      if (!booking || !booking.id) throw new Error("找不到預約編號，無法刪除");
      if (syncCustomerPortal) {
        const deleteRequestStartedAt = loginPerfNow_();
        const result = await apiPost({ action: "deleteBookingPortalMirrorAdmin", bookingId: String(booking.id) });
        if (result && result.performance) {
          console.info("[馥語美學] 預約刪除效能", {
            clientRoundTripMs: Math.round(loginPerfNow_() - deleteRequestStartedAt),
            server: result.performance
          });
        }
        if (result && result.dataVersion) state.dataVersion = String(result.dataVersion);
      }
      state.bookings = (state.bookings || []).filter(b => String(b.id) !== String(booking.id));
      renderHomeTab();
      // GAS 刪除端已同步寫入操作紀錄，避免刪除後再多等一次 log API。
    }

    function bookingForFirestore_(booking) {
      const out = { ...(booking || {}) };
      out.id = String(out.id || "").trim();
      out.date = String(out.date || "");
      out.startTime = String(out.startTime || "");
      out.endTime = String(out.endTime || "");
      out.updatedAt = new Date().toISOString();
      return out;
    }

    function bookingFromFirestore_(doc) {
      const d = doc.data ? doc.data() : {};
      return { id: String(d.id || doc.id || ""), ...d };
    }

    async function loadBookingsFromFirestoreRange_(from, to) {
      if (!state.bookingsFirestoreReady) throw new Error("Firestore 預約尚未完成受控切換");
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) throw new Error("Firebase 尚未登入");
      const ref = fuyuFirebaseDb.collection("bookings");
      let snap = await measureLoginRead_(`bookings.date-range ${from}..${to}`, () => ref.where("date", ">=", from).where("date", "<=", to).get());
      let rows = [];
      // 已刪除的預約在 Firestore 以 projectionDeleted 標記（tombstone）保留版本，讀取時必須排除，否則重新整理後會「復活」。
      snap.forEach(doc => { const row = bookingFromFirestore_(doc); if (row.projectionDeleted !== true) rows.push(row); });
      // 歷史資料由受控的 Apps Script 分批回填工具匯入；登入／瀏覽日期時不自動播種或寫入整批文件。
      return rows;
    }

    async function replaceBookingsFromFirestoreRange_(from, to) {
      const rows = await loadBookingsFromFirestoreRange_(from, to);
      const keep = (state.bookings || []).filter(b => String(b.date || "") < from || String(b.date || "") > to);
      state.bookings = keep.concat(rows);
      renderHomeTab();
      return rows;
    }

    async function ensureBookingsForDate(dateStr, silent) {
      const d = String(dateStr || "").trim();
      if (!d || (!state.adminPassword && !state.adminFirebaseUser)) return false;
      if (!state.bookingsFirestoreReady && isDateInSnapshotWindow(d)) return true;
      const ym = d.slice(0, 7);
      const from = ym + "-01";
      const lastDay = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
      const to = ym + "-" + String(lastDay).padStart(2, "0");
      const key = from + "|" + to;
      if (state.bookingRangeLoaded && state.bookingRangeLoaded[key]) return true;
      state.bookingFirestoreLoaded = state.bookingFirestoreLoaded || {};
      if (state.bookingFirestoreLoaded[key]) return true;
      if (bookingRangeReadPromises_[key]) return bookingRangeReadPromises_[key];

      const promise = (async () => {
        try {
          if (!silent) setLoading(true, "載入該月歷史預約...");
          try {
            const firestoreRows = await loadBookingsFromFirestoreRange_(from, to);
            const keep = (state.bookings || []).filter(b => String(b.date || "") < from || String(b.date || "") > to);
            state.bookings = keep.concat(firestoreRows);
          } catch (firestoreErr) {
            console.warn("Firestore 預約讀取失敗，改用 Apps Script fallback", firestoreErr);
            const res = await apiPost({
              action: "loadAdminBookingsRangeAdmin",
              password: state.adminPassword,
              rangeFrom: from,
              rangeTo: to
            });
            const fallbackRows = Array.isArray(res.bookings) ? res.bookings : [];
            const keepFallback = (state.bookings || []).filter(b => String(b.date || "") < from || String(b.date || "") > to);
            state.bookings = keepFallback.concat(fallbackRows);
          }
          if (!state.bookingRangeLoaded) state.bookingRangeLoaded = {};
          state.bookingRangeLoaded[key] = true;
          state.bookingFirestoreLoaded[key] = true;
          if (state.snapshotMeta) {
            if (!state.snapshotMeta.bookingFrom || from < state.snapshotMeta.bookingFrom) state.snapshotMeta.bookingFrom = from;
            if (!state.snapshotMeta.bookingTo || to > state.snapshotMeta.bookingTo) state.snapshotMeta.bookingTo = to;
          }
          return true;
        } catch (err) {
          if (!silent) showToast(err.message || "載入歷史預約失敗", true);
          return false;
        } finally {
          if (!silent) setLoading(false);
          if (bookingRangeReadPromises_[key] === promise) delete bookingRangeReadPromises_[key];
        }
      })();
      bookingRangeReadPromises_[key] = promise;
      return promise;
    }

    function firestoreBusinessFieldsEqual_(a, b, fields) {
      return (fields || []).every(key => {
        const left = a && a[key] != null ? a[key] : "";
        const right = b && b[key] != null ? b[key] : "";
        return String(left) === String(right);
      });
    }

    async function ensureAdminFirestoreLoaded_(key, loader, forceRefresh = false) {
      if (!fuyuFirebaseDb || !state.isAdmin) throw new Error("Firebase 管理員連線尚未就緒，請重新登入後再試");
      if (!forceRefresh && adminFirestoreLoaded_[key] && (Date.now() - Number(adminFirestoreLoadedAt_[key] || 0)) < ADMIN_FIRESTORE_CACHE_TTL_MS) return;
      if (adminFirestorePromises_[key]) return adminFirestorePromises_[key];
      const generation = adminFirestoreSessionGeneration_;
      const promise = Promise.resolve().then(loader).then((result) => {
        if (generation === adminFirestoreSessionGeneration_ && state.isAdmin) { adminFirestoreLoaded_[key] = true; adminFirestoreLoadedAt_[key] = Date.now(); }
        return result;
      }).finally(() => { if (adminFirestorePromises_[key] === promise) adminFirestorePromises_[key] = null; });
      adminFirestorePromises_[key] = promise;
      return promise;
    }

    // 會員主檔來自 Apps Script 的 Google 試算表管理快照；此處不再讀取 Firestore customers。
    function syncCustomersFromFirestore_() {
      adminFirestoreLoaded_.customers = true;
      adminFirestoreLoadedAt_.customers = Date.now();
      return Promise.resolve(Array.isArray(state.customers) ? state.customers : []);
    }

    async function saveCustomerProfileToSheet_(data) {
      if (!state.isAdmin || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) {
        throw new Error("Firebase 管理員登入狀態已失效，請重新登入");
      }
      const result = await apiPost({ action: "saveCustomerAdmin", data: data || {} });
      await applyMutationResult(result, { customerId: String((data || {}).id || "") });
      const saved = (state.customers || []).find(c => String(c.id) === String((data || {}).id));
      if (!saved) throw new Error("會員資料已送出，但回傳資料未包含該會員；請重新同步確認");
      return saved;
    }

    async function deleteCustomerProfileFromSheet_(customer, confirmName) {
      if (!state.isAdmin || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) {
        throw new Error("Firebase 管理員登入狀態已失效，請重新登入");
      }
      const result = await apiPost({
        action: "deleteCustomerAdmin",
        payload: { customerId: String(customer && customer.id || ""), confirmName: String(confirmName || "") }
      });
      await applyMutationResult(result);
      return result;
    }

    function normalizeCatalogForFirestore_(item) {
      return {
        id: String(item.id || ("CAT" + Date.now() + Math.random().toString(36).slice(2, 6))),
        category: String(item.category || "其他"), name: String(item.name || ""),
        price: safeNumber(item.price, 0), duration: safeNumber(item.duration, 30),
        active: item.active !== false, customerVisible: item.customerVisible !== false,
        itemType: String(item.itemType || "服務"), updatedAt: new Date().toISOString()
      };
    }
    function normalizeBlockedForFirestore_(item) {
      return {
        id: String(item.id || ("BLK" + Date.now() + Math.random().toString(36).slice(2, 6))),
        date: String(item.date || ""), startTime: String(item.startTime || ""),
        endTime: String(item.endTime || ""), fullDay: !!item.fullDay,
        reason: String(item.reason || "不可預約"), updatedAt: new Date().toISOString()
      };
    }
    async function logFirebaseOperation_(action, detail, before, after) {
      try {
        await apiPost({ action: "logFirebaseOperation", payload: {
          action: action, detail: detail, beforeValue: JSON.stringify(before || {}).slice(0, 160),
          afterValue: JSON.stringify(after || {}).slice(0, 160)
        }});
      } catch (err) { console.warn("Firebase 設定操作紀錄寫入失敗", err); }
    }
    function syncCatalogFromFirestore_(forceRefresh = false) {
      return ensureAdminFirestoreLoaded_("catalog", loadCatalogFromFirestore_, forceRefresh);
    }
    async function loadCatalogFromFirestore_() {
      if (!fuyuFirebaseDb || !state.isAdmin) return;
      const catRef = fuyuFirebaseDb.collection("catalog");
      const catSnap = await measureLoginRead_("catalog.collection.get", () => catRef.get());
      if (catSnap.empty) {
        state.catalog = (state.catalog || []).map(item => normalizeCatalogForFirestore_(item));
        if (state.catalog.length) {
          const batch = fuyuFirebaseDb.batch();
          state.catalog.forEach(item => batch.set(catRef.doc(item.id), item, { merge: true }));
          await batch.commit();
        }
      } else {
        state.catalog = []; catSnap.forEach(doc => state.catalog.push({ id: doc.id, ...doc.data() }));
      }
      renderCatalogTab();
    }
    function syncBlockedSlotsFromFirestore_(forceRefresh = false) {
      return ensureAdminFirestoreLoaded_("blockedSlots", loadBlockedSlotsFromFirestore_, forceRefresh);
    }
    async function loadBlockedSlotsFromFirestore_() {
      if (!fuyuFirebaseDb || !state.isAdmin) return;
      const blkRef = fuyuFirebaseDb.collection("blockedSlots");
      const blkSnap = await measureLoginRead_("blockedSlots.collection.get", () => blkRef.get());
      blockedSlotsCollectionKnownEmpty_ = !!blkSnap.empty;
      if (blkSnap.empty) {
        state.blockedSlots = (state.blockedSlots || []).map(item => normalizeBlockedForFirestore_(item));
        if (state.blockedSlots.length) {
          const batch = fuyuFirebaseDb.batch();
          state.blockedSlots.forEach(item => batch.set(blkRef.doc(item.id), item, { merge: true }));
          await batch.commit();
          blockedSlotsCollectionKnownEmpty_ = false;
        }
      } else {
        state.blockedSlots = []; blkSnap.forEach(doc => state.blockedSlots.push({ id: doc.id, ...doc.data() }));
      }
      renderBlockedSlotsTab();
    }
    async function refreshBlockedSlotsForDate_(dateStr) {
      const date = String(dateStr || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("請先選擇有效預約日期");
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) throw new Error("Firebase 尚未登入");
      if (blockedDateReadPromises_[date]) return blockedDateReadPromises_[date];
      const promise = (async () => {
        const loadingGeneration = ++blockedDateLoadingGeneration_;
        setLoading(true, "確認當日最新禁約時段...");
        try {
          const snap = await fuyuFirebaseDb.collection("blockedSlots").where("date", "==", date).get();
          const rows = [];
          snap.forEach(doc => rows.push({ id: doc.id, ...doc.data() }));
          const legacyRows = (state.blockedSlots || []).filter(item => String(item.date || "") === date);
          if (!rows.length && legacyRows.length) {
            // 只有日期查無資料但快照有舊列時，額外確認集合是否完全空白；全空時沿用既有相容播種。
            // 每次都以 limit(1) 重新確認集合是否真的全空，避免快取的空集合狀態過期；最多只額外讀取 1 份文件。
            const probe = await fuyuFirebaseDb.collection("blockedSlots").limit(1).get();
            blockedSlotsCollectionKnownEmpty_ = !!probe.empty;
            if (blockedSlotsCollectionKnownEmpty_) {
              const normalizedSlots = (state.blockedSlots || []).map(item => normalizeBlockedForFirestore_(item));
              if (normalizedSlots.length) {
                const batch = fuyuFirebaseDb.batch();
                normalizedSlots.forEach(item => { if (item.id) batch.set(fuyuFirebaseDb.collection("blockedSlots").doc(item.id), item, { merge: true }); });
                await batch.commit();
                blockedSlotsCollectionKnownEmpty_ = false;
              }
              state.blockedSlots = normalizedSlots;
              normalizedSlots.filter(item => String(item.date || "") === date).forEach(item => rows.push(item));
            }
          }
          // 日期查詢結果為準，可清除別人已刪除的快照列；空集合則已先以快照相容播種。
          state.blockedSlots = (state.blockedSlots || []).filter(item => String(item.date || "") !== date).concat(rows);
          return rows;
        } finally { if (loadingGeneration === blockedDateLoadingGeneration_) setLoading(false); }
      })();
      blockedDateReadPromises_[date] = promise;
      try { return await promise; }
      finally { if (blockedDateReadPromises_[date] === promise) delete blockedDateReadPromises_[date]; }
    }
    async function requireAdminFirestoreData_(keys, loadingText, forceRefresh = false) {
      const needed = (keys || []).filter(key => forceRefresh || !adminFirestoreLoaded_[key] || (Date.now() - Number(adminFirestoreLoadedAt_[key] || 0)) >= ADMIN_FIRESTORE_CACHE_TTL_MS);
      if (!needed.length) return true;
      setLoading(true, loadingText || "載入必要資料...");
      const loaders = {
        customers: syncCustomersFromFirestore_,
        catalog: syncCatalogFromFirestore_,
        blockedSlots: syncBlockedSlotsFromFirestore_
      };
      try {
        await Promise.all(needed.map(key => loaders[key] ? loaders[key](forceRefresh) : Promise.resolve()));
        return true;
      } catch (err) {
        showToast(err.message || "必要資料載入失敗，請稍後重試", true);
        return false;
      } finally {
        setLoading(false);
      }
    }
    async function saveCatalogToFirestore_(item) {
      const x = normalizeCatalogForFirestore_(item);
      const before = (state.catalog || []).find(i => String(i.id) === x.id) || {};
      const catalogFields = ["id", "category", "name", "price", "duration", "active", "customerVisible", "itemType"];
      if (Object.keys(before).length && firestoreBusinessFieldsEqual_(before, x, catalogFields)) return before;
      await fuyuFirebaseDb.collection("catalog").doc(x.id).set(x, { merge: true });
      state.catalog = (state.catalog || []).filter(i => String(i.id) !== x.id).concat(x);
      await logFirebaseOperation_(Object.keys(before).length ? "更新服務價目表" : "新增服務價目表", `項目：${x.name}`, before, x);
      renderCatalogTab(); return x;
    }
    async function deleteCatalogFromFirestore_(itemId) {
      const before = (state.catalog || []).find(i => String(i.id) === String(itemId)) || {};
      await fuyuFirebaseDb.collection("catalog").doc(String(itemId)).delete();
      state.catalog = (state.catalog || []).filter(i => String(i.id) !== String(itemId));
      await logFirebaseOperation_("刪除服務價目表", `項目：${before.name || itemId}`, before, {});
      renderCatalogTab();
    }
    async function saveBlockedToFirestore_(payload) {
      const x = normalizeBlockedForFirestore_(payload);
      const before = (state.blockedSlots || []).find(i => String(i.id) === x.id) || null;
      const blockedFields = ["id", "date", "startTime", "endTime", "fullDay", "reason"];
      if (before && firestoreBusinessFieldsEqual_(before, x, blockedFields)) return before;
      await fuyuFirebaseDb.collection("blockedSlots").doc(x.id).set(x, { merge: true });
      state.blockedSlots = (state.blockedSlots || []).filter(i => String(i.id) !== x.id).concat(x);
      await logFirebaseOperation_(before ? "更新不可預約時段" : "新增不可預約時段", `${x.date} ${x.fullDay ? "整天" : x.startTime + "-" + x.endTime}`, before || {}, x);
      renderBlockedSlotsTab(); return x;
    }
    async function deleteBlockedFromFirestore_(itemId) {
      const before = (state.blockedSlots || []).find(i => String(i.id) === String(itemId)) || {};
      await fuyuFirebaseDb.collection("blockedSlots").doc(String(itemId)).delete();
      state.blockedSlots = (state.blockedSlots || []).filter(i => String(i.id) !== String(itemId));
      await logFirebaseOperation_("刪除不可預約時段", `${before.date || ""}`, before, {});
      renderBlockedSlotsTab();
    }

    async function syncInitialBookingsFromFirestore_(forceRefresh = false) {
      if (!state.bookingsFirestoreReady) return;
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) return;
      const ym = String(state.selectedDate || formatTodayStr()).slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(ym)) return;
      const from = ym + "-01";
      const lastDay = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
      const to = ym + "-" + String(lastDay).padStart(2, "0");
      const key = from + "|" + to;
      if (!forceRefresh && state.bookingInitialSyncKey === key) return;
      try {
        await replaceBookingsFromFirestoreRange_(from, to);
        state.bookingInitialSyncKey = key;
        state.bookingRangeLoaded = state.bookingRangeLoaded || {};
        state.bookingFirestoreLoaded = state.bookingFirestoreLoaded || {};
        state.bookingRangeLoaded[key] = true;
        state.bookingFirestoreLoaded[key] = true;
      } catch (err) {
        console.warn("Firestore 初始預約讀取失敗，保留 Apps Script 快照", err);
      }
    }

    function bookingRequestSyncKey_(request) {
      const raw = [request.bookingId, request.status, request.note, request.date, request.startTime, request.requestedDate, request.requestedStartTime].join("\u001f");
      let hash = 2166136261;
      for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return "CRQ2-" + (hash >>> 0).toString(36);
    }

    // 只同步 Apps Script 回傳的少量待審核列；逐筆交易避免把已核准狀態覆寫回舊申請。
    async function syncPendingBookingRequestsToFirestore_(providedRequests) {
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) return { synced: 0, failed: 0 };
      let requests;
      if (Array.isArray(providedRequests)) {
        requests = providedRequests;
      } else {
        let response;
        try {
          // 舊版 Apps Script 相容 fallback；新版快照已含 pendingRequests，不會再多掃一次工作表。
          response = await apiPost({ action: "loadPendingBookingRequestsAdmin", password: state.adminPassword });
        } catch (err) {
          console.warn("讀取客戶預約異動申請失敗", err);
          const result = { synced: 0, failed: 1 };
          state.pendingBookingRequestSyncResult = result;
          return result;
        }
        requests = Array.isArray(response && response.requests) ? response.requests : [];
      }
      state.pendingBookingRequests = requests;
      pendingRequestsLoadedAt_ = Date.now();
      const result = { synced: 0, queued: requests.length, failed: 0, source: "apps-script-outbox" };
      state.pendingBookingRequestSyncResult = result;
      return result;
    }

    function applyAdminSnapshot(snap, fromLocalCache = false) {
      if (!snap || typeof snap !== "object") return false;
      setTimeout(() => bindMoneyInputs(document), 0);
      if (snap.dataVersion) {
        const incomingVersion = String(snap.dataVersion);
        const priorVersion = String(state.dataVersion || "");
        // 首次載入或版本不同時都要丟棄期間報表，避免新增套票後仍沿用舊營收。
        if (!priorVersion || incomingVersion !== priorVersion) {
          state.financeReport = null;
          state.financeReportKey = "";
          state.financeReportPromise = null;
          state.financeReportLoadingKey = "";
          state.financeReportToken = (state.financeReportToken || 0) + 1;
        }
        state.dataVersion = incomingVersion;
      }
      if (Object.prototype.hasOwnProperty.call(snap, "snapshotMeta")) state.snapshotMeta = snap.snapshotMeta || null;
      if (Object.prototype.hasOwnProperty.call(snap, "bookingsFirestoreReady")) state.bookingsFirestoreReady = snap.bookingsFirestoreReady === true;
      if (Object.prototype.hasOwnProperty.call(snap, "pendingRequests")) state.pendingBookingRequests = Array.isArray(snap.pendingRequests) ? snap.pendingRequests : [];
      state.webAppUrl = snap.webAppUrl || state.webAppUrl || "";
      if (Object.prototype.hasOwnProperty.call(snap, "analytics")) {
        state.analytics = snap.analytics || null;
        state.analyticsNeedsRefresh = false;
        state.analyticsRefreshFromVersion = "";
      }
      // 寫入成功後回傳的完整快照應含 bookings／customers；若缺核心欄位視為不完整
      if (Object.prototype.hasOwnProperty.call(snap, "catalog")) state.catalog = snap.catalog || [];
      if (Object.prototype.hasOwnProperty.call(snap, "customers")) {
        state.customers = (snap.customers || []).map(c => ({
          ...c,
          lineDisplayName: sanitizeLineDisplayName(c.lineDisplayName)
        }));
      }
      if (Object.prototype.hasOwnProperty.call(snap, "bookings")) {
        state.bookings = snap.bookings || [];
        // 全量／首包替換時重設「已補載月份」標記
        state.bookingRangeLoaded = {};
        state.bookingFirestoreLoaded = {};
        state.bookingInitialSyncKey = "";
      }
      if (Object.prototype.hasOwnProperty.call(snap, "transactions")) state.transactions = snap.transactions || [];
      if (Object.prototype.hasOwnProperty.call(snap, "expenses")) state.expenses = snap.expenses || [];
      if (Object.prototype.hasOwnProperty.call(snap, "packages")) state.packages = snap.packages || [];
      if (Object.prototype.hasOwnProperty.call(snap, "packageCatalog")) state.packageCatalog = snap.packageCatalog || [];
      if (Object.prototype.hasOwnProperty.call(snap, "tagCatalog")) state.tagCatalog = snap.tagCatalog || state.tagCatalog || [];
      if (Object.prototype.hasOwnProperty.call(snap, "blockedSlots")) state.blockedSlots = snap.blockedSlots || [];
      if (Object.prototype.hasOwnProperty.call(snap, "siteSettings")) state.siteSettings = snap.siteSettings || { onlineBookingEnabled: false, noticeText: "" };
      if (Object.prototype.hasOwnProperty.call(snap, "consultQuestions")) state.consultQuestions = snap.consultQuestions || state.consultQuestions || [];
      if (Object.prototype.hasOwnProperty.call(snap, "consultations")) state.consultations = snap.consultations || [];
      if (Object.prototype.hasOwnProperty.call(snap, "consultationLogs")) state.consultationLogs = snap.consultationLogs || [];
      if (Object.prototype.hasOwnProperty.call(snap, "operationLogs")) state.operationLogs = snap.operationLogs || [];
      if (Object.prototype.hasOwnProperty.call(snap, "coupons")) state.coupons = getVisibleCoupons(snap.coupons || []);
      if (Object.prototype.hasOwnProperty.call(snap, "couponRules")) state.couponRules = snap.couponRules || {};
      renderOperationLogs();
      if (document.getElementById("consultQuestionEditorList")) renderConsultQuestionEditor();

      state.customers.forEach(c => {
        c.visitCount = getCustomerEffectiveVisitCount(c);
      });

      if (!fromLocalCache) {
        updateLastSyncDisplay(formatNowTimeStr());
      }

      populateFinanceYearPicker();
      renderHomeTab();
      renderDashboardTab();
      renderCustomersTab();
      refreshSelectedCustomerDetailFromState_();
      renderCouponsTab();
      renderFinanceTab();
      // 結算／退回後若目前停留在帳務「套票」分頁，立即重繪套票堂數，不需手動同步。
      if (state.financeSubTab === "packages" && typeof renderPackagesFinanceList === "function") {
        renderPackagesFinanceList();
      }
      renderCatalogTab();
      renderBlockedSlotsTab();
      // 維持目前選取的日期明細，避免存檔後右側當日列表看起來「沒更新」
      if (state.selectedDate) {
        try {
          if (typeof renderCalendarGrid === "function") renderCalendarGrid();
          if (typeof renderDayBookings === "function") renderDayBookings();
        } catch (_) {}
      }
      return true;
    }

    // 寫入操作的局部結果套用器：只更新伺服器明確回傳的資料，不覆蓋未載入的本地資料。
    function applyAdminPatch(result) {
      if (!result || !result.partialUpdate || !result.patch) return false;
      const patch = result.patch || {};
      if (result.dataVersion) {
        const incomingVersion = String(result.dataVersion);
        const priorVersion = String(state.dataVersion || "");
        if (!priorVersion || incomingVersion !== priorVersion) {
          const analyticsRelevant = ["customers", "bookings", "transactions", "expenses", "packages"]
            .some(key => Object.prototype.hasOwnProperty.call(patch, key));
          if (analyticsRelevant) {
            state.analyticsNeedsRefresh = true;
            state.analyticsRefreshFromVersion = priorVersion || state.analyticsRefreshFromVersion || "";
          }
          // 僅財務相關 patch 使期間報表失效；優惠券狀態異動不必重讀帳務。
          if (analyticsRelevant) {
            state.financeReport = null;
            state.financeReportKey = "";
            state.financeReportPromise = null;
            state.financeReportLoadingKey = "";
            state.financeReportToken = (state.financeReportToken || 0) + 1;
          }
        }
        state.dataVersion = incomingVersion;
      }
      function removeById(key, idKey, removeIds) {
        if (!Array.isArray(removeIds) || !removeIds.length) return;
        const removeSet = new Set(removeIds.map(id => String(id || "")));
        state[key] = (Array.isArray(state[key]) ? state[key] : []).filter(row => !removeSet.has(String(row && row[idKey] || "")));
      }
      function mergeById(key, idKey, rows, visibleFilter) {
        if (!Array.isArray(rows)) return;
        const old = Array.isArray(state[key]) ? state[key].slice() : [];
        const index = {};
        old.forEach((x, i) => { index[String(x && x[idKey] || '')] = i; });
        rows.forEach(row => {
          const id = String(row && row[idKey] || '');
          if (!id) return;
          const next = visibleFilter ? visibleFilter(row) : row;
          if (next == null) return;
          if (Object.prototype.hasOwnProperty.call(index, id)) old[index[id]] = { ...old[index[id]], ...next };
          else { index[id] = old.length; old.push(next); }
        });
        state[key] = old;
      }
      mergeById('customers', 'id', patch.customers, c => ({ ...c, lineDisplayName: sanitizeLineDisplayName(c.lineDisplayName) }));
      removeById('bookings', 'id', patch.removeBookings);
      mergeById('bookings', 'id', patch.bookings);
      mergeById('packages', 'id', patch.packages);
      mergeById('transactions', 'id', patch.transactions);
      removeById('coupons', 'couponId', patch.removeCoupons);
      mergeById('coupons', 'couponId', patch.coupons, c => isAnniversaryCoupon(c) ? null : c);
      (state.customers || []).forEach(c => { c.visitCount = getCustomerEffectiveVisitCount(c); });
      try { renderHomeTab(); } catch (_) {}
      try { renderCustomersTab(); refreshSelectedCustomerDetailFromState_(); } catch (_) {}
      try {
        const dashboardTab = document.getElementById("tab-dashboard");
        if (dashboardTab && !dashboardTab.classList.contains("hidden") && state.analyticsNeedsRefresh) {
          ensureDashboardAnalyticsFresh_().catch(err => showToast("數據分析更新失敗：" + (err.message || "請稍後重試"), true));
        }
      } catch (_) {}
      try {
        const financeTab = document.getElementById("tab-finance");
        if (!financeTab || !financeTab.classList.contains("hidden")) renderFinanceTab();
      } catch (_) {}
      try { renderCouponsTab(); } catch (_) {}
      try { if (state.financeSubTab === 'packages' && typeof renderPackagesFinanceList === 'function') renderPackagesFinanceList(); } catch (_) {}
      try { if (typeof renderCalendarGrid === 'function') renderCalendarGrid(); } catch (_) {}
      try { if (typeof renderDayBookings === 'function') renderDayBookings(); } catch (_) {}
      updateLastSyncDisplay(formatNowTimeStr());
      return true;
    }

    function applyMutationResult(result, probe) {
      // 舊版後端／未完整局部回應仍使用原本完整快照流程。
      if (result && result.partialUpdate && result.patch) {
        applyAdminPatch(result);
        if (probe && probe.bookingId && !(state.bookings || []).some(b => String(b.id) === String(probe.bookingId))) {
          return refreshAdminData(true, true);
        }
        if (probe && probe.customerId && !(state.customers || []).some(c => String(c.id) === String(probe.customerId))) {
          return refreshAdminData(true, true);
        }
        return Promise.resolve(true);
      }
      applyAdminSnapshot(result);
      return Promise.resolve(true);
    }

    /** 其他寫入操作仍使用完整快照；僅「儲存預約」改走單筆更新。 */
    async function ensureSnapshotFresh(snap, probe) {
      if (snap && snap.partialUpdate && snap.patch) applyAdminPatch(snap);
      else applyAdminSnapshot(snap);
      if (!probe) return;
      let ok = true;
      if (probe.bookingId) ok = (state.bookings || []).some(b => String(b.id) === String(probe.bookingId));
      if (ok && probe.customerId) ok = (state.customers || []).some(c => String(c.id) === String(probe.customerId));
      if (ok && probe.expectBookingGone) ok = !(state.bookings || []).some(b => String(b.id) === String(probe.expectBookingGone));
      if (!ok) await refreshAdminData(true, true);
    }

    /** 套用單筆預約儲存結果，避免為了確認一筆資料而下載整份後台快照。 */
    function applyBookingSaveResult(result) {
      // saveBookingAdmin 在退回結算時會回傳完整快照，讓套票／儲值／優惠券與帳務立即同步。
      if (result && result.ok && Array.isArray(result.packages) && Array.isArray(result.bookings)) {
        applyAdminSnapshot(result);
        try {
          renderFinanceTab();
          if (state.financeSubTab === "packages" && typeof renderPackagesFinanceList === "function") renderPackagesFinanceList();
        } catch (_) {}
        return true;
      }
      if (!result || !result.ok || !result.booking || !result.booking.id) {
        throw new Error((result && result.error) || "預約儲存結果不完整，請重新同步確認");
      }
      mergeBookingsIntoState([result.booking]);
      if (result.dataVersion) state.dataVersion = String(result.dataVersion);
      const counts = result.visitCounts || {};
      (state.customers || []).forEach(c => {
        const countKey = String(c.id || ("name:" + String(c.name || "").trim()));
        if (Object.prototype.hasOwnProperty.call(counts, countKey)) c.visitCount = Number(counts[countKey] || 0);
      });
      // 更新受影響的畫面，不寫入不完整的本地快照。
      try { renderHomeTab(); } catch (_) {}
      try { renderCustomersTab(); refreshSelectedCustomerDetailFromState_(); } catch (_) {}
      try { if (typeof renderCalendarGrid === "function") renderCalendarGrid(); } catch (_) {}
      try { if (typeof renderDayBookings === "function") renderDayBookings(); } catch (_) {}
      updateLastSyncDisplay(formatNowTimeStr());
      return true;
    }

    async function ensureDashboardAnalyticsFresh_() {
      if (!state.analyticsNeedsRefresh || !state.isAdmin) return null;
      if (state.analyticsRefreshPromise) return state.analyticsRefreshPromise;
      const clientVersion = String(state.analyticsRefreshFromVersion || "");
      const promise = apiPost({
        action: "getAdminDeltaSync",
        password: state.adminPassword,
        clientVersion: clientVersion,
        forceRefresh: false
      }).then(snap => {
        if (snap && snap.unchanged) {
          state.analyticsNeedsRefresh = false;
          state.analyticsRefreshFromVersion = "";
          return snap;
        }
        const incomingVersion = String(snap && snap.dataVersion || "");
        const currentVersion = String(state.dataVersion || "");
        if (currentVersion && incomingVersion && currentVersion !== incomingVersion) {
          // 讀取期間又有更新，避免舊快照覆蓋較新的局部資料；保留 dirty 標記供下次進入數據頁重試。
          state.analyticsRefreshFromVersion = incomingVersion;
          state.analyticsNeedsRefresh = true;
          return snap;
        }
        applyAdminSnapshot(snap);
        state.analyticsNeedsRefresh = false;
        state.analyticsRefreshFromVersion = "";
        return snap;
      }).finally(() => {
        if (state.analyticsRefreshPromise === promise) state.analyticsRefreshPromise = null;
      });
      state.analyticsRefreshPromise = promise;
      return promise;
    }

    async function switchAdminTab(tabName) {
      if (["customers", "coupons"].includes(tabName)) {
        setLoading(true, "載入會員資料...");
        try { await syncCustomersFromFirestore_(false); }
        catch (err) { showToast(err.message || "載入會員資料失敗", true); return; }
        finally { setLoading(false); }
      }
      const tabs = ["home", "dashboard", "customers", "coupons", "finance", "management"];
      tabs.forEach(t => {
        document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== tabName);
        const btn = document.getElementById(`nav-${t}`);
        if (btn) btn.className = `fy-admin-nav-btn px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold whitespace-nowrap shrink-0 ${t === tabName ? "tab-active" : "tab-inactive"}`;
        const mobileBtn = document.querySelector(`.mobile-admin-nav button[onclick="switchAdminTab('${t}')"]`);
        if (mobileBtn) mobileBtn.classList.toggle("active", t === tabName);
      });
      if (tabName === "management" && typeof switchManagementSubTab === "function") {
        // 預設開「價目」（含套票品項），並同步頂部按鈕顯示
        switchManagementSubTab("catalog");
      }
      if (tabName === "customers" && typeof renderCustomersTab === "function") renderCustomersTab();
      if (tabName === "dashboard" && typeof renderDashboardTab === "function") {
        renderDashboardTab();
        ensureDashboardAnalyticsFresh_().catch(err => showToast("數據分析更新失敗：" + (err.message || "請稍後重試"), true));
      }
      if (tabName === "coupons" && typeof renderCouponsTab === "function") renderCouponsTab();
      if (tabName === "finance" && typeof renderFinanceTab === "function") renderFinanceTab();
    }

        function downloadTextFile(filename, text, mime) {
      const blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    function toCsvValue(v) {
      const s = String(v == null ? "" : v);
      if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    }

    function exportAdminCsv(kind) {
      const stamp = new Date().toISOString().slice(0, 10);
      let headers = [];
      let rows = [];
      if (kind === "customers") {
        headers = ["id", "name", "nickname", "contact", "birthday", "balance", "visitCount", "tags", "privateNote", "lineDisplayName"];
        rows = (state.customers || []).map(c => headers.map(h => c[h]));
      } else if (kind === "packages") {
        headers = ["id", "customerId", "customerName", "name", "totalSessions", "usedSessions", "remainingSessions", "price", "expiresDate", "note", "createdAt"];
        rows = (state.packages || []).map(p => headers.map(h => p[h]));
      } else if (kind === "transactions") {
        headers = ["id", "customerId", "customerName", "type", "cashPaid", "pointsChange", "balanceAfter", "note", "time"];
        rows = (state.transactions || []).map(t => headers.map(h => t[h]));
      } else if (kind === "bookings") {
        headers = ["id", "customerId", "customerName", "date", "startTime", "endTime", "service", "finalPrice", "payMethod", "status", "note"];
        rows = (state.bookings || []).map(b => headers.map(h => b[h]));
      } else {
        return showToast("未知的匯出類型", true);
      }
      const lines = [headers.join(",")].concat(rows.map(r => r.map(toCsvValue).join(",")));
      // BOM for Excel
      downloadTextFile(`fuyu_${kind}_${stamp}.csv`, "\ufeff" + lines.join("\n"), "text/csv;charset=utf-8");
      showToast("已匯出 " + kind + " CSV");
    }

    function exportAdminFullBackup() {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const payload = {
        exportedAt: new Date().toISOString(),
        customers: state.customers || [],
        packages: state.packages || [],
        transactions: state.transactions || [],
        bookings: state.bookings || [],
        coupons: state.coupons || [],
        catalog: state.catalog || [],
        packageCatalog: state.packageCatalog || [],
        expenses: state.expenses || [],
        blockedSlots: state.blockedSlots || [],
        consultations: state.consultations || [],
        consultQuestions: state.consultQuestions || [],
        operationLogs: state.operationLogs || []
      };
      downloadTextFile(`fuyu_backup_${stamp}.json`, JSON.stringify(payload, null, 2), "application/json;charset=utf-8");
      showToast("已下載完整備份 JSON");
    }

    const MANAGEMENT_GROUPS = { product:["catalog","pkgcat"], booking:["blocked","settings"], member:["consult","tags"], audit:["logs","reports"] };
    function switchManagementGroup(group) {
      const defaults={product:"catalog",booking:"blocked",member:"consult",audit:"logs"};
      const key=MANAGEMENT_GROUPS[group]?group:"product";
      state.managementGroup=key;
      document.querySelectorAll("[data-mgmt-group]").forEach(b=>b.classList.toggle("active",b.dataset.mgmtGroup===key));
      document.querySelectorAll("#managementChildNav > button:not([aria-hidden='true'])").forEach(b=>{
        const id=b.id||"";
        const sub=id.includes("pkgcat")?"pkgcat":id.includes("reports")?"reports":id.includes("catalog")?"catalog":id.includes("blocked")?"blocked":id.includes("settings")?"settings":id.includes("consult")?"consult":id.includes("tags")?"tags":"logs";
        b.classList.toggle("hidden",!(MANAGEMENT_GROUPS[key]||[]).includes(sub));
      });
      switchManagementSubTab(defaults[key]);
    }

    function markManagementDirty() {
      state.managementDirty=true;
      const el=document.getElementById("managementSavedState");
      if(el){el.textContent="● 尚未儲存變更";el.classList.add("dirty");}
    }
    function clearManagementDirty() {
      state.managementDirty=false;
      const el=document.getElementById("managementSavedState");
      if(el){el.textContent="✓ 設定已同步";el.classList.remove("dirty");}
    }
    async function switchManagementSubTab(sub) {
      const generation = ++managementSubTabGeneration_;
      const loader = sub === "catalog" ? syncCatalogFromFirestore_
        : sub === "blocked" ? syncBlockedSlotsFromFirestore_
        : sub === "tags" ? syncCustomersFromFirestore_ : null;
      if (loader) {
        managementSubTabLoadCount_++;
        setLoading(true, sub === "catalog" ? "載入價目資料..." : sub === "blocked" ? "載入禁約資料..." : "載入會員資料...");
        try { await loader(false); }
        catch (err) { if (generation === managementSubTabGeneration_) showToast(err.message || "載入管理資料失敗", true); return; }
        finally {
          managementSubTabLoadCount_ = Math.max(0, managementSubTabLoadCount_ - 1);
          if (!managementSubTabLoadCount_) setLoading(false);
        }
      }
      if (generation !== managementSubTabGeneration_) return;
      // 管理分頁：價目／禁約／前台顯示／諮詢表／標籤庫／操作紀錄
      const groupFor={catalog:"product",pkgcat:"product",blocked:"booking",settings:"booking",consult:"member",tags:"member",logs:"audit",reports:"audit"};
      const activeGroup=groupFor[sub]||"product";
      state.managementGroup=activeGroup;
      document.querySelectorAll("[data-mgmt-group]").forEach(b=>b.classList.toggle("active",b.dataset.mgmtGroup===activeGroup));
      document.querySelectorAll("#managementChildNav > button:not([aria-hidden='true'])").forEach(b=>{
        const id=b.id||""; const key=id.includes("pkgcat")?"pkgcat":id.includes("reports")?"reports":id.includes("catalog")?"catalog":id.includes("blocked")?"blocked":id.includes("settings")?"settings":id.includes("consult")?"consult":id.includes("tags")?"tags":"logs";
        b.classList.toggle("hidden",!(MANAGEMENT_GROUPS[activeGroup]||[]).includes(key));
      });
      const isCatalog = sub === "catalog";
      const isPkgcat = sub === "pkgcat";
      const isBlocked = sub === "blocked";
      const isSettings = sub === "settings";
      const isReports = sub === "reports";
      const isConsult = sub === "consult";
      const isTags = sub === "tags";
      const isLogs = sub === "logs";
      document.getElementById("subtab-catalog").classList.toggle("hidden", !isCatalog);
      document.getElementById("subtab-blocked").classList.toggle("hidden", !isBlocked);
      const pkgcatEl = document.getElementById("subtab-pkgcat");
      if (pkgcatEl) pkgcatEl.classList.toggle("hidden", !isPkgcat);
      const settingsEl = document.getElementById("subtab-settings");
      if (settingsEl) settingsEl.classList.toggle("hidden", !isSettings);
      const consultEl = document.getElementById("subtab-consult");
      if (consultEl) consultEl.classList.toggle("hidden", !isConsult);
      const tagsEl = document.getElementById("subtab-tags");
      if (tagsEl) tagsEl.classList.toggle("hidden", !isTags);
      const logsEl = document.getElementById("subtab-logs");
      if (logsEl) logsEl.classList.toggle("hidden", !isLogs);
      const consultBtn = document.getElementById("subtab-consult-btn");
      if (consultBtn) consultBtn.className = "px-3 py-2 rounded-xl text-xs font-bold " + (isConsult ? "subtab-active" : "subtab-inactive") + " whitespace-nowrap shrink-0";
      const tagsBtn = document.getElementById("subtab-tags-btn");
      if (tagsBtn) tagsBtn.className = "px-3 py-2 rounded-xl text-xs font-bold " + (isTags ? "subtab-active" : "subtab-inactive") + " whitespace-nowrap shrink-0";
      const logsBtn = document.getElementById("subtab-logs-btn");
      if (logsBtn) logsBtn.className = "px-3 py-2 rounded-xl text-xs font-bold " + (isLogs ? "subtab-active" : "subtab-inactive") + " whitespace-nowrap shrink-0";
      const reportsEl = document.getElementById("subtab-reports");
      if (reportsEl) reportsEl.classList.toggle("hidden", !isReports);
      const catBtn = document.getElementById("subtab-catalog-btn");
      const blkBtn = document.getElementById("subtab-blocked-btn");
      const setBtn = document.getElementById("subtab-settings-btn");
      const pkgBtn = document.getElementById("subtab-pkgcat-btn");
      const reportsBtn = document.getElementById("subtab-reports-btn");
      if (catBtn) catBtn.className = `px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 ${isCatalog ? "subtab-active" : "subtab-inactive"}`;
      if (blkBtn) blkBtn.className = `px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 ${isBlocked ? "subtab-active" : "subtab-inactive"}`;
      if (setBtn) setBtn.className = `px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 ${isSettings ? "subtab-active" : "subtab-inactive"}`;
      if (pkgBtn) pkgBtn.className = `px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 ${isPkgcat ? "subtab-active" : "subtab-inactive"}`;
      if (reportsBtn) reportsBtn.className = `px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 ${isReports ? "subtab-active" : "subtab-inactive"}`;
      const btnSvc = document.getElementById("btnOpenCatalogServiceModal");
      const btnProd = document.getElementById("btnOpenCatalogProductModal");
      const btnBlk = document.getElementById("btnOpenBlockedModal");
      if (btnSvc) btnSvc.classList.toggle("hidden", !isCatalog);
      if (btnProd) btnProd.classList.toggle("hidden", !isCatalog);
      if (btnBlk) btnBlk.classList.toggle("hidden", !isBlocked);
      if (isCatalog) {
        if (typeof renderCatalogAdmin === "function") renderCatalogAdmin();
        else if (typeof renderCatalogTab === "function") renderCatalogTab();
      }
      if (isPkgcat && typeof renderPackageCatalogAdmin === "function") renderPackageCatalogAdmin();
      if (isSettings) {
        if (typeof fillSettingsForm === "function") fillSettingsForm();
        switchSiteSettingsChild("line");
      }
      if (isTags && typeof renderTagCatalogManager === "function") renderTagCatalogManager();
      if (isConsult) renderConsultQuestionEditor();
      if (isLogs) {
        if (!state.operationLogsLoaded) {
          state.operationLogsLoaded = true;
          apiPost({ action: 'getAdminActivityAdmin', password: state.adminPassword, includeOperationLogs: true })
            .then(res => { if (Array.isArray(res.operationLogs)) { state.operationLogs = res.operationLogs; renderOperationLogs(); } })
            .catch(err => showToast(err.message || '載入操作紀錄失敗', true));
        } else renderOperationLogs();
      }
    }

    function fillSettingsForm() { loadSiteSettingsToForm(); }

    document.addEventListener("input", e => {
      const id=String(e.target && e.target.id || "");
      if (/^setting(OnlineBooking|Notice|BookingLine|OpenTime|CloseTime|Reminder)/.test(id) || e.target?.closest?.("#consultQuestionEditorList")) markManagementDirty();
    });
    document.addEventListener("change", e => {
      const id=String(e.target && e.target.id || "");
      if (/^setting(OnlineBooking|Notice|BookingLine|OpenTime|CloseTime|Reminder)/.test(id) || e.target?.closest?.("#consultQuestionEditorList")) markManagementDirty();
    });
    window.addEventListener("beforeunload", e => { if(state.managementDirty){e.preventDefault();e.returnValue="";} });

    function loadSiteSettingsToForm() {
      const ss = (state.siteSettings) || (state.portalData && state.portalData.siteSettings) || {};
      const enabled = !!ss.onlineBookingEnabled;
      const notice = ss.noticeText || DEFAULT_NOTICE_TEXT;
      const lineTpl = ss.bookingLineTemplate || DEFAULT_BOOKING_LINE_TEMPLATE;
      const cb = document.getElementById("settingOnlineBookingEnabled");
      const label = document.getElementById("settingOnlineBookingLabel");
      const ta = document.getElementById("settingNoticeText");
      const tplEl = document.getElementById("settingBookingLineTemplate");
      if (cb) cb.checked = enabled;
      if (label) label.textContent = enabled ? "目前：開啟" : "目前：關閉";
      if (ta) ta.value = notice;
      if (tplEl) tplEl.value = lineTpl;
      const openEl = document.getElementById("settingOpenTime");
      const closeEl = document.getElementById("settingCloseTime");
      if (openEl) openEl.value = ss.openTime || "10:00";
      if (closeEl) closeEl.value = ss.closeTime || "21:00";
      if (cb && !cb._bound) {
        cb._bound = true;
        cb.addEventListener("change", () => {
          if (label) label.textContent = cb.checked ? "目前：開啟" : "目前：關閉";
        });
      }
      const rem = ss.reminder || {};
      const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
      setChk("settingReminderEnabled", rem.enabled);
      setChk("settingReminderDayBeforeEnabled", rem.dayBeforeEnabled !== false ? rem.dayBeforeEnabled : true);
      setChk("settingReminderSameDayEnabled", rem.sameDayEnabled !== false ? rem.sameDayEnabled : true);
      // defaults when undefined
      if (rem.dayBeforeEnabled === undefined) setChk("settingReminderDayBeforeEnabled", true);
      if (rem.sameDayEnabled === undefined) setChk("settingReminderSameDayEnabled", true);
      setVal("settingReminderDayBeforeTime", rem.dayBeforeTime || "20:00");
      setVal("settingReminderSameDayTime", rem.sameDayTime || "09:00");
      setVal("settingReminderTemplate", rem.template || DEFAULT_REMINDER_TEMPLATE);
    }


    function switchSiteSettingsChild(which) {
      const panels = {
        line: document.getElementById("siteChildPanel-line"),
        notice: document.getElementById("siteChildPanel-notice"),
        reminder: document.getElementById("siteChildPanel-reminder")
      };
      const btns = {
        line: document.getElementById("siteChildBtn-line"),
        notice: document.getElementById("siteChildBtn-notice"),
        reminder: document.getElementById("siteChildBtn-reminder")
      };
      Object.keys(panels).forEach(k => {
        if (panels[k]) panels[k].classList.toggle("hidden", k !== which);
        if (btns[k]) btns[k].className = "px-3 py-2 rounded-xl text-xs font-extrabold " + (k === which ? "bg-[#8c5e43] text-white" : "bg-[#f3ece5] text-[#5c4638]");
      });
    }

    function renderConsultQuestionEditor() {
      const box = document.getElementById("consultQuestionEditorList");
      if (!box) return;
      box.innerHTML = (state.consultQuestions || []).map((q, i) => `
        <div class="p-3 rounded-2xl border border-[#eadbc9] bg-[#fcfaf8] space-y-2" data-consult-question="${esc(q.id)}">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-extrabold text-[#8c5e43]">題目 ${i + 1}</span>
            <button type="button" onclick="removeConsultQuestionEditorRow('${escJs(q.id)}')" class="text-xs font-bold text-rose-600">刪除</button>
          </div>
          <input data-q-title value="${esc(q.title)}" placeholder="題目名稱" class="w-full px-3 py-2 rounded-xl border border-[#decbb9] bg-white text-sm" />
          <div class="grid grid-cols-2 gap-2">
            <select data-q-type class="px-3 py-2 rounded-xl border border-[#decbb9] bg-white text-xs">
              <option value="single" ${q.type === "single" ? "selected" : ""}>單選題</option>
              <option value="multiple" ${q.type === "multiple" ? "selected" : ""}>複選題</option>
            </select>
            <label class="flex items-center gap-2 text-xs font-bold"><input data-q-required type="checkbox" ${q.required ? "checked" : ""}/> 必填</label>
          </div>
          <textarea data-q-options rows="4" placeholder="每行一個選項" class="w-full px-3 py-2 rounded-xl border border-[#decbb9] bg-white text-xs">${esc((q.options || []).join("\n"))}</textarea>
        </div>`).join("");
    }

    function addConsultQuestionEditorRow() {
      const questions = state.consultQuestions || (state.consultQuestions = []);
      questions.push({ id: "q_" + Date.now(), title: "", type: "single", required: false, options: ["是", "否"] });
      renderConsultQuestionEditor();
    }

    function removeConsultQuestionEditorRow(id) {
      if (!confirm("確定刪除此題目？舊問卷答案仍會保留在歷史資料中。")) return;
      state.consultQuestions = (state.consultQuestions || []).filter(q => q.id !== id);
      renderConsultQuestionEditor();
    }

    async function saveConsultQuestions() {
      const rows = Array.from(document.querySelectorAll("#consultQuestionEditorList [data-consult-question]"));
      const questions = rows.map((row, i) => ({
        id: row.getAttribute("data-consult-question") || ("q_" + i),
        title: row.querySelector("[data-q-title]").value.trim(),
        type: row.querySelector("[data-q-type]").value,
        required: row.querySelector("[data-q-required]").checked,
        options: row.querySelector("[data-q-options]").value.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
      }));
      const btn = document.getElementById("saveConsultQuestionsBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存諮詢表設定中...");
        const res = await apiPost({ action: "saveConsultationQuestionsAdmin", password: state.adminPassword, payload: { questions } });
        state.consultQuestions = res.questions || questions;
        renderConsultQuestionEditor();
        clearManagementDirty();
        showToast("諮詢表題目已儲存，客戶端將同步更新");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function saveSiteSettings() {
      const cb = document.getElementById("settingOnlineBookingEnabled");
      const ta = document.getElementById("settingNoticeText");
      const tplEl = document.getElementById("settingBookingLineTemplate");
      const btn = document.getElementById("saveSiteSettingsBtn");
      const openEl = document.getElementById("settingOpenTime");
      const closeEl = document.getElementById("settingCloseTime");
      const g = (id) => document.getElementById(id);
      const payload = {
        onlineBookingEnabled: !!(cb && cb.checked),
        noticeText: (ta && ta.value) || "",
        bookingLineTemplate: (tplEl && tplEl.value) || DEFAULT_BOOKING_LINE_TEMPLATE,
        openTime: (openEl && openEl.value) || "10:00",
        closeTime: (closeEl && closeEl.value) || "21:00",
        reminder: {
          enabled: !!(g("settingReminderEnabled") && g("settingReminderEnabled").checked),
          dayBeforeEnabled: !!(g("settingReminderDayBeforeEnabled") && g("settingReminderDayBeforeEnabled").checked),
          sameDayEnabled: !!(g("settingReminderSameDayEnabled") && g("settingReminderSameDayEnabled").checked),
          dayBeforeTime: (g("settingReminderDayBeforeTime") && g("settingReminderDayBeforeTime").value) || "20:00",
          sameDayTime: (g("settingReminderSameDayTime") && g("settingReminderSameDayTime").value) || "09:00",
          template: (g("settingReminderTemplate") && g("settingReminderTemplate").value) || DEFAULT_REMINDER_TEMPLATE
        }
      };
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存前台設定中...");
        await apiPost({ action: "saveSiteSettingsAdmin", password: state.adminPassword, payload });
        state.siteSettings = payload;
        clearManagementDirty();
        showToast("前台設定已儲存");
        try { await refreshAdminData(false, true); } catch (_) {}
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    /* ==================== 首頁排程與本月壽星 ==================== */
    function isApprovedCalendarStatus(status) {
      const st = String(status || "").trim();
      return st === "尚未到來" || st === "已報到" || st === "已完成" || st === "改期申請中" || st === "取消申請中";
    }

    function sortBookingsChronologicalCompletedLast(list) {
      return [...(list || [])].sort((a, b) => {
        const aDone = String(a.status || "").trim() === "已完成" ? 1 : 0;
        const bDone = String(b.status || "").trim() === "已完成" ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        const timeCmp = String(a.startTime || "").localeCompare(String(b.startTime || ""));
        if (timeCmp !== 0) return timeCmp;
        return String(a.endTime || "").localeCompare(String(b.endTime || ""));
      });
    }

    function getBirthdayCustomersThisMonth() {
      const curMonth = new Date().getMonth() + 1;
      return state.customers.filter(c => {
        const b = String(c.birthday || "");
        const m = b.match(/^\d{4}-(\d{2})-(\d{2})$/);
        return m && Number(m[1]) === curMonth;
      });
    }

    function getPendingBookingsList() {
      const allowed = new Set(["待審核", "改期申請中", "取消申請中"]);
      const isPending = value => allowed.has(String(value || "").trim());
      const bookings = Array.isArray(state.bookings) ? state.bookings : [];
      const bookingById = new Map(bookings.filter(b => b && b.id).map(b => [String(b.id), b]));
      const merged = new Map();

      (Array.isArray(state.pendingBookingRequests) ? state.pendingBookingRequests : []).forEach(req => {
        const id = String(req.bookingId || req.id || "").trim();
        if (!id || !isPending(req.status)) return;
        const current = bookingById.get(id);
        // 較新的 booking 狀態若已結案，不讓舊申請資料把它加回待審清單。
        if (current && !isPending(current.status)) return;
        const customer = (state.customers || []).find(c => String(c.id) === String(req.customerId || ""));
        merged.set(id, {
          ...req,
          ...(current || {}),
          id,
          customerName: (current && current.customerName) || req.customerName || (customer && (customer.name || customer.nickname)) || "會員",
          service: (current && current.service) || req.service || "",
          customerRequestedDate: (current && current.customerRequestedDate) || req.requestedDate || "",
          customerRequestedStartTime: (current && current.customerRequestedStartTime) || req.requestedStartTime || ""
        });
      });

      // 本機完整預約資料優先，並補上申請清單尚未收錄的待審案件。
      bookings.forEach(booking => {
        const id = String((booking && booking.id) || "").trim();
        if (id && isPending(booking.status)) merged.set(id, { ...(merged.get(id) || {}), ...booking, id });
      });

      return Array.from(merged.values()).sort((a, b) =>
        `${a.date || ""} ${a.startTime || ""}`.localeCompare(`${b.date || ""} ${b.startTime || ""}`)
      );
    }

    function shiftBoardDate(deltaDays) {
      const base = state.selectedDate || formatTodayStr();
      const d = new Date(base + "T12:00:00");
      if (isNaN(d.getTime())) return;
      d.setDate(d.getDate() + deltaDays);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      state.selectedDate = `${y}-${m}-${day}`;
      state.calYear = y;
      state.calMonth = d.getMonth();
      renderHomeTab();
    }

    function jumpBoardDateToday() {
      state.selectedDate = formatTodayStr();
      const now = new Date();
      state.calYear = now.getFullYear();
      state.calMonth = now.getMonth();
      renderHomeTab();
    }

    function isBookingSettlementDue(booking, now = new Date()) {
      if (!booking || !["尚未到來", "已報到"].includes(String(booking.status || "").trim())) return false;
      const dateMatch = String(booking.date || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      const timeMatch = String(booking.startTime || "").trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
      if (!dateMatch || !timeMatch) return false;
      const year = Number(dateMatch[1]), month = Number(dateMatch[2]), day = Number(dateMatch[3]);
      let hour = Number(timeMatch[1]);
      const minute = Number(timeMatch[2]);
      const meridiem = String(timeMatch[3] || "").toUpperCase();
      if (minute > 59 || hour > (meridiem ? 12 : 23) || (meridiem && hour < 1)) return false;
      if (meridiem === "PM" && hour < 12) hour += 12;
      if (meridiem === "AM" && hour === 12) hour = 0;
      const appointmentAt = new Date(year, month - 1, day, hour, minute, 0, 0);
      if (appointmentAt.getFullYear() !== year || appointmentAt.getMonth() !== month - 1 || appointmentAt.getDate() !== day) return false;
      return now.getTime() - appointmentAt.getTime() >= 30 * 60 * 1000;
    }

    function renderBoardStats() {
      const dateStr = state.selectedDate || formatTodayStr();
      const label = document.getElementById("boardDateLabel");
      if (label) {
        const isToday = dateStr === formatTodayStr();
        const wk = ["日", "一", "二", "三", "四", "五", "六"];
        let wd = "";
        try {
          const p = String(dateStr).split("-");
          if (p.length === 3) {
            const dt = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
            wd = "週" + wk[dt.getDay()];
          }
        } catch (_) {}
        // 例：11/29（週日）· 今天
        const md = (() => {
          const p = String(dateStr).split("-");
          if (p.length === 3) return `${Number(p[1])}/${Number(p[2])}`;
          return dateStr;
        })();
        let t = wd ? `${md}（${wd}）` : dateStr;
        if (isToday) t += " · 今天";
        const meta = state.snapshotMeta;
        if (meta && meta.bookingFrom && meta.bookingTo && (dateStr < meta.bookingFrom || dateStr > meta.bookingTo)) {
          t += " · 補載";
        }
        label.textContent = t;
        label.title = dateStr;
        label.className = isToday
          ? "text-sm sm:text-base font-extrabold text-[#33241d] tabular-nums leading-tight truncate"
          : "board-date-not-today text-sm sm:text-base font-extrabold tabular-nums leading-tight truncate";
        const todayBtn = document.getElementById("boardTodayBtn");
        if (todayBtn) {
          todayBtn.textContent = isToday ? "今天" : "回今天";
          todayBtn.title = isToday ? "目前是今天" : "回到今天";
          todayBtn.classList.toggle("is-return", !isToday);
        }
      }
      const dayList = (state.bookings || []).filter(b => String(b.date || "").trim() === dateStr);
      const pending = getPendingBookingsList().length;
      const dayPending = dayList.filter(b => ["待審核", "改期申請中", "取消申請中"].indexOf(String(b.status || "").trim()) !== -1).length;
      // 僅把預約開始時間已過 30 分鐘且尚未完成的預約列為待結算。
      const settlementDue = dayList.filter(b => isBookingSettlementDue(b)).length;
      const done = dayList.filter(b => String(b.status || "").trim() === "已完成").length;
      const now = new Date();
      const soon = dayList.filter(b => {
        if (String(b.status || "").trim() !== "尚未到來") return false;
        if (dateStr !== formatTodayStr()) return false;
        const parts = String(b.startTime || "00:00").split(":");
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parseInt(parts[0],10)||0, parseInt(parts[1],10)||0, 0);
        const diff = start.getTime() - now.getTime();
        return diff >= -30 * 60 * 1000 && diff <= 60 * 60 * 1000;
      }).length;
      const nextBooking = document.getElementById("boardNextBooking");
      if (nextBooking) {
        const isTodayBoard = dateStr === formatTodayStr();
        const nextCutoff = now.getTime() - 30 * 60 * 1000;
        const next = isTodayBoard ? dayList
          .filter(b => String(b.status || "").trim() === "尚未到來")
          .filter(b => {
            const match = String(b.startTime || "").match(/^(\d{1,2}):(\d{2})/);
            if (!match) return false;
            const hour = Number(match[1]), minute = Number(match[2]);
            if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false;
            const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0);
            return start.getTime() >= nextCutoff && start.getTime() <= now.getTime() + 60 * 60 * 1000;
          })
          .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")))[0] : null;
        if (next) {
          nextBooking.classList.add("is-visible");
          nextBooking.innerHTML = `<span class="mr-1">🔔</span><strong>下一位預約</strong><span class="ml-1 tabular-nums">${esc(next.startTime || "--:--")}</span><span class="ml-1 truncate max-w-[8rem]">${esc(next.customerName || "會員")}</span>`;
          nextBooking.title = "點擊查看即將到的預約";
          nextBooking.onclick = () => jumpToDayBookings("soon", soon);
        } else {
          nextBooking.classList.remove("is-visible");
          nextBooking.innerHTML = "";
          nextBooking.onclick = null;
        }
      }
      const row = document.getElementById("boardStatsRow");
      if (!row) return;
      const activeFilter = state.dayBookingsFilter || "all";
      const summaryCaption = document.getElementById("boardSummaryCaption");
      if (summaryCaption) summaryCaption.textContent = dateStr === formatTodayStr() ? "今天的待辦與預約進度" : `${dateStr} 當日進度（日期已切換）`;
      const chip = (labelText, count, action, baseCls) => {
        const isPending = action === "pending";
        const isDone = action === "done";
        const disabled = count === 0;
        const click = isPending ? "openPendingReminderModal()" : `jumpToDayBookings('${action === "done" ? "done" : action === "all" ? "all" : "settle"}', ${count})`;
        return `<button type="button" ${disabled ? "disabled" : ""} onclick="${click}" class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border text-left transition ${baseCls} ${disabled ? "opacity-50 cursor-not-allowed" : "hover:-translate-y-px"}"><span class="text-[11px] font-extrabold leading-tight">${labelText}</span><span class="min-w-[1.35rem] text-right text-base font-extrabold tabular-nums leading-none">${count}</span></button>`;
      };
      row.className = "grid grid-cols-3 gap-1.5";
      row.innerHTML = [
        chip("📅 預約總數", listCountApproved(dateStr), "all", "bg-[#fffaf5] border-[#f0e0d0] text-[#6a4f3f]"),
        chip("🟠 待結算", settlementDue, "settle", "bg-amber-50 border-amber-200 text-amber-900"),
        chip("🟢 已完成", done, "done", "bg-emerald-50 border-emerald-200 text-emerald-800")
      ].join("");
      const pendingBadge = document.getElementById("pendingCountBadge");
      if (pendingBadge) pendingBadge.textContent = String(pending);
    }

    function listCountApproved(dateStr) {
      return (state.bookings || []).filter(b => String(b.date || "").trim() === String(dateStr || "") && isApprovedCalendarStatus(b.status)).length;
    }

    function jumpToDayBookings(filterKey, count) {
      if (!count) return;
      state.dayBookingsFilter = filterKey || "settle";
      renderBoardStats();
      renderDayBookings();
      const target = document.getElementById("dayBookingsSection") || document.getElementById("dayBookingsList");
      if (target) {
        const stickyHeader = document.querySelector("body > header");
        const headerHeight = stickyHeader && getComputedStyle(stickyHeader).position === "sticky"
          ? stickyHeader.getBoundingClientRect().height : 0;
        const top = Math.max(0, window.scrollY + target.getBoundingClientRect().top - headerHeight - 12);
        window.scrollTo({ top, behavior: "smooth" });
        target.classList.add("ring-2", "ring-[#b98282]", "ring-offset-2");
        setTimeout(() => target.classList.remove("ring-2", "ring-[#b98282]", "ring-offset-2"), 1400);
      }
    }
    function renderHomeTab() {
      const birthdayCusts = getBirthdayCustomersThisMonth();
      const birthdayBadge = document.getElementById("birthdayCountBadge");
      if (birthdayBadge) birthdayBadge.textContent = String(birthdayCusts.length);
      const pendingBookings = getPendingBookingsList();
      const pendingBadge = document.getElementById("pendingCountBadge");
      if (pendingBadge) pendingBadge.textContent = String(pendingBookings.length);

      renderBoardStats();
      renderCalendarGrid();
      renderDayBookings();
    }

    function isPendingRequestsStale_() {
      return !Array.isArray(state.pendingBookingRequests) ||
        Date.now() - Number(pendingRequestsLoadedAt_ || 0) >= PENDING_REQUESTS_TTL_MS;
    }

    async function refreshPendingBookingRequestsAdmin_(silent = false) {
      if (pendingRequestsPromise_) return pendingRequestsPromise_;
      if (!fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) return { failed: 0 };
      pendingRequestsPromise_ = (async () => {
        try {
          const result = await syncPendingBookingRequestsToFirestore_();
          if (result && result.failed) {
            if (!silent) showToast("待審核申請更新失敗，保留目前清單", true);
            return result;
          }
          if (!silent) showToast("待審核申請已更新");
          const modal = document.getElementById("reminderModal");
          if (modal && !modal.classList.contains("hidden")) openReminderModal("pending");
          return result;
        } catch (err) {
          console.warn("刷新待審核申請失敗", err);
          if (!silent) showToast("待審核申請更新失敗，保留目前清單", true);
          return { failed: 1 };
        } finally {
          pendingRequestsPromise_ = null;
        }
      })();
      return pendingRequestsPromise_;
    }

    function openPendingReminderModal() {
      openReminderModal("pending");
      // 先顯示現有資料，過期時在背景更新，不讓工作表掃描阻擋開窗。
      if (isPendingRequestsStale_()) refreshPendingBookingRequestsAdmin_(true);
    }

    function openReminderModal(type) {
      const modal = document.getElementById("reminderModal");
      const box = document.getElementById("reminderModalContent");

      if (type === "upcoming") {
        const todayStr = formatTodayStr();
        // 只顯示「今天」且狀態為尚未到來／已報到（不含待審核）
        const now = new Date();
        const list = (state.bookings || []).filter(b => {
          const st = String(b.status || "").trim();
          const d = String(b.date || "").trim();
          if (d !== todayStr) return false;
          if (st === "已報到" || st === "已完成" || st === "取消" || st === "已取消") return false;
          if (st !== "尚未到來") return false;
          // 開始時間已過 30 分鐘就不顯示
          const parts = String(b.startTime || "00:00").split(":");
          const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parseInt(parts[0],10)||0, parseInt(parts[1],10)||0, 0);
          if (now.getTime() - start.getTime() > 30 * 60 * 1000) return false;
          return true;
        }).sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")));
        box.innerHTML = `
          <div class="flex items-center justify-between mb-3">
            <div>
              <h3 class="text-base font-bold text-emerald-900">🔔 今日即將到來（${list.length} 筆）</h3>
              <p class="text-[11px] text-[#8b7365]">日期：${esc(todayStr)}　僅「尚未到來」且未逾時30分鐘</p>
            </div>
            <button type="button" onclick="closeReminderModal()" class="text-sm text-[#8b7365] font-bold">✕</button>
          </div>
          ${list.length === 0
            ? `<div class="text-xs text-[#8b7365] py-8 text-center leading-relaxed">今天沒有「尚未到來」或「已報到」的預約<br><span class="text-[11px]">（待審核請點黃色「待審核／異動申請」）</span></div>`
            : `<div class="space-y-2 text-xs">${list.map(b => `
                <div class="p-3 rounded-xl border border-emerald-200 bg-emerald-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <div class="font-extrabold text-sm text-[#3a2a22]">${esc(b.startTime || "--:--")} · ${esc(b.customerName || "貴賓")}</div>
                    <div class="text-[#5c4638] mt-0.5">${esc(b.service || "")}${b.note ? `（${esc(b.note)}）` : ""}</div>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${String(b.status)==="已報到" ? "bg-sky-600 text-white" : "bg-emerald-600 text-white"}">${esc(customerStatusLabel(b.status))}</span>
                    <button type="button" onclick="viewReminderBookingDate('${escJs(b.date)}')" class="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 font-bold">查看</button>
                  </div>
                </div>`).join("")}</div>`}
          <div class="flex justify-end mt-4 pt-3 border-t border-[#f1e7dc]">
            <button type="button" onclick="closeReminderModal()" class="px-4 py-2 rounded-xl text-xs font-bold btn-primary">關閉</button>
          </div>`;
        modal.classList.remove("hidden");
        return;
      }

      if (type === "birthday") {
        const now = new Date();
        const curMonth = now.getMonth() + 1;
        const ymPrefix = `${now.getFullYear()}-${String(curMonth).padStart(2, "0")}`;
        const list = getBirthdayCustomersThisMonth();

        box.innerHTML = `
          <div class="flex items-center justify-between mb-2">
            <div>
              <h3 class="text-base font-bold text-[#33241d]">🎂 ${curMonth}月壽星名單（${list.length} 位）</h3>
              <p class="text-[11px] text-[#8b7365]">當月壽星系統會自動於當月 1 號發放生日優惠券</p>
            </div>
            <button type="button" onclick="closeReminderModal()" class="text-sm text-[#8b7365] font-bold">✕</button>
          </div>
          ${list.length === 0
            ? `<div class="text-xs text-[#8b7365] py-6 text-center">本月暫無壽星資料</div>`
            : `<div class="space-y-2 text-xs mt-3">${list.map(c => {
                const bDay = String(c.birthday).slice(5);
                const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
                const bdayCoupon = getVisibleCoupons().find(cp =>
                  String(cp.customerId) === String(c.id) &&
                  cp.type === "生日優惠" &&
                  String(cp.issuedDate || "").startsWith(ymPrefix) &&
                  cp.status !== "已作廢"
                );
                return `
                  <div class="p-3 rounded-xl bg-[#fcf8f4] border border-[#f0e5da] flex items-center justify-between gap-2">
                    <div>
                      <div class="font-bold text-sm text-[#3a2a22]">${esc(c.name)} <span class="text-xs text-[#9c5733]">(${esc(bDay)})</span></div>
                      <div class="text-[#7c6557]">${lineClean ? `LINE：${esc(lineClean)} · ` : ""}${esc(c.contact || "無電話")}</div>
                      ${bdayCoupon ? `<div class="text-[11px] text-emerald-700 mt-0.5">發放日：${esc(bdayCoupon.issuedDate)}（${esc(bdayCoupon.status)}）</div>` : ""}
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      ${bdayCoupon ? `
                        <span class="px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                          ✓ 已發卷
                        </span>
                      ` : `
                        <button type="button" onclick="closeReminderModal(); switchAdminTab('coupons'); openIssueCouponModal('${escJs(c.id)}', '生日優惠');" class="px-2.5 py-1 rounded-lg bg-[#8c5e43] text-white font-bold">
                          補發生日券
                        </button>
                      `}
                    </div>
                  </div>
                `;
              }).join("")}</div>`
          }
          <div class="flex justify-end gap-2 mt-4 pt-3 border-t border-[#f1e7dc]">
            <button type="button" onclick="closeReminderModal(); switchAdminTab('customers');" class="px-3.5 py-2 rounded-xl text-xs bg-[#f3ece5] text-[#5c4638] font-bold">前往會員資料</button>
            <button type="button" onclick="closeReminderModal()" class="px-4 py-2 rounded-xl text-xs font-bold btn-primary">關閉</button>
          </div>
        `;
      } else {
        const list = getPendingBookingsList();
        box.innerHTML = `
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-base font-bold text-[#33241d]">⏳ 待審核／改期／取消申請（${list.length} 筆）</h3>
            <div class="flex items-center gap-2">
              <button type="button" onclick="refreshPendingBookingRequestsAdmin_(false)" class="px-2.5 py-1 rounded-lg bg-white border border-[#e8d8cb] text-[11px] font-bold text-[#5c4638]">重新整理</button>
              <button type="button" onclick="closeReminderModal()" class="text-sm text-[#8b7365] font-bold">✕</button>
            </div>
          </div>
          ${list.length === 0
            ? `<div class="text-xs text-[#8b7365] py-6 text-center">目前沒有待審核或異動申請</div>`
            : `<div class="space-y-2 text-xs">${list.map(b => {
                const st = String(b.status || "").trim();
                const isCancelReq = st === "取消申請中";
                const isReschedReq = st === "改期申請中";
                const requestedDate = String(b.customerRequestedDate || "").trim();
                const requestedStartTime = String(b.customerRequestedStartTime || "").trim();
                const cardCls = isCancelReq ? "bg-rose-50 border-rose-200" : isReschedReq ? "bg-sky-50 border-sky-200" : "bg-[#fffbeb] border-[#fde68a]";
                return `
                <div class="p-3 rounded-xl border ${cardCls} flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${isCancelReq ? "bg-rose-600 text-white" : isReschedReq ? "bg-sky-600 text-white" : "bg-amber-600 text-white"}">${esc(st)}</span>
                      <span class="font-bold text-sm text-[#3a2a22]">${isReschedReq ? "原預約：" : "預約："}${esc(b.date)} ${esc(b.startTime)} · ${esc(b.customerName)}</span>
                    </div>
                    <div class="text-[#5c4638] mt-1">${esc(b.service || "未指定項目")}${b.note ? `（${esc(b.note)}）` : ""}</div>
                    ${isReschedReq ? `<div class="mt-1 font-extrabold text-sky-800">客戶希望改至：${requestedDate && requestedStartTime ? `${esc(requestedDate)} ${esc(requestedStartTime)}` : "未讀取到申請時段，請重新同步"}</div>` : ""}
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                    ${isCancelReq ? `
                      <button type="button" onclick="quickApproveCancelBooking('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-rose-600 text-white font-bold hover:bg-rose-700">
                        ✓ 同意取消
                      </button>
                      <button type="button" onclick="quickApproveBooking('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-800 font-bold">
                        保留原約（撤回取消申請）
                      </button>
                    ` : isReschedReq ? `
                      <button type="button" onclick="confirmEditPendingBooking('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700">
                        編輯希望時段
                      </button>
                      <button type="button" onclick="resolveCustomerRescheduleToOriginal_('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-bold">
                        保留原約，結束申請
                      </button>
                    ` : `
                      <button type="button" onclick="quickApproveBooking('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700">
                        ✓ 核准排入
                      </button>
                      <button type="button" onclick="confirmEditPendingBooking('${escJs(b.id)}')" class="px-2.5 py-1.5 rounded-lg bg-white border border-[#d97706] text-[#92400e] font-bold">
                        編輯時段
                      </button>
                    `}
                  </div>
                </div>
              `;
              }).join("")}</div>`
          }
          <div class="flex justify-end mt-4 pt-3 border-t border-[#f1e7dc]">
            <button type="button" onclick="closeReminderModal()" class="px-4 py-2 rounded-xl text-xs font-bold btn-primary">關閉</button>
          </div>
        `;
      }

      modal.classList.remove("hidden");
    }

    function closeReminderModal() {
      document.getElementById("reminderModal").classList.add("hidden");
    }

    function viewReminderBookingDate(dateStr) {
      closeReminderModal();
      state.selectedDate = String(dateStr || formatTodayStr());
      renderCalendar();
      renderDayBookings();
      requestAnimationFrame(() => {
        const target = document.getElementById("selectedDateTitle");
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }

    function getServiceColorStyle(booking) {
      const cat = String((booking && booking.category) || "").trim();
      const srv = String((booking && booking.service) || "").trim();
      let matchedCat = cat;
      let matchedItem = srv;

      if (srv) {
        const found = getServiceCatalogForDisplay().find(item => srv.indexOf(item.name) !== -1);
        if (found) {
          if (!matchedCat) matchedCat = String(found.category || "");
          matchedItem = String(found.name || srv).trim() || srv;
        }
      }
      const itemLabel = matchedItem || srv || matchedCat || "其他";
      const text = `${matchedCat} ${srv}`;
      const hasWax = text.indexOf("熱蠟") !== -1;
      const hasJapanese = text.indexOf("冰肌") !== -1 || text.indexOf("日式") !== -1 || text.indexOf("淨毛") !== -1;

      // 同一筆預約含有熱蠟與日式／淨毛時，同時呈現兩種分類顏色。
      if (hasWax && hasJapanese) {
        return {
          typeKey: "mixed",
          typeLabel: "熱蠟＋日式",
          pillClass: "service-mixed-pill border",
          chipClass: "service-mixed-chip border",
          cardClass: "border-l-4 border-l-rose-400 bg-gradient-to-r from-rose-50/50 via-white to-sky-50/60 border-sky-100",
          railClass: "service-mixed-rail",
          label: itemLabel
        };
      }

      // 與月曆一致：熱蠟／日式冰肌／其他，僅用左側色條＋淡底，不整塊染色
      if (hasWax) {
        return {
          typeKey: "wax",
          typeLabel: "熱蠟",
          pillClass: "bg-rose-100 text-rose-800 border border-rose-200",
          chipClass: "bg-rose-50/90 text-rose-800 border border-rose-200",
          cardClass: "border-l-4 border-l-rose-400 bg-rose-50/35 border-rose-100",
          railClass: "bg-rose-400",
          label: itemLabel
        };
      }
      if (hasJapanese) {
        return {
          typeKey: "japanese",
          typeLabel: "日式",
          pillClass: "bg-sky-100 text-sky-800 border border-sky-200",
          chipClass: "bg-sky-50/90 text-sky-800 border border-sky-200",
          cardClass: "border-l-4 border-l-sky-400 bg-sky-50/35 border-sky-100",
          railClass: "bg-sky-400",
          label: itemLabel
        };
      }
      return {
        typeKey: "other",
        typeLabel: "其他",
        pillClass: "bg-[#f2e8de] text-[#6a4832] border border-[#e3d1c0]",
        chipClass: "bg-[#f7f0e8] text-[#6a4832] border border-[#e3d1c0]",
        cardClass: "border-l-4 border-l-[#c4a484] bg-[#fcfaf8] border-[#eee3d8]",
        railClass: "bg-[#c4a484]",
        label: itemLabel
      };
    }

    function getServiceCatalogForDisplay() {
      const items = Array.isArray(state.catalog) ? [...state.catalog] : [];
      const portalCatalog = state.portalData && Array.isArray(state.portalData.catalog) ? state.portalData.catalog : [];
      items.push(...portalCatalog);
      const seen = new Set();
      return items.filter(item => {
        const name = String((item && item.name) || "").trim();
        if (!name || seen.has(name)) return false;
        seen.add(name);
        return true;
      });
    }

    function splitServiceItems(service) {
      let text = String(service || "");
      if (!text.trim()) return [];
      // 客戶端舊預約可能未附服務目錄；先保護已知的舊版 RICA 組合名稱。
      const protectedNames = [];
      const legacyRicaCombo = /RICA\s+熱蠟除毛\s*[（(]\s*超值組合\s*[）)]\s*VIO\s*[+＋]\s*腋下\s*[（(]\s*熱蠟組合\s*[）)]/i;
      const legacyMatch = text.match(legacyRicaCombo);
      if (legacyMatch) {
        const token = `__FUYU_SERVICE_${protectedNames.length}__`;
        text = text.replace(legacyMatch[0], token);
        protectedNames.push({ token, name: legacyMatch[0] });
      }
      // 服務名稱可能本身含「+」（例如 VIO + 腋下），先保護完整價目名稱再拆分。
      const catalogNames = getServiceCatalogForDisplay().map(item => String(item.name || "").trim()).filter(Boolean)
        .sort((a, b) => b.length - a.length);
      catalogNames.forEach(name => {
        if (protectedNames.some(x => x.name === name)) return;
        const token = `__FUYU_SERVICE_${protectedNames.length}__`;
        if (text.indexOf(name) !== -1) {
          text = text.split(name).join(token);
          protectedNames.push({ token, name });
        }
      });
      const parts = text.split(/\s*[+＋]\s*|\s*、\s*/).map(s => {
        let out = s.trim();
        protectedNames.forEach(x => { out = out.split(x.token).join(x.name); });
        return out.trim();
      }).filter(Boolean);
      // 舊客戶端資料可能沒有服務目錄。這類預約常以「服務類別／方案 + 身體部位」
      // 寫成一個品名（如「日式無痛淨毛（單堂） VIO + 腋下 (單堂)」）。
      // 將右側只有部位名稱及堂數／組合註記的片段併回前一項；目錄中明確存在的獨立服務不合併。
      const areaPattern = /^(?:VIO|比基尼線|私密處|腋下|前手|後手|全手|手臂|手部|手指|小腿|大腿|全腿|腿部|腳背|腳趾|足部|背部|美背|胸部|腹部|肚子|肚臍|腰部|臀部|臀線|全身|臉部|全臉|上唇|唇周|眉毛|眉心|鬢角|髮際線|頸部|脖子|耳朵|鼻毛)(?:\s*[、，／/和及&與]\s*(?:VIO|比基尼線|私密處|腋下|前手|後手|全手|手臂|手部|手指|小腿|大腿|全腿|腿部|腳背|腳趾|足部|背部|美背|胸部|腹部|肚子|肚臍|腰部|臀部|臀線|全身|臉部|全臉|上唇|唇周|眉毛|眉心|鬢角|髮際線|頸部|脖子|耳朵|鼻毛))*$/i;
      const isCatalogBackedPart = part => protectedNames.some(x => x.name && part.includes(x.name));
      const isAreaPart = part => {
        if (isCatalogBackedPart(part)) return false;
        const withoutSuffix = String(part || "").replace(/\s*[（(]\s*(?:單堂|多堂|熱蠟組合|超值組合|組合|套票扣\s*1\s*堂|扣\s*1\s*堂)\s*[）)]\s*$/i, "").trim();
        return areaPattern.test(withoutSuffix);
      };
      const merged = [];
      parts.forEach(part => {
        if (merged.length && isAreaPart(part) && /(?:除毛|淨毛|熱蠟|脫毛)/i.test(merged[merged.length - 1])) {
          merged[merged.length - 1] = `${merged[merged.length - 1]} + ${part}`;
        } else {
          merged.push(part);
        }
      });
      return merged;
    }
    // 套票有時只保存套票 ID，服務文字可能為空；時序與月曆使用此 fallback。
    function getBookingServiceDisplayText(booking) {
      const b = booking || {};
      const raw = String(b.service || "").trim();
      if (raw) return raw;
      const pkgIds = String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean);
      if (pkgIds.length) {
        const names = pkgIds.map(id => (state.packages || []).find(x => String(x.id) === id)).filter(Boolean).map(pkg => `${String(pkg.name || "套票").trim()}（套票扣1堂）`);
        if (names.length) return names.join(" + ");
      }
      if (String(b.payMethod || "").indexOf("套票") !== -1 || String(b.category || "").indexOf("套票") !== -1) {
        return `${String(b.category || "套票").trim()}（套票扣1堂）`;
      }
      return raw;
    }

    function isPackageServicePart(text) {
      const t = String(text || "");
      return /套票扣|扣\s*1\s*堂|（套票/.test(t) || /\(套票/.test(t);
    }

    function getCatalogDisplayName(item) {
      if (!item) return "";
      const name = String(item.name || "").trim();
      const category = String(item.category || "").trim();
      if (!name) return category;
      if (!category || name.indexOf(category) === 0) return name;
      return `${category} ${name}`;
    }
    function formatServicePartForDisplay(part) {
      const raw = String(part || "").trim();
      if (!raw) return raw;
      const hit = getServiceCatalogForDisplay().slice().sort((a, b) => String(b.name || "").length - String(a.name || "").length).find(item => {
        const name = String(item.name || "").trim();
        return name && (raw === name || raw.indexOf(name) !== -1);
      });
      if (!hit) return raw;
      const full = getCatalogDisplayName(hit);
      return raw.indexOf(String(hit.category || "").trim()) !== -1 ? raw : full;
    }
    function classifyServiceParts(service) {
      const parts = splitServiceItems(service);
      const pkgParts = [];
      const addOnParts = [];
      parts.forEach(p => {
        if (isPackageServicePart(p)) pkgParts.push(p.replace(/[（(]\s*(?:套票)?扣\s*1\s*堂\s*[）)]/g, "").replace(/套票扣\s*1\s*堂/g, "").trim());
        else addOnParts.push(formatServicePartForDisplay(p));
      });
      return { pkgParts, addOnParts, parts };
    }

    // 僅在服務文字明確同時包含套票項目與其他項目時，才將預約金額視為套票外加購費。
    // 舊資料只有一個服務名稱時採保守原則：視為套票已涵蓋，不因歷史標價而誤收一次。
    function bookingHasPackageAddOns(booking) {
      const b = booking || {};
      const packageIds = String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean);
      if (!packageIds.length) return false;
      const parts = splitServiceItems(b.service || "");
      if (parts.length < 2) return false;
      const packages = packageIds.map(id => (state.packages || []).find(p => String(p.id) === id)).filter(Boolean);
      const isPackagePart = part => isPackageServicePart(part) || packages.some(p => {
        const name = String(p.name || "").trim();
        return name && String(part || "").indexOf(name) !== -1;
      });
      return parts.some(isPackagePart) && parts.some(part => !isPackagePart(part));
    }

    function renderServiceItemsHtml(service, mode, booking) {
      const items = splitServiceItems(service);
      if (!items.length) {
        return mode === "calendar" ? "" : `<span class="text-[11px] text-[#8b7365]">未填項目</span>`;
      }
      if (mode === "calendar") {
        const { pkgParts, addOnParts } = classifyServiceParts(service);
        const st = getServiceColorStyle({ service: service, category: "" });
        const labelBits = [];
        if (pkgParts.length) labelBits.push("套票");
        if (addOnParts.length) labelBits.push(addOnParts[0]);
        else if (pkgParts.length) labelBits.push(pkgParts[0]);
        const title = [...pkgParts.map(p => "套票 " + p), ...addOnParts].join("、");
        const extra = Math.max(0, (pkgParts.length + addOnParts.length) - 1);
        const text = labelBits.join(" ") || items[0];
        return `<div class="calendar-service-chip w-full px-1 py-0.5 rounded text-[9px] leading-tight font-semibold truncate ${st.chipClass}" title="${esc(title)}">${esc(text)}${extra > 0 ? ` <span class="font-extrabold opacity-80">+${extra}</span>` : ""}</div>`;
      }
      // 當日排程：套票與加選項目逐項列出，避免多個服務名稱擠成一整行。
      const packageIds = String((booking || {}).usedPackageId || "").split(",").map(id => id.trim()).filter(Boolean);
      const usedPackages = packageIds.map(id => (state.packages || []).find(p => String(p.id) === id)).filter(Boolean);
      const packageNames = usedPackages.map(p => String(p.name || "").trim()).filter(Boolean);
      const packageRowsParts = [];
      const addonRowsParts = [];
      items.forEach(part => {
        const identifiedAsPackage = isPackageServicePart(part) || packageNames.some(name => name && part.includes(name));
        if (identifiedAsPackage) {
          packageRowsParts.push(part.replace(/[（(]\s*(?:套票)?扣\s*1\s*堂\s*[）)]/g, "").replace(/套票扣\s*1\s*堂/g, "").trim());
        } else {
          addonRowsParts.push(formatServicePartForDisplay(part));
        }
      });
      const packageRows = packageRowsParts.map(part => `<div class="day-service-row"><span class="day-service-kind is-package">套票</span><div class="day-service-text">${esc(part)} <span class="day-service-note">（扣 1 堂）</span></div></div>`);
      const addonRows = addonRowsParts.map(part => `<div class="day-service-row"><span class="day-service-kind is-addon">加選</span><div class="day-service-text">${esc(part)}</div></div>`);
      const rows = [...packageRows, ...addonRows];
      return `<div class="day-service-list">${rows.length ? rows.join("") : `<div class="day-service-empty">未填項目</div>`}</div>`;
    }

    function renderCustomerTagsHtml(tags, size) {
      const list = parseCustomerTags(tags);
      if (!list.length) return "";
      const cls = size === "sm"
        ? "px-1.5 py-0.5 rounded-md bg-[#eef2ff] border border-indigo-200 text-[9px] font-extrabold text-indigo-800"
        : "px-2 py-0.5 rounded-full bg-[#eef2ff] border border-indigo-200 text-[10px] font-extrabold text-indigo-800";
      return `<div class="flex flex-wrap gap-1">${list.map(t => `<span class="${cls}">#${esc(t)}</span>`).join("")}</div>`;
    }

    function syncBookingServiceChipsFromInput() {
      const el = document.getElementById("bk_service");
      const box = document.getElementById("bk_serviceChips");
      if (!el || !box) return;
      const items = splitServiceItems(el.value);
      box.innerHTML = items.length
        ? items.map(it => `<span class="inline-flex items-center px-2.5 py-1 rounded-xl bg-white border border-[#e6d5c3] text-[11px] font-extrabold text-[#33241d]">${esc(it)}</span>`).join("")
        : `<span class="text-[11px] text-[#8b7365]">尚未選擇項目（從上方加入套票或服務）</span>`;
    }

    async function changeCalendarMonth(delta) {
      const d = new Date(state.calYear, state.calMonth + delta, 1);
      state.calYear = d.getFullYear();
      state.calMonth = d.getMonth();
      const y = state.calYear;
      const m = String(state.calMonth + 1).padStart(2, "0");
      const probe = `${y}-${m}-15`;
      await ensureBookingsForDate(probe, true);
      renderCalendarGrid();
      // 若目前選取日在此月，刷新當日列表
      if (String(state.selectedDate || "").startsWith(`${y}-${m}`)) {
        renderBoardStats();
        renderDayBookings();
      }
    }

    function renderCalendarGrid() {
      const y = state.calYear;
      const m = state.calMonth;
      document.getElementById("calendarMonthTitle").textContent = `${y}年 ${m + 1}月`;

      const firstDay = new Date(y, m, 1).getDay();
      const daysInMonth = new Date(y, m + 1, 0).getDate();
      const grid = document.getElementById("calendarGrid");

      const approvedBookings = state.bookings.filter(b => isApprovedCalendarStatus(b.status));
      const cells = [];

      for (let i = 0; i < firstDay; i++) {
        cells.push(`<div class="min-h-[92px] rounded-xl bg-[#faf7f4]/50"></div>`);
      }

      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        const dayBks = sortBookingsChronologicalCompletedLast(
          approvedBookings.filter(b => b.date === dateStr)
        );
        const dayBlocks = state.blockedSlots
          .filter(blk => blk.date === dateStr)
          .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")));
        const isSelected = state.selectedDate === dateStr;
        const isToday = dateStr === formatTodayStr();
        const fullBlockObj = dayBlocks.find(blk => blk.fullDay);
        const partialBlocks = dayBlocks.filter(blk => !blk.fullDay);

        let blockBanner = "";
        if (fullBlockObj) {
          const reasonTxt = esc(fullBlockObj.reason || "公休／不開放");
          blockBanner = `
            <div class="calendar-block-banner w-full px-1.5 py-0.5 rounded-md bg-red-600 text-white text-[10px] font-extrabold leading-tight shadow-2xs truncate" title="整天禁約：${reasonTxt}">
              🚫 整天禁約${fullBlockObj.reason ? `·${reasonTxt}` : ""}
            </div>
          `;
        } else if (partialBlocks.length > 0) {
          const shownBlocks = partialBlocks.slice(0, 2).map(blk => {
            const rTxt = esc(blk.reason || "禁約時段");
            return `
              <div class="calendar-block-banner w-full px-1 py-0.5 rounded bg-red-600/90 text-white text-[10px] font-extrabold leading-tight truncate tabular-nums" title="禁約 ${esc(blk.startTime)}-${esc(blk.endTime)}（${rTxt}）">
                🚫 ${esc(blk.startTime)}-${esc(blk.endTime)}
              </div>
            `;
          }).join("");
          const moreBlk = partialBlocks.length > 2
            ? `<div class="calendar-block-banner text-[9px] font-extrabold text-red-700 px-1">+${partialBlocks.length - 2} 禁約</div>`
            : "";
          blockBanner = shownBlocks + moreBlk;
        }

        const maxBookingPreview = fullBlockObj ? 1 : (partialBlocks.length > 0 ? 1 : 2);
        const itemsHtml = dayBks.slice(0, maxBookingPreview).map(b => {
          const st = getServiceColorStyle(b);
          const timeText = esc(b.startTime || "--:--");
          const nameText = esc(b.customerName || "");
          const doneDim = b.status === "已完成" ? "opacity-65" : "";
          const reqMark = (b.status === "改期申請中" || b.status === "取消申請中") ? "⚠️" : "";
          const displayService = getBookingServiceDisplayText(b);
          const itemsHtml = renderServiceItemsHtml(displayService, "calendar");
          return `
            <div class="calendar-booking-item w-full px-1 py-0.5 rounded text-[10px] leading-tight ${st.pillClass} ${doneDim}" title="${timeText} ${nameText} (${esc(displayService)})">
              <div class="calendar-booking-title flex items-center gap-1">
                <span class="font-extrabold shrink-0 tabular-nums">${reqMark}${timeText}</span>
                <span class="truncate font-semibold">${nameText}</span>
              </div>
              ${itemsHtml ? `<div class="mt-0.5 space-y-0.5">${itemsHtml}</div>` : ""}
            </div>
          `;
        }).join("");

        const mobileBookingPreview = Math.min(2, dayBks.length);
        const mobileItemsHtml = dayBks.slice(0, mobileBookingPreview).map(b => {
          const st = getServiceColorStyle(b);
          const displayService = getBookingServiceDisplayText(b);
          const serviceText = String(displayService || "");
          const categoryShort = st.typeKey === "wax" ? "蠟"
            : st.typeKey === "japanese" ? (serviceText.includes("冰肌") ? "冰" : "日")
            : st.typeKey === "mixed" ? "混" : "其他";
          const typeClass = st.typeKey === "wax" ? "is-wax"
            : st.typeKey === "japanese" ? "is-japanese"
            : st.typeKey === "mixed" ? "is-mixed" : "is-other";
          const doneClass = b.status === "已完成" ? "is-done" : "";
          const details = `${b.startTime || "時間未記錄"} ${b.customerName || "客戶"}・${st.typeLabel}・${serviceText || "未指定項目"}`;
          return `<span class="cal-mobile-appt ${typeClass} ${doneClass}" title="${esc(details)}"><time>${esc(b.startTime || "--:--")}</time><i aria-hidden="true"></i><span class="cal-mobile-kind">${categoryShort}</span></span>`;
        }).join("");
        const mobileExtraCount = dayBks.length > mobileBookingPreview
          ? `<span class="cal-more">+${dayBks.length - mobileBookingPreview} 筆</span>` : "";
        const mobileSummaryHtml = mobileItemsHtml
          ? `<span class="cal-mobile-summary" aria-hidden="true">${mobileItemsHtml}${mobileExtraCount}</span>` : "";
        const bookingAria = dayBks.length
          ? `，${dayBks.length}筆預約：${dayBks.map(b => `${b.startTime || "時間未記錄"} ${b.customerName || "客戶"} ${getServiceColorStyle(b).typeLabel} ${getBookingServiceDisplayText(b) || "未指定項目"}`).join("；")}`
          : "，無預約";

        const extraCount = dayBks.length > maxBookingPreview
          ? `<div class="calendar-extra-count text-[10px] font-bold text-[#8c5e43] px-1">+${dayBks.length - maxBookingPreview} 筆預約</div>`
          : "";

        let cardSurfaceClass = "bg-[#fcfaf8] hover:bg-[#f6efe8] border-[#ede1d5]";
        if (isSelected) {
          cardSurfaceClass = fullBlockObj
            ? "cal-full-blocked border-2 border-red-600 ring-2 ring-red-200"
            : "bg-[#fffaf5] border-2 border-[#8c5e43] ring-1 ring-[#8c5e43]/30";
        } else if (fullBlockObj) {
          cardSurfaceClass = "cal-full-blocked border-red-300 hover:border-red-400";
        } else if (partialBlocks.length > 0) {
          cardSurfaceClass = "bg-red-50/40 border-red-300 hover:bg-red-50/70";
        } else if (isToday) {
          cardSurfaceClass = "bg-[#fff7ed] border-[#fdba74] hover:bg-[#ffedd5]";
        }

        cells.push(`
          <button type="button" onclick="selectCalendarDate('${dateStr}')" aria-label="${esc(`${dateStr}${bookingAria}`)}" title="${esc(`${dateStr}${bookingAria}`)}" class="min-h-[84px] p-1 sm:p-1.5 rounded-xl flex flex-col items-start justify-start border transition text-left overflow-hidden ${cardSurfaceClass}">
            <div class="w-full flex items-center justify-between mb-0.5">
              <span class="text-xs font-extrabold ${fullBlockObj ? "text-red-700" : isSelected ? "text-[#8c5e43]" : isToday ? "text-[#c2410c]" : "text-[#3a2a22]"}">${day}${isToday && !isSelected ? "<span class=\"ml-0.5 text-[9px]\">今</span>" : ""}</span>
              ${fullBlockObj
                ? `<span class="text-[9px] px-1 rounded bg-red-100 text-red-700 font-extrabold">休</span>`
                : (dayBks.length > 0 ? `<span class="text-[10px] font-bold text-[#8b7365]">${dayBks.length}</span>` : "")
              }
            </div>
            <div class="w-full space-y-1">
              ${blockBanner}
              ${mobileSummaryHtml}
              ${itemsHtml}
              ${extraCount}
            </div>
          </button>
        `);
      }

      grid.innerHTML = cells.join("");
    }

    async function selectCalendarDate(dateStr) {
      state.selectedDate = dateStr;
      await ensureBookingsForDate(dateStr, true);
      renderBoardStats();
      renderCalendarGrid();
      renderDayBookings();
    }

    function renderDayBookings() {
      const dateStr = state.selectedDate;
      {
        const p = String(dateStr).split("-");
        const wk = ["日","一","二","三","四","五","六"];
        let title = dateStr;
        if (p.length === 3) {
          const dt = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
          title = `${Number(p[1])}/${Number(p[2])}（週${wk[dt.getDay()]}）`;
        }
        document.getElementById("selectedDateTitle").textContent = title;
      }

      const dayBlocks = state.blockedSlots
        .filter(blk => blk.date === dateStr)
        .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")));
      const blockedCardEl = document.getElementById("selectedDateBlockedCard");

      if (dayBlocks.length > 0) {
        blockedCardEl.classList.remove("hidden");
        blockedCardEl.innerHTML = `
          <div class="p-3 rounded-2xl bg-red-50 border border-red-200 space-y-1.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="font-extrabold text-red-800 flex items-center gap-1">🚫 本日已設定禁止預約時段</span>
              <button type="button" onclick="switchAdminTab('management'); switchManagementSubTab('blocked'); openBlockedModal('${dateStr}');" class="text-[11px] font-bold text-red-700 underline hover:text-red-900">
                管理禁約
              </button>
            </div>
            <div class="space-y-1">
              ${dayBlocks.map(blk => `
                <div class="px-2.5 py-1.5 rounded-xl bg-white/90 border border-red-100 flex items-center justify-between gap-2">
                  <span class="font-extrabold text-red-700 tabular-nums">
                    ${blk.fullDay ? "全天 00:00 - 23:59（整天禁約）" : `${esc(blk.startTime)} - ${esc(blk.endTime)}`}
                  </span>
                  <span class="text-[#5c4638] font-semibold truncate">${esc(blk.reason || "不可預約")}</span>
                </div>
              `).join("")}
            </div>
          </div>
        `;
      } else {
        blockedCardEl.classList.add("hidden");
        blockedCardEl.innerHTML = "";
      }

      const listAll = sortBookingsChronologicalCompletedLast(
        state.bookings.filter(b => b.date === dateStr && isApprovedCalendarStatus(b.status))
      );
      const settleCount = listAll.filter(b => isBookingSettlementDue(b)).length;
      const filter = state.dayBookingsFilter || "all";
      const nowF = new Date();
      const isSoonBooking = (b) => {
        if (String(b.status || "").trim() !== "尚未到來") return false;
        if (dateStr !== formatTodayStr()) return false;
        const parts = String(b.startTime || "00:00").split(":");
        const start = new Date(nowF.getFullYear(), nowF.getMonth(), nowF.getDate(), parseInt(parts[0],10)||0, parseInt(parts[1],10)||0, 0);
        const diff = start.getTime() - nowF.getTime();
        return diff >= -30 * 60 * 1000 && diff <= 60 * 60 * 1000;
      };
      let list = listAll;
      if (filter === "settle") list = listAll.filter(b => isBookingSettlementDue(b));
      else if (filter === "soon") list = listAll.filter(isSoonBooking);
      else if (filter === "done") list = listAll.filter(b => b.status === "已完成");

      const filterBar = document.getElementById("dayBookingsFilterBar");
      if (filterBar) {
        const isToday = dateStr === formatTodayStr();
        const soonCount = listAll.filter(isSoonBooking).length;
        filterBar.innerHTML = `
          <button type="button" onclick="state.dayBookingsFilter='all'; renderDayBookings();"
            class="px-3 py-1.5 rounded-full text-[11px] font-extrabold ${filter === "all" ? "bg-[#8c5e43] text-white" : "bg-[#f3ece5] text-[#6a4f3f]"}">
            全部 ${listAll.length}
          </button>
          <button type="button" onclick="state.dayBookingsFilter='settle'; renderDayBookings();"
            class="px-3 py-1.5 rounded-full text-[11px] font-extrabold ${filter === "settle" ? "bg-emerald-700 text-white" : "bg-emerald-50 text-emerald-900 border border-emerald-200"}">
            待結算 ${settleCount}
          </button>
          <button type="button" onclick="state.dayBookingsFilter='soon'; renderDayBookings();"
            class="px-3 py-1.5 rounded-full text-[11px] font-extrabold ${filter === "soon" ? "bg-amber-700 text-white" : "bg-amber-50 text-amber-900 border border-amber-200"}">
            即將到 ${soonCount}
          </button>
          ${isToday
            ? `<span class="inline-flex h-7 min-h-[1.75rem] self-center items-center gap-1.5 px-2.5 rounded-full bg-[#fff7ed] text-[#9a3412] text-[10px] leading-none font-extrabold border border-[#fed7aa]"><i class="w-1.5 h-1.5 rounded-full bg-[#c08457]"></i>今天</span>`
            : `<span class="inline-flex h-7 min-h-[1.75rem] self-center items-center gap-1.5 px-2.5 rounded-full bg-[#fce7f3] text-[#9d174d] text-[10px] leading-none font-extrabold border border-[#f9a8d4]"><i class="w-1.5 h-1.5 rounded-full bg-[#db7ca3]"></i>非今日・已切換日期</span>`}
        `;
      }

      const container = document.getElementById("dayBookingsList");
      if (listAll.length === 0) {
        container.innerHTML = `<div class="text-center py-8 text-xs text-[#8b7365] bg-[#fcfaf8] rounded-xl border border-dashed border-[#e5d8ca]">這天目前沒有已核准排入的預約</div>`;
        return;
      }
      if (list.length === 0) {
        const emptyMessage = filter === "settle"
          ? "目前沒有預約開始時間已超過 30 分鐘、待完成結算的預約"
          : "此篩選下沒有預約";
        container.innerHTML = `<div class="text-center py-6 px-3 text-xs text-[#8b7365] bg-[#fcfaf8] rounded-xl border border-dashed border-[#e5d8ca]">${emptyMessage}</div>`;
        return;
      }

      container.innerHTML = list.map(b => {
        const cust = state.customers.find(c => String(c.id) === String(b.customerId));
        const cons = cust ? state.consultations.find(cn => String(cn.customerId) === String(cust.id)) : null;
        const riskHtml = renderRiskBadgesHtml(cons, true);
        const visits = cust ? getCustomerEffectiveVisitCount(cust) : 0;
        const rev = safeNumber(b.finalPrice, 0);
        const colorStyle = getServiceColorStyle(b);
        const isCompleted = b.status === "已完成";
        const isPendingSettle = b.status === "尚未到來" || b.status === "已報到";
        const soon = isSoonBooking(b);
        const lineClean = cust ? sanitizeLineDisplayName(cust.lineDisplayName) : "";
        const statusLabel = b.status === "尚未到來" ? "尚未報到" : (b.status || "");
        const statusMeta = {
          "待審核": ["⏳", "bg-violet-100 text-violet-800"],
          "尚未到來": ["📅", soon ? "bg-emerald-100 text-emerald-800" : "bg-sky-100 text-sky-800"],
          "已報到": ["📍", "bg-orange-100 text-orange-800"],
          "已完成": ["✓", "bg-emerald-100 text-emerald-800"],
          "取消": ["✕", "bg-stone-200 text-stone-600"], "已取消": ["✕", "bg-stone-200 text-stone-600"],
          "改期申請中": ["↻", "bg-amber-100 text-amber-900"],
          "取消申請中": ["⚠", "bg-rose-100 text-rose-800"]
        };
        const [statusIcon, statusColor] = statusMeta[b.status] || ["•", "bg-[#f1e7dd] text-[#6a4f3f]"];
        const nextStepLabel = isPendingSettle ? "完成結算" : isCompleted ? "查看結算" : "編輯預約";
        const tagsHtml = cust ? renderCustomerTagsHtml(cust.tags, "sm") : "";
        const typeBadge = `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-extrabold ${colorStyle.pillClass}">${esc(colorStyle.typeLabel || "其他")}</span>`;
        const displayService = getBookingServiceDisplayText(b);
        const railCls = isCompleted && colorStyle.typeKey !== "mixed"
          ? "bg-[#d9d0c6]"
          : soon
            ? "bg-emerald-500"
            : (colorStyle.railClass || "bg-[#c4a484]");
        const surface = isCompleted
          ? "border-[#e8e0d6] bg-[#f7f4f0]"
          : soon
            ? "border-emerald-200 bg-gradient-to-r from-emerald-50/90 to-white"
            : "border-[#eadfd4] bg-white";
        const metaBits = [];
        if (visits) metaBits.push(`來店 ${visits}`);
        if (lineClean) metaBits.push(lineClean);
        if (b.note) metaBits.push(b.note);
        return `
          <div class="rounded-2xl border ${surface} overflow-hidden shadow-sm">
            <div class="flex">
              <div class="w-1.5 shrink-0 ${railCls}"></div>
              <div class="flex-1 min-w-0 p-3 flex flex-col gap-2">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-base font-extrabold text-[#2f2622] tabular-nums leading-none">${esc(b.startTime)}</span>
                      <span class="text-[11px] font-bold text-[#a08b7a] tabular-nums">– ${esc(b.endTime || "")}</span>
                      ${soon ? `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-extrabold bg-emerald-600 text-white">即將到</span>` : ""}
                      <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-extrabold ${statusColor}"><span aria-hidden="true">${statusIcon}</span>${esc(statusLabel)}</span>
                    </div>
                    <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span class="text-sm font-extrabold text-[#8c5e43] leading-none">${esc(b.customerName)}</span>
                      ${typeBadge}
                    </div>
                  </div>
                  <div class="text-right shrink-0">
                    <div class="text-sm font-extrabold text-[#8c5e43] tabular-nums leading-none">$${rev.toLocaleString()}</div>
                    <div class="text-[10px] font-bold text-[#9b8577] mt-0.5">${esc(b.payMethod || "—")}</div>
                  </div>
                </div>
                ${tagsHtml || riskHtml ? `
                  <div class="flex flex-wrap gap-1 items-center">
                    ${tagsHtml || ""}${riskHtml || ""}
                  </div>` : ""}
                <div class="rounded-xl bg-[#fcfaf8] border border-[#f0e7dd] px-2.5 py-1.5 text-[12px] text-[#4a382f] leading-snug">
                  ${renderServiceItemsHtml(displayService, "day", b)}
                </div>
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="text-[10px] text-[#9b8577] font-semibold truncate max-w-[55%]">
                    ${metaBits.length ? esc(metaBits.join(" · ")) : "&nbsp;"}
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    ${isPendingSettle ? `
                      <button type="button" onclick="openSettleModal('${escJs(b.id)}')"
                        class="h-9 px-3.5 rounded-full text-[11px] font-extrabold btn-primary shadow-sm" aria-label="${nextStepLabel}，預約 ${esc(b.customerName)}">${nextStepLabel}</button>
                    ` : ""}
                    <button type="button" onclick="openBookingModalById('${escJs(b.id)}')"
                      class="h-8 px-2.5 rounded-full text-[11px] font-bold bg-white border border-[#e0d2c3] text-[#6a5344] hover:bg-[#f7f1ea]">編輯</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join("");
    }

    function clearCustomerBookingRequestTags_(note) {
      return String(note || "")
        .replace(/\[顧客申請(?:改期→|取消)[^\]]*\]/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
    }

    async function updateBookingStatusToFirestore_(bookingId, newStatus, extraPatch = {}) {
      if (!fuyuFirebaseDb || !fuyuFirebaseAuth || !fuyuFirebaseAuth.currentUser) throw new Error("Firebase 登入狀態已失效，請重新登入");
      const booking = (state.bookings || []).find(b => String(b.id) === String(bookingId));
      if (!booking) throw new Error("找不到這筆預約，請先重新整理資料");
      const patch = { ...(extraPatch || {}), status: String(newStatus || ""), updatedAt: new Date().toISOString() };
      const updated = { ...booking, ...patch };
      const result = await apiPost({
        action: "saveBookingAdmin",
        payload: updated,
        operationLabel: newStatus === "已取消" ? "同意取消預約" : "核准預約"
      });
      applyBookingSaveResult(result);
      const saved = result.booking || updated;
      // applyBookingSaveResult 已更新並重繪受影響畫面，不再重複 render。
      // 操作紀錄由同一筆 GAS 儲存 API 寫入，避免核准／取消後再多等一次 log API。
      return saved;
    }

    function acquirePendingBookingActionLock_(bookingId) {
      state.pendingBookingActionIds = state.pendingBookingActionIds || {};
      const key = String(bookingId || "");
      if (!key || state.pendingBookingActionIds[key]) {
        showToast("這筆預約正在處理，請稍候", false, "info");
        return false;
      }
      state.pendingBookingActionIds[key] = true;
      return true;
    }

    function releasePendingBookingActionLock_(bookingId) {
      if (state.pendingBookingActionIds) delete state.pendingBookingActionIds[String(bookingId || "")];
    }

    async function confirmEditPendingBooking(bookingId) {
      const booking = (state.bookings || []).find(b => String(b.id) === String(bookingId));
      if (!booking) return showToast("找不到這筆預約，請先重新同步", true);
      const label = `${booking.customerName || "客戶"}｜${booking.date || ""} ${booking.startTime || ""}`;
      const isRescheduleRequest = String(booking.status || "").trim() === "改期申請中";
      const requestedDate = String(booking.customerRequestedDate || "").trim();
      const requestedStartTime = String(booking.customerRequestedStartTime || "").trim();
      const requestedLabel = requestedDate && requestedStartTime ? `\n客戶希望改至：${requestedDate} ${requestedStartTime}` : "";
      if (!confirm(`即將編輯 ${label}。${requestedLabel}\n\n請確認預約日期／時間。改期申請的新時段會先預填，仍請核對時段是否可用；單純打開編輯視窗不會核准或取消申請。繼續嗎？`)) return;
      closeReminderModal();
      const opened = await openBookingModalById(String(bookingId));
      if (!opened) return;
      if (isRescheduleRequest && requestedDate && requestedStartTime) {
        document.getElementById("bk_date").value = requestedDate;
        document.getElementById("bk_startTime").value = requestedStartTime;
        recalcAdminBookingFromSelectedItems(false);
        await handleBookingDateChange();
      }
    }

    async function resolveCustomerRescheduleToOriginal_(bookingId) {
      if (!acquirePendingBookingActionLock_(bookingId)) return;
      const booking = (state.bookings || []).find(b => String(b.id) === String(bookingId));
      if (!booking || String(booking.status || "").trim() !== "改期申請中") {
        releasePendingBookingActionLock_(bookingId);
        return showToast("這筆預約已不在改期待審核狀態，請重新同步", true);
      }
      const label = `${booking.customerName || "客戶"}｜${booking.date || ""} ${booking.startTime || ""}`;
      if (!confirm(`確定保留原約並結束改期申請嗎？\n\n${label}\n\n此操作不會更改原日期與時間，會清除改期申請標記，並同步將客戶端狀態改回「已排程」。若要接受客戶希望時段，請改按「編輯希望時段」。`)) {
        releasePendingBookingActionLock_(bookingId);
        return;
      }
      try {
        setLoading(true, "保留原約並結束改期申請中...");
        await updateBookingStatusToFirestore_(bookingId, "尚未到來", {
          note: clearCustomerBookingRequestTags_(booking.note),
          customerRequestedDate: "",
          customerRequestedStartTime: "",
          customerRequestSyncKey: ""
        });
        if (!document.getElementById("reminderModal").classList.contains("hidden")) openReminderModal("pending");
        showToast("已保留原約並結束改期申請；客戶端已同步為已排程");
      } catch (err) {
        showToast(err.message || "操作失敗", true);
      } finally {
        setLoading(false);
        releasePendingBookingActionLock_(bookingId);
      }
    }

    async function quickApproveBooking(bookingId) {
      if (!acquirePendingBookingActionLock_(bookingId)) return;
      const targetBooking = (state.bookings || []).find(b => String(b.id) === String(bookingId));
      if (!targetBooking) {
        releasePendingBookingActionLock_(bookingId);
        return showToast("找不到這筆預約，請先重新同步", true);
      }
      const currentStatus = String(targetBooking.status || "").trim();
      if (currentStatus === "改期申請中") {
        releasePendingBookingActionLock_(bookingId);
        return showToast("改期申請請按「編輯希望時段」完成核准，或選擇保留原約；不可只改狀態核准", true);
      }
      const isCancelRequest = currentStatus === "取消申請中";
      const label = `${targetBooking.customerName || "客戶"}｜${targetBooking.date || ""} ${targetBooking.startTime || ""}`;
      const confirmation = isCancelRequest
        ? `確定要「保留原約」嗎？\n\n${label}\n\n此操作會撤回客戶的取消申請，把店家與客戶端狀態都改回「尚未到來」，預約仍有效。`
        : `確定要核准此預約並排入月曆嗎？\n\n${label}\n目前狀態：${currentStatus || "未知"}`;
      if (!confirm(confirmation)) {
        releasePendingBookingActionLock_(bookingId);
        return;
      }
      try {
        setLoading(true, "核准並排入月曆中...");
        await updateBookingStatusToFirestore_(bookingId, "尚未到來", isCancelRequest ? {
          note: clearCustomerBookingRequestTags_(targetBooking.note),
          customerRequestedDate: "",
          customerRequestedStartTime: "",
          customerRequestSyncKey: ""
        } : {});
        if (!document.getElementById("reminderModal").classList.contains("hidden")) {
          openReminderModal("pending");
        }
        showToast(isCancelRequest
          ? "已撤回取消申請；客戶端狀態已改回已排程"
          : "已核准並更新預約狀態");
      } catch (err) {
        showToast(err.message || "核准失敗", true);
      } finally {
        setLoading(false);
        releasePendingBookingActionLock_(bookingId);
      }
    }

    async function quickApproveCancelBooking(bookingId) {
      if (!acquirePendingBookingActionLock_(bookingId)) return;
      const targetBooking = (state.bookings || []).find(b => String(b.id) === String(bookingId));
      if (!targetBooking) {
        releasePendingBookingActionLock_(bookingId);
        return showToast("找不到這筆預約，請先重新同步", true);
      }
      const label = `${targetBooking.customerName || "客戶"}｜${targetBooking.date || ""} ${targetBooking.startTime || ""}`;
      if (!confirm(`確定要「同意取消」嗎？\n\n${label}\n\n此操作會把店家與客戶端預約狀態改為「已取消」，並釋出時段。若不確定，請按「取消」返回。`)) {
        releasePendingBookingActionLock_(bookingId);
        return;
      }
      try {
        setLoading(true, "確認取消該筆預約中...");
        await updateBookingStatusToFirestore_(bookingId, "已取消", {
          note: clearCustomerBookingRequestTags_(targetBooking.note),
          customerRequestedDate: "",
          customerRequestedStartTime: "",
          customerRequestSyncKey: ""
        });
        if (!document.getElementById("reminderModal").classList.contains("hidden")) {
          openReminderModal("pending");
        }
        showToast("已同意取消並同步客戶端狀態，時段已釋出");
      } catch (err) {
        showToast(err.message || "操作失敗", true);
      } finally {
        setLoading(false);
        releasePendingBookingActionLock_(bookingId);
      }
    }


    /* ==================== 完成結算彈窗（儲值不足補現金 + 三堂套票連動） ==================== */
    function openSettleModal(bookingId) {
      const b = state.bookings.find(x => String(x.id) === String(bookingId));
      if (!b) return;

      const rawBasePrice = safeMoney(b.finalPrice !== undefined && b.finalPrice !== null ? b.finalPrice : b.originalPrice, 0);
      const hasUsedPackages = String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean).length > 0;
      const hasPackageAddOns = bookingHasPackageAddOns(b);
      // 相容舊資料：單一套票服務即使保留舊標價也不可再次收款。
      const basePrice = hasUsedPackages && !hasPackageAddOns ? 0 : rawBasePrice;
      document.getElementById("st_bookingId").value = b.id;
      document.getElementById("st_basePrice").value = basePrice;
      document.getElementById("st_couponPreApplied").value = String(b.usedCouponId || "");
      document.getElementById("st_basePriceText").textContent = `$${basePrice.toLocaleString()}`;
      document.getElementById("st_bookingSummary").textContent = `${b.date} ${b.startTime} · ${b.customerName}（${b.service || "未指定項目"}）`;
      const initialEl = document.getElementById("st_customerInitial");
      if (initialEl) initialEl.textContent = String(b.customerName || "客").trim().slice(0, 1) || "客";
      const timeEl = document.getElementById("st_timeText");
      if (timeEl) timeEl.textContent = `${String(b.startTime || "").slice(0, 5)}${b.endTime ? `–${String(b.endTime).slice(0, 5)}` : ""}`;
      const serviceEl = document.getElementById("st_serviceText");
      if (serviceEl) serviceEl.textContent = b.service || "未指定項目";
      const statusEl = document.getElementById("st_statusPill");
      if (statusEl) {
        const isArrived = String(b.status || "").trim() === "已報到";
        statusEl.textContent = isArrived ? "已報到 · 待結算" : "待結算";
        statusEl.className = `px-2.5 py-1 rounded-full border text-[10px] font-extrabold ${isArrived ? "bg-sky-50 text-sky-800 border-sky-100" : "bg-emerald-50 text-emerald-800 border-emerald-100"}`;
      }
      document.getElementById("st_finalPrice").value = basePrice;
      // 結算備註是本次結帳的新紀錄，不沿用預約備註，讓店家自行填寫。
      document.getElementById("st_note").value = "";
      const baseItemsBox = document.getElementById("st_baseItemsText");
      if (baseItemsBox) {
        const displayService = getBookingServiceDisplayText(b);
        baseItemsBox.innerHTML = displayService
          ? renderServiceItemsHtml(displayService, "schedule")
          : `<span class="text-[#8b7365]">未填項目</span>`;
      }
      document.getElementById("st_splitCashFallback").checked = false;

      // 顯示該會員諮詢表高風險紅旗提醒
      const riskBox = document.getElementById("st_riskAlertBox");
      const cons = b.customerId ? state.consultations.find(cn => String(cn.customerId) === String(b.customerId)) : null;
      const riskHtml = renderRiskBadgesHtml(cons, false);
      if (riskHtml) {
        riskBox.classList.remove("hidden");
        riskBox.innerHTML = `
          <div class="p-2.5 rounded-2xl bg-rose-50 border border-rose-200 flex flex-wrap items-center gap-1.5 text-xs">
            <span class="font-extrabold text-rose-900">顧客體質提醒：</span>
            ${riskHtml}
          </div>
        `;
      } else {
        riskBox.classList.add("hidden");
        riskBox.innerHTML = "";
      }

      const hasPackageAddOnCharge = hasUsedPackages && basePrice > 0;
      // 套票是既有預付權益，只扣堂；有加選費用時預設以預約付款方式收取（失效／舊值則用現金）。
      const rawSavedPay = String(b.payMethod || "");
      const savedPay = rawSavedPay.indexOf("轉帳") !== -1 ? "轉帳"
        : rawSavedPay.indexOf("扣儲值金") !== -1 ? "扣儲值金"
        : rawSavedPay.indexOf("現金") !== -1 ? "現金"
        : rawSavedPay === "三堂套票" ? "三堂套票" : "現金";
      const defaultPay = hasUsedPackages
        ? (hasPackageAddOnCharge ? (savedPay === "三堂套票" ? "現金" : savedPay) : "三堂套票")
        : savedPay;
      document.getElementById("st_payMethod").value = defaultPay;

      const coupSel = document.getElementById("st_couponId");
      const preAppliedCouponIds = String(b.usedCouponId || "").split(",").map(x => x.trim()).filter(Boolean);
      const availCoupons = b.customerId
        ? getVisibleCoupons().filter(cp =>
            (cp.status === "可使用" || preAppliedCouponIds.indexOf(String(cp.couponId)) !== -1) &&
            String(cp.customerId) === String(b.customerId)
          )
        : [];
      coupSel.innerHTML = `<option value="">不使用優惠券</option>` + availCoupons.map(cp =>
        `<option value="${esc(cp.couponId)}" ${preAppliedCouponIds.indexOf(String(cp.couponId)) !== -1 ? "selected" : ""}>${esc(cp.title)}${preAppliedCouponIds.indexOf(String(cp.couponId)) !== -1 ? "（已於預約折抵）" : `（折 $${safeMoney(cp.discountAmount, 0)}）`}</option>`
      ).join("");
      coupSel.disabled = preAppliedCouponIds.length > 0;

      // 填入該會員可用套票方案
      const pkgSel = document.getElementById("st_packageId");
      const todayStr = formatTodayStr();
      const availPkgs = b.customerId
        ? (state.packages || []).filter(p =>
            String(p.customerId) === String(b.customerId) &&
            safeNumber(p.remainingSessions, 0) > 0 &&
            (!p.expiresDate || p.expiresDate >= todayStr)
          )
        : [];
      if (availPkgs.length > 0) {
        const suggestedPkgIds = getSuggestedSettlePackageIds(b, availPkgs);
        pkgSel.innerHTML = availPkgs.map(p =>
          `<option value="${esc(p.id)}" ${suggestedPkgIds.indexOf(String(p.id)) !== -1 ? "selected" : ""}>${esc(p.name)}（剩餘 ${safeNumber(p.remainingSessions, 0)}/${safeNumber(p.totalSessions, 3)} 堂${p.expiresDate ? `・效期 ${esc(p.expiresDate)}` : ""}）</option>`
        ).join("");
      } else {
        pkgSel.innerHTML = `<option value="">⚠️ 此會員目前無可用套票（請點右上方新增）</option>`;
      }

      syncSettlePackageCards();
      syncSettlePayMethodCards();
      onSettleCouponChange();
      onSettlePayMethodChange();
      document.getElementById("settleModal").classList.remove("hidden");
    }

    function closeSettleModal() {
      document.getElementById("settleModal").classList.add("hidden");
    }

    function getSettleSelectedPackageIds() {
      const sel = document.getElementById("st_packageId");
      return sel ? Array.from(sel.selectedOptions).map(o => String(o.value || "")).filter(Boolean) : [];
    }

    function getSuggestedSettlePackageIds(b, availPkgs) {
      if (!b || !Array.isArray(availPkgs) || !availPkgs.length) return [];
      const existing = String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean);
      const intentText = `${String(b.service || "")} ${String(b.payMethod || "")}`;
      const explicitIntent = intentText.indexOf("套票") !== -1 || intentText.indexOf("扣堂") !== -1;
      if (!explicitIntent) return existing.filter(id => availPkgs.some(p => String(p.id) === id));
      const byName = availPkgs.filter(p => String(p.name || "").trim() && intentText.indexOf(String(p.name).trim()) !== -1).map(p => String(p.id));
      const ids = existing.filter(id => availPkgs.some(p => String(p.id) === id));
      return [...new Set([...ids, ...byName])];
    }

    function smartSelectSettlePackages() {
      const bkId = document.getElementById("st_bookingId").value;
      const b = state.bookings.find(x => String(x.id) === String(bkId));
      const sel = document.getElementById("st_packageId");
      if (!b || !sel) return;
      const todayStr = formatTodayStr();
      const availPkgs = (state.packages || []).filter(p => String(p.customerId) === String(b.customerId) && safeNumber(p.remainingSessions, 0) > 0 && (!p.expiresDate || p.expiresDate >= todayStr));
      const ids = getSuggestedSettlePackageIds(b, availPkgs);
      if (!ids.length) return showToast("這筆預約沒有足夠明確的套票標記，為避免誤扣堂請手動選擇", true);
      Array.from(sel.options).forEach(o => { o.selected = ids.indexOf(String(o.value)) !== -1; });
      syncSettlePackageCards();
      onSettlePackageChange();
      onSettlePayMethodChange();
      showToast(`已智能帶入 ${ids.length} 張套票，送出前仍可逐張調整`);
    }

    function syncSettlePackageCards() {
      const box = document.getElementById("st_packageList");
      const sel = document.getElementById("st_packageId");
      if (!box || !sel) return;
      const selected = new Set(getSettleSelectedPackageIds());
      const options = Array.from(sel.options).filter(o => String(o.value || "").trim());
      if (!options.length) {
        box.innerHTML = `<div class="p-3 rounded-xl bg-white/80 border border-dashed border-[#d9c7b6] text-[11px] text-[#8b7365]">此會員目前沒有可用套票。可點右上角「+ 新增套票」建立後再回來核銷。</div>`;
        return;
      }
      box.innerHTML = options.map(o => {
        const p = (state.packages || []).find(x => String(x.id) === String(o.value)) || {};
        const checked = selected.has(String(o.value));
        const rem = safeNumber(p.remainingSessions, 0);
        const total = safeNumber(p.totalSessions, 3);
        return `<label class="block cursor-pointer rounded-2xl border p-3 transition ${checked ? "bg-white border-indigo-400 ring-2 ring-indigo-100 shadow-sm" : "bg-white/70 border-[#e3d3c3] hover:border-indigo-200"}">
          <input type="checkbox" class="sr-only" ${checked ? "checked" : ""} onchange="toggleSettlePackage('${escJs(o.value)}', this.checked)" />
          <span class="flex items-center gap-3">
            <span class="w-6 h-6 rounded-lg border flex items-center justify-center text-xs font-extrabold shrink-0 ${checked ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-[#d9c7b6] text-transparent"}">✓</span>
            <span class="min-w-0 flex-1">
              <span class="block font-extrabold text-[#33241d] truncate">${esc(p.name || o.textContent || "套票")}</span>
              <span class="block text-[10px] text-[#8b7365] mt-0.5">剩餘 ${rem}/${total} 堂${p.expiresDate ? ` · 效期 ${esc(p.expiresDate)}` : " · 無期限"}</span>
            </span>
            <span class="shrink-0 px-2 py-1 rounded-full text-[10px] font-extrabold ${checked ? "bg-indigo-50 text-indigo-800" : "bg-[#f3ece5] text-[#8b7365]"}">${checked ? "核銷 1 堂" : "可選"}</span>
          </span>
        </label>`;
      }).join("");
    }

    function toggleSettlePackage(packageId, checked) {
      const sel = document.getElementById("st_packageId");
      if (!sel) return;
      Array.from(sel.options).forEach(o => {
        if (String(o.value) === String(packageId)) o.selected = !!checked;
      });
      syncSettlePackageCards();
      onSettlePackageChange();
    }

    function clearSettlePackages() {
      const sel = document.getElementById("st_packageId");
      if (!sel) return;
      Array.from(sel.options).forEach(o => { o.selected = false; });
      syncSettlePackageCards();
      onSettlePayMethodChange();
      showToast("已取消套票選取，本次不會扣堂");
    }

    function setSettlePayMethod(method) {
      const sel = document.getElementById("st_payMethod");
      if (!sel) return;
      sel.value = method;
      syncSettlePayMethodCards();
      onSettlePayMethodChange();
    }

    function syncSettlePayMethodCards() {
      const sel = document.getElementById("st_payMethod");
      const method = sel ? String(sel.value || "") : "";
      document.querySelectorAll("#st_payMethodCards .st-pay-card").forEach(btn => {
        const active = String(btn.getAttribute("data-pay-method") || "") === method;
        btn.className = `st-pay-card p-2.5 rounded-2xl border text-left transition ${active
          ? "bg-[#8c5e43] text-white border-[#8c5e43] shadow-sm"
          : "bg-white text-[#4a382f] border-[#e0d2c3] hover:bg-[#faf6f2]"}`;
        if (btn.disabled) btn.className += " st-pay-card--off";
      });
    }

    function updateSettleSummary() {
      const box = document.getElementById("st_summaryBox");
      if (!box) return;
      const base = safeMoney(document.getElementById("st_basePrice").value, 0);
      const finalPrice = safeMoney(document.getElementById("st_finalPrice").value, 0);
      const method = String((document.getElementById("st_payMethod") || {}).value || "");
      const packageIds = getSettleSelectedPackageIds();
      const discount = Math.max(0, base - finalPrice);
      const cust = (() => {
        const bkId = document.getElementById("st_bookingId").value;
        const booking = state.bookings.find(x => String(x.id) === String(bkId));
        return booking && booking.customerId ? state.customers.find(c => String(c.id) === String(booking.customerId)) : null;
      })();
      const balance = cust ? safeNumber(cust.balance, 0) : 0;
      const splitCashFallback = !!(document.getElementById("st_splitCashFallback") || {}).checked;
      let cashCollected = 0;
      let storedDeducted = 0;
      if (method === "現金" || method === "轉帳") cashCollected = finalPrice;
      if (method === "扣儲值金") {
        storedDeducted = Math.min(finalPrice, Math.max(0, balance));
        cashCollected = splitCashFallback ? Math.max(0, finalPrice - storedDeducted) : 0;
      }
      const hasPackageAddonCharge = packageIds.length > 0 && finalPrice > 0;
      const rows = [];
      rows.push(`<div class="settlement-flow-head"><span class="settlement-flow-title">本次結算拆分</span><span class="settlement-flow-badge bg-[#f3ece5] text-[#6a4f3f]">請核對後送出</span></div>`);
      rows.push(`<div class="settlement-line"><span class="settlement-line-label">原定項目金額</span><span class="settlement-line-value">$${base.toLocaleString()}</span></div>`);
      if (discount > 0) rows.push(`<div class="settlement-line"><span class="settlement-line-label text-emerald-700">優惠折抵</span><span class="settlement-line-value text-emerald-700">-$${discount.toLocaleString()}</span></div>`);
      rows.push(`<div class="settlement-line"><span class="settlement-line-label font-extrabold">${hasPackageAddonCharge ? "套票外加選金額" : "本次應結算"}</span><span class="settlement-line-value text-lg text-[#8c5e43]">$${finalPrice.toLocaleString()}</span></div>`);
      if (storedDeducted > 0) rows.push(`<div class="settlement-line wallet"><span class="settlement-line-label">💳 儲值金扣抵<br><small>從會員餘額扣除</small></span><span class="settlement-line-value">-$${storedDeducted.toLocaleString()}</span></div>`);
      if (cashCollected > 0) rows.push(`<div class="settlement-line cash"><span class="settlement-line-label">${method === "扣儲值金" ? "💵 不足額現金補收" : "💵 現金／轉帳實收"}<br><small>${method === "扣儲值金" ? "不會再扣會員儲值金" : "列入本次現金流"}</small></span><span class="settlement-line-value">$${cashCollected.toLocaleString()}</span></div>`);
      if (method === "扣儲值金" && !storedDeducted && !cashCollected) rows.push(`<div class="settlement-line wallet"><span class="settlement-line-label">💳 儲值金扣抵</span><span class="settlement-line-value">$0（未扣款）</span></div>`);
      rows.push(`<div class="settlement-line"><span class="settlement-line-label">付款方式</span><span class="settlement-line-value"><span class="px-2 py-0.5 rounded-full bg-white border border-[#e0d2c3]">${esc(method || "未選擇")}</span></span></div>`);
      if (packageIds.length) {
        const after = packageIds.map(id => {
          const p = (state.packages || []).find(x => String(x.id) === String(id));
          return p ? `${p.name || "套票"} 餘 ${Math.max(0, safeNumber(p.remainingSessions, 0) - 1)} 堂` : "套票";
        }).join("、");
        rows.push(`<div class="flex items-start justify-between gap-2"><span class="text-[#8b7365]">既有套票</span><span class="text-right font-extrabold text-indigo-800">本次只扣堂、不重複收套票費<br>${packageIds.length} 張 · 各 1 堂 · ${esc(after)}</span></div>`);
      }
      if (method === "三堂套票" && !packageIds.length) {
        rows.push(`<div class="rounded-xl bg-amber-50 border border-amber-200 px-2.5 py-2 text-[11px] font-bold text-amber-900">尚未選擇套票；送出前請先勾選上方套票卡片。</div>`);
      } else if (method === "三堂套票" && packageIds.length && finalPrice > 0) {
        rows.push(`<div class="rounded-xl bg-amber-50 border border-amber-200 px-2.5 py-2 text-[11px] font-bold text-amber-900">本次有套票外加選金額 $${finalPrice.toLocaleString()}；請改選現金、轉帳或扣儲值金收取加選費用。</div>`);
      }
      box.innerHTML = rows.join("");
    }

    function onSettleCouponChange() {
      const basePrice = safeMoney(document.getElementById("st_basePrice").value, 0);
      const preApplied = String(document.getElementById("st_couponPreApplied").value || "").trim();
      if (preApplied) {
        document.getElementById("st_finalPrice").value = safeMoney(basePrice, 0);
        onSettlePayMethodChange();
        return;
      }
      const couponId = document.getElementById("st_couponId").value;
      const cp = couponId ? getVisibleCoupons().find(x => String(x.couponId) === String(couponId)) : null;
      const discount = cp ? safeMoney(cp.discountAmount, 0) : 0;
      document.getElementById("st_finalPrice").value = Math.max(0, safeMoney(basePrice, 0) - discount);
      onSettlePayMethodChange();
    }

    function onSettlePackageChange() {
      const bkId = document.getElementById("st_bookingId").value;
      const b = state.bookings.find(x => String(x.id) === String(bkId));
      const hintBox = document.getElementById("st_packageHistoryHint");
      if (!b || !b.customerId) {
        hintBox.textContent = "";
        updateSettleSummary();
        return;
      }
      const pastPkgBookings = state.bookings.filter(x =>
        String(x.customerId) === String(b.customerId) &&
        x.status === "已完成" &&
        String(x.payMethod || "").indexOf("套票") !== -1
      );
      const pastSameService = state.bookings.filter(x =>
        String(x.customerId) === String(b.customerId) &&
        x.status === "已完成"
      ).slice(0, 3);

      const lines = [];
      if (pastPkgBookings.length > 0) {
        lines.push(`📌 歷史套票核銷紀錄：累計 ${pastPkgBookings.length} 次（最近：${pastPkgBookings[0].date} ${pastPkgBookings[0].service}）`);
      } else {
        lines.push("📌 此會員尚無歷史套票核銷紀錄。");
      }
      if (pastSameService.length > 0) {
        lines.push(`🕒 最近消費：${pastSameService.map(x => `${x.date} ${x.service}`).join("、")}`);
      }
      hintBox.innerHTML = lines.map(l => `<div>${esc(l)}</div>`).join("");
      updateSettleSummary();
    }

    function openQuickPackageFromSettle() {
      const bkId = document.getElementById("st_bookingId").value;
      const b = state.bookings.find(x => String(x.id) === String(bkId));
      if (!b || !b.customerId) return showToast("非會員散客無法建立套票", true);
      openPackageModal(b.customerId, b.customerName);
    }

    function getSettlePayAvailability_() {
      const bkId = document.getElementById("st_bookingId").value;
      const b = (state.bookings || []).find(x => String(x.id) === String(bkId));
      const cust = b && b.customerId ? (state.customers || []).find(c => String(c.id) === String(b.customerId)) : null;
      const balance = cust ? safeNumber(cust.balance, 0) : 0;
      const pkgSel = document.getElementById("st_packageId");
      const pkgCount = pkgSel ? Array.from(pkgSel.options).filter(o => o.value).length : 0;
      return {
        stored: { ok: !!cust && balance > 0, text: !cust ? "非會員散客" : (balance > 0 ? `餘額 $${balance.toLocaleString()}` : "無儲值金") },
        pkg: { ok: !!cust && pkgCount > 0, text: !cust ? "非會員散客" : (pkgCount > 0 ? `可用 ${pkgCount} 張` : "無可用套票") }
      };
    }

    function applySettlePayGuards_() {
      const av = getSettlePayAvailability_();
      const sel = document.getElementById("st_payMethod");
      document.querySelectorAll("#st_payMethodCards .st-pay-card").forEach(btn => {
        const m = String(btn.getAttribute("data-pay-method") || "");
        const info = m === "扣儲值金" ? av.stored : (m === "三堂套票" ? av.pkg : null);
        if (!info) return;
        const sub = btn.querySelector("span:last-child");
        if (sub && !btn.dataset.origSub) btn.dataset.origSub = sub.textContent;
        btn.disabled = !info.ok;
        btn.setAttribute("aria-disabled", info.ok ? "false" : "true");
        if (sub) sub.textContent = info.ok ? info.text : `${info.text}・無法使用`;
      });
      if (sel && ((sel.value === "扣儲值金" && !av.stored.ok) || (sel.value === "三堂套票" && !av.pkg.ok))) {
        const was = sel.value;
        sel.value = "現金";
        showToast(`${was === "扣儲值金" ? "此客人沒有儲值金" : "此客人沒有可用套票"}，已改為現金收款`, false);
      }
    }

    function onSettlePayMethodChange() {
      applySettlePayGuards_();
      const method = document.getElementById("st_payMethod").value;
      const hint = document.getElementById("st_memberBalanceHint");
      const splitBox = document.getElementById("st_splitCashBox");
      const splitChk = document.getElementById("st_splitCashFallback");
      const splitBreakdown = document.getElementById("st_splitCashBreakdown");
      const pkgBox = document.getElementById("st_packageSelectBox");
      const pkgWarning = document.getElementById("st_packagePaymentWarning");
      const priceLabel = document.getElementById("st_finalPriceLabel");
      const priceHint = document.getElementById("st_finalPriceHint");

      const bkId = document.getElementById("st_bookingId").value;
      const b = state.bookings.find(x => String(x.id) === String(bkId));
      const cust = b && b.customerId ? state.customers.find(c => String(c.id) === String(b.customerId)) : null;
      const finalPrice = safeMoney(document.getElementById("st_finalPrice").value, 0);

      const pkgSel = document.getElementById("st_packageId");
      const hasSelectedPackage = !!(pkgSel && Array.from(pkgSel.selectedOptions).some(o => !!o.value));
      if (priceLabel && priceHint) {
        if (hasSelectedPackage && method !== "三堂套票") {
          priceLabel.textContent = "套票外加選項目實收金額 ($) *";
          priceHint.textContent = "既有套票只扣堂、不再收套票費；此金額僅為套票外加選項目費用。";
        } else if (method === "三堂套票" && hasSelectedPackage && finalPrice > 0) {
          priceLabel.textContent = "套票外加選項目金額 ($) *";
          priceHint.textContent = "此預約有套票外的加選金額；請改選現金、轉帳或扣儲值金收款，套票仍只扣堂。";
        } else if (method === "三堂套票") {
          priceLabel.textContent = "本次套票服務標價 ($) *";
          priceHint.textContent = "既有套票只扣 1 堂，不再收取套票費用；若有加選服務，請另選付款方式。";
        } else if (method === "扣儲值金") {
          priceLabel.textContent = `${hasSelectedPackage ? "加選項目" : "本次結算"}金額（扣儲值）*`;
          priceHint.textContent = splitChk && splitChk.checked
            ? `先扣儲值餘額，不足額以現金補收；${hasSelectedPackage ? "套票另只扣堂" : "結算後會顯示實際扣抵與補現金"}。`
            : `將從會員儲值餘額扣除此金額；不足時可勾選下方補現金。${hasSelectedPackage ? "套票只扣堂，不重複收費。" : ""}`;
        } else {
          priceLabel.textContent = `${hasSelectedPackage ? "加選項目實收" : "實收結算"}金額 ($) *`;
          priceHint.textContent = `${method || "現金"}會以此金額入帳；既有套票只扣堂、不重複收套票費。`;
        }
      }
      // 套票扣堂與加選項目的付款方式分開；只要有套票選取，就持續顯示套票明細。
      pkgBox.classList.toggle("hidden", method !== "三堂套票" && !hasSelectedPackage);
      if (pkgWarning) {
        const missingPackage = method === "三堂套票" && !hasSelectedPackage;
        const unpaidAddon = method === "三堂套票" && hasSelectedPackage && finalPrice > 0;
        pkgWarning.textContent = missingPackage
          ? "已選「套票扣堂」付款方式，請至少選取一張可用套票。若沒有套票要核銷，請改選現金、轉帳或扣儲值金。"
          : unpaidAddon
            ? `本次有套票外加選金額 $${finalPrice.toLocaleString()}；請改選現金、轉帳或扣儲值金收款，套票只扣堂。`
            : "";
        pkgWarning.classList.toggle("hidden", !missingPackage && !unpaidAddon);
      }
      if (method === "三堂套票") {
        onSettlePackageChange();
      }

      if (method === "扣儲值金") {
        hint.classList.remove("hidden");
        if (cust) {
          const bal = safeNumber(cust.balance, 0);
          if (bal < finalPrice) {
            const cashShortfall = finalPrice - bal;
            hint.className = "text-[11px] font-bold mt-1.5 text-[#b42318]";
            hint.textContent = `⚠️ 儲值金餘額不足！目前餘額 $${bal.toLocaleString()}，尚差 $${cashShortfall.toLocaleString()}`;
            splitBox.classList.remove("hidden");
            splitBreakdown.textContent = splitChk.checked
              ? `✅ 已啟用混合結帳：扣儲值金 $${bal.toLocaleString()} ＋ 現場收現金 $${cashShortfall.toLocaleString()}（結算後儲值餘額為 $0）`
              : `勾選上方選項即可用現有 $${bal.toLocaleString()} 儲值金折抵，並以現金補齊差額 $${cashShortfall.toLocaleString()}`;
          } else {
            hint.className = "text-[11px] font-bold mt-1.5 text-[#8c5e43]";
            hint.textContent = `會員「${cust.name}」目前儲值金餘額：$${bal.toLocaleString()}（確認結算將自動扣除 $${finalPrice.toLocaleString()}）`;
            splitBox.classList.add("hidden");
            splitChk.checked = false;
          }
        } else {
          hint.className = "text-[11px] font-bold mt-1.5 text-[#b42318]";
          hint.textContent = "⚠️ 此筆為非會員散客，無法扣儲值金";
          splitBox.classList.add("hidden");
          splitChk.checked = false;
        }
      } else {
        hint.classList.add("hidden");
        splitBox.classList.add("hidden");
        splitChk.checked = false;
      }
      syncSettlePayMethodCards();
      updateSettleSummary();
    }

    let fuyuConfirmResolver_ = null;
    function showFuyuConfirm(options = {}) {
      const modal = document.getElementById("fuyuConfirmModal");
      if (!modal) return Promise.resolve(window.confirm(options.message || "確定要繼續嗎？"));
      document.getElementById("fuyuConfirmTitle").textContent = options.title || "請確認操作";
      document.getElementById("fuyuConfirmMessage").textContent = options.message || "";
      const btn = document.getElementById("fuyuConfirmAccept");
      btn.textContent = options.confirmText || "確認";
      btn.className = `px-4 py-2.5 rounded-xl text-white font-extrabold shadow-sm ${options.tone === "warning" ? "bg-amber-700" : "bg-[#76513f]"}`;
      modal.classList.remove("hidden");
      return new Promise(resolve => { fuyuConfirmResolver_ = resolve; });
    }
    function resolveFuyuConfirm(accepted) {
      const modal = document.getElementById("fuyuConfirmModal");
      if (modal) modal.classList.add("hidden");
      const resolve = fuyuConfirmResolver_; fuyuConfirmResolver_ = null;
      if (resolve) resolve(!!accepted);
    }

    async function handleConfirmSettle(e) {
      e.preventDefault();
      const bkId = document.getElementById("st_bookingId").value;
      const method = document.getElementById("st_payMethod").value;
      const finalPrice = safeMoney(document.getElementById("st_finalPrice").value, 0);
      const splitCashFallback = document.getElementById("st_splitCashFallback").checked;
      const selectedPackageIds = Array.from(document.getElementById("st_packageId").selectedOptions).map(o => o.value).filter(Boolean);
      const b = state.bookings.find(x => String(x.id) === String(bkId));
      // 多選清空代表明確不核銷；不回退舊預約保存的套票 ID。
      const packageId = selectedPackageIds.join(",");
      const cust = b && b.customerId ? state.customers.find(c => String(c.id) === String(b.customerId)) : null;
      const bookingHasPackageIntent = !!(b && (
        String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean).length ||
        String(b.service || "").indexOf("套票") !== -1
      ));
      const confirmCashWithoutPackage = !packageId && method !== "三堂套票" && bookingHasPackageIntent;

      if (method === "扣儲值金") {
        if (!cust) return showToast("非會員散客無法使用扣儲值金", true);
        if (safeNumber(cust.balance, 0) < finalPrice && !splitCashFallback) {
          return showToast(`儲值金餘額不足（目前 $${safeNumber(cust.balance, 0).toLocaleString()}），請勾選「剩餘不足改以現金結帳」或更換付款方式`, true);
        }
      }
      if (method === "三堂套票" || packageId) {
        if (!cust) return showToast("非會員散客無法使用三堂套票", true);
        if (!packageId) return showToast("請先選擇或新增三堂套票方案", true);
      }
      if (packageId && method === "三堂套票" && finalPrice > 0) {
        return showToast("本次有套票外的加選金額，請改選現金、轉帳或扣儲值金收取加選費用；套票只扣堂。", true);
      }
      if (confirmCashWithoutPackage && !(await showFuyuConfirm({ title: "尚未選擇套票核銷", message: "這筆預約已指定套票或服務名稱含「套票」，但目前未選擇核銷套票。若繼續，將依目前付款方式結算，且不會扣除套票堂數。", confirmText: "仍要繼續", tone: "warning" }))) return;
      const settleSummary = [
        b ? `${b.customerName}｜${b.date} ${b.startTime}` : "",
        packageId
          ? `既有套票核銷 ${packageId.split(",").filter(Boolean).length} 張、各扣 1 堂，不收套票費${finalPrice > 0 ? `；加選項目 $${finalPrice.toLocaleString()}` : ""}`
          : `本次結算金額 $${finalPrice.toLocaleString()}`,
        `付款方式：${method}${packageId && finalPrice > 0 ? `（收取加選項目費 $${finalPrice.toLocaleString()}）` : method === "三堂套票" ? "（只扣套票堂數，不收款）" : ""}`
      ].filter(Boolean).join("\n");
      if (!(await showFuyuConfirm({ title: "確認完成結帳", message: `${settleSummary}\n\n確認後將依付款方式入帳／扣堂，並將預約標記為「已完成」。此操作會產生正式帳務紀錄。`, confirmText: "確認完成結帳", tone: "success" }))) return;

      const submitBtn = document.getElementById("st_submitBtn");
      try {
        setButtonBusy(submitBtn, true, "結算中...");
        setLoading(true, "辦理結算與核銷中...");
        const snap = await apiPost({
          action: "settleBookingAdmin",
          password: state.adminPassword,
          payload: {
            bookingId: bkId,
            payMethod: method,
            usedCouponId: document.getElementById("st_couponPreApplied").value || document.getElementById("st_couponId").value || "",
            packageId: packageId,
            confirmCashWithoutPackage: confirmCashWithoutPackage,
            splitCashFallback: method === "扣儲值金" ? splitCashFallback : false,
            finalPrice,
            note: document.getElementById("st_note").value.trim()
          }
        });
        await applyMutationResult(snap, { bookingId: bkId });
        closeSettleModal();
        const selectedCount = packageId.split(",").filter(Boolean).length;
        const serverDebitCount = snap && snap.settlement && Number.isFinite(Number(snap.settlement.packageCountDebited))
          ? Number(snap.settlement.packageCountDebited)
          : selectedCount;
        if (snap && snap.settlement && serverDebitCount !== selectedCount) {
          showToast(`結算已完成，但伺服器回報實際扣堂 ${serverDebitCount} 張，與選取的 ${selectedCount} 張不符；請立即核對套票餘額及帳務紀錄。`, true);
        } else {
          showToast(serverDebitCount > 0 ? `已完成結算並實際扣除 ${serverDebitCount} 張套票、各 1 堂！` : "已完成結算，來客數與收入已同步更新！");
        }
      } catch (err) {
        showToast(err.message || "結算失敗", true);
      } finally {
        setButtonBusy(submitBtn, false);
        setLoading(false);
      }
    }


    function setBookingModalMode(mode) {
      const isCreate = mode === "create";
      const checkout = document.getElementById("bk_checkoutFields");
      const createHint = document.getElementById("bk_createStatusHint");
      const priceLabel = document.getElementById("bk_priceLabel");
      const priceHint = document.getElementById("bk_priceHint");
      const submitBtn = document.getElementById("bk_submitBtn");
      const subtitle = document.getElementById("bookingModalSubtitle");
      const correction = document.getElementById("bk_completedCorrection");
      const currentStatus = document.getElementById("bk_status")?.value || "";
      if (correction) correction.classList.toggle("hidden", !(mode === "edit" && currentStatus === "已完成"));
      if (checkout) checkout.classList.add("hidden");
      if (createHint) createHint.classList.toggle("hidden", !isCreate);
      if (priceLabel) priceLabel.textContent = "預估金額 ($)";
      if (priceHint) priceHint.classList.remove("hidden");
      if (submitBtn) submitBtn.textContent = isCreate ? "確認建立預約" : "儲存預約修改";
      if (subtitle) subtitle.textContent = isCreate ? "建立一筆新的會員預約" : "調整會員的預約日期、時間與服務內容";
      const completedOpt = document.getElementById("bk_statusCompletedOpt");
      const settleHint = document.getElementById("bk_statusSettleHint");
      const st = document.getElementById("bk_status");
      if (isCreate) {
        if (st) st.value = "尚未到來";
        const pay = document.getElementById("bk_payMethod");
        if (pay) pay.value = "現金";
        if (st) st.disabled = false;
        if (pay) pay.disabled = false;
        if (completedOpt) completedOpt.disabled = true;
        if (settleHint) settleHint.classList.add("hidden");
      } else {
        const alreadyDone = st && st.value === "已完成";
        if (st) st.disabled = !!alreadyDone;
        const pay = document.getElementById("bk_payMethod");
        if (pay) pay.disabled = !!alreadyDone;
        if (completedOpt) completedOpt.disabled = !alreadyDone;
        if (settleHint) settleHint.classList.toggle("hidden", !!alreadyDone);
      }
    }


    async function openBookingModal(prefillDate = null, prefillCustomerId = "") {
      if (!await requireAdminFirestoreData_(["customers", "catalog"], "載入預約表單所需資料...", false)) return;
      document.getElementById("bk_id").value = "";
      const _pkgH = document.getElementById("bk_packageId"); if (_pkgH) _pkgH.value = "";
      state.selectedBookingCouponIds = [];
      document.getElementById("bookingModalTitle").textContent = "新增預約";
      document.getElementById("bk_deleteBtn").classList.add("hidden");
      document.getElementById("bk_memberSearch").value = "";

      const cust = prefillCustomerId
        ? state.customers.find(c => String(c.id) === String(prefillCustomerId))
        : null;

      document.getElementById("bk_customerName").value = cust ? cust.name : "";
      document.getElementById("bk_date").value = prefillDate || state.selectedDate || formatTodayStr();
      if (!await ensureBookingsForDate(document.getElementById("bk_date").value, true)) {
        showToast("無法載入目標月份預約，無法開啟預約表單", true);
        return;
      }
      try { await refreshBlockedSlotsForDate_(document.getElementById("bk_date").value); }
      catch (err) { showToast(err.message || "載入當日禁約資料失敗", true); return; }
      document.getElementById("bk_startTime").value = "11:00";
      document.getElementById("bk_duration").value = 60;
      document.getElementById("bk_service").value = "";
      if (typeof syncBookingServiceChipsFromInput === "function") syncBookingServiceChipsFromInput();
      document.getElementById("bk_finalPrice").value = 0;
      document.getElementById("bk_payMethod").value = "現金";
      document.getElementById("bk_status").value = "尚未到來";
      document.getElementById("bk_note").value = "";

      state.selectedAdminBookingServiceIds = [];
      state.activeAdminBookingCategory = "";

      populateBookingModalSelects(cust ? cust.id : "", "", false);
      renderBookingModalRiskBadges(cust ? cust.id : "");
      renderBookingCustomerSummary(cust ? cust.id : "");
      renderAdminBookingCategoryPicker();
      recalcAdminBookingFromSelectedItems(false);
      setBookingModalMode("create");
      document.getElementById("bookingModal").classList.remove("hidden");
    }

    function matchCatalogIdsFromServiceParts(serviceText, packageObj) {
      const text = String(serviceText || "").trim();
      if (!text) return [];
      const pkgNames = [];
      if (packageObj && packageObj.name) pkgNames.push(String(packageObj.name).trim());
      // 服務名稱本身可能包含「+」（例如 VIO + 腋下），不可再用 + 拆分後模糊比對。
      const candidates = (state.catalog || []).filter(item => {
        const name = String(item.name || "").trim();
        if (!name || !item.active || isPackageLikeCatalogItem(item)) return false;
        if (pkgNames.some(p => name === p || name.indexOf(p) !== -1 || p.indexOf(name) !== -1)) return false;
        return text.indexOf(name) !== -1;
      }).sort((a, b) => String(b.name || "").length - String(a.name || "").length);
      const occupied = [];
      const ids = [];
      candidates.forEach(item => {
        const name = String(item.name || "").trim();
        let pos = text.indexOf(name);
        while (pos !== -1) {
          const end = pos + name.length;
          const overlaps = occupied.some(r => pos < r.end && end > r.start);
          if (!overlaps) {
            occupied.push({ start: pos, end });
            const id = String(item.id);
            if (ids.indexOf(id) === -1) ids.push(id);
            break;
          }
          pos = text.indexOf(name, pos + 1);
        }
      });
      return ids;
    }
    async function openBookingModalById(bookingId) {
      if (!await requireAdminFirestoreData_(["customers", "catalog"], "載入預約表單所需資料...", false)) return false;
      const initialBooking = (state.bookings || []).find(x => String(x.id) === String(bookingId));
      if (!initialBooking) return false;
      const initialDate = String(initialBooking.date || state.selectedDate || "");
      if (!await ensureBookingsForDate(initialDate, true)) {
        showToast("無法載入目標月份預約，無法開啟編輯視窗", true);
        return false;
      }
      const b = (state.bookings || []).find(x => String(x.id) === String(bookingId));
      if (!b) {
        showToast("此預約在重新載入後已不存在或已移至其他月份，請重新同步", true);
        return false;
      }
      document.getElementById("bk_id").value = b.id;
      document.getElementById("bookingModalTitle").textContent = b.status === "待審核" ? "審批與修改預約" : "編輯預約";
      document.getElementById("bk_deleteBtn").classList.remove("hidden");
      document.getElementById("bk_memberSearch").value = "";
      document.getElementById("bk_customerName").value = b.customerName || "";
      document.getElementById("bk_date").value = b.date || state.selectedDate;
      try { await refreshBlockedSlotsForDate_(document.getElementById("bk_date").value); }
      catch (err) { showToast(err.message || "載入當日禁約資料失敗", true); return false; }
      document.getElementById("bk_startTime").value = b.startTime || "11:00";
      document.getElementById("bk_duration").value = safeNumber(b.duration, 60);
      document.getElementById("bk_endTime").value = b.endTime || "";
      document.getElementById("bk_service").value = b.service || "";
      if (typeof syncBookingServiceChipsFromInput === "function") syncBookingServiceChipsFromInput();
      document.getElementById("bk_finalPrice").value = safeNumber(b.finalPrice, 0);
      // 付款方式可能是「現金+套票」等複合值，下拉需對應基本選項
      const payEl = document.getElementById("bk_payMethod");
      let pm = String(b.payMethod || "現金");
      if (pm.indexOf("扣儲值金") !== -1) pm = "扣儲值金";
      else if (pm.indexOf("轉帳") !== -1) pm = "轉帳";
      else if (pm.indexOf("三堂套票") !== -1 || pm === "套票(扣堂)") pm = "三堂套票";
      else if (pm.indexOf("現金") !== -1) pm = "現金";
      if (payEl) {
        let hasPkgOpt = false;
        for (let i = 0; i < payEl.options.length; i++) {
          if (payEl.options[i].value === "三堂套票") { hasPkgOpt = true; break; }
        }
        if (pm === "三堂套票" && !hasPkgOpt) {
          const opt = document.createElement("option");
          opt.value = "三堂套票";
          opt.textContent = "套票(扣堂)";
          payEl.appendChild(opt);
        }
        payEl.value = pm;
      }
      const statusSelect = document.getElementById("bk_status");
      statusSelect.value = b.status || "尚未到來";
      statusSelect.disabled = b.status === "已完成";
      if (payEl) payEl.disabled = b.status === "已完成";
      document.getElementById("bk_note").value = b.note || "";

      // 還原套票：優先 usedPackageId；否則從服務文字推斷
      const pkgHid = document.getElementById("bk_packageId");
      // 同時讀取預約欄位與結算備註，避免舊資料只在其中一處保存多張套票。
      const recoveredPkgIds = String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean);
      const notePkgRe = /\[套票:([^\]|｜]+)(?:｜|\])/g;
      let notePkgMatch;
      while ((notePkgMatch = notePkgRe.exec(String(b.note || ""))) !== null) {
        const id = String(notePkgMatch[1] || "").trim();
        if (id && recoveredPkgIds.indexOf(id) === -1) recoveredPkgIds.push(id);
      }
      let pkgId = recoveredPkgIds.join(",");
      if (!pkgId && b.customerId && b.status !== "已完成") {
        const { pkgParts } = classifyServiceParts(b.service);
        const hits = (state.packages || []).filter(p =>
          String(p.customerId) === String(b.customerId) &&
          pkgParts.some(name => String(p.name || "").indexOf(name) !== -1 || name.indexOf(String(p.name || "")) !== -1)
        );
        pkgId = hits.map(p => p.id).join(",");
      }
      // 付款為套票但沒有 usedPackageId：嘗試找該會員尚有餘堂或名稱相符的套票
      if (!pkgId && b.customerId && b.status !== "已完成" && (String(b.payMethod || "").indexOf("三堂套票") !== -1 || String(b.payMethod || "").indexOf("套票") !== -1)) {
        const cand = (state.packages || []).filter(p => String(p.customerId) === String(b.customerId));
        const byName = cand.find(p => String(b.service || "").indexOf(String(p.name || "")) !== -1);
        pkgId = (byName || cand[0] || {}).id || "";
      }
      if (pkgHid) pkgHid.value = pkgId || "";

      const packageObj = pkgId ? (state.packages || []).find(p => String(p.id) === String(pkgId.split(",")[0])) : null;
      state.selectedAdminBookingServiceIds = matchCatalogIdsFromServiceParts(b.service || "", packageObj);
      state.activeAdminBookingCategory = "";

      populateBookingModalSelects(b.customerId, b.usedCouponId, true);
      renderBookingModalRiskBadges(b.customerId);
      renderBookingCustomerSummary(b.customerId);
      // 標籤提示
      const cust = state.customers.find(c => String(c.id) === String(b.customerId));
      const tagBox = document.getElementById("bk_customerTagsHint");
      if (tagBox) {
        const tagsHtml = cust ? renderCustomerTagsHtml(cust.tags) : "";
        if (tagsHtml) {
          tagBox.classList.remove("hidden");
          tagBox.innerHTML = `<div class="text-[10px] font-extrabold text-[#8b7365] mb-0.5">內部標籤</div>${tagsHtml}`;
        } else {
          tagBox.classList.add("hidden");
          tagBox.innerHTML = "";
        }
      }
      // 先帶入客戶套票提示，再重建已選列表
      if (typeof onBookingCustomerChange === "function") {
        // 不重設顧客下拉時也要刷新套票列
        const hint = document.getElementById("bk_customerPackageHint");
        if (hint && b.customerId) {
          const selectedPkgSet = new Set(String(pkgId || "").split(",").map(x => x.trim()).filter(Boolean));
          const pkgs = (state.packages || []).filter(p =>
            String(p.customerId) === String(b.customerId) &&
            (safeNumber(p.remainingSessions, 0) > 0 || selectedPkgSet.has(String(p.id)))
          );
          if (pkgs.length) {
            hint.classList.remove("hidden");
            hint.innerHTML = `<div class="font-extrabold mb-1.5">🎫 此會員可用套票（可直接加入預約項目）</div>` +
              pkgs.map(p => `
                <div class="flex items-center justify-between gap-2 py-1 border-t border-indigo-100 first:border-0">
                  <div class="min-w-0">
                    <span class="font-bold">${esc(p.name)}</span>
                    <span class="ml-1">剩 <strong>${safeNumber(p.remainingSessions, 0)}</strong>/${safeNumber(p.totalSessions, 3)} 堂</span>
                    ${selectedPkgSet.has(String(p.id)) ? `<span class="ml-1 text-indigo-700 font-extrabold">（本預約已選）</span>` : ""}
                  </div>
                  <button type="button" onclick="addPackageAsBookingItem('${escJs(p.id)}')" class="px-2.5 py-1 rounded-lg bg-indigo-600 text-white font-extrabold shrink-0">＋加入</button>
                </div>`).join("");
          }
        }
      }
      renderAdminBookingCategoryPicker();
      // 重建已選列表（套票 + 加選，皆可 ✕ 移除）
      recalcAdminBookingFromSelectedItems(true);
      // 若加選比對不到價目，仍保留原服務摘要文字，避免畫面空白
      if (!(state.selectedAdminBookingServiceIds || []).length && !pkgId) {
        document.getElementById("bk_service").value = b.service || "";
        if (typeof syncBookingServiceChipsFromInput === "function") syncBookingServiceChipsFromInput();
      }
      checkBookingBlockedConflict();
      setBookingModalMode("edit");
      document.getElementById("bookingModal").classList.remove("hidden");
      return true;
    }

    function renderBookingModalRiskBadges(customerId) {
      const box = document.getElementById("bk_customerRiskBadges");
      if (!customerId) {
        box.classList.add("hidden");
        box.innerHTML = "";
        return;
      }
      const cons = state.consultations.find(cn => String(cn.customerId) === String(customerId));
      const html = renderRiskBadgesHtml(cons, false);
      if (html) {
        box.classList.remove("hidden");
        box.innerHTML = `<div class="flex flex-wrap items-center gap-1"><span class="text-[11px] font-bold text-rose-800">⚠️ 諮詢表警示：</span>${html}</div>`;
      } else {
        box.classList.add("hidden");
        box.innerHTML = "";
      }
    }

    function closeBookingModal() {
      document.getElementById("bookingModal").classList.add("hidden");
    }

    function openSettlementReversalModal(bookingId) {
      const b = (state.bookings || []).find(x => String(x.id) === String(bookingId));
      if (!b || String(b.status || "").trim() !== "已完成") return showToast("只可退回已完成結算的預約", true);
      document.getElementById("sr_bookingId").value = b.id;
      document.getElementById("sr_bookingLabel").textContent = `${b.date} ${b.startTime} · ${b.customerName} · ${b.service || "未指定項目"}`;
      document.getElementById("sr_targetStatus").value = "尚未到來";
      updateReversalTargetHint();
      document.getElementById("sr_cashRefundAmount").value = "0";
      document.getElementById("sr_refundMethod").value = "";
      document.getElementById("sr_reason").value = "";
      const maxCash = getBookingCashCollectedA(b, state.transactions || []);
      document.getElementById("sr_cashRefundAmount").max = String(maxCash);
      document.getElementById("sr_cashRefundLimit").textContent = `本次記錄可退上限 $${maxCash.toLocaleString()}；未實際退款請填 0。`;
      updateSettlementReversalSummary();
      document.getElementById("settlementReversalModal").classList.remove("hidden");
    }

    function closeSettlementReversalModal() {
      const modal = document.getElementById("settlementReversalModal");
      if (modal) modal.classList.add("hidden");
    }

    function updateReversalTargetHint() {
      const target = document.getElementById("sr_targetStatus");
      const hint = document.getElementById("sr_targetStatusHint");
      if (!target || !hint) return;
      const canceled = target.value === "取消";
      hint.innerHTML = canceled
        ? "<strong>取消預約：</strong>完成帳務回沖後，這筆預約保留為取消紀錄，不會再列入待服務預約。"
        : "<strong>恢復待服務：</strong>完成帳務回沖後，預約回到未完成狀態，仍可重新安排或繼續服務。";
      hint.className = `mt-2 rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${canceled ? "border-rose-200 bg-rose-50 text-rose-800" : "border-sky-200 bg-sky-50 text-sky-800"}`;
    }

    function updateSettlementReversalSummary() {
      const box = document.getElementById("sr_settlementSummary");
      const b = (state.bookings || []).find(x => String(x.id) === String(document.getElementById("sr_bookingId").value));
      if (!box || !b) return;
      const note = String(b.note || "");
      const method = String(b.payMethod || "");
      const storedMatch = note.match(/\[儲值扣\$(\d+)/);
      const recordedCash = getBookingCashCollectedA(b, state.transactions || []);
      const storedRefund = method.indexOf("扣儲值金") !== -1
        ? (storedMatch ? safeMoney(storedMatch[1], 0) : Math.max(0, safeMoney(b.finalPrice, 0) - recordedCash))
        : 0;
      const ids = new Set(String(b.usedPackageId || "").split(",").map(x => x.trim()).filter(Boolean));
      const pkgTag = /\[套票:([^\]|｜]+)/g;
      let m;
      while ((m = pkgTag.exec(note)) !== null) if (m[1]) ids.add(String(m[1]).trim());
      (state.transactions || []).filter(t => String(t.bookingId || "") === String(b.id) && String(t.type || "") === "套票扣堂")
        .forEach(t => { const hit = String(t.sourceId || "").match(/:PACKAGE:([^:]+)$/); if (hit) ids.add(hit[1]); });
      const pkgNames = Array.from(ids).map(id => (state.packages || []).find(p => String(p.id) === id)).filter(Boolean).map(p => p.name || "套票");
      const packageExpected = method.indexOf("套票") !== -1 || note.indexOf("[套票:") !== -1 || ids.size > 0;
      const couponCount = String(b.usedCouponId || "").split(",").filter(Boolean).length;
      const cash = Math.max(0, safeMoney(document.getElementById("sr_cashRefundAmount").value, 0));
      box.innerHTML = `<div class="settlement-line wallet"><span class="settlement-line-label">💳 儲值金回補<br><small>系統按原扣抵自動退回會員餘額</small></span><span class="settlement-line-value">+$${storedRefund.toLocaleString()}</span></div>
        <div class="settlement-line package"><span class="settlement-line-label">🎫 套票堂數回補</span><span class="settlement-line-value">${packageExpected ? (pkgNames.length ? `${esc(pkgNames.join("、"))} 各 +1 堂` : "伺服器核對；無法定位將停止") : "無套票扣堂紀錄"}</span></div>
        <div class="settlement-line"><span class="settlement-line-label">🎟️ 優惠券釋回</span><span class="settlement-line-value">${couponCount ? `${couponCount} 張` : "無"}</span></div>
        <div class="settlement-line refund"><span class="settlement-line-label">💵 現金／轉帳實際退款<br><small>只限下方填寫的交付金額</small></span><span class="settlement-line-value">-$${cash.toLocaleString()}</span></div>`;
    }

    async function handleRevertSettlement(e) {
      e.preventDefault();
      const bookingId = document.getElementById("sr_bookingId").value;
      const b = (state.bookings || []).find(x => String(x.id) === String(bookingId));
      if (!b || b.status !== "已完成") return showToast("預約狀態已變更，請重新同步後再操作", true);
      const reason = document.getElementById("sr_reason").value.trim();
      const targetStatus = document.getElementById("sr_targetStatus").value;
      const cashRefundAmount = safeMoney(document.getElementById("sr_cashRefundAmount").value, -1);
      const refundMethod = document.getElementById("sr_refundMethod").value;
      const maxCash = getBookingCashCollectedA(b, state.transactions || []);
      if (!reason) return showToast("請填寫退回原因", true);
      if (cashRefundAmount < 0 || cashRefundAmount > maxCash) return showToast(`實際退款需介於 $0 至 $${maxCash}`, true);
      if (cashRefundAmount > 0 && ["現金", "轉帳"].indexOf(refundMethod) === -1) return showToast("退款金額大於 0 時，請選擇現金或轉帳方式", true);
      // 本視窗已完整顯示回沖明細；避免再跳出難以閱讀的瀏覽器原生確認框。
      const btn = document.getElementById("sr_submitBtn");
      try {
        setButtonBusy(btn, true, "回沖中...");
        setLoading(true, "核對原結算並退回款項／堂數...");
        const snap = await apiPost({ action: "revertBookingSettlementAdmin", password: state.adminPassword, bookingId, targetStatus, reason, cashRefundAmount, refundMethod });
        await applyMutationResult(snap, { bookingId });
        closeSettlementReversalModal();
        closeBookingModal();
        showToast("已退回結算，並更新預約狀態");
      } catch (err) {
        showToast(err.message || "退回結算失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    function filterBookingCustomerSelect(keepCustomerId = null, autoFillName = true) {
      const q = (document.getElementById("bk_memberSearch").value || "").trim().toLowerCase();
      const custSel = document.getElementById("bk_customerId");
      const currentVal = keepCustomerId !== null ? keepCustomerId : custSel.value;

      const list = state.customers.filter(c => {
        if (!q) return true;
        const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
        return `${c.name} ${lineClean} ${c.nickname} ${c.contact}`.toLowerCase().includes(q);
      });

      const placeholder = `<option value="" disabled ${currentVal ? "" : "selected"}>${list.length ? "請搜尋並選擇已建檔客人" : "查無符合的會員資料"}</option>`;
      custSel.innerHTML = placeholder + list.map(c => {
        const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
        const nickname = String(c.nickname || "").trim();
        const extra = lineClean && lineClean !== c.name ? ` · LINE ${lineClean}` : (nickname && nickname !== c.name ? ` · ${nickname}` : "");
        const phone = c.contact ? ` · ${c.contact}` : "";
        return `<option value="${esc(c.id)}" ${String(c.id) === String(currentVal) ? "selected" : ""}>${esc(c.name)}${esc(extra)}${esc(phone)}</option>`;
      }).join("");

      if (q && list.length === 1 && autoFillName) {
        custSel.value = list[0].id;
        onBookingCustomerChange();
      }
    }

    function populateBookingModalSelects(selectedCustId, selectedCouponId, isEditing = false) {
      filterBookingCustomerSelect(selectedCustId, !isEditing);
      refreshBookingCouponSelect(selectedCustId, selectedCouponId);
    }

    function getSelectedBookingCouponIds() {
      return (state.selectedBookingCouponIds || []).join(",");
    }

    function refreshBookingCouponSelect(custId, selectedCouponId = "") {
      const preselected = selectedCouponId
        ? String(selectedCouponId).split(",").map(s => s.trim()).filter(Boolean)
        : [];
      state.selectedBookingCouponIds = preselected.slice();
      renderBookingCouponPicker(custId);
      const hid = document.getElementById("bk_usedCouponId");
      if (hid) hid.value = getSelectedBookingCouponIds();
    }

    function renderBookingCouponPicker(custId) {
      const box = document.getElementById("bk_customerCouponBox");
      const listEl = document.getElementById("bk_availableCouponsList");
      const selectedEl = document.getElementById("bk_selectedCouponsList");
      const hint = document.getElementById("bk_couponHint");
      if (!box || !listEl || !selectedEl) return;
      if (!custId) {
        box.classList.add("hidden");
        if (hint) hint.textContent = "選擇會員後顯示可用優惠券";
        state.selectedBookingCouponIds = [];
        const hid = document.getElementById("bk_usedCouponId");
        if (hid) hid.value = "";
        return;
      }
      const selectedSet = new Set(state.selectedBookingCouponIds || []);
      const avail = getVisibleCoupons().filter(cp =>
        (cp.status === "可使用" || selectedSet.has(String(cp.couponId))) &&
        String(cp.customerId) === String(custId)
      );
      if (avail.length === 0) {
        box.classList.add("hidden");
        if (hint) hint.textContent = "此會員目前無可用優惠券";
        return;
      }
      box.classList.remove("hidden");
      if (hint) hint.textContent = `可加入 ${avail.length} 張`;
      listEl.innerHTML = avail.map(cp => {
        const id = String(cp.couponId);
        const added = selectedSet.has(id);
        return `
          <div class="flex items-center justify-between gap-2 py-1 border-t border-[#f0d6be] first:border-0">
            <div class="min-w-0">
              <span class="font-bold text-[#33241d]">${esc(cp.title)}</span>
              <span class="ml-1 text-[#8c5e43] font-extrabold">-$${safeNumber(cp.discountAmount, 0)}</span>
              ${cp.expiresDate ? `<span class="text-[10px] text-[#8b7365]">（至 ${esc(cp.expiresDate)}）</span>` : ""}
            </div>
            ${added
              ? `<button type="button" onclick="removeBookingCoupon('${escJs(id)}')" class="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 font-extrabold shrink-0">✓ 已加入（移除）</button>`
              : `<button type="button" onclick="addBookingCoupon('${escJs(id)}')" class="px-2.5 py-1 rounded-lg bg-[#f4e8de] text-[#8c5e43] font-extrabold shrink-0">＋ 加入</button>`
            }
          </div>`;
      }).join("");
      const selectedCoupons = avail.filter(cp => selectedSet.has(String(cp.couponId)));
      if (selectedCoupons.length === 0) {
        selectedEl.innerHTML = `<div class="text-[#8b7365]">尚未加入優惠券</div>`;
      } else {
        selectedEl.innerHTML = selectedCoupons.map(cp => `
          <div class="p-2 rounded-xl bg-white border border-[#f0d6be] flex items-center justify-between gap-2">
            <span class="font-bold">${esc(cp.title)}（-$${safeNumber(cp.discountAmount, 0)}）</span>
            <button type="button" onclick="removeBookingCoupon('${escJs(cp.couponId)}')" class="text-rose-700 font-bold">✕</button>
          </div>`).join("");
      }
      const hid = document.getElementById("bk_usedCouponId");
      if (hid) hid.value = getSelectedBookingCouponIds();
      onBookingCouponChange();
    }

    function addBookingCoupon(couponId) {
      const id = String(couponId);
      if (!state.selectedBookingCouponIds) state.selectedBookingCouponIds = [];
      if (state.selectedBookingCouponIds.indexOf(id) === -1) state.selectedBookingCouponIds.push(id);
      renderBookingCouponPicker(document.getElementById("bk_customerId").value);
    }

    function removeBookingCoupon(couponId) {
      const id = String(couponId);
      state.selectedBookingCouponIds = (state.selectedBookingCouponIds || []).filter(x => x !== id);
      renderBookingCouponPicker(document.getElementById("bk_customerId").value);
    }

    function renderBookingCustomerSummary(customerId) {
      const box = document.getElementById("bk_customerSummary");
      if (!box) return;
      const cust = (state.customers || []).find(c => String(c.id) === String(customerId));
      if (!cust) { box.classList.add("hidden"); box.innerHTML = ""; return; }
      const visits = typeof getCustomerEffectiveVisitCount === "function" ? getCustomerEffectiveVisitCount(cust) : 0;
      const packages = (state.packages || []).filter(p => String(p.customerId) === String(customerId) && safeNumber(p.remainingSessions, 0) > 0);
      const coupons = (state.coupons || []).filter(c => String(c.customerId) === String(customerId) && String(c.status || "可使用") === "可使用");
      box.classList.remove("hidden");
      box.innerHTML = `<div class="grid grid-cols-3 gap-1.5 text-[10px]">
        <div class="rounded-xl bg-white/75 border border-[#ecdcd4] px-2 py-1.5"><div class="text-[#8d7971]">儲值餘額</div><strong class="text-[#956767]">$${safeNumber(cust.balance,0).toLocaleString()}</strong></div>
        <div class="rounded-xl bg-white/75 border border-[#ecdcd4] px-2 py-1.5"><div class="text-[#8d7971]">累計來店</div><strong class="text-[#594747]">${visits} 次</strong></div>
        <div class="rounded-xl bg-white/75 border border-[#ecdcd4] px-2 py-1.5"><div class="text-[#8d7971]">可用資源</div><strong class="text-[#594747]">${packages.length} 套票 · ${coupons.length}券</strong></div>
      </div>`;
    }
    function onBookingCustomerChange() {
      const cid = document.getElementById("bk_customerId").value;
      const cust = state.customers.find(c => String(c.id) === String(cid));
      if (cust) {
        document.getElementById("bk_customerName").value = cust.name;
      }
      renderBookingModalRiskBadges(cid);
      renderBookingCustomerSummary(cid);
      const tagBox = document.getElementById("bk_customerTagsHint");
      if (tagBox) {
        const tagsHtml = cust ? renderCustomerTagsHtml(cust.tags) : "";
        if (tagsHtml) {
          tagBox.classList.remove("hidden");
          tagBox.innerHTML = `<div class="text-[10px] font-extrabold text-[#8b7365] mb-0.5">內部標籤</div>${tagsHtml}`;
        } else {
          tagBox.classList.add("hidden");
          tagBox.innerHTML = "";
        }
      }
      refreshBookingCouponSelect(cid, "");
      const hint = document.getElementById("bk_customerPackageHint");
      if (hint) {
        const pkgs = (state.packages || []).filter(p =>
          String(p.customerId) === String(cid) && safeNumber(p.remainingSessions, 0) > 0
        );
        if (cid && pkgs.length) {
          hint.classList.remove("hidden");
          hint.innerHTML = `<div class="font-extrabold mb-1.5">🎫 此會員可用套票（可直接加入預約項目）</div>` +
            pkgs.map(p => `
              <div class="flex items-center justify-between gap-2 py-1 border-t border-indigo-100 first:border-0">
                <div class="min-w-0">
                  <span class="font-bold">${esc(p.name)}</span>
                  <span class="ml-1">剩 <strong>${safeNumber(p.remainingSessions, 0)}</strong>/${safeNumber(p.totalSessions, 3)} 堂</span>
                  ${p.expiresDate ? `<span class="text-[10px] opacity-80">（效期 ${esc(p.expiresDate)}）</span>` : ""}
                </div>
                <button type="button" onclick="addPackageAsBookingItem('${escJs(p.id)}')" class="px-2.5 py-1 rounded-lg bg-indigo-600 text-white font-extrabold shrink-0">＋加入</button>
              </div>`).join("");
        } else {
          hint.classList.add("hidden");
          hint.innerHTML = "";
        }
      }
    }

    function getPackageDurationMinutes(pkg) {
      if (!pkg) return 60;
      const catItem = (state.packageCatalog || []).find(x =>
        String(x.name || "") === String(pkg.name || "").split("｜").pop() ||
        String(pkg.name || "").indexOf(String(x.name || "")) !== -1
      );
      return safeNumber(catItem && catItem.duration, 60) || 60;
    }

    function clearBookingPackageSelection() {
      const pkgHid = document.getElementById("bk_packageId");
      if (pkgHid) pkgHid.value = "";
      const payEl = document.getElementById("bk_payMethod");
      if (payEl && payEl.value === "三堂套票") {
        payEl.value = "現金";
      }
      recalcAdminBookingFromSelectedItems(true);
      // 若沒有加選項目，清掉摘要避免殘留套票文字
      const selectedItems = state.catalog.filter(x => state.selectedAdminBookingServiceIds.indexOf(String(x.id)) !== -1);
      if (!selectedItems.length) {
        const svc = document.getElementById("bk_service");
        if (svc) svc.value = "";
        if (typeof syncBookingServiceChipsFromInput === "function") syncBookingServiceChipsFromInput();
      }
      showToast("已取消使用套票（儲存後才會生效）");
    }

    function getSelectedBookingPackageIds() {
      const hid = document.getElementById("bk_packageId");
      return String(hid ? hid.value : "").split(",").map(x => x.trim()).filter(Boolean);
    }
    function removeBookingPackage(packageId) {
      const hid = document.getElementById("bk_packageId");
      const ids = getSelectedBookingPackageIds().filter(id => id !== String(packageId));
      if (hid) hid.value = ids.join(",");
      if (!ids.length) { const pay = document.getElementById("bk_payMethod"); if (pay && pay.value === "三堂套票") pay.value = "現金"; }
      recalcAdminBookingFromSelectedItems(true);
    }
    function addPackageAsBookingItem(packageId) {
      const p = (state.packages || []).find(x => String(x.id) === String(packageId));
      if (!p) return showToast("找不到套票", true);
      if (safeNumber(p.remainingSessions, 0) <= 0) return showToast("此套票已無剩餘堂數", true);
      const pkgHid = document.getElementById("bk_packageId");
      const ids = getSelectedBookingPackageIds();
      if (ids.indexOf(String(p.id)) === -1) ids.push(String(p.id));
      if (pkgHid) pkgHid.value = ids.join(",");
      const hasExtras = (state.selectedAdminBookingServiceIds || []).length > 0;
      const payEl = document.getElementById("bk_payMethod");
      if (payEl) {
        let hasPkgOpt = false;
        for (let i = 0; i < payEl.options.length; i++) {
          if (payEl.options[i].value === "三堂套票") { hasPkgOpt = true; break; }
        }
        if (!hasPkgOpt) {
          const opt = document.createElement("option");
          opt.value = "三堂套票";
          opt.textContent = "套票(扣堂)";
          payEl.appendChild(opt);
        }
        if (!hasExtras) payEl.value = "三堂套票";
        else if (payEl.value === "三堂套票") payEl.value = "現金";
      }
      recalcAdminBookingFromSelectedItems(true);
      showToast(hasExtras
        ? `已加入套票扣堂：${p.name}（加選項目另計金額與時間）`
        : `已加入：${p.name}（約 ${getPackageDurationMinutes(p)} 分鐘，完成時自動扣 1 堂）`);
    }

    function selectAdminBookingCategory(catName) {
      state.activeAdminBookingCategory = catName;
      renderAdminBookingCategoryPicker();
    }

    function isPackageLikeCatalogItem(item) {
      const cat = String(item.category || "");
      const name = String(item.name || "");
      return /三堂/.test(cat) || /三堂/.test(name) || /套票/.test(cat) || /套票/.test(name);
    }

    function snapTimeTo5Min(inputEl) {
      if (!inputEl || !inputEl.value) return;
      const parts = String(inputEl.value).split(":");
      if (parts.length < 2) return;
      let h = parseInt(parts[0], 10) || 0;
      let m = parseInt(parts[1], 10) || 0;
      m = Math.round(m / 5) * 5;
      if (m === 60) { h = (h + 1) % 24; m = 0; }
      inputEl.value = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }

    function renderAdminBookingCategoryPicker() {
      const pillsBox = document.getElementById("bk_categoryPills");
      const itemsBox = document.getElementById("bk_activeCategoryItems");
      const selectedBox = document.getElementById("bk_selectedItemsList");
      // 三堂／套票類不進快速挑選（改由會員套票區管理）
      const activeCatalog = state.catalog.filter(x => x.active && !isPackageLikeCatalogItem(x));

      if (activeCatalog.length === 0) {
        pillsBox.innerHTML = "";
        itemsBox.innerHTML = `<div class="p-3 text-xs text-[#8b7365]">尚無可用項目，請至「管理」新增</div>`;
        return;
      }

      const grouped = {};
      activeCatalog.forEach(item => {
        const cat = String(item.category || "其他").trim();
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(item);
      });

      const catNames = Object.keys(grouped);
      if (!state.activeAdminBookingCategory || !grouped[state.activeAdminBookingCategory]) {
        state.activeAdminBookingCategory = catNames[0];
      }

      pillsBox.innerHTML = catNames.map(cat => {
        const isAct = state.activeAdminBookingCategory === cat;
        return `
          <button type="button" onclick="selectAdminBookingCategory('${escJs(cat)}')" class="px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold border transition ${
            isAct ? "cat-pill-active" : "cat-pill-inactive hover:bg-[#f6efe8]"
          }">
            ${esc(cat)}
          </button>
        `;
      }).join("");

      const activeItems = grouped[state.activeAdminBookingCategory] || [];
      itemsBox.innerHTML = activeItems.map(item => {
        const isAdded = state.selectedAdminBookingServiceIds.indexOf(String(item.id)) !== -1;
        const dur = safeNumber(item.duration, 0);
        return `
          <div class="px-3 py-2 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1">
              <span class="font-bold text-[#33241d]">${esc(item.name)}</span>
              <span class="text-[#8c5e43] font-bold ml-1.5">$${safeNumber(item.price, 0).toLocaleString()}</span>
              ${dur > 0 ? `<span class="text-[11px] text-[#8b7365] ml-1">(${dur}分)</span>` : ""}
            </div>
            ${isAdded ? `
              <button type="button" onclick="removeAdminBookingServiceId('${escJs(item.id)}')" class="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-bold shrink-0">
                ✓ 已加入
              </button>
            ` : `
              <button type="button" onclick="addAdminBookingServiceId('${escJs(item.id)}')" class="px-2.5 py-1 rounded-lg bg-[#f4e8de] text-[#8c5e43] text-[11px] font-extrabold hover:bg-[#ebd8c8] shrink-0">
                ＋ 加入
              </button>
            `}
          </div>
        `;
      }).join("");

      const selectedItems = activeCatalog.filter(x => state.selectedAdminBookingServiceIds.indexOf(String(x.id)) !== -1);
      recalcAdminBookingFromSelectedItems(true);
    }

    function addAdminBookingServiceId(itemId) {
      const idStr = String(itemId);
      if (state.selectedAdminBookingServiceIds.indexOf(idStr) === -1) {
        state.selectedAdminBookingServiceIds.push(idStr);
      }
      renderAdminBookingCategoryPicker();
      recalcAdminBookingFromSelectedItems(true);
    }

    function removeAdminBookingServiceId(itemId) {
      const idStr = String(itemId);
      state.selectedAdminBookingServiceIds = state.selectedAdminBookingServiceIds.filter(x => x !== idStr);
      renderAdminBookingCategoryPicker();
      recalcAdminBookingFromSelectedItems(true);
    }

    function onBookingCouponChange() {
      if (state.selectedAdminBookingServiceIds.length > 0) {
        recalcAdminBookingFromSelectedItems(true);
      }
      // 多張優惠券累加折抵（以目前金額為基礎，避免負數）
      const ids = state.selectedBookingCouponIds || [];
      if (!ids.length) return;
      let discount = 0;
      ids.forEach(id => {
        const cp = getVisibleCoupons().find(c => String(c.couponId) === String(id));
        if (cp) discount += safeNumber(cp.discountAmount, 0);
      });
      if (discount > 0 && state.selectedAdminBookingServiceIds.length === 0) {
        const priceEl = document.getElementById("bk_finalPrice");
        const base = safeNumber(priceEl.dataset.basePrice || priceEl.value, 0);
        if (!priceEl.dataset.basePrice) priceEl.dataset.basePrice = String(base);
        const basePrice = safeNumber(priceEl.dataset.basePrice, base);
        priceEl.value = Math.max(0, basePrice - discount);
      }
    }

    function recalcAdminBookingFromSelectedItems(overwriteFields = true) {
      const selectedItems = state.catalog.filter(x => state.selectedAdminBookingServiceIds.indexOf(String(x.id)) !== -1);
      let discount = 0;
      (state.selectedBookingCouponIds || []).forEach(id => {
        const cp = getVisibleCoupons().find(c => String(c.couponId) === String(id));
        if (cp) discount += safeMoney(cp.discountAmount, 0);
      });
      const hidCoupon = document.getElementById("bk_usedCouponId");
      if (!(state.selectedBookingCouponIds || []).length && hidCoupon && hidCoupon.value) {
        const cp = getVisibleCoupons().find(c => String(c.couponId) === String(hidCoupon.value));
        if (cp) discount = safeMoney(cp.discountAmount, 0);
      }

      const pkgIds = getSelectedBookingPackageIds();
      const pkgs = pkgIds.map(id => (state.packages || []).find(x => String(x.id) === String(id))).filter(Boolean);
      const bookingPayEl = document.getElementById("bk_payMethod");
      if (pkgIds.length && selectedItems.length && bookingPayEl && bookingPayEl.value === "三堂套票") {
        // 套票負責扣堂；已有加選項目時付款方式改為收取加選費，避免把加選金額當成套票免費。
        bookingPayEl.value = "現金";
      }
      const pkgDur = pkgs.reduce((sum, pkg) => sum + getPackageDurationMinutes(pkg), 0);
      const pkgLabel = pkgs.map(pkg => `${pkg.name}（套票扣1堂）`).join(" + ");

      const itemsPrice = selectedItems.reduce((s, i) => s + safeMoney(i.price, 0), 0);
      const itemsDur = selectedItems.reduce((s, i) => s + safeNumber(i.duration, 0), 0);
      const namesParts = [];
      if (pkgLabel) namesParts.push(pkgLabel);
      selectedItems.forEach(i => namesParts.push(getCatalogDisplayName(i)));

      // package free; add-ons priced
      const totalP = Math.max(0, safeMoney(itemsPrice - discount, 0));
      const totalD = (pkgDur + itemsDur) || (pkgs.length ? pkgDur : 60) || 60;

      if (overwriteFields && (selectedItems.length > 0 || pkgs.length)) {
        document.getElementById("bk_service").value = namesParts.join(" + ");
        if (typeof syncBookingServiceChipsFromInput === "function") syncBookingServiceChipsFromInput();
        document.getElementById("bk_finalPrice").value = totalP;
        document.getElementById("bk_duration").value = totalD;
        const priceEl = document.getElementById("bk_finalPrice");
        if (priceEl) priceEl.dataset.basePrice = String(itemsPrice);
      }

      const selectedBox = document.getElementById("bk_selectedItemsList");
      const badge = document.getElementById("bk_selectedCountBadge");
      if (badge) badge.textContent = `已選 ${pkgs.length + selectedItems.length} 項`;
      if (selectedBox && overwriteFields) {
        let htmlParts = [];
        pkgs.forEach(pkg => {
          htmlParts.push(`
            <div class="p-2 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0"><span class="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-bold mr-1">套票扣堂</span><span class="font-bold text-[#33241d]">${esc(pkg.name)}</span><span class="text-[11px] text-indigo-800 ml-1">約 ${getPackageDurationMinutes(pkg)} 分 / 完成 -1 堂</span></div>
              <button type="button" onclick="removeBookingPackage('${escJs(pkg.id)}')" class="text-rose-700 font-bold px-1.5 hover:bg-rose-50 rounded">✕</button>
            </div>`);
        });
        selectedItems.forEach(item => {
          htmlParts.push(`
            <div class="p-2 rounded-xl bg-[#fffaf5] border border-[#e6d5c3] flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0">
                <span class="px-1.5 py-0.5 rounded bg-[#f3ece5] text-[#6a4f3f] text-[10px] font-bold mr-1">${esc(item.category || "")}</span>
                <span class="font-bold text-[#33241d]">${esc(item.name)}</span>
                <span class="text-[#8c5e43] font-bold ml-1">$${safeNumber(item.price, 0).toLocaleString()}</span>
                ${safeNumber(item.duration, 0) > 0 ? `<span class="text-[11px] text-[#8b7365] ml-1">${safeNumber(item.duration, 0)} 分</span>` : ""}
              </div>
              <button type="button" onclick="removeAdminBookingServiceId('${escJs(item.id)}')" class="text-rose-700 font-bold px-1.5 hover:bg-rose-50 rounded">✕</button>
            </div>`);
        });
        selectedBox.innerHTML = htmlParts.length
          ? htmlParts.join("")
          : `<div class="text-xs text-[#8b7365] py-2 px-3 rounded-xl bg-[#faf7f4] border border-dashed border-[#e2d4c5]">尚未加入任何項目，請從上方挑選或加入會員套票</div>`;
      }

      const payEl = document.getElementById("bk_payMethod");
      if (payEl && pkgs.length && selectedItems.length > 0 && payEl.value === "三堂套票") {
        payEl.value = "現金";
      }
      if (payEl && pkgs.length && selectedItems.length === 0) {
        let hasPkgOpt = false;
        for (let i = 0; i < payEl.options.length; i++) {
          if (payEl.options[i].value === "三堂套票") { hasPkgOpt = true; break; }
        }
        if (!hasPkgOpt) {
          const opt = document.createElement("option");
          opt.value = "三堂套票";
          opt.textContent = "套票(扣堂)";
          payEl.appendChild(opt);
        }
        payEl.value = "三堂套票";
      }

      const start = document.getElementById("bk_startTime").value || "11:00";
      const dur = safeNumber(document.getElementById("bk_duration").value, totalD || 60);
      const [h, m] = start.split(":").map(Number);
      const total = Math.min(24 * 60 - 1, (h || 11) * 60 + (m || 0) + dur + 10);
      document.getElementById("bk_endTime").value = `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
      checkBookingBlockedConflict();
    }

    function timeToMinutes(tStr) {
      const [h, m] = String(tStr || "00:00").split(":").map(Number);
      return (h || 0) * 60 + (m || 0);
    }

    function minutesToTimeStr(minVal) {
      const h = Math.floor(minVal / 60);
      const m = minVal % 60;
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }

    function getActiveBookingStatusesForConflict() {
      return ["尚未到來", "已報到", "已完成", "改期申請中", "取消申請中", "待審核"];
    }

    function findAdminBookingSlotConflicts() {
      const dateStr = document.getElementById("bk_date").value;
      const startVal = document.getElementById("bk_startTime").value;
      const endVal = document.getElementById("bk_endTime").value;
      const ignoreId = (document.getElementById("bk_id") && document.getElementById("bk_id").value) || "";
      if (!dateStr || !startVal) return { blocked: [], overlaps: [], invalidRange: false };

      const startMin = timeToMinutes(startVal);
      let endMin = timeToMinutes(endVal);
      if (!endVal || !endMin) {
        const dur = safeNumber(document.getElementById("bk_duration").value, 60);
        endMin = startMin + dur + 10;
      }
      const invalidRange = !(endMin > startMin);

      const blocked = (state.blockedSlots || []).filter(blk => {
        if (blk.date !== dateStr) return false;
        if (blk.fullDay) return true;
        const bStart = timeToMinutes(blk.startTime);
        const bEnd = timeToMinutes(blk.endTime);
        return startMin < bEnd && endMin > bStart;
      });

      const activeSt = getActiveBookingStatusesForConflict();
      const overlaps = (state.bookings || []).filter(b => {
        if (ignoreId && String(b.id) === String(ignoreId)) return false;
        if (String(b.date) !== String(dateStr)) return false;
        if (activeSt.indexOf(String(b.status || "")) === -1) return false;
        const bStart = timeToMinutes(b.startTime);
        let bEnd = timeToMinutes(b.endTime);
        if (!b.endTime || !bEnd) bEnd = bStart + safeNumber(b.duration, 60) + 10;
        return startMin < bEnd && endMin > bStart;
      });

      return { blocked, overlaps, invalidRange, startMin, endMin };
    }

    async function handleBookingDateChange() {
      const dateStr = document.getElementById("bk_date").value;
      try {
        if (!await ensureBookingsForDate(dateStr, true)) throw new Error("無法載入目標月份預約，已停止衝突檢查");
        await refreshBlockedSlotsForDate_(dateStr);
      } catch (err) {
        showToast(err.message || "無法載入當日禁約／預約資料", true);
        return false;
      }
      checkBookingBlockedConflict();
      return true;
    }

    function checkBookingBlockedConflict() {
      const alertBox = document.getElementById("bk_blockedConflictAlert");
      if (!alertBox) return;
      const info = findAdminBookingSlotConflicts();
      const msgs = [];
      if (info.invalidRange) {
        msgs.push("⚠️ 結束時間必須晚於開始時間。");
      }
      if (info.blocked.length) {
        msgs.push("⚠️ 禁約時段：" + info.blocked.map(c =>
          c.fullDay ? `${c.date} 整天禁約（${c.reason || "禁約"}）` : `${c.startTime}-${c.endTime}（${c.reason || "禁約"}）`
        ).join("；"));
      }
      if (info.overlaps.length) {
        msgs.push("🚫 時段衝突（無法儲存）：" + info.overlaps.map(b =>
          `${esc(b.startTime)}-${esc(b.endTime || "")}「${esc(b.customerName || "其他客人")}」（${esc(b.status || "")}）`
        ).join("；"));
      }
      const hours = getSalonOpenCloseMinutes();
      if (info.startMin != null && (info.startMin < hours.openMin || info.startMin >= hours.closeMin)) {
        const oh = String(Math.floor(hours.openMin / 60)).padStart(2, "0") + ":" + String(hours.openMin % 60).padStart(2, "0");
        const ch = String(Math.floor(hours.closeMin / 60)).padStart(2, "0") + ":" + String(hours.closeMin % 60).padStart(2, "0");
        msgs.push(`⏰ 營業時間外提醒：目前設定 ${oh}–${ch}（仍可強制儲存）`);
      }
      if (msgs.length) {
        alertBox.classList.remove("hidden");
        alertBox.innerHTML = msgs.map(m => `<div>${m}</div>`).join("");
      } else {
        alertBox.classList.add("hidden");
        alertBox.innerHTML = "";
      }
    }

    async function handleSaveBooking(e) {
      e.preventDefault();
      if (state.bookingSaveInProgress) {
        showToast("預約仍在檢查或儲存中，請勿重複送出", false, "info");
        return;
      }
      const bookingId = document.getElementById("bk_id").value || "";
      const prevBooking = bookingId ? state.bookings.find(x => String(x.id) === String(bookingId)) : null;
      const prevStatus = prevBooking ? String(prevBooking.status || "").trim() : "";
      let newStatus = prevBooking
        ? (prevStatus === "已完成" ? "已完成" : String(document.getElementById("bk_status").value || prevStatus || "尚未到來"))
        : "尚未到來";
      // 編輯預約不可直接完成結算；已完成預約的一般編輯也不得觸發回沖。
      if (newStatus === "已完成" && prevStatus !== "已完成") {
        showToast("請使用「完成結算」完成預約並入帳，不可在編輯中直接改為已完成", true);
        return;
      }
      const isRevertingCompleted = false;
      const customerId = document.getElementById("bk_customerId").value || "";
      const selectedCustomer = state.customers.find(c => String(c.id) === String(customerId));
      const customerName = selectedCustomer ? String(selectedCustomer.name || "").trim() : "";
      const dateStr = document.getElementById("bk_date").value;
      if (!customerId || !selectedCustomer) {
        showToast("請先搜尋並選擇已建檔的會員，才能新增或儲存預約", true);
        return;
      }
      if (!customerName) {
        showToast("請選擇或填寫客人姓名", true);
        return;
      }
      // 編輯時若有從快速挑選新增項目或調整多張套票，儲存前再重算一次，確保服務與金額寫回預約。
      if ((state.selectedAdminBookingServiceIds || []).length || getSelectedBookingPackageIds().length) {
        recalcAdminBookingFromSelectedItems(true);
      }
      const serviceText = document.getElementById("bk_service").value.trim();
      if (!serviceText) {
        showToast("請填寫預約項目", true);
        return;
      }
      const firstSelectedItem = state.selectedAdminBookingServiceIds.length > 0
        ? state.catalog.find(x => String(x.id) === String(state.selectedAdminBookingServiceIds[0]))
        : state.catalog.find(item => serviceText.indexOf(item.name) !== -1);
      // 尚未完成的預約應以編輯畫面目前的付款方式與套票選擇為準，不能沿用舊值蓋掉新項目設定。
      const payMethod = (prevBooking && prevStatus === "已完成")
        ? String(document.getElementById("bk_payMethod").value || prevBooking.payMethod || "現金")
        : String(document.getElementById("bk_payMethod").value || (prevBooking && prevBooking.payMethod) || "現金");
      const currentPkgId = (document.getElementById("bk_packageId") && document.getElementById("bk_packageId").value) || "";
      const pkgIdVal = currentPkgId || (prevBooking && prevStatus === "已完成" ? String(prevBooking.usedPackageId || "") : "");
      // 編輯時只修改預估金額；已完成預約改回未完成則由後端先退回原結算資料。
      let finalPrice = safeMoney(document.getElementById("bk_finalPrice").value, 0);
      if (!prevBooking && pkgIdVal && payMethod === "三堂套票" && finalPrice > 0) {
        showToast("此預約有套票外的加選金額，請將付款方式改為現金、轉帳或扣儲值金；套票只扣堂，不重複收費。", true);
        return;
      }

      // 套票剩餘堂數檢查
      if (pkgIdVal && !prevBooking) {
        const chosenPkgs = pkgIdVal.split(",").map(id => (state.packages || []).find(p => String(p.id) === String(id))).filter(Boolean);
        if (chosenPkgs.length !== pkgIdVal.split(",").filter(Boolean).length) { showToast("找不到指定套票，請重新選擇", true); return; }
        if (chosenPkgs.some(pkg => safeNumber(pkg.remainingSessions, 0) <= 0)) { showToast("其中一張套票已無剩餘堂數，請取消或改選其他套票", true); return; }
      }

      // 儲值金不足提醒（可改現金，不強制擋）
      if (!prevBooking && payMethod === "扣儲值金" && finalPrice > 0 && customerId) {
        const cust = state.customers.find(c => String(c.id) === String(customerId));
        const bal = cust ? safeNumber(cust.balance, 0) : 0;
        if (bal < finalPrice) {
          if (!confirm(`儲值金不足：餘額 $${bal.toLocaleString()}，本筆 $${finalPrice.toLocaleString()}。\n\n仍要以「扣儲值金」送出嗎？（後端可能改為需補現或失敗）`)) {
            return;
          }
        }
      }

      const startTimeVal = document.getElementById("bk_startTime").value;
      const endTimeVal = document.getElementById("bk_endTime").value;
      const isPendingCustomerReschedule = prevStatus === "改期申請中";
      const scheduleChanged = !!prevBooking && (
        String(dateStr || "") !== String(prevBooking.date || "") ||
        String(startTimeVal || "") !== String(prevBooking.startTime || "")
      );
      let resolveCustomerReschedule = isPendingCustomerReschedule && newStatus === "尚未到來";
      if (isPendingCustomerReschedule && scheduleChanged) {
        if (newStatus !== "尚未到來") {
          if (newStatus !== "改期申請中") {
            showToast("改期審核中的預約變更時段時，只能核准改期或取消儲存；其他狀態請使用相應的取消流程", true);
            return;
          }
          if (!confirm(`已變更改期申請中的預約時段。\n\n原時段：${prevBooking.date || ""} ${prevBooking.startTime || ""}\n儲存時段：${dateStr || ""} ${startTimeVal || ""}\n\n按「確定」＝核准這個新時段、結束改期申請，並同步客戶端為「已排程」。按「取消」＝取消本次儲存，維持原預約與改期申請。`)) return;
          newStatus = "尚未到來";
        }
        resolveCustomerReschedule = true;
      }
      const btn = document.getElementById("bk_submitBtn");
      state.bookingSaveInProgress = true;
      setButtonBusy(btn, true, "確認預約時段...");
      try {
      try {
        if (!await ensureBookingsForDate(dateStr, true)) throw new Error("無法載入目標月份預約，未送出預約");
        // 禁約資料已在開啟／變更日期時載入；儲存時不再重複讀取 Firestore。
        // 最終禁約檢查由 GAS 在寫入鎖內讀取 Sheets 執行，確保不因前端快取而放行衝突。
      } catch (err) { showToast(err.message || "無法確認最新預約資料，未送出預約", true); return; }
      const slotInfo = findAdminBookingSlotConflicts();
      if (slotInfo.invalidRange) {
        showToast("結束時間必須晚於開始時間", true);
        checkBookingBlockedConflict();
        return;
      }
      if (slotInfo.overlaps.length) {
        const detail = slotInfo.overlaps.map(b =>
          `${b.startTime}-${b.endTime || ""}「${b.customerName || "其他客人"}」（${b.status || ""}）`
        ).join("\n");
        showToast("時段與既有預約重疊，請改時間", true);
        checkBookingBlockedConflict();
        alert(`🚫 時段衝突，無法儲存：\n${detail}\n\n請改選其他時段。`);
        return;
      }
      if (customerId || customerName) {
        const sameDay = (state.bookings || []).filter(b => {
          if (bookingId && String(b.id) === String(bookingId)) return false;
          if (String(b.date) !== String(dateStr)) return false;
          const st = String(b.status || "");
          if (st === "已取消" || st === "取消") return false;
          if (customerId && String(b.customerId) === String(customerId)) return true;
          if (!customerId && customerName && String(b.customerName) === String(customerName)) return true;
          return false;
        });
        if (sameDay.length) {
          const detail = sameDay.map(b => `${b.startTime}-${b.endTime || ""} ${b.service || ""}（${b.status}）`).join("\n");
          if (!confirm(`ℹ️ 這位客人今天已有 ${sameDay.length} 筆預約：\n${detail}\n\n仍要再新增／儲存嗎？`)) return;
        }
      }
      const hoursChk = getSalonOpenCloseMinutes();
      if (slotInfo.startMin != null && (slotInfo.startMin < hoursChk.openMin || slotInfo.startMin >= hoursChk.closeMin)) {
        const oh = String(Math.floor(hoursChk.openMin / 60)).padStart(2, "0") + ":" + String(hoursChk.openMin % 60).padStart(2, "0");
        const ch = String(Math.floor(hoursChk.closeMin / 60)).padStart(2, "0") + ":" + String(hoursChk.closeMin % 60).padStart(2, "0");
        if (!confirm(`⏰ 此時段在營業時間（${oh}–${ch}）之外。\n\n仍要儲存嗎？`)) return;
      }
      if (pkgIdVal && !prevBooking) {
        const pkgExp = (state.packages || []).find(p => String(p.id) === String(pkgIdVal));
        if (pkgExp && pkgExp.expiresDate && String(pkgExp.expiresDate) < formatTodayStr()) {
          if (!confirm(`⚠️ 此套票已逾期（到期日 ${pkgExp.expiresDate}）。\n\n仍要使用並儲存嗎？`)) return;
        }
      }
      let forceBlocked = false;
      if (slotInfo.blocked.length > 0) {
        const detail = slotInfo.blocked.map(c =>
          c.fullDay ? `${c.date} 整天禁約（${c.reason || "禁約"}）` : `${c.startTime}-${c.endTime}（${c.reason || "禁約"}）`
        ).join("；");
        if (!confirm(`⚠️ 此時段落在禁約範圍：\n${detail}\n\n仍要強制新增預約嗎？`)) {
          return;
        }
        forceBlocked = true;
      }

      const payload = {
        id: bookingId,
        customerId,
        customerName,
        staff: "Ruby",
        date: dateStr,
        startTime: startTimeVal,
        endTime: endTimeVal,
        duration: safeNumber(document.getElementById("bk_duration").value, 60),
        category: payMethod === "三堂套票" ? "日式無痛淨毛（三堂）" : (firstSelectedItem ? String(firstSelectedItem.category || "") : ""),
        service: serviceText,
        originalPrice: finalPrice,
        finalPrice: finalPrice,
        payMethod,
        status: newStatus,
        note: resolveCustomerReschedule
          ? clearCustomerBookingRequestTags_(document.getElementById("bk_note").value.trim())
          : document.getElementById("bk_note").value.trim(),
        customerRequestedDate: resolveCustomerReschedule ? "" : String((prevBooking && prevBooking.customerRequestedDate) || ""),
        customerRequestedStartTime: resolveCustomerReschedule ? "" : String((prevBooking && prevBooking.customerRequestedStartTime) || ""),
        customerRequestSyncKey: resolveCustomerReschedule ? "" : String((prevBooking && prevBooking.customerRequestSyncKey) || ""),
        // 一般編輯一律不更動完成結算使用的優惠券／套票識別；若需退回請使用獨立流程。
        usedCouponId: isRevertingCompleted ? "" : (prevBooking ? (prevBooking.usedCouponId || "") :
          ((typeof getSelectedBookingCouponIds === "function" ? getSelectedBookingCouponIds() : (document.getElementById("bk_usedCouponId") ? document.getElementById("bk_usedCouponId").value : "")) || "")),
        usedPackageId: isRevertingCompleted ? "" : pkgIdVal,
        forceBlocked
      };
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存預約中...");
        await writeBookingToFirestore_(payload, prevBooking);

        const becameCompleted = newStatus === "已完成" && (!prevBooking || prevBooking.status !== "已完成");
        closeBookingModal();
        openBookingSuccessModal({
          customerName,
          date: dateStr,
          startTime: startTimeVal,
          endTime: endTimeVal,
          service: serviceText,
          status: newStatus
        });
        showToast(becameCompleted ? "已儲存預約並更新會員來客數 +1" : "已儲存預約");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
      } finally {
        state.bookingSaveInProgress = false;
        setButtonBusy(btn, false);
      }
    }

    function buildLineBookingNotifyText(info) {
      const name = info.customerName || "貴賓";
      const date = info.date || "";
      const start = info.startTime || "";
      const end = info.endTime ? ` - ${info.endTime}` : "";
      const service = info.service || "";
      const ss = state.siteSettings || {};
      const tpl = (ss.bookingLineTemplate || DEFAULT_BOOKING_LINE_TEMPLATE || "");
      return String(tpl)
        .replace(/\{\{name\}\}/g, name)
        .replace(/\{\{date\}\}/g, date)
        .replace(/\{\{start\}\}/g, start)
        .replace(/\{\{end\}\}/g, end)
        .replace(/\{\{service\}\}/g, service);
    }

    function openBookingSuccessModal(info) {
      const msg = buildLineBookingNotifyText(info || {});
      const ta = document.getElementById("bookingSuccessMsg");
      if (ta) ta.value = msg;
      const modal = document.getElementById("bookingSuccessModal");
      if (modal) modal.classList.remove("hidden");
    }

    function closeBookingSuccessModal() {
      const modal = document.getElementById("bookingSuccessModal");
      if (modal) modal.classList.add("hidden");
    }

    async function copyBookingSuccessMsg() {
      const ta = document.getElementById("bookingSuccessMsg");
      if (!ta) return;
      const text = ta.value || "";
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          ta.focus();
          ta.select();
          document.execCommand("copy");
        }
        showToast("已複製，可直接貼到 LINE");
      } catch (err) {
        ta.focus();
        ta.select();
        showToast("請長按文字手動複製", true);
      }
    }

    function handleDeleteCurrentBooking() {
      const bkId = document.getElementById("bk_id").value;
      const booking = (state.bookings || []).find(x => String(x.id) === String(bkId));
      if (!bkId || !booking) return showToast("找不到這筆預約，請重新同步", true);
      const completed = String(booking.status || "") === "已完成";
      const modal = document.getElementById("deleteBookingModal");
      document.getElementById("db_bookingId").value = bkId;
      document.getElementById("db_bookingInfo").innerHTML = `<strong>${esc(booking.customerName || "未指定會員")}</strong><br>${esc(booking.date || "")} ${esc(booking.startTime || "")} · ${esc(booking.service || "未指定服務")}`;
      document.getElementById("db_completedWarning").classList.toggle("hidden", !completed);
      document.getElementById("db_refundFields").classList.toggle("hidden", !completed);
      const walletPreview = document.getElementById("db_walletRefundPreview");
      if (walletPreview) {
        const storedBack = completed ? getBookingStoredRefundPreviewA(booking, state.transactions || []) : 0;
        walletPreview.innerHTML = storedBack > 0
          ? `<div class="fuyu-wallet-refund-top"><span class="fuyu-wallet-refund-icon">↩</span><span class="fuyu-wallet-refund-status">系統自動處理</span></div><div class="fuyu-wallet-refund-main"><div><div class="fuyu-wallet-refund-title">會員儲值金回補</div><p>依原結帳扣抵金額退回會員餘額</p></div><strong>+$${storedBack.toLocaleString()}</strong></div><div class="fuyu-wallet-refund-foot"><span>✓ 不需手動勾選</span><span>✓ 不列入現金退款</span></div>`
          : `<div class="fuyu-wallet-refund-top"><span class="fuyu-wallet-refund-icon is-muted">i</span><span class="fuyu-wallet-refund-status is-muted">本筆無儲值金扣抵</span></div><div class="fuyu-wallet-refund-main"><div><div class="fuyu-wallet-refund-title">會員儲值金回補</div><p>依目前可辨識的原結帳資料判斷</p></div><strong class="is-zero">$0</strong></div><div class="fuyu-wallet-refund-foot is-muted"><span>本筆不會產生儲值金回補</span></div>`;
        walletPreview.classList.toggle("hidden", !completed);
      }
      document.getElementById("db_cashRefundAmount").value = "0";
      document.getElementById("db_refundMethod").value = "";
      const maxCash = completed ? getBookingCashCollectedA(booking, state.transactions || []) : 0;
      document.getElementById("db_cashRefundAmount").max = String(maxCash);
      document.getElementById("db_refundLimit").textContent = `實際退款上限 $${maxCash.toLocaleString()}；未實際退款請填 0。`;
      modal.classList.remove("hidden");
    }

    function closeDeleteBookingModal() {
      const modal = document.getElementById("deleteBookingModal");
      if (modal) modal.classList.add("hidden");
    }

    async function confirmDeleteBooking() {
      const bkId = document.getElementById("db_bookingId").value;
      const booking = (state.bookings || []).find(x => String(x.id) === String(bkId));
      if (!booking) return showToast("預約資料已更新，請重新同步後再操作", true);
      const completed = String(booking.status || "") === "已完成";
      let cashRefundAmount = 0;
      let refundMethod = "";
      if (completed) {
        cashRefundAmount = safeMoney(document.getElementById("db_cashRefundAmount").value, -1);
        refundMethod = document.getElementById("db_refundMethod").value;
        const maxCash = getBookingCashCollectedA(booking, state.transactions || []);
        if (cashRefundAmount < 0 || cashRefundAmount > maxCash) return showToast(`實際退款需介於 $0 至 $${maxCash}`, true);
        if (cashRefundAmount > 0 && !["現金", "轉帳"].includes(refundMethod)) return showToast("退款金額大於 0 時，請選擇退款方式", true);
        if (cashRefundAmount === 0) refundMethod = "";
      }
      const btn = document.getElementById("db_confirmBtn");
      try {
        setButtonBusy(btn, true, "刪除中...");
        setLoading(true, "核對預約與帳務後刪除...");
        if (completed) {
          const snap = await apiPost({ action: "deleteBookingAdmin", password: state.adminPassword, bookingId: bkId, cashRefundAmount, refundMethod });
          await ensureSnapshotFresh(snap, { expectBookingGone: bkId });
          await deleteBookingFromFirestore_({ ...(booking || {}), id: bkId }, false);
        } else {
          await deleteBookingFromFirestore_(booking);
        }
        closeDeleteBookingModal();
        closeBookingModal();
        showToast("已刪除預約");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    /* ==================== 分頁 2：會員資料（含紅旗警示 + 套票剩餘堂數） ==================== */
    const DEFAULT_CUSTOMER_TAGS = ["敏感肌", "孕期注意", "常客", "週六偏好", "怕痛", "VIP", "需低蠟溫"];

    function parseCustomerTags(tags) {
      return String(tags || "").split(/[,，、]/).map(s => s.trim()).filter(Boolean);
    }

    function getAllUsedCustomerTags() {
      const set = new Set(DEFAULT_CUSTOMER_TAGS);
      (state.tagCatalog || []).forEach(t => { if (t) set.add(String(t)); });
      (state.customers || []).forEach(c => parseCustomerTags(c.tags).forEach(t => set.add(t)));
      return Array.from(set);
    }

    function renderOperationLogs() {
      const box = document.getElementById("operationLogsList");
      if (!box) return;
      const q = ((document.getElementById("operationLogsSearch") || {}).value || "").trim().toLowerCase();
      const limitEl = document.getElementById("operationLogsLimit");
      const limit = Math.max(10, Math.min(80, Number(limitEl && limitEl.value ? limitEl.value : 50) || 50));
      let logs = state.operationLogs || [];
      if (q) {
        logs = logs.filter(l => {
          const blob = [l.time, l.action, l.detail, l.customerName, l.customerId, l.beforeValue, l.afterValue, l.operator]
            .map(x => String(x || "").toLowerCase()).join(" ");
          return blob.indexOf(q) !== -1;
        });
      }
      const totalMatched = logs.length;
      const view = logs.slice(0, limit);
      box.innerHTML = view.length
        ? view.map(l => {
            const action = String(l.action || "");
            const isDanger = /刪除|作廢|解除|退/.test(action);
            const isMoney = /儲值|結算|轉帳|套票|優惠/.test(action);
            const tone = isDanger ? "border-rose-200 bg-rose-50/50" : isMoney ? "border-emerald-200 bg-emerald-50/40" : "border-[#efe5da] bg-white";
            return `<div class="px-3 py-2.5 rounded-xl border ${tone}">
              <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span class="font-extrabold text-[#33241d]">${esc(action)}</span>
                <span class="text-[10px] font-bold text-[#9b8879] tabular-nums">${esc(l.time || "")}</span>
              </div>
              ${l.detail ? `<div class="text-[#6a4f3f] mt-0.5 leading-snug">${esc(l.detail)}</div>` : ""}
              ${l.customerId || l.customerName ? `<div class="text-[10px] text-[#9b8879] mt-1">會員：${esc(l.customerName || "")}${l.customerId ? `（${esc(l.customerId)}）` : ""}</div>` : ""}
              ${l.beforeValue || l.afterValue ? `<div class="text-[10px] text-[#8b7365] mt-0.5">${esc(l.beforeValue || "—")} → ${esc(l.afterValue || "—")}</div>` : ""}
            </div>`;
          }).join("")
        : `<div class="text-center py-8 text-[#8b7365]">${q ? "沒有符合搜尋的紀錄" : "尚無操作紀錄"}</div>`;
      const foot = document.getElementById("operationLogsFoot");
      if (foot) {
        foot.textContent = totalMatched
          ? `顯示 ${view.length} / ${totalMatched} 筆（伺服器本次最多提供 ${(state.operationLogs || []).length} 筆近期紀錄；更早請看試算表「永久操作紀錄」）`
          : "尚無資料";
      }
    }

    function renderTagCatalogManager() {
      const box = document.getElementById("tagCatalogAdminList");
      if (!box) return;
      const q = ((document.getElementById("tagCatalogSearchInput") || {}).value || "").trim().toLowerCase();
      const catalog = (state.tagCatalog && state.tagCatalog.length)
        ? state.tagCatalog.slice()
        : [];
      const usage = {};
      (state.customers || []).forEach(c => {
        parseCustomerTags(c.tags).forEach(t => {
          usage[t] = (usage[t] || 0) + 1;
        });
      });
      const orphan = Object.keys(usage).filter(t => catalog.indexOf(t) === -1);
      const allTags = catalog.concat(orphan);
      const filtered = q ? allTags.filter(t => String(t).toLowerCase().indexOf(q) !== -1) : allTags;
      const badge = document.getElementById("tagCatalogCountBadge");
      if (badge) badge.textContent = String(catalog.length);

      if (!filtered.length) {
        box.innerHTML = `<div class="sm:col-span-2 text-center py-10 text-sm text-[#8b7365]">${
          q ? "沒有符合搜尋的標籤" : "標籤庫是空的，請在下方新增第一個標籤"
        }</div>`;
        return;
      }

      const editing = state._editingTagName || "";
      box.innerHTML = filtered.map(t => {
        const cnt = usage[t] || 0;
        const inCatalog = catalog.indexOf(t) !== -1;
        if (editing === t) {
          return `
            <div class="p-3.5 rounded-2xl border-2 border-[#8c5e43] bg-[#fffaf5] space-y-2.5">
              <div class="text-[10px] font-bold text-[#8b7365]">重新命名標籤</div>
              <input type="text" id="tagRenameInput" maxlength="20" value="${esc(t)}"
                class="w-full px-3 py-2 rounded-xl border border-[#decbb9] text-sm font-bold bg-white focus:outline-none focus:border-[#8c5e43]"
                onkeydown="if(event.key==='Enter'){event.preventDefault();commitRenameTagCatalog();} if(event.key==='Escape'){cancelRenameTagCatalog();}" />
              <div class="flex gap-2">
                <button type="button" onclick="commitRenameTagCatalog()" class="flex-1 py-2 rounded-xl text-xs font-extrabold btn-primary">儲存</button>
                <button type="button" onclick="cancelRenameTagCatalog()" class="px-3 py-2 rounded-xl text-xs font-bold bg-[#f3ece5] text-[#5c4638]">取消</button>
              </div>
              <p class="text-[10px] text-[#9b8577]">會同步更新 ${cnt} 位會員身上的同名標籤</p>
            </div>`;
        }
        return `
          <div class="p-3.5 rounded-2xl border border-[#e8ddd0] bg-white hover:border-indigo-200 transition flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="inline-flex items-center px-2.5 py-1 rounded-full bg-[#eef2ff] border border-indigo-200 text-[12px] font-extrabold text-indigo-900">#${esc(t)}</span>
                ${!inCatalog ? `<span class="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-md">僅存在於會員</span>` : ""}
              </div>
              <div class="text-[11px] text-[#8b7365] mt-1.5">
                ${cnt > 0 ? `已套用在 <strong class="text-[#5c4638]">${cnt}</strong> 位會員` : "尚未套用到任何會員"}
              </div>
            </div>
            <div class="flex flex-col gap-1 shrink-0">
              <button type="button" onclick="startRenameTagCatalog('${escJs(t)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[#f8f3ee] text-[#6a4f3f] border border-[#e7d9cb] hover:bg-[#f0e6db]">重新命名</button>
              ${inCatalog
                ? `<button type="button" onclick="handleDeleteTagCatalog('${escJs(t)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100">刪除</button>`
                : `<button type="button" onclick="handleAddTagCatalogName('${escJs(t)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-indigo-50 text-indigo-800 border border-indigo-200 hover:bg-indigo-100">加入庫</button>`
              }
            </div>
          </div>`;
      }).join("");

      if (editing) {
        setTimeout(() => {
          const inp = document.getElementById("tagRenameInput");
          if (inp) { inp.focus(); inp.select(); }
        }, 30);
      }
    }

    function startRenameTagCatalog(tag) {
      state._editingTagName = String(tag || "");
      renderTagCatalogManager();
    }

    function cancelRenameTagCatalog() {
      state._editingTagName = "";
      renderTagCatalogManager();
    }

    async function commitRenameTagCatalog() {
      const oldTag = state._editingTagName || "";
      const inp = document.getElementById("tagRenameInput");
      const neu = (inp && inp.value || "").trim();
      if (!oldTag) return;
      if (!neu) return showToast("名稱不可空白", true);
      if (neu === oldTag) {
        state._editingTagName = "";
        renderTagCatalogManager();
        return;
      }
      try {
        setLoading(true, "重新命名標籤...");
        const snap = await apiPost({
          action: "renameTagCatalogAdmin",
          password: state.adminPassword,
          oldTag: oldTag,
          newTag: neu
        });
        state._editingTagName = "";
        applyAdminSnapshot(snap);
        renderTagCatalogManager();
        showToast("已重新命名，並同步更新會員標籤");
      } catch (err) {
        showToast(err.message || "重新命名失敗", true);
      } finally {
        setLoading(false);
      }
    }

    async function handleAddTagCatalog() {
      const el = document.getElementById("tagCatalogNewInput");
      const t = (el && el.value || "").trim();
      if (!t) return showToast("請輸入標籤名稱", true);
      await handleAddTagCatalogName(t, el);
    }

    async function handleAddTagCatalogName(t, clearEl) {
      const name = String(t || "").trim();
      if (!name) return showToast("請輸入標籤名稱", true);
      try {
        setLoading(true, "儲存標籤庫...");
        const snap = await apiPost({ action: "saveTagCatalogAdmin", password: state.adminPassword, tag: name, mode: "add" });
        applyAdminSnapshot(snap);
        if (clearEl) clearEl.value = "";
        const newInp = document.getElementById("tagCatalogNewInput");
        if (newInp && (!clearEl || clearEl === newInp)) newInp.value = "";
        renderTagCatalogManager();
        showToast("已新增「#" + name + "」至標籤庫");
      } catch (err) {
        showToast(err.message || "新增失敗", true);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeleteTagCatalog(tag) {
      const usage = (state.customers || []).filter(c => parseCustomerTags(c.tags).indexOf(tag) !== -1).length;
      const msg = usage > 0
        ? "從標籤庫移除「" + tag + "」？\n\n目前有 " + usage + " 位會員仍使用此標籤，移除後他們身上的標籤不會自動清除，可之後在會員詳情個別調整。"
        : "從標籤庫移除「" + tag + "」？";
      if (!confirm(msg)) return;
      try {
        setLoading(true, "更新標籤庫...");
        const snap = await apiPost({ action: "saveTagCatalogAdmin", password: state.adminPassword, tag: tag, mode: "remove" });
        applyAdminSnapshot(snap);
        renderTagCatalogManager();
        showToast("已從標籤庫移除");
      } catch (err) {
        showToast(err.message || "移除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    function renderCustomerTagFilterOptions() {
      const sel = document.getElementById("customerFilterSelect");
      if (!sel) return;
      const cur = sel.value;
      const base = [
        ["all", "全部會員"],
        ["highRisk", "諮詢表紅旗警示"],
        ["hasPackage", "持有有效套票"],
        ["hasNote", "有店家內部備註"],
        ["hasTags", "有內部標籤"],
        ["hasBalance", "有儲值金餘額"],
        ["lineBound", "已綁定 LINE"],
        ["lineUnbound", "尚未綁定 LINE"]
      ];
      const tags = getAllUsedCustomerTags();
      let htmlOpts = base.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
      if (tags.length) {
        htmlOpts += `<optgroup label="依標籤篩選">` + tags.map(t => `<option value="tag:${esc(t)}"># ${esc(t)}</option>`).join("") + `</optgroup>`;
      }
      sel.innerHTML = htmlOpts;
      if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
    }

    function renderCustomersTab() {
      renderCustomerTagFilterOptions();
      const searchEl = document.getElementById("customerSearchInput");
      const filterEl = document.getElementById("customerFilterSelect");
      const container = document.getElementById("customersListContainer");
      if (!searchEl || !filterEl || !container) return;
      const q = String(searchEl.value || "").trim().toLowerCase();
      const filter = filterEl.value || "all";
      const customers = Array.isArray(state.customers) ? state.customers : [];
      const consultationsById = new Map((state.consultations || []).map(cn => [String(cn.customerId), cn]));
      const activePackageIds = new Set((state.packages || [])
        .filter(p => safeNumber(p.remainingSessions, 0) > 0)
        .map(p => String(p.customerId)));

      const stats = document.getElementById("customersSummaryStats");
      if (stats) stats.textContent = `共 ${customers.length} 位會員`;

      const filtered = customers.filter(c => {
        const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
        const cons = consultationsById.get(String(c.id));
        const risks = (filter === "highRisk" || q) ? getConsultationRiskBadges(cons) : [];
        const riskText = risks.map(r => r.label).join(" ");
        const hay = `${c.name || ""} ${lineClean} ${c.lineUserId || ""} ${c.nickname || ""} ${c.contact || ""} ${c.privateNote || ""} ${c.tags || ""} ${riskText}`.toLowerCase();
        if (q && !hay.includes(q)) return false;
        if (filter === "highRisk" && risks.length === 0) return false;
        if (filter === "hasPackage" && !activePackageIds.has(String(c.id))) return false;
        if (filter === "hasNote" && !String(c.privateNote || "").trim()) return false;
        if (filter === "hasTags" && !String(c.tags || "").trim()) return false;
        if (String(filter).indexOf("tag:") === 0) {
          const tag = filter.slice(4);
          if (("," + String(c.tags || "") + ",").indexOf("," + tag + ",") === -1) return false;
        }
        if (filter === "hasBalance" && safeNumber(c.balance, 0) <= 0) return false;
        if (filter === "lineBound" && !c.lineUserId && !lineClean) return false;
        if (filter === "lineUnbound" && (c.lineUserId || lineClean)) return false;
        return true;
      }).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant"));

      const visibleCount = document.getElementById("customersVisibleCount");
      if (visibleCount) visibleCount.textContent = `${filtered.length} 位`;
      const visibleIds = new Set(filtered.map(c => String(c.id)));
      if (state.selectedCustomerId && !visibleIds.has(String(state.selectedCustomerId))) {
        state.selectedCustomerId = "";
        const pane = document.getElementById("customerDetailPaneContent");
        const empty = document.getElementById("customerDetailEmptyState");
        if (pane) { pane.innerHTML = ""; pane.classList.add("hidden"); delete pane.dataset.customerId; }
        if (empty) empty.classList.remove("hidden");
        const detail = document.querySelector(".fy-member-detail");
        if (detail) detail.classList.remove("has-selection");
        document.getElementById("customerDetailFooter")?.classList.add("hidden");
      }

      if (!filtered.length) {
        container.innerHTML = `<div class="fy-roster-empty"><span aria-hidden="true">⌕</span><strong>沒有符合的會員</strong><small>試試看更短的關鍵字或其他篩選條件</small></div>`;
        return;
      }

      const pageSize = window.matchMedia("(max-width: 640px)").matches ? 30 : 50;
      const sig = q + "|" + filter;
      const sigChanged = window.__custListSig !== sig;
      if (sigChanged) { window.__custListSig = sig; window.__custListLimit = pageSize; }
      let limit = Math.max(window.__custListLimit || pageSize, pageSize);
      if (state.selectedCustomerId) {
        const selIdx = filtered.findIndex(c => String(c.id) === String(state.selectedCustomerId));
        if (selIdx >= limit) limit = selIdx + 1;
      }
      const shown = filtered.slice(0, limit);
      const remain = filtered.length - shown.length;
      const keepScroll = sigChanged ? 0 : container.scrollTop;
      container.innerHTML = shown.map(c => {
        const id = String(c.id);
        const lineName = sanitizeLineDisplayName(c.lineDisplayName);
        const selected = String(state.selectedCustomerId || "") === id;
        const avatar = esc(String(c.name || "會").slice(0, 1));
        const nm = esc(c.name || "未命名會員");
        return `
          <div class="fy-customer-row ${selected ? "is-selected" : ""}" role="option" tabindex="0" aria-selected="${selected ? "true" : "false"}" onclick="selectCustomerInPane('${escJs(id)}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectCustomerInPane('${escJs(id)}')}">
            <span class="fy-customer-avatar">${avatar}</span>
            <span class="fy-customer-row__copy">
              <span class="fy-customer-row__name">${nm}</span>
              <span class="fy-customer-row__line">${lineName ? `LINE ${esc(lineName)}` : "—"}</span>
            </span>
            <button type="button" class="fy-row-book" aria-label="幫 ${nm} 預約" title="幫 ${nm} 預約" onclick="event.stopPropagation();openBookingModal(state.selectedDate, '${escJs(id)}')">＋ 預約</button>
            <span class="fy-customer-row__chevron" aria-hidden="true">›</span>
          </div>`;
      }).join("") + (remain > 0
        ? `<button type="button" class="fy-roster-more" onclick="showMoreCustomers()">顯示更多（已顯示 ${shown.length} / ${filtered.length}，還有 ${remain} 位）</button>`
        : (filtered.length > pageSize ? `<div class="fy-roster-end">已顯示全部 ${filtered.length} 位</div>` : ""));
      container.scrollTop = keepScroll;
      bindCustomerListAutoLoad_(container);
    }

    function bindCustomerListAutoLoad_(el) {
      if (el.__autoLoadBound) return;
      el.__autoLoadBound = true;
      el.addEventListener("scroll", () => {
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160 && el.querySelector(".fy-roster-more")) showMoreCustomers();
      }, { passive: true });
    }

    function showMoreCustomers() {
      const step = window.matchMedia("(max-width: 640px)").matches ? 30 : 50;
      window.__custListLimit = (window.__custListLimit || step) + step;
      renderCustomersTab();
    }

    function selectCustomerInPane(customerId) {
      const id = String(customerId || "");
      if (!id || !(state.customers || []).some(c => String(c.id) === id)) return;
      state.selectedCustomerId = id;
      const detail = document.querySelector(".fy-member-detail");
      if (detail) detail.classList.add("has-selection");
      document.getElementById("customerDetailFooter")?.classList.remove("hidden");
      renderCustomersTab();
      openCustomerDetailModal(id, false, true);
    }

    function scrollCustomerDetailTop() {
      const pane = document.getElementById("customerDetailPaneContent");
      const body = pane && pane.querySelector("#customerDetailBody");
      if (body) body.scrollTo({ top: 0, behavior: "smooth" });
      if (pane) pane.scrollTo({ top: 0, behavior: "smooth" });
    }

    let lastBackToTopTarget = null;
    function updateBackToTopButton(target) {
      const button = document.getElementById("backToTopFab");
      if (!button) return;
      const isWindow = !target || target === window || target === document || target === document.documentElement || target === document.body;
      const scroller = isWindow ? (document.scrollingElement || document.documentElement) : target;
      const amount = scroller ? scroller.scrollTop : (window.scrollY || 0);
      if (amount > 140) lastBackToTopTarget = isWindow ? window : scroller;
      const overlay = window.matchMedia("(max-width: 640px)").matches && document.querySelector(".fy-member-detail.has-selection");
      button.classList.toggle("hidden", amount <= 140 || !!overlay);
    }
    window.addEventListener("scroll", () => updateBackToTopButton(window), { passive: true });
    document.addEventListener("scroll", event => {
      const target = event.target;
      if (target && target.nodeType === 1 && target.scrollHeight > target.clientHeight + 20) updateBackToTopButton(target);
    }, true);
    document.addEventListener("click", event => {
      if (!event.target.closest("#backToTopFab")) return;
      const target = lastBackToTopTarget;
      if (target && target !== window && target.isConnected) target.scrollTo({ top: 0, behavior: "smooth" });
      else window.scrollTo({ top: 0, behavior: "smooth" });
    });

    function clearCustomerDetailSelection() {
      state.selectedCustomerId = "";
      const detail = document.querySelector(".fy-member-detail");
      if (detail) detail.classList.remove("has-selection");
      document.getElementById("customerDetailFooter")?.classList.add("hidden");
      const pane = document.getElementById("customerDetailPaneContent");
      const empty = document.getElementById("customerDetailEmptyState");
      if (pane) { pane.innerHTML = ""; pane.classList.add("hidden"); delete pane.dataset.customerId; }
      if (empty) empty.classList.remove("hidden");
      renderCustomersTab();
    }

    function refreshCustomerDetail_(customerId, activityReady) {
      const key = String(customerId || "");
      const pane = document.getElementById("customerDetailPaneContent");
      const modal = document.getElementById("customerDetailModal");
      if (key && String(state.selectedCustomerId || "") === key && pane && !pane.classList.contains("hidden")) {
        return openCustomerDetailModal(key, !!activityReady, true);
      }
      if (modal && !modal.classList.contains("hidden")) return openCustomerDetailModal(key, !!activityReady, false);
    }

    function refreshSelectedCustomerDetailFromState_() {
      const key = String(state.selectedCustomerId || "");
      const pane = document.getElementById("customerDetailPaneContent");
      if (!key || !pane || pane.classList.contains("hidden") || !(state.customers || []).some(c => String(c.id) === key)) return;
      // Snapshot 更新只重繪已選會員的現有資料；不在此處觸發任何按需 API 讀取。
      openCustomerDetailModal(key, true, true);
    }

    function renderCustomerEditTagPills() {
      const selected = parseCustomerTags(document.getElementById("ce_tags").value);
      const all = getAllUsedCustomerTags();
      const box = document.getElementById("ce_tagsPills");
      if (!box) return;
      box.innerHTML = all.map(t => {
        const on = selected.indexOf(t) !== -1;
        return `<button type="button" onclick="toggleCustomerEditTag('${escJs(t)}')" class="px-2.5 py-1 rounded-full text-[11px] font-extrabold border ${on ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-indigo-800 border-indigo-200"}">#${esc(t)}</button>`;
      }).join("");
    }

    function toggleCustomerEditTag(tag) {
      let selected = parseCustomerTags(document.getElementById("ce_tags").value);
      const i = selected.indexOf(tag);
      if (i === -1) selected.push(tag);
      else selected.splice(i, 1);
      document.getElementById("ce_tags").value = selected.join(",");
      renderCustomerEditTagPills();
    }

    function addCustomCustomerTag() {
      const el = document.getElementById("ce_tagCustom");
      const t = (el.value || "").trim();
      if (!t) return;
      let selected = parseCustomerTags(document.getElementById("ce_tags").value);
      if (selected.indexOf(t) === -1) selected.push(t);
      document.getElementById("ce_tags").value = selected.join(",");
      el.value = "";
      renderCustomerEditTagPills();
    }

    async function openCustomerEditModal(customerId = "") {
      if (!await requireAdminFirestoreData_(["customers"], "載入會員資料...")) return;
      const cust = customerId ? state.customers.find(c => String(c.id) === String(customerId)) : null;
      if (!cust) {
        showToast("後台已關閉手動新增會員。請請客人從官方 LINE 開啟會員頁完成諮詢表", true);
        return;
      }
      document.getElementById("customerEditTitle").textContent = "編輯會員資料";
      document.getElementById("ce_id").value = cust.id;
      document.getElementById("ce_name").value = cust.name || "";
      document.getElementById("ce_lineDisplayName").value = cust.lineDisplayName || "";
      document.getElementById("ce_nickname").value = cust.nickname || "";
      document.getElementById("ce_contact").value = cust.contact || "";
      document.getElementById("ce_birthday").value = cust.birthday || "";
      document.getElementById("ce_address").value = cust.address || "";
      document.getElementById("ce_privateNote").value = cust.privateNote || "";
      document.getElementById("ce_tags").value = cust.tags || "";
      renderCustomerEditTagPills();
      document.getElementById("customerEditModal").classList.remove("hidden");
    }

    function closeCustomerEditModal() {
      document.getElementById("customerEditModal").classList.add("hidden");
    }

    async function persistCustomerTags_(customerId, nextTags) {
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) {
        showToast("找不到會員，請先同步", true);
        return false;
      }
      const tags = (nextTags || []).map(t => String(t || "").trim()).filter(Boolean);
      // 去重、上限
      const uniq = [];
      tags.forEach(t => {
        if (uniq.indexOf(t) === -1 && uniq.length < 20) uniq.push(t.slice(0, 20));
      });
      const data = {
        id: cust.id,
        name: cust.name || "",
        lineDisplayName: cust.lineDisplayName || "",
        nickname: cust.nickname || "",
        contact: cust.contact || "",
        birthday: cust.birthday || "",
        address: cust.address || "",
        privateNote: cust.privateNote || "",
        tags: uniq.join(",")
      };
      try {
        setLoading(true, "更新標籤中...");
        await saveCustomerProfileToSheet_(data);
        refreshCustomerDetail_(customerId, false);
        showToast("已更新標籤");
        return true;
      } catch (err) {
        showToast(err.message || "更新標籤失敗", true);
        return false;
      } finally {
        setLoading(false);
      }
    }

    async function removeCustomerDetailTag(customerId, tag) {
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) return;
      const next = parseCustomerTags(cust.tags).filter(t => t !== tag);
      await persistCustomerTags_(customerId, next);
    }

    async function addCustomerDetailTag(customerId, tag) {
      const t = String(tag || "").trim();
      if (!t) return;
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) return;
      const next = parseCustomerTags(cust.tags);
      if (next.indexOf(t) !== -1) {
        showToast("已有此標籤");
        return;
      }
      next.push(t);
      await persistCustomerTags_(customerId, next);
    }

    async function addCustomerDetailTagFromInput(customerId) {
      const el = document.getElementById("detailTagCustomInput");
      const t = (el && el.value || "").trim();
      if (!t) return showToast("請輸入標籤名稱", true);
      // 先寫入標籤庫（若已存在則略過），並更新本地快照
      try {
        const snap = await apiPost({ action: "saveTagCatalogAdmin", password: state.adminPassword, tag: t, mode: "add" });
        if (snap && snap.ok !== false) applyAdminSnapshot(snap);
      } catch (_) {}
      if (el) el.value = "";
      await addCustomerDetailTag(customerId, t);
    }


    async function handleSaveCustomer(e) {
      e.preventDefault();
      const id = document.getElementById("ce_id").value.trim();
      if (!id) {
        showToast("後台已關閉手動新增會員", true);
        return;
      }
      const data = {
        id,
        name: document.getElementById("ce_name").value.trim(),
        lineDisplayName: document.getElementById("ce_lineDisplayName").value.trim(),
        nickname: document.getElementById("ce_nickname").value.trim(),
        contact: document.getElementById("ce_contact").value.trim(),
        birthday: document.getElementById("ce_birthday").value,
        address: document.getElementById("ce_address").value.trim(),
        privateNote: document.getElementById("ce_privateNote").value.trim(),
        tags: document.getElementById("ce_tags").value.trim()
      };
      const btn = document.getElementById("ce_submitBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存會員資料中...");
        await saveCustomerProfileToSheet_(data);
        closeCustomerEditModal();
        showToast("已儲存會員資料");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleDeleteCustomer(customerId) {
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) return showToast("找不到會員資料，請先同步", true);
      const bal = Number(cust.balance || 0);
      const warnLines = [
        "將永久刪除此會員主檔（無法復原）。",
        "若仍有儲值餘額、剩餘套票、進行中預約或可用優惠券，系統會拒絕刪除。",
        "歷史預約與儲值異動會保留在報表中，但不再對應此會員主檔。"
      ];
      if (bal > 0) warnLines.push("目前餘額 $" + bal.toLocaleString() + " → 需先退／轉完才能刪。");
      if (!confirm("刪除會員「" + (cust.name || "") + "」？\n\n" + warnLines.join("\n"))) return;
      const typed = prompt("防呆確認：請完整輸入會員姓名\n「" + (cust.name || "") + "」");
      if (typed === null) return;
      if (String(typed).trim() !== String(cust.name || "").trim()) {
        showToast("姓名不符，已取消刪除", true);
        return;
      }
      if (!confirm("最後確認：確定永久刪除「" + (cust.name || "") + "」？")) return;
      try {
        setLoading(true, "刪除會員中...");
        await deleteCustomerProfileFromSheet_(cust, String(typed).trim());
        // 刪除後不應再找到該會員
        if ((state.customers || []).some(c => String(c.id) === String(cust.id))) {
          await refreshAdminData(true, true);
        }
        closeCustomerDetailModal();
        closeCustomerEditModal();
        showToast("已刪除會員「" + (cust.name || "") + "」");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    function buildCustomerRebindLink(cid, forceRebind = false, token = "") {
      const params = new URLSearchParams({ mode: "customer", cid: String(cid || "") });
      if (token) params.set("invite", token);
      if (forceRebind) params.set("rebind", "1");
      return `https://liff.line.me/2012824784-i6kSt5ow?${params.toString()}`;
    }

    async function createAndCopyCustomerLink(customerId, linkType) {
      try {
        setLoading(true, linkType === "rebind" ? "產生一次性換機連結中..." : "產生首次綁定連結中...");
        const result = await apiPost({ action: "createCustomerPortalLinkAdmin", password: state.adminPassword, customerId, linkType });
        const link = buildCustomerRebindLink(customerId, linkType === "rebind", result.token);
        await copyText(link, linkType === "rebind" ? "已複製一次性換機重綁連結（24 小時內有效）" : "已複製首次綁定連結（24 小時內有效）");
        await refreshAdminData(false, true);
      } catch (err) { showToast(err.message || "連結產生失敗", true); }
      finally { setLoading(false); }
    }

    /* ==================== 套票管理 Modal 與操作 ==================== */

    function getActivePackageCatalog() {
      return (state.packageCatalog || []).filter(x => x.active !== false);
    }

    function getPackageCatalogCategories() {
      const set = new Set();
      getActivePackageCatalog().forEach(x => { if (x.category) set.add(x.category); });
      return Array.from(set);
    }

    function renderPackageCatalogAdmin() {
      const box = document.getElementById("packageCatalogAdminList");
      if (!box) return;
      const list = (state.packageCatalog || []).slice().sort((a,b) => {
        const c = String(a.category).localeCompare(String(b.category), "zh");
        if (c !== 0) return c;
        return String(a.name).localeCompare(String(b.name), "zh");
      });
      const dl = document.getElementById("pkgCatCategoryList");
      if (dl) {
        const cats = Array.from(new Set(list.map(x => x.category).filter(Boolean)));
        dl.innerHTML = cats.map(c => `<option value="${esc(c)}"></option>`).join("");
      }
      if (!list.length) {
        box.innerHTML = `<div class="text-center py-8 text-xs text-[#8b7365]">尚無套票項目，請點右上角新增<br>（首次部署後會自動帶入「日式無痛淨毛（三堂）」預設項目）</div>`;
        return;
      }
      const grouped = {};
      list.forEach(it => {
        const cat = it.category || "未分類";
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(it);
      });
      box.innerHTML = Object.keys(grouped).map(cat => `
        <div class="p-3.5 rounded-2xl bg-[#fcfaf8] border border-[#eee3d8] space-y-2">
          <div class="font-extrabold text-sm text-[#33241d]">${esc(cat)}</div>
          <div class="space-y-1.5">
            ${grouped[cat].map(it => `
              <div class="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-white border border-[#efe4d8] text-xs">
                <div>
                  <span class="font-bold text-[#33241d]">${esc(it.name)}</span>
                  <span class="text-[#8c5e43] font-extrabold ml-1.5">$${safeNumber(it.price,0).toLocaleString()}</span>
                  <span class="text-[11px] text-[#8b7365] ml-1">· ${safeNumber(it.sessions,3)} 堂${safeNumber(it.duration,0) > 0 ? ` · ${safeNumber(it.duration,0)} 分` : ""}</span>
                  ${it.active === false ? `<span class="ml-1 px-1.5 py-0.5 rounded bg-stone-200 text-stone-600 text-[10px]">停用</span>` : ""}
                </div>
                <div class="flex items-center gap-1.5">
                  <button type="button" onclick="openPackageCatalogItemModal('${escJs(it.id)}')" class="px-2.5 py-1 rounded-lg bg-white border border-[#decbb9] font-bold">編輯</button>
                  <button type="button" onclick="handleDeletePackageCatalogItem('${escJs(it.id)}')" class="px-2.5 py-1 rounded-lg text-rose-700 font-bold">刪除</button>
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `).join("");
    }

    function openPackageCatalogItemModal(itemId = "") {
      const existing = itemId ? (state.packageCatalog || []).find(x => String(x.id) === String(itemId)) : null;
      document.getElementById("pkgCat_id").value = existing ? existing.id : "";
      document.getElementById("pkgCat_modalTitle").textContent = existing ? "編輯套票項目" : "新增套票項目";
      document.getElementById("pkgCat_category").value = existing ? existing.category : "";
      document.getElementById("pkgCat_name").value = existing ? existing.name : "";
      document.getElementById("pkgCat_sessions").value = existing ? safeNumber(existing.sessions, 3) : 3;
      document.getElementById("pkgCat_duration").value = existing ? safeNumber(existing.duration, 60) : 60;
      document.getElementById("pkgCat_price").value = existing ? safeNumber(existing.price, 0) : 0;
      document.getElementById("pkgCat_active").checked = existing ? existing.active !== false : true;
      const dl = document.getElementById("pkgCatCategoryList");
      if (dl) {
        const cats = getPackageCatalogCategories();
        dl.innerHTML = cats.map(c => `<option value="${esc(c)}"></option>`).join("");
      }
      document.getElementById("packageCatalogItemModal").classList.remove("hidden");
    }

    function closePackageCatalogItemModal() {
      document.getElementById("packageCatalogItemModal").classList.add("hidden");
    }

    async function handleSavePackageCatalogItem(e) {
      e.preventDefault();
      const btn = document.getElementById("pkgCat_submitBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存套票項目中...");
        const snap = await apiPost({
          action: "savePackageCatalogItemAdmin",
          password: state.adminPassword,
          payload: {
            id: document.getElementById("pkgCat_id").value || "",
            category: document.getElementById("pkgCat_category").value.trim(),
            name: document.getElementById("pkgCat_name").value.trim(),
            sessions: safeNumber(document.getElementById("pkgCat_sessions").value, 3),
            duration: safeNumber(document.getElementById("pkgCat_duration").value, 60),
            price: safeNumber(document.getElementById("pkgCat_price").value, 0),
            active: !!document.getElementById("pkgCat_active").checked
          }
        });
        applyAdminSnapshot(snap);
        closePackageCatalogItemModal();
        renderPackageCatalogAdmin();
        showToast("套票項目已儲存");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleDeletePackageCatalogItem(itemId) {
      if (!confirm("確定刪除此套票項目？不會影響已售出的會員套票紀錄。")) return;
      try {
        setLoading(true, "刪除中...");
        const snap = await apiPost({
          action: "deletePackageCatalogItemAdmin",
          password: state.adminPassword,
          itemId
        });
        applyAdminSnapshot(snap);
        renderPackageCatalogAdmin();
        showToast("已刪除套票項目");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    function fillMemberPackageCategorySelect(selectedCat = "") {
      const sel = document.getElementById("pkg_categorySelect");
      if (!sel) return;
      const cats = getPackageCatalogCategories();
      if (!cats.length) {
        sel.innerHTML = `<option value="">尚無分類，請先至「管理 → 套票分類」新增</option>`;
        return;
      }
      const cur = selectedCat && cats.indexOf(selectedCat) !== -1 ? selectedCat : cats[0];
      sel.innerHTML = cats.map(c => `<option value="${esc(c)}" ${c===cur?"selected":""}>${esc(c)}</option>`).join("");
      fillMemberPackageItemSelect(cur);
    }

    function fillMemberPackageItemSelect(category, selectedName = "") {
      const sel = document.getElementById("pkg_itemSelect");
      if (!sel) return;
      const items = getActivePackageCatalog().filter(x => x.category === category);
      if (!items.length) {
        sel.innerHTML = `<option value="">此分類尚無項目</option>`;
        document.getElementById("pkg_name").value = "";
        return;
      }
      let cur = items.find(x => x.name === selectedName) || items[0];
      sel.innerHTML = items.map(it =>
        `<option value="${esc(it.id)}" data-name="${esc(it.name)}" data-price="${safeNumber(it.price,0)}" data-sessions="${safeNumber(it.sessions,3)}" ${it.id===cur.id?"selected":""}>${esc(it.name)}（$${safeNumber(it.price,0).toLocaleString()}／${safeNumber(it.sessions,3)}堂）</option>`
      ).join("");
      onMemberPackageItemChange();
    }

    function onMemberPackageCategoryChange() {
      const cat = document.getElementById("pkg_categorySelect").value;
      fillMemberPackageItemSelect(cat);
    }

    function onMemberPackageItemChange() {
      const sel = document.getElementById("pkg_itemSelect");
      if (!sel || !sel.selectedOptions || !sel.selectedOptions[0]) return;
      const opt = sel.selectedOptions[0];
      const name = opt.getAttribute("data-name") || opt.textContent || "";
      const price = safeNumber(opt.getAttribute("data-price"), 0);
      const sessions = safeNumber(opt.getAttribute("data-sessions"), 3);
      document.getElementById("pkg_name").value = name;
      document.getElementById("pkg_price").value = price;
      document.getElementById("pkg_totalSessions").value = sessions;
      syncPackagePaidFromPrice();
    }

    function syncPackagePaidFromPrice() {
      const paidCb = document.getElementById("pkg_paid");
      const paidAmt = document.getElementById("pkg_paidAmount");
      const priceEl = document.getElementById("pkg_price");
      if (!paidAmt || !priceEl) return;
      if (!paidCb || paidCb.checked) {
        paidAmt.value = safeNumber(priceEl.value, 0);
      }
      validatePackagePaidAmount();
    }

    function validatePackagePaidAmount() {
      const hint = document.getElementById("pkg_paidAmountHint");
      const price = safeNumber((document.getElementById("pkg_price") || {}).value, 0);
      const paid = safeNumber((document.getElementById("pkg_paidAmount") || {}).value, 0);
      if (!hint) return paid > price;
      const over = paid > price;
      hint.textContent = over
        ? `⚠️ 實收 $${paid.toLocaleString()} 超過售價 $${price.toLocaleString()}，請調低實收或修改售價。`
        : "可低於售價（折扣），但不可超過售價。";
      hint.className = `text-[10px] mt-1 ${over ? "text-rose-700 font-bold" : "text-[#8b7365]"}`;
      return over;
    }

    function onPackagePaidToggle() {
      const paidCb = document.getElementById("pkg_paid");
      const payMethod = document.getElementById("pkg_payMethod");
      if (paidCb && !paidCb.checked) {
        if (payMethod) payMethod.value = "未收款";
        const paidAmt = document.getElementById("pkg_paidAmount");
        if (paidAmt) paidAmt.value = 0;
      } else {
        if (payMethod && payMethod.value === "未收款") payMethod.value = "現金";
        syncPackagePaidFromPrice();
      }
      onPackagePayMethodChange();
    }

    function onPackagePayMethodChange() {
      const method = (document.getElementById("pkg_payMethod") || {}).value || "";
      const box = document.getElementById("pkg_splitCashBox");
      const hint = document.getElementById("pkg_splitCashHint");
      const isStored = method === "儲值金扣除" || method === "扣儲值金";
      if (box) box.classList.toggle("hidden", !isStored);
      if (!isStored) {
        const cb = document.getElementById("pkg_splitCashFallback");
        if (cb) cb.checked = false;
        if (hint) hint.textContent = "";
        return;
      }
      const cid = document.getElementById("pkg_customerId").value;
      const cust = state.customers.find(c => String(c.id) === String(cid));
      const need = safeNumber(document.getElementById("pkg_paidAmount").value, 0) || safeNumber(document.getElementById("pkg_price").value, 0);
      const bal = cust ? safeNumber(cust.balance, 0) : 0;
      if (hint) {
        if (!cust) hint.textContent = "請先選擇會員";
        else if (bal >= need) hint.textContent = `會員目前儲值金 $${bal.toLocaleString()}，足夠全額扣除`;
        else hint.textContent = `目前餘額 $${bal.toLocaleString()}，尚差 $${(need - bal).toLocaleString()}（勾選後以現金補足）`;
      }
    }

    async function openPackageModal(customerId, customerName = "", packageId = "") {
      if (!await requireAdminFirestoreData_(["customers"], "載入會員資料...")) return;
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      const cname = customerName || (cust ? cust.name : customerId);
      document.getElementById("pkg_customerId").value = customerId;
      document.getElementById("pkg_customerName").value = cname;
      document.getElementById("pkg_memberSubtitle").textContent = `會員：${cname}`;
      const titleEl = document.getElementById("pkg_modalTitle");
      const existing = packageId ? (state.packages || []).find(p => String(p.id) === String(packageId)) : null;
      document.getElementById("pkg_id").value = existing ? existing.id : newClientOperationId("PKG");
      document.getElementById("pkg_createIfMissing").value = existing ? "false" : "true";
      if (titleEl) titleEl.textContent = existing ? "🎫 編輯會員套票" : "🎫 新增會員套票";
      ["pkg_totalSessions", "pkg_usedSessions", "pkg_price", "pkg_paid", "pkg_paidAmount", "pkg_payMethod", "pkg_categorySelect", "pkg_itemSelect"].forEach(id => {
        const el = document.getElementById(id); if (el) el.disabled = !!existing;
      });

      if (existing) {
        const existName = existing.name || "";
        const catHit = (state.packageCatalog || []).find(x => x.name === existName);
        const catName = catHit ? catHit.category : (getPackageCatalogCategories()[0] || "");
        fillMemberPackageCategorySelect(catName);
        fillMemberPackageItemSelect(document.getElementById("pkg_categorySelect").value, existName);
        document.getElementById("pkg_name").value = existName;
        document.getElementById("pkg_totalSessions").value = safeNumber(existing.totalSessions, 3);
        document.getElementById("pkg_usedSessions").value = safeNumber(existing.usedSessions, 0);
        document.getElementById("pkg_price").value = safeNumber(existing.price, 0);
        document.getElementById("pkg_expiresDate").value = existing.expiresDate || "";
        const note = String(existing.note || "");
        const paid = /已收款|已付/.test(note) && !/未收款/.test(note);
        document.getElementById("pkg_paid").checked = paid;
        const amtMatch = note.match(/實收\$?(\d+)/);
        document.getElementById("pkg_paidAmount").value = amtMatch ? amtMatch[1] : safeNumber(existing.price, 0);
        const pmMatch = note.match(/收款方式[：:]([^｜|]+)/);
        document.getElementById("pkg_payMethod").value = pmMatch ? pmMatch[1].trim() : (paid ? "現金" : "未收款");
        document.getElementById("pkg_note").value = note
          .replace(/\[?(已收款|未收款)\]?/g, "")
          .replace(/實收\$?\d+/g, "")
          .replace(/收款方式[：:][^｜|]+/g, "")
          .replace(/[｜|]/g, " ")
          .trim();
      } else {
        fillMemberPackageCategorySelect();
        document.getElementById("pkg_usedSessions").value = 0;
        document.getElementById("pkg_expiresDate").value = "";
        document.getElementById("pkg_note").value = "";
        document.getElementById("pkg_paid").checked = true;
        document.getElementById("pkg_payMethod").value = "現金";
        onMemberPackageItemChange();
      }
      document.getElementById("packageModal").classList.remove("hidden");
      setTimeout(() => bindMoneyInputs(document.getElementById("packageModal")), 0);
    }

    function closePackageModal() {
      document.getElementById("packageModal").classList.add("hidden");
    }

    async function handleSavePackage(e) {
      e.preventDefault();
      const customerId = document.getElementById("pkg_customerId").value;
      const customerName = document.getElementById("pkg_customerName").value;
      const btn = document.getElementById("pkg_submitBtn");
      const paid = !!document.getElementById("pkg_paid").checked;
      const price = safeNumber(document.getElementById("pkg_price").value, 0);
      const paidAmount = safeNumber(document.getElementById("pkg_paidAmount").value, 0);
      const payMethod = document.getElementById("pkg_payMethod").value || (paid ? "現金" : "未收款");
      if (paid && paidAmount > price) {
        return showToast(`套票實收 $${paidAmount.toLocaleString()} 不可超過售價 $${price.toLocaleString()}，請確認是否誤填`, true);
      }
      const rawNote = document.getElementById("pkg_note").value.trim();
      const payTag = paid
        ? `已收款｜實收$${paidAmount}｜收款方式：${payMethod}`
        : `未收款｜收款方式：未收款`;
      const note = rawNote ? `${payTag}｜${rawNote}` : payTag;
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存會員套票方案中...");
        const snap = await apiPost({
          action: "savePackageAdmin",
          password: state.adminPassword,
          payload: {
            id: document.getElementById("pkg_id").value || "",
            createIfMissing: document.getElementById("pkg_createIfMissing").value === "true",
            customerId,
            customerName,
            category: (document.getElementById("pkg_categorySelect") && document.getElementById("pkg_categorySelect").value) || "",
            name: (document.getElementById("pkg_name").value || "").trim(),
            totalSessions: safeNumber(document.getElementById("pkg_totalSessions").value, 3),
            usedSessions: safeNumber(document.getElementById("pkg_usedSessions").value, 0),
            price: price,
            expiresDate: document.getElementById("pkg_expiresDate").value || "",
            note,
            paid: paid,
            paidAmount: paid ? paidAmount : 0,
            payMethod: payMethod,
            splitCashFallback: !!(document.getElementById("pkg_splitCashFallback") && document.getElementById("pkg_splitCashFallback").checked)
          }
        });
        const wasNewPackage = document.getElementById("pkg_createIfMissing").value === "true";
        await applyMutationResult(snap);
        closePackageModal();
        if (!document.getElementById("settleModal").classList.contains("hidden")) {
          const curBkId = document.getElementById("st_bookingId").value;
          if (curBkId) openSettleModal(curBkId);
        }
        if (!document.getElementById("customerDetailModal").classList.contains("hidden")) {
          refreshCustomerDetail_(customerId, false);
        }
        if (state.financeSubTab === "packages") renderPackagesFinanceList();
        const financeTab = document.getElementById("tab-finance");
        if (financeTab && !financeTab.classList.contains("hidden") && typeof renderFinanceTab === "function") renderFinanceTab();
        showToast(wasNewPackage ? "已新增會員套票方案" : "已更新套票方案");
      } catch (err) {
        showToast(err.message || "儲存套票失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleUsePackageSessionDirect(packageId, customerId) {
      if (!confirm("確定要手動扣除 1 堂套票堂數嗎？（若透過預約「完成結算」選三堂套票會自動扣堂）")) return;
      try {
        setLoading(true, "扣除套票堂數中...");
        const snap = await apiPost({
          action: "usePackageSessionAdmin",
          password: state.adminPassword,
          packageId
        });
        await applyMutationResult(snap);
        if (!document.getElementById("customerDetailModal").classList.contains("hidden")) {
          refreshCustomerDetail_(customerId, false);
        }
        if (state.financeSubTab === "packages" && typeof renderPackagesFinanceList === "function") {
          renderPackagesFinanceList();
        }
        showToast("已扣除 1 堂套票");
      } catch (err) {
        showToast(err.message || "扣堂失敗", true);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeletePackage(packageId, customerId) {
      if (!confirm("確定要刪除此筆套票紀錄嗎？")) return;
      try {
        setLoading(true, "刪除套票中...");
        const snap = await apiPost({
          action: "deletePackageAdmin",
          password: state.adminPassword,
          packageId
        });
        applyAdminSnapshot(snap);
        if (!document.getElementById("customerDetailModal").classList.contains("hidden")) {
          refreshCustomerDetail_(customerId, false);
        }
        showToast("已刪除套票紀錄");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    // 按需載入客戶手寫簽名圖（避免整份快照過肥）
    async function loadSignatureOnDemand(customerId) {
      const box = document.getElementById("cd_signaturePreviewBox");
      if (!box) return;
      box.innerHTML = `<div class="text-[11px] text-[#8b7365]">載入手寫簽名檔中...</div>`;
      try {
        const res = await apiPost({
          action: "getSignatureDataAdmin",
          password: state.adminPassword,
          customerId
        });
        if (res && res.signatureDataUrl) {
          box.innerHTML = `<img src="${res.signatureDataUrl}" alt="簽名" class="max-h-24 rounded-lg border border-[#decbb9] bg-white p-1" />`;
        } else {
          box.innerHTML = `<div class="text-[11px] text-[#8b7365]">尚無手寫簽名影像</div>`;
        }
      } catch (err) {
        box.innerHTML = `<div class="text-[11px] text-rose-700">載入簽名失敗：${esc(err.message || "")}</div>`;
      }
    }

    async function loadCustomerActivity_(customerId) {
      const key = String(customerId || '');
      if (!key || state.customerActivityLoaded && state.customerActivityLoaded[key] || state.customerActivityLoading && state.customerActivityLoading[key]) return;
      state.customerActivityLoaded = state.customerActivityLoaded || {};
      state.customerActivityLoading = state.customerActivityLoading || {};
      state.customerActivityLoading[key] = true;
      try {
        const res = await apiPost({ action: 'getAdminActivityAdmin', password: state.adminPassword, customerId: key });
        if (Array.isArray(res.transactions)) {
          const known = new Set((state.transactions || []).map(x => String(x.id)));
          state.transactions = (state.transactions || []).concat(res.transactions.filter(x => !known.has(String(x.id))));
        }
        if (Array.isArray(res.consultations)) state.consultations = (state.consultations || []).filter(x => String(x.customerId) !== key).concat(res.consultations);
        if (Array.isArray(res.consultationLogs)) state.consultationLogs = (state.consultationLogs || []).filter(x => String(x.customerId) !== key).concat(res.consultationLogs);
        state.customerActivityLoaded[key] = true;
        const customerModal = document.getElementById('customerDetailModal');
        const customerPane = document.getElementById('customerDetailPaneContent');
        if (String(state.selectedCustomerId || '') === key && customerPane && !customerPane.classList.contains('hidden')) openCustomerDetailModal(key, true, true);
        else if (customerModal && !customerModal.classList.contains('hidden')) openCustomerDetailModal(key, true, false);
      } catch (err) { showToast(err.message || '載入會員紀錄失敗', true); }
      finally { delete state.customerActivityLoading[key]; }
    }

    function memberTransactionTone(type) {
      const t=String(type||"");
      if (/退款|退儲值|轉出/.test(t)) return "member-tx-refund";
      if (/儲值入帳|轉入/.test(t)) return "member-tx-credit";
      if (/消費扣儲值|儲值扣抵/.test(t)) return "member-tx-spend";
      if (/套票/.test(t)) return "member-tx-package";
      if (/服務收款|消費/.test(t)) return "member-tx-service";
      return "member-tx-neutral";
    }

    async function openCustomerDetailModal(customerId, activityReady, inlineMode) {
      inlineMode = !!inlineMode;
      if (!inlineMode && !await requireAdminFirestoreData_(["customers"], "載入會員資料...", !activityReady)) return;
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) return;
      if (!activityReady && !(state.customerActivityLoaded && state.customerActivityLoaded[String(customerId)])) { loadCustomerActivity_(customerId); }
      const cons = state.consultations.find(cn => String(cn.customerId) === String(cust.id));
      const logs = state.consultationLogs.filter(lg => String(lg.customerId) === String(cust.id));
      const custCoupons = getVisibleCoupons().filter(cp => String(cp.customerId) === String(cust.id));
      const custPkgs = (state.packages || []).filter(p => String(p.customerId) === String(cust.id));
      const custBookings = state.bookings.filter(b =>
        (b.customerId && String(b.customerId) === String(cust.id)) ||
        (!b.customerId && String(b.customerName || "").trim() === String(cust.name || "").trim())
      ).sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`));
      const custTx = state.transactions.filter(t => String(t.customerId) === String(cust.id));
      const visits = getCustomerEffectiveVisitCount(cust);
      const riskBadgesHtml = renderRiskBadgesHtml(cons, false);
      const upcomingStatuses = ["尚未到來", "已報到", "待審核", "改期申請中", "取消申請中"];
      const upcomingBookings = custBookings
        .filter(b => upcomingStatuses.indexOf(String(b.status || "").trim()) !== -1)
        .slice()
        .sort((a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));

      const lineClean = sanitizeLineDisplayName(cust.lineDisplayName);


      const modal = document.getElementById("customerDetailModal");
      const modalContent = document.getElementById("customerDetailContent");
      const pane = document.getElementById("customerDetailPaneContent");
      const emptyState = document.getElementById("customerDetailEmptyState");
      const content = inlineMode ? pane : modalContent;
      const closeAction = inlineMode ? "clearCustomerDetailSelection()" : "closeCustomerDetailModal()";
      if (!content) return;
      if (inlineMode && modalContent) modalContent.innerHTML = "";
      if (!inlineMode && pane) { pane.innerHTML = ""; pane.classList.add("hidden"); delete pane.dataset.customerId; }

      content.innerHTML = `
        <div id="customerDetailHeader">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <h3 class="text-lg font-bold text-[#33241d] leading-tight">${esc(cust.name)}</h3>
                ${cust.nickname ? `<span class="text-[11px] px-2 py-0.5 rounded-full bg-[#f5ece3] text-[#7a5743] font-semibold">${esc(cust.nickname)}</span>` : ""}
              </div>
              <div class="mt-1 text-[11px] text-[#7c6557]">📞 ${esc(cust.contact || "未留電話")}${cust.birthday ? ` · 🎂 ${esc(cust.birthday)}` : ""}</div>
            </div>
            <div class="detail-top-actions flex items-center gap-1.5 shrink-0">
              <button type="button" onclick="closeCustomerDetailModal(); openCustomerEditModal('${escJs(cust.id)}')" class="px-2.5 py-1.5 rounded-lg bg-[#f3ece5] text-[11px] font-bold text-[#5c4638]">編輯</button>
              <button type="button" onclick="${closeAction}" class="w-10 h-10 rounded-full border border-[#eadbc9] bg-white text-[#6b5344] text-lg font-bold flex items-center justify-center shadow-sm hover:bg-[#f8f1eb]" title="關閉會員資料" aria-label="關閉會員資料">×</button>
            </div>
          </div>
          <div class="mt-2.5 grid grid-cols-2 gap-2">
            <div class="balance-card p-3 rounded-2xl">
              <div class="text-[10px] font-extrabold text-[#956767] tracking-wide">會員餘額</div>
              <div class="text-base font-extrabold text-[#8c5e43] tabular-nums">$${safeNumber(cust.balance, 0).toLocaleString()}</div>
            </div>
            <div class="p-2.5 rounded-xl bg-[#faf6f2] border border-[#eadbc9]">
              <div class="text-[10px] font-bold text-[#8b7365]">累計來店</div>
              <div class="text-base font-extrabold text-[#33241d] tabular-nums">${visits} 次</div>
            </div>
          </div>
          ${riskBadgesHtml ? `<div class="flex flex-wrap gap-1.5 mt-2">${riskBadgesHtml}</div>` : ""}
          ${cust.privateNote ? `<p class="text-[11px] text-[#9c5733] mt-1.5 font-semibold leading-snug">📌 ${esc(cust.privateNote)}</p>` : ""}
          <div class="member-sticky-actions">
            <button type="button" onclick="closeCustomerDetailModal(); openBookingModal(state.selectedDate || formatTodayStr(), '${escJs(cust.id)}')" class="member-action-primary">📅 預約</button>
            <button type="button" onclick="openTopUpModal('${escJs(cust.id)}', 'topup')" class="member-action-secondary">💰 儲值</button>
            <button type="button" onclick="openPackageModal('${escJs(cust.id)}', '${escJs(cust.name)}')" class="member-action-secondary">🎫 套票</button>
            <button type="button" onclick="closeCustomerDetailModal(); switchAdminTab('coupons'); openIssueCouponModal('${escJs(cust.id)}');" class="member-action-secondary">🎟️ 發券</button>
            <button type="button" onclick="openTopUpModal('${escJs(cust.id)}', 'refund')" class="member-action-warning">退儲值</button>
            <button type="button" onclick="openTopUpModal('${escJs(cust.id)}', 'transfer')" class="member-action-secondary">轉移</button>
          </div>
        </div>

        <div id="customerDetailBody">
        <div class="detail-tab-bar" role="tablist" aria-label="會員詳情四個區塊">
          <button type="button" class="detail-tab active" data-detail-tab="overview" onclick="switchCustomerDetailMainTab('overview')">會員摘要</button>
          <button type="button" class="detail-tab" data-detail-tab="coupons" onclick="switchCustomerDetailMainTab('coupons')">優惠與套票（${custCoupons.length+custPkgs.length}）</button>
          <button type="button" class="detail-tab" data-detail-tab="history" onclick="switchCustomerDetailMainTab('history')">預約（${custBookings.length}）</button>
          <button type="button" class="detail-tab" data-detail-tab="tx" onclick="switchCustomerDetailMainTab('tx')">儲值／交易（${custTx.length}）</button>
        </div>
        <div id="cdOverviewContent">
        <!-- 即將到來預約 -->
        <div class="mt-4 p-3.5 rounded-2xl bg-[#fffaf5] border border-[#e8d5c0] space-y-2 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-extrabold text-[#3a2a22]">📅 即將到來（${upcomingBookings.length}）</span>
            <button type="button" onclick="closeCustomerDetailModal(); openBookingModal(state.selectedDate || formatTodayStr(), '${escJs(cust.id)}')" class="px-2.5 py-1 rounded-lg btn-primary text-[11px] font-bold shadow">＋ 再約一次</button>
          </div>
          ${upcomingBookings.length === 0
            ? `<div class="text-[#8b7365] py-1.5">目前沒有尚未到來／已報到／待審核的預約</div>`
            : upcomingBookings.map(b => {
                const canSettle = b.status === "尚未到來" || b.status === "已報到";
                const stCls = b.status === "待審核" ? "bg-amber-100 text-amber-800" : b.status === "已報到" ? "bg-sky-100 text-sky-800" : "bg-[#f1e7dd] text-[#6a4f3f]";
                return `
                  <div class="p-2.5 rounded-xl bg-white border border-[#efe3d6] flex flex-wrap items-center justify-between gap-2">
                    <div class="min-w-0">
                      <div class="font-extrabold text-[#33241d]">${esc(b.date)} ${esc(b.startTime)}${b.endTime ? `–${esc(b.endTime)}` : ""}</div>
                      <div class="text-[11px] text-[#6a4f3f] mt-0.5 leading-snug">${esc(b.service || "")}</div>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                      <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${stCls}">${esc(b.status)}</span>
                      ${canSettle ? `<button type="button" onclick="closeCustomerDetailModal(); openSettleModal('${escJs(b.id)}')" class="px-2.5 py-1 rounded-lg btn-primary text-[11px] font-bold">結算</button>` : ""}
                      <button type="button" onclick="closeCustomerDetailModal(); openBookingModalById('${escJs(b.id)}')" class="px-2.5 py-1 rounded-lg bg-white border border-[#decbb9] text-[#5c4638] text-[11px] font-bold">編輯</button>
                    </div>
                  </div>`;
              }).join("")
          }
        </div>

        <!-- 套票堂數追蹤區塊 -->
        <div class="mt-4 p-3.5 rounded-2xl bg-[#f7f5fc] border border-indigo-200 space-y-2 text-xs">
          <div class="flex items-center justify-between">
            <span class="font-extrabold text-indigo-950">🎫 套票／堂數餘額追蹤（${custPkgs.length} 筆）</span>
            <button type="button" onclick="openPackageModal('${escJs(cust.id)}', '${escJs(cust.name)}')" class="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-bold">+ 新增套票</button>
          </div>
          ${custPkgs.length === 0
            ? `<div class="text-[11px] text-[#7c6557]">此會員目前尚無套票紀錄（結算選擇「三堂套票」時可自動扣 1 堂）</div>`
            : `<div class="space-y-1.5">${custPkgs.slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).map(p => {
                const rem = safeNumber(p.remainingSessions, 0);
                const tot = safeNumber(p.totalSessions, 3);
                const expired = !!(rem > 0 && p.expiresDate && String(p.expiresDate) < formatTodayStr());
                const pkgStatus = rem <= 0 ? "已用完" : expired ? "已逾期" : "可使用";
                const actualCollected = packageActualCollectedA(p);
                return `
                  <div class="member-package-row">
                    <div class="member-package-main">
                      <div class="flex items-center gap-1.5 flex-wrap"><span class="font-extrabold text-[#33241d]">${esc(p.name)}</span><span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${pkgStatus === "可使用" ? "bg-emerald-100 text-emerald-800" : pkgStatus === "已逾期" ? "bg-amber-100 text-amber-800" : "bg-stone-200 text-stone-600"}">${pkgStatus}</span></div>
                      <div class="text-[11px] text-[#6d5648]">
                        已用 ${safeNumber(p.usedSessions, 0)} 堂 · 售價 $${safeNumber(p.price, 0).toLocaleString()}${actualCollected === null ? " · 實際收款待核實" : actualCollected > 0 ? ` · 付款額 $${actualCollected.toLocaleString()}` : " · 尚無實收紀錄"}
                        ${p.expiresDate ? ` · 到期日：${esc(p.expiresDate)}` : ""}
                        ${p.note ? ` · ${esc(p.note)}` : ""}
                      </div>
                    </div>
                    <div class="member-package-actions">
                      <span class="px-2.5 py-1 rounded-full text-[11px] font-extrabold ${pkgStatus === "可使用" ? "bg-indigo-100 text-indigo-800" : pkgStatus === "已逾期" ? "bg-amber-100 text-amber-800" : "bg-stone-200 text-stone-600"}">
                        剩 ${rem} / ${tot} 堂
                      </span>
                      ${pkgStatus === "可使用" ? `
                        <button type="button" onclick="handleUsePackageSessionDirect('${escJs(p.id)}', '${escJs(cust.id)}')" class="px-2 py-1 rounded-lg bg-indigo-50 text-indigo-800 border border-indigo-200 text-[11px] font-bold">
                          -1 堂
                        </button>
                      ` : ""}
                      <button type="button" onclick="openPackageModal('${escJs(cust.id)}', '${escJs(cust.name)}', '${escJs(p.id)}')" class="px-2 py-1 rounded-lg bg-white border border-indigo-200 text-indigo-800 text-[11px] font-bold">編輯</button>
                      <button type="button" onclick="handleDeletePackage('${escJs(p.id)}', '${escJs(cust.id)}')" class="text-rose-600 text-[11px] underline ml-1">刪除</button>
                    </div>
                  </div>
                `;
              }).join("")}</div>`
          }
        </div>

        <div class="mt-4 p-3.5 rounded-2xl bg-[#f8f6ff] border border-indigo-100 space-y-3 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span class="font-extrabold text-[#33241d]">🏷️ 內部標籤</span>
              <span class="text-[10px] text-[#8b7365] ml-1">僅店家可見 · 點選套用或移除</span>
            </div>
            <button type="button" onclick="closeCustomerDetailModal(); switchAdminTab('management'); switchManagementSubTab('tags');"
              class="text-[10px] font-bold text-indigo-700 underline hover:text-indigo-900">管理標籤庫</button>
          </div>

          <div>
            <div class="text-[10px] font-extrabold text-indigo-900 mb-1.5">已套用</div>
            <div class="flex flex-wrap gap-1.5 min-h-[28px]">
              ${(() => {
                const cur = parseCustomerTags(cust.tags);
                if (!cur.length) return `<span class="text-[11px] text-[#9b8879]">尚未設定標籤</span>`;
                return cur.map(t => `
                  <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white border border-indigo-200 text-[11px] font-extrabold text-indigo-900">
                    #${esc(t)}
                    <button type="button" onclick="removeCustomerDetailTag('${escJs(cust.id)}', '${escJs(t)}')" class="text-rose-500 hover:text-rose-700 leading-none" title="從本會員移除">✕</button>
                  </span>`).join("");
              })()}
            </div>
          </div>

          <div>
            <div class="text-[10px] font-extrabold text-indigo-900 mb-1.5">從標籤庫快速套用</div>
            <div class="flex flex-wrap gap-1.5">
              ${(() => {
                const cur = new Set(parseCustomerTags(cust.tags));
                const pool = (state.tagCatalog && state.tagCatalog.length)
                  ? state.tagCatalog.slice()
                  : getAllUsedCustomerTags();
                const unused = pool.filter(t => t && !cur.has(t));
                if (!pool.length) return `<span class="text-[10px] text-[#9b8879]">標籤庫是空的，請先至「管理 → 標籤庫」新增</span>`;
                if (!unused.length) return `<span class="text-[10px] text-[#9b8879]">標籤庫項目皆已套用</span>`;
                return unused.map(t => `
                  <button type="button" onclick="addCustomerDetailTag('${escJs(cust.id)}', '${escJs(t)}')"
                    class="px-2.5 py-1 rounded-full bg-white border border-dashed border-indigo-300 text-[10px] font-bold text-indigo-800 hover:bg-indigo-50">
                    ＋ ${esc(t)}
                  </button>`).join("");
              })()}
            </div>
            <div class="flex gap-1.5 mt-2.5">
              <input type="text" id="detailTagCustomInput" maxlength="20" placeholder="自訂標籤並套用到此會員"
                class="flex-1 px-3 py-2 rounded-xl border border-indigo-200 bg-white text-xs"
                onkeydown="if(event.key==='Enter'){event.preventDefault();addCustomerDetailTagFromInput('${escJs(cust.id)}');}" />
              <button type="button" onclick="addCustomerDetailTagFromInput('${escJs(cust.id)}')"
                class="px-3 py-2 rounded-xl bg-indigo-600 text-white text-[11px] font-extrabold shrink-0 hover:bg-indigo-700">套用</button>
            </div>
            <p class="text-[10px] text-[#9b8577] mt-1.5">自訂標籤會同時加入標籤庫，之後可在其他會員重複使用。</p>
          </div>
        </div>


        <div class="mt-4 p-3.5 rounded-2xl bg-[#fcf9f5] border border-[#efe3d6] space-y-2.5 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-bold text-sm text-[#3a2a22]">📋 顧客諮詢表與同意書紀錄</span>
            ${cons ? `
              <div class="flex items-center gap-2">
                <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${cons.hiddenFromCustomer ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}">
                  ${cons.hiddenFromCustomer ? "客戶端已隱藏" : "客戶端可見"}
                </span>
                <button type="button" onclick="handleToggleConsultationVisibility('${escJs(cust.id)}', ${!cons.hiddenFromCustomer})" class="px-2.5 py-1 rounded-lg bg-white border border-[#decbb9] font-bold text-[#6a4f3f]">
                  ${cons.hiddenFromCustomer ? "恢復客戶端顯示" : "從客戶端隱藏"}
                </button>
              </div>
            ` : `<span class="text-[#8b7365]">客戶尚未填寫諮詢表</span>`}
          </div>

          ${cons ? `
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[#4a382f] bg-white p-3 rounded-xl border border-[#f1e7dc]">
              ${renderConsultationAnswersHtml(cons)}
              <div><strong>最後更新：</strong>${esc(cons.updatedAt)}（修改 ${Math.max(0, safeNumber(cons.editCount, 1) - 1)} 次）</div>
            </div>
            <div id="cd_signaturePreviewBox" class="pt-1">
              ${cons.signatureDataUrl
                ? `<img src="${cons.signatureDataUrl}" alt="簽名" class="max-h-24 rounded-lg border border-[#decbb9] bg-white p-1" />`
                : cons.hasSignature
                  ? `<button type="button" onclick="loadSignatureOnDemand('${escJs(cust.id)}')" class="px-3 py-1.5 rounded-xl bg-white border border-[#decbb9] text-[#6a4f3f] font-bold hover:bg-[#f5eee7]">✍️ 點擊檢視客戶親筆簽名檔</button>`
                  : `<span class="text-[11px] text-[#8b7365]">無簽名圖檔</span>`
              }
            </div>
          ` : ""}

          ${logs.length > 0 ? `
            <div class="pt-1">
              <div class="font-bold text-[#6a4f3f] mb-1">🕒 客戶端修改歷程紀錄（共 ${logs.length} 筆）</div>
              <div class="space-y-1 max-h-36 overflow-y-auto">
                ${logs.map(lg => `
                  <div class="p-2 rounded-lg bg-white border border-[#efe5da] text-[11px]">
                    <span class="font-bold text-[#8c5e43]">[${esc(lg.actionType)}]</span>
                    <span class="text-[#8b7365]">${esc(lg.editedAt)}</span>
                    <div class="text-[#3a2a22] mt-0.5">${esc(lg.summary)}</div>
                  </div>
                `).join("")}
              </div>
            </div>
          ` : ""}
        </div>

        </div>

        <div id="cdRecordsSection" class="mt-4 pt-3 border-t border-[#f1e8df]">
          <div id="cdLegacySubTabs" class="flex gap-1.5 mb-2.5 overflow-x-auto pb-0.5 -mx-1 px-1">
            <button type="button" onclick="switchCustDetailSubTab('coupons')" id="cdSubTabCoupons" class="py-2 px-3 rounded-xl text-[11px] font-extrabold tab-active whitespace-nowrap shrink-0">🎟️ 優惠券（${custCoupons.length}）</button>
            <button type="button" onclick="switchCustDetailSubTab('history')" id="cdSubTabHistory" class="py-2 px-3 rounded-xl text-[11px] font-extrabold tab-inactive whitespace-nowrap shrink-0">📅 歷史（${custBookings.length}）</button>
            <button type="button" onclick="switchCustDetailSubTab('tx')" id="cdSubTabTx" class="py-2 px-3 rounded-xl text-[11px] font-extrabold tab-inactive whitespace-nowrap shrink-0">💳 儲值（${custTx.length}）</button>
          </div>

          <div id="cdPanelCoupons" class="space-y-2 text-xs">
            ${custCoupons.length === 0 ? `<div class="empty-state">尚無優惠券</div>` : custCoupons.map(cp => `
              <div class="p-2.5 rounded-xl bg-[#fcfaf8] border border-[#eee3d8] flex items-center justify-between">
                <div>
                  <span class="font-bold">${esc(cp.title)}</span>（折 $${safeNumber(cp.discountAmount, 0)}）
                  <span class="text-[#8b7365] ml-1">到期：${esc(cp.expiresDate)}</span>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${cp.status === "可使用" ? "bg-emerald-100 text-emerald-800" : "bg-stone-200 text-stone-700"}">${esc(cp.status)}</span>
              </div>
            `).join("")}
            <div class="mt-3 pt-3 border-t border-[#efe5da]">
              <div class="mb-2 text-[11px] font-extrabold text-indigo-900">🎫 套票／堂數（${custPkgs.length}）</div>
              ${custPkgs.length ? custPkgs.map(p=>{const rem=safeNumber(p.remainingSessions,0);const expired=!!(rem>0&&p.expiresDate&&String(p.expiresDate)<formatTodayStr());const st=rem<=0?"已用完":expired?"已逾期":"可使用";return `<div class="flex items-center justify-between gap-2 rounded-xl bg-indigo-50/70 border border-indigo-100 px-3 py-2 mb-1.5"><span class="min-w-0"><strong class="text-[#33241d]">${esc(p.name)}</strong><span class="ml-1 text-[10px] text-indigo-800">剩 ${rem}/${safeNumber(p.totalSessions,3)} 堂 · ${st}</span></span><span class="text-[10px] text-[#7c6557] shrink-0">${p.expiresDate?`到期 ${esc(p.expiresDate)}`:"無期限"}</span></div>`;}).join("") : `<div class="text-[11px] text-[#8b7365]">尚無套票紀錄</div>`}
            </div>
          </div>

          <div id="cdPanelHistory" class="space-y-2 text-xs hidden">
            ${custBookings.length === 0 ? `<div class="empty-state">尚無預約紀錄</div>` : custBookings.map(b => `
              <article class="member-record-card">
                <div class="member-record-head">
                  <strong class="member-record-title">${esc(b.date)} ${esc(b.startTime)}${b.endTime ? `–${esc(b.endTime)}` : ""}</strong>
                  <span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#f1e7dd] text-[#6a4f3f]">${esc(customerStatusLabel(b.status))}</span>
                </div>
                <div class="mt-1 text-[11px] text-[#4a382f] leading-snug break-words">${esc(b.service || "預約服務")}</div>
                <div class="member-record-meta"><span>預約金額 <strong class="text-[#8c5e43]">$${safeNumber(b.finalPrice, 0).toLocaleString()}</strong></span><span>付款方式 ${esc(b.payMethod || "未記錄")}</span></div>
              </article>
            `).join("")}
          </div>

          <div id="cdPanelTx" class="space-y-2 text-xs hidden">
            ${custTx.length === 0 ? `<div class="empty-state">尚無儲值異動</div>` : custTx.map(t => `
              <article class="member-ledger-item">
                <div class="member-ledger-main">
                  <div class="member-ledger-title"><span class="member-tx-type ${memberTransactionTone(t.type)}">${esc(t.type === "套票售出" ? "套票" : t.type || "儲值異動")}</span></div>
                  <div class="member-ledger-note">${esc(t.time || "時間未記錄")}${t.note ? ` · ${esc(t.note)}` : ""}</div>
                </div>
                <div class="member-ledger-delta ${safeNumber(t.pointsChange, 0) >= 0 ? "text-emerald-700" : "text-[#b42318]"}">${safeNumber(t.pointsChange, 0) >= 0 ? "+" : "−"}$${Math.abs(safeNumber(t.pointsChange, 0)).toLocaleString()}</div>
                <div class="member-ledger-balance">異動後餘額 <strong class="text-[#33241d]">$${safeNumber(t.balanceAfter, 0).toLocaleString()}</strong></div>
              </article>
            `).join("")}
          </div>
        </div>

        <div class="mt-4 p-3.5 rounded-2xl bg-[#f7f9f8] border border-[#dce7e2] space-y-2 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="font-bold text-[#2b4438]">🔗 LINE 帳號綁定與換機重綁管理</div>
              <div class="text-[11px] text-[#5c7267] mt-0.5">
                目前狀態：${cust.lineUserId || lineClean
                  ? `<span class="text-emerald-700 font-bold">已綁定（${esc(lineClean || cust.lineUserId)}）</span>`
                  : `<span class="text-amber-700 font-bold">尚未綁定 LINE</span>`}
              </div>
            </div>
            <div class="flex flex-wrap gap-1.5">
              ${cust.lineUserId ? `
                <button type="button" onclick="copyText(buildCustomerRebindLink('${escJs(cust.id)}', false), '已複製會員一般連結（僅原綁定 LINE 可開啟）')" class="px-2.5 py-1 rounded-lg bg-white border border-[#c5d6ce] text-[#2b4438] font-bold">複製一般連結</button>
              ` : `<span class="px-2.5 py-1 rounded-lg bg-white border border-amber-200 text-amber-700 font-bold">尚未綁定，請先產生首次綁定連結</span>`}
              ${cust.lineUserId ? `
                <button type="button" onclick="createAndCopyCustomerLink('${escJs(cust.id)}', 'rebind')" class="px-2.5 py-1 rounded-lg bg-emerald-700 text-white font-bold">產生換機重綁連結</button>
              ` : `
                <button type="button" onclick="createAndCopyCustomerLink('${escJs(cust.id)}', 'bind')" class="px-2.5 py-1 rounded-lg bg-emerald-700 text-white font-bold">產生首次綁定連結</button>
              `}
              <button type="button" onclick="openCustomerPersonalPreview('${escJs(cust.id)}')" class="px-2.5 py-1 rounded-lg bg-[#6b5143] text-white font-bold">預覽會員畫面</button>
              ${cust.lineUserId ? `
                <button type="button" onclick="handleAdminUnbindLine('${escJs(cust.id)}')" class="px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 font-bold">
                  解除舊綁定
                </button>
              ` : ""}
            </div>
          </div>
          <p class="text-[11px] text-[#687d73]">
            💡 一般連結僅供已綁定的 LINE 帳號使用；首次綁定／換機連結為一次性憑證，24 小時有效。換機成功後會保留原會員儲值與紀錄。
          </p>
        </div>

          <div class="danger-zone">
            <div class="text-xs font-extrabold text-rose-900">危險操作</div>
            <p class="mt-1 text-[11px] leading-relaxed text-rose-700">刪除會員後無法直接復原；若仍有餘額、套票、進行中預約或可用優惠券，系統會拒絕刪除。</p>
            <button type="button" onclick="handleDeleteCustomer('${escJs(cust.id)}')" class="mt-3 w-full sm:w-auto px-4 py-2.5 rounded-xl text-xs font-extrabold text-rose-700 bg-white border border-rose-300 hover:bg-rose-50">刪除會員資料</button>
          </div>

          <div class="mt-5 pt-4 border-t border-[#f0e5da] flex flex-col sm:flex-row gap-2 sm:justify-end">
            <button type="button" onclick="${closeAction}" class="w-full sm:w-auto px-5 py-3 rounded-2xl text-sm font-extrabold bg-[#2f2622] text-white shadow">
              關閉
            </button>
          </div>
        </div>

      `;

      content.dataset.customerId = String(cust.id);
      if (inlineMode) {
        pane.classList.remove("hidden");
        if (emptyState) emptyState.classList.add("hidden");
        if (modal) modal.classList.add("hidden");
      } else {
        modal.classList.remove("hidden");
      }
      // 每次切換會員或詳情分頁均從內容頂端開始。
      const bodyEl = content.querySelector("#customerDetailBody");
      if (bodyEl) bodyEl.scrollTop = 0;
    }

    let adminPreviewPreviousState = null;

    async function openCustomerPersonalPreview(customerId) {
      const cust = (state.customers || []).find(c => String(c.id) === String(customerId));
      if (!cust) { showToast("找不到會員資料", true); return; }
      if (adminPreviewPreviousState) closeCustomerPersonalPreview();

      try {
        setLoading(true, "載入會員實際可見畫面...");
        // 由已驗證管理員權限的後端依會員編號讀取完整會員端資料，不使用前端快照拼湊。
        const portalData = await apiPost({
          action: "getCustomerPortalPreviewDataAdmin",
          password: state.adminPassword,
          customerId: cust.id
        });
        if (!portalData || !portalData.customer || String(portalData.customer.id) !== String(cust.id)) {
          throw new Error("無法載入此會員的預覽資料");
        }

        adminPreviewPreviousState = {
          portalData: state.portalData,
          portalLineUserId: state.portalLineUserId,
          portalLineDisplayName: state.portalLineDisplayName,
          isEditingConsultation: state.isEditingConsultation,
          custShowAllActiveBookings: state.custShowAllActiveBookings,
          custShowAllPastBookings: state.custShowAllPastBookings,
          portalOnboardingRequired: state.portalOnboardingRequired,
          portalCid: state.portalCid,
          qAnswers: Object.assign({}, state.qAnswers || {})
        };

        // 正式會員頁面與店家預覽共用同一份後端資料結構、同一個 renderCustomerPortalView()。
        state.portalData = portalData;
        state.portalLineUserId = portalData.customer.lineUserId || "";
        state.portalLineDisplayName = portalData.customer.lineDisplayName || "";
        state.isEditingConsultation = false;
        state.portalOnboardingRequired = !!portalData.onboardingRequired;
        state.portalCid = cust.id;
        state.custShowAllActiveBookings = false;
        state.custShowAllPastBookings = false;

        document.getElementById("adminView")?.classList.add("hidden");
      try { document.getElementById("adminMainNavWrap")?.classList.add("hidden"); } catch (_) {}
        document.getElementById("adminHeaderActions")?.classList.add("hidden");
        document.getElementById("adminLoginPage")?.classList.add("hidden");
        const customerView = document.getElementById("customerView");
        customerView.classList.remove("hidden");
        document.body.classList.add("admin-preview");

        const banner = document.createElement("div");
        banner.id = "adminCustomerPreviewBanner";
        banner.className = "sticky top-0 z-[90] -mx-3 px-4 py-3 mb-4 bg-[#2b4438] text-white shadow-lg flex items-center justify-between gap-3";
        const previewHint = portalData.onboardingRequired
          ? "會員尚未完成首次使用流程；此處顯示會員實際會看到的首次使用畫面"
          : "唯讀預覽，不會修改會員資料";
        banner.innerHTML = `<div><div class="font-extrabold text-sm">店家預覽模式</div><div class="text-[11px] opacity-85">目前查看：${esc(cust.nickname || cust.name || "會員")}｜${previewHint}</div></div><button type="button" id="adminPreviewExitBtn" class="shrink-0 px-3 py-2 rounded-xl bg-white text-[#2b4438] text-xs font-extrabold">返回店家後台</button>`;
        customerView.insertBefore(banner, customerView.firstChild);
        document.getElementById("adminPreviewExitBtn").addEventListener("click", closeCustomerPersonalPreview);

        renderCustomerPortalView();
        switchCustomerTab("notice");
        showToast("已切換至會員實際畫面預覽");
      } catch (err) {
        if (adminPreviewPreviousState) closeCustomerPersonalPreview();
        showToast(err.message || "會員預覽載入失敗", true);
      } finally {
        setLoading(false);
      }
    }

    function closeCustomerPersonalPreview() {
      if (!adminPreviewPreviousState) return;
      document.body.classList.remove("admin-preview");
      document.getElementById("adminCustomerPreviewBanner")?.remove();
      document.getElementById("customerView")?.classList.add("hidden");
      document.getElementById("adminView")?.classList.remove("hidden");
      try { document.getElementById("adminMainNavWrap")?.classList.remove("hidden"); } catch (_) {}
      document.getElementById("adminHeaderActions")?.classList.remove("hidden");
      state.portalData = adminPreviewPreviousState.portalData;
      state.portalLineUserId = adminPreviewPreviousState.portalLineUserId;
      state.portalLineDisplayName = adminPreviewPreviousState.portalLineDisplayName;
      state.isEditingConsultation = adminPreviewPreviousState.isEditingConsultation;
      state.custShowAllActiveBookings = adminPreviewPreviousState.custShowAllActiveBookings;
      state.custShowAllPastBookings = adminPreviewPreviousState.custShowAllPastBookings;
      state.portalOnboardingRequired = adminPreviewPreviousState.portalOnboardingRequired;
      state.portalCid = adminPreviewPreviousState.portalCid;
      state.qAnswers = adminPreviewPreviousState.qAnswers;
      adminPreviewPreviousState = null;
    }

    function closeCustomerDetailModal() {
      document.getElementById("customerDetailModal").classList.add("hidden");
    }

    function switchCustomerDetailMainTab(which) {
      const overview = document.getElementById("cdOverviewContent");
      const records = document.getElementById("cdRecordsSection");
      const isOverview = which === "overview";
      if (overview) overview.classList.toggle("hidden", !isOverview);
      if (records) records.classList.toggle("hidden", isOverview);
      document.querySelectorAll("[data-detail-tab]").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.detailTab === which);
      });
      if (!isOverview) switchCustDetailSubTab(which);
      const body = document.getElementById("customerDetailBody");
      if (body) body.scrollTop = 0;
    }

    function switchCustDetailSubTab(which) {
      const map = {
        coupons: ["cdPanelCoupons", "cdSubTabCoupons"],
        history: ["cdPanelHistory", "cdSubTabHistory"],
        tx: ["cdPanelTx", "cdSubTabTx"]
      };
      Object.keys(map).forEach(k => {
        const [panelId, btnId] = map[k];
        const panel = document.getElementById(panelId);
        const btn = document.getElementById(btnId);
        const on = k === which;
        if (panel) panel.classList.toggle("hidden", !on);
        if (btn) btn.className = `py-2 rounded-xl text-[11px] font-extrabold ${on ? "tab-active" : "tab-inactive"}`;
      });
    }

    async function handleAdminUnbindLine(customerId) {
      if (!confirm("確定要解除此會員目前的 LINE 綁定嗎？解除後顧客用新 LINE 開啟專屬連結即可重新綁定。")) return;
      try {
        setLoading(true, "解除舊 LINE 綁定中...");
        const snap = await apiPost({
          action: "resetCustomerLineBindingAdmin",
          password: state.adminPassword,
          customerId,
          newLineUserId: "",
          newLineDisplayName: ""
        });
        applyAdminSnapshot(snap);
        refreshCustomerDetail_(customerId, false);
        showToast("已解除舊 LINE 綁定");
      } catch (err) {
        showToast(err.message || "解除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    async function handleToggleConsultationVisibility(customerId, hidden) {
      try {
        setLoading(true, "更新顯示設定中...");
        const snap = await apiPost({
          action: "toggleConsultationVisibilityAdmin",
          password: state.adminPassword,
          customerId,
          hidden
        });
        applyAdminSnapshot(snap);
        refreshCustomerDetail_(customerId, false);
        showToast(hidden ? "已設定在客戶端隱藏諮詢表" : "已恢復在客戶端顯示諮詢表");
      } catch (err) {
        showToast(err.message || "設定失敗", true);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== 儲值／退儲值／轉移彈窗 ==================== */
    async function openTopUpModal(customerId, mode = "topup") {
      if (!await requireAdminFirestoreData_(["customers"], "載入會員資料...")) return;
      const cust = state.customers.find(c => String(c.id) === String(customerId));
      if (!cust) return;
      const box = document.getElementById("topUpModalContent");
      const otherCustomers = state.customers.filter(c => String(c.id) !== String(cust.id));

      if (mode === "topup") {
        box.innerHTML = `
          <div class="topup-hero"><div class="flex items-start justify-between gap-3"><div><div class="text-[10px] font-extrabold tracking-[.15em] text-white/70">MEMBER WALLET</div><h3 class="text-lg font-extrabold mt-1">💰 幫客人儲值</h3><p class="text-xs text-white/80 mt-0.5">${esc(cust.name)} · 儲值入帳</p></div><button onclick="closeTopUpModal()" class="w-9 h-9 rounded-full bg-white/15 text-white font-bold" aria-label="關閉">✕</button></div><div class="topup-balance mt-3 flex items-center justify-between gap-2"><span class="text-[11px] text-white/80">目前儲值餘額</span><strong class="text-xl tabular-nums">$${safeNumber(cust.balance, 0).toLocaleString()}</strong></div></div>
          <form onsubmit="submitTopUpForm(event, '${escJs(cust.id)}')" class="topup-form-body space-y-3 text-xs">
            <input type="hidden" id="tu_operationId" value="${esc(newClientOperationId("TOPUP"))}" />
            <div class="topup-field">
              <label class="block font-bold mb-1">實際收款方式 *</label>
              <select id="tu_paymentMethod" required class="w-full px-3 py-2 rounded-xl border border-[#decbb9] bg-white"><option value="現金">現金</option><option value="轉帳">轉帳</option></select>
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">實收現金／轉帳金額 ($)*</label>
              <input type="number" id="tu_cashPaid" required min="0" value="0" inputmode="decimal" class="money-input w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">贈送儲值紅利點數 ($)</label>
              <input type="number" id="tu_bonusPoints" min="0" value="0" inputmode="decimal" class="money-input w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">備註</label>
              <input type="text" id="tu_note" placeholder="例如：儲值3000送300" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="flex justify-end gap-2 pt-3 mt-1 border-t border-[#eee2d8]">
              <button type="button" onclick="closeTopUpModal()" class="px-3.5 py-2 rounded-xl bg-[#f3ece5] font-bold">取消</button>
              <button type="submit" id="tu_submitBtn" class="px-4 py-2 rounded-xl font-bold btn-primary">確認儲值入帳</button>
            </div>
          </form>
        `;
      } else if (mode === "refund") {
        box.innerHTML = `
          <div class="topup-hero"><div class="flex items-start justify-between gap-3"><div><div class="text-[10px] font-extrabold tracking-[.15em] text-white/70">WALLET REFUND</div><h3 class="text-lg font-extrabold mt-1">↩️ 退回儲值金</h3><p class="text-xs text-white/80 mt-0.5">${esc(cust.name)} · 退款與餘額回沖</p></div><button onclick="closeTopUpModal()" class="w-9 h-9 rounded-full bg-white/15 text-white font-bold" aria-label="關閉">✕</button></div><div class="topup-balance mt-3 flex items-center justify-between gap-2"><span class="text-[11px] text-white/80">目前可退餘額</span><strong class="text-xl tabular-nums">$${safeNumber(cust.balance, 0).toLocaleString()}</strong></div></div>
          <form onsubmit="submitRefundTopUpForm(event, '${escJs(cust.id)}')" class="topup-form-body space-y-3 text-xs">
            <input type="hidden" id="rf_operationId" value="${esc(newClientOperationId("REFUND"))}" />
            <div class="topup-field">
              <label class="block font-bold mb-1">扣除儲值點數 ($)*</label>
              <input type="number" id="rf_points" required min="1" max="${safeNumber(cust.balance, 0)}" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">實際退還現金 ($)*</label>
              <input type="number" id="rf_cash" required min="0" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">實際退款方式（現金退款大於 $0 時必選）</label>
              <select id="rf_paymentMethod" class="w-full px-3 py-2 rounded-xl border border-[#decbb9] bg-white"><option value="現金">現金</option><option value="轉帳">轉帳</option></select>
            </div>
            <div class="rounded-xl bg-amber-50 border border-amber-200 p-2 text-[10px] text-amber-900">現金退款上限依歷史儲值實收／點數比例計算，避免把贈點當作現金退還。退款以負向現金流記錄，不要再手動新增同一筆退款支出。</div>
            <div class="topup-field">
              <label class="block font-bold mb-1">退款原因備註</label>
              <input type="text" id="rf_note" placeholder="例如：搬家申請退儲值" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="flex justify-end gap-2 pt-3 mt-1 border-t border-[#eee2d8]">
              <button type="button" onclick="closeTopUpModal()" class="px-3.5 py-2 rounded-xl bg-[#f3ece5] font-bold">取消</button>
              <button type="submit" id="rf_submitBtn" class="px-4 py-2 rounded-xl font-bold btn-primary">確認退儲值</button>
            </div>
          </form>
        `;
      } else {
        box.innerHTML = `
          <div class="topup-hero"><div class="flex items-start justify-between gap-3"><div><div class="text-[10px] font-extrabold tracking-[.15em] text-white/70">WALLET TRANSFER</div><h3 class="text-lg font-extrabold mt-1">🔁 轉移儲值金</h3><p class="text-xs text-white/80 mt-0.5">從 ${esc(cust.name)} 轉出</p></div><button onclick="closeTopUpModal()" class="w-9 h-9 rounded-full bg-white/15 text-white font-bold" aria-label="關閉">✕</button></div><div class="topup-balance mt-3 flex items-center justify-between gap-2"><span class="text-[11px] text-white/80">轉出方目前餘額</span><strong class="text-xl tabular-nums">$${safeNumber(cust.balance, 0).toLocaleString()}</strong></div></div>
          <form onsubmit="submitTransferForm(event, '${escJs(cust.id)}')" class="topup-form-body space-y-3 text-xs">
            <div class="topup-field">
              <label class="block font-bold mb-1">接收儲值金的會員 *</label>
              <select id="tr_toCustomerId" required class="w-full px-3 py-2 rounded-xl border border-[#decbb9] bg-white">
                ${otherCustomers.map(o => `<option value="${esc(o.id)}">${esc(o.name)}（餘額 $${safeNumber(o.balance, 0)}）</option>`).join("")}
              </select>
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">轉移金額 ($)*</label>
              <input type="number" id="tr_amount" required min="1" max="${safeNumber(cust.balance, 0)}" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="topup-field">
              <label class="block font-bold mb-1">備註</label>
              <input type="text" id="tr_note" placeholder="例如：親友共用轉移" class="w-full px-3 py-2 rounded-xl border border-[#decbb9]" />
            </div>
            <div class="flex justify-end gap-2 pt-3 mt-1 border-t border-[#eee2d8]">
              <button type="button" onclick="closeTopUpModal()" class="px-3.5 py-2 rounded-xl bg-[#f3ece5] font-bold">取消</button>
              <button type="submit" id="tr_submitBtn" class="px-4 py-2 rounded-xl font-bold btn-primary">確認轉移</button>
            </div>
          </form>
        `;
      }
      document.getElementById("topUpModal").classList.remove("hidden");
      setTimeout(() => bindMoneyInputs(document.getElementById("topUpModal")), 0);
    }

    function closeTopUpModal() {
      document.getElementById("topUpModal").classList.add("hidden");
    }

    async function submitTopUpForm(e, customerId) {
      e.preventDefault();
      const btn = document.getElementById("tu_submitBtn");
      try {
        setButtonBusy(btn, true, "入帳中...");
        setLoading(true, "儲值入帳中...");
        const snap = await apiPost({
          action: "addTopUpAdmin",
          password: state.adminPassword,
          payload: {
            customerId,
            operationId: document.getElementById("tu_operationId").value,
            paymentMethod: document.getElementById("tu_paymentMethod").value,
            cashPaid: safeMoney(document.getElementById("tu_cashPaid").value, 0),
            bonusPoints: safeMoney(document.getElementById("tu_bonusPoints").value, 0),
            note: document.getElementById("tu_note").value.trim()
          }
        });
        await applyMutationResult(snap, { customerId });
        closeTopUpModal();
        const financeTab = document.getElementById("tab-finance");
        if (financeTab && !financeTab.classList.contains("hidden") && typeof renderFinanceTab === "function") renderFinanceTab();
        if (typeof renderCustomersTab === "function") renderCustomersTab();
        showToast("儲值入帳成功");
      } catch (err) {
        showToast(err.message || "儲值失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function submitRefundTopUpForm(e, customerId) {
      e.preventDefault();
      const btn = document.getElementById("rf_submitBtn");
      try {
        setButtonBusy(btn, true, "處理中...");
        setLoading(true, "辦理退儲值中...");
        const snap = await apiPost({
          action: "refundTopUpAdmin",
          password: state.adminPassword,
          payload: {
            customerId,
            operationId: document.getElementById("rf_operationId").value,
            paymentMethod: document.getElementById("rf_paymentMethod").value,
            refundPoints: safeMoney(document.getElementById("rf_points").value, 0),
            refundCash: safeMoney(document.getElementById("rf_cash").value, 0),
            note: document.getElementById("rf_note").value.trim()
          }
        });
        await applyMutationResult(snap, { customerId });
        closeTopUpModal();
        showToast("已完成退儲值");
      } catch (err) {
        showToast(err.message || "退儲值失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function submitTransferForm(e, fromCustomerId) {
      e.preventDefault();
      const btn = document.getElementById("tr_submitBtn");
      try {
        setButtonBusy(btn, true, "轉移中...");
        setLoading(true, "轉移儲值金中...");
        const snap = await apiPost({
          action: "transferBalanceAdmin",
          password: state.adminPassword,
          payload: {
            fromCustomerId,
            toCustomerId: document.getElementById("tr_toCustomerId").value,
            amount: safeNumber(document.getElementById("tr_amount").value, 0),
            note: document.getElementById("tr_note").value.trim()
          }
        });
        await applyMutationResult(snap, { customerId: fromCustomerId });
        closeTopUpModal();
        showToast("已完成儲值金轉移");
      } catch (err) {
        showToast(err.message || "轉移失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    /* ==================== 分頁 3：優惠券管理 ==================== */
    function filterCouponsByStat(status) {
      const sel = document.getElementById("couponStatusFilter");
      if (sel) sel.value = status === "all" ? "all" : status;
      renderCouponsTab();
    }

    function toggleCouponRulesPanel() {
      const panel = document.getElementById("couponRulesPanel");
      const label = document.getElementById("couponRulesToggleLabel");
      if (!panel) return;
      const open = panel.classList.contains("hidden");
      panel.classList.toggle("hidden", !open);
      if (label) label.textContent = open ? "收合 ▴" : "展開設定 ▾";
      if (open && typeof renderCouponRulesSection === "function") renderCouponRulesSection();
    }

    function renderCouponsTab() {
      const visibleList = getVisibleCoupons();
      const todayStr = formatTodayStr();
      const soonDate = new Date(); soonDate.setDate(soonDate.getDate()+30);
      const soonStr = `${soonDate.getFullYear()}-${String(soonDate.getMonth()+1).padStart(2,"0")}-${String(soonDate.getDate()).padStart(2,"0")}`;
      const availCount = visibleList.filter(c => c.status === "可使用" && (!c.expiresDate || c.expiresDate >= todayStr)).length;
      const usedCount = visibleList.filter(c => c.status === "已使用").length;
      const expiringCount = visibleList.filter(c => c.status === "可使用" && c.expiresDate && c.expiresDate >= todayStr && c.expiresDate <= soonStr).length;
      const expiredCount = visibleList.filter(c => c.status === "可使用" && c.expiresDate && c.expiresDate < todayStr).length;
      const voidCount = visibleList.filter(c => c.status === "已作廢").length;
      document.getElementById("cpStatAvail").textContent = `${availCount} 張`;
      document.getElementById("cpStatUsed").textContent = `${usedCount} 張`;
      document.getElementById("cpStatTotal").textContent = `${visibleList.length} 張`;
      document.getElementById("cpStatExpiring").textContent = `${expiringCount} 張`;
      document.getElementById("cpStatExpired").textContent = `${expiredCount} 張`;
      document.getElementById("cpStatVoid").textContent = `${voidCount} 張`;

      renderCouponRulesSection();

      const q = (document.getElementById("couponSearchInput").value || "").trim().toLowerCase();
      const stFilter = document.getElementById("couponStatusFilter").value;

      const list = visibleList.filter(cp => {
        const isExpired = cp.status === "可使用" && cp.expiresDate && cp.expiresDate < todayStr;
        const isExpiring = cp.status === "可使用" && cp.expiresDate && cp.expiresDate >= todayStr && cp.expiresDate <= soonStr;
        const effectiveStatus = isExpired ? "已過期" : isExpiring ? "即將到期" : cp.status;
        if (stFilter !== "all" && effectiveStatus !== stFilter) return false;
        if (q && !`${cp.customerName} ${cp.title} ${cp.type}`.toLowerCase().includes(q)) return false;
        return true;
      });

      const container = document.getElementById("couponsListContainer");
      if (list.length === 0) {
        container.innerHTML = `<div class="col-span-full text-center py-8 text-xs text-[#8b7365]">無符合條件的優惠券紀錄</div>`;
        return;
      }

      container.innerHTML = list.map(cp => {
        const isExpired = cp.status === "可使用" && cp.expiresDate && cp.expiresDate < todayStr;
        const isExpiring = cp.status === "可使用" && cp.expiresDate && cp.expiresDate >= todayStr && cp.expiresDate <= soonStr;
        const badgeCls =
          cp.status === "已使用" ? "bg-blue-100 text-blue-800" :
          cp.status === "已作廢" ? "bg-stone-200 text-stone-600" :
          isExpiring ? "bg-amber-100 text-amber-800" :
          isExpired ? "bg-amber-100 text-amber-800" :
          "bg-emerald-100 text-emerald-800";
        const badgeText = isExpired ? "已過期" : isExpiring ? "即將到期" : cp.status;

        return `
          <div class="p-3.5 rounded-2xl bg-[#fcfaf8] border border-[#eee3d8] text-xs space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-bold text-sm text-[#33241d]">${esc(cp.customerName)}</span>
                  <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${badgeCls}">${esc(badgeText)}</span>
                </div>
                <div class="text-[#33241d] mt-1 font-extrabold leading-snug">${esc(cp.title)}</div>
                <div class="text-[12px] text-[#8c5e43] font-bold mt-0.5">折抵 $${safeNumber(cp.discountAmount, 0).toLocaleString()} · ${esc(cp.type)}</div>
              </div>
              <div class="flex gap-1 shrink-0">
                ${cp.status === "可使用" && !isExpired ? `
                  <button type="button" onclick="handleVoidCoupon('${escJs(cp.couponId)}')" class="px-2.5 py-1.5 rounded-lg bg-[#fdf2f2] text-[#b42318] font-bold">作廢</button>
                ` : ""}
                <button type="button" onclick="handleDeleteCoupon('${escJs(cp.couponId)}')" class="px-2.5 py-1.5 rounded-lg bg-stone-100 text-stone-700 font-bold border border-stone-200">刪除</button>
              </div>
            </div>
            <div class="text-[11px] text-[#8b7365] leading-snug border-t border-[#f0e5da] pt-1.5">
              發放 ${esc(cp.issuedDate)} · 到期 ${esc(cp.expiresDate)}
              ${cp.usedAt ? `<br>已於 ${esc(cp.usedAt)} 使用${cp.usedService ? `（${esc(cp.usedService)}）` : ""}` : ""}
            </div>
          </div>
        `;
      }).join("");
    }

    function renderCouponRulesSection() {
      const box = document.getElementById("couponRulesContainer");
      if (!box) return;

      const fixedKeys = ["birthday", "new_customer"];
      const icons = {
        birthday: "🎂",
        new_customer: "✨"
      };
      const titles = {
        birthday: "當月壽星自動生日禮",
        new_customer: "新客首次填諮詢表自動見面禮"
      };

      box.innerHTML = fixedKeys.map(k => {
        const r = state.couponRules[k] || {
          ruleKey: k,
          enabled: true,
          title: k === "birthday" ? "生日禮折 $100" : "新客見面禮折 $100",
          discountAmount: 100,
          validityMonths: k === "birthday" ? 1 : 3
        };
        const lockedCondition = LOCKED_RULE_CONDITIONS[k];

        return `
          <div class="p-4 rounded-2xl bg-[#fcf9f5] border border-[#eadbc9] flex flex-col justify-between gap-2.5 text-xs">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-extrabold text-sm text-[#33241d]">${icons[k]} ${titles[k]}</span>
                <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${r.enabled ? "bg-emerald-100 text-emerald-800" : "bg-stone-200 text-stone-600"}">
                  ${r.enabled ? "自動啟用中" : "已停用"}
                </span>
              </div>
              <div class="text-[#4a382f] font-bold">${esc(r.title)} · 折抵 $${safeNumber(r.discountAmount, 100)} · 效期 ${safeNumber(r.validityMonths, 1)} 個月</div>
              <div class="text-[11px] text-[#7c6557] flex items-center gap-1">
                <span>🔒</span><span>${esc(lockedCondition)}</span>
              </div>
            </div>
            <div class="flex justify-end pt-1">
              <button type="button" onclick="openCouponRuleModal('${k}')" class="px-3 py-1.5 rounded-xl bg-white border border-[#decbb9] text-[#5c4638] font-bold hover:bg-[#f5eee7]">
                ⚙️ 設定金額/期限
              </button>
            </div>
          </div>
        `;
      }).join("");
    }

    function openCouponRuleModal(ruleKey) {
      if (ruleKey !== "birthday" && ruleKey !== "new_customer") return;
      const r = state.couponRules[ruleKey] || {
        ruleKey,
        enabled: true,
        title: ruleKey === "birthday" ? "生日禮折 $100" : "新客見面禮折 $100",
        discountAmount: 100,
        validityMonths: ruleKey === "birthday" ? 1 : 3
      };
      document.getElementById("cr_ruleKey").value = ruleKey;
      document.getElementById("cr_modalTitle").textContent =
        ruleKey === "birthday" ? "🎂 設定當月壽星自動生日禮（金額/期限）" : "✨ 設定新客自動見面禮（金額/期限）";
      document.getElementById("cr_enabled").checked = !!r.enabled;
      document.getElementById("cr_title").value = r.title || "";
      document.getElementById("cr_discountAmount").value = safeNumber(r.discountAmount, 100);
      document.getElementById("cr_validityMonths").value = safeNumber(r.validityMonths, 1);
      document.getElementById("cr_conditionNoteLocked").textContent = LOCKED_RULE_CONDITIONS[ruleKey];
      document.getElementById("couponRuleModal").classList.remove("hidden");
    }

    function closeCouponRuleModal() {
      document.getElementById("couponRuleModal").classList.add("hidden");
    }

    async function handleSaveCouponRule(e) {
      e.preventDefault();
      const ruleKey = document.getElementById("cr_ruleKey").value;
      const payload = {
        ruleKey,
        enabled: document.getElementById("cr_enabled").checked,
        title: document.getElementById("cr_title").value.trim(),
        discountAmount: safeNumber(document.getElementById("cr_discountAmount").value, 100),
        validityMonths: safeNumber(document.getElementById("cr_validityMonths").value, 1),
        conditionNote: LOCKED_RULE_CONDITIONS[ruleKey] || ""
      };
      const btn = document.getElementById("cr_submitBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存金額與期限設定中...");
        const snap = await apiPost({ action: "saveCouponRuleAdmin", password: state.adminPassword, payload });
        applyAdminSnapshot(snap);
        closeCouponRuleModal();
        showToast("已儲存自動發放金額與期限");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function openIssueCouponModal(prefillCustomerId = "", prefillType = "自訂優惠") {
      if (!await requireAdminFirestoreData_(["customers"], "載入會員資料...")) return;
      document.getElementById("ic_targetMode").value = "single";
      document.getElementById("ic_memberSearch").value = "";
      document.getElementById("ic_type").value = prefillType;
      document.getElementById("ic_title").value = "";
      document.getElementById("ic_discountAmount").value = 100;
      document.getElementById("ic_validityMonths").value = 6;
      document.getElementById("ic_note").value = "";
      document.getElementById("ic_allCountBanner").innerHTML = `即將發放給 ${state.customers.length} 位會員 · 預計新增 ${state.customers.length} 張優惠券<br><span class="font-semibold text-[11px]">請再次確認影響範圍；發放後不會自動刪除已送出的優惠券。</span>`;

      filterCouponCustomerSelect(prefillCustomerId);
      toggleCouponTargetMode();
      if (prefillType !== "自訂優惠") {
        applyCouponTypePreset();
      }
      document.getElementById("issueCouponModal").classList.remove("hidden");
      updateIssueCouponPreview();
    }

    function updateIssueCouponPreview() {
      const mode = document.getElementById("ic_targetMode")?.value || "single";
      const sel = document.getElementById("ic_customerId");
      const selected = sel && sel.options[sel.selectedIndex];
      const title = document.getElementById("ic_title")?.value.trim() || "優惠券名稱";
      const amount = Math.max(0, safeNumber(document.getElementById("ic_discountAmount")?.value, 0));
      const months = Math.max(1, Math.min(36, safeNumber(document.getElementById("ic_validityMonths")?.value, 6)));
      const exp = new Date(); exp.setHours(0,0,0,0); exp.setMonth(exp.getMonth() + months);
      const dateText = `${exp.getFullYear()}/${String(exp.getMonth()+1).padStart(2,"0")}/${String(exp.getDate()).padStart(2,"0")}`;
      const target = mode === "all" ? `全體會員 · ${state.customers.length} 位` : (selected?.textContent || "請選擇會員");
      const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
      set("ic_previewTitle", title); set("ic_previewDiscount", `折抵 $${amount.toLocaleString()}`);
      set("ic_previewExpiry", `有效至 ${dateText}`); set("ic_previewTarget", target);
    }

    function closeIssueCouponModal() {
      document.getElementById("issueCouponModal").classList.add("hidden");
    }

    function filterCouponCustomerSelect(keepId = null) {
      const q = (document.getElementById("ic_memberSearch").value || "").trim().toLowerCase();
      const sel = document.getElementById("ic_customerId");
      const currentVal = keepId !== null ? keepId : sel.value;

      const list = state.customers.filter(c => {
        if (!q) return true;
        const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
        return `${c.name} ${lineClean} ${c.nickname} ${c.contact}`.toLowerCase().includes(q);
      });

      sel.innerHTML = list.map(c => {
        const lineClean = sanitizeLineDisplayName(c.lineDisplayName);
        return `<option value="${esc(c.id)}" ${String(c.id) === String(currentVal) ? "selected" : ""}>${esc(c.name)}${lineClean ? `（${esc(lineClean)}）` : ""}${c.contact ? ` · ${esc(c.contact)}` : ""}</option>`;
      }).join("");

      if (q && list.length === 1) {
        sel.value = list[0].id;
      }
      if (sel && !sel._previewBound) { sel._previewBound = true; sel.addEventListener("change", updateIssueCouponPreview); }
      updateIssueCouponPreview();
    }

    function toggleCouponTargetMode() {
      const mode = document.getElementById("ic_targetMode").value;
      const isAll = mode === "all";
      document.getElementById("ic_singleCustomerBox").classList.toggle("hidden", isAll);
      document.getElementById("ic_allCustomerHint").classList.toggle("hidden", !isAll);
      const modePill = document.getElementById("ic_modePill");
      if (modePill) modePill.textContent = isAll ? "全體會員" : "單一會員";
      document.getElementById("ic_submitBtn").textContent = isAll
        ? `確認發放給 ${state.customers.length} 位會員`
        : "確認發放優惠券";
      const banner = document.getElementById("ic_allCountBanner");
      if (banner) banner.innerHTML = `即將發放給 ${state.customers.length} 位會員 · 預計新增 ${state.customers.length} 張優惠券<br><span class="font-semibold text-[11px]">請再次確認影響範圍；發放後不會自動刪除已送出的優惠券。</span>`;
      updateIssueCouponPreview();
    }

    function applyCouponTypePreset() {
      const t = document.getElementById("ic_type").value;
      const titleEl = document.getElementById("ic_title");
      const amtEl = document.getElementById("ic_discountAmount");
      const monEl = document.getElementById("ic_validityMonths");
      if (t === "新客見面禮") { titleEl.value = "新客見面禮折 $100"; amtEl.value = 100; monEl.value = 3; }
      else if (t === "新客介紹") { titleEl.value = "介紹新客專屬回饋折 $100"; amtEl.value = 100; monEl.value = 6; }
      else if (t === "生日優惠") { titleEl.value = "壽星專屬生日禮折 $100"; amtEl.value = 100; monEl.value = 1; }
    }

    async function handleIssueCouponSubmit(e) {
      e.preventDefault();
      const mode = document.getElementById("ic_targetMode").value;
      const payload = {
        customerId: document.getElementById("ic_customerId").value,
        type: document.getElementById("ic_type").value,
        title: document.getElementById("ic_title").value.trim(),
        discountAmount: safeNumber(document.getElementById("ic_discountAmount").value, 0),
        validityMonths: safeNumber(document.getElementById("ic_validityMonths").value, 6),
        note: document.getElementById("ic_note").value.trim()
      };
      if (mode === "all") {
        if (!confirm(`確定要發放「${payload.title}」給全部 ${state.customers.length} 位會員嗎？`)) return;
      } else if (!payload.customerId) {
        return showToast("請先選擇要發放的會員", true);
      }

      const btn = document.getElementById("ic_submitBtn");
      try {
        setButtonBusy(btn, true, "發放中...");
        setLoading(true, "發放優惠券中...");
        const snap = await apiPost({
          action: mode === "all" ? "issueCouponToAllAdmin" : "issueCouponAdmin",
          password: state.adminPassword,
          payload
        });
        await applyMutationResult(snap);
        closeIssueCouponModal();
        showToast(mode === "all" ? `已成功發放優惠券給全體 ${state.customers.length} 位會員！` : "已發放優惠券");
      } catch (err) {
        showToast(err.message || "發放失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleVoidCoupon(couponId) {
      if (!confirm("確定要將此張優惠券作廢嗎？")) return;
      try {
        setLoading(true, "作廢優惠券中...");
        const snap = await apiPost({ action: "voidCouponAdmin", password: state.adminPassword, couponId });
        await applyMutationResult(snap);
        showToast("已作廢該優惠券");
      } catch (err) {
        showToast(err.message || "作廢失敗", true);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== 營運數據 Dashboard ==================== */
    function renderDashboardTab() {
      const a = state.analytics || {};
      const month = a.month || {};
      const year = a.year || {};
      const rows = Array.isArray(year.monthlyBreakdown) ? year.monthlyBreakdown.slice() : [];
      const money = n => "$" + safeNumber(n, 0).toLocaleString();
      const signed = n => `${safeNumber(n,0) < 0 ? "−" : "+"}${money(Math.abs(safeNumber(n,0)))}`;
      const currentYm = month.ym || `${new Date().getFullYear()}-${String(new Date().getMonth()+1).padStart(2,"0")}`;
      const mode = state.dashboardRange || "month";
      const yearNum = Number(currentYm.slice(0,4)), monthNum = Number(currentYm.slice(5,7));
      const monthNumKey = n => `${yearNum}-${String(n).padStart(2,"0")}`;
      let chosen = [];
      if (mode === "month") chosen = rows.filter(r => String(r.ym || "") === currentYm);
      else if (mode === "lastMonth") {
        let y=yearNum, m=monthNum-1; if(m<1){y--;m=12;}
        chosen = rows.filter(r => String(r.ym || "") === `${y}-${String(m).padStart(2,"0")}`);
      } else if (mode === "quarter") {
        const qStart = Math.floor((monthNum-1)/3)*3+1;
        chosen = rows.filter(r => String(r.ym || "") >= monthNumKey(qStart) && String(r.ym || "") <= currentYm);
      } else chosen = rows.filter(r => String(r.ym || "").startsWith(String(year.year || yearNum)) && String(r.ym || "") <= currentYm);
      const sumKey = key => chosen.reduce((n,r)=>n+safeNumber(r[key],0),0);
      const periodIncome = mode === "month" ? safeNumber(month.income,0) : sumKey("income");
      const periodExpense = mode === "month" ? safeNumber(month.expense,0) : sumKey("expense");
      const periodNet = periodIncome-periodExpense;
      const periodVisits = mode === "month" ? safeNumber(month.totalVisits,0) : sumKey("visits");
      const periodService = mode === "month" ? safeNumber(month.serviceRevenue,0) : sumKey("serviceRevenue");
      const periodPackage = mode === "month" ? safeNumber(month.packageSales,0) : sumKey("packageSales");
      const periodTopup = mode === "month" ? safeNumber(month.cashTopUp,0) : sumKey("cashTopUp");
      const periodLabel = { month:"本月", lastMonth:"上月", quarter:"本季至今", year:"今年至今" }[mode] || "本月";
      const label = document.getElementById("dashboardPeriodLabel");
      if (label) label.textContent = `${periodLabel} · ${currentYm} · 年度 ${year.year || currentYm.slice(0,4)} · 資料會隨後台同步更新`;
      const quick = document.getElementById("dashboardQuickPeriods");
      if (quick) quick.innerHTML = [["month","本月"],["lastMonth","上月"],["quarter","本季"],["year","今年"]].map(([k,v])=>`<button type="button" onclick="state.dashboardRange='${k}';renderDashboardTab()" class="dashboard-period-btn ${mode===k?"active":""}" aria-pressed="${mode===k}">${v}</button>`).join("");
      const kpi = document.getElementById("dashboardKpiGrid");
      if (kpi) kpi.innerHTML = [
        [`${periodLabel}現金實收`, money(periodIncome), "bg-[#fff3ef] border-[#efd8d0]", "text-[#956767]"],
        [`${periodLabel}現金淨額`, signed(periodNet), periodNet>=0?"bg-emerald-50 border-emerald-100":"bg-rose-50 border-rose-100", periodNet>=0?"text-emerald-800":"text-rose-800"],
        [`${periodLabel}完成人次`, `${periodVisits.toLocaleString()} 人次`, "bg-[#f7f1ec] border-[#eadfd7]", "text-[#594747]"],
        ["會員儲值餘額", money(a.totalStoredBalance), "bg-[#f8f1ea] border-[#ead9c8]", "text-[#956767]"]
      ].map(x => `<div class="dashboard-kpi glass-card rounded-2xl p-3.5 ${x[2]}"><div class="text-[11px] font-bold text-[#8d7971]">${x[0]}</div><div class="mt-2 text-xl sm:text-2xl font-extrabold tabular-nums ${x[3]}">${x[1]}</div></div>`).join("");
      const insight = document.getElementById("dashboardInsight");
      if (insight) {
        const prev = rows.find(r=>String(r.ym||"")===`${yearNum}-${String(monthNum-1||12).padStart(2,"0")}`);
        const delta = prev && mode === "month" ? safeNumber(month.income,0)-safeNumber(prev.income,0) : null;
        const ratio = safeNumber(month.income,0)>0 ? Math.round(safeNumber(month.cashTopUp,0)/safeNumber(month.income,0)*100) : 0;
        const txt = mode === "month" ? (delta===null ? `本月現金收入 ${money(periodIncome)}、支出 ${money(periodExpense)}，${periodNet>=0?"目前淨額為正":"本月淨額為負，建議檢視支出"}。儲值入帳占現金收入約 ${ratio}%。` : `本月收入較上月${delta>=0?"增加":"減少"} ${money(Math.abs(delta))}；支出 ${money(periodExpense)}，${periodNet>=0?"目前淨額為正":"本月淨額為負，建議檢視支出"}。儲值入帳約占現金收入 ${ratio}%。`) : `${periodLabel}收入 ${money(periodIncome)}、支出 ${money(periodExpense)}、淨額 ${signed(periodNet)}。收入／支出以現金帳務口徑統計，儲值扣抵不視為現金收入。`;
        insight.innerHTML = `<div class="dashboard-insight-mark">✦</div><div><div class="text-[10px] font-extrabold tracking-wide text-[#956767]">資料解讀</div><p class="mt-0.5 text-xs leading-relaxed text-[#594747]">${esc(txt)}</p></div>`;
      }
      const chartRows = rows;
      const max = Math.max(1, ...chartRows.flatMap(r => [safeNumber(r.income,0), safeNumber(r.expense,0)]));
      const chart = document.getElementById("dashboardMonthlyChart");
      const labels = document.getElementById("dashboardMonthLabels");
      if (chart) chart.innerHTML = Array.from({length:12}, (_,i) => {
        const r = chartRows.find(x => String(x.ym || "").endsWith(String(i+1).padStart(2,"0"))) || {};
        const inc = safeNumber(r.income,0), exp = safeNumber(r.expense,0);
        return `<button type="button" title="${esc(r.ym || (year.year+"-"+String(i+1).padStart(2,"0")))}｜收入 ${money(inc)}｜支出 ${money(exp)}" onclick="selectMonthFromYearAnalysis('${escJs(r.ym || "")}')" class="dashboard-bar-group"><span class="dashboard-bar income" style="height:${Math.max(2,inc/max*100)}%"></span><span class="dashboard-bar expense" style="height:${Math.max(2,exp/max*100)}%"></span></button>`;
      }).join("");
      if (labels) labels.innerHTML = Array.from({length:12}, (_,i) => `<span>${i+1}月</span>`).join("");
      const summary = document.getElementById("dashboardSummaryList");
      if (summary) summary.innerHTML = `<div class="dashboard-breakdown-group"><div class="dashboard-breakdown-title">收入與儲值分流</div>${[["服務實收",periodService],["套票收入",periodPackage],["儲值入帳",periodTopup]].map(([k,v])=>`<div class="flex items-center justify-between gap-2 border-b border-[#f0e5da] py-2"><span class="text-[11px] text-[#8d7971]">${k}</span><strong class="text-sm text-[#594747] tabular-nums">${money(v)}</strong></div>`).join("")}<p class="mt-2 text-[10px] leading-relaxed text-[#8d7971]">儲值入帳先列為會員負債／預收款，不等同服務實收；儲值扣抵亦不重複列作現金收入。</p></div><div class="dashboard-breakdown-group"><div class="dashboard-breakdown-title">營運指標</div>${[["支出",periodExpense],["淨額",periodNet],["平均客單",mode==="month"?safeNumber(month.avgOrderValue,0):0]].map(([k,v])=>`<div class="flex items-center justify-between gap-2 border-b border-[#f0e5da] py-2"><span class="text-[11px] text-[#8d7971]">${k}</span><strong class="text-sm ${k==="淨額"&&v<0?"text-rose-700":"text-[#594747]"} tabular-nums">${k==="淨額"?signed(v):money(v)}</strong></div>`).join("")}<div class="flex items-center justify-between gap-2 py-2"><span class="text-[11px] text-[#8d7971]">不重複客戶</span><strong class="text-sm text-[#594747]">${mode==="month"?safeNumber(month.uniqueCustomers,0):chosen.reduce((n,r)=>n+safeNumber(r.uniqueCustomers,0),0)} 位</strong></div></div>`;
      const table = document.getElementById("dashboardMonthlyTable");
      const sortSel=document.getElementById("dashboardMonthlySort");
      const sort=state.dashboardMonthlySort||"date-desc"; if(sortSel) sortSel.value=sort;
      const sorted=rows.slice().sort((x,y)=>{
        const map={"income-desc":(a,b)=>safeNumber(b.income,0)-safeNumber(a.income,0),"expense-desc":(a,b)=>safeNumber(b.expense,0)-safeNumber(a.expense,0),"net-desc":(a,b)=>safeNumber(b.net,0)-safeNumber(a.net,0),"visits-desc":(a,b)=>safeNumber(b.visits,0)-safeNumber(a.visits,0),"date-asc":(a,b)=>String(a.ym||"").localeCompare(String(b.ym||"")),"date-desc":(a,b)=>String(b.ym||"").localeCompare(String(a.ym||""))}; return (map[sort]||map["date-desc"])(x,y);
      });
      if (table) {
        const cardRows=sorted.map(r=>{const n=safeNumber(r.net,0);return `<article class="dashboard-month-card ${n<0?"negative":""}"><div class="flex items-center justify-between gap-2"><strong>${esc(r.monthLabel||r.ym||"—")}</strong><span class="dashboard-month-status ${n<0?"negative":"positive"}">${n<0?"⚠ 淨額為負":"✓ 淨額為正"}</span></div><div class="grid grid-cols-2 gap-x-3 gap-y-1 mt-2 text-[11px]"><span>來客　<b>${safeNumber(r.visits,0)}（${safeNumber(r.uniqueCustomers,0)}客）</b></span><span>服務產值　<b>${money(r.serviceRevenue)}</b></span><span>收入　<b class="text-emerald-800">${signed(r.income)}</b></span><span>支出　<b class="text-rose-800">${signed(-Math.abs(safeNumber(r.expense,0)))}</b></span><span class="col-span-2">淨額　<b class="${n<0?"text-rose-800":"text-emerald-800"}">${signed(n)}</b></span></div></article>`;}).join("");
        const desktop=`<div class="dashboard-desktop-table"><table class="w-full min-w-[620px] text-xs"><thead class="bg-[#f8f1ea] text-[#6f5b53]"><tr><th class="px-3 py-2 text-left">月份</th><th class="px-3 py-2 text-right">來客</th><th class="px-3 py-2 text-right">服務產值</th><th class="px-3 py-2 text-right">收入</th><th class="px-3 py-2 text-right">支出</th><th class="px-3 py-2 text-right">淨額／狀態</th></tr></thead><tbody>${sorted.map(r=>{const n=safeNumber(r.net,0);return `<tr class="border-t border-[#f1e7dc] ${n<0?"dashboard-negative-row":"hover:bg-[#fff8f5]"}"><td class="px-3 py-2 font-extrabold">${esc(r.monthLabel||r.ym||"—")}</td><td class="px-3 py-2 text-right tabular-nums">${safeNumber(r.visits,0)}（${safeNumber(r.uniqueCustomers,0)}客）</td><td class="px-3 py-2 text-right tabular-nums">${money(r.serviceRevenue)}</td><td class="px-3 py-2 text-right font-bold text-emerald-800 tabular-nums">${signed(r.income)}</td><td class="px-3 py-2 text-right text-rose-800 tabular-nums">${signed(-Math.abs(safeNumber(r.expense,0)))}</td><td class="px-3 py-2 text-right font-extrabold ${n<0?"text-rose-800":"text-emerald-800"} tabular-nums">${signed(n)} <span class="text-[9px]">${n<0?"負淨額":"正淨額"}</span></td></tr>`;}).join("")||`<tr><td colspan="6" class="px-3 py-8 text-center text-[#8d7971]">尚無年度統計資料</td></tr>`}</tbody></table></div>`;
        table.innerHTML=`${desktop}<div class="dashboard-mobile-cards">${cardRows||`<div class="empty-state">尚無年度統計資料</div>`}</div>`;
      }
      const ver = document.getElementById("dashboardDataVersion"); if (ver) ver.textContent = state.dataVersion ? `資料版本 ${state.dataVersion}` : "";
    }

    /* ==================== 分頁 4：帳務（月統計 + 年分析 + 來客數） ==================== */
    function populateFinanceYearPicker() {
      const sel = document.getElementById("financeYearPicker");
      if (!sel) return;
      const curYear = new Date().getFullYear();
      const years = new Set([String(curYear), String(curYear - 1), String(curYear + 1)]);
      state.bookings.forEach(b => { if (b.date && b.date.length >= 4) years.add(b.date.slice(0, 4)); });
      state.expenses.forEach(ex => { if (ex.date && ex.date.length >= 4) years.add(ex.date.slice(0, 4)); });
      state.transactions.forEach(t => { if (t.time && t.time.length >= 4) years.add(t.time.slice(0, 4)); });

      const prevSelected = sel.value || String(curYear);
      const sorted = Array.from(years).filter(y => /^\d{4}$/.test(y)).sort((a, b) => b.localeCompare(a));
      sel.innerHTML = sorted.map(y => `<option value="${y}" ${y === prevSelected ? "selected" : ""}>${y} 年</option>`).join("");
    }

    
    function toggleFinancePayBreakdown() {
      state.financePayBreakdownOpen = !state.financePayBreakdownOpen;
      syncFinancePayBreakdownUi();
    }

    function syncFinancePayBreakdownUi() {
      const open = !!state.financePayBreakdownOpen;
      const panel = document.getElementById("finPayBreakdownPanel");
      const label = document.getElementById("finPayToggleLabel");
      const hint = document.getElementById("finPayToggleHint");
      if (panel) panel.classList.toggle("hidden", !open);
      if (label) label.textContent = open ? "收合 ▴" : "詳情 ▾";
      if (hint) hint.textContent = open ? "已展開" : "點此查看";
    }

    function switchFinancePeriodMode(mode) {
      state.financePeriodMode = mode === "year" ? "year" : "month";
      const isYear = state.financePeriodMode === "year";
      document.getElementById("finModeBtn-month").className = `px-3 py-1 rounded-lg transition ${!isYear ? "bg-[#8c5e43] text-white" : "text-[#6a4f3f]"}`;
      document.getElementById("finModeBtn-year").className = `px-3 py-1 rounded-lg transition ${isYear ? "bg-[#8c5e43] text-white" : "text-[#6a4f3f]"}`;
      document.getElementById("finMonthPickerWrap").classList.toggle("hidden", isYear);
      document.getElementById("finYearPickerWrap").classList.toggle("hidden", !isYear);
      document.getElementById("financeYearAnalysisPanel").classList.toggle("hidden", !isYear);
      renderFinanceTab();
    }

    function selectMonthFromYearAnalysis(ym) {
      document.getElementById("financeMonthPicker").value = ym;
      switchFinancePeriodMode("month");
    }

    function getFinanceLedgerFilters(tab) {
      const suffix = { income: "Income", expense: "Expense", topup: "Topup", packages: "Packages", refunds:"Refunds" }[tab] || "Income";
      const read = name => (document.getElementById(`finance${name}${suffix}`)?.value || "").trim();
      const refundRead = name => (document.getElementById(`finance${name}Refunds`)?.value || "").trim();
      if (tab === "refunds") return { query: refundRead("Search").toLowerCase(), type: "", from: refundRead("From"), to: refundRead("To") };
      return { query: read("Search").toLowerCase(), type: read("Type"), from: read("From"), to: read("To") };
    }

    function financeDateWithinFilterA(value, filters) {
      const day = String(value || "").slice(0, 10);
      if (filters.from && (!day || day < filters.from)) return false;
      if (filters.to && (!day || day > filters.to)) return false;
      return true;
    }

    function clearFinanceLedgerFilters(tab) {
      const suffix = { income: "Income", expense: "Expense", topup: "Topup", packages: "Packages", refunds:"Refunds" }[tab];
      if (!suffix) return;
      ["Search", "Type", "From", "To"].forEach(name => {
        const field = document.getElementById(`finance${name}${suffix}`);
        if (field) field.value = "";
      });
      if (tab === "packages") renderPackagesFinanceList();
      else renderFinanceTab();
    }

    function switchFinanceSubTab(sub) {
      state.financeSubTab = sub;
      const ledgerDetails = document.getElementById("financeLedgerDetails");
      if (ledgerDetails) ledgerDetails.open = true;
      ["income", "expense", "topup", "packages", "refunds"].forEach(k => {
        const panel = document.getElementById(`finSubPanel-${k}`);
        const btn = document.getElementById(`finSubBtn-${k}`);
        if (panel) panel.classList.toggle("hidden", k !== sub);
        if (btn) btn.className = `px-4 py-2 rounded-xl text-xs font-extrabold ${k === sub ? "subtab-active" : "subtab-inactive"}`;
      });
      if (sub === "packages") renderPackagesFinanceList();
    }

    function openPackagesFinanceFromSummary() {
      switchFinanceSubTab("packages");
      const ledger = document.querySelector("#finSubPanel-packages");
      const card = ledger && ledger.closest(".finance-ledger-card");
      if (card) requestAnimationFrame(() => card.scrollIntoView({ behavior: "smooth", block: "start" }));
    }

    function packagePaymentBreakdownA(pkg, transactions = state.transactions || []) {
      const p = pkg || {};
      const note = String(p.note || "");
      const prefix = `PACKAGE:${String(p.id || "")}:SALE:`;
      const matched = (transactions || []).filter(t => String(t.sourceId || "").indexOf(prefix) === 0);
      if (matched.length) {
        const cash = matched.reduce((sum, t) => sum + Math.max(0, safeMoney(t.cashPaid, 0)), 0);
        const stored = matched.reduce((sum, t) => sum + Math.max(0, -safeMoney(t.pointsChange, 0)), 0);
        return { total: cash + stored, cash, stored, splitKnown: true };
      }
      const noteAmount = note.match(/實收\s*\$?\s*([\d,]+)/);
      if (noteAmount) {
        const total = safeMoney(String(noteAmount[1]).replace(/,/g, ""), 0);
        return { total, cash: null, stored: null, splitKnown: false };
      }
      const markedPaid = /已收款|已付/.test(note) && !/未收款/.test(note);
      return markedPaid ? null : { total: 0, cash: 0, stored: 0, splitKnown: true };
    }

    function packageActualCollectedA(pkg, transactions = state.transactions || []) {
      const payment = packagePaymentBreakdownA(pkg, transactions);
      return payment ? payment.total : null;
    }

    function financeWalletMovementLabelA(t) {
      const type = String((t && t.type) || "").trim();
      const points = safeNumber(t && t.pointsChange, 0);
      if (type === "套票售出" && points < 0) return "儲值扣抵｜購買套票";
      if (type === "消費扣儲值") return "儲值扣抵｜預約消費";
      if (type === "儲值入帳") return "儲值入帳";
      if (type === "退儲值金") return "退回儲值";
      if (type === "轉出儲值金") return "儲值轉出";
      if (type === "轉入儲值金") return "儲值轉入";
      return type || "儲值異動";
    }

    function renderPackagesFinanceList() {
      const box = document.getElementById("packagesFinanceListContainer");
      if (!box) return;
      const list = (state.packages || []).slice().sort((a, b) => {
        const ar = safeNumber(a.remainingSessions, 0) > 0 ? 0 : 1;
        const br = safeNumber(b.remainingSessions, 0) > 0 ? 0 : 1;
        if (ar !== br) return ar - br;
        return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
      });
      if (!list.length) {
        box.innerHTML = `<div class="text-center py-8 text-xs text-[#8b7365]">目前尚無套票紀錄</div>`;
        const summaryEmpty = document.getElementById("packagesFinanceSummary");
        if (summaryEmpty) summaryEmpty.innerHTML = "";
        return;
      }
      const summaryBox = document.getElementById("packagesFinanceSummary");
      if (summaryBox) {
        const totalSales = list.reduce((s, p) => s + Math.max(0, safeNumber(p.price, 0)), 0);
        const paidPackages = list.filter(p => {
          const note = String(p.note || "");
          return (/已收款|已付/.test(note) && !/未收款/.test(note)) || packageActualCollectedA(p) > 0;
        });
        const paidSales = paidPackages.reduce((s, p) => s + (packageActualCollectedA(p) == null ? 0 : packageActualCollectedA(p)), 0);
        const unknownPaid = paidPackages.filter(p => packageActualCollectedA(p) == null).length;
        const paymentBreakdowns = paidPackages.map(p => packagePaymentBreakdownA(p)).filter(Boolean);
        const packageCashCollected = paymentBreakdowns.reduce((s, x) => s + (x.splitKnown ? x.cash : 0), 0);
        const packageStoredCollected = paymentBreakdowns.reduce((s, x) => s + (x.splitKnown ? x.stored : 0), 0);
        const unknownSplit = paymentBreakdowns.filter(x => !x.splitKnown).length;
        const remainingSessions = list.reduce((s, p) => s + Math.max(0, safeNumber(p.remainingSessions, 0)), 0);
        const cell = (label, value, tone) => `<div class="px-3 py-2 rounded-xl bg-[#fcfaf8] border border-[#efe5da]"><div class="text-[10px] font-bold text-[#9b8577]">${label}</div><div class="text-sm font-extrabold ${tone} tabular-nums mt-0.5">${value}</div></div>`;
        summaryBox.innerHTML = [
          cell("套票售價合計（全紀錄）", `$${totalSales.toLocaleString()}`, "text-indigo-700"),
          cell("可核實已付款總額", `$${paidSales.toLocaleString()}`, "text-emerald-700"),
          cell("現金／轉帳收款", `$${packageCashCollected.toLocaleString()}`, "text-emerald-700"),
          cell("套票使用儲值扣抵", `$${packageStoredCollected.toLocaleString()}`, "text-sky-700"),
          cell("待核實／拆分", `${unknownPaid} 筆金額、${unknownSplit} 筆拆分`, unknownPaid || unknownSplit ? "text-amber-700" : "text-[#4a382f]"),
          cell("目前剩餘堂數", `${remainingSessions} 堂`, "text-sky-700")
        ].join("");
      }
      const renderCard = (p, exhausted) => {
        const rem = safeNumber(p.remainingSessions, 0);
        const total = safeNumber(p.totalSessions, 3);
        const used = safeNumber(p.usedSessions, Math.max(0, total - rem));
        const paidNote = String(p.note || "");
        const paidBreakdown = packagePaymentBreakdownA(p);
        const paidAmount = paidBreakdown ? paidBreakdown.total : null;
        const paidBadge = /已收款|已付/.test(paidNote) && !/未收款/.test(paidNote)
          ? `<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-extrabold">${paidAmount == null ? "已收款・實收待核實" : "已收款"}</span>`
          : /未收款/.test(paidNote)
          ? `<span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-extrabold">未收款</span>`
          : "";
        const paidAmt = paidAmount;
        const remBadge = exhausted
          ? `<span class="px-2 py-0.5 rounded-full bg-stone-200 text-stone-600 text-[10px] font-extrabold">已用完 0/${total}</span>`
          : `<span class="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 text-[10px] font-bold">剩 ${rem}/${total} 堂</span>`;
        return `
          <div class="p-3.5 rounded-2xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
            exhausted
              ? "bg-stone-100/80 border-stone-200 opacity-75"
              : "bg-[#fcfaf8] border-[#eee3d8]"
          }">
            <div class="min-w-0 ${exhausted ? "grayscale-[0.35]" : ""}">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="font-extrabold text-sm ${exhausted ? "text-stone-500" : "text-[#33241d]"}">${esc(p.customerName || "")}</span>
                ${paidBadge}
                ${remBadge}
              </div>
              <div class="mt-1 font-bold ${exhausted ? "text-stone-500 line-through decoration-stone-300" : "text-[#4a382f]"}">${esc(p.name || "套票")}</div>
              ${String(p.note||"").match(/分類：([^｜|]+)/)?`<div class="text-[10px] text-indigo-700 mt-0.5">分類：${esc(String(p.note).match(/分類：([^｜|]+)/)[1])}</div>`:""}
              <div class="text-[11px] text-[#8b7365] mt-0.5">
                已用 ${used} 堂 · 售價 $${safeNumber(p.price, 0).toLocaleString()}
                ${paidAmt !== null && paidAmt > 0 ? ` · 付款額 $${paidAmt.toLocaleString()}${paidBreakdown && paidBreakdown.splitKnown ? `（現金 $${paidBreakdown.cash.toLocaleString()}＋儲值 $${paidBreakdown.stored.toLocaleString()}）` : "（付款方式拆分待核）"}` : paidAmt === null ? " · 實際收款待核實" : " · 尚無實收紀錄"}
                ${p.expiresDate ? ` · 效期 ${esc(p.expiresDate)}` : ""}
                ${p.createdAt ? ` · 建立 ${esc(p.createdAt)}` : ""}
              </div>
              ${paidNote ? `<div class="text-[11px] text-[#7c6557] mt-0.5">${esc(paidNote)}</div>` : ""}
            </div>
            <button type="button" onclick="openPackageModal('${escJs(p.customerId)}', '${escJs(p.customerName || "")}', '${escJs(p.id)}')" class="px-3 py-1.5 rounded-xl bg-white border border-[#decbb9] text-[#5c4638] font-bold shrink-0">編輯</button>
          </div>`;
      };
      const filters = getFinanceLedgerFilters("packages");
      const filteredList = list.filter(p => {
        const note = String(p.note || "");
        const hasPaidNote = (/已收款|已付/.test(note) && !/未收款/.test(note));
        const paidAmount = packageActualCollectedA(p);
        const status = filters.type;
        if (status === "active" && safeNumber(p.remainingSessions, 0) <= 0) return false;
        if (status === "exhausted" && safeNumber(p.remainingSessions, 0) > 0) return false;
        if (status === "paid" && !(hasPaidNote || safeNumber(paidAmount, 0) > 0)) return false;
        if (status === "unpaid" && !/未收款/.test(note)) return false;
        if (status === "verify" && !(hasPaidNote && paidAmount == null)) return false;
        if (!financeDateWithinFilterA(p.createdAt, filters)) return false;
        if (filters.query) {
          const prefix = `PACKAGE:${String(p.id || "")}:SALE:`;
          const paymentText = (state.transactions || []).filter(t => String(t.sourceId || "").indexOf(prefix) === 0).map(t => `${t.paymentMethod || ""} ${t.note || ""}`).join(" ");
          const haystack = `${p.customerName || ""} ${p.name || ""} ${note} ${p.id || ""} ${paymentText}`.toLowerCase();
          if (!haystack.includes(filters.query)) return false;
        }
        return true;
      });
      const filterCount = `<div class="text-[10px] font-bold text-indigo-800 bg-indigo-50/70 border border-indigo-100 rounded-xl px-3 py-2">符合篩選 ${filteredList.length} 筆 <span class="font-normal text-indigo-700/70">／全部 ${list.length} 筆套票</span></div>`;
      if (!filteredList.length) {
        box.innerHTML = `${filterCount}<div class="text-center py-8 text-xs text-[#8b7365]">沒有符合條件的套票紀錄，請調整篩選或清除條件。</div>`;
        return;
      }
      const active = filteredList.filter(p => safeNumber(p.remainingSessions, 0) > 0);
      const done = filteredList.filter(p => safeNumber(p.remainingSessions, 0) <= 0);
      const pkgLimit = (typeof finListLimit === "function" ? finListLimit("packages") : 40);
      const activeView = active.slice(0, pkgLimit);
      const remainSlots = Math.max(0, pkgLimit - activeView.length);
      const doneView = done.slice(0, Math.max(10, remainSlots));
      const hiddenCount = Math.max(0, active.length - activeView.length) + Math.max(0, done.length - doneView.length);
      box.innerHTML = `
        ${filterCount}
        ${active.length ? `
          <div class="text-[11px] font-extrabold text-[#6a4f3f] mb-1.5">使用中（${active.length}）</div>
          <div class="space-y-2 mb-4">${activeView.map(p => renderCard(p, false)).join("")}</div>
        ` : `<div class="text-[11px] text-[#8b7365] mb-3">目前沒有尚有餘堂的套票</div>`}
        ${doneView.length ? `
          <div class="text-[11px] font-extrabold text-stone-500 mb-1.5 pt-1 border-t border-stone-200">已用完（${done.length}）</div>
          <div class="space-y-2">${doneView.map(p => renderCard(p, true)).join("")}</div>
        ` : ""}
        ${hiddenCount > 0 ? `<button type="button" onclick="expandFinList('packages')" class="w-full mt-2 py-2.5 rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f]">載入更多套票（還有約 ${hiddenCount} 筆）</button>` : ""}
      `;
    }

    function isStrictCompletedStatus(st) {
      return String(st || "").trim() === "已完成";
    }
    function getBookingServiceValueB(b) {
      const pm = String((b && b.payMethod) || "");
      if (pm === "三堂套票" || pm === "套票扣堂" || pm === "套票(扣堂)") return 0;
      if ((pm.indexOf("三堂套票") !== -1 || pm.indexOf("套票扣堂") !== -1) &&
          pm.indexOf("現金") === -1 && pm.indexOf("轉帳") === -1 && pm.indexOf("儲值") === -1) return 0;
      return safeNumber(b && b.finalPrice, 0);
    }
    function getBookingCashIncomeA(b, transactions = []) {
      const bookingId = String((b && b.id) || "");
      if (bookingId && (transactions || []).some(t => String(t.bookingId || "") === bookingId && String(t.type || "") === "服務收款")) return 0;
      const pm = String((b && b.payMethod) || "");
      if (pm === "扣儲值金" || pm === "儲值金扣除") return 0;
      if (pm.indexOf("扣儲值金+現金") !== -1) {
        const note = String((b && b.note) || "");
        const cashMatch = note.match(/補現金\$(\d+)/);
        return cashMatch ? safeMoney(cashMatch[1], 0) : 0;
      }
      if (pm.indexOf("扣儲值金") !== -1) return 0;
      if (pm === "三堂套票" || pm === "套票扣堂" || pm === "套票(扣堂)") return 0;
      if ((pm.indexOf("三堂套票") !== -1 || pm.indexOf("套票扣堂") !== -1) &&
          pm.indexOf("現金") === -1 && pm.indexOf("轉帳") === -1) return 0;
      return safeNumber(b && b.finalPrice, 0);
    }
    function getBookingCashCollectedA(b, transactions = []) {
      const bookingId = String((b && b.id) || "");
      const settlementMatch = String((b && b.note) || "").match(/\[結算ID:([^\]]+)\]/);
      const settlementId = settlementMatch ? String(settlementMatch[1] || "").trim() : "";
      const receipt = (transactions || []).find(t => String(t.bookingId || "") === bookingId && String(t.type || "") === "服務收款" &&
        (!settlementId || String(t.sourceId || "").includes(`:SETTLE:${settlementId}:RECEIPT`)));
      if (receipt) return Math.max(0, safeMoney(receipt.cashPaid, 0));
      return Math.max(0, getBookingCashIncomeA(b, []));
    }

    // 依原結算紀錄估算需自動回補的儲值金；真正入帳仍由 GAS 後端核算。
    function getBookingStoredRefundPreviewA(b, transactions = []) {
      if (!b || !String(b.payMethod || "").includes("扣儲值金")) return 0;
      const note = String(b.note || "");
      const tagged = note.match(/\[儲值扣\$(\d+)/);
      if (tagged) return Math.max(0, safeMoney(tagged[1], 0));
      const cash = getBookingCashCollectedA(b, transactions);
      return Math.max(0, safeMoney(b.finalPrice, 0) - cash);
    }
    function matchLegacyRefundExpensesA(transactions, expenses) {
      const matchedTransactions = new Set();
      const usedExpenseIndexes = new Set();
      (transactions || []).forEach(t => {
        if (String(t && t.type || "") !== "退儲值金" || safeMoney(t && t.cashPaid, 0) >= 0) return;
        const date = String(t.time || "").slice(0, 10);
        const amount = Math.abs(safeMoney(t.cashPaid, 0));
        const name = String(t.customerName || "").trim();
        const expenseIndex = (expenses || []).findIndex((ex, index) =>
          !usedExpenseIndexes.has(index) && String(ex.category || "").trim() === "退儲值退款" &&
          String(ex.date || "").slice(0, 10) === date && safeMoney(ex.amount, 0) === amount &&
          (!name || String(ex.note || "").includes(name))
        );
        if (expenseIndex !== -1) {
          usedExpenseIndexes.add(expenseIndex);
          matchedTransactions.add(t);
        }
      });
      return matchedTransactions;
    }
    function transactionCountsAsCashA(t, expenses = [], matchedLegacyRefundTransactions = null) {
      const type = String((t && t.type) || "");
      const cash = safeMoney(t && t.cashPaid, 0);
      if (cash === 0) return false;
      if (type === "退儲值金" && cash < 0) {
        const paired = matchedLegacyRefundTransactions instanceof Set
          ? matchedLegacyRefundTransactions.has(t)
          : (expenses || []).some(ex => String(ex.category || "").trim() === "退儲值退款" && String(ex.date || "").slice(0, 10) === String(t.time || "").slice(0, 10) && safeMoney(ex.amount, 0) === Math.abs(cash) && (!String(t.customerName || "").trim() || String(ex.note || "").includes(String(t.customerName || "").trim())));
        if (paired) return false;
      }
      return ["儲值入帳", "套票售出", "服務收款", "消費退回現金", "退儲值金"].includes(type);
    }
    function getNetPackageSessionsA(periodTransactions, completedBookings) {
      const packageMovementBookingIds = new Set((periodTransactions || [])
        .filter(t => (t.type === "套票扣堂" || t.type === "套票退回") && t.bookingId)
        .map(t => String(t.bookingId)));
      const legacyPackageMovements = (periodTransactions || []).filter(t => t.type === "套票扣堂" && !t.bookingId);
      (completedBookings || []).forEach(b => {
        if (String(b.payMethod || "").indexOf("套票") === -1 || packageMovementBookingIds.has(String(b.id || ""))) return;
        const idx = legacyPackageMovements.findIndex(t =>
          (b.customerId ? String(t.customerId || "") === String(b.customerId) : (!b.customerName || String(t.customerName || "") === String(b.customerName))) &&
          String(t.time || "").slice(0, 10) === String(b.date || "").slice(0, 10) &&
          (!b.service || String(t.note || "").indexOf(String(b.service)) !== -1)
        );
        if (idx !== -1) {
          packageMovementBookingIds.add(String(b.id || ""));
          legacyPackageMovements.splice(idx, 1);
        }
      });
      let netSessions = 0;
      (periodTransactions || []).forEach(t => {
        if (t.type === "套票扣堂") netSessions += 1;
        if (t.type === "套票退回") netSessions -= 1;
      });
      (completedBookings || []).forEach(b => {
        if (String(b.payMethod || "").indexOf("套票") !== -1 && !packageMovementBookingIds.has(String(b.id || ""))) {
          netSessions += Math.max(1, String(b.usedPackageId || "").split(",").filter(Boolean).length);
        }
      });
      return { netSessions, packageMovementBookingIds };
    }
    function getBookingPaymentBreakdown(b) {
      const pm = String((b && b.payMethod) || "");
      const total = safeMoney(b && b.finalPrice, 0);
      if (pm.indexOf("扣儲值金+現金") !== -1) {
        const note = String((b && b.note) || "");
        const storedMatch = note.match(/儲值扣\$(\d+)/);
        const cashMatch = note.match(/補現金\$(\d+)/);
        return {
          stored: storedMatch ? safeMoney(storedMatch[1], 0) : 0,
          cash: cashMatch ? safeMoney(cashMatch[1], 0) : 0,
          transfer: 0,
          total
        };
      }
      if (pm.indexOf("扣儲值金") !== -1) return { stored: total, cash: 0, transfer: 0, total };
      if (pm.indexOf("轉帳") !== -1) return { stored: 0, cash: 0, transfer: total, total };
      if (pm.indexOf("現金") !== -1) return { stored: 0, cash: total, transfer: 0, total };
      return { stored: 0, cash: 0, transfer: 0, total };
    }
    function toggleExpenseForm() {
      state.expenseFormOpen = !state.expenseFormOpen;
      const panel = document.getElementById("expenseFormPanel");
      const btn = document.getElementById("expenseFormToggleBtn");
      if (panel) panel.classList.toggle("hidden", !state.expenseFormOpen);
      if (btn) btn.textContent = state.expenseFormOpen ? "收合表單" : "＋ 記一筆支出";
      if (state.expenseFormOpen) {
        const d = document.getElementById("exp_date");
        if (d && !d.value) d.value = formatTodayStr();
      }
    }

    function expandFinList(kind) {
      if (!state.finListLimits) state.finListLimits = { income: 40, expense: 40, topup: 40, packages: 40 };
      state.finListLimits[kind] = (state.finListLimits[kind] || 40) + 40;
      renderFinanceTab();
    }

    function finListLimit(kind) {
      if (!state.finListLimits) state.finListLimits = { income: 40, expense: 40, topup: 40, packages: 40 };
      return state.finListLimits[kind] || 40;
    }


    async function exportFinanceCsv() {
      try { await ensureFinanceReport(); } catch (_) { return showToast("完整帳務載入失敗，請稍後重試", true); }
      const report = state.financeReport || {};
      const csvTransactions = report.transactions || [];
      const csvExpenses = report.expenses || [];
      const matchedLegacyRefundTransactions = matchLegacyRefundExpensesA(csvTransactions, csvExpenses);
      const isYear = state.financePeriodMode === "year";
      const targetYm = document.getElementById("financeMonthPicker").value || formatTodayStr().slice(0, 7);
      const targetYear = (document.getElementById("financeYearPicker").value || targetYm.slice(0, 4));
      const periodPrefix = isYear ? targetYear : targetYm;
      const rows = [["類型", "時間", "會員", "項目", "付款方式", "現金流（退款為負）", "儲值餘額增減", "備註", "套票銷售額"]];
      (report.bookings || []).filter(b => isStrictCompletedStatus(b.status) && String(b.date || "").startsWith(periodPrefix)).forEach(b => {
        const cashFallback = getBookingCashIncomeA(b, csvTransactions);
        rows.push(["完成預約", `${b.date || ""} ${b.startTime || ""}`, b.customerName || "", b.service || "", b.payMethod || "", String(cashFallback), "", b.note || "", ""]);
      });
      csvTransactions.filter(t => String(t.time || "").startsWith(periodPrefix)).forEach(t => {
        const cashFlow = transactionCountsAsCashA(t, csvExpenses, matchedLegacyRefundTransactions) ? safeMoney(t.cashPaid, 0) : 0;
        const pkgGross = t.type === "套票售出"
          ? Math.max(0, safeMoney(t.cashPaid, 0)) + Math.max(0, -safeMoney(t.pointsChange, 0))
          : 0;
        rows.push([t.type || "異動", t.time || "", t.customerName || "", "", t.paymentMethod || "未分類", String(cashFlow), String(safeMoney(t.pointsChange, 0)), t.note || "", String(pkgGross)]);
      });
      csvExpenses.filter(ex => String(ex.date || "").startsWith(periodPrefix)).forEach(ex => {
        rows.push(["營運支出", ex.date || "", "", ex.category || "", "", String(-Math.abs(safeMoney(ex.amount, 0))), "", ex.note || "", ""]);
      });
      const escCsv = (v) => {
        const s = String(v ?? "");
        if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const csv = "\uFEFF" + rows.map(r => r.map(escCsv).join(",")).join("\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `馥語美學帳務_${periodPrefix}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showToast("已匯出 " + periodPrefix + " 帳務 CSV");
    }

    function getFinanceRangeSelection() {
      const isYear = state.financePeriodMode === "year";
      const targetYm = document.getElementById("financeMonthPicker").value || formatTodayStr().slice(0, 7);
      const targetYear = document.getElementById("financeYearPicker").value || targetYm.slice(0, 4);
      return isYear
        ? { key: `${targetYear}-YEAR`, from: `${targetYear}-01-01`, to: `${targetYear}-12-31` }
        : { key: targetYm, from: `${targetYm}-01`, to: `${targetYm}-${String(new Date(Number(targetYm.slice(0,4)), Number(targetYm.slice(5,7)), 0).getDate()).padStart(2,"0")}` };
    }

    async function ensureFinanceReport() {
      const range = getFinanceRangeSelection();
      if (state.financeReportKey === range.key && state.financeReport) return state.financeReport;
      if (state.financeReportLoadingKey === range.key && state.financeReportPromise) return state.financeReportPromise;
      state.financeReportLoadingKey = range.key;
      const status = document.getElementById("financeDataStatus");
      if (status) status.textContent = "正在讀取完整期間帳務…";
      const requestToken = (state.financeReportToken || 0) + 1;
      state.financeReportToken = requestToken;
      const promise = apiPost({ action: "getFinanceReportAdmin", password: state.adminPassword, rangeFrom: range.from, rangeTo: range.to })
        .then(report => {
          if (requestToken !== state.financeReportToken) return ensureFinanceReport();
          state.financeReport = report;
          state.financeReportKey = range.key;
          state.financeReportLoadingKey = "";
          state.financeReportPromise = null;
          if (status) status.textContent = `完整期間帳務 · ${range.from} 至 ${range.to}`;
          renderFinanceTab();
          return report;
        })
        .catch(err => {
          if (requestToken !== state.financeReportToken) return ensureFinanceReport();
          state.financeReportLoadingKey = "";
          state.financeReportPromise = null;
          if (status) status.textContent = `完整期間讀取失敗：${err.message || "請重試"}`;
          throw err;
        });
      state.financeReportPromise = promise;
      return promise;
    }

    function renderFinanceTab() {
      const isYear = state.financePeriodMode === "year";
      const targetYm = document.getElementById("financeMonthPicker").value || formatTodayStr().slice(0, 7);
      const targetYear = (document.getElementById("financeYearPicker").value || targetYm.slice(0, 4));
      const periodPrefix = isYear ? targetYear : targetYm;
      const selectedRange = getFinanceRangeSelection();
      const reportReady = state.financeReportKey === selectedRange.key && !!state.financeReport;
      if (!reportReady && state.adminPassword) ensureFinanceReport().catch(() => {});
      const report = reportReady ? state.financeReport : null;
      const financeBookings = report ? (report.bookings || []) : state.bookings;
      const financeTransactions = report ? (report.transactions || []) : state.transactions;
      const financeExpenses = report ? (report.expenses || []) : state.expenses;
      const matchedLegacyRefundTransactions = matchLegacyRefundExpensesA(financeTransactions, financeExpenses);
      if (state._finPeriodKey !== periodPrefix) {
        state._finPeriodKey = periodPrefix;
        state.finListLimits = { income: 40, expense: 40, topup: 40, packages: 40 };
      }
      const incomeFilters = getFinanceLedgerFilters("income");
      const expenseFilters = getFinanceLedgerFilters("expense");
      const walletFilters = getFinanceLedgerFilters("topup");

      const completedInPeriod = financeBookings
        .filter(b => isStrictCompletedStatus(b.status) && String(b.date || "").startsWith(periodPrefix))
        .sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`));

      const periodVisits = completedInPeriod.length;
      const uniqueCustCount = new Set(completedInPeriod.map(b => b.customerId || b.customerName || b.id)).size;

      // A 現金口：預約當場實收 + 異動實收（儲值入帳／套票售出／混合補現）
      const bookingCashA = completedInPeriod.reduce((s, b) => s + getBookingCashIncomeA(b, financeTransactions), 0);
      const txCashA = (financeTransactions || []).reduce((s, t) => {
        if (!String(t.time || "").startsWith(periodPrefix)) return s;
        if (!transactionCountsAsCashA(t, financeExpenses, matchedLegacyRefundTransactions)) return s;
        return s + safeNumber(t.cashPaid, 0);
      }, 0);
      const serviceRev = bookingCashA + txCashA;

      // B 服務產值（純套票扣堂=0）
      const totalServiceValue = completedInPeriod.reduce((s, b) => s + getBookingServiceValueB(b), 0);
      const avgTicket = periodVisits > 0 ? Math.round(totalServiceValue / periodVisits) : 0;

      const topupCashInPeriod = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "儲值入帳")
        .reduce((s, t) => s + Math.max(0, safeNumber(t.cashPaid, 0)), 0);
      const topupCreditInPeriod = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "儲值入帳")
        .reduce((s, t) => s + Math.max(0, safeNumber(t.pointsChange, 0)), 0);

      // 套票銷售以「現金實收＋儲值扣抵」為總額；儲值扣抵不是現金流入，但仍是營收。
      const packageSaleRows = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "套票售出")
        .sort((a, b) => String(b.time || "").localeCompare(String(a.time || "")));
      const packageCashInPeriod = packageSaleRows.reduce((s, t) => s + Math.max(0, safeNumber(t.cashPaid, 0)), 0);
      const packageStoredInPeriod = packageSaleRows.reduce((s, t) => s + Math.max(0, -safeNumber(t.pointsChange, 0)), 0);
      const packageGrossInPeriod = packageCashInPeriod + packageStoredInPeriod;
      const serviceReceiptCash = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "服務收款")
        .reduce((s, t) => s + safeNumber(t.cashPaid, 0), 0);
      const serviceCashInPeriod = bookingCashA + serviceReceiptCash;

      // serviceRev 已是完整現金口 A（含預約當場收 + 儲值／套票／混合補現），勿再加總一次
      const totalPeriodIncome = serviceRev;
      const pkgPreEl = document.getElementById("finMonthPackagePrepay");
      if (pkgPreEl) pkgPreEl.textContent = `$${packageCashInPeriod.toLocaleString()}`;
      const pkgLabelEl = document.getElementById("finPackageLabel");
      if (pkgLabelEl) pkgLabelEl.textContent = "套票現金／轉帳收款";
      const pkgGrossEl = document.getElementById("finPackageGross");
      if (pkgGrossEl) pkgGrossEl.textContent = `$${packageGrossInPeriod.toLocaleString()}`;
      const pkgGrossSubEl = document.getElementById("finPackageGrossSub");
      if (pkgGrossSubEl) pkgGrossSubEl.textContent = `現金／轉帳 $${packageCashInPeriod.toLocaleString()} · 儲值扣抵 $${packageStoredInPeriod.toLocaleString()}`;
      const serviceCashEl = document.getElementById("finServiceCash");
      if (serviceCashEl) serviceCashEl.textContent = `$${serviceCashInPeriod.toLocaleString()}`;
      const topupCashEl = document.getElementById("finTopupCash");
      if (topupCashEl) topupCashEl.textContent = `$${topupCashInPeriod.toLocaleString()}`;
      const topupCreditEl = document.getElementById("finTopupCredit");
      if (topupCreditEl) topupCreditEl.textContent = `$${topupCreditInPeriod.toLocaleString()}`;

      // 收款結構只按實際收到的現金／轉帳拆分；套票由儲值扣抵的部分不再次計入。
      const revenueBase = Math.max(1, serviceCashInPeriod + packageCashInPeriod + topupCashInPeriod);
      const servicePct = Math.round(Math.max(0, serviceCashInPeriod) / revenueBase * 100);
      const packagePct = Math.round(Math.max(0, packageCashInPeriod) / revenueBase * 100);
      const topupPct = Math.max(0, 100 - servicePct - packagePct);
      const setWidth = (id, pct) => { const el = document.getElementById(id); if (el) el.style.width = `${Math.max(0, Math.min(100, pct))}%`; };
      setWidth("finRevenueBarService", servicePct);
      setWidth("finRevenueBarPackage", packagePct);
      setWidth("finRevenueBarTopup", topupPct);
      const pctText = (id, pct) => { const el = document.getElementById(id); if (el) el.textContent = `${pct}%`; };
      pctText("finRevenueServicePct", servicePct);
      pctText("finRevenuePackagePct", packagePct);
      pctText("finRevenueTopupPct", topupPct);

      // 套票摘要固定精簡；最新三筆預設收合，全部紀錄導向套票專區。
      const pkgSalesBox = document.getElementById("finPackageSalesSummary");
      if (pkgSalesBox) {
        if (!packageSaleRows.length) {
          pkgSalesBox.classList.add("hidden");
          pkgSalesBox.innerHTML = "";
        } else {
          pkgSalesBox.classList.remove("hidden");
          const summaryGroups = new Map();
          packageSaleRows.forEach(t => {
            const source = String(t.sourceId || "");
            const saleMarker = source.indexOf(":SALE:");
            const groupKey = source.indexOf("PACKAGE:") === 0 && saleMarker > 0
              ? source.slice(0, saleMarker + 5)
              : `LEGACY:${String(t.id || `${t.time || ""}|${t.customerName || ""}|${t.note || ""}`)}`;
            const item = summaryGroups.get(groupKey) || {
              customerName: t.customerName || "會員", note: t.note || "套票", time: String(t.time || ""), cash: 0, stored: 0
            };
            item.cash += Math.max(0, safeNumber(t.cashPaid, 0));
            item.stored += Math.max(0, -safeNumber(t.pointsChange, 0));
            if (String(t.time || "") > item.time) item.time = String(t.time || "");
            if (!item.note && t.note) item.note = t.note;
            summaryGroups.set(groupKey, item);
          });
          const saleSummaryEntries = Array.from(summaryGroups.values()).sort((a, b) => b.time.localeCompare(a.time));
          const recent = saleSummaryEntries.slice(0, 3).map(item => {
            const pkgName = String(item.note || "套票").split(/[｜|]/)[0] || "套票";
            const pkgTotal = item.cash + item.stored;
            return `<div class="flex items-start justify-between gap-3 rounded-xl bg-white/80 px-3 py-2 text-[11px]">
              <span class="min-w-0 text-[#4a382f]"><strong>${esc(item.customerName)}</strong><span class="block truncate text-[10px] text-[#8b7365]">${esc(pkgName)} · ${esc(item.time)}</span><span class="block text-[10px] text-indigo-700">現金／轉帳 $${item.cash.toLocaleString()} · 儲值扣抵 $${item.stored.toLocaleString()}</span></span>
              <span class="shrink-0 font-extrabold text-indigo-800 tabular-nums">$${pkgTotal.toLocaleString()}</span>
            </div>`;
          }).join("");
          pkgSalesBox.innerHTML = `
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-xs font-extrabold text-indigo-900">🎫 套票銷售摘要</div>
                <div class="text-[10px] text-indigo-700 mt-0.5">收款分錄 ${packageSaleRows.length} 筆 · ${saleSummaryEntries.length} 組套票 · 現金／轉帳 $${packageCashInPeriod.toLocaleString()} · 儲值扣抵 $${packageStoredInPeriod.toLocaleString()}</div>
              </div>
              <button type="button" onclick="openPackagesFinanceFromSummary()" class="min-h-9 px-3 rounded-xl bg-white border border-indigo-200 text-[11px] font-extrabold text-indigo-800 hover:bg-indigo-50 shrink-0">查看套票紀錄 →</button>
            </div>
            <details class="finance-package-recent rounded-xl border border-indigo-100 bg-white/70 overflow-hidden">
              <summary class="flex items-center justify-between gap-2 px-3 py-2 text-[10px] font-bold text-[#5c4638] hover:bg-white transition">
                <span>最近套票（最多 3 張）</span><span class="finance-chevron text-indigo-700">⌄</span>
              </summary>
              <div class="border-t border-indigo-100 p-2 space-y-1.5">${recent}</div>
            </details>
            <p class="text-[10px] text-indigo-700/70">售出總額已含儲值扣抵；儲值扣抵不是本期現金收入。</p>
          `;
        }
      }

      const periodExpenses = financeExpenses
        .filter(ex => String(ex.date || "").startsWith(periodPrefix))
        .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
      const totalPeriodExp = periodExpenses.reduce((s, ex) => s + safeNumber(ex.amount, 0), 0);

      const totalAllBalance = state.customers.reduce((s, c) => s + safeNumber(c.balance, 0), 0);
      const net = totalPeriodIncome - totalPeriodExp;

      document.getElementById("finRevLabel").textContent = isYear ? `${targetYear}年實收` : "本期實收";
      document.getElementById("finVisitsLabel").textContent = isYear ? `${targetYear}年完成人次` : "當月完成人次";
      document.getElementById("finExpLabel").textContent = isYear ? `${targetYear}年支出` : "本期支出";
      document.getElementById("finNetLabel").textContent = isYear ? `${targetYear}年現金結餘` : "現金結餘";

      document.getElementById("finMonthRevenue").textContent = `$${totalPeriodIncome.toLocaleString()}`;
      document.getElementById("finPeriodVisits").textContent = `${periodVisits.toLocaleString()} 人次`;
      document.getElementById("finAvgTicket").textContent = `不重複 ${uniqueCustCount} 客 · 產值均價 $${avgTicket.toLocaleString()}（產值合計 $${totalServiceValue.toLocaleString()}）`;
      document.getElementById("finMonthExpense").textContent = `-$${totalPeriodExp.toLocaleString()}`;
      document.getElementById("finMonthNet").textContent = `${net >= 0 ? "$" : "-$"}${Math.abs(net).toLocaleString()}`;
      document.getElementById("finMonthNet").className = `text-lg font-extrabold mt-1 tabular-nums ${net >= 0 ? "text-emerald-700" : "text-[#b42318]"}`;
      document.getElementById("finTotalBalance").textContent = `$${totalAllBalance.toLocaleString()}`;

      // 付款拆分以交易明細為主：服務收款、儲值／套票銷售、退款、儲值扣抵與套票核銷分開統計。
      const payAgg = { cash: 0, transfer: 0, other: 0, stored: 0, packageSessions: 0, refunds: 0 };
      const periodTransactions = financeTransactions.filter(t => String(t.time || "").startsWith(periodPrefix));
      const receiptBookingIds = new Set(periodTransactions.filter(t => t.type === "服務收款" && t.bookingId).map(t => String(t.bookingId)));
      const packageSessionReport = getNetPackageSessionsA(periodTransactions, completedInPeriod);
      payAgg.packageSessions = packageSessionReport.netSessions;
      periodTransactions.forEach(t => {
        const type = String(t.type || "");
        const amount = safeMoney(t.cashPaid, 0);
        const method = String(t.paymentMethod || "");
        if (["服務收款", "儲值入帳", "套票售出"].includes(type) && amount !== 0) {
          if (method.indexOf("轉帳") !== -1) payAgg.transfer += amount;
          else if (method.indexOf("現金") !== -1) payAgg.cash += amount;
          else payAgg.other += amount;
        }
        if (["退儲值金", "消費退回現金"].includes(type) && amount < 0) {
          payAgg.refunds += Math.abs(amount);
          if (method.indexOf("轉帳") !== -1) payAgg.transfer += amount;
          else if (method.indexOf("現金") !== -1) payAgg.cash += amount;
          else payAgg.other += amount;
        }
        if (type === "消費扣儲值" || (type === "套票售出" && method.indexOf("儲值") !== -1)) payAgg.stored += Math.abs(safeMoney(t.pointsChange, 0));
      });
      // 舊預約尚未有服務收款分錄時，回退以預約欄位拆分；新資料不重複認列。
      completedInPeriod.forEach(b => {
        if (receiptBookingIds.has(String(b.id || ""))) return;
        const split = getBookingPaymentBreakdown(b);
        payAgg.cash += split.cash;
        payAgg.transfer += split.transfer;
        payAgg.stored += split.stored;
      });
      const payRow = document.getElementById("finPayBreakdownRow");
      if (payRow) {
        const pill = (title, val, tone) => `
          <div class="min-w-[5.5rem] flex-1 px-2.5 py-2 rounded-xl bg-white border border-[#ebe0d4] ${tone || ""}">
            <div class="text-[10px] font-bold text-[#9b8577]">${title}</div>
            <div class="text-sm font-extrabold text-[#33241d] tabular-nums mt-0.5 leading-none">${val}</div>
          </div>`;
        payRow.innerHTML = [
          pill("現金淨收", "$" + payAgg.cash.toLocaleString(), ""),
          pill("轉帳淨收", "$" + payAgg.transfer.toLocaleString(), ""),
          pill("其他收款", "$" + payAgg.other.toLocaleString(), ""),
          pill("儲值扣抵", "$" + payAgg.stored.toLocaleString(), ""),
          pill("套票售出總額", "$" + packageGrossInPeriod.toLocaleString(), "bg-indigo-50/70"),
          pill("套票淨核銷", payAgg.packageSessions + " 堂", ""),
          pill("現金／轉帳退款", "-$" + payAgg.refunds.toLocaleString(), "")
        ].join("");
      }
      // 維持使用者展開狀態
      syncFinancePayBreakdownUi();

      // 未結算警示：只顯示預約開始時間已經過去、且尚未完成結算的預約。
      const nowFin = new Date();
      const unsettled = (financeBookings || []).filter(b => {
        const st = String(b.status || "").trim();
        if (st !== "尚未到來" && st !== "已報到") return false;
        const d = String(b.date || "").trim();
        const tm = String(b.startTime || "").trim();
        if (!d || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(d) || !/^\d{1,2}:\d{2}$/.test(tm)) return false;
        const [yy, mm, dd] = d.split("-").map(Number);
        const [hh, mi] = tm.split(":").map(Number);
        const startAt = new Date(yy, mm - 1, dd, hh, mi, 0, 0);
        return !Number.isNaN(startAt.getTime()) && startAt.getTime() < nowFin.getTime();
      }).sort((a,b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));
      const uBox = document.getElementById("finUnsettledBox");
      if (uBox) {
        if (!unsettled.length) {
          uBox.classList.add("hidden");
          uBox.innerHTML = "";
        } else {
          uBox.classList.remove("hidden");
          uBox.innerHTML = `<div class="rounded-xl bg-amber-50 border border-amber-200 overflow-hidden">
            <div class="px-3 py-2 flex items-center justify-between gap-2">
              <span class="text-[11px] font-extrabold text-amber-900">未結算 ${unsettled.length} 筆</span>
              <span class="text-[10px] text-amber-800/80">預約時間已到，尚未完成結算</span>
            </div>
            <div class="max-h-36 overflow-y-auto divide-y divide-amber-100/80 border-t border-amber-100">${unsettled.slice(0, 10).map(b => `
              <div class="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] bg-white/50">
                <span class="font-bold text-[#33241d] truncate">${esc(b.date)} ${esc(b.startTime)} · ${esc(b.customerName)}</span>
                <button type="button" onclick="openSettleModal('${escJs(b.id)}')" class="h-7 px-2.5 rounded-full bg-amber-700 text-white text-[10px] font-extrabold shrink-0">結算</button>
              </div>`).join("")}
            ${unsettled.length > 10 ? `<div class="px-3 py-1.5 text-[10px] text-amber-800 bg-amber-50/80">…還有 ${unsettled.length - 10} 筆</div>` : ""}
            </div>
          </div>`;
        }
      }

      if (isYear) {
        document.getElementById("finYearAnalysisTitle").textContent = `📊 ${targetYear} 年度總覽與月報`;
        // 年度摘要卡片
        const yearSummaryEl = document.getElementById("finYearSummaryCards");
        if (yearSummaryEl) {
          yearSummaryEl.innerHTML = `
            <div class="grid grid-cols-2 sm:grid-cols-5 gap-1.5 text-[11px]">
              <div class="px-2.5 py-2 rounded-xl bg-emerald-50 border border-emerald-100">
                <div class="text-[10px] text-emerald-800 font-bold">年收入</div>
                <div class="text-sm font-extrabold text-emerald-900 tabular-nums">$${totalPeriodIncome.toLocaleString()}</div>
              </div>
              <div class="px-2.5 py-2 rounded-xl bg-rose-50 border border-rose-100">
                <div class="text-[10px] text-rose-800 font-bold">年支出</div>
                <div class="text-sm font-extrabold text-rose-900 tabular-nums">-$${totalPeriodExp.toLocaleString()}</div>
              </div>
              <div class="px-2.5 py-2 rounded-xl bg-sky-50 border border-sky-100">
                <div class="text-[10px] text-sky-800 font-bold">年來客</div>
                <div class="text-sm font-extrabold text-sky-900 tabular-nums">${periodVisits}（${uniqueCustCount}客）</div>
              </div>
              <div class="px-2.5 py-2 rounded-xl bg-[#f8f1ea] border border-[#ead9c8]">
                <div class="text-[10px] text-[#6a4f3f] font-bold">年淨額</div>
                <div class="text-sm font-extrabold tabular-nums ${net>=0?"text-emerald-800":"text-rose-800"}">${net>=0?"$":"-$"}${Math.abs(net).toLocaleString()}</div>
              </div>
              <div class="px-2.5 py-2 rounded-xl bg-indigo-50 border border-indigo-100">
                <div class="text-[10px] text-indigo-800 font-bold">年套票銷售</div>
                <div class="text-sm font-extrabold text-indigo-900 tabular-nums">$${packageGrossInPeriod.toLocaleString()}</div>
              </div>
            </div>`;
        }
        const rowsHtml = [];
        for (let m = 1; m <= 12; m++) {
          const ymKey = `${targetYear}-${String(m).padStart(2, "0")}`;
          const mBks = financeBookings.filter(b => b.status === "已完成" && String(b.date || "").startsWith(ymKey));
          const mVisits = mBks.length;
          const mUnique = new Set(mBks.map(b => b.customerId || b.customerName || b.id)).size;
          const mServiceVal = mBks.reduce((s, b) => s + getBookingServiceValueB(b), 0);
          const mBookingCash = mBks.reduce((s, b) => s + getBookingCashIncomeA(b, financeTransactions), 0);
          const mTxCash = financeTransactions
            .filter(t => String(t.time || "").startsWith(ymKey) && transactionCountsAsCashA(t, financeExpenses, matchedLegacyRefundTransactions))
            .reduce((s, t) => s + safeNumber(t.cashPaid, 0), 0);
          const mIncome = mBookingCash + mTxCash;
          const mExp = financeExpenses
            .filter(ex => String(ex.date || "").startsWith(ymKey))
            .reduce((s, ex) => s + safeNumber(ex.amount, 0), 0);
          const mPackageSales = financeTransactions
            .filter(t => String(t.time || "").startsWith(ymKey) && t.type === "套票售出")
            .reduce((s, t) => s + Math.max(0, safeNumber(t.cashPaid, 0)) + Math.max(0, -safeNumber(t.pointsChange, 0)), 0);
          const mNet = mIncome - mExp;

          rowsHtml.push(`
            <tr onclick="selectMonthFromYearAnalysis('${ymKey}')" class="border-t border-[#f1e7dc] hover:bg-[#faf3ec] cursor-pointer transition">
              <td class="px-3 py-2 font-extrabold text-[#33241d] whitespace-nowrap">${m}月</td>
              <td class="px-3 py-2 text-right font-bold text-sky-700 tabular-nums whitespace-nowrap">${mVisits} 人次 <span class="text-[10px] text-[#8b7365]">(${mUnique}客)</span></td>
              <td class="px-3 py-2 text-right font-semibold text-[#5c4638] tabular-nums whitespace-nowrap">$${mServiceVal.toLocaleString()}</td>
              <td class="px-3 py-2 text-right font-semibold text-indigo-700 tabular-nums whitespace-nowrap">$${mPackageSales.toLocaleString()}</td>
              <td class="px-3 py-2 text-right font-extrabold text-emerald-700 tabular-nums whitespace-nowrap">$${mIncome.toLocaleString()}</td>
              <td class="px-3 py-2 text-right font-bold text-[#b42318] tabular-nums whitespace-nowrap">-$${mExp.toLocaleString()}</td>
              <td class="px-3 py-2 text-right font-extrabold tabular-nums whitespace-nowrap ${mNet >= 0 ? "text-[#3a2a22]" : "text-[#b42318]"}">${mNet >= 0 ? "$" : "-$"}${Math.abs(mNet).toLocaleString()}</td>
            </tr>
          `);
        }

        document.getElementById("finYearMonthlyBreakdown").innerHTML = `
          <table class="w-full text-xs text-left">
            <thead class="bg-[#f8f1ea] text-[#6a4f3f] font-extrabold">
              <tr>
                <th class="px-3 py-2">月份</th>
                <th class="px-3 py-2 text-right">來客</th>
                <th class="px-3 py-2 text-right">服務產值</th>
                <th class="px-3 py-2 text-right">套票銷售</th>
                <th class="px-3 py-2 text-right">總收入</th>
                <th class="px-3 py-2 text-right">支出</th>
                <th class="px-3 py-2 text-right">淨額</th>
              </tr>
            </thead>
            <tbody>${rowsHtml.join("")}</tbody>
          </table>
        `;
      }

      const incomeContainer = document.getElementById("incomeListContainer");
      const periodLabel = isYear ? `${targetYear}年` : targetYm;
      const serviceCashRows = completedInPeriod.filter(b => getBookingCashIncomeA(b, financeTransactions) > 0);
      const topupRows = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "儲值入帳");
      const pkgRows = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "套票售出");
      const serviceReceiptRows = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && t.type === "服務收款");
      const refundRows = financeTransactions
        .filter(t => String(t.time || "").startsWith(periodPrefix) && (t.type === "消費退回現金" || t.type === "退儲值金"))
        .filter(t => transactionCountsAsCashA(t, financeExpenses, matchedLegacyRefundTransactions));

      // 合併全部現金流明細（依時間新到舊）
      const allIncome = [];
      serviceReceiptRows.forEach(t => allIncome.push({ sortKey: String(t.time || ""), title: `${t.time || ""} · ${t.customerName || ""}`, detail: `${t.note || "服務收款"} · ${t.paymentMethod || ""}`, amount: safeMoney(t.cashPaid, 0), tag: "服務結算" }));
      serviceCashRows.forEach(b => {
        let amt = safeNumber(b.finalPrice, 0);
        const pm = String(b.payMethod || "");
        if (pm.indexOf("扣儲值金+現金") !== -1) {
          const m = String(b.note || "").match(/補現金\$(\d+)/);
          amt = m ? safeNumber(m[1], 0) : 0;
        }
        allIncome.push({
          sortKey: `${b.date} ${b.startTime}`,
          title: `${b.date} ${b.startTime} · ${b.customerName}`,
          detail: `${b.service || ""} · ${pm}`,
          amount: amt,
          tag: "服務結算"
        });
      });
      topupRows.forEach(t => {
        allIncome.push({
          sortKey: String(t.time || ""),
          title: `${t.time || ""} · ${t.customerName || ""}`,
          detail: `${t.note || "儲值入帳"} · 實際收款 $${Math.max(0, safeMoney(t.cashPaid, 0)).toLocaleString()} · 會員餘額增加 $${Math.max(0, safeMoney(t.pointsChange, 0)).toLocaleString()} · ${t.paymentMethod || "未分類"}`,
          amount: safeMoney(t.cashPaid, 0),
          tag: "儲值收入"
        });
      });
      pkgRows.forEach(t => {
        const pkgCash = Math.max(0, safeMoney(t.cashPaid, 0));
        const pkgStored = Math.max(0, -safeMoney(t.pointsChange, 0));
        const pkgTotal = pkgCash + pkgStored;
        if (pkgCash <= 0) return; // 純儲值扣抵的套票不是當期現金收款，改在套票紀錄／儲值異動查看。
        const payDetail = pkgTotal > 0
          ? `（售出總額 $${pkgTotal.toLocaleString()}；實收 $${pkgCash.toLocaleString()}${pkgStored ? `；儲值扣抵 $${pkgStored.toLocaleString()}` : ""}）`
          : "";
        allIncome.push({
          sortKey: String(t.time || ""),
          title: `${t.time || ""} · ${t.customerName || ""}`,
          detail: `${t.note || "套票"} · ${t.paymentMethod || "未分類"}${payDetail}`,
          amount: pkgCash,
          tag: "套票收款"
        });
      });
      refundRows.forEach(t => {
        allIncome.push({
          sortKey: String(t.time || ""),
          title: `${t.time || ""} · ${t.customerName || ""}`,
          detail: t.note || "消費退回現金",
          amount: safeMoney(t.cashPaid, 0),
          tag: "現金退款"
        });
      });
      allIncome.sort((a, b) => String(b.sortKey).localeCompare(String(a.sortKey)));
      const filteredIncome = allIncome.filter(r => {
        if (!financeDateWithinFilterA(r.sortKey, incomeFilters)) return false;
        if (incomeFilters.type && r.tag !== incomeFilters.type) return false;
        return !incomeFilters.query || `${r.title} ${r.detail} ${r.tag}`.toLowerCase().includes(incomeFilters.query);
      });

      const tagCls = {
        "服務結算": "bg-emerald-50 text-emerald-800",
        "儲值收入": "bg-amber-50 text-amber-800",
        "套票收款": "bg-indigo-50 text-indigo-800",
        "現金退款": "bg-rose-50 text-rose-800"
      };

      const incomeLimit = finListLimit("income");
      const incomeView = filteredIncome.slice(0, incomeLimit);
      incomeContainer.innerHTML = `
        <div class="rounded-xl bg-emerald-50 border border-emerald-100 px-3 py-2 text-[10px] text-emerald-900 mb-2">此處只列現金／轉帳收款及實際退款。儲值扣抵不是現金；套票完整售出額請看「套票紀錄」。</div>
        <div class="text-xs font-extrabold text-[#33241d] mb-1.5">收款明細（顯示 ${Math.min(incomeLimit, filteredIncome.length)}／${filteredIncome.length} 筆 <span class="font-normal text-[#9b8577]">· 全期間 ${allIncome.length} 筆</span>）</div>
        ${filteredIncome.length === 0
          ? `<div class="text-xs text-[#8b7365] py-6 text-center">${allIncome.length ? "沒有符合條件的收款明細，請調整或清除篩選。" : `${periodLabel} 尚無收入紀錄`}</div>`
          : incomeView.map(r => `
            <div class="p-3 rounded-2xl bg-[#fcfaf8] border border-[#eee3d8] flex items-start justify-between gap-2 text-xs">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${tagCls[r.tag] || "bg-stone-100"}">${r.tag}</span>
                  <span class="font-extrabold text-[#33241d]">${esc(r.title)}</span>
                </div>
                <div class="text-[#5c4638] mt-0.5 leading-snug break-words">${esc(r.detail)}</div>
              </div>
              <div class="text-sm font-extrabold ${safeNumber(r.amount, 0) < 0 ? "text-rose-700" : "text-emerald-700"} tabular-nums shrink-0">${safeNumber(r.amount, 0) < 0 ? "-$" : "+$"}${Math.abs(safeMoney(r.amount,0)).toLocaleString()}</div>
            </div>`).join("") + (filteredIncome.length > incomeLimit ? `
            <button type="button" onclick="expandFinList('income')" class="w-full py-2.5 rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f] hover:bg-[#e7dcd0]">載入更多（還有 ${filteredIncome.length - incomeLimit} 筆）</button>` : "")}
      `;

      const expContainer = document.getElementById("expensesListContainer");
      const filteredExp = periodExpenses.filter(ex =>
        financeDateWithinFilterA(ex.date, expenseFilters) &&
        (!expenseFilters.type || String(ex.category || "") === expenseFilters.type) &&
        (!expenseFilters.query || `${ex.category} ${ex.note || ""} ${ex.date || ""}`.toLowerCase().includes(expenseFilters.query))
      );
      expContainer.innerHTML = `
        <div class="p-4 rounded-2xl bg-rose-50 border border-rose-200 mb-2">
          <div class="text-[11px] font-bold text-rose-800">${periodLabel} 總支出（完整期間）</div>
          <div class="text-2xl font-extrabold text-rose-900 tabular-nums mt-1">-$${totalPeriodExp.toLocaleString()}</div>
        </div>
        <div class="text-xs font-extrabold text-[#33241d] mb-1.5">支出明細（顯示 ${filteredExp.length}／${periodExpenses.length} 筆）</div>
        ${filteredExp.length === 0
          ? `<div class="text-xs text-[#8b7365] py-6 text-center">${periodExpenses.length ? "沒有符合條件的支出明細，請調整或清除篩選。" : `${periodLabel} 尚無營運支出紀錄`}</div>`
          : filteredExp.map(ex => `
            <div class="p-3 rounded-2xl bg-[#fcfaf8] border border-[#eee3d8] flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0">
                <span class="px-2 py-0.5 rounded-full bg-[#f3ece5] text-[#6a4f3f] font-bold mr-1.5">${esc(ex.category)}</span>
                <span class="font-bold text-[#33241d]">${esc(ex.date)}</span>
                <div class="text-[#5c4638] mt-0.5">${esc(ex.note || "")}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="font-extrabold text-[#b42318] tabular-nums">-$${safeNumber(ex.amount, 0).toLocaleString()}</span>
                <button type="button" onclick="handleDeleteExpense('${escJs(ex.id)}')" class="text-[11px] text-rose-700 underline">刪除</button>
              </div>
            </div>`).join("")}
      `;

      const refundContainer = document.getElementById("refundsFinanceList");
      if (refundContainer) {
        const rFilters=getFinanceLedgerFilters("refunds");
        const refundItems=refundRows.filter(t=>financeDateWithinFilterA(t.time,rFilters)&&(!rFilters.query||`${t.customerName||""} ${t.note||""} ${t.type||""}`.toLowerCase().includes(rFilters.query)));
        refundContainer.innerHTML=refundItems.length?refundItems.map(t=>`<article class="finance-refund-row"><div class="min-w-0"><div class="flex items-center gap-1.5"><span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[10px] font-extrabold">${esc(t.type||"退款")}</span><strong>${esc(t.customerName||"會員")}</strong></div><div class="mt-1 text-[11px] text-[#6a4f3f]">${esc(t.time||"")} · ${esc(t.note||"請核對原交易")}</div></div><strong class="text-rose-800 tabular-nums">−$${Math.abs(safeMoney(t.cashPaid,0)).toLocaleString()}</strong></article>`).join(""):`<div class="empty-state">${refundRows.length?"無符合條件的退款／沖銷，請調整篩選。":"本期沒有退款／沖銷紀錄"}</div>`;
      }
      const txContainer = document.getElementById("transactionsListContainer");
      const allWalletTx = financeTransactions.filter(t => {
        if (!String(t.time || "").startsWith(periodPrefix)) return false;
        const pts = safeNumber(t.pointsChange, 0);
        const type = String(t.type || "").trim();
        // 儲值異動只列會員餘額事件；零點數的服務收款、套票扣堂等不混入；保留舊版儲值事件列。
        const walletEventTypes = ["儲值入帳", "消費扣儲值", "退儲值金", "轉出儲值金", "轉入儲值金"];
        if (pts === 0 && !walletEventTypes.includes(type)) return false;
        return true;
      }).sort((a, b) => String(b.time || "").localeCompare(String(a.time || "")));
      const periodTx = allWalletTx.filter(t => {
        const label = financeWalletMovementLabelA(t);
        if (!financeDateWithinFilterA(t.time, walletFilters)) return false;
        if (walletFilters.type && label !== walletFilters.type) return false;
        return !walletFilters.query || `${t.customerName || ""} ${label} ${t.type || ""} ${t.note || ""} ${t.paymentMethod || ""}`.toLowerCase().includes(walletFilters.query);
      });
      if (periodTx.length === 0) {
        txContainer.innerHTML = `<div class="text-xs text-[#8b7365] py-6 text-center">${allWalletTx.length ? "沒有符合條件的儲值異動，請調整或清除篩選。" : `${isYear ? `${targetYear}年` : targetYm} 尚無儲值金異動紀錄`}</div>`;
      } else {
        const topupLimit = finListLimit("topup");
        const topupView = periodTx.slice(0, topupLimit);
        txContainer.innerHTML = `<div class="rounded-xl bg-sky-50 border border-sky-100 px-3 py-2 text-[10px] leading-relaxed text-sky-900 mb-2">此清單只列會員儲值餘額實際增減。以儲值購買套票會標示「儲值扣抵｜購買套票」；套票售價與銷售明細仍在「套票紀錄」，不會重複計成現金收入。</div><div class="text-xs font-extrabold text-[#33241d] mb-1.5">儲值異動（顯示 ${Math.min(topupLimit, periodTx.length)}／${periodTx.length} 筆 <span class="font-normal text-[#9b8577]">· 全期間 ${allWalletTx.length} 筆</span>）</div>` + topupView.map(t => {
          const pts = safeNumber(t.pointsChange, 0);
          const movementLabel = financeWalletMovementLabelA(t);
          const cashPaid = Math.max(0, safeMoney(t.cashPaid, 0));
          const topupBonus = String(t.type || "") === "儲值入帳" ? Math.max(0, pts - cashPaid) : 0;
          const topupMeta = String(t.type || "") === "儲值入帳"
            ? `<div class="text-[10px] text-sky-800 mt-0.5">實收 $${cashPaid.toLocaleString()}（儲值入帳 $${Math.max(0, pts).toLocaleString()}${topupBonus ? `，含贈點 $${topupBonus.toLocaleString()}` : ""}） · ${esc(t.paymentMethod || "未分類")}</div>`
            : "";
          return `
            <div class="wallet-movement-item p-3 rounded-2xl bg-[#fcfaf8] border border-[#eee3d8] flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0 flex-1">
                <div class="font-extrabold text-[#33241d]">${esc(t.customerName || "會員")} · <span class="text-[#8c5e43]">${esc(movementLabel)}</span></div>
                <div class="text-[11px] text-[#8b7365] mt-0.5 break-words">${esc(t.time)}${t.note ? ` · ${esc(t.note)}` : ""}</div>
                ${topupMeta}
              </div>
              <div class="text-right shrink-0">
                <div class="font-extrabold tabular-nums ${pts >= 0 ? "text-emerald-700" : "text-[#b42318]"}">
                  ${pts >= 0 ? "+$" : "-$"}${Math.abs(pts).toLocaleString()}
                </div>
                <div class="text-[10px] text-[#7c6557]">異動後餘額 $${safeNumber(t.balanceAfter, 0).toLocaleString()}</div>
              </div>
            </div>
          `;
        }).join("") + (periodTx.length > topupLimit ? `
          <button type="button" onclick="expandFinList('topup')" class="w-full py-2.5 rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f] mt-1">載入更多（還有 ${periodTx.length - topupLimit} 筆）</button>` : "");
      }
    }

    async function handleDeleteCoupon(couponId) {
      if (!confirm("確定要「永久刪除」此張優惠券嗎？刪除後不會留下作廢紀錄，僅適用於誤發。")) return;
      try {
        setLoading(true, "刪除優惠券中...");
        const snap = await apiPost({ action: "deleteCouponAdmin", password: state.adminPassword, couponId });
        await applyMutationResult(snap);
        showToast("已刪除該優惠券（無留存紀錄）");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    async function handleAddExpense(e) {
      e.preventDefault();
      const payload = {
        date: document.getElementById("exp_date").value,
        category: document.getElementById("exp_category").value,
        amount: safeNumber(document.getElementById("exp_amount").value, 0),
        note: document.getElementById("exp_note").value.trim()
      };
      const btn = document.getElementById("exp_submitBtn");
      try {
        setButtonBusy(btn, true, "新增中...");
        setLoading(true, "新增支出中...");
        const snap = await apiPost({ action: "addExpenseAdmin", password: state.adminPassword, payload });
        applyAdminSnapshot(snap);
        document.getElementById("exp_amount").value = "";
        document.getElementById("exp_note").value = "";
        showToast("已新增營運支出");
      } catch (err) {
        showToast(err.message || "新增失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleDeleteExpense(expenseId) {
      if (!confirm("確定要刪除此筆支出紀錄嗎？")) return;
      try {
        setLoading(true, "刪除支出中...");
        const snap = await apiPost({ action: "deleteExpenseAdmin", password: state.adminPassword, expenseId });
        applyAdminSnapshot(snap);
        showToast("已刪除支出紀錄");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== 分頁 5-A：服務與產品價目 ==================== */
    function selectCatalogCategory(catKey) {
      state.selectedCatalogCategory = catKey;
      renderCatalogTab();
    }

    function renderCatalogTab() {
      const catBar = document.getElementById("catalogCategoryBar");
      const container = document.getElementById("catalogGroupedContainer");
      const datalist = document.getElementById("catalogCategoryDatalist");

      const grouped = {};
      state.catalog.forEach(item => {
        const cat = String(item.category || "其他").trim();
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(item);
      });

      const categories = Object.keys(grouped);
      datalist.innerHTML = categories.map(c => `<option value="${esc(c)}"></option>`).join("");

      if (state.selectedCatalogCategory !== "ALL" && !grouped[state.selectedCatalogCategory]) {
        state.selectedCatalogCategory = "ALL";
      }

      if (categories.length === 0) {
        catBar.innerHTML = `<span class="text-xs text-[#8b7365]">尚未建立分類</span>`;
        container.innerHTML = `<div class="col-span-full text-center py-8 text-xs text-[#8b7365] glass-card rounded-2xl">尚未建立任何服務或產品項目</div>`;
        return;
      }

      const pillsHtml = [
        `<button type="button" onclick="selectCatalogCategory('ALL')" class="px-3.5 py-2 rounded-xl text-xs font-extrabold border transition flex items-center gap-1.5 ${
          state.selectedCatalogCategory === "ALL" ? "cat-pill-active" : "cat-pill-inactive hover:bg-[#f6efe8]"
        }">
          <span>全部總覽</span>
          <span class="px-1.5 py-0.2 rounded-full text-[10px] ${state.selectedCatalogCategory === "ALL" ? "bg-white/25 text-white" : "bg-[#efe5da] text-[#6a4f3f]"}">${state.catalog.length}</span>
        </button>`
      ];

      categories.forEach(cat => {
        const isSelected = state.selectedCatalogCategory === cat;
        const count = grouped[cat].length;
        pillsHtml.push(`
          <button type="button" onclick="selectCatalogCategory('${escJs(cat)}')" class="px-3.5 py-2 rounded-xl text-xs font-bold border transition flex items-center gap-1.5 ${
            isSelected ? "cat-pill-active" : "cat-pill-inactive hover:bg-[#f6efe8]"
          }">
            <span>${esc(cat)}</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] ${isSelected ? "bg-white/25 text-white" : "bg-[#efe5da] text-[#6a4f3f]"}">${count}</span>
          </button>
        `);
      });
      catBar.innerHTML = pillsHtml.join("");

      const visibleCategories = state.selectedCatalogCategory === "ALL"
        ? categories
        : [state.selectedCatalogCategory];

      container.innerHTML = visibleCategories.map(cat => {
        const items = grouped[cat];
        const isProductCat = cat.indexOf("產品") !== -1;
        return `
          <div class="glass-card rounded-3xl overflow-hidden flex flex-col justify-between ${state.selectedCatalogCategory !== "ALL" ? "md:col-span-2" : ""}">
            <div class="px-4 py-3.5 bg-gradient-to-r from-[#f8f1ea] to-[#fcf8f4] border-b border-[#eadbc9] flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="w-2.5 h-2.5 rounded-full ${isProductCat ? "bg-[#3a2a22]" : "bg-[#8c5e43]"}"></span>
                <h3 class="font-extrabold text-sm text-[#33241d]">${esc(cat)}</h3>
                <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-white text-[#7c6557] border border-[#e6d6c6]">${items.length} 項</span>
              </div>
              <button type="button" onclick="openCatalogModal('', '${escJs(cat)}', '${isProductCat ? "產品" : "服務"}')" class="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-white border border-[#decbb9] text-[#6a4f3f] hover:bg-[#f5eee7]">
                + 新增到此分類
              </button>
            </div>

            <div class="divide-y divide-[#f2e8df]">
              ${items.map(item => {
                const isProd = item.itemType === "產品" || safeNumber(item.duration, 0) === 0;
                const priceNum = safeNumber(item.price, 0);
                return `
                  <div class="px-4 py-3 flex items-center justify-between gap-3 text-xs hover:bg-[#fcf9f5] transition">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-extrabold text-sm text-[#33241d]">${esc(item.name)}</span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${isProd ? "bg-amber-100 text-amber-800" : "bg-[#f3ece5] text-[#6a4f3f]"}">
                          ${isProd ? "產品" : `${safeNumber(item.duration, 0)} 分鐘`}
                        </span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${item.customerVisible ? "bg-emerald-50 text-emerald-700 border border-emerald-200" : "bg-stone-100 text-stone-500"}">
                          ${item.customerVisible ? "客戶可見" : "客戶隱藏"}
                        </span>
                        ${!item.active ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700">已停用</span>` : ""}
                      </div>
                      <div class="text-[#6d5648]">
                        售價 <strong class="text-sm text-[#8c5e43] tabular-nums">$${priceNum.toLocaleString()}</strong>
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <button type="button" onclick="openCatalogModal('${escJs(item.id)}')" class="px-3 py-1.5 rounded-xl bg-[#f4ece4] text-[#5c4638] font-bold hover:bg-[#e8ddd0]">編輯</button>
                      <button type="button" onclick="handleDeleteCatalog('${escJs(item.id)}')" class="px-2.5 py-1.5 rounded-xl bg-[#fdf2f2] text-[#b42318] font-bold hover:bg-[#fae3e3]">刪除</button>
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }).join("");
    }

    function onCatalogItemTypeChange() {
      const t = document.getElementById("cat_itemType").value;
      const durEl = document.getElementById("cat_duration");
      if (t === "產品" && safeNumber(durEl.value, 0) > 0) {
        durEl.value = 0;
      } else if (t === "服務" && safeNumber(durEl.value, 0) === 0) {
        durEl.value = 60;
      }
    }

    function openCatalogModal(itemId = "", prefillCategory = "", prefillType = "服務") {
      const item = itemId ? state.catalog.find(x => String(x.id) === String(itemId)) : null;
      const isProduct = item ? (item.itemType === "產品") : (prefillType === "產品");

      document.getElementById("catalogModalTitle").textContent = item
        ? `編輯${isProduct ? "產品" : "服務項目"}`
        : `新增${isProduct ? "販售產品" : "服務課程"}`;
      document.getElementById("cat_nameLabel").textContent = isProduct ? "產品名稱 *" : "服務項目名稱 *";

      document.getElementById("cat_id").value = item ? item.id : "";
      document.getElementById("cat_category").value = item
        ? item.category
        : (prefillCategory || (state.selectedCatalogCategory !== "ALL" ? state.selectedCatalogCategory : (isProduct ? "產品" : "熱蠟")));
      document.getElementById("cat_name").value = item ? item.name : "";
      document.getElementById("cat_price").value = item ? safeNumber(item.price, 0) : "";
      document.getElementById("cat_duration").value = item ? safeNumber(item.duration, 0) : (isProduct ? 0 : 60);
      document.getElementById("cat_itemType").value = item ? (item.itemType || "服務") : prefillType;
      document.getElementById("cat_customerVisible").checked = item ? !!item.customerVisible : true;
      document.getElementById("cat_active").checked = item ? !!item.active : true;
      document.getElementById("catalogModal").classList.remove("hidden");
    }

    function closeCatalogModal() {
      document.getElementById("catalogModal").classList.add("hidden");
    }

    async function handleSaveCatalog(e) {
      e.preventDefault();
      const item = {
        id: document.getElementById("cat_id").value,
        category: document.getElementById("cat_category").value.trim(),
        name: document.getElementById("cat_name").value.trim(),
        price: safeNumber(document.getElementById("cat_price").value, 0),
        duration: safeNumber(document.getElementById("cat_duration").value, 0),
        itemType: document.getElementById("cat_itemType").value,
        customerVisible: document.getElementById("cat_customerVisible").checked,
        active: document.getElementById("cat_active").checked
      };
      const btn = document.getElementById("cat_submitBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "儲存價目中...");
        await saveCatalogToFirestore_(item);
        closeCatalogModal();
        showToast("已儲存項目");
      } catch (err) {
        showToast(err.message || "儲存失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleDeleteCatalog(itemId) {
      if (!confirm("確定要刪除此項目嗎？")) return;
      try {
        setLoading(true, "刪除項目中...");
        await deleteCatalogFromFirestore_(itemId);
        showToast("已刪除項目");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== 分頁 5-B：禁約時段設定 ==================== */
    function changeBlockedCalendarMonth(delta) {
      const d = new Date(state.blockedCalYear, state.blockedCalMonth + delta, 1);
      state.blockedCalYear = d.getFullYear();
      state.blockedCalMonth = d.getMonth();
      renderBlockedSlotsTab();
    }

    function renderBlockedSlotsTab() {
      const y = state.blockedCalYear;
      const m = state.blockedCalMonth;
      const ymPrefix = `${y}-${String(m + 1).padStart(2, "0")}`;
      document.getElementById("blockedCalMonthTitle").textContent = `${y}年 ${m + 1}月`;
      document.getElementById("blockedMonthListTitle").textContent = `🚫 ${y}年${m + 1}月 禁約時段清單`;

      const firstDay = new Date(y, m, 1).getDay();
      const daysInMonth = new Date(y, m + 1, 0).getDate();
      const grid = document.getElementById("blockedCalendarGrid");
      const cells = [];

      for (let i = 0; i < firstDay; i++) {
        cells.push(`<div class="min-h-[82px] rounded-xl bg-[#faf7f4]/50"></div>`);
      }

      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${ymPrefix}-${String(day).padStart(2, "0")}`;
        const dayBlocks = state.blockedSlots
          .filter(blk => blk.date === dateStr)
          .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")));
        const fullBlock = dayBlocks.find(blk => blk.fullDay);
        const partials = dayBlocks.filter(blk => !blk.fullDay);

        let cardCls = "bg-[#fcfaf8] border-[#ede1d5] hover:bg-[#f6efe8]";
        if (fullBlock) {
          cardCls = "cal-full-blocked border-red-400 hover:border-red-600";
        } else if (partials.length > 0) {
          cardCls = "bg-amber-50/80 border-amber-300 hover:bg-amber-100/70";
        }

        let badgeHtml = "";
        if (fullBlock) {
          badgeHtml = `
            <div class="w-full px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-extrabold truncate">
              🚫 整天禁約
            </div>
            ${fullBlock.reason ? `<div class="text-[10px] text-red-800 font-semibold truncate w-full px-0.5">${esc(fullBlock.reason)}</div>` : ""}
          `;
        } else if (partials.length > 0) {
          badgeHtml = partials.slice(0, 2).map(p => `
            <div class="w-full px-1 py-0.5 rounded bg-amber-200/90 text-amber-950 text-[10px] font-extrabold truncate tabular-nums">
              🚫 ${esc(p.startTime)}-${esc(p.endTime)}
            </div>
          `).join("") + (partials.length > 2 ? `<div class="text-[9px] font-bold text-amber-800">+${partials.length - 2}筆</div>` : "");
        } else {
          badgeHtml = `<div class="text-[10px] text-[#a79284] mt-1">點此設定</div>`;
        }

        cells.push(`
          <button type="button" onclick="openBlockedModal('${dateStr}')" class="min-h-[84px] p-1.5 rounded-xl border flex flex-col items-start justify-start text-left transition overflow-hidden ${cardCls}">
            <div class="w-full flex items-center justify-between mb-1">
              <span class="text-xs font-extrabold ${fullBlock ? "text-red-700" : partials.length > 0 ? "text-amber-900" : "text-[#3a2a22]"}">${day}</span>
              ${dayBlocks.length > 0 ? `<span class="text-[9px] font-extrabold px-1 rounded ${fullBlock ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-800"}">${dayBlocks.length}</span>` : ""}
            </div>
            <div class="w-full space-y-1">${badgeHtml}</div>
          </button>
        `);
      }
      grid.innerHTML = cells.join("");

      const monthBlocks = state.blockedSlots
        .filter(blk => String(blk.date || "").startsWith(ymPrefix))
        .sort((a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));

      const container = document.getElementById("blockedSlotsListContainer");
      if (monthBlocks.length === 0) {
        container.innerHTML = `<div class="text-center py-8 text-xs text-[#8b7365] bg-[#fcfaf8] rounded-2xl border border-dashed border-[#e5d8ca]">本月目前沒有設定任何禁約時段</div>`;
        return;
      }

      container.innerHTML = monthBlocks.map(blk => `
        <div class="p-3 rounded-2xl ${blk.fullDay ? "bg-red-50/70 border border-red-200" : "bg-[#fcfaf8] border border-[#eee3d8]"} flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-extrabold text-sm text-[#33241d]">${esc(blk.date)}</span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold ${blk.fullDay ? "bg-red-600 text-white" : "bg-amber-100 text-amber-900"}">
                ${blk.fullDay ? "整天禁約" : `${esc(blk.startTime)} - ${esc(blk.endTime)}`}
              </span>
            </div>
            <div class="text-[#5c4638] mt-1 font-semibold truncate">${esc(blk.reason || "不可預約")}</div>
          </div>
          <button type="button" onclick="handleDeleteBlocked('${escJs(blk.id)}')" class="px-2.5 py-1 rounded-xl bg-white border border-rose-200 text-[#b42318] font-bold hover:bg-rose-50 shrink-0">刪除</button>
        </div>
      `).join("");
    }

    async function openBlockedModal(prefillDate = null) {
      if (!await requireAdminFirestoreData_(["blockedSlots"], "載入禁約資料...")) return;
      document.getElementById("blk_date").value = prefillDate || state.selectedDate || formatTodayStr();
      document.getElementById("blk_fullDay").checked = false;
      document.getElementById("blk_startTime").value = "09:00";
      document.getElementById("blk_endTime").value = "18:00";
      document.getElementById("blk_reason").value = "";
      toggleBlockedTimeInputs();
      renderBlockedModalExistingDateSlots();
      document.getElementById("blockedModal").classList.remove("hidden");
    }

    function closeBlockedModal() {
      document.getElementById("blockedModal").classList.add("hidden");
    }

    function renderBlockedModalExistingDateSlots() {
      const dateStr = document.getElementById("blk_date").value;
      const box = document.getElementById("blk_existingDateSlots");
      const existing = state.blockedSlots.filter(blk => blk.date === dateStr);
      if (existing.length === 0) {
        box.innerHTML = "";
        return;
      }
      box.innerHTML = `
        <div class="p-2.5 rounded-xl bg-red-50 border border-red-200 space-y-1.5">
          <div class="font-extrabold text-red-800">🚫 ${esc(dateStr)} 已設定的禁約（可點刪除解除）：</div>
          ${existing.map(blk => `
            <div class="flex items-center justify-between gap-2 bg-white px-2.5 py-1.5 rounded-lg border border-red-100">
              <span class="font-bold text-[#33241d]">${blk.fullDay ? "整天禁約" : `${esc(blk.startTime)}-${esc(blk.endTime)}`}（${esc(blk.reason || "不可預約")}）</span>
              <button type="button" onclick="handleDeleteBlocked('${escJs(blk.id)}', true)" class="text-rose-700 font-bold underline">刪除</button>
            </div>
          `).join("")}
        </div>
      `;
    }

    function toggleBlockedTimeInputs() {
      const isFull = document.getElementById("blk_fullDay").checked;
      document.getElementById("blk_startTime").disabled = isFull;
      document.getElementById("blk_endTime").disabled = isFull;
    }

    async function handleSaveBlockedSlot(e) {
      e.preventDefault();
      const payload = {
        date: document.getElementById("blk_date").value,
        fullDay: document.getElementById("blk_fullDay").checked,
        startTime: document.getElementById("blk_startTime").value,
        endTime: document.getElementById("blk_endTime").value,
        reason: document.getElementById("blk_reason").value.trim() || "不可預約"
      };
      const btn = document.getElementById("blk_submitBtn");
      try {
        setButtonBusy(btn, true, "儲存中...");
        setLoading(true, "設定禁約時段中...");
        await saveBlockedToFirestore_(payload);
        closeBlockedModal();
        showToast("已新增禁止預約時段，首頁月曆已同步標示");
      } catch (err) {
        showToast(err.message || "新增失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    async function handleDeleteBlocked(blockId, keepModalOpen = false) {
      if (!confirm("確定要刪除此筆禁約時段嗎？")) return;
      try {
        setLoading(true, "刪除禁約中...");
        await deleteBlockedFromFirestore_(blockId);
        if (keepModalOpen) {
          renderBlockedModalExistingDateSlots();
        }
        showToast("已刪除禁約時段");
      } catch (err) {
        showToast(err.message || "刪除失敗", true);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== 客戶端視圖 ==================== */
    function openCustomerPortalPreview() {
      const base = getFrontendBaseUrl();
      const firstCid = state.customers.length > 0 ? state.customers[0].id : "";
      const url = firstCid ? `${base}?cid=${encodeURIComponent(firstCid)}` : `${base}?mode=customer`;
      window.open(url, "_blank");
    }

    let liffInitPromise = null;
    let customerPortalInitPromise = null;

    function getCustomerLoginRedirectUri() {
      const url = new URL(window.location.href);
      url.search = "";
      url.hash = "";
      url.searchParams.set("mode", "customer");
      if (state.portalCid) url.searchParams.set("cid", state.portalCid);
      if (state.portalForceRebind) url.searchParams.set("rebind", "1");
      if (state.portalInviteToken) url.searchParams.set("invite", state.portalInviteToken);
      return url.toString();
    }

    async function ensureLiffInitialized() {
      if (!window.liff) {
        await loadExternalScriptOnce_("https://static.line-scdn.net/liff/edge/2/sdk.js");
      }
      if (!window.liff || typeof window.liff.init !== "function") {
        throw new Error("LINE 登入元件載入失敗，請重新整理頁面後再試。");
      }
      if (!liffInitPromise) {
        // 共用同一個初始化 Promise；若初始化失敗，清除 Promise 以便使用者重試。
        liffInitPromise = window.liff.init({ liffId: "2012824784-i6kSt5ow" })
          .catch((err) => {
            liffInitPromise = null;
            throw err;
          });
      }
      await liffInitPromise;
    }

    async function initCustomerPortal() {
      if (customerPortalInitPromise) return customerPortalInitPromise;

      customerPortalInitPromise = (async () => {
        document.getElementById("adminLoginPage").classList.add("hidden");
        document.getElementById("adminView").classList.add("hidden");
          try { const _w = document.getElementById("adminMainNavWrap"); if (_w) _w.classList.add("hidden"); } catch (_) {}
        document.getElementById("adminHeaderActions").classList.add("hidden");
        document.getElementById("customerView").classList.remove("hidden");
        document.getElementById("modeSubtitle").textContent = "LINE 會員登入中...";

        try {
          await ensureLiffInitialized();

          if (!window.liff.isLoggedIn()) {
            // LINE 內建 LIFF 瀏覽器會由 liff.init() 自動完成登入，不可再呼叫 liff.login()。
            // 只有外部瀏覽器才需要主動導向 LINE Login，避免重複登入／重新導向循環。
            if (window.liff.isInClient()) {
              throw new Error("LINE 內建瀏覽器尚未完成登入。請關閉此頁面後，重新點選 LINE 預約連結；若仍失敗，請確認 LINE Login Channel 測試權限。");
            }
            window.liff.login({ redirectUri: getCustomerLoginRedirectUri() });
            return;
          }

          const idToken = window.liff.getIDToken();
          if (!idToken) {
            throw new Error("無法取得 LINE 身分識別憑證，請重新登入後再試。");
          }

          state.portalLineIdToken = idToken;
          // 優先取 LIFF 已解碼的 ID Token claims，避免額外等待 getProfile() 網路請求。
          // 後端仍會向 LINE 驗證完整 ID Token；前端 claims 僅用於顯示／相容欄位。
          let claims = null;
          try {
            claims = typeof window.liff.getDecodedIDToken === "function"
              ? window.liff.getDecodedIDToken()
              : null;
          } catch (_) { claims = null; }
          if (claims && claims.sub) {
            state.portalLineUserId = String(claims.sub || "");
            state.portalLineDisplayName = sanitizeLineDisplayName(claims.name || "");
          } else {
            const profile = await window.liff.getProfile();
            state.portalLineUserId = profile.userId || "";
            state.portalLineDisplayName = sanitizeLineDisplayName(profile.displayName || "");
          }
          document.getElementById("modeSubtitle").textContent = "貴賓專屬服務頁面";
          await loadCustomerPortalData();
        } catch (err) {
          console.error("[馥語美學] LIFF 客戶端初始化失敗：", err);
          document.getElementById("modeSubtitle").textContent = "LINE 登入尚未完成";
          showToast(err && err.message ? err.message : "LINE 登入初始化失敗，請重新從 LIFF 連結開啟。", true);
        }
      })();

      return customerPortalInitPromise;
    }

    async function loadCustomerPortalData() {
      const diagnosticStartedAt = loginPerfNow_();
      const diagnosticStartedWall = new Date().toISOString();
      try {
        setLoading(true, "載入您的專屬美學資料...");
        const data = await apiPost({
          action: "getCustomerPortalData",
          cid: state.portalCid,
          lineUserId: state.portalLineUserId,
          lineDisplayName: state.portalLineDisplayName,
          forceRebind: state.portalForceRebind,
          inviteToken: state.portalInviteToken
        });
        state.portalForceRebind = false;
        state.portalData = data;
        state.portalHistoryLoaded = false;
        state.portalHistoryPromise = null;
        state.portalSignatureLoaded = false;
        state.portalSignaturePromise = null;
        state.portalOnboardingRequired = !!data.onboardingRequired;
        if (state.portalOnboardingRequired && !state.portalOnboardingFormInitialized) {
          state.portalOnboardingNoticeReadToEnd = false;
          state.portalOnboardingNoticeAccepted = false;
          state.qAnswers = {};
        }
        if (!state.portalOnboardingRequired) {
          state.portalOnboardingNoticeReadToEnd = false;
          state.portalOnboardingNoticeAccepted = false;
          state.portalOnboardingFormInitialized = false;
        }
        if (Array.isArray(data.consultQuestions)) state.consultQuestions = data.consultQuestions;
        if (data.customer && data.customer.id) {
          state.portalCid = data.customer.id;
        }
        renderCustomerPortalView();
        const diagnosticBookings = Array.isArray(data.bookings) ? data.bookings : [];
        const diagnosticStatuses = {};
        diagnosticBookings.forEach((booking) => {
          const status = String(booking && booking.status || "(空)").trim() || "(空)";
          diagnosticStatuses[status] = (diagnosticStatuses[status] || 0) + 1;
        });
        window.__fuyuCustomerPortalDiagnostics = {
          startedAt: diagnosticStartedWall,
          totalMs: Math.round(loginPerfNow_() - diagnosticStartedAt),
          bookingReadSource: String(data.bookingReadSource || "unknown"),
          bookingCount: diagnosticBookings.length,
          statusCounts: diagnosticStatuses
        };
        console.info("[馥語效能] 會員頁載入", window.__fuyuCustomerPortalDiagnostics);
      } catch (err) {
        window.__fuyuCustomerPortalDiagnostics = {
          startedAt: diagnosticStartedWall,
          totalMs: Math.round(loginPerfNow_() - diagnosticStartedAt),
          ok: false,
          errorName: String(err && err.name || "Error")
        };
        showToast(err.message || "載入會員資料失敗", true);
      } finally {
        setLoading(false);
      }
    }

    function toggleSelfRebindBox() {
      document.getElementById("selfRebindForm").classList.toggle("hidden");
    }

    async function handleSelfRebindSubmit(e) {
      e.preventDefault();
      if (!state.portalLineUserId) {
        showToast("請從 LINE 官方帳號內開啟連結，才能自動取得您的新 LINE 帳號進行串連喔！", true);
        return;
      }
      const btn = document.getElementById("rb_submitBtn");
      try {
        setButtonBusy(btn, true, "驗證中...");
        setLoading(true, "正在驗證並串連您的原有會員資料...");
        const res = await apiPost({
          action: "rebindCustomerLineSelf",
          payload: {
            name: document.getElementById("rb_name").value.trim(),
            phone: document.getElementById("rb_phone").value.trim(),
            lineUserId: state.portalLineUserId,
            lineDisplayName: state.portalLineDisplayName
          }
        });
        state.portalCid = res.cid;
        document.getElementById("selfRebindForm").classList.add("hidden");
        await loadCustomerPortalData();
        showToast("已成功串連您的原有會員資料！");
      } catch (err) {
        showToast(err.message || "串連失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    function handleCustomerOnboardingNoticeScroll() {
      const box = document.getElementById("customerOnboardingNoticeScroll");
      if (!box || state.portalOnboardingNoticeReadToEnd) return;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 8) {
        state.portalOnboardingNoticeReadToEnd = true;
        const check = document.getElementById("customerOnboardingNoticeCheck");
        if (check) check.disabled = false;
        const hint = document.getElementById("customerOnboardingScrollHint");
        if (hint) hint.textContent = "已閱讀至最底部，請勾選確認後繼續。";
        updateCustomerOnboardingContinueButton();
      }
    }

    function updateCustomerOnboardingContinueButton() {
      const check = document.getElementById("customerOnboardingNoticeCheck");
      const btn = document.getElementById("customerOnboardingContinueBtn");
      if (btn) btn.disabled = !(state.portalOnboardingNoticeReadToEnd && check && check.checked);
    }

    function continueCustomerOnboarding() {
      const check = document.getElementById("customerOnboardingNoticeCheck");
      if (!state.portalOnboardingNoticeReadToEnd || !check || !check.checked) {
        showToast("請先閱讀完整注意事項並勾選確認", true);
        return;
      }
      state.portalOnboardingNoticeAccepted = true;
      renderCustomerOnboardingView(state.portalData || {});
      const form = document.getElementById("customerConsultSection");
      if (form) form.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    function renderCustomerOnboardingView(data) {
      const gate = document.getElementById("customerOnboardingGate");
      const profile = document.getElementById("customerProfileCard");
      const tabs = document.getElementById("customerSubTabs");
      const notice = document.getElementById("customerNoticeSection");
      const history = document.getElementById("customerHistorySection");
      const consult = document.getElementById("customerConsultSection");
      const booking = document.getElementById("customerBookSection");
      if (gate) gate.classList.remove("hidden");
      if (profile) profile.classList.add("hidden");
      if (tabs) tabs.classList.add("hidden");
      if (notice) notice.classList.add("hidden");
      if (history) history.classList.add("hidden");
      if (booking) booking.classList.add("hidden");

      const hasCustomer = !!(data.customer && data.customer.id);
      const rebind = document.getElementById("customerRebindBanner");
      if (rebind) rebind.classList.toggle("hidden", hasCustomer || !state.portalLineUserId);

      const noticeText = (data.siteSettings && data.siteSettings.noticeText) || DEFAULT_NOTICE_TEXT;
      const noticeBox = document.getElementById("customerOnboardingNoticeText");
      if (noticeBox) noticeBox.textContent = noticeText;

      const scrollBox = document.getElementById("customerOnboardingNoticeScroll");
      if (scrollBox && !state.portalOnboardingNoticeReadToEnd) {
        const check = document.getElementById("customerOnboardingNoticeCheck");
        if (check) { check.checked = false; check.disabled = true; }
        const hint = document.getElementById("customerOnboardingScrollHint");
        if (scrollBox.scrollHeight <= scrollBox.clientHeight + 8) {
          state.portalOnboardingNoticeReadToEnd = true;
          if (check) check.disabled = false;
          if (hint) hint.textContent = "注意事項已完整顯示，請勾選確認後繼續。";
        } else if (hint) {
          hint.textContent = "請將注意事項滑動至最底部，閱讀完成後才能勾選確認。";
        }
      }
      updateCustomerOnboardingContinueButton();

      if (consult) consult.classList.toggle("hidden", !state.portalOnboardingNoticeAccepted);
      const hiddenNotice = document.getElementById("customerConsultHiddenNotice");
      const lockedCard = document.getElementById("customerConsultLockedCard");
      const formBox = document.getElementById("customerConsultFormBox");
      if (hiddenNotice) hiddenNotice.classList.add("hidden");
      if (lockedCard) lockedCard.classList.add("hidden");
      if (formBox) formBox.classList.remove("hidden");

      const cancelBtn = document.getElementById("cancelConsultEditBtn");
      if (cancelBtn) cancelBtn.classList.add("hidden");
      const headerTitle = document.getElementById("consultFormHeaderTitle");
      if (headerTitle) headerTitle.textContent = "首次使用會員資料與諮詢表";

      if (!state.portalOnboardingFormInitialized) {
        const name = document.getElementById("cf_name");
        const nickname = document.getElementById("cf_nickname");
        const phone = document.getElementById("cf_phone");
        const birthday = document.getElementById("cf_birthday");
        const address = document.getElementById("cf_address");
        if (name) name.value = state.portalLineDisplayName || "";
        if (nickname) nickname.value = "";
        if (phone) phone.value = "";
        if (birthday) birthday.value = "";
        if (address) address.value = "";
        state.qAnswers = {};
        state.portalOnboardingFormInitialized = true;
      }
      renderConsultationQuestionnaire();
    }

    function renderCustomerPortalView() {
      const data = state.portalData || {};
      const onboardingGate = document.getElementById("customerOnboardingGate");
      if (data.onboardingRequired) {
        renderCustomerOnboardingView(data);
        return;
      }
      if (onboardingGate) onboardingGate.classList.add("hidden");
      const cust = data.customer;
      const cons = data.consultation;
      const isHidden = !!data.consultationHidden;
      const coupons = getVisibleCoupons(data.coupons || []);
      const packages = data.packages || [];
      const bookings = data.bookings || [];
      const catalog = data.catalog || [];

      if (state.portalLineUserId && !cust) {
        document.getElementById("customerRebindBanner").classList.remove("hidden");
      } else {
        document.getElementById("customerRebindBanner").classList.add("hidden");
      }

      const profileCard = document.getElementById("customerProfileCard");
      if (cust) {
        profileCard.classList.remove("hidden");
        const completedCount = bookings.filter(b => b.status === "已完成").length;
        const effectiveVisits = Math.max(completedCount, safeNumber(cust.visitCount, 0));

        const displayName = sanitizeLineDisplayName(cust.lineDisplayName)
          || state.portalLineDisplayName
          || cust.nickname
          || cust.name
          || "貴賓";
        const bdayRaw = String(cust.birthday || "").trim();
        let bdayMD = "未填";
        if (/^\d{4}-\d{2}-\d{2}$/.test(bdayRaw)) {
          bdayMD = bdayRaw.slice(5, 7) + "/" + bdayRaw.slice(8, 10);
        } else if (bdayRaw) {
          bdayMD = bdayRaw;
        }
        document.getElementById("custPortalName").innerHTML = `<span class="text-xl sm:text-2xl font-extrabold tracking-wide text-[#33241d]">${esc(displayName)}</span>${cust.nickname && cust.nickname !== displayName ? `<span class="inline-flex items-center align-middle ml-2 px-2.5 py-1 rounded-full bg-[#f5eee7] border border-[#eadbc9] text-[11px] font-semibold text-[#8c6b54]">${esc(cust.nickname)}</span>` : ""}`;
        document.getElementById("custPortalMeta").textContent = `${cust.contact || "尚無電話"} · 生日：${bdayMD}`;
        const bal = safeNumber(cust.balance, 0);
        const balWrap = document.getElementById("custPortalBalanceWrap");
        if (balWrap) {
          if (bal > 0) {
            balWrap.classList.remove("hidden");
            document.getElementById("custPortalBalance").textContent = `$${bal.toLocaleString()}`;
          } else {
            balWrap.classList.add("hidden");
          }
        }
        document.getElementById("custPortalVisits").textContent = `累計來店 ${effectiveVisits} 次`;

        // 客戶端顯示套票剩餘堂數
        const pkgEl = document.getElementById("custPortalPackages");
        const activePkgs = packages.filter(p => safeNumber(p.remainingSessions, 0) > 0);
        if (activePkgs.length > 0) {
          pkgEl.classList.remove("hidden");
          pkgEl.innerHTML = `
            <div class="text-xs font-bold text-[#4a382f] mb-1.5">🎫 我的套票方案</div>
            <div class="portal-package-list">
              ${activePkgs.map(p => `
                <div class="portal-package-item">
                  <span class="portal-package-name">${esc(p.name)}</span>
                  <div class="portal-package-meta">
                    <span class="px-2 py-0.5 rounded-full bg-indigo-600 text-white text-[11px] font-extrabold">剩 ${safeNumber(p.remainingSessions, 0)}/${safeNumber(p.totalSessions, 3)} 堂</span>
                    ${p.expiresDate ? `<span class="text-[10px] text-indigo-700">效期至 ${esc(p.expiresDate)}</span>` : ""}
                  </div>
                </div>
              `).join("")}
            </div>
          `;
        } else {
          pkgEl.classList.add("hidden");
          pkgEl.innerHTML = "";
        }

        const todayStr = formatTodayStr();
        const availCoupons = coupons.filter(cp => cp.status === "可使用" && (!cp.expiresDate || cp.expiresDate >= todayStr));
        const cpEl = document.getElementById("custPortalCoupons");
        if (availCoupons.length === 0) {
          cpEl.classList.add("hidden");
          cpEl.innerHTML = "";
        } else {
          cpEl.classList.remove("hidden");
          cpEl.innerHTML = `<div class="text-xs font-bold text-[#4a382f] mb-1.5">🎟️ 我的可用優惠券（${availCoupons.length} 張）</div>` +
            `<div class="flex flex-wrap gap-1.5">${availCoupons.map(cp => `
                <span class="px-2.5 py-1 rounded-xl bg-[#fdf3ea] border border-[#f0d6be] text-xs font-bold text-[#8c522b]">
                  ${esc(cp.title)}（折 $${safeNumber(cp.discountAmount, 0)} · 至 ${esc(cp.expiresDate)}）
                </span>
              `).join("")}</div>`;
        }

        const activeBookings = bookings.filter(b =>
          ["待審核", "改期申請中", "取消申請中", "尚未到來", "已報到"].indexOf(String(b.status || "").trim()) !== -1
        ).slice().sort((a, b) => `${a.date || ""} ${a.startTime || ""}`.localeCompare(`${b.date || ""} ${b.startTime || ""}`));
        const pastBookings = bookings.filter(b =>
          ["已完成", "取消", "已取消"].indexOf(String(b.status || "").trim()) !== -1
        ).sort((a, b) => `${b.date || ""} ${b.startTime || ""}`.localeCompare(`${a.date || ""} ${a.startTime || ""}`));
        const activeBox = document.getElementById("custPortalBookingsActive");
        const pastBox = document.getElementById("custPortalBookingsPast");
        const activeCountBadge = document.getElementById("cBkActiveCount");
        const pastCountBadge = document.getElementById("cBkPastCount");
        if (activeCountBadge) activeCountBadge.textContent = String(activeBookings.length);
        if (pastCountBadge) pastCountBadge.textContent = String(pastBookings.length);
        if (activeBox) {
          const limit = 5;
          const showAll = !!state.custShowAllActiveBookings;
          const viewList = showAll ? activeBookings : activeBookings.slice(0, limit);
          const activeCards = viewList.map(b => {
            const st = String(b.status || "").trim();
            const dateText = String(b.date || "").slice(0, 10);
            const dateParts = dateText.split("-");
            const validDate = /^\d{4}-\d{2}-\d{2}$/.test(dateText);
            const dateObj = validDate ? new Date(Number(dateParts[0]), Number(dateParts[1]) - 1, Number(dateParts[2])) : null;
            const weekday = dateObj ? ["日", "一", "二", "三", "四", "五", "六"][dateObj.getDay()] : "";
            const statusInfo = st === "待審核" ? ["⏳", "bg-amber-50 text-amber-800 border border-amber-200"]
              : st === "改期申請中" ? ["↻", "bg-sky-50 text-sky-800 border border-sky-200"]
              : st === "取消申請中" ? ["!", "bg-rose-50 text-rose-800 border border-rose-200"]
              : st === "已報到" ? ["●", "bg-orange-50 text-orange-800 border border-orange-200"]
              : ["●", "bg-emerald-50 text-emerald-800 border border-emerald-200"];
            const canRequestChange = ["尚未到來", "待審核"].indexOf(st) !== -1;
            const serviceLabel = getBookingServiceDisplayText(b);
            const serviceItems = splitServiceItems(serviceLabel).map(formatServicePartForDisplay);
            const serviceRows = serviceItems.length ? serviceItems : ["預約服務"];
            return `
              <article class="portal-appointment-card">
                <div class="portal-appointment-date" aria-label="${esc(dateText || "日期未記錄")}">
                  <span>${validDate ? `${Number(dateParts[1])} 月` : "預約日"}</span>
                  <strong>${validDate ? esc(dateParts[2]) : "—"}</strong>
                  <span>${weekday ? `週${weekday}` : "日期"}</span>
                </div>
                <div class="portal-appointment-main">
                  <div class="portal-appointment-topline">
                    <span class="portal-appointment-status ${statusInfo[1]}"><span aria-hidden="true">${statusInfo[0]}</span>${esc(customerStatusLabel(st))}</span>
                    <time class="portal-appointment-time">${esc(b.startTime || "時間未記錄")}${b.endTime ? `–${esc(b.endTime)}` : ""}</time>
                  </div>
                  <div class="portal-booking-services">
                    <div class="portal-booking-items-label">預約項目</div>
                    <div class="portal-booking-service-list">${serviceRows.map((item, index) => `<div class="portal-booking-service-row"><span class="portal-booking-service-index" aria-hidden="true">${index + 1}</span><strong class="portal-booking-service-name">${esc(item)}</strong></div>`).join("")}</div>
                  </div>
                  ${b.note ? `<div class="portal-appointment-note">備註：${esc(b.note)}</div>` : ""}
                  ${canRequestChange ? `<button type="button" onclick="openCustChangeBookingModal('${escJs(b.id)}')" class="portal-appointment-action">更改或取消預約 <span aria-hidden="true">›</span></button>` : ""}
                </div>
              </article>`;
          }).join("");
          activeBox.innerHTML = `
            <div class="portal-appointment-head"><div><strong>預約行程</strong><small>依時間排序，狀態更新後會同步顯示</small></div><span class="portal-appointment-count">${activeBookings.length} 筆</span></div>
            ${activeBookings.length ? activeCards : `<div class="portal-booking-empty"><div class="text-lg mb-1">🌿</div><strong class="text-[#594747]">目前沒有進行中的預約</strong><div>有新預約後，行程會顯示在這裡。</div></div>`}
            ${activeBookings.length > limit ? `<button type="button" onclick="state.custShowAllActiveBookings=${showAll ? "false" : "true"}; renderCustomerPortalView();" class="w-full min-h-[2.75rem] rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f] hover:bg-[#e7dcd0]">${showAll ? "收合，只顯示最近 5 筆" : `查看其餘 ${activeBookings.length - limit} 筆預約`}</button>` : ""}
          `;
        }
        if (pastBox) {
          const completedCount = pastBookings.filter(b => String(b.status || "").trim() === "已完成").length;
          const cancelledCount = pastBookings.length - completedCount;
          const pastFilter = ["completed", "cancelled"].includes(state.custPastBookingFilter) ? state.custPastBookingFilter : "all";
          const filteredPast = pastBookings.filter(b => pastFilter === "completed"
            ? String(b.status || "").trim() === "已完成"
            : pastFilter === "cancelled" ? ["取消", "已取消"].includes(String(b.status || "").trim()) : true);
          const limit = 5;
          const showAll = !!state.custShowAllPastBookings;
          const viewList = showAll ? filteredPast : filteredPast.slice(0, limit);
          const filterButton = (key, label, count) => `<button type="button" class="portal-past-filter ${pastFilter === key ? "is-active" : ""}" aria-pressed="${pastFilter === key}" onclick="setCustomerPastBookingFilter('${key}')">${label}<span class="portal-past-filter-count">${count}</span></button>`;
          const pastCards = viewList.map(b => {
            const dateText = String(b.date || "").slice(0, 10);
            const dateParts = dateText.split("-");
            const validDate = /^\d{4}-\d{2}-\d{2}$/.test(dateText);
            const dateObj = validDate ? new Date(Number(dateParts[0]), Number(dateParts[1]) - 1, Number(dateParts[2])) : null;
            const weekday = dateObj ? ["日", "一", "二", "三", "四", "五", "六"][dateObj.getDay()] : "";
            const monthLabel = validDate ? `${Number(dateParts[1])} 月` : "日期";
            const dayLabel = validDate ? dateParts[2] : "—";
            const st = String(b.status || "").trim();
            const isCompleted = st === "已完成";
            const statusCls = isCompleted ? "bg-emerald-50 text-emerald-800 border border-emerald-100" : "bg-rose-50 text-rose-700 border border-rose-100";
            const serviceLabel = getBookingServiceDisplayText(b);
            const serviceItems = splitServiceItems(serviceLabel).map(formatServicePartForDisplay);
            const serviceRows = serviceItems.length ? serviceItems : ["預約服務"];
            return `
              <article class="portal-past-booking">
                <div class="portal-past-date" aria-label="${esc(dateText || "日期未記錄")}">
                  <span class="portal-past-date-month">${esc(monthLabel)}</span>
                  <strong class="portal-past-date-day">${esc(dayLabel)}</strong>
                  <span class="portal-past-date-weekday">${weekday ? `週${weekday}` : (validDate ? dateParts[0] : "紀錄")}</span>
                </div>
                <div class="portal-past-main">
                  <div class="portal-past-title-row">
                    <div class="portal-past-title-meta"><span class="portal-booking-items-label">預約項目</span><span class="portal-past-status ${statusCls}">${isCompleted ? "✓ " : "× "}${esc(customerStatusLabel(st))}</span></div>
                    <div class="portal-booking-service-list">${serviceRows.map((item, index) => `<div class="portal-booking-service-row"><span class="portal-booking-service-index" aria-hidden="true">${index + 1}</span><strong class="portal-booking-service-name">${esc(item)}</strong></div>`).join("")}</div>
                  </div>
                  <div class="portal-past-time"><time>${esc(dateText || "日期未記錄")}${weekday ? `（週${weekday}）` : ""} · ${esc(b.startTime || "時間未記錄")}${b.endTime ? `–${esc(b.endTime)}` : ""}</time></div>
                </div>
              </article>`;
          }).join("");
          pastBox.innerHTML = `
            <div class="portal-past-history-head"><div><strong>預約回顧</strong><small>已完成 ${completedCount} 筆 · 已取消 ${cancelledCount} 筆</small></div><span class="portal-past-count">共 ${pastBookings.length} 筆</span></div>
            ${pastBookings.length ? `<div class="portal-past-filters" role="group" aria-label="篩選過往預約">${filterButton("all", "全部", pastBookings.length)}${filterButton("completed", "已完成", completedCount)}${filterButton("cancelled", "已取消", cancelledCount)}</div>` : ""}
            ${filteredPast.length ? pastCards : `<div class="portal-booking-empty">${pastBookings.length ? "這個分類目前沒有預約紀錄。" : "目前尚無過往預約紀錄，完成或取消的預約會整理在這裡。"}</div>`}
            ${filteredPast.length > limit ? `<button type="button" onclick="state.custShowAllPastBookings=${showAll ? "false" : "true"}; renderCustomerPortalView();" class="portal-past-more w-full min-h-[2.75rem] rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f] hover:bg-[#e7dcd0]">${showAll ? "收合，只顯示最近 5 筆" : `查看其餘 ${filteredPast.length - limit} 筆紀錄`}</button>` : ""}
          `;
        }
        switchCustomerBookingTab(state.custActiveBookingTab || "active");
      } else {
        profileCard.classList.add("hidden");
      }

      document.getElementById("customerSubTabs").classList.remove("hidden");
      const hiddenNotice = document.getElementById("customerConsultHiddenNotice");
      const lockedCard = document.getElementById("customerConsultLockedCard");
      const formBox = document.getElementById("customerConsultFormBox");

      if (isHidden) {
        hiddenNotice.classList.remove("hidden");
        lockedCard.classList.add("hidden");
        formBox.classList.add("hidden");
      } else if (cons && !state.isEditingConsultation) {
        hiddenNotice.classList.add("hidden");
        lockedCard.classList.remove("hidden");
        formBox.classList.add("hidden");
        renderLockedConsultationCard(cons);
      } else {
        hiddenNotice.classList.add("hidden");
        lockedCard.classList.add("hidden");
        formBox.classList.remove("hidden");

        const cancelBtn = document.getElementById("cancelConsultEditBtn");
        const headerTitle = document.getElementById("consultFormHeaderTitle");
        if (cons) {
          cancelBtn.classList.remove("hidden");
          headerTitle.textContent = "修改問卷與除毛諮詢同意書";
        } else {
          cancelBtn.classList.add("hidden");
          headerTitle.textContent = "問卷與除毛諮詢同意書";
        }

        const source = cons || cust || {};
        document.getElementById("cf_name").value = source.name || state.portalLineDisplayName || "";
        document.getElementById("cf_nickname").value = source.nickname || "";
        document.getElementById("cf_phone").value = source.phone || source.contact || "";
        document.getElementById("cf_birthday").value = source.birthday || "";
        document.getElementById("cf_address").value = source.address || "";

        if (cons) {
          if (cons.answers && Object.keys(cons.answers).length) {
            state.qAnswers = Object.assign({}, cons.answers);
          } else {
            state.qAnswers.pastHairRemoval = cons.pastHairRemoval ? cons.pastHairRemoval.split("、").filter(Boolean) : [];
            state.qAnswers.firstTimeWaxing = cons.firstTimeWaxing || "";
            state.qAnswers.sensitiveTypes = cons.sensitiveTypes ? cons.sensitiveTypes.split("、").filter(Boolean) : [];
            state.qAnswers.isPregnant = cons.isPregnant || "";
            state.qAnswers.isSickOrLowImmunity = cons.isSickOrLowImmunity || "";
            state.qAnswers.isMenstruating = cons.isMenstruating || "";
            state.qAnswers.isOilyOrAcneArea = cons.isOilyOrAcneArea || "";
          }

          if (cons.signatureDataUrl) {
            document.getElementById("existingSignaturePreview").classList.remove("hidden");
            document.getElementById("existingSignatureImg").src = cons.signatureDataUrl;
          }
        } else {
          document.getElementById("existingSignaturePreview").classList.add("hidden");
        }
        renderConsultationQuestionnaire();
      }

      const onlineBookingEnabled = !!(data.siteSettings && data.siteSettings.onlineBookingEnabled);
      if (onlineBookingEnabled) {
        renderCustomerServiceSelector(catalog);
        renderCustomerRecommendedSlots();
        validateCustomerSlotAvailability();
      }
      switchCustomerTab(state.custCurrentTab || "notice");
    }

    function renderLockedConsultationCard(cons) {
      document.getElementById("lockedConsultUpdatedText").textContent =
        `歸檔更新時間：${cons.updatedAt || "已歸檔"}（已確認簽署）`;

      const summaryBox = document.getElementById("lockedConsultSummaryBox");
      summaryBox.innerHTML = `
        <div class="p-3.5 rounded-2xl bg-[#fbf7f3] border border-[#ede0d3] grid grid-cols-1 sm:grid-cols-2 gap-2 text-[#4a382f]">
          <div><span class="text-[#8b7365]">姓名：</span><strong>${esc(cons.name)}</strong></div>
          <div><span class="text-[#8b7365]">暱稱：</span><strong>${esc(cons.nickname)}</strong></div>
          <div><span class="text-[#8b7365]">生日：</span><strong>${esc(cons.birthday || "未填")}</strong></div>
          <div><span class="text-[#8b7365]">電話：</span><strong>${esc(cons.phone || "未填")}</strong></div>
          <div class="sm:col-span-2"><span class="text-[#8b7365]">地址：</span><strong>${esc(cons.address || "未填")}</strong></div>
        </div>

        <div class="p-3.5 rounded-2xl bg-[#fbf7f3] border border-[#ede0d3] space-y-1.5 text-[#4a382f]">
          <div class="space-y-1">${renderConsultationAnswersHtml(cons)}</div>
        </div>

        ${cons.signatureDataUrl ? `
          <div class="p-3 rounded-2xl bg-white border border-[#ede0d3]">
            <div class="text-[11px] font-bold text-[#8b7365] mb-1.5">親筆簽名存證</div>
            <img src="${cons.signatureDataUrl}" alt="簽名" class="max-h-20 rounded-lg border border-[#e5d6c7] p-1" />
          </div>
        ` : ""}
      `;
    }

    function enterConsultationEditMode() {
      state.isEditingConsultation = true;
      renderCustomerPortalView();
      switchCustomerTab("consult");
    }

    function cancelConsultationEditMode() {
      state.isEditingConsultation = false;
      renderCustomerPortalView();
      switchCustomerTab("consult");
    }

    function switchCustomerTab(tab) {
      if (state.portalOnboardingRequired) return;
      const selectedTab = ["notice", "consult", "history", "book"].indexOf(tab) !== -1 ? tab : "notice";
      state.custCurrentTab = selectedTab;
      const noticeEl = document.getElementById("customerNoticeSection");
      const consultEl = document.getElementById("customerConsultSection");
      const historyEl = document.getElementById("customerHistorySection");
      const bookEl = document.getElementById("customerBookSection");
      if (noticeEl) noticeEl.classList.toggle("hidden", selectedTab !== "notice");
      if (consultEl) consultEl.classList.toggle("hidden", selectedTab !== "consult");
      if (historyEl) historyEl.classList.toggle("hidden", selectedTab !== "history");
      // 線上預約僅在設定開啟且明確切換時顯示（目前預設隱藏）
      if (bookEl) {
        const onlineOn = !!(state.portalData && state.portalData.siteSettings && state.portalData.siteSettings.onlineBookingEnabled);
        bookEl.classList.toggle("hidden", !(selectedTab === "book" && onlineOn));
      }
      const setTab = (id, on) => {
        const el = document.getElementById(id);
        if (el) el.className = `py-2.5 rounded-xl text-sm font-bold ${on ? "tab-active" : "tab-inactive"}`;
      };
      setTab("cTabNoticeBtn", selectedTab === "notice");
      setTab("cTabConsultBtn", selectedTab === "consult");
      setTab("cTabHistoryBtn", selectedTab === "history");
      if (selectedTab === "history") renderCustomerHistoryList();
      if (selectedTab === "consult") ensureCustomerPortalSignatureLoaded();
      if (selectedTab === "notice") renderCustomerNoticeContent();
    }

    function switchCustomerBookingTab(which) {
      const selectedTab = which === "past" ? "past" : "active";
      state.custActiveBookingTab = selectedTab;
      const isActive = selectedTab === "active";
      const a = document.getElementById("custPortalBookingsActive");
      const p = document.getElementById("custPortalBookingsPast");
      if (a) a.classList.toggle("hidden", !isActive);
      if (p) p.classList.toggle("hidden", isActive);
      const ba = document.getElementById("cBkTabActive");
      const bp = document.getElementById("cBkTabPast");
      if (ba) { ba.classList.toggle("is-active", isActive); ba.setAttribute("aria-selected", String(isActive)); }
      if (bp) { bp.classList.toggle("is-active", !isActive); bp.setAttribute("aria-selected", String(!isActive)); }
    }

    function setCustomerPastBookingFilter(filter) {
      state.custPastBookingFilter = ["completed", "cancelled"].includes(filter) ? filter : "all";
      state.custShowAllPastBookings = false;
      renderCustomerPortalView();
      switchCustomerBookingTab("past");
    }

    function renderCustomerNoticeContent() {
      const el = document.getElementById("customerNoticeContent");
      if (!el) return;
      const text = (state.portalData && state.portalData.siteSettings && state.portalData.siteSettings.noticeText)
        || DEFAULT_NOTICE_TEXT;
      el.textContent = text;
      el.style.whiteSpace = "pre-wrap";
      el.style.overflow = "visible";
      el.style.maxHeight = "none";
      const btn = document.getElementById("customerNoticeExpandBtn");
      if (btn) btn.remove();
    }

    function ensureCustomerPortalHistoryLoaded() {
      if (state.portalHistoryLoaded) return Promise.resolve();
      if (state.portalHistoryPromise) return state.portalHistoryPromise;
      const box = document.getElementById("customerHistoryList");
      if (box) box.innerHTML = '<div class="portal-ledger-empty">正在載入消費紀錄…</div>';
      state.portalHistoryPromise = apiPost({ action: "getCustomerPortalHistory" })
        .then((res) => {
          if (!state.portalData) state.portalData = {};
          state.portalData.transactions = Array.isArray(res.transactions) ? res.transactions : [];
          state.portalHistoryLoaded = true;
          renderCustomerHistoryList();
        })
        .catch((err) => {
          if (box) box.innerHTML = `<div class="portal-ledger-empty">${esc(err && err.message || "消費紀錄載入失敗")}<br><button type="button" onclick="state.portalHistoryPromise=null; renderCustomerHistoryList();" class="underline mt-2">點此重試</button></div>`;
        })
        .finally(() => { state.portalHistoryPromise = null; });
      return state.portalHistoryPromise;
    }

    function ensureCustomerPortalSignatureLoaded() {
      const cons = state.portalData && state.portalData.consultation;
      if (!cons || state.portalSignatureLoaded) return Promise.resolve();
      if (state.portalSignaturePromise) return state.portalSignaturePromise;
      state.portalSignaturePromise = apiPost({ action: "getCustomerPortalSignature" })
        .then((res) => {
          cons.signatureDataUrl = String(res.signatureDataUrl || "");
          state.portalSignatureLoaded = true;
          const preview = document.getElementById("existingSignaturePreview");
          const img = document.getElementById("existingSignatureImg");
          if (preview && img && cons.signatureDataUrl) {
            img.src = cons.signatureDataUrl;
            preview.classList.remove("hidden");
          } else if (preview) {
            preview.classList.add("hidden");
          }
          if (state.custCurrentTab === "consult" && !state.isEditingConsultation) {
            const locked = document.getElementById("customerConsultLockedCard");
            if (locked && !locked.classList.contains("hidden")) renderLockedConsultationCard(cons);
          }
        })
        .catch((err) => {
          console.warn("會員簽名延遲載入失敗：", err);
          showToast(err && err.message || "簽名載入失敗，請稍後重試", true);
        })
        .finally(() => { state.portalSignaturePromise = null; });
      return state.portalSignaturePromise;
    }

    function renderCustomerHistoryList() {
      const box = document.getElementById("customerHistoryList");
      if (!box) return;
      if (!state.portalHistoryLoaded) {
        ensureCustomerPortalHistoryLoaded();
        return;
      }
      const list = (state.portalData && state.portalData.transactions) || [];
      const bookings = ((state.portalData && state.portalData.bookings) || []).filter(b => String(b.status||"").trim() === "已完成");
      // 合併：完成預約消費 + 儲值/套票異動
      const rows = [];
      bookings.forEach(b => {
        rows.push({
          sortKey: `${b.date || ""} ${b.startTime || ""}`,
          time: `${b.date || ""} ${b.startTime || ""}`.trim(),
          title: "服務消費",
          kind: "service",
          detail: b.service || "",
          moneyText: safeNumber(b.finalPrice, 0) > 0 ? `$${safeNumber(b.finalPrice, 0).toLocaleString()}` : "",
          moneyCls: "text-[#8c5e43]",
          sub: b.payMethod ? `付款：${b.payMethod}` : ""
        });
      });
      list.forEach(tx => {
        const pts = safeNumber(tx.pointsChange, 0);
        const cash = safeNumber(tx.cashPaid, 0);
        const type = String(tx.type || "").trim();
        const isPkgUse = type === "套票扣堂";
        let title = type || "異動";
        if (type === "套票售出") title = "套票";
        if (isPkgUse) title = "套票使用";
        let moneyText = "";
        if (pts > 0) moneyText = `+$${pts.toLocaleString()}`;
        else if (pts < 0) moneyText = `-$${Math.abs(pts).toLocaleString()}`;
        else if (cash > 0) moneyText = `$${cash.toLocaleString()}`;
        else if (isPkgUse) moneyText = "-1 堂";
        const showBal = tx.balanceAfter !== "" && tx.balanceAfter !== undefined && tx.balanceAfter !== null;
        const kind = isPkgUse ? "package-use" : type.indexOf("套票") !== -1 ? "package" : type.indexOf("服務") !== -1 ? "service" : (pts !== 0 || type.indexOf("儲值") !== -1 || type.indexOf("消費扣儲值") !== -1) ? "wallet" : "other";
        rows.push({
          sortKey: String(tx.time || ""),
          time: tx.time || "",
          title,
          kind,
          detail: tx.note || "",
          moneyText,
          moneyCls: pts > 0 ? "text-emerald-700" : (pts < 0 || isPkgUse) ? "text-rose-700" : cash > 0 ? "text-[#8c5e43]" : "text-[#6a4f3f]",
          sub: showBal ? `儲值餘額 $${safeNumber(tx.balanceAfter, 0).toLocaleString()}` : ""
        });
      });
      rows.sort((a, b) => {
        const ka = String(a.sortKey || a.time || "");
        const kb = String(b.sortKey || b.time || "");
        return kb.localeCompare(ka);
      });
      if (!rows.length) {
        box.innerHTML = `<div class="portal-ledger-empty">目前尚無消費或儲值紀錄</div>`;
        return;
      }
      const histLimit = state.custHistoryLimit || 20;
      const histView = rows.slice(0, histLimit);
      const iconForKind = kind => kind === "service" ? "✦" : kind === "package-use" ? "↘" : kind === "package" ? "🎫" : kind === "wallet" ? "$" : "•";
      box.innerHTML = `<div class="portal-history-summary"><strong>近期消費與儲值</strong><span>共 ${rows.length} 筆 · 最新在前</span></div>` + histView.map(r => `
        <article class="portal-ledger-item">
          <div class="portal-ledger-icon" aria-hidden="true">${iconForKind(r.kind)}</div>
          <div class="portal-ledger-main">
            <div class="portal-ledger-top">
              <strong class="portal-ledger-title">${esc(r.title)}</strong>
              ${r.moneyText ? `<span class="portal-ledger-amount ${r.moneyCls}">${esc(r.moneyText)}</span>` : ""}
            </div>
            ${r.detail ? `<div class="portal-ledger-detail">${esc(r.detail)}</div>` : ""}
            <div class="portal-ledger-meta"><span>${esc(r.time || "時間未記錄")}</span>${r.sub ? `<span>· ${esc(r.sub)}</span>` : ""}</div>
          </div>
        </article>`).join("") + (rows.length > histLimit ? `
        <button type="button" onclick="state.custHistoryLimit=(state.custHistoryLimit||20)+20; renderCustomerHistoryList();" class="portal-past-more w-full py-2.5 rounded-xl text-xs font-extrabold bg-[#f3ece5] text-[#6a4f3f]">看更多紀錄（還有 ${rows.length - histLimit} 筆）</button>` : "");
    }

    const DEFAULT_NOTICE_TEXT = `本預約系統為管理客人資料用，
預約請直接詢問官方 LINE，謝謝😊

▲ 當天預約請直接詢問空檔

♡ 最熱門項目 私密處VIO全除
♡ 孕婦除毛至少12週以上
♡ 若有任何問題，都歡迎詢問

• 除毛前注意事項請認真看完 • 有提供沐浴
• 熱蠟除毛請預留至少0.5cm毛髮
• 日式除毛施作前三天需刮除毛髮

■ 遲到15分鐘直接取消
■ 提早超過10分鐘請提前詢問
■ 如要取消必須提早3天告知

♡ 每月15日開放下個月預約

付款方式：
現金 / 轉帳 / 無卡分期`;

    const DEFAULT_BOOKING_LINE_TEMPLATE = `【馥語美學｜預約確認】

親愛的 {{name}} 您好 ✨
已為您安排預約，細節如下：

📅 日期：{{date}}
🕐 時間：{{start}}{{end}}
💫 項目：{{service}}

若需改期或取消，請盡早與我們聯繫。
期待與您見面，祝您有美好的一天 💛

馥語美學`;

    const DEFAULT_REMINDER_TEMPLATE = `【馥語美學｜預約提醒】
親愛的 {{name}} 您好 ✨
提醒您預約即將到來：

📅 日期：{{date}}
🕐 時間：{{start}}{{end}}
💫 項目：{{service}}

若需改期或取消，請提早與我們聯繫。
期待與您見面 💛
馥語美學`;

    function getActiveConsultQuestions() {
      return (state.portalData && state.portalData.consultQuestions) || state.consultQuestions || [];
    }

    function renderConsultationAnswersHtml(cons) {
      if (!cons) return "";
      const questions = (state.portalData && state.portalData.consultQuestions) || state.consultQuestions || [];
      const answers = cons.answers || {};
      const legacy = {
        pastHairRemoval: cons.pastHairRemoval, firstTimeWaxing: cons.firstTimeWaxing,
        sensitiveTypes: cons.sensitiveTypes, isPregnant: cons.isPregnant,
        isSickOrLowImmunity: cons.isSickOrLowImmunity, isMenstruating: cons.isMenstruating,
        isOilyOrAcneArea: cons.isOilyOrAcneArea
      };
      return questions.map(q => {
        const v = answers[q.id] !== undefined ? answers[q.id] : legacy[q.id];
        const display = Array.isArray(v) ? v.join("、") : String(v || "未填寫");
        return `<div><strong>${esc(q.title)}：</strong>${esc(display)}</div>`;
      }).join("");
    }

    function renderConsultationQuestionnaire() {
      const box = document.getElementById("consultationQuestionsContainer");
      if (!box) return;
      const questions = getActiveConsultQuestions();
      box.innerHTML = questions.map(q => {
        const current = state.qAnswers[q.id];
        const selected = Array.isArray(current) ? current : (current ? [current] : []);
        const options = (q.options || []).map(opt => {
          const checked = selected.includes(opt);
          const multi = q.type === "multiple";
          return `<div onclick="${multi ? `toggleMultiAnswer('${escJs(q.id)}','${escJs(opt)}')` : `selectSingleAnswer('${escJs(q.id)}','${escJs(opt)}')`}" class="q-option-row ${checked ? "q-option-selected" : ""}">
            <span class="w-5 h-5 ${multi ? "rounded-md border" : "rounded-full border-2"} flex items-center justify-center ${checked ? "border-[#8c5e43] bg-[#8c5e43] text-white" : "border-[#c7b19e] bg-white"}">${checked ? "✓" : ""}</span>
            <span class="text-sm font-semibold text-[#33241d]">${esc(opt)}</span>
          </div>`;
        }).join("");
        return `<div class="q-card">
          <div class="flex items-center justify-between mb-1.5">
            <div class="flex items-center gap-1.5">
              <span class="q-badge-type">${q.type === "multiple" ? "複選題" : "單選題"}</span>
              ${q.required ? '<span class="q-badge-req">必填</span>' : '<span class="text-[10px] text-[#9b8577]">選填</span>'}
            </div>
            <span class="text-[11px] text-[#9b8577]">${q.type === "multiple" ? "可複選" : "請擇一"}</span>
          </div>
          <div class="text-sm font-extrabold text-[#33241d] mb-2.5">${esc(q.title)}</div>
          <div class="space-y-1.5">${options}</div>
        </div>`;
      }).join("");
    }

    function renderMultiChoiceList(containerId, stateKey, options) {
      const box = document.getElementById(containerId);
      const selected = state.qAnswers[stateKey] || [];
      box.innerHTML = options.map(opt => {
        const checked = selected.includes(opt);
        return `
          <div onclick="toggleMultiAnswer('${stateKey}', '${escJs(opt)}')" class="q-option-row ${checked ? "q-option-selected" : ""}">
            <span class="w-5 h-5 rounded-md border flex items-center justify-center text-xs font-extrabold ${
              checked ? "bg-[#8c5e43] border-[#8c5e43] text-white" : "border-[#c7b19e] bg-white text-transparent"
            }">✓</span>
            <span class="text-sm font-semibold text-[#33241d]">${esc(opt)}</span>
          </div>
        `;
      }).join("");
    }

    function renderSingleChoiceList(containerId, stateKey, options) {
      const box = document.getElementById(containerId);
      const current = state.qAnswers[stateKey] || "";
      box.innerHTML = options.map(opt => {
        const checked = current === opt;
        return `
          <div onclick="selectSingleAnswer('${stateKey}', '${escJs(opt)}')" class="q-option-row ${checked ? "q-option-selected" : ""}">
            <span class="w-5 h-5 rounded-full border-2 flex items-center justify-center ${
              checked ? "border-[#8c5e43]" : "border-[#c7b19e] bg-white"
            }">
              <span class="w-2.5 h-2.5 rounded-full ${checked ? "bg-[#8c5e43]" : "bg-transparent"}"></span>
            </span>
            <span class="text-sm font-semibold text-[#33241d]">${esc(opt)}</span>
          </div>
        `;
      }).join("");
    }

    function toggleMultiAnswer(stateKey, val) {
      let arr = [...(Array.isArray(state.qAnswers[stateKey]) ? state.qAnswers[stateKey] : [])];
      if (val === "無") arr = arr.includes("無") ? [] : ["無"];
      else {
        arr = arr.filter(x => x !== "無");
        arr = arr.includes(val) ? arr.filter(x => x !== val) : [...arr, val];
      }
      state.qAnswers[stateKey] = arr;
      renderConsultationQuestionnaire();
    }

    function selectSingleAnswer(stateKey, val) {
      state.qAnswers[stateKey] = val;
      renderConsultationQuestionnaire();
    }

    let sigCtx = null;
    let sigDrawing = false;
    let sigHasStroke = false;

    function initSignaturePad() {
      const canvas = document.getElementById("signatureCanvas");
      if (!canvas) return;
      sigCtx = canvas.getContext("2d");
      sigCtx.lineWidth = 2.6;
      sigCtx.lineCap = "round";
      sigCtx.strokeStyle = "#2f2622";

      const getPos = (evt) => {
        const rect = canvas.getBoundingClientRect();
        const clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
        const clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
        return {
          x: (clientX - rect.left) * (canvas.width / rect.width),
          y: (clientY - rect.top) * (canvas.height / rect.height)
        };
      };

      const start = (e) => {
        sigDrawing = true;
        const p = getPos(e);
        sigCtx.beginPath();
        sigCtx.moveTo(p.x, p.y);
      };
      const move = (e) => {
        if (!sigDrawing) return;
        if (e.cancelable) e.preventDefault();
        const p = getPos(e);
        sigCtx.lineTo(p.x, p.y);
        sigCtx.stroke();
        sigHasStroke = true;
      };
      const end = () => { sigDrawing = false; };

      canvas.addEventListener("mousedown", start);
      canvas.addEventListener("mousemove", move);
      window.addEventListener("mouseup", end);
      canvas.addEventListener("touchstart", start, { passive: false });
      canvas.addEventListener("touchmove", move, { passive: false });
      canvas.addEventListener("touchend", end);
    }

    function clearSignature() {
      const canvas = document.getElementById("signatureCanvas");
      if (sigCtx && canvas) {
        sigCtx.clearRect(0, 0, canvas.width, canvas.height);
        sigHasStroke = false;
      }
    }

    async function handleConsultationSubmit(e) {
      e.preventDefault();
      if (state.portalOnboardingRequired && !state.portalOnboardingNoticeAccepted) {
        showToast("請先完整閱讀並確認注意事項，才能送出諮詢表", true);
        return;
      }
      const q = state.qAnswers;
      const questions = getActiveConsultQuestions();
      for (const item of questions) {
        const answer = q[item.id];
        const hasAnswer = Array.isArray(answer) ? answer.length > 0 : !!String(answer || "").trim();
        if (item.required && !hasAnswer) return showToast(`請完成「${item.title}」`, true);
      }

      const existingSig = state.portalData && state.portalData.consultation ? state.portalData.consultation.signatureDataUrl : "";
      if (!sigHasStroke && !existingSig) {
        return showToast("請於簽名框內完成親筆簽名", true);
      }

      const canvas = document.getElementById("signatureCanvas");
      const sigData = sigHasStroke ? canvas.toDataURL("image/png") : existingSig;

      const payload = {
        cid: state.portalCid,
        lineUserId: state.portalLineUserId,
        lineDisplayName: state.portalLineDisplayName,
        name: document.getElementById("cf_name").value.trim(),
        nickname: document.getElementById("cf_nickname").value.trim(),
        phone: document.getElementById("cf_phone").value.trim(),
        birthday: document.getElementById("cf_birthday").value,
        address: document.getElementById("cf_address").value.trim(),
        answers: q,
        signatureDataUrl: sigData,
        signatureUpdated: sigHasStroke,
        noticeAccepted: !!state.portalOnboardingRequired && !!state.portalOnboardingNoticeAccepted,
        noticeReadToEnd: !!state.portalOnboardingRequired && !!state.portalOnboardingNoticeReadToEnd
      };

      const btn = document.getElementById("consultSubmitBtn");
      try {
        setButtonBusy(btn, true, "送出歸檔中...");
        setLoading(true, "送出問卷與同意書中...");
        const res = await apiPost({ action: "submitCustomerConsultation", payload });
        if (res.cid) state.portalCid = res.cid;
        state.isEditingConsultation = false;
        clearSignature();
        await loadCustomerPortalData();
        showToast(res.onboardingCompleted
          ? "首次使用資料已完成！歡迎進入馥語美學會員中心 💛"
          : (res.welcomeCouponIssued
            ? "諮詢表已完成歸檔！並已自動發送「新客見面禮」至您的帳戶 🎉"
            : "諮詢表與同意書已歸檔！"));
        switchCustomerTab("consult");
      } catch (err) {
        showToast(err.message || "送出失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    /* ==================== 客戶端線上預約 & 視覺化可約時段推薦 ==================== */
    function selectCustomerCatalogCategory(catName) {
      state.activeCustomerCatalogCategory = catName;
      const catalog = (state.portalData && state.portalData.catalog) || [];
      renderCustomerServiceSelector(catalog);
    }

    function addCustomerServiceItem(itemId) {
      const idStr = String(itemId);
      if (state.selectedCustomerServiceIds.indexOf(idStr) === -1) {
        state.selectedCustomerServiceIds.push(idStr);
      }
      const catalog = (state.portalData && state.portalData.catalog) || [];
      renderCustomerServiceSelector(catalog);
      onCustomerDateOrServiceChanged();
    }

    function removeCustomerServiceItem(itemId) {
      const idStr = String(itemId);
      state.selectedCustomerServiceIds = state.selectedCustomerServiceIds.filter(x => x !== idStr);
      const catalog = (state.portalData && state.portalData.catalog) || [];
      renderCustomerServiceSelector(catalog);
      onCustomerDateOrServiceChanged();
    }

    function onCustomerDateOrServiceChanged() {
      renderCustomerRecommendedSlots();
      validateCustomerSlotAvailability();
    }

    // 計算指定日期的可預約推薦時段（動態扣除禁約時段 + 其他客人已預約/待審核時段 + 過去時間）
    function computeRecommendedSlotsForDate(dateStr, durationMin, ignoreBookingId = "") {
      if (!dateStr) return { fullDayBlocked: false, slots: [] };
      const data = state.portalData || {};
      const blockedList = data.blockedSlots || [];
      const busyList = data.busyBookings || data.occupiedSlots || [];
      const myBookings = data.bookings || [];

      const fullBlock = blockedList.find(blk => blk.date === dateStr && blk.fullDay);
      if (fullBlock) {
        return { fullDayBlocked: true, reason: fullBlock.reason || "公休／不開放預約", slots: [] };
      }

      const neededBlock = Math.max(15, durationMin) + 10; // 課程總時長 + 10 分鐘緩衝
      const todayStr = formatTodayStr();
      const nowD = new Date();
      const nowMin = nowD.getHours() * 60 + nowD.getMinutes();

      // 合併 busyBookings 與客戶自己的進行中預約（避免遺漏）
      const intervals = [];
      blockedList.forEach(blk => {
        if (blk.date === dateStr && !blk.fullDay) {
          intervals.push({ start: timeToMinutes(blk.startTime), end: timeToMinutes(blk.endTime) });
        }
      });
      busyList.forEach(b => {
        if (b.date === dateStr && b.startTime) {
          const s = timeToMinutes(b.startTime);
          const e = b.endTime ? timeToMinutes(b.endTime) : (s + 70);
          intervals.push({ start: s, end: e });
        }
      });
      myBookings.forEach(b => {
        if (ignoreBookingId && String(b.id) === String(ignoreBookingId)) return;
        const st = String(b.status || "").trim();
        if (b.date === dateStr && ["待審核", "改期申請中", "取消申請中", "尚未到來", "已報到", "已完成"].indexOf(st) !== -1) {
          const s = timeToMinutes(b.startTime);
          const e = b.endTime ? timeToMinutes(b.endTime) : (s + Math.max(15, safeNumber(b.duration, 60)) + 10);
          intervals.push({ start: s, end: e });
        }
      });

      const slots = [];
      // 每 30 分鐘一個候選時段（10:00 ~ 21:00）
      for (let t = getSalonOpenMin(); t <= getSalonCloseMin(); t += 30) {
        if (dateStr < todayStr) continue;
        if (dateStr === todayStr && t <= nowMin + 30) continue; // 當日需提前至少 30 分鐘預約
        const endT = t + neededBlock;
        if (endT > 22 * 60 + 30) continue; // 結束時間不超過 22:30

        const hasConflict = intervals.some(iv => t < iv.end && endT > iv.start);
        if (!hasConflict) {
          slots.push(minutesToTimeStr(t));
        }
      }

      return { fullDayBlocked: false, slots };
    }

    function selectRecommendedSlot(timeStr) {
      document.getElementById("cb_startTime").value = timeStr;
      renderCustomerRecommendedSlots();
      validateCustomerSlotAvailability();
    }

    function renderCustomerRecommendedSlots() {
      const grid = document.getElementById("cb_recommendedSlotsGrid");
      const hintEl = document.getElementById("cb_recSlotDurationHint");
      if (!grid) return;

      const dateStr = document.getElementById("cb_date").value;
      const curSelectedTime = document.getElementById("cb_startTime").value;
      const catalog = (state.portalData && state.portalData.catalog) || [];
      const selectedItems = catalog.filter(x => state.selectedCustomerServiceIds.indexOf(String(x.id)) !== -1);
      const totalDur = selectedItems.reduce((s, i) => s + safeNumber(i.duration, 0), 0) || 60;

      if (hintEl) {
        hintEl.textContent = `需預留 ${totalDur + 10} 分鐘（含 10 分緩衝）`;
      }

      const res = computeRecommendedSlotsForDate(dateStr, totalDur);
      if (res.fullDayBlocked) {
        grid.innerHTML = `<div class="w-full text-xs text-red-700 font-bold py-1">🚫 ${esc(dateStr)} 整天不開放預約（${esc(res.reason)}），請改選其他日期。</div>`;
        return;
      }

      if (res.slots.length === 0) {
        grid.innerHTML = `<div class="w-full text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 font-semibold">⚠️ ${esc(dateStr)} 已無符合此課程時長的空檔（可能已被其他貴賓預約），建議改選其他日期或縮減項目。</div>`;
        return;
      }

      grid.innerHTML = res.slots.map(t => {
        const isActive = curSelectedTime === t;
        return `
          <button type="button" onclick="selectRecommendedSlot('${t}')" class="slot-chip px-3 py-1.5 rounded-xl border text-xs font-extrabold tabular-nums ${
            isActive
              ? "slot-chip-active"
              : "bg-[#fcf9f5] border-[#decbb9] text-[#5c4638] hover:bg-[#f3e8dc]"
          }">
            ${t}
          </button>
        `;
      }).join("");
    }

    function renderCustomerServiceSelector(catalog) {
      const pillsBox = document.getElementById("cb_categoryPills");
      const activeItemsBox = document.getElementById("cb_activeCategoryItems");
      const selectedListBox = document.getElementById("cb_selectedItemsList");

      if (!catalog || catalog.length === 0) {
        pillsBox.innerHTML = "";
        activeItemsBox.innerHTML = `<div class="p-3 text-xs text-[#8b7365]">目前尚無開放線上預約的服務項目</div>`;
        return;
      }

      const validIds = new Set(catalog.map(x => String(x.id)));
      state.selectedCustomerServiceIds = state.selectedCustomerServiceIds.filter(id => validIds.has(id));

      const grouped = {};
      catalog.forEach(item => {
        const cat = String(item.category || "其他").trim();
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(item);
      });

      const catNames = Object.keys(grouped);
      if (!state.activeCustomerCatalogCategory || !grouped[state.activeCustomerCatalogCategory]) {
        state.activeCustomerCatalogCategory = catNames[0];
      }

      pillsBox.innerHTML = catNames.map(cat => {
        const isAct = state.activeCustomerCatalogCategory === cat;
        return `
          <button type="button" onclick="selectCustomerCatalogCategory('${escJs(cat)}')" class="px-3.5 py-2 rounded-xl text-xs font-extrabold border transition ${
            isAct ? "cat-pill-active" : "cat-pill-inactive hover:bg-[#f6efe8]"
          }">
            ${esc(cat)}
          </button>
        `;
      }).join("");

      const activeItems = grouped[state.activeCustomerCatalogCategory] || [];
      activeItemsBox.innerHTML = activeItems.map(item => {
        const isAdded = state.selectedCustomerServiceIds.indexOf(String(item.id)) !== -1;
        const dur = safeNumber(item.duration, 0);
        return `
          <div class="p-3 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1">
              <div class="font-bold text-[#33241d]">${esc(item.name)}</div>
              <div class="text-[11px] text-[#7c6557]">
                $${safeNumber(item.price, 0).toLocaleString()}
                ${dur > 0 ? ` · 約 ${dur} 分鐘` : ""}
              </div>
            </div>
            ${isAdded ? `
              <button type="button" onclick="removeCustomerServiceItem('${escJs(item.id)}')" class="px-3 py-1.5 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 font-bold shrink-0">
                ✓ 已加入（點此移除）
              </button>
            ` : `
              <button type="button" onclick="addCustomerServiceItem('${escJs(item.id)}')" class="px-3 py-1.5 rounded-xl bg-[#f4e8de] text-[#8c5e43] font-extrabold hover:bg-[#ebd8c8] shrink-0">
                ＋ 加入預約
              </button>
            `}
          </div>
        `;
      }).join("");

      const selectedItems = catalog.filter(x => state.selectedCustomerServiceIds.indexOf(String(x.id)) !== -1);
      document.getElementById("cb_selectedCountBadge").textContent = `已選 ${selectedItems.length} 項`;

      if (selectedItems.length === 0) {
        selectedListBox.innerHTML = `<div class="text-xs text-[#8b7365] py-2 px-3 rounded-xl bg-[#faf7f4] border border-dashed border-[#e2d4c5]">尚未加入任何項目，請從上方大分類點選「＋ 加入預約」</div>`;
      } else {
        selectedListBox.innerHTML = selectedItems.map(item => `
          <div class="p-2.5 rounded-xl bg-[#fffaf5] border border-[#e6d5c3] flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <span class="px-1.5 py-0.5 rounded bg-[#f3ece5] text-[#6a4f3f] text-[10px] font-bold mr-1">${esc(item.category)}</span>
              <span class="font-bold text-[#33241d]">${esc(item.name)}</span>
              <span class="text-[#8c5e43] font-bold ml-1">$${safeNumber(item.price, 0).toLocaleString()}</span>
            </div>
            <button type="button" onclick="removeCustomerServiceItem('${escJs(item.id)}')" class="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 font-bold shrink-0 hover:bg-rose-100">
              ✕ 移除
            </button>
          </div>
        `).join("");
      }

      const totalDur = selectedItems.reduce((s, i) => s + safeNumber(i.duration, 0), 0);
      const totalPrice = selectedItems.reduce((s, i) => s + safeNumber(i.price, 0), 0);
      document.getElementById("cb_totalDurationText").textContent = `${totalDur} 分鐘`;
      document.getElementById("cb_totalPriceText").textContent = `$${totalPrice.toLocaleString()}`;
    }

    function validateCustomerSlotAvailability() {
      const banner = document.getElementById("cb_slotConflictBanner");
      const submitBtn = document.getElementById("cb_submitBtn");
      const dateStr = document.getElementById("cb_date").value;
      const startTime = document.getElementById("cb_startTime").value || "11:00";
      const data = state.portalData || {};
      const blockedList = data.blockedSlots || [];
      const busyList = data.busyBookings || data.occupiedSlots || [];

      if (!dateStr) {
        banner.classList.add("hidden");
        submitBtn.disabled = false;
        return true;
      }

      const catalog = data.catalog || [];
      const selectedItems = catalog.filter(x => state.selectedCustomerServiceIds.indexOf(String(x.id)) !== -1);
      const totalDur = selectedItems.reduce((s, i) => s + safeNumber(i.duration, 0), 0) || 60;
      const startMin = timeToMinutes(startTime);
      const endMin = startMin + totalDur + 10;

      const blockedHit = blockedList.find(blk => {
        if (blk.date !== dateStr) return false;
        if (blk.fullDay) return true;
        const bS = timeToMinutes(blk.startTime);
        const bE = timeToMinutes(blk.endTime);
        return startMin < bE && endMin > bS;
      });

      if (blockedHit) {
        banner.classList.remove("hidden");
        banner.textContent = blockedHit.fullDay
          ? `⚠️ 抱歉，${dateStr} 整天不開放預約（${blockedHit.reason || "公休"}），請改選其他日期。`
          : `⚠️ 抱歉，${dateStr} ${blockedHit.startTime}-${blockedHit.endTime} 不開放預約（${blockedHit.reason || "禁約時段"}），請點選上方建議時段。`;
        submitBtn.disabled = true;
        return false;
      }

      const busyHit = busyList.find(b => {
        if (b.date !== dateStr) return false;
        const bS = timeToMinutes(b.startTime);
        const bE = timeToMinutes(b.endTime);
        return startMin < bE && endMin > bS;
      });

      if (busyHit) {
        banner.classList.remove("hidden");
        banner.textContent = `⚠️ 抱歉，${dateStr} ${busyHit.startTime}-${busyHit.endTime} 已被其他貴賓預約，請點選上方「建議可約時段」。`;
        submitBtn.disabled = true;
        return false;
      }

      banner.classList.add("hidden");
      submitBtn.disabled = false;
      return true;
    }

    async function handleCustomerBookingSubmit(e) {
      e.preventDefault();
      if (!validateCustomerSlotAvailability()) {
        return showToast("您選擇的時段目前無法預約，請點選上方建議時段", true);
      }
      const catalog = (state.portalData && state.portalData.catalog) || [];
      const selected = catalog.filter(x => state.selectedCustomerServiceIds.indexOf(String(x.id)) !== -1);
      if (selected.length === 0) return showToast("請至少加入一項服務或產品", true);

      const cust = state.portalData && state.portalData.customer;
      const custName = (cust && cust.name) || document.getElementById("cf_name").value.trim() || state.portalLineDisplayName || "線上預約顧客";

      const payload = {
        cid: state.portalCid,
        lineUserId: state.portalLineUserId,
        lineDisplayName: state.portalLineDisplayName,
        customerName: custName,
        date: document.getElementById("cb_date").value,
        startTime: document.getElementById("cb_startTime").value,
        serviceIds: selected.map(s => String(s.id)),
        totalDuration: selected.reduce((s, i) => s + safeNumber(i.duration, 0), 0) || 60,
        totalPrice: selected.reduce((s, i) => s + safeNumber(i.price, 0), 0),
        primaryCategory: selected[0] ? selected[0].category : "",
        servicesText: selected.map(s => s.name).join(" + "),
        note: document.getElementById("cb_note").value.trim()
      };

      const btn = document.getElementById("cb_submitBtn");
      try {
        setButtonBusy(btn, true, "送出預約中...");
        setLoading(true, "送出預約申請中...");
        const res = await apiPost({ action: "submitCustomerBookingRequest", payload });
        if (res.cid) state.portalCid = res.cid;
        document.getElementById("cb_note").value = "";
        state.selectedCustomerServiceIds = [];
        if (!state.portalData) state.portalData = {};
        const optimisticBooking = {
          id: String(res.bookingId || ("LOCAL-" + Date.now())),
          customerId: String(res.cid || state.portalCid || ""),
          customerName: custName,
          date: payload.date,
          startTime: payload.startTime,
          duration: payload.totalDuration,
          service: payload.servicesText,
          finalPrice: payload.totalPrice,
          status: "待審核",
          note: payload.note
        };
        state.portalData.bookings = [optimisticBooking].concat((state.portalData.bookings || []).filter(b => String(b.id) !== optimisticBooking.id));
        renderCustomerPortalView();
        showToast("預約申請已送出！待店家審核確認後將為您排入行程");
      } catch (err) {
        // 若剛好被其他客人搶先一步約走，自動重新載入最新空檔
        await loadCustomerPortalData();
        showToast(err.message || "預約送出失敗，已為您更新最新可約時段", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    /* ==================== 客戶端自助「改期／取消申請」 ==================== */
    function openCustChangeBookingModal(bookingId) {
      const bookings = (state.portalData && state.portalData.bookings) || [];
      const b = bookings.find(x => String(x.id) === String(bookingId));
      if (!b) return;

      document.getElementById("ccb_bookingId").value = b.id;
      document.getElementById("ccb_duration").value = safeNumber(b.duration, 60);
      document.getElementById("ccb_bookingSummary").textContent = `原預約：${b.date} ${b.startTime} · ${b.service}`;
      document.getElementById("ccb_newDate").value = b.date || formatTodayStr();
      document.getElementById("ccb_newDate").min = formatTodayStr();
      document.getElementById("ccb_newStartTime").value = b.startTime || "11:00";
      document.getElementById("ccb_reason").value = "";
      setCustChangeMode("reschedule");
      renderRescheduleRecommendedSlots();
      document.getElementById("custChangeBookingModal").classList.remove("hidden");
    }

    function closeCustChangeBookingModal() {
      document.getElementById("custChangeBookingModal").classList.add("hidden");
    }

    function setCustChangeMode(mode) {
      const isResched = mode === "reschedule";
      document.getElementById("ccb_requestType").value = mode;
      document.getElementById("ccb_modeRescheduleBtn").className = `py-2.5 rounded-xl font-extrabold ${isResched ? "tab-active" : "tab-inactive"}`;
      document.getElementById("ccb_modeCancelBtn").className = `py-2.5 rounded-xl font-extrabold ${!isResched ? "tab-active" : "tab-inactive"}`;
      document.getElementById("ccb_rescheduleFields").classList.toggle("hidden", !isResched);
      const dateInput = document.getElementById("ccb_newDate");
      const timeInput = document.getElementById("ccb_newStartTime");
      if (dateInput) { dateInput.required = isResched; dateInput.disabled = !isResched; }
      if (timeInput) { timeInput.required = isResched; timeInput.disabled = !isResched; }
      document.getElementById("ccb_submitBtn").textContent = isResched ? "送出改期申請通知店家" : "送出取消申請";
    }

    function renderRescheduleRecommendedSlots() {
      const grid = document.getElementById("ccb_recSlotsGrid");
      const bookingId = document.getElementById("ccb_bookingId").value;
      const newDate = document.getElementById("ccb_newDate").value;
      const curTime = document.getElementById("ccb_newStartTime").value;
      const dur = safeNumber(document.getElementById("ccb_duration").value, 60);

      const res = computeRecommendedSlotsForDate(newDate, dur, bookingId);
      if (res.fullDayBlocked) {
        grid.innerHTML = `<span class="text-red-700 font-bold">🚫 ${esc(newDate)} 整天不開放預約，請改選其他日期</span>`;
        return;
      }
      if (res.slots.length === 0) {
        grid.innerHTML = `<span class="text-amber-800 font-semibold">⚠️ 該日已無其他空檔，請改選其他日期</span>`;
        return;
      }
      grid.innerHTML = res.slots.map(t => `
        <button type="button" onclick="document.getElementById('ccb_newStartTime').value='${t}'; renderRescheduleRecommendedSlots();" class="px-2.5 py-1 rounded-lg border text-[11px] font-extrabold tabular-nums ${
          curTime === t ? "slot-chip-active" : "bg-white border-[#decbb9] text-[#5c4638]"
        }">
          ${t}
        </button>
      `).join("");
    }

    async function handleCustChangeBookingSubmit(e) {
      e.preventDefault();
      const requestType = document.getElementById("ccb_requestType").value;
      const bookingId = document.getElementById("ccb_bookingId").value;
      const newDate = document.getElementById("ccb_newDate").value;
      const newStartTime = document.getElementById("ccb_newStartTime").value;
      const reason = document.getElementById("ccb_reason").value.trim();

      const btn = document.getElementById("ccb_submitBtn");
      try {
        setButtonBusy(btn, true, "送出中...");
        setLoading(true, "送出預約異動申請中...");
        const changeResult = await apiPost({
          action: "requestCustomerBookingChange",
          payload: {
            bookingId,
            requestType,
            cid: state.portalCid,
            lineUserId: state.portalLineUserId,
            newDate: requestType === "reschedule" ? newDate : "",
            newStartTime: requestType === "reschedule" ? newStartTime : "",
            reason
          }
        });
        closeCustChangeBookingModal();
        const currentBooking = (state.portalData && state.portalData.bookings || []).find(b => String(b.id) === String(bookingId));
        if (currentBooking) {
          currentBooking.status = String(changeResult.status || (requestType === "reschedule" ? "改期申請中" : "取消申請中"));
          renderCustomerPortalView();
        } else {
          await loadCustomerPortalData();
        }
        const titleEl = document.getElementById("custChangeResultTitle");
        const bodyEl = document.getElementById("custChangeResultBody");
        if (titleEl) titleEl.textContent = requestType === "reschedule" ? "改期申請已送出" : "取消申請已送出";
        if (bodyEl) {
          bodyEl.innerHTML = requestType === "reschedule"
            ? "您的<strong>改期申請</strong>已通知店家，<strong>並不等於已成功改期</strong>。<br>請等候店家確認後，預約時間才會正式更新。"
            : "您的<strong>取消申請</strong>已通知店家，<strong>並不等於已取消成功</strong>。<br>請等候店家確認後，預約狀態才會正式更新。";
        }
        const resultModal = document.getElementById("custChangeResultModal");
        if (resultModal) resultModal.classList.remove("hidden");
        else showToast("申請已送出，請等候店家確認");
      } catch (err) {
        showToast(err.message || "送出申請失敗", true);
      } finally {
        setButtonBusy(btn, false);
        setLoading(false);
      }
    }

    function closeCustChangeResultModal() {
      const m = document.getElementById("custChangeResultModal");
      if (m) m.classList.add("hidden");
    }

    async function copyText(text, successMsg = "已複製") {
      try {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
      } catch (_) {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        showToast(successMsg);
      }
    }

    function customerStatusLabel(st) {
      const s = String(st || "").trim();
      const map = {
        "待審核": "待店家確認",
        "改期申請中": "改期審核中",
        "取消申請中": "取消審核中",
        "尚未到來": "已排程",
        "已報到": "已報到",
        "已完成": "已完成",
        "取消": "已取消",
        "已取消": "已取消"
      };
      return map[s] || s;
    }

    function esc(s) {
      return String(s === null || s === undefined ? "" : s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function escJs(s) {
      return String(s === null || s === undefined ? "" : s)
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "");
    }
  
// Abrogare — Privacy as a Right. Local Privacy Command Center — vanilla JS, zero external network dependencies.
// Talks strictly to same-origin /api/* routes on 127.0.0.1.
// SECURITY: Zero raw HTML injection — all dynamic strings use textContent / replaceChildren(),
// and all icons use safe SVG DOM creation via createElementNS().

import { initDirectoryView } from "./directory.js";
import { initConsumerUx } from "./consumer-ux.js";

const el = (id) => document.getElementById(id);

// ==================== SAFE INLINE SVG ICONS ====================
const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  users: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: "9", cy: "7", r: "4" }],
    ["path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" }],
    ["path", { d: "M16 3.13a4 4 0 0 1 0 7.75" }],
  ],
  radar: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["circle", { cx: "12", cy: "12", r: "6" }],
    ["circle", { cx: "12", cy: "12", r: "2" }],
    ["path", { d: "M12 2v4" }],
  ],
  book: [
    ["path", { d: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20" }],
    ["path", { d: "M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" }],
  ],
  link: [
    ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }],
  ],
  file: [
    ["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }],
    ["polyline", { points: "14 2 14 8 20 8" }],
    ["line", { x1: "16", y1: "13", x2: "8", y2: "13" }],
    ["line", { x1: "16", y1: "17", x2: "8", y2: "17" }],
  ],
  lock: [
    ["rect", { x: "3", y: "11", width: "18", height: "11", rx: "2", ry: "2" }],
    ["path", { d: "M7 11V7a5 5 0 0 1 10 0v4" }],
  ],
  plus: [
    ["line", { x1: "12", y1: "5", x2: "12", y2: "19" }],
    ["line", { x1: "5", y1: "12", x2: "19", y2: "12" }],
  ],
  edit: [
    ["path", { d: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" }],
    ["path", { d: "M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" }],
  ],
  play: [["polygon", { points: "6 3 20 12 6 21 6 3" }]],
  search: [
    ["circle", { cx: "11", cy: "11", r: "8" }],
    ["line", { x1: "21", y1: "21", x2: "16.65", y2: "16.65" }],
  ],
  refresh: [
    ["polyline", { points: "23 4 23 10 17 10" }],
    ["path", { d: "M20.49 15a9 9 0 1 1-2.12-9.36L23 10" }],
  ],
  shield: [
    ["path", { d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" }],
    ["path", { d: "m9 12 2 2 4-4" }],
  ],
  check: [
    ["path", { d: "M22 11.08V12a10 10 0 1 1-5.93-9.14" }],
    ["polyline", { points: "22 4 12 14.01 9 11.01" }],
  ],
  sun: [
    ["circle", { cx: "12", cy: "12", r: "5" }],
    ["line", { x1: "12", y1: "1", x2: "12", y2: "3" }],
    ["line", { x1: "12", y1: "21", x2: "12", y2: "23" }],
    ["line", { x1: "4.22", y1: "4.22", x2: "5.64", y2: "5.64" }],
    ["line", { x1: "18.36", y1: "18.36", x2: "19.78", y2: "19.78" }],
    ["line", { x1: "1", y1: "12", x2: "3", y2: "12" }],
    ["line", { x1: "21", y1: "12", x2: "23", y2: "12" }],
    ["line", { x1: "4.22", y1: "19.78", x2: "5.64", y2: "18.36" }],
    ["line", { x1: "18.36", y1: "5.64", x2: "19.78", y2: "4.22" }],
  ],
  moon: [["path", { d: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" }]],
  copy: [
    ["rect", { x: "9", y: "9", width: "13", height: "13", rx: "2", ry: "2" }],
    ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
  ],
  download: [
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
    ["polyline", { points: "7 10 12 15 17 10" }],
    ["line", { x1: "12", y1: "15", x2: "12", y2: "3" }],
  ],
};

function createSvgIcon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of ICON_PATHS[name] || []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

function hydrateIcons() {
  for (const host of document.querySelectorAll("[data-icon]")) {
    host.replaceChildren(createSvgIcon(host.dataset.icon));
  }
}

// ==================== THEME TOGGLE (NON-PII UI PREFERENCE) ====================
const unlockThemeToggle = el("unlock-theme-toggle");
const appThemeToggle = el("app-theme-toggle");

function getTheme() {
  try {
    const saved = localStorage.getItem("abrogare-theme") ?? localStorage.getItem("optoutos-theme");
    return saved === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("abrogare-theme", theme);
  } catch {
    // ignore storage restriction
  }
  const nextIcon = theme === "dark" ? "sun" : "moon";
  const nextLabel = theme === "dark" ? "Light" : "Dark";
  unlockThemeToggle.replaceChildren(createSvgIcon(nextIcon));
  appThemeToggle.replaceChildren(createSvgIcon(nextIcon), document.createTextNode(nextLabel));
}

function toggleTheme() {
  applyTheme(getTheme() === "dark" ? "light" : "dark");
}
unlockThemeToggle.addEventListener("click", toggleTheme);
appThemeToggle.addEventListener("click", toggleTheme);

// ==================== TOASTS ====================
const toastContainer = el("toast-container");
function showToast(message, tone = "emerald") {
  const toast = document.createElement("div");
  toast.className = `toast${tone === "danger" ? " toast-danger" : tone === "info" ? " toast-info" : ""}`;
  toast.textContent = message;
  toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), 3600);
}

// ==================== DOM REFS ====================
const unlockScreen = el("unlock-screen");
const unlockModeBadge = el("unlock-mode-badge");
const unlockHeading = el("unlock-heading");
const unlockSourceNote = el("unlock-source-note");
const unlockStoreChip = el("unlock-store-chip");
const unlockStoreKind = el("unlock-store-kind");
const unlockStoreLabel = el("unlock-store-label");
const firstTimeCallout = el("first-time-callout");
const bwsUnlockBox = el("bws-unlock-box");
const bwsUnlockButton = el("bws-unlock-button");
const storeUnconfiguredWarning = el("store-unconfigured-warning");
const unlockForm = el("unlock-form");
const passphraseLabel = el("passphrase-label");
const passphraseInput = el("passphrase-input");
const togglePassphraseBtn = el("toggle-passphrase-btn");
const strengthMeter = el("strength-meter");
const strengthLabel = el("strength-label");
const confirmPassphraseRow = el("confirm-passphrase-row");
const confirmPassphraseInput = el("confirm-passphrase-input");
const passphraseMatchHint = el("passphrase-match-hint");
const firstTimeWarning = el("first-time-warning");
const unlockSubmitButton = el("unlock-submit-button");
const unlockError = el("unlock-error");
const unlockLetterNotice = el("unlock-letter-notice");
const unlockBrokerCount = el("unlock-broker-count");

const appShell = el("app-shell");
const lockButton = el("lock-button");
const sidebarVaultLabel = el("sidebar-vault-label");
const navCountNeedsYou = el("nav-count-needs-you");
const navCountPeople = el("nav-count-people");
const navCountBrokers = el("nav-count-brokers");
const navCountDirectory = el("nav-count-directory");
const navCountRels = el("nav-count-rels");
const navCountLogs = el("nav-count-logs");
const overviewScreen = el("overview-screen");
const directoryScreen = el("directory-screen");
const privacyShieldScreen = el("privacy-shield-screen");
const statusFlaresolverr = el("status-flaresolverr");
const statusTurnstile = el("status-turnstile");
const statusPaywall = el("status-paywall");
const statusBrokers = el("status-brokers");

const householdScreen = el("household-screen");
const kpiMembers = el("kpi-members");
const kpiMembersSub = el("kpi-members-sub");
const kpiAdapters = el("kpi-adapters");
const kpiAdaptersSub = el("kpi-adapters-sub");
const kpiChecks = el("kpi-checks");
const kpiChecksSub = el("kpi-checks-sub");
const peopleError = el("people-error");
const peopleEmpty = el("people-empty");
const peopleGrid = el("people-grid");
const openAddPersonButton = el("open-add-person-button");
const emptyAddPersonButton = el("empty-add-person-button");

const dashboardScreen = el("dashboard-screen");
const dashboardBackButton = el("dashboard-back-button");
const dashboardHeading = el("dashboard-heading");
const dashboardPersonSelect = el("dashboard-person-select");
const dashboardPersonChips = el("dashboard-person-chips");
const dashboardEditPersonButton = el("dashboard-edit-person-button");
const dashboardNoPeople = el("dashboard-no-people");
const dashboardAddPersonButton = el("dashboard-add-person-button");
const dashboardContent = el("dashboard-content");
const runModePill = el("run-mode-pill");
const modeCardSearch = el("mode-card-search");
const modeCardExecute = el("mode-card-execute");
const modeSearchOnly = el("mode-search-only");
const modeExecute = el("mode-execute");
const executeGuardrail = el("execute-guardrail");
const confirmExecuteCheckbox = el("confirm-execute-checkbox");
const runAllButton = el("run-all-button");
const runDueButton = el("run-due-button");
const runModeHint = el("run-mode-hint");
const runProgressBox = el("run-progress-box");
const runProgressText = el("run-progress-text");
const runProgressCount = el("run-progress-count");
const runProgressBar = el("run-progress-bar");
const runSummaryBox = el("run-summary-box");
const runError = el("run-error");
const brokerCoverageTitle = el("broker-coverage-title");
const brokerCoverageBody = el("broker-coverage-body");
const brokerSearchInput = el("broker-search-input");
const brokersList = el("brokers-list");
const countFilterAll = el("count-filter-all");
const countFilterWorking = el("count-filter-working");
const countFilterSolver = el("count-filter-solver");
const countFilterManual = el("count-filter-manual");
const countFilterMatches = el("count-filter-matches");
const countFilterDue = el("count-filter-due");

const relationshipsScreen = el("relationships-screen");
const relationshipsError = el("relationships-error");
const relEmptyHero = el("rel-empty-hero");
const relAddMemberButton = el("rel-add-member-button");
const relBuilderPanel = el("rel-builder-panel");
const relActivePanel = el("rel-active-panel");
const relationshipForm = el("relationship-form");
const relPersonA = el("rel-person-a");
const relType = el("rel-type");
const relPersonB = el("rel-person-b");
const relSwapBtn = el("rel-swap-btn");
const relSubmitBtn = el("rel-submit-btn");
const relPreview = el("rel-preview");
const relationshipsCountBadge = el("relationships-count-badge");
const relationshipsList = el("relationships-list");

const logsScreen = el("logs-screen");
const logsPersonSelect = el("logs-person-select");
const copyLogsSummaryButton = el("copy-logs-summary-button");
const exportLogsJsonButton = el("export-logs-json-button");
const refreshLogsButton = el("refresh-logs-button");
const logsEmpty = el("logs-empty");
const logsList = el("logs-list");

const personModalBackdrop = el("person-modal-backdrop");
const personEditorHeading = el("person-editor-heading");
const closePersonEditorButton = el("close-person-editor-button");
const personForm = el("person-form");
const personIdInput = el("person-id-input");
const firstNameInput = el("first-name-input");
const middleNameInput = el("middle-name-input");
const lastNameInput = el("last-name-input");
const formerNamesInput = el("former-names-input");
const dobInput = el("dob-input");
const authRoleSelect = el("auth-role-select");
const writtenPermissionWrap = el("written-permission-wrap");
const writtenPermissionInput = el("written-permission-input");
const authorizedAgentNameInput = el("authorized-agent-name-input");
const authorizedAgentEmailInput = el("authorized-agent-email-input");
const writtenPermissionSignedInput = el("written-permission-signed-input");
const btnDownloadAgentPermission = el("btn-download-agent-permission");
const caDropPanel = el("ca-drop-panel");
const caDropCycleDesc = el("ca-drop-cycle-desc");
const dropSubmittedDateInput = el("drop-submitted-date");
const dropStatusSelect = el("drop-status-select");
const dropResidencyVerifiedInput = el("drop-residency-verified");
const dropAgentDisclosedInput = el("drop-agent-disclosed");
const btnSaveDropTracking = el("btn-save-drop-tracking");
const dropAmendLockText = el("drop-amend-lock-text");
const emailsInput = el("emails-input");
const phonesInput = el("phones-input");
const addressesContainer = el("addresses-container");
const addAddressRowButton = el("add-address-row-button");
const notesInput = el("notes-input");
const personFormError = el("person-form-error");
const personCancelButton = el("person-cancel-button");

const confirmModalBackdrop = el("confirm-modal-backdrop");
const confirmModalMessage = el("confirm-modal-message");
const confirmModalClose = el("confirm-modal-close");
const confirmModalCancel = el("confirm-modal-cancel");
const confirmModalAccept = el("confirm-modal-accept");

const reviewModalBackdrop = el("review-modal-backdrop");
const reviewModalTitle = el("review-modal-title");
const reviewStatusBadge = el("review-status-badge");
const reviewModalSubtitle = el("review-modal-subtitle");
const reviewOptoutLink = el("review-optout-link");
const reviewModalClose = el("review-modal-close");
const reviewModalDone = el("review-modal-done");
const reviewModalBody = el("review-modal-body");

// ==================== STATE ====================
let activeView = "overview";
let cachedDashboard = null;
let activeNeedsFilter = "all";
let cachedPeople = [];
let cachedRelationships = [];
let currentPersonId = null;
let currentDashboardRows = [];
let brokerFilter = "all";
let brokerSearchQuery = "";
let latestResultsByBroker = new Map();
let activePollTimer = null;
let activeJobRunning = false;
let isFirstTimeSetup = false;
let pendingConfirmAction = null;
let systemStatus = {
  flaresolverrConfigured: false,
  flaresolverrReachable: null,
  turnstileSolverConfigured: false,
  paywallBypassEnabled: false,
  registeredBrokersCount: 11,
};
let activeReviewBrokerId = null;
let selectedReviewCandidateId = null;
let activeEmailDraft = null;
let activeEmailDraftKind = null;
let activeEmailDraftCandidateId = null;
let activeEmailTransportMeta = null;
let activeEmailClassification = null;
let selectedEmailJurisdictionId = "";
let emailJurisdictions = [];
let emailDraftError = "";
let emailDraftRequestSeq = 0;
let emailDraftInFlight = false;
let emailStatusInFlight = false;
let emailSendInFlight = false;
let emailSyncInFlight = false;

// ==================== API HELPER ====================
/** Goes up on every lock. Work that started under an older value must not touch the page. */
let lockEpoch = 0;
/** What the lock screen says about a letter whose dialog a lock closed: a warning, or that it was saved. */
let letterNotice = "";
const LETTER_SAVED_NOTICE =
  "The letter you were sending when the vault locked was sent and saved. You don't need to send it again.";
/** The last warning from the server that a letter was, or may have been, sent. A lock need not be involved. */
let lastLetterWarning = "";
/** The review dialog's draft that the last warning was about. That dialog shows it only in a toast. */
let unsavedLetterDraft = null;

/** A lock is about to close the send dialogs, so a warning that still applies to one moves to the lock screen. */
function keepOpenLetterWarning() {
  const directoryError = document.querySelector(
    "#registry-email-modal-backdrop:not([hidden]) #registry-email-error:not([hidden])",
  );
  const openInDirectory = directoryError?.textContent === lastLetterWarning;
  const openInReview = activeEmailDraft !== null && activeEmailDraft === unsavedLetterDraft;
  if (lastLetterWarning && (openInDirectory || openInReview)) letterNotice = lastLetterWarning;
}

/** Stays on the lock screen until the next unlock, because a toast is gone in seconds. */
function showLetterNotice() {
  unlockLetterNotice.textContent = letterNotice;
  unlockLetterNotice.className = `callout ${letterNotice === LETTER_SAVED_NOTICE ? "callout-emerald" : "callout-danger"}`;
  unlockLetterNotice.hidden = letterNotice === "";
}

/** A lock came before the answer about a letter. Without the answer, the user could send the letter twice. */
function reportLateLetter(warning) {
  const onLockScreen = !unlockScreen.hidden;
  // Good news is only for this lock screen, and never replaces a warning about another letter.
  if (warning) letterNotice = warning;
  else if (onLockScreen && !letterNotice) letterNotice = LETTER_SAVED_NOTICE;
  if (onLockScreen) showLetterNotice();
  else showToast(warning || LETTER_SAVED_NOTICE, warning ? "danger" : "emerald");
}

/** The last Lock request, in case it is still waiting for an answer. */
let lastLockRequest = null;

async function api(path, options) {
  const opts = options || {};
  const epoch = lockEpoch;
  // A Lock answer deletes the session cookie. After this unlock, that would be the new session's cookie.
  if (path === "/api/unlock") lastLockRequest?.abort();
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  const isUnlockCall = path === "/api/unlock" || path === "/api/unlock/status";
  const isLetterWarning = body.emailSent === true || body.emailMayHaveSent === true;
  if (isLetterWarning) lastLetterWarning = body.error;
  // The Lock button handles late answers itself, because it must still say if the vault wasn't locked.
  if (!isUnlockCall && path !== "/api/lock" && epoch !== lockEpoch) {
    // A late answer is dropped, except for what it says about a letter.
    if (isLetterWarning) reportLateLetter(body.error);
    else if (res.ok && body.sent && path.endsWith("/email-send")) reportLateLetter("");
    const err = new Error("The vault was locked before this finished.");
    err.status = 423;
    throw err;
  }
  if (!res.ok) {
    // On the lock screen there is no session left to lose, and reacting again would loop.
    if ((res.status === 401 || res.status === 423) && !isUnlockCall && !appShell.hidden) {
      void handleSessionLost(res.status);
    }
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ==================== SYSTEM STATUS ====================
function setStatusRow(row, dotClass, valText, title = "") {
  if (!row) return;
  const dot = row.querySelector(".status-dot");
  const val = row.querySelector(".status-val");
  if (dot) dot.className = `status-dot ${dotClass}`;
  if (val) val.textContent = valText;
  if (title) {
    row.title = title;
  } else {
    row.removeAttribute("title");
  }
}

function builtinUnavailableLabel(reason) {
  if (!reason) return "Unavailable";
  if (/kernel/i.test(reason)) return "Kernel <3.17";
  if (/xvfb/i.test(reason)) return "No Xvfb";
  if (/chromium/i.test(reason)) return "No Chromium";
  return "Unavailable";
}

function hasBuiltinSolverReady(status = systemStatus) {
  return status.builtinSolverEnabled === true && status.builtinSolverAvailable !== false;
}

function hasEffectiveChallengeSolver(status = systemStatus) {
  return (
    status.flaresolverrReachable === true ||
    (status.flaresolverrConfigured === true && status.flaresolverrReachable !== false) ||
    hasBuiltinSolverReady(status)
  );
}

function hasEffectiveTurnstileSolver(status = systemStatus) {
  return (
    status.turnstileSolverReachable === true ||
    (status.turnstileSolverConfigured === true && status.turnstileSolverReachable !== false) ||
    hasBuiltinSolverReady(status)
  );
}

async function refreshSystemStatus(opts = {}) {
  const probe = opts.probe === true;
  try {
    const s = await api(probe ? "/api/system/status?probe=1" : "/api/system/status");
    systemStatus = s;
    const builtinReady = hasBuiltinSolverReady(s);
    const unavailableReason =
      typeof s.builtinSolverUnavailableReason === "string" ? s.builtinSolverUnavailableReason : "";

    if (!s.flaresolverrConfigured) {
      if (builtinReady) {
        setStatusRow(statusFlaresolverr, "dot-emerald", "Built-in");
      } else if (s.builtinSolverEnabled === true && s.builtinSolverAvailable === false) {
        setStatusRow(
          statusFlaresolverr,
          "dot-amber",
          builtinUnavailableLabel(unavailableReason),
          unavailableReason,
        );
      } else {
        setStatusRow(statusFlaresolverr, "dot-muted", "Off");
      }
    } else if (s.flaresolverrReachable === true) {
      setStatusRow(statusFlaresolverr, "dot-emerald", "Online");
    } else if (s.flaresolverrReachable === false) {
      setStatusRow(
        statusFlaresolverr,
        builtinReady ? "dot-emerald" : "dot-danger",
        builtinReady ? "Built-in" : "Offline",
      );
    } else {
      setStatusRow(statusFlaresolverr, "dot-emerald", "Configured");
    }

    if (!s.turnstileSolverConfigured) {
      if (builtinReady) {
        setStatusRow(statusTurnstile, "dot-emerald", "Built-in");
      } else if (s.builtinSolverEnabled === true && s.builtinSolverAvailable === false) {
        setStatusRow(
          statusTurnstile,
          "dot-amber",
          builtinUnavailableLabel(unavailableReason),
          unavailableReason,
        );
      } else {
        setStatusRow(statusTurnstile, "dot-muted", "Off");
      }
    } else if (s.turnstileSolverReachable === true) {
      setStatusRow(statusTurnstile, "dot-emerald", "Online");
    } else if (s.turnstileSolverReachable === false) {
      setStatusRow(
        statusTurnstile,
        builtinReady ? "dot-emerald" : "dot-danger",
        builtinReady ? "Built-in" : "Offline",
      );
    } else {
      setStatusRow(statusTurnstile, "dot-emerald", "Configured");
    }

    setStatusRow(
      statusPaywall,
      s.paywallBypassEnabled ? "dot-amber" : "dot-muted",
      s.paywallBypassEnabled ? "Opted in" : "Off",
    );
    const tierBCount = typeof s.tierBCatalogCount === "number" ? s.tierBCatalogCount : 0;
    setStatusRow(
      statusBrokers,
      "dot-sky",
      tierBCount > 0
        ? `${s.registeredBrokersCount} live · ${tierBCount} dir`
        : `${s.registeredBrokersCount} total`,
    );
    const statusSchedulerEl = document.getElementById("status-scheduler");
    if (statusSchedulerEl) {
      const sched = s.scheduler;
      if (sched && sched.running) {
        setStatusRow(statusSchedulerEl, "dot-amber", "Scanning…");
      } else if (sched && sched.enabled) {
        const hrs = Math.round((sched.tickIntervalMinutes || 360) / 60);
        const label =
          sched.tickIntervalMinutes < 60
            ? `On · ${sched.tickIntervalMinutes}m`
            : hrs >= 24 && hrs % 24 === 0
              ? `On · ${hrs / 24}d`
              : `On · ${hrs}h`;
        setStatusRow(statusSchedulerEl, "dot-emerald", label);
      } else if (sched && sched.backgroundActive) {
        setStatusRow(statusSchedulerEl, "dot-emerald", "Bg active");
      } else {
        setStatusRow(statusSchedulerEl, "dot-muted", "Off");
      }
    }
    navCountBrokers.textContent = String(s.registeredBrokersCount);
    if (navCountDirectory && tierBCount > 0) {
      navCountDirectory.textContent = String(s.registeredBrokersCount + tierBCount);
    }
    kpiAdapters.textContent = String(s.registeredBrokersCount);
    unlockBrokerCount.textContent =
      tierBCount > 0
        ? `${s.registeredBrokersCount} live adapters · ${tierBCount} registry brokers`
        : `${s.registeredBrokersCount} brokers registered`;
    if (currentDashboardRows.length > 0) {
      renderBrokers(currentDashboardRows);
      updateRunModeUI();
    }
  } catch {
    setStatusRow(statusFlaresolverr, "dot-amber", "Unknown");
  }
}

// ==================== NAVIGATION ====================
let directoryController = null;
let consumerUxController = null;

function setActiveView(viewName) {
  activeView = viewName;
  if (overviewScreen) overviewScreen.hidden = viewName !== "overview";
  householdScreen.hidden = viewName !== "household";
  dashboardScreen.hidden = viewName !== "brokers";
  if (directoryScreen) directoryScreen.hidden = viewName !== "directory";
  if (privacyShieldScreen) privacyShieldScreen.hidden = viewName !== "privacy-shield";
  relationshipsScreen.hidden = viewName !== "relationships";
  logsScreen.hidden = viewName !== "logs";

  for (const btn of document.querySelectorAll("[data-nav]")) {
    btn.classList.toggle("active", btn.dataset.nav === viewName);
  }
}

for (const btn of document.querySelectorAll("[data-nav]")) {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.nav;
    if (target === "overview") {
      setActiveView("overview");
      await refreshOverview();
    } else if (target === "household") {
      setActiveView("household");
      await refreshHousehold();
    } else if (target === "brokers") {
      if (!currentPersonId && cachedPeople.length > 0) {
        currentPersonId = cachedPeople[0].id;
      }
      setActiveView("brokers");
      await refreshDashboard();
    } else if (target === "directory") {
      if (!currentPersonId && cachedPeople.length > 0) {
        currentPersonId = cachedPeople[0].id;
      }
      setActiveView("directory");
      if (directoryController) await directoryController.refresh();
    } else if (target === "privacy-shield") {
      setActiveView("privacy-shield");
      if (consumerUxController) {
        await consumerUxController.loadPrivacyShield();
        await consumerUxController.loadSyncSettings();
      }
    } else if (target === "relationships") {
      setActiveView("relationships");
      await refreshHousehold();
    } else if (target === "logs") {
      if (!currentPersonId && cachedPeople.length > 0) {
        currentPersonId = cachedPeople[0].id;
      }
      setActiveView("logs");
      syncPersonSelectors();
      await refreshLogs();
    }
  });
}

// ==================== UNLOCK / LOCK FLOW ====================
function stopPolling() {
  if (activePollTimer !== null) {
    clearTimeout(activePollTimer);
    activePollTimer = null;
  }
  activeJobRunning = false;
}

function updatePassphraseFeedback() {
  if (!isFirstTimeSetup) return;
  const val = passphraseInput.value;
  let score = 0;
  if (val.length >= 8) score++;
  if (val.length >= 14) score++;
  if (/[A-Z]/.test(val) && /[a-z]/.test(val)) score++;
  if (/\d/.test(val) || /[^A-Za-z0-9]/.test(val)) score++;

  const bars = strengthMeter.querySelectorAll(".strength-bar");
  bars.forEach((b, idx) => {
    b.className = "strength-bar" + (idx < score ? ` lvl-${score}` : "");
  });
  const labels = ["Enter at least 12 characters", "Weak passphrase", "Fair passphrase", "Good passphrase", "Strong passphrase"];
  strengthLabel.textContent = val.length === 0 ? labels[0] : labels[score];

  const confirm = confirmPassphraseInput.value;
  if (confirm.length > 0) {
    passphraseMatchHint.hidden = false;
    if (confirm === val) {
      passphraseMatchHint.textContent = "Passphrases match.";
      passphraseMatchHint.style.color = "var(--emerald-bright)";
    } else {
      passphraseMatchHint.textContent = "Passphrases do not match yet.";
      passphraseMatchHint.style.color = "var(--danger)";
    }
  } else {
    passphraseMatchHint.hidden = true;
  }
}

passphraseInput.addEventListener("input", updatePassphraseFeedback);
confirmPassphraseInput.addEventListener("input", updatePassphraseFeedback);

togglePassphraseBtn.addEventListener("click", () => {
  const showing = passphraseInput.type === "text";
  passphraseInput.type = showing ? "password" : "text";
  confirmPassphraseInput.type = showing ? "password" : "text";
  togglePassphraseBtn.textContent = showing ? "Show" : "Hide";
});

// ==================== VAULT LOCK ====================
const LOCK_CHECK_MAX_MS = 60_000;
const LOCK_CHECK_GRACE_MS = 250;
const LOCK_CHECK_TIMEOUT_MS = 10_000;
let lockCheckTimer = null;
let lockCheckAskedAt = 0;
let idleDeadline = null;
let lastUnlockStatus = null;

/** Closes every dialog and empties it, so no household data stays behind the lock screen. */
function clearDialogs() {
  closePersonEditor();
  personEditorHeading.textContent = "Add Household Member";
  addressesContainer.replaceChildren();

  closeConfirmModal();
  confirmModalMessage.textContent = "";

  closeReviewModal();
  reviewModalTitle.textContent = "";
  reviewModalSubtitle.textContent = "";
  for (const img of reviewModalBody.querySelectorAll('img[src^="blob:"]')) URL.revokeObjectURL(img.src);
  reviewModalBody.replaceChildren();

  closeEngineQueueModal();
  if (engineQueueStats) engineQueueStats.replaceChildren();
  if (engineQueueList) engineQueueList.replaceChildren();

  closeSettingsModal();
  if (settingsForm) settingsForm.dataset.loaded = "false";
  const mcpTokenPreview = document.getElementById("setting-mcp-token-preview");
  if (mcpTokenPreview) mcpTokenPreview.textContent = "";
  const mcpSnippets = document.getElementById("mcp-snippets-wrap");
  if (mcpSnippets) mcpSnippets.hidden = true;

  for (const message of [
    personFormError,
    settingsError,
    settingsFeedback,
    emailTestFeedback,
    document.getElementById("mcp-feedback"),
  ]) {
    if (!message) continue;
    message.textContent = "";
    message.hidden = true;
  }

  // Covers every dialog, so one added later is closed and emptied too.
  for (const dialog of document.querySelectorAll(".modal-backdrop")) {
    dialog.hidden = true;
    for (const form of dialog.querySelectorAll("form")) form.reset();
    for (const field of dialog.querySelectorAll("input, textarea")) {
      if (field.type !== "checkbox" && field.type !== "radio") field.value = "";
    }
  }
  // The alias example repeats the From address, so redraw it from the emptied fields.
  updateEmailAliasControls();
}

/** The one cleanup for manual Lock, a lock from elsewhere, and idle expiry. */
function clearLockedSessionUi() {
  lockEpoch += 1;
  keepOpenLetterWarning();
  stopPolling();
  stopSchedulerPolling();
  currentPersonId = null;
  latestResultsByBroker.clear();
  cachedDashboard = null;
  // Only when a session was on screen, so a first visit still opens on the overview.
  if (!appShell.hidden) activeView = "household";
  if (navCountNeedsYou) {
    navCountNeedsYou.textContent = "0";
    navCountNeedsYou.className = "nav-badge";
  }
  if (directoryController) directoryController.clearAndReset();
  if (consumerUxController) consumerUxController.reset();
  clearDialogs();
  toastContainer.replaceChildren();
  const lockedSchedStatus = document.getElementById("setting-scheduler-status-text");
  if (lockedSchedStatus) lockedSchedStatus.textContent = "Scheduler is off.";
  const lockedSchedRow = document.getElementById("status-scheduler");
  if (lockedSchedRow) setStatusRow(lockedSchedRow, "dot-muted", "Off");
}

/** Nothing tells an idle tab that the vault locked, so it asks at the deadline and every minute. */
function scheduleLockCheck() {
  clearTimeout(lockCheckTimer);
  lockCheckTimer = null;
  if (appShell.hidden) return;
  const now = Date.now();
  // Counted from when the last check was sent, so a slow answer doesn't stretch the interval.
  const untilNextCheck = Math.max(0, lockCheckAskedAt + LOCK_CHECK_MAX_MS - now);
  const untilDeadline =
    idleDeadline === null || idleDeadline <= now ? LOCK_CHECK_MAX_MS : idleDeadline - now + LOCK_CHECK_GRACE_MS;
  lockCheckTimer = setTimeout(
    () => void checkVaultLock(),
    Math.min(LOCK_CHECK_MAX_MS, untilNextCheck, untilDeadline),
  );
}

function noteUnlockedStatus(status) {
  lastUnlockStatus = status;
  idleDeadline =
    typeof status.idleRemainingMs === "number" ? Date.now() + status.idleRemainingMs : null;
  scheduleLockCheck();
}

/** Reports `locked` for this browser: a vault that another browser has taken over counts too. */
async function fetchUnlockStatus() {
  lockCheckAskedAt = Date.now();
  const status = await api("/api/unlock/status", { signal: AbortSignal.timeout(LOCK_CHECK_TIMEOUT_MS) });
  // A proxy or sign-in page can answer 200 as well. That proves nothing about the vault.
  if (typeof status.locked !== "boolean") throw new Error("Abrogare didn't answer the lock check.");
  return { ...status, locked: status.locked || status.sessionActive === false };
}

async function checkVaultLock() {
  if (appShell.hidden) return;
  const epoch = lockEpoch;
  let status = null;
  try {
    status = await fetchUnlockStatus();
  } catch {
    // No usable answer. Before the deadline that proves nothing, so try again later.
  }
  if (epoch !== lockEpoch) {
    // The tab was locked, and maybe unlocked again, since this was asked. The answer is out of date.
    scheduleLockCheck();
    return;
  }
  if (status && !status.locked) {
    noteUnlockedStatus(status);
  } else if (status) {
    showLockScreen(status);
  } else if (idleDeadline !== null && Date.now() >= idleDeadline) {
    void showLockScreenNow();
  } else {
    scheduleLockCheck();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void checkVaultLock();
});
window.addEventListener("pageshow", () => void checkVaultLock());

/** A 401 or 423 while the app is on screen: this tab no longer has a session. */
async function handleSessionLost(httpStatus) {
  if (httpStatus === 401) {
    // Another browser holds the session now, so there is nothing left to ask.
    void showLockScreenNow();
    return;
  }
  clearLockedSessionUi();
  const epoch = lockEpoch;
  try {
    await refreshUnlockStatus();
  } catch {
    if (epoch === lockEpoch) void showLockScreenNow();
  }
}

function showLockScreen(status) {
  clearLockedSessionUi();
  clearTimeout(lockCheckTimer);
  lockCheckTimer = null;
  idleDeadline = null;
  unlockScreen.hidden = false;
  appShell.hidden = true;
  lockButton.hidden = true;
  unlockError.hidden = true;
  showLetterNotice();
  renderUnlockForm(status);
  void refreshSystemStatus({ probe: false });
}

/** Locks the tab without waiting for the server, using the last status it gave. */
async function showLockScreenNow() {
  showLockScreen(lastUnlockStatus);
  if (!isFirstTimeSetup) return;
  // The first save creates the vault file, and the last status may be older than that.
  const epoch = lockEpoch;
  const status = await fetchUnlockStatus().catch(() => null);
  if (status?.storeExists && epoch === lockEpoch && appShell.hidden) renderUnlockForm(status);
}

function renderUnlockForm(status) {
  const isBws = status.source === "bws";
  isFirstTimeSetup = !isBws && status.storeConfigured && !status.storeExists;

  unlockModeBadge.className = `badge ${isBws ? "badge-emerald" : isFirstTimeSetup ? "badge-sky" : "badge-emerald"}`;
  unlockModeBadge.textContent = isBws
    ? "BITWARDEN SECRETS MANAGER"
    : isFirstTimeSetup
      ? "FIRST-TIME SETUP · NEW VAULT"
      : "AES-256-GCM LOCAL VAULT";

  unlockHeading.textContent = isBws
    ? "Unlock Household Vault"
    : isFirstTimeSetup
      ? "Create Your Encrypted Vault"
      : "Unlock Household Vault";

  unlockSourceNote.textContent = isBws
    ? "One-click unlock using your configured Bitwarden secret."
    : isFirstTimeSetup
      ? "Create a new passphrase to encrypt your local household store. Auto-locks after 15 min idle."
      : "Enter the passphrase you created for this local household store. Auto-locks after 15 min idle.";

  if (status.storeLabel) {
    unlockStoreKind.textContent = isBws ? "Secret ID" : "Local File";
    const displayLabel = isBws
      ? status.storeLabel.replace(/^Bitwarden Secrets Manager\s*\((.+)\)$/i, "$1")
      : status.storeLabel;
    unlockStoreLabel.textContent = displayLabel;
    unlockStoreLabel.title = status.storeLabel;
    unlockStoreChip.hidden = false;
  } else {
    unlockStoreChip.hidden = true;
  }

  bwsUnlockBox.hidden = !isBws;
  const bwsLanSecretRow = document.getElementById("bws-lan-secret-row");
  const bwsLanSecretInput = document.getElementById("bws-lan-secret-input");
  if (bwsLanSecretRow) {
    bwsLanSecretRow.hidden = !(isBws && status.bwsLanUnlockSecretRequired);
  }
  if (bwsLanSecretInput) {
    bwsLanSecretInput.value = "";
  }
  firstTimeCallout.hidden = !isFirstTimeSetup;
  storeUnconfiguredWarning.hidden = isBws || status.storeConfigured;
  unlockForm.hidden = isBws || !status.storeConfigured;
  strengthMeter.hidden = !isFirstTimeSetup;
  confirmPassphraseRow.hidden = !isFirstTimeSetup;
  confirmPassphraseInput.required = isFirstTimeSetup;
  firstTimeWarning.hidden = !isFirstTimeSetup;
  passphraseLabel.textContent = isFirstTimeSetup ? "Choose a new passphrase" : "Passphrase";
  passphraseInput.placeholder = isFirstTimeSetup ? "Create a strong passphrase…" : "Enter your passphrase…";
  unlockSubmitButton.textContent = isFirstTimeSetup ? "Create & Unlock Vault" : "Unlock Vault";
  updatePassphraseFeedback();
}

async function refreshUnlockStatus() {
  stopPolling();
  const epoch = lockEpoch;
  const status = await fetchUnlockStatus();
  if (epoch !== lockEpoch) {
    // The tab was locked, and maybe unlocked again, since this was asked. If the app is on screen, ask again.
    void checkVaultLock();
    return;
  }
  if (status.locked) {
    showLockScreen(status);
    return;
  }

  unlockScreen.hidden = true;
  appShell.hidden = false;
  letterNotice = "";
  lockButton.hidden = false;
  sidebarVaultLabel.textContent =
    status.source === "bws" ? "Bitwarden Vault" : "Local AES-256-GCM";
  noteUnlockedStatus(status);

  await Promise.all([refreshHousehold(), refreshOverview(), refreshSystemStatus({ probe: true })]);
  if (activeView === "brokers") {
    setActiveView("brokers");
    await refreshDashboard();
  } else if (activeView === "logs") {
    setActiveView("logs");
    await refreshLogs();
  } else if (activeView === "directory") {
    setActiveView("directory");
    if (directoryController) await directoryController.refresh();
  } else {
    setActiveView(activeView);
  }
}

unlockForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  unlockError.hidden = true;
  unlockSubmitButton.disabled = true;
  try {
    await api("/api/unlock", {
      method: "POST",
      body: JSON.stringify({
        passphrase: passphraseInput.value,
        ...(confirmPassphraseRow.hidden ? {} : { confirmPassphrase: confirmPassphraseInput.value }),
      }),
    });
    passphraseInput.value = "";
    confirmPassphraseInput.value = "";
    passphraseInput.type = "password";
    confirmPassphraseInput.type = "password";
    togglePassphraseBtn.textContent = "Show";
    showToast(isFirstTimeSetup ? "Encrypted vault created and unlocked." : "Vault unlocked.");
    await refreshUnlockStatus();
  } catch (err) {
    unlockError.textContent = err.message;
    unlockError.hidden = false;
  } finally {
    unlockSubmitButton.disabled = false;
  }
});

bwsUnlockButton.addEventListener("click", async () => {
  unlockError.hidden = true;
  bwsUnlockButton.disabled = true;
  try {
    const bwsLanSecretInput = document.getElementById("bws-lan-secret-input");
    const bwsLanSecretRow = document.getElementById("bws-lan-secret-row");
    const payload =
      bwsLanSecretRow && !bwsLanSecretRow.hidden && bwsLanSecretInput
        ? { unlockSecret: bwsLanSecretInput.value }
        : {};
    await api("/api/unlock", { method: "POST", body: JSON.stringify(payload) });
    if (bwsLanSecretInput) bwsLanSecretInput.value = "";
    showToast("Bitwarden vault unlocked.");
    await refreshUnlockStatus();
  } catch (err) {
    unlockError.textContent = err.message;
    unlockError.hidden = false;
  } finally {
    bwsUnlockButton.disabled = false;
  }
});

lockButton.addEventListener("click", async () => {
  const epoch = lockEpoch;
  // If Lock is clicked twice, only the newest request reports back.
  lastLockRequest?.abort();
  const request = new AbortController();
  lastLockRequest = request;
  // Nothing is cleared until the server confirms: if the request fails, the vault is still open.
  try {
    const answer = await api("/api/lock", { method: "POST", signal: request.signal });
    // A proxy or sign-in page can answer 200 as well, without the request ever reaching the server.
    if (answer.locked !== true) throw new Error("Abrogare didn't confirm the lock.");
  } catch (err) {
    if (request.signal.aborted) return;
    if (err.status === 401) {
      // The lock screen is already up, but it must not look as if the vault itself was locked.
      unlockError.textContent =
        "The vault wasn't locked. This browser is no longer signed in, and the vault may still be open in another one. To lock it, unlock it here first.";
      unlockError.hidden = false;
    } else if (err.status !== 423) {
      showToast("The vault couldn't be locked. Try again.", "danger");
    }
    return;
  }
  if (epoch !== lockEpoch) {
    // Something else locked this tab first. Another tab may have unlocked the vault since, so don't say it's locked.
    void checkVaultLock();
    return;
  }
  // The server confirmed the lock, so don't keep the app on screen while asking for the status.
  void showLockScreenNow();
  showToast("Vault locked and memory cleared.", "info");
});

// ==================== HELPERS ====================
function fullName(person) {
  return [person.firstName, person.middleName, person.lastName].filter(Boolean).join(" ");
}

function initialsOf(person) {
  const f = (person.firstName || "?")[0] || "?";
  const l = (person.lastName || "")[0] || "";
  return (f + l).toUpperCase();
}

function avatarVariantClass(id) {
  let sum = 0;
  for (let i = 0; i < (id || "").length; i++) sum += id.charCodeAt(i);
  const mod = sum % 4;
  return mod === 0 ? "" : ` avatar-alt-${mod}`;
}

function statusTone(status) {
  switch (status) {
    case "submitted":
    case "confirmed":
      return "emerald";
    case "dry_run_match_found":
      return "sky";
    case "requires_manual_verification":
    case "requires_extra_data_approval":
    case "pending":
      return "amber";
    case "failed":
      return "danger";
    case "no_match_found":
    default:
      return "muted";
  }
}

const STATUS_LABEL_OVERRIDES = {
  wants_id: "Demands ID",
  wants_details: "Demands Extra PII",
  use_form: "Directed to Form",
  click_link: "Confirm Link",
  done_claimed: "Done (Broker Claim)",
  no_record: "No Record Claimed",
  final_notice_sent: "Final Notice Sent",
  requires_extra_data_approval: "Blocked: Extra PII Demanded",
};

const EMAIL_FIELD_LABELS = {
  firstName: "First name",
  lastName: "Last name",
  middleName: "Middle name",
  formerNames: "Former / maiden names",
  matchedFormerName: "Listing name matched",
  formerNamesQueried: "Former names searched",
  email: "Reply email",
  location: "City & state",
  profileUrl: "Listing URL",
  dateOfBirth: "Date of birth",
  phones: "Phone numbers",
  street: "Street address",
  zip: "ZIP code",
  relatives: "Linked relatives",
};

function formatEmailFieldLabel(key) {
  return EMAIL_FIELD_LABELS[key] || key;
}

function formatStatusLabel(status) {
  if (!status) return "Never checked";
  if (STATUS_LABEL_OVERRIDES[status]) return STATUS_LABEL_OVERRIDES[status];
  return status
    .replaceAll("_", " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function syncPersonSelectors() {
  for (const select of [dashboardPersonSelect, logsPersonSelect]) {
    select.replaceChildren();
    for (const p of cachedPeople) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = fullName(p);
      select.appendChild(opt);
    }
    if (currentPersonId && cachedPeople.some((p) => p.id === currentPersonId)) {
      select.value = currentPersonId;
    } else if (cachedPeople.length > 0) {
      currentPersonId = cachedPeople[0].id;
      select.value = currentPersonId;
    }
  }
}

// ==================== CONFIRM DELETE MODAL ====================
function openConfirmModal(message, onAccept) {
  confirmModalMessage.textContent = message;
  pendingConfirmAction = onAccept;
  confirmModalBackdrop.hidden = false;
  confirmModalAccept.focus();
}

function closeConfirmModal() {
  confirmModalBackdrop.hidden = true;
  pendingConfirmAction = null;
}

confirmModalClose.addEventListener("click", closeConfirmModal);
confirmModalCancel.addEventListener("click", closeConfirmModal);
confirmModalBackdrop.addEventListener("click", (e) => {
  if (e.target === confirmModalBackdrop) closeConfirmModal();
});
confirmModalAccept.addEventListener("click", async () => {
  const fn = pendingConfirmAction;
  closeConfirmModal();
  if (fn) await fn();
});

// ==================== PERSON EDITOR MODAL ====================
function addAddressRow(addr = {}) {
  const wrapper = document.createElement("div");
  wrapper.className = "address-item";

  const row = document.createElement("div");
  row.className = "address-row";

  const street = document.createElement("input");
  street.placeholder = "Street (e.g. 123 Main St)";
  street.value = addr.street || "";
  street.dataset.field = "street";

  const city = document.createElement("input");
  city.placeholder = "City";
  city.value = addr.city || "";
  city.dataset.field = "city";

  const state = document.createElement("input");
  state.placeholder = "ST";
  state.maxLength = 24;
  state.value = addr.state || "";
  state.dataset.field = "state";

  const zip = document.createElement("input");
  zip.placeholder = "ZIP";
  zip.value = addr.zip || "";
  zip.dataset.field = "zip";

  const verifyBtn = document.createElement("button");
  verifyBtn.type = "button";
  verifyBtn.className = "btn btn-secondary btn-sm";
  verifyBtn.textContent = "Verify";
  verifyBtn.title = "Standardize offline (USPS Pub 28) or opt-in verify via US Census Geocoder";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "btn btn-ghost btn-sm";
  removeBtn.textContent = "✕";
  removeBtn.title = "Remove address row";
  removeBtn.addEventListener("click", () => wrapper.remove());

  const feedback = document.createElement("div");
  feedback.className = "address-verify-box";
  feedback.hidden = true;

  function applyAddress(a) {
    street.value = a.street || "";
    city.value = a.city || "";
    state.value = a.state || "";
    zip.value = a.zip || "";
    feedback.hidden = true;
    showToast("Official standardized address applied.");
  }

  async function runValidation(useCensus) {
    verifyBtn.disabled = true;
    verifyBtn.textContent = useCensus ? "Checking…" : "…";
    try {
      const res = await api("/api/addresses/validate", {
        method: "POST",
        body: JSON.stringify({
          street: street.value,
          city: city.value,
          state: state.value,
          zip: zip.value,
          useCensus,
        }),
      });
      feedback.replaceChildren();
      feedback.hidden = false;

      const off = res.offline;
      if (off.errors && off.errors.length > 0) {
        const errP = document.createElement("div");
        errP.className = "address-verify-error";
        errP.textContent = off.errors.join(" ");
        feedback.appendChild(errP);
      }
      if (off.warnings && off.warnings.length > 0) {
        const warnP = document.createElement("div");
        warnP.className = "address-verify-warn";
        warnP.textContent = off.warnings.join(" ");
        feedback.appendChild(warnP);
      }

      if (off.changed && off.errors.length === 0) {
        const norm = off.normalized;
        const line = document.createElement("div");
        line.className = "address-suggestion-row";
        const label = document.createElement("span");
        label.textContent = `USPS Pub 28 (offline): ${[norm.street, norm.city, norm.state, norm.zip].filter(Boolean).join(", ")}`;
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "btn btn-primary btn-xs";
        useBtn.textContent = "Use standardized";
        useBtn.addEventListener("click", () => applyAddress(norm));
        line.append(label, useBtn);
        feedback.appendChild(line);
      } else if (off.errors.length === 0 && !useCensus) {
        const ok = document.createElement("div");
        ok.className = "address-verify-ok";
        ok.textContent = "Offline format looks clean (USPS Pub 28).";
        feedback.appendChild(ok);
      }

      if (res.census) {
        const msg = document.createElement("div");
        msg.className = res.census.matched ? "address-verify-ok" : "address-verify-warn";
        msg.textContent = res.census.message;
        feedback.appendChild(msg);
        for (const s of res.census.suggestions || []) {
          const sRow = document.createElement("div");
          sRow.className = "address-suggestion-row";
          const sTxt = document.createElement("span");
          sTxt.textContent = `US Census official: ${s.address.street}, ${s.address.city}, ${s.address.state} ${s.address.zip}`;
          const sBtn = document.createElement("button");
          sBtn.type = "button";
          sBtn.className = "btn btn-primary btn-xs";
          sBtn.textContent = "Use official";
          sBtn.addEventListener("click", () => applyAddress(s.address));
          sRow.append(sTxt, sBtn);
          feedback.appendChild(sRow);
        }
      } else {
        const optInRow = document.createElement("div");
        optInRow.className = "address-census-optin";
        const hint = document.createElement("span");
        hint.textContent = "Optional federal lookup (sends only this address to geocoding.geo.census.gov):";
        const censusBtn = document.createElement("button");
        censusBtn.type = "button";
        censusBtn.className = "btn btn-secondary btn-xs";
        censusBtn.textContent = "Verify with US Census";
        censusBtn.addEventListener("click", () => runValidation(true));
        optInRow.append(hint, censusBtn);
        feedback.appendChild(optInRow);
      }
    } catch (err) {
      feedback.replaceChildren();
      feedback.hidden = false;
      const errP = document.createElement("div");
      errP.className = "address-verify-error";
      errP.textContent = err.message;
      feedback.appendChild(errP);
    } finally {
      verifyBtn.disabled = false;
      verifyBtn.textContent = "Verify";
    }
  }

  verifyBtn.addEventListener("click", () => runValidation(false));

  row.append(street, city, state, zip, verifyBtn, removeBtn);
  wrapper.append(row, feedback);
  addressesContainer.appendChild(wrapper);
}

function syncAuthRoleVisibility() {
  if (!authRoleSelect || !writtenPermissionWrap) return;
  writtenPermissionWrap.hidden = authRoleSelect.value !== "authorized_adult";
  if (btnDownloadAgentPermission) {
    btnDownloadAgentPermission.disabled = !personIdInput.value;
  }
}
if (authRoleSelect) {
  authRoleSelect.addEventListener("change", syncAuthRoleVisibility);
}

async function downloadMarkdownFromApi(url, fallbackFilename, mimeType = "text/markdown;charset=utf-8") {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Download failed (${res.status})`);
  }
  const text = await res.text();
  const disposition = res.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="([^"]+)"/i);
  const filename = (match && match[1]) ? match[1] : fallbackFilename;
  const blob = new Blob([text], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

if (btnDownloadAgentPermission) {
  btnDownloadAgentPermission.addEventListener("click", async () => {
    const personId = personIdInput.value;
    if (!personId) {
      showToast("Save the household member first to download a personalized template.", "info");
      return;
    }
    try {
      await downloadMarkdownFromApi(
        `/api/people/${personId}/authorized-agent-permission?format=markdown`,
        "authorized-agent-permission.md",
      );
      showToast("Downloaded 11 CCR § 7063/7621 permission template.", "success");
    } catch (err) {
      showToast(err.message || "Could not download permission template.", "danger");
    }
  });
}

let dropPanelPersonId = null;
let dashboardRefreshSeq = 0;

function resetCaliforniaDropPanel() {
  dropPanelPersonId = null;
  if (caDropPanel) caDropPanel.hidden = true;
  if (btnSaveDropTracking) btnSaveDropTracking.disabled = true;
}

function isCaliforniaPerson(person) {
  if (!person) return false;
  if (person.dropTracking) return true;
  const primary = Array.isArray(person.addresses) ? person.addresses[0] : null;
  if (!primary) return false;
  const country = String(primary.country || "").trim().toUpperCase();
  if (country && !["US", "USA", "UNITED STATES", "UNITED STATES OF AMERICA"].includes(country)) {
    return false;
  }
  const st = String(primary.state || "").trim().toUpperCase();
  return st === "CA" || st === "CALIFORNIA";
}

function renderCaliforniaDropPanel(person, dashboardSummary) {
  if (!caDropPanel) return;
  if (!isCaliforniaPerson(person)) {
    resetCaliforniaDropPanel();
    return;
  }
  dropPanelPersonId = person.id;
  caDropPanel.hidden = false;
  if (btnSaveDropTracking) btnSaveDropTracking.disabled = false;
  const activeCycleDays =
    (dashboardSummary && dashboardSummary.compliance && dashboardSummary.compliance.activeDropCycleDays) ||
    (Date.now() >= Date.UTC(2027, 0, 1) ? 30 : 45);
  if (caDropCycleDesc) {
    caDropCycleDesc.textContent =
      activeCycleDays === 30
        ? "CalPrivacy / CPPA DROP (SB 362 / AB 883): 30-day broker deletion cycle is active. Track submission, residency verification (11 CCR § 7620), and official broker status codes (11 CCR § 7614)."
        : "CalPrivacy / CPPA DROP (SB 362 / AB 883): 45-day cycle in 2026, tightening to 30 days on Jan 1, 2027. Track submission, residency verification (11 CCR § 7620), and official broker status codes (11 CCR § 7614).";
  }
  const tracking = person.dropTracking || {};
  if (dropSubmittedDateInput) {
    dropSubmittedDateInput.value = tracking.submittedAt ? String(tracking.submittedAt).slice(0, 10) : "";
  }
  if (dropStatusSelect) {
    dropStatusSelect.value = tracking.lastDropStatus || "";
  }
  if (dropResidencyVerifiedInput) {
    dropResidencyVerifiedInput.checked = Boolean(tracking.residencyVerified);
  }
  if (dropAgentDisclosedInput) {
    dropAgentDisclosedInput.checked = Boolean(tracking.authorizedAgentDisclosed);
  }
  if (dropAmendLockText) {
    if (tracking.canAmendOrCancelAt) {
      const unlockDate = new Date(tracking.canAmendOrCancelAt);
      const locked = unlockDate.getTime() > Date.now();
      dropAmendLockText.textContent = locked
        ? `11 CCR § 7620(d) 45-day amend/cancel lock until ${unlockDate.toLocaleDateString()}.`
        : `45-day amend/cancel window cleared on ${unlockDate.toLocaleDateString()}.`;
    } else {
      dropAmendLockText.textContent = "Record your DROP submission date to track the 45-day amend/cancel window (11 CCR § 7620(d)).";
    }
  }
}

if (btnSaveDropTracking) {
  btnSaveDropTracking.addEventListener("click", async () => {
    const targetPersonId = dropPanelPersonId;
    if (!targetPersonId || targetPersonId !== currentPersonId) return;
    btnSaveDropTracking.disabled = true;
    try {
      const dateStr = dropSubmittedDateInput ? dropSubmittedDateInput.value.trim() : "";
      const submittedAt = dateStr ? new Date(`${dateStr}T12:00:00.000Z`).toISOString() : null;
      const statusVal = dropStatusSelect ? dropStatusSelect.value.trim() : "";
      await api(`/api/people/${targetPersonId}/drop-tracking`, {
        method: "PUT",
        body: JSON.stringify({
          submittedAt,
          lastDropStatus: statusVal || null,
          residencyVerified: Boolean(dropResidencyVerifiedInput && dropResidencyVerifiedInput.checked),
          authorizedAgentDisclosed: Boolean(dropAgentDisclosedInput && dropAgentDisclosedInput.checked),
        }),
      });
      showToast("California DROP tracking saved to encrypted vault.", "success");
      await refreshDashboard();
    } catch (err) {
      showToast(err.message || "Failed to save California DROP tracking.", "danger");
    } finally {
      if (dropPanelPersonId === currentPersonId && dropPanelPersonId) {
        btnSaveDropTracking.disabled = false;
      }
    }
  });
}

function openPersonEditor(person = null) {
  personFormError.hidden = true;
  addressesContainer.replaceChildren();
  if (person) {
    personEditorHeading.textContent = `Edit ${fullName(person)}`;
    personIdInput.value = person.id;
    firstNameInput.value = person.firstName || "";
    middleNameInput.value = person.middleName || "";
    lastNameInput.value = person.lastName || "";
    if (formerNamesInput) formerNamesInput.value = (person.formerNames || []).join(", ");
    dobInput.value = person.dateOfBirth || "";
    if (authRoleSelect) authRoleSelect.value = person.authorizationRole || "self";
    if (writtenPermissionInput) writtenPermissionInput.checked = Boolean(person.writtenPermissionOnFile);
    if (authorizedAgentNameInput) authorizedAgentNameInput.value = person.authorizedAgentName || "";
    if (authorizedAgentEmailInput) authorizedAgentEmailInput.value = person.authorizedAgentEmail || "";
    if (writtenPermissionSignedInput) writtenPermissionSignedInput.value = person.writtenPermissionSignedAt || "";
    emailsInput.value = (person.emails || []).join("\n");
    phonesInput.value = (person.phones || []).join("\n");
    notesInput.value = person.notes || "";
    if (person.addresses && person.addresses.length > 0) {
      for (const a of person.addresses) addAddressRow(a);
    } else {
      addAddressRow();
    }
  } else {
    personEditorHeading.textContent = "Add Household Member";
    personForm.reset();
    personIdInput.value = "";
    if (authRoleSelect) authRoleSelect.value = "self";
    if (writtenPermissionInput) writtenPermissionInput.checked = false;
    if (authorizedAgentNameInput) authorizedAgentNameInput.value = "";
    if (authorizedAgentEmailInput) authorizedAgentEmailInput.value = "";
    if (writtenPermissionSignedInput) writtenPermissionSignedInput.value = "";
    addAddressRow();
  }
  syncAuthRoleVisibility();
  personModalBackdrop.hidden = false;
  firstNameInput.focus();
}

function closePersonEditor() {
  personModalBackdrop.hidden = true;
  personFormError.hidden = true;
}

openAddPersonButton.addEventListener("click", () => openPersonEditor(null));
emptyAddPersonButton.addEventListener("click", () => openPersonEditor(null));
dashboardAddPersonButton.addEventListener("click", () => openPersonEditor(null));
relAddMemberButton.addEventListener("click", () => openPersonEditor(null));
closePersonEditorButton.addEventListener("click", closePersonEditor);
personCancelButton.addEventListener("click", closePersonEditor);
addAddressRowButton.addEventListener("click", () => addAddressRow());
personModalBackdrop.addEventListener("click", (e) => {
  if (e.target === personModalBackdrop) closePersonEditor();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!reviewModalBackdrop.hidden) closeReviewModal();
    if (!personModalBackdrop.hidden) closePersonEditor();
    if (!confirmModalBackdrop.hidden) closeConfirmModal();
  }
});

function parseLines(raw) {
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

personForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  personFormError.hidden = true;

  const addresses = [];
  for (const row of addressesContainer.querySelectorAll(".address-row")) {
    const street = row.querySelector('[data-field="street"]').value.trim();
    const city = row.querySelector('[data-field="city"]').value.trim();
    const state = row.querySelector('[data-field="state"]').value.trim().toUpperCase();
    const zip = row.querySelector('[data-field="zip"]').value.trim();
    if (!street && !city && !state && !zip) continue;
    if (!street || !city || state.length !== 2 || !zip) {
      personFormError.textContent =
        "Each address needs street, city, a 2-letter state code, and ZIP (or clear the row).";
      personFormError.hidden = false;
      return;
    }
    addresses.push({ street, city, state, zip });
  }

  const selectedRole = authRoleSelect ? authRoleSelect.value : "self";
  const payload = {
    firstName: firstNameInput.value.trim(),
    lastName: lastNameInput.value.trim(),
    middleName: middleNameInput.value.trim() || null,
    formerNames: formerNamesInput ? parseLines(formerNamesInput.value) : [],
    dateOfBirth: dobInput.value.trim() || null,
    authorizationRole: selectedRole,
    writtenPermissionOnFile:
      selectedRole === "authorized_adult" && writtenPermissionInput
        ? Boolean(writtenPermissionInput.checked)
        : false,
    authorizedAgentName:
      selectedRole === "authorized_adult" && authorizedAgentNameInput
        ? authorizedAgentNameInput.value.trim() || null
        : null,
    authorizedAgentEmail:
      selectedRole === "authorized_adult" && authorizedAgentEmailInput
        ? authorizedAgentEmailInput.value.trim() || null
        : null,
    writtenPermissionSignedAt:
      selectedRole === "authorized_adult" && writtenPermissionSignedInput
        ? writtenPermissionSignedInput.value.trim() || null
        : null,
    emails: parseLines(emailsInput.value),
    phones: parseLines(phonesInput.value),
    addresses,
    notes: notesInput.value.trim() || null,
  };

  const editingId = personIdInput.value;
  try {
    if (editingId) {
      await api(`/api/people/${editingId}`, { method: "PATCH", body: JSON.stringify(payload) });
      showToast(`Updated ${payload.firstName} ${payload.lastName}.`);
    } else {
      const created = await api("/api/people", { method: "POST", body: JSON.stringify(payload) });
      if (!currentPersonId) currentPersonId = created.id;
      showToast(`Added ${payload.firstName} ${payload.lastName} to vault.`);
    }
    closePersonEditor();
    await Promise.all([refreshHousehold(), refreshOverview()]);
    if (activeView === "brokers" && currentPersonId) {
      await refreshDashboard();
    }
  } catch (err) {
    personFormError.textContent = err.message;
    personFormError.hidden = false;
  }
});

// ==================== HOUSEHOLD VIEW RENDERING ====================
function renderHousehold(people, relationships) {
  navCountPeople.textContent = String(people.length);
  navCountRels.textContent = String(relationships.length);

  kpiMembers.textContent = String(people.length);
  kpiMembersSub.textContent =
    people.length === 0
      ? "Add yourself or family members"
      : `${relationships.length} linked relationship${relationships.length === 1 ? "" : "s"}`;

  let totalChecks = 0;
  let totalMatches = 0;
  for (const p of people) {
    const entries = Object.values(p.brokerRunHistory || {});
    totalChecks += entries.length;
    totalMatches += entries.filter((e) => e.lastStatus === "dry_run_match_found").length;
  }
  kpiChecks.textContent = String(totalChecks);
  kpiChecksSub.textContent =
    totalMatches > 0
      ? `${totalMatches} dry-run match${totalMatches === 1 ? "" : "es"} awaiting review`
      : "Across all tracked people";

  peopleGrid.replaceChildren();
  peopleEmpty.hidden = people.length > 0;
  peopleGrid.hidden = people.length === 0;

  for (const person of people) {
    const card = document.createElement("article");
    card.className = "member-card";
    card.dataset.personId = person.id;

    const head = document.createElement("div");
    head.className = "member-card-head";

    const avatar = document.createElement("div");
    avatar.className = `avatar${avatarVariantClass(person.id)}`;
    avatar.textContent = initialsOf(person);

    const titleWrap = document.createElement("div");
    const nameEl = document.createElement("h3");
    nameEl.className = "member-name";
    nameEl.textContent = fullName(person);
    const subEl = document.createElement("div");
    subEl.className = "member-sub";
    const relCount = relationships.filter((r) => r.personA === person.id || r.personB === person.id).length;
    subEl.textContent = [
      person.dateOfBirth ? `DOB ${person.dateOfBirth}` : "DOB not set",
      relCount > 0 ? `${relCount} linked relative${relCount === 1 ? "" : "s"}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    titleWrap.append(nameEl, subEl);
    head.append(avatar, titleWrap);

    const meta = document.createElement("div");
    meta.className = "member-meta-list";

    const addMetaRow = (label, valueNodeOrText) => {
      const row = document.createElement("div");
      row.className = "member-meta-row";
      const lbl = document.createElement("span");
      lbl.className = "member-meta-label";
      lbl.textContent = label;
      const val = document.createElement("span");
      if (typeof valueNodeOrText === "string") {
        val.textContent = valueNodeOrText;
      } else {
        val.appendChild(valueNodeOrText);
      }
      row.append(lbl, val);
      meta.appendChild(row);
    };

    if (Array.isArray(person.formerNames) && person.formerNames.length > 0) {
      addMetaRow("Former names", person.formerNames.join(", "));
    }

    const primaryEmail = (person.emails && person.emails[0]) || "—";
    const extraEmails = person.emails && person.emails.length > 1 ? ` (+${person.emails.length - 1})` : "";
    addMetaRow("Email", primaryEmail + extraEmails);

    const primaryPhone = (person.phones && person.phones[0]) || "—";
    const extraPhones = person.phones && person.phones.length > 1 ? ` (+${person.phones.length - 1})` : "";
    addMetaRow("Phone", primaryPhone + extraPhones);

    if (person.addresses && person.addresses.length > 0) {
      const a = person.addresses[0];
      const extraAddr = person.addresses.length > 1 ? ` (+${person.addresses.length - 1})` : "";
      addMetaRow("Location", `${a.city}, ${a.state} ${a.zip}${extraAddr}`);
    } else {
      const warn = document.createElement("span");
      warn.className = "badge badge-amber";
      warn.textContent = "No address (boosts matching)";
      addMetaRow("Location", warn);
    }

    card.append(head, meta);

    if (person.notes) {
      const noteEl = document.createElement("div");
      noteEl.className = "member-note";
      noteEl.textContent = person.notes;
      card.appendChild(noteEl);
    }

    const historyEntries = Object.values(person.brokerRunHistory || {});
    const checkedCount = historyEntries.length;
    const matchCount = historyEntries.filter((h) => h.lastStatus === "dry_run_match_found").length;
    const totalBrokers = Number(kpiAdapters.textContent) || 12;
    const pct = Math.min(100, Math.round((checkedCount / totalBrokers) * 100));

    const cov = document.createElement("div");
    cov.className = "coverage-block";
    const covHead = document.createElement("div");
    covHead.className = "coverage-head";
    const covLeft = document.createElement("span");
    covLeft.textContent = `${checkedCount} / ${totalBrokers} brokers checked`;
    const covRight = document.createElement("span");
    covRight.textContent = matchCount > 0 ? `${matchCount} match found` : `${pct}%`;
    covHead.append(covLeft, covRight);

    const barTrack = document.createElement("div");
    barTrack.className = "mini-bar-track";
    const barFill = document.createElement("div");
    barFill.className = "mini-bar-fill";
    barFill.style.width = `${pct}%`;
    barTrack.appendChild(barFill);
    cov.append(covHead, barTrack);
    card.appendChild(cov);

    const foot = document.createElement("div");
    foot.className = "member-card-foot";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-soft-emerald btn-sm";
    openBtn.textContent = "Brokers & Runs →";
    openBtn.addEventListener("click", () => showDashboard(person.id));

    const secGroup = document.createElement("div");
    secGroup.className = "member-card-secondary";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-secondary btn-sm";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openPersonEditor(person));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-outline-danger btn-sm";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      openConfirmModal(
        `Remove ${fullName(person)} from this encrypted vault? Any linked household relationships referencing them will also be removed.`,
        async () => {
          try {
            await api(`/api/people/${person.id}`, { method: "DELETE" });
            if (currentPersonId === person.id) currentPersonId = null;
            showToast(`Removed ${fullName(person)}.`, "info");
            await Promise.all([refreshHousehold(), refreshOverview()]);
          } catch (err) {
            peopleError.textContent = err.message;
            peopleError.hidden = false;
          }
        },
      );
    });

    secGroup.append(editBtn, delBtn);
    foot.append(openBtn, secGroup);
    card.appendChild(foot);
    peopleGrid.appendChild(card);
  }
}

// ==================== RELATIONSHIPS VIEW ====================
function formatRelationshipConnector(type) {
  switch (type) {
    case "parent":
      return { left: "──", label: "is parent of →", right: "──" };
    case "child":
      return { left: "──", label: "is child of →", right: "──" };
    case "spouse":
      return { left: "↔", label: "spouse", right: "↔" };
    case "sibling":
      return { left: "↔", label: "sibling", right: "↔" };
    case "other":
    default:
      return { left: "↔", label: "other relative", right: "↔" };
  }
}

function updateRelationshipPreview() {
  if (!relPreview) return;
  const optA = relPersonA.options[relPersonA.selectedIndex];
  const optB = relPersonB.options[relPersonB.selectedIndex];
  const nameA = optA ? optA.textContent : "";
  const nameB = optB ? optB.textContent : "";
  const type = relType.value;

  relPreview.replaceChildren();
  relPreview.classList.remove("rel-preview-warn");

  if (!relPersonA.value || !relPersonB.value) {
    if (relSubmitBtn) relSubmitBtn.disabled = true;
    return;
  }

  if (relPersonA.value === relPersonB.value) {
    relPreview.classList.add("rel-preview-warn");
    relPreview.textContent = "Choose two different household members to link.";
    if (relSubmitBtn) relSubmitBtn.disabled = true;
    return;
  }

  if (relSubmitBtn) relSubmitBtn.disabled = false;

  const strongA = document.createElement("strong");
  strongA.textContent = nameA;
  const strongB = document.createElement("strong");
  strongB.textContent = nameB;
  const sub = document.createElement("span");
  sub.className = "rel-preview-sub";

  if (type === "parent") {
    sub.textContent = `(${nameB} is the child of ${nameA})`;
    relPreview.append(strongA, " is the parent of ", strongB, " ", sub);
  } else if (type === "child") {
    sub.textContent = `(${nameB} is the parent of ${nameA})`;
    relPreview.append(strongA, " is the child of ", strongB, " ", sub);
  } else if (type === "spouse") {
    sub.textContent = "(symmetric)";
    relPreview.append(strongA, " and ", strongB, " are spouses ", sub);
  } else if (type === "sibling") {
    sub.textContent = "(symmetric)";
    relPreview.append(strongA, " and ", strongB, " are siblings ", sub);
  } else {
    sub.textContent = "(symmetric)";
    relPreview.append(strongA, " is related to ", strongB, " ", sub);
  }
}

function renderRelationships(people, relationships) {
  relationshipsCountBadge.textContent = `${relationships.length} link${relationships.length === 1 ? "" : "s"}`;
  relationshipsList.replaceChildren();
  const byId = new Map(people.map((p) => [p.id, p]));

  if (relationships.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-inline";
    empty.textContent =
      people.length < 2
        ? "Add at least two household members to start linking relationships."
        : "No relationships linked yet. Use the form above to connect household members.";
    relationshipsList.appendChild(empty);
  } else {
    for (const edge of relationships) {
      const pA = byId.get(edge.personA);
      const pB = byId.get(edge.personB);
      const card = document.createElement("div");
      card.className = "rel-card";

      const nodes = document.createElement("div");
      nodes.className = "rel-nodes";

      const makePersonNode = (p, fallbackId) => {
        const wrap = document.createElement("span");
        wrap.className = "rel-person";
        const av = document.createElement("span");
        av.className = `avatar avatar-sm${avatarVariantClass(fallbackId)}`;
        av.textContent = p ? initialsOf(p) : "?";
        const nm = document.createElement("span");
        nm.textContent = p ? fullName(p) : fallbackId;
        wrap.append(av, nm);
        return wrap;
      };

      const connector = document.createElement("span");
      connector.className = "rel-connector";
      const conn = formatRelationshipConnector(edge.type);
      const typeBadge = document.createElement("span");
      typeBadge.className = "badge badge-sky";
      typeBadge.textContent = conn.label;
      connector.append(document.createTextNode(conn.left), typeBadge, document.createTextNode(conn.right));

      nodes.append(makePersonNode(pA, edge.personA), connector, makePersonNode(pB, edge.personB));

      const unlinkBtn = document.createElement("button");
      unlinkBtn.type = "button";
      unlinkBtn.className = "btn btn-outline-danger btn-sm";
      unlinkBtn.textContent = "Unlink";
      unlinkBtn.addEventListener("click", async () => {
        relationshipsError.hidden = true;
        try {
          await api("/api/relationships", {
            method: "DELETE",
            body: JSON.stringify(edge),
          });
          showToast("Relationship unlinked.", "info");
          await refreshHousehold();
        } catch (err) {
          relationshipsError.textContent = err.message;
          relationshipsError.hidden = false;
        }
      });

      card.append(nodes, unlinkBtn);
      relationshipsList.appendChild(card);
    }
  }

  const canLink = people.length >= 2;
  relEmptyHero.hidden = canLink;
  relBuilderPanel.hidden = !canLink;
  relActivePanel.hidden = !canLink;

  if (canLink) {
    for (const select of [relPersonA, relPersonB]) {
      const prev = select.value;
      select.replaceChildren();
      for (const p of people) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = fullName(p);
        select.appendChild(opt);
      }
      if (prev && people.some((p) => p.id === prev)) select.value = prev;
    }
    if (relPersonA.value === relPersonB.value && people.length > 1) {
      relPersonB.value = people[1].id;
    }
    updateRelationshipPreview();
  }
}

for (const ctrl of [relPersonA, relType, relPersonB]) {
  ctrl.addEventListener("change", updateRelationshipPreview);
}

if (relSwapBtn) {
  relSwapBtn.addEventListener("click", () => {
    const tmp = relPersonA.value;
    relPersonA.value = relPersonB.value;
    relPersonB.value = tmp;
    updateRelationshipPreview();
  });
}

relationshipForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  relationshipsError.hidden = true;
  try {
    await api("/api/relationships", {
      method: "POST",
      body: JSON.stringify({
        personA: relPersonA.value,
        personB: relPersonB.value,
        type: relType.value,
      }),
    });
    showToast("Relationship linked.");
    await refreshHousehold();
  } catch (err) {
    relationshipsError.textContent = err.message;
    relationshipsError.hidden = false;
  }
});

async function refreshHousehold() {
  peopleError.hidden = true;
  relationshipsError.hidden = true;
  try {
    const [people, relationships] = await Promise.all([
      api("/api/people"),
      api("/api/relationships"),
    ]);
    cachedPeople = people;
    cachedRelationships = relationships;
    renderHousehold(people, relationships);
    renderRelationships(people, relationships);
    syncPersonSelectors();
  } catch (err) {
    if (err.status === 423) {
      await refreshUnlockStatus();
      return;
    }
    peopleError.textContent = err.message;
    peopleError.hidden = false;
  }
}

// ==================== CAPABILITY HELPERS & REVIEW MODAL ====================
function isRowSolverRequired(row) {
  return (
    row.searchCapability === "requires_flaresolverr" ||
    row.searchCapability === "requires_turnstile_solver"
  );
}

function isRowLiveSearchCapable(row) {
  return (
    row.searchCapability === "working" ||
    row.searchCapability === "requires_flaresolverr" ||
    row.searchCapability === "requires_turnstile_solver"
  );
}

function isRowLiveSearchable(row) {
  if (row.searchCapability === "working") return true;
  if (row.searchCapability === "requires_flaresolverr" && hasEffectiveChallengeSolver()) {
    return true;
  }
  if (row.searchCapability === "requires_turnstile_solver" && hasEffectiveTurnstileSolver()) {
    return true;
  }
  return false;
}

function capabilityBadgeInfo(row) {
  if (row.searchCapability === "working") {
    return { label: "Live Search", cls: "badge-emerald" };
  }
  if (row.searchCapability === "requires_flaresolverr") {
    if (systemStatus.flaresolverrReachable === true) {
      return { label: "FlareSolverr Live", cls: "badge-emerald" };
    }
    if (hasBuiltinSolverReady()) {
      return { label: "Built-in Solver", cls: "badge-emerald" };
    }
    return { label: "Needs Solver", cls: "badge-amber" };
  }
  if (row.searchCapability === "requires_turnstile_solver") {
    if (systemStatus.turnstileSolverReachable === true) {
      return { label: "Turnstile Live", cls: "badge-emerald" };
    }
    if (hasBuiltinSolverReady()) {
      return { label: "Built-in Solver", cls: "badge-emerald" };
    }
    return { label: "Needs Turnstile", cls: "badge-amber" };
  }
  return { label: "Manual Only", cls: "badge-muted" };
}

function formatOptOutCapability(cap) {
  switch (cap) {
    case "automated":
      return { label: "Automated Opt-Out", cls: "badge-emerald" };
    case "manual_email":
      return { label: "Manual Email Confirmation", cls: "badge-amber" };
    case "manual_captcha":
      return { label: "Manual CAPTCHA Required", cls: "badge-amber" };
    case "manual_account":
      return { label: "Manual Account Login", cls: "badge-amber" };
    case "unavailable":
    default:
      return { label: "Manual Opt-Out Only", cls: "badge-muted" };
  }
}

function formatTransportLabel(transport) {
  switch (transport) {
    case "playwright":
      return "Playwright (Headless Chromium)";
    case "flaresolverr":
      return "Local FlareSolverr";
    case "http":
      return "Direct HTTP";
    case "none":
    default:
      return "None (blocked before network send)";
  }
}

function copyTextWithToast(text, label = "Copied to clipboard.") {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast(label, "info"),
      () => showToast("Clipboard blocked by browser.", "danger"),
    );
  } else {
    showToast("Clipboard API unavailable.", "danger");
  }
}

function clearEmailModalState() {
  emailDraftRequestSeq += 1;
  activeEmailDraft = null;
  unsavedLetterDraft = null;
  activeEmailDraftKind = null;
  activeEmailDraftCandidateId = null;
  activeEmailTransportMeta = null;
  activeEmailClassification = null;
  selectedEmailJurisdictionId = "";
  emailDraftError = "";
  emailDraftInFlight = false;
  emailStatusInFlight = false;
  emailSendInFlight = false;
  emailSyncInFlight = false;
}

async function requestEmailDraft(kind, candidateId = null) {
  const brokerId = activeReviewBrokerId;
  const personId = currentPersonId;
  if (!brokerId || !personId) return;
  const person = cachedPeople.find((entry) => entry.id === personId);
  if (!person || !Array.isArray(person.emails) || person.emails.length === 0) {
    emailDraftError = "Add an email address to this person's profile first, so the broker can reply.";
    showToast(emailDraftError, "danger");
    renderReviewModal();
    return;
  }
  emailDraftError = "";
  const requestJurisdictionId = selectedEmailJurisdictionId;
  const seq = ++emailDraftRequestSeq;
  emailDraftInFlight = true;
  // Drop the old letter now, so it can't be sent while its replacement loads or if that fails.
  activeEmailDraft = null;
  activeEmailDraftKind = kind;
  activeEmailDraftCandidateId = candidateId;
  renderReviewModal();
  try {
    const response = await api(`/api/people/${personId}/brokers/${brokerId}/email-draft`, {
      method: "POST",
      body: JSON.stringify({
        kind,
        ...(candidateId ? { candidateId } : {}),
        ...(requestJurisdictionId ? { jurisdictionId: requestJurisdictionId } : {}),
      }),
    });
    if (seq !== emailDraftRequestSeq || activeReviewBrokerId !== brokerId || currentPersonId !== personId) return;
    emailDraftInFlight = false;
    activeEmailDraft = { ...response.draft, previewId: response.previewId, sendWarning: response.sendWarning };
    activeEmailTransportMeta = response.emailTransport || null;
    activeEmailClassification = null;
    renderReviewModal();
    const section = reviewModalBody.querySelector("#email-deletion-section");
    if (section) section.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    if (seq !== emailDraftRequestSeq) return;
    emailDraftInFlight = false;
    emailDraftError = err.message;
    showToast(err.message, "danger");
    renderReviewModal();
  }
}

async function updateEmailStatus(payload, successMessage) {
  const brokerId = activeReviewBrokerId;
  const personId = currentPersonId;
  if (!brokerId || !personId || emailStatusInFlight) return null;
  emailStatusInFlight = true;
  renderReviewModal();
  try {
    const result = await api(`/api/people/${personId}/brokers/${brokerId}/email-status`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    emailStatusInFlight = false;
    if (activeReviewBrokerId !== brokerId || currentPersonId !== personId) {
      await refreshDashboard();
      return result;
    }
    activeEmailClassification = result.classification || null;
    if (payload.action === "mark_sent" || payload.action === "mark_final_notice_sent" || payload.action === "mark_escalated") {
      activeEmailDraft = null;
      activeEmailDraftKind = null;
      activeEmailDraftCandidateId = null;
    }
    showToast(successMessage);
    await refreshDashboard();
    renderReviewModal();
    return result;
  } catch (err) {
    emailStatusInFlight = false;
    showToast(err.message, "danger");
    renderReviewModal();
    return null;
  }
}

async function sendDraftViaSmtp() {
  const brokerId = activeReviewBrokerId;
  const personId = currentPersonId;
  if (!brokerId || !personId || !activeEmailDraft || emailSendInFlight) return;
  const aliasNote = activeEmailTransportMeta && activeEmailTransportMeta.replyAlias
    ? `\nFrom / Reply-To: ${activeEmailTransportMeta.replyAlias}`
    : "";
  const warning = activeEmailDraft.sendWarning ? `${activeEmailDraft.sendWarning}\n\n` : "";
  const ok = window.confirm(
    `${warning}Send this privacy-minimized removal email now over TLS SMTP?\n\nTo: ${activeEmailDraft.to}${aliasNote}\nSubject: ${activeEmailDraft.subject}`,
  );
  if (!ok) return;
  const sentDraft = activeEmailDraft;
  const epoch = lockEpoch;
  emailSendInFlight = true;
  renderReviewModal();
  try {
    const result = await api(`/api/people/${personId}/brokers/${brokerId}/email-send`, {
      method: "POST",
      body: JSON.stringify({
        kind: activeEmailDraftKind || "initial",
        ...(activeEmailDraftCandidateId ? { candidateId: activeEmailDraftCandidateId } : {}),
        jurisdictionId: activeEmailDraft.jurisdictionId,
        referenceId: activeEmailDraft.referenceId,
        previewId: activeEmailDraft.previewId,
        expectedComplianceEmail: activeEmailDraft.to,
      }),
    });
    emailSendInFlight = false;
    // A letter drafted while this one was sending stays open.
    if (activeEmailDraft === sentDraft) {
      activeEmailDraft = null;
      activeEmailDraftKind = null;
      activeEmailDraftCandidateId = null;
    }
    showToast(`Removal email sent via SMTP (${result.sent && result.sent.replyAlias ? result.sent.replyAlias : "TLS"}).`);
    await refreshDashboard();
    renderReviewModal();
  } catch (err) {
    // A lock has closed this dialog, and `api` keeps the one message that still matters.
    if (epoch !== lockEpoch) return;
    emailSendInFlight = false;
    if (lastLetterWarning && err.message === lastLetterWarning) unsavedLetterDraft = sentDraft;
    showToast(err.message, "danger");
    renderReviewModal();
  }
}

async function syncBrokerRepliesFromImap() {
  const brokerId = activeReviewBrokerId;
  const personId = currentPersonId;
  if (!brokerId || !personId || emailSyncInFlight) return;
  emailSyncInFlight = true;
  renderReviewModal();
  try {
    const result = await api(`/api/people/${personId}/brokers/${brokerId}/email-sync`, {
      method: "POST",
    });
    emailSyncInFlight = false;
    if (result.newRepliesCount > 0 && result.classification) {
      activeEmailClassification = result.classification;
      showToast(`Found and classified ${result.newRepliesCount} new broker repl${result.newRepliesCount === 1 ? "y" : "ies"} via IMAP.`);
      await refreshDashboard();
    } else if (result.unclearRepliesCount > 0) {
      showToast(UNCLEAR_REPLY_MESSAGE);
      await refreshDashboard();
    } else if (result.fetchedCount > 0) {
      showToast("No unseen broker replies since last IMAP check.");
    } else {
      showToast("No matching broker replies found in INBOX yet.");
    }
    renderReviewModal();
  } catch (err) {
    emailSyncInFlight = false;
    showToast(err.message, "danger");
    renderReviewModal();
  }
}

function makeCallout(titleText, bodyText, tone = "info") {
  const box = document.createElement("div");
  box.className = `callout callout-${tone}`;
  const title = document.createElement("div");
  title.className = "callout-title";
  title.textContent = titleText;
  const body = document.createElement("p");
  body.className = "callout-body";
  body.textContent = bodyText;
  box.append(title, body);
  return box;
}

function emailStateLabel(state) {
  const labels = {
    sent: "Sent", acknowledged: "Acknowledged", received: "Received",
    demands_id: "Demands ID", demands_extra_pii: "Demands Extra PII",
    directed_to_form: "Directed to Form", confirm_link: "Confirm Link",
    click_link: "Confirm Link", refused: "Refused",
    final_notice_sent: "Final Notice Sent", escalated: "Escalated",
    done_claimed: "Done (Broker Claim — Unverified)",
    no_record_claimed: "No Record Claimed", bounced: "Bounced",
  };
  return labels[state] || formatStatusLabel(state);
}

function createProofViewerWidget(personId, brokerId) {
  const proofContainer = document.createElement("div");
  proofContainer.className = "proof-gallery";
  proofContainer.hidden = true;
  let activeProofBlobUrls = [];
  const viewProofsBtn = document.createElement("button");
  viewProofsBtn.type = "button";
  viewProofsBtn.className = "btn btn-secondary btn-xs";
  viewProofsBtn.dataset.viewProofBroker = brokerId;
  viewProofsBtn.textContent = "View Encrypted Proofs";
  viewProofsBtn.addEventListener("click", async () => {
    if (!proofContainer.hidden) {
      for (const u of activeProofBlobUrls) URL.revokeObjectURL(u);
      activeProofBlobUrls = [];
      proofContainer.replaceChildren();
      proofContainer.hidden = true;
      viewProofsBtn.textContent = "View Encrypted Proofs";
      return;
    }
    viewProofsBtn.disabled = true;
    viewProofsBtn.textContent = "Decrypting…";
    const epoch = lockEpoch;
    try {
      const res = await api(
        `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(brokerId)}/proofs`,
      );
      const list = Array.isArray(res?.proofs) ? res.proofs : [];
      for (const u of activeProofBlobUrls) URL.revokeObjectURL(u);
      activeProofBlobUrls = [];
      if (list.length === 0) {
        const emptyNote = document.createElement("p");
        emptyNote.className = "field-hint";
        emptyNote.textContent = "No encrypted proof screenshots captured for this broker yet.";
        proofContainer.replaceChildren(emptyNote);
      } else {
        const cards = [];
        for (const meta of list) {
          const card = document.createElement("div");
          card.className = "proof-card";
          const head = document.createElement("div");
          head.className = "proof-card-head";
          const kindBadge = document.createElement("span");
          kindBadge.className =
            meta.kind === "after_verified_gone"
              ? "badge badge-emerald"
              : meta.kind === "reappearance_proof"
                ? "badge badge-rose"
                : "badge badge-sky";
          kindBadge.textContent = meta.kind.replace(/_/g, " ");
          const stamp = document.createElement("span");
          stamp.className = "proof-card-meta";
          stamp.textContent = `${new Date(meta.capturedAt).toLocaleString()} · sha256:${String(meta.sha256 || "").slice(0, 12)}`;
          head.append(kindBadge, stamp);
          card.appendChild(head);
          if (meta.mimeType === "image/png" || meta.mimeType === "image/jpeg") {
            const imgRes = await fetch(
              `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(brokerId)}/proofs/${encodeURIComponent(meta.kind)}`,
              { credentials: "same-origin" },
            );
            const blob = imgRes.ok ? await imgRes.blob() : null;
            if (epoch !== lockEpoch) {
              for (const u of activeProofBlobUrls) URL.revokeObjectURL(u);
              activeProofBlobUrls = [];
              return;
            }
            if (blob) {
              const objUrl = URL.createObjectURL(blob);
              activeProofBlobUrls.push(objUrl);
              const img = document.createElement("img");
              img.src = objUrl;
              img.alt = `${brokerId} ${meta.kind.replace(/_/g, " ")} encrypted proof`;
              img.className = "proof-card-img";
              card.appendChild(img);
            }
          }
          cards.push(card);
        }
        proofContainer.replaceChildren(...cards);
      }
      proofContainer.hidden = false;
      viewProofsBtn.textContent = "Hide Encrypted Proofs";
    } catch (err) {
      // The images loaded before the failure are never shown, so dialog cleanup wouldn't find them.
      for (const u of activeProofBlobUrls) URL.revokeObjectURL(u);
      activeProofBlobUrls = [];
      showToast(err.message || "Could not load encrypted proofs.", "danger");
      viewProofsBtn.textContent = "View Encrypted Proofs";
    } finally {
      viewProofsBtn.disabled = false;
    }
  });
  return { button: viewProofsBtn, container: proofContainer };
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function renderEmailSection(row, person) {
  const brokerHasEmail = Boolean(row && row.complianceEmail);
  const emailRequest = row && row.emailRequest;
  const hasProofEvidence = Boolean(row && row.verification && row.verification.proofSha256);
  const personId = person && person.id;
  const brokerId = row && row.brokerId;
  if (!brokerHasEmail && !emailRequest && !hasProofEvidence) return null;

  const section = document.createElement("section");
  section.className = "review-section email-review-section";
  section.id = "email-deletion-section";
  const head = document.createElement("div");
  head.className = "review-section-head";
  const title = document.createElement("h3");
  title.className = "review-section-title";
  title.textContent =
    !brokerHasEmail && !emailRequest
      ? "4. Encrypted Verification Proofs"
      : "4. Email Deletion Letter & Follow-Up";
  head.appendChild(title);
  section.appendChild(head);

  if (!brokerHasEmail && !emailRequest && hasProofEvidence && personId && brokerId) {
    const widget = createProofViewerWidget(personId, brokerId);
    section.append(widget.button, widget.container);
    return section;
  }

  if (emailDraftError) section.appendChild(makeCallout("Email draft unavailable", emailDraftError, "warn"));

  if (brokerHasEmail) {
    const contact = document.createElement("div");
    contact.className = "email-contact-grid";
    for (const [label, value] of [
      ["Verified recipient", row.complianceEmail],
      ["Legal entity", row.legalEntityName || "Not published"],
      ["Contact source", row.complianceSource || "Source not recorded"],
    ]) {
      const item = document.createElement("div");
      item.className = "email-contact-item";
      const key = document.createElement("span");
      key.className = "email-contact-label";
      key.textContent = label;
      const val = document.createElement("span");
      val.className = "email-contact-value";
      val.textContent = value;
      item.append(key, val);
      contact.appendChild(item);
    }
    section.appendChild(contact);
  }

  if (row && row.sharedPortalFamily) {
    const family = row.sharedPortalFamily;
    const brands = Array.isArray(family.relatedBrands) ? family.relatedBrands : [];
    const exclusions = Array.isArray(family.exclusions) ? family.exclusions : [];
    const portalText = `Shared family: ${family.portalName || "Shared portal"}${brands.length ? ` (${brands.join(", ")}` : ""}${brands.length && exclusions.length ? ` — excludes ${exclusions.join(", ")}` : ""}${brands.length ? ")" : ""}. Informational only: a shared portal indicates a shared entry point, not proof all listed brands are suppressed without broker confirmation.`;
    const familyCallout = makeCallout("Shared-Portal Family", portalText, "info");
    if (family.portalUrl) {
      const link = document.createElement("a");
      link.href = safeHttpsUrl(family.portalUrl) || "#";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = " Open shared portal ↗";
      if (link.href === "#") link.removeAttribute("href");
      familyCallout.appendChild(link);
    }
    section.appendChild(familyCallout);
  }

  const jurisdictionField = document.createElement("label");
  jurisdictionField.className = "email-jurisdiction-field";
  jurisdictionField.textContent = "Privacy-law jurisdiction";
  const jurisdictionSelect = document.createElement("select");
  jurisdictionSelect.setAttribute("aria-label", "Privacy-law jurisdiction");
  const automatic = document.createElement("option");
  automatic.value = "";
  automatic.textContent =
    activeEmailDraft && !selectedEmailJurisdictionId
      ? `Auto-detected: ${activeEmailDraft.jurisdictionLabel} — ${activeEmailDraft.statuteName}`
      : "Auto-detect";
  jurisdictionSelect.appendChild(automatic);
  for (const jurisdiction of emailJurisdictions) {
    const option = document.createElement("option");
    option.value = jurisdiction.id;
    const baseLabel = `${jurisdiction.label} — ${jurisdiction.statuteName}`;
    if (jurisdiction.inForce === false && jurisdiction.effectiveDate) {
      option.disabled = true;
      option.textContent = `${baseLabel} (Effective ${jurisdiction.effectiveDate} — not yet in force)`;
    } else {
      option.textContent = baseLabel;
    }
    jurisdictionSelect.appendChild(option);
  }
  jurisdictionSelect.value = selectedEmailJurisdictionId;
  jurisdictionSelect.addEventListener("change", () => {
    selectedEmailJurisdictionId = jurisdictionSelect.value;
    if (activeEmailDraftKind) {
      void requestEmailDraft(activeEmailDraftKind, activeEmailDraftCandidateId);
    }
  });
  jurisdictionField.appendChild(jurisdictionSelect);
  section.appendChild(jurisdictionField);

  if (emailRequest) {
    const sentAt = emailRequest.sentAt ? new Date(emailRequest.sentAt).toLocaleDateString() : "Unknown";
    const dueAt = emailRequest.dueAt ? new Date(emailRequest.dueAt) : null;
    const overdue = dueAt && dueAt.getTime() < Date.now() && !["done_claimed", "no_record_claimed", "bounced"].includes(emailRequest.state);
    const banner = document.createElement("div");
    banner.className = `email-lifecycle-banner${overdue ? " overdue" : ""}`;
    const bannerHead = document.createElement("div");
    bannerHead.className = "email-lifecycle-head";
    const stateBadge = document.createElement("span");
    stateBadge.className = `badge ${overdue ? "badge-amber" : "badge-sky"}`;
    stateBadge.textContent = emailStateLabel(emailRequest.state);
    const ref = document.createElement("code");
    ref.textContent = emailRequest.ref;
    bannerHead.append(stateBadge, ref);
    if (row && row.verification && row.verification.state) {
      const vState = row.verification.state;
      const vClass =
        vState === "verified_gone"
          ? "badge-emerald"
          : vState === "reappeared"
            ? "badge-rose"
            : vState === "still_listed"
              ? "badge-amber"
              : "badge-sky";
      const vBadge = document.createElement("span");
      vBadge.className = `badge ${vClass}`;
      vBadge.textContent = `Verification: ${vState.replace(/_/g, " ")}`;
      bannerHead.appendChild(vBadge);
    }
    const details = document.createElement("div");
    details.className = "email-lifecycle-details";
    details.textContent = `Sent ${sentAt} · Due ${dueAt ? dueAt.toLocaleDateString() : "unknown"}${emailRequest.brokerTicketId ? ` · Ticket ${emailRequest.brokerTicketId}` : ""}${emailRequest.refusalCount > 0 ? ` · Refusals ${emailRequest.refusalCount}` : ""}${overdue ? " · OVERDUE" : ""}`;
    banner.append(bannerHead, details);

    if (emailRequest.pendingConfirmationUrl && emailRequest.confirmationLinkStatus !== "confirmed") {
      const confirmBanner = document.createElement("div");
      confirmBanner.className = "confirm-link-banner";
      let linkHost = "broker domain";
      try {
        linkHost = new URL(emailRequest.pendingConfirmationUrl).hostname;
      } catch {
        // fallback label
      }
      const confirmText = document.createElement("span");
      confirmText.textContent = `Verified confirmation link ready on ${linkHost} (status: ${emailRequest.confirmationLinkStatus || "pending"}).`;
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary btn-sm";
      confirmBtn.dataset.confirmLinkBroker = brokerId;
      confirmBtn.textContent = "Verify & Confirm Link";
      confirmBtn.addEventListener("click", async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Verifying…";
        try {
          const res = await api(
            `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(brokerId)}/confirm-link/execute`,
            { method: "POST", body: JSON.stringify({}) },
          );
          if (res && res.confirmed) {
            showToast("Confirmation link verified and accepted by broker.", "success");
          } else {
            showToast("Confirmation link did not verify — check thread details.", "danger");
          }
          await refreshDashboard();
        } catch (err) {
          showToast(err.message || "Confirmation link verification failed.", "danger");
        } finally {
          confirmBtn.disabled = false;
          confirmBtn.textContent = "Verify & Confirm Link";
        }
      });
      confirmBanner.append(confirmText, confirmBtn);
      banner.appendChild(confirmBanner);
    } else if (emailRequest.confirmationLinkStatus === "blocked") {
      const blockedNote = makeCallout(
        "Blocked Untrusted Confirmation Link",
        "A link in the latest broker reply failed domain safety verification (or redirected off-domain) and was blocked.",
        "danger",
      );
      banner.appendChild(blockedNote);
    } else if (emailRequest.confirmationLinkStatus === "confirmed") {
      const confirmedBadge = document.createElement("span");
      confirmedBadge.className = "badge badge-emerald";
      confirmedBadge.textContent = "Confirmation Link Verified";
      bannerHead.appendChild(confirmedBadge);
    }

    if (personId && brokerId) {
      const proofWidget = createProofViewerWidget(personId, brokerId);
      bannerHead.appendChild(proofWidget.button);
      banner.appendChild(proofWidget.container);
    }

    const deadlines = row && row.statutoryDeadlines;
    if (deadlines) {
      const clocks = document.createElement("div");
      clocks.className = "email-lifecycle-details";
      const parts = [];
      if (deadlines.confirmReceiptDueAt) {
        parts.push(
          `10bd Ack: ${new Date(deadlines.confirmReceiptDueAt).toLocaleDateString()}${deadlines.ackOverdue ? " (OVERDUE)" : ""}`,
        );
      }
      if (deadlines.optOutDueAt) {
        parts.push(
          `15bd Opt-Out: ${new Date(deadlines.optOutDueAt).toLocaleDateString()}${deadlines.optOutOverdue ? " (OVERDUE)" : ""}`,
        );
      }
      parts.push(
        `${deadlines.jurisdictionId === "us-ca" ? "45d" : "Statutory"} Deletion: ${new Date(deadlines.deletionDueAt).toLocaleDateString()}${deadlines.deletionOverdue ? " (OVERDUE)" : ""}`,
      );
      if (deadlines.extendedDeletionDueAt) {
        parts.push(`Max Ext (if broker notifies): ${new Date(deadlines.extendedDeletionDueAt).toLocaleDateString()}`);
      }
      clocks.textContent = parts.join(" · ");
      banner.appendChild(clocks);
    }
    section.appendChild(banner);

    const followups = document.createElement("div");
    followups.className = "email-followup-actions";
    for (const [label, kind] of [
      ["Draft ID/PII Refusal", "refuse_id"],
      ["Draft Overdue Reminder", "overdue_reminder"],
      ["Draft Final Notice (7 Days)", "final_notice"],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-secondary btn-sm";
      button.textContent = label;
      button.addEventListener("click", () => void requestEmailDraft(kind));
      followups.appendChild(button);
    }
    const packetRedactedBtn = document.createElement("button");
    packetRedactedBtn.type = "button";
    packetRedactedBtn.className = "btn btn-secondary btn-sm";
    packetRedactedBtn.textContent = "Evidence Packet (Redacted)";
    packetRedactedBtn.addEventListener("click", async () => {
      try {
        const jParam = selectedEmailJurisdictionId
          ? `&jurisdictionId=${encodeURIComponent(selectedEmailJurisdictionId)}`
          : "";
        await downloadMarkdownFromApi(
          `/api/people/${currentPersonId}/brokers/${row.brokerId}/complaint-packet?format=markdown${jParam}`,
          `complaint-packet-${row.brokerId}.md`,
        );
        showToast("Downloaded redacted regulator evidence packet.", "success");
      } catch (err) {
        showToast(err.message || "Could not export evidence packet.", "danger");
      }
    });
    followups.appendChild(packetRedactedBtn);

    const packetFullBtn = document.createElement("button");
    packetFullBtn.type = "button";
    packetFullBtn.className = "btn btn-secondary btn-sm";
    packetFullBtn.textContent = "Filing Packet (With Name/Email)";
    packetFullBtn.addEventListener("click", async () => {
      try {
        const jParam = selectedEmailJurisdictionId
          ? `&jurisdictionId=${encodeURIComponent(selectedEmailJurisdictionId)}`
          : "";
        await downloadMarkdownFromApi(
          `/api/people/${currentPersonId}/brokers/${row.brokerId}/complaint-packet?format=markdown&includePersonalDetails=true${jParam}`,
          `complaint-packet-${row.brokerId}-filing.md`,
        );
        showToast("Downloaded regulator filing packet.", "success");
      } catch (err) {
        showToast(err.message || "Could not export filing packet.", "danger");
      }
    });
    followups.appendChild(packetFullBtn);

    const packetHtmlBtn = document.createElement("button");
    packetHtmlBtn.type = "button";
    packetHtmlBtn.id = "download-complaint-html-btn";
    packetHtmlBtn.className = "btn btn-secondary btn-sm";
    packetHtmlBtn.textContent = "Printable Complaint (HTML)";
    packetHtmlBtn.addEventListener("click", async () => {
      try {
        const jParam = selectedEmailJurisdictionId
          ? `&jurisdictionId=${encodeURIComponent(selectedEmailJurisdictionId)}`
          : "";
        await downloadMarkdownFromApi(
          `/api/people/${currentPersonId}/brokers/${row.brokerId}/complaint-packet?format=html${jParam}`,
          `complaint-packet-${row.brokerId}.html`,
          "text/html;charset=utf-8",
        );
        showToast("Downloaded standalone printable HTML regulator complaint.", "success");
      } catch (err) {
        showToast(err.message || "Could not export printable HTML complaint.", "danger");
      }
    });
    followups.appendChild(packetHtmlBtn);

    const cascadeBtn = document.createElement("button");
    cascadeBtn.type = "button";
    cascadeBtn.id = "apply-cascade-suppression-btn";
    cascadeBtn.className = "btn btn-secondary btn-sm";
    cascadeBtn.textContent = "Cascade Siblings";
    const cascadeStatusEl = document.createElement("div");
    cascadeStatusEl.id = "cascade-suppression-status";
    cascadeStatusEl.className = "cascade-status-note";
    cascadeStatusEl.hidden = true;
    cascadeBtn.addEventListener("click", async () => {
      cascadeBtn.disabled = true;
      try {
        const res = await api(
          `/api/people/${currentPersonId}/brokers/${row.brokerId}/cascade`,
          {
            method: "POST",
            body: JSON.stringify({ apply: true }),
          },
        );
        const appliedCount = Array.isArray(res && res.appliedSiblingBrokerIds)
          ? res.appliedSiblingBrokerIds.length
          : 0;
        const familyLabel = (res && res.familyName) || "parent-company family";
        cascadeStatusEl.textContent =
          appliedCount > 0
            ? `Cascade applied (${familyLabel}): marked ${appliedCount} sibling broker(s) as cascade-covered.`
            : res && res.familyId
              ? `Cascade checked (${familyLabel}): all sibling brokers are already covered.`
              : "No parent-company cascade siblings configured for this broker.";
        cascadeStatusEl.hidden = false;
        showToast(cascadeStatusEl.textContent, "success");
        await refreshDashboard();
        if (consumerUxController) void consumerUxController.refreshOverviewWidgets();
      } catch (err) {
        cascadeStatusEl.textContent = err.message || "Could not apply cascade suppression.";
        cascadeStatusEl.hidden = false;
        showToast(cascadeStatusEl.textContent, "danger");
      } finally {
        cascadeBtn.disabled = false;
      }
    });
    followups.appendChild(cascadeBtn);

    section.appendChild(followups);
    section.appendChild(cascadeStatusEl);

    if (emailRequest.refusalCount >= 2 || ["final_notice_sent", "escalated"].includes(emailRequest.state)) {
      const lawId = selectedEmailJurisdictionId || emailRequest.jurisdictionId;
      const regulatorSource = activeEmailDraft || emailJurisdictions.find((entry) => entry.id === lawId) || {};
      const regulator = regulatorSource.regulatorName;
      const regulatorUrl = safeHttpsUrl(regulatorSource.regulatorUrl);
      const escalation = makeCallout("Regulator Escalation", `${regulator || "Your privacy regulator"} may be an escalation option. Confirm the applicable requirements before filing.`, "danger");
      if (regulatorUrl) {
        const link = document.createElement("a");
        link.href = regulatorUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = `Open ${regulator || "regulator"} ↗`;
        escalation.appendChild(link);
      }
      const markEscalated = document.createElement("button");
      markEscalated.type = "button";
      markEscalated.className = "btn btn-outline-danger btn-sm";
      markEscalated.textContent = "Mark Escalated";
      markEscalated.addEventListener("click", () => void updateEmailStatus({ action: "mark_escalated" }, "Email request marked escalated."));
      escalation.appendChild(markEscalated);
      section.appendChild(escalation);
    }

    const triage = document.createElement("div");
    triage.className = "email-triage-panel";
    const triageTitle = document.createElement("div");
    triageTitle.className = "disclosure-card-title";
    triageTitle.textContent = "Paste Broker Reply";
    const privacy = document.createElement("p");
    privacy.className = "field-hint";
    privacy.textContent = "Reply text is classified locally and discarded immediately — never saved to disk or logs.";
    const reply = document.createElement("textarea");
    reply.className = "email-reply-input";
    reply.placeholder = "Paste the broker's reply here…";
    reply.setAttribute("aria-label", "Broker reply text");
    const classify = document.createElement("button");
    classify.type = "button";
    classify.className = "btn btn-primary btn-sm";
    classify.disabled = emailStatusInFlight;
    classify.textContent = emailStatusInFlight ? "Classifying…" : "Classify Reply";
    classify.addEventListener("click", async () => {
      const replyText = reply.value;
      if (!replyText.trim()) {
        showToast("Paste a broker reply first.", "danger");
        return;
      }
      const classified = await updateEmailStatus({ action: "classify_reply", replyText }, "Broker reply classified; reply text discarded.");
      if (classified) reply.value = "";
    });
    const triageActions = document.createElement("div");
    triageActions.className = "email-draft-actions";
    triageActions.appendChild(classify);
    const checkImap = document.createElement("button");
    checkImap.type = "button";
    checkImap.className = "btn btn-secondary btn-sm";
    checkImap.disabled = emailSyncInFlight;
    checkImap.textContent = emailSyncInFlight ? "Checking IMAP…" : "Check Replies (IMAP)";
    checkImap.addEventListener("click", () => void syncBrokerRepliesFromImap());
    triageActions.appendChild(checkImap);
    triage.append(triageTitle, privacy, reply, triageActions);
    if (activeEmailClassification) {
      const resultCard = document.createElement("div");
      resultCard.className = "email-classification-card";
      const category = document.createElement("span");
      category.className = "badge badge-sky";
      category.textContent = formatStatusLabel(activeEmailClassification.category);
      const summary = document.createElement("p");
      summary.className = "callout-body";
      summary.textContent = activeEmailClassification.category === "done_claimed"
        ? `${activeEmailClassification.summary} This is an unverified broker claim; re-run the search to check whether the listing is still present.`
        : activeEmailClassification.summary;
      resultCard.append(category, summary);
      if (activeEmailClassification.linkWarning) {
        resultCard.appendChild(makeCallout("Link safety warning", activeEmailClassification.linkWarning, "warn"));
      }
      if (activeEmailClassification.requiresManualDomainVerification) {
        const redirect = activeEmailClassification.redirectEmail || "the provided address";
        resultCard.appendChild(makeCallout("Verify redirect address", `Do not redirect your request to ${redirect} without verifying it on the broker's official privacy page.`, "danger"));
      }
      if (activeEmailClassification.recommendedFollowUp) {
        const recommended = document.createElement("button");
        recommended.type = "button";
        recommended.className = "btn btn-secondary btn-sm";
        recommended.textContent = "Draft Recommended Follow-Up";
        recommended.addEventListener("click", () => void requestEmailDraft(activeEmailClassification.recommendedFollowUp));
        resultCard.appendChild(recommended);
      }
      triage.appendChild(resultCard);
    }
    section.appendChild(triage);
  }

  if (activeEmailDraft) {
    const draft = activeEmailDraft;
    if (Array.isArray(draft.sensitivePiCategoriesInvoked) && draft.sensitivePiCategoriesInvoked.length > 0) {
      section.appendChild(
        makeCallout(
          "Cal. Civ. Code § 1798.121 Sensitive PI Limit Invoked",
          `This California draft automatically limits use/disclosure of Sensitive PI categories reported in this broker's CPPA Registry filing (${draft.sensitivePiCategoriesInvoked.join(", ")}) without sending any extra personal data.`,
          "info",
        ),
      );
    }
    const disclosureGrid = document.createElement("div");
    disclosureGrid.className = "disclosure-grid";
    const included = document.createElement("div");
    included.className = "disclosure-card";
    const includedTitle = document.createElement("div");
    includedTitle.className = "disclosure-card-title";
    includedTitle.textContent = "Included in Email";
    const humanIncluded = Object.fromEntries(
      Object.entries(draft.valuesIncluded || {}).map(([k, v]) => [formatEmailFieldLabel(k), v]),
    );
    included.append(includedTitle, buildKeyValueList(humanIncluded, "No profile values included"));
    const withheld = document.createElement("div");
    withheld.className = "disclosure-card";
    const withheldTitle = document.createElement("div");
    withheldTitle.className = "disclosure-card-title";
    withheldTitle.textContent = "Withheld (Never Included)";
    const withheldChips = document.createElement("div");
    withheldChips.className = "chip-wrap";
    for (const field of draft.fieldsWithheld || []) {
      const chip = document.createElement("span");
      chip.className = "badge badge-emerald";
      chip.textContent = `✓\u00A0${formatEmailFieldLabel(field)}`;
      withheldChips.appendChild(chip);
    }
    if (!withheldChips.childNodes.length) withheldChips.textContent = "No populated fields withheld.";
    withheld.append(withheldTitle, withheldChips);
    disclosureGrid.append(included, withheld);
    section.appendChild(disclosureGrid);

    const preview = document.createElement("div");
    preview.className = "email-letter-preview";
    const recipient = document.createElement("div");
    recipient.className = "email-preview-line";
    const recipientText = document.createElement("span");
    recipientText.textContent = `To: ${draft.to}`;
    const copyRecipient = document.createElement("button");
    copyRecipient.type = "button";
    copyRecipient.className = "btn btn-ghost btn-sm";
    copyRecipient.textContent = "Copy Recipient";
    copyRecipient.addEventListener("click", () => copyTextWithToast(draft.to, "Recipient copied."));
    recipient.append(recipientText, copyRecipient);
    const subjectLine = document.createElement("div");
    subjectLine.className = "email-preview-line";
    const subjectText = document.createElement("span");
    subjectText.textContent = `Subject: ${draft.subject}`;
    const copySubject = document.createElement("button");
    copySubject.type = "button";
    copySubject.className = "btn btn-ghost btn-sm";
    copySubject.textContent = "Copy Subject";
    copySubject.addEventListener("click", () => copyTextWithToast(draft.subject, "Subject copied."));
    subjectLine.append(subjectText, copySubject);
    const body = document.createElement("pre");
    body.className = "email-draft-body";
    body.textContent = draft.body;
    preview.append(recipient, subjectLine, body);
    section.appendChild(preview);
    if (draft.sendWarning) {
      section.appendChild(makeCallout("Check before you send", draft.sendWarning, "warn"));
    }

    const draftActions = document.createElement("div");
    draftActions.className = "email-draft-actions";
    if (activeEmailTransportMeta && activeEmailTransportMeta.smtpConfigured) {
      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "btn btn-primary btn-sm";
      sendBtn.disabled = emailSendInFlight;
      sendBtn.textContent = emailSendInFlight
        ? "Sending via SMTP…"
        : draft.sendWarning
          ? "Send Again"
          : "Send via SMTP";
      sendBtn.addEventListener("click", () => void sendDraftViaSmtp());
      draftActions.appendChild(sendBtn);
    }
    const safeMailto =
      typeof draft.mailtoUrl === "string" && draft.mailtoUrl.startsWith("mailto:")
        ? draft.mailtoUrl
        : null;
    if (safeMailto) {
      const mail = document.createElement("a");
      mail.href = safeMailto;
      mail.className = activeEmailTransportMeta && activeEmailTransportMeta.smtpConfigured
        ? "btn btn-secondary btn-sm"
        : "btn btn-primary btn-sm";
      mail.textContent = "Open in Mail App ↗";
      draftActions.appendChild(mail);
    } else {
      const note = document.createElement("span");
      note.className = "broker-sub-detail";
      note.textContent = "Letter exceeds mailto: length limit — use Copy buttons below.";
      draftActions.appendChild(note);
    }
    for (const [label, value, toast] of [
      ["Copy Recipient", draft.to, "Recipient copied."],
      ["Copy Subject", draft.subject, "Subject copied."],
      ["Copy Full Email", draft.body, "Full email copied."],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-secondary btn-sm";
      button.textContent = label;
      button.addEventListener("click", () => copyTextWithToast(value, toast));
      draftActions.appendChild(button);
    }
    const markSent = document.createElement("button");
    markSent.type = "button";
    markSent.className = "btn btn-soft-emerald btn-sm";
    const isFinal = activeEmailDraftKind === "final_notice";
    markSent.disabled = emailStatusInFlight;
    markSent.textContent = emailStatusInFlight
      ? "Saving…"
      : isFinal
        ? "Mark Final Notice Sent"
        : "Mark as Sent";
    markSent.addEventListener("click", () => {
      if (isFinal) {
        void updateEmailStatus({
          action: "mark_final_notice_sent",
          jurisdictionId: draft.jurisdictionId,
        }, "Final notice marked sent.");
      } else {
        void updateEmailStatus({
          action: "mark_sent",
          referenceId: draft.referenceId,
          responseDeadlineDays: draft.responseDeadlineDays,
          jurisdictionId: draft.jurisdictionId,
          ...(activeEmailDraftCandidateId ? { candidateId: activeEmailDraftCandidateId } : {}),
        }, "Email request marked sent.");
      }
    });
    draftActions.appendChild(markSent);
    section.appendChild(draftActions);

    if (draft.authorizationCapacityNote) {
      section.appendChild(
        makeCallout("Authorized Capacity & Verification Note", draft.authorizationCapacityNote, "warn"),
      );
    }

    if (draft.extraPortalNote) {
      const note = makeCallout("Additional Privacy Portal", draft.extraPortalNote, "info");
      const portalMatch = draft.extraPortalNote.match(/https:\/\/[^\s)]+/);
      const portal = safeHttpsUrl(portalMatch && portalMatch[0]);
      if (portal) {
        const link = document.createElement("a");
        link.href = portal;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Open official portal ↗";
        note.appendChild(link);
      }
      section.appendChild(note);
    }
  }
  return section;
}

function closeReviewModal() {
  reviewModalBackdrop.hidden = true;
  activeReviewBrokerId = null;
  selectedReviewCandidateId = null;
  activeEmailDraftCandidateId = null;
  clearEmailModalState();
}

reviewModalClose.addEventListener("click", closeReviewModal);
reviewModalDone.addEventListener("click", closeReviewModal);
reviewModalBackdrop.addEventListener("click", (e) => {
  if (e.target === reviewModalBackdrop) closeReviewModal();
});

function buildKeyValueList(record, emptyText) {
  const entries = Object.entries(record || {});
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "badge badge-emerald";
    empty.textContent = emptyText;
    return empty;
  }
  const list = document.createElement("div");
  list.className = "kv-list";
  for (const [k, v] of entries) {
    const row = document.createElement("div");
    row.className = "kv-row";
    const key = document.createElement("span");
    key.className = "kv-key";
    key.textContent = k;
    const val = document.createElement("span");
    val.className = "kv-val";
    val.textContent = String(v);
    row.append(key, val);
    list.appendChild(row);
  }
  return list;
}

function renderReviewModal() {
  if (!activeReviewBrokerId) return;
  const row = currentDashboardRows.find((r) => r.brokerId === activeReviewBrokerId);
  const result = latestResultsByBroker.get(activeReviewBrokerId);
  const person = cachedPeople.find((p) => p.id === currentPersonId);
  const personName = person ? fullName(person) : "selected person";

  reviewModalTitle.textContent = row ? row.brokerName : activeReviewBrokerId;
  const statusVal = result ? result.status : row ? row.lastStatus : null;
  reviewStatusBadge.className = `badge badge-${statusTone(statusVal)}`;
  reviewStatusBadge.textContent = formatStatusLabel(statusVal);

  const runTime = result && result.timestamp
    ? `Checked ${new Date(result.timestamp).toLocaleString()}`
    : row && row.lastRunAt
      ? `Last checked ${new Date(row.lastRunAt).toLocaleString()}`
      : "No session run yet";
  reviewModalSubtitle.textContent = `${personName} · ${runTime}`;

  const optOutUrl = (result && result.requestDisclosure && result.requestDisclosure.optOutPreview && result.requestDisclosure.optOutPreview.url)
    || (row && row.optOutUrl)
    || null;
  if (optOutUrl) {
    reviewOptoutLink.href = optOutUrl;
    reviewOptoutLink.hidden = false;
  } else {
    reviewOptoutLink.hidden = true;
  }

  reviewModalBody.replaceChildren();

  if (!result) {
    const isPendingMatch = row && row.lastStatus === "dry_run_match_found";
    const notice = document.createElement("div");
    notice.className = isPendingMatch ? "callout callout-amber" : "callout callout-info";
    const t = document.createElement("div");
    t.className = "callout-title";
    t.textContent = isPendingMatch
      ? "Re-scan required to inspect this older match"
      : "No saved candidate records yet for this broker";
    const p = document.createElement("p");
    p.className = "callout-body";
    p.textContent = isPendingMatch
      ? "This match was recorded before Abrogare saved candidate snapshots inside your encrypted vault. Run a quick read-only re-scan to load the candidate listings right here."
      : "Run a read-only search to inspect candidate listings, dismiss false matches, or draft a removal request.";
    notice.append(t, p);

    if (row && row.searchCapability !== "blocked_manual") {
      const actionWrap = document.createElement("div");
      actionWrap.className = "review-empty-actions";
      const rescanBtn = document.createElement("button");
      rescanBtn.id = "review-rescan-btn";
      rescanBtn.type = "button";
      rescanBtn.className = "btn btn-primary btn-sm";
      rescanBtn.textContent = "Re-Scan Broker Now";
      rescanBtn.addEventListener("click", async () => {
        rescanBtn.disabled = true;
        rescanBtn.textContent = "Scanning…";
        await startRun({ brokerIds: [row.brokerId], dueOnly: false });
      });
      actionWrap.appendChild(rescanBtn);
      notice.appendChild(actionWrap);
    }

    reviewModalBody.appendChild(notice);
    const emailSection = renderEmailSection(row, person);
    if (emailSection) reviewModalBody.appendChild(emailSection);
    return;
  }

  const disclosure = result.requestDisclosure || null;
  const isPersistedSnapshot = Boolean(result.evidence && result.evidence.persistedSnapshot);

  // ---- SECTION 1 (PRIMARY): CANDIDATE RECORDS & MATCH SCORING ----
  const candSec = document.createElement("section");
  candSec.className = "review-section";

  const scored = Array.isArray(result.scoredCandidates) && result.scoredCandidates.length > 0
    ? result.scoredCandidates
    : result.matchDetails
      ? [result.matchDetails]
      : [];
  const activeScored = scored.filter((m) => !m.dismissed);
  const dismissedScored = scored.filter((m) => m.dismissed);

  const candHead = document.createElement("div");
  candHead.className = "review-section-head";
  const candTitle = document.createElement("h3");
  candTitle.className = "review-section-title";
  candTitle.textContent = dismissedScored.length > 0
    ? `1. Potential Matches to Review (${activeScored.length} active · ${dismissedScored.length} dismissed)`
    : `1. Potential Matches to Review (${scored.length})`;
  const candBadges = document.createElement("div");
  candBadges.className = "chip-wrap";
  const gateBadge = document.createElement("span");
  gateBadge.className = "badge badge-sky";
  gateBadge.textContent = "Takedown gate: ≥ 60% local match";
  candBadges.appendChild(gateBadge);
  if (isPersistedSnapshot && result.timestamp) {
    const snapBadge = document.createElement("span");
    snapBadge.className = "badge badge-muted";
    snapBadge.textContent = `Saved in vault · ${new Date(result.timestamp).toLocaleDateString()}`;
    candBadges.appendChild(snapBadge);
  }
  candHead.append(candTitle, candBadges);
  candSec.appendChild(candHead);

  async function syncRunsAfterDismissalChange() {
    if (!person) return;
    const [jobs, dashRows] = await Promise.all([
      api(`/api/people/${person.id}/runs`),
      api(`/api/people/${person.id}/dashboard`),
    ]);
    latestResultsByBroker.clear();
    for (const job of [...jobs].reverse()) {
      for (const r of job.results || []) {
        latestResultsByBroker.set(r.broker, r);
      }
    }
    currentDashboardRows = Array.isArray(dashRows) ? dashRows : currentDashboardRows;
    renderBrokers(currentDashboardRows);
    void refreshOverview();
    renderReviewModal();
  }

  if (result.status === "requires_manual_verification" && scored.length === 0) {
    const blockedBox = document.createElement("div");
    blockedBox.className = "callout callout-warn";
    const bt = document.createElement("div");
    bt.className = "callout-title";
    const code = result.evidence && result.evidence.blockedCode ? ` (${result.evidence.blockedCode})` : "";
    bt.textContent = `Automated search could not run${code}`;
    const bp = document.createElement("p");
    bp.className = "callout-body";
    bp.textContent =
      (result.evidence && result.evidence.reason) ||
      (row && row.searchCapabilityReason) ||
      "This broker requires manual verification in your browser.";
    blockedBox.append(bt, bp);
    candSec.appendChild(blockedBox);
  } else if (scored.length === 0) {
    const emptyBox = document.createElement("div");
    emptyBox.className = "callout callout-info";
    const et = document.createElement("div");
    et.className = "callout-title";
    et.textContent = "0 listings returned for this search";
    const ep = document.createElement("p");
    ep.className = "callout-body";
    ep.textContent =
      "The broker search completed cleanly and returned no candidate profiles matching the query above.";
    emptyBox.append(et, ep);
    candSec.appendChild(emptyBox);
  } else {
    const desc = document.createElement("p");
    desc.className = "review-section-desc";
    desc.textContent =
      "Compare observed name, age, cities, prior addresses, and relatives against your vault profile. Mark wrong people as \"Not me\" to suppress them on future searches and flag matching doppelgängers on other brokers.";
    candSec.appendChild(desc);

    if (activeScored.length >= 2) {
      const topScore = Math.max(...activeScored.map((m) => m.score || 0));
      const tied = topScore >= 0.3
        ? activeScored.filter((m) => Math.abs((m.score || 0) - topScore) <= 0.01)
        : [];
      if (tied.length >= 2) {
        const tieBox = document.createElement("div");
        tieBox.className = "callout callout-warn";
        const tt = document.createElement("div");
        tt.className = "callout-title";
        tt.textContent = `${tied.length} listings tied at ${Math.round(topScore * 100)}% confidence`;
        const tp = document.createElement("p");
        tp.className = "callout-body";
        tp.textContent =
          "Multiple people match equally on the currently stored fields. Add a city, ZIP code, date of birth, phone, or email in your vault profile (or mark wrong people \"Not me\") to disambiguate before requesting removal.";
        tieBox.append(tt, tp);
        candSec.appendChild(tieBox);
      }
    }

    if (activeScored.length === 0) {
      const allDismissedBox = document.createElement("div");
      allDismissedBox.className = "callout callout-info";
      const adt = document.createElement("div");
      adt.className = "callout-title";
      adt.textContent = "All returned listings were marked as \"Not me\"";
      const adp = document.createElement("p");
      adp.className = "callout-body";
      adp.textContent =
        "These listings are saved in your encrypted store and will be ignored on future searches. Expand the dismissed list below to restore any record.";
      allDismissedBox.append(adt, adp);
      candSec.appendChild(allDismissedBox);
    }

    const stack = document.createElement("div");
    stack.className = "candidates-stack";

    for (const match of activeScored) {
      const c = match.candidate || {};
      const pct = Math.round((match.score || 0) * 100);
      const eligible = (match.score || 0) >= 0.6;
      const isSelected = selectedReviewCandidateId === c.candidateId;

      const card = document.createElement("article");
      card.className = `candidate-card${eligible ? " eligible" : ""}${match.doppelgangerMatch ? " doppelganger" : ""}`;

      const head = document.createElement("div");
      head.className = "candidate-head";

      const identity = document.createElement("div");
      identity.className = "candidate-identity";
      const nm = document.createElement("div");
      nm.className = "candidate-name";
      const agePart = c.observedAge != null
        ? ` · Age ${c.observedAge}`
        : c.observedAgeRange
          ? ` · Age ${c.observedAgeRange}`
          : "";
      nm.textContent = `${c.observedName || "Unnamed Listing"}${agePart}`;

      const loc = document.createElement("div");
      loc.className = "candidate-loc";
      const locParts = [c.observedStreet, c.observedCity, c.observedState, c.observedZip].filter(Boolean);
      loc.textContent = locParts.length > 0 ? locParts.join(", ") : "Location not shown on card";
      identity.append(nm, loc);

      const scoreWrap = document.createElement("div");
      scoreWrap.className = "candidate-score-wrap";
      const track = document.createElement("div");
      track.className = "score-bar-track";
      const fill = document.createElement("div");
      fill.className = `score-bar-fill${eligible ? "" : " low"}`;
      fill.style.width = `${Math.min(100, pct)}%`;
      track.appendChild(fill);
      const pill = document.createElement("span");
      pill.className = `badge ${eligible ? "badge-emerald" : match.doppelgangerMatch ? "badge-amber" : "badge-muted"}`;
      pill.textContent = eligible
        ? `${pct}% · Eligible`
        : match.doppelgangerMatch
          ? `${pct}% · Likely not you`
          : `${pct}% · Below 60%`;
      scoreWrap.append(track, pill);

      head.append(identity, scoreWrap);
      card.appendChild(head);

      if (match.doppelgangerMatch) {
        const dopBanner = document.createElement("div");
        dopBanner.className = "doppelganger-banner";
        const reasons = Array.isArray(match.doppelgangerMatch.reasons)
          ? match.doppelgangerMatch.reasons.join(", ")
          : "shared non-user details";
        dopBanner.textContent = `Matches a record you dismissed on ${match.doppelgangerMatch.fromBrokerId} (${reasons}).`;
        card.appendChild(dopBanner);
      }

      if (match.matchedName) {
        const formerBadge = document.createElement("div");
        formerBadge.className = "badge badge-blue";
        formerBadge.textContent = `Matched via former name: ${match.matchedName}`;
        card.appendChild(formerBadge);
      }

      // Extra observed facts (prior addresses, relatives, counts)
      const facts = document.createElement("div");
      facts.className = "candidate-facts";
      if (c.extra && Array.isArray(c.extra.priorAddresses) && c.extra.priorAddresses.length > 0) {
        const prior = document.createElement("div");
        prior.textContent = `Prior locations: ${c.extra.priorAddresses.slice(0, 6).join(" · ")}`;
        facts.appendChild(prior);
      }
      if (Array.isArray(c.observedRelatives) && c.observedRelatives.length > 0) {
        const rels = document.createElement("div");
        rels.textContent = `Relatives listed: ${c.observedRelatives.slice(0, 8).join(", ")}`;
        facts.appendChild(rels);
      }
      if (c.extra && (c.extra.phoneCount || c.extra.addressCount || c.extra.emailCount)) {
        const counts = [
          c.extra.phoneCount ? `${c.extra.phoneCount} phones` : null,
          c.extra.addressCount ? `${c.extra.addressCount} addresses` : null,
          c.extra.emailCount ? `${c.extra.emailCount} emails` : null,
        ].filter(Boolean);
        if (counts.length > 0) {
          const cnt = document.createElement("div");
          cnt.textContent = `Broker claims to hold: ${counts.join(" · ")}`;
          facts.appendChild(cnt);
        }
      }
      if (facts.childNodes.length > 0) card.appendChild(facts);

      // Per-field match breakdown signals
      const signals = Array.isArray(match.signals) ? match.signals : [];
      if (signals.length > 0) {
        const sigWrap = document.createElement("div");
        sigWrap.className = "signal-chips";
        for (const sig of signals) {
          const chip = document.createElement("span");
          const wPct = Math.round((sig.weight || 0) * 100);
          if (wPct < 0) {
            chip.className = "signal-chip penalty";
            chip.textContent = `⚠ ${sig.field} (${wPct}%)`;
          } else {
            chip.className = `signal-chip ${sig.matched ? "hit" : "miss"}`;
            chip.textContent = sig.matched
              ? `✓ ${sig.field} (+${wPct}%)`
              : `✗ ${sig.field} (0/${wPct}%)`;
          }
          if (sig.observed) chip.title = `Observed on broker card: ${sig.observed}`;
          sigWrap.appendChild(chip);
        }
        card.appendChild(sigWrap);
      }

      // Action bar for this candidate
      const actions = document.createElement("div");
      actions.className = "candidate-actions";
      const leftActs = document.createElement("div");
      leftActs.className = "candidate-actions-left";
      const rightActs = document.createElement("div");
      rightActs.className = "candidate-actions-right";

      if (c.profileUrl) {
        const openLink = document.createElement("a");
        openLink.href = c.profileUrl;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.className = "btn btn-secondary btn-sm";
        openLink.textContent = "Open Listing ↗";
        leftActs.appendChild(openLink);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "btn btn-ghost btn-sm";
        copyBtn.textContent = "Copy Listing URL";
        copyBtn.addEventListener("click", () =>
          copyTextWithToast(c.profileUrl, "Listing URL copied — ready to paste in broker opt-out form."),
        );
        leftActs.appendChild(copyBtn);
      }

      if (eligible) {
        const tdBtn = document.createElement("button");
        tdBtn.type = "button";
        tdBtn.className = isSelected ? "btn btn-secondary btn-sm" : "btn btn-outline-danger btn-sm";
        tdBtn.textContent = isSelected ? "Selected for Takedown ↓" : "Submit Takedown for This Record →";
        tdBtn.disabled = activeJobRunning;
        tdBtn.addEventListener("click", () => {
          selectedReviewCandidateId = isSelected ? null : c.candidateId;
          renderReviewModal();
          if (!isSelected) {
            const box = reviewModalBody.querySelector(".takedown-confirm-box");
            if (box) box.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        });
        rightActs.appendChild(tdBtn);
        if (row && row.complianceEmail) {
          const emailBtn = document.createElement("button");
          emailBtn.type = "button";
          emailBtn.className = "btn btn-secondary btn-sm";
          emailBtn.disabled = emailDraftInFlight;
          emailBtn.textContent = emailDraftInFlight && activeEmailDraftCandidateId === c.candidateId
            ? "Drafting…"
            : "Draft Deletion Email";
          emailBtn.addEventListener("click", () => {
            if (!person || !Array.isArray(person.emails) || person.emails.length === 0) {
              activeReviewBrokerId = activeReviewBrokerId || row.brokerId;
              emailDraftError = "Add an email address to this person's profile first, so the broker can reply.";
              showToast(emailDraftError, "danger");
              renderReviewModal();
              return;
            }
            activeEmailDraftCandidateId = c.candidateId;
            void requestEmailDraft("initial", c.candidateId);
          });
          rightActs.appendChild(emailBtn);
        }
      } else {
        const below = document.createElement("span");
        below.className = "broker-sub-detail";
        below.textContent = "Blocked by 60% privacy gate (use manual opt-out if this is you)";
        rightActs.appendChild(below);
      }

      if (person && c.candidateId) {
        const notMeBtn = document.createElement("button");
        notMeBtn.type = "button";
        notMeBtn.className = "btn btn-ghost btn-sm";
        notMeBtn.textContent = "Not me";
        notMeBtn.title = "Save to your encrypted vault so this record is suppressed on future searches and helps flag doppelgängers on other brokers.";
        notMeBtn.addEventListener("click", async () => {
          notMeBtn.disabled = true;
          try {
            await api(`/api/people/${person.id}/dismissed-candidates`, {
              method: "POST",
              body: JSON.stringify({
                brokerId: result.broker,
                candidateId: c.candidateId,
                profileUrl: c.profileUrl,
                observedName: c.observedName,
                observedCity: c.observedCity,
                observedState: c.observedState,
                observedAgeRange: c.observedAgeRange ?? (c.observedAge != null ? String(c.observedAge) : undefined),
                observedRelatives: Array.isArray(c.observedRelatives) ? c.observedRelatives : [],
              }),
            });
            if (selectedReviewCandidateId === c.candidateId) {
              selectedReviewCandidateId = null;
            }
            showToast(
              `Marked "${c.observedName || c.candidateId}" as not a match — suppressed on future runs.`,
              "info",
            );
            await syncRunsAfterDismissalChange();
          } catch (err) {
            notMeBtn.disabled = false;
            showToast(err.message || "Could not dismiss candidate.", "danger");
          }
        });
        rightActs.appendChild(notMeBtn);
      }

      actions.append(leftActs, rightActs);
      card.appendChild(actions);

      // Inline takedown confirmation box when this exact candidate is selected
      if (isSelected && eligible) {
        const confirmBox = document.createElement("div");
        confirmBox.className = "takedown-confirm-box";

        const ct = document.createElement("div");
        ct.className = "callout-title";
        ct.textContent = `Confirm Takedown Target: ${c.observedName || c.candidateId}`;

        const preview = disclosure && disclosure.optOutPreview ? disclosure.optOutPreview : null;
        const cp = document.createElement("p");
        cp.className = "callout-body";
        cp.textContent = preview && preview.reason
          ? preview.reason
          : "Abrogare will run this broker's opt-out step targeting only this record.";

        const previewTitle = document.createElement("div");
        previewTitle.className = "disclosure-card-title";
        previewTitle.textContent = "Fields Abrogare would transmit during opt-out:";

        const previewKv = buildKeyValueList(
          preview ? preview.valuesWouldSend : {},
          "No vault fields auto-submitted (manual flow on broker site)",
        );

        const checkLabel = document.createElement("label");
        checkLabel.className = "confirm-check";
        const check = document.createElement("input");
        check.type = "checkbox";
        const checkSpan = document.createElement("span");
        checkSpan.textContent = `I verified "${c.observedName || c.candidateId}" belongs to ${personName} and approve running live takedown.`;
        checkLabel.append(check, checkSpan);

        const actRow = document.createElement("div");
        actRow.className = "takedown-confirm-actions";
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-secondary btn-sm";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => {
          selectedReviewCandidateId = null;
          renderReviewModal();
        });

        const submitBtn = document.createElement("button");
        submitBtn.type = "button";
        submitBtn.className = "btn btn-danger btn-sm";
        submitBtn.textContent = "Run Live Takedown";
        submitBtn.disabled = true;
        check.addEventListener("change", () => {
          submitBtn.disabled = !check.checked || activeJobRunning;
        });
        submitBtn.addEventListener("click", async () => {
          if (!check.checked) return;
          selectedReviewCandidateId = null;
          await startTargetedTakedown(activeReviewBrokerId, c.candidateId);
        });

        actRow.append(cancelBtn, submitBtn);
        confirmBox.append(ct, cp, previewTitle, previewKv, checkLabel, actRow);
        card.appendChild(confirmBox);
      }

      stack.appendChild(card);
    }

    candSec.appendChild(stack);

    if (dismissedScored.length > 0) {
      const drawer = document.createElement("details");
      drawer.className = "dismissed-drawer";
      const summary = document.createElement("summary");
      summary.className = "dismissed-drawer-summary";
      summary.textContent = `Dismissed as "Not me" (${dismissedScored.length}) — click to view or restore`;
      drawer.appendChild(summary);

      const dStack = document.createElement("div");
      dStack.className = "candidates-stack dismissed-stack";
      for (const match of dismissedScored) {
        const c = match.candidate || {};
        const dCard = document.createElement("article");
        dCard.className = "candidate-card dismissed-card";

        const dHead = document.createElement("div");
        dHead.className = "candidate-head";
        const dIdent = document.createElement("div");
        dIdent.className = "candidate-identity";
        const dName = document.createElement("div");
        dName.className = "candidate-name";
        const dAge = c.observedAgeRange ? ` · Age ${c.observedAgeRange}` : "";
        dName.textContent = `${c.observedName || c.candidateId || "Unnamed Listing"}${dAge}`;
        const dLoc = document.createElement("div");
        dLoc.className = "candidate-loc";
        const dLocParts = [c.observedStreet, c.observedCity, c.observedState, c.observedZip].filter(Boolean);
        dLoc.textContent = dLocParts.length > 0 ? dLocParts.join(", ") : "Location not shown on card";
        dIdent.append(dName, dLoc);

        const restoreBtn = document.createElement("button");
        restoreBtn.type = "button";
        restoreBtn.className = "btn btn-secondary btn-sm";
        restoreBtn.textContent = "Restore";
        restoreBtn.addEventListener("click", async () => {
          if (!person || !c.candidateId) return;
          restoreBtn.disabled = true;
          try {
            await api(`/api/people/${person.id}/dismissed-candidates`, {
              method: "DELETE",
              body: JSON.stringify({
                brokerId: result.broker,
                candidateId: c.candidateId,
                profileUrl: c.profileUrl,
              }),
            });
            showToast(`Restored "${c.observedName || c.candidateId}".`, "info");
            await syncRunsAfterDismissalChange();
          } catch (err) {
            restoreBtn.disabled = false;
            showToast(err.message || "Could not restore candidate.", "danger");
          }
        });

        dHead.append(dIdent, restoreBtn);
        dCard.appendChild(dHead);
        dStack.appendChild(dCard);
      }
      drawer.appendChild(dStack);
      candSec.appendChild(drawer);
    }
  }
  reviewModalBody.appendChild(candSec);

  // ---- SECTION 2: HOW TO SUBMIT TAKEDOWN & WHAT IT WOULD SEND ----
  const preview = disclosure && disclosure.optOutPreview ? disclosure.optOutPreview : null;
  const optSec = document.createElement("section");
  optSec.className = "review-section";

  const optHead = document.createElement("div");
  optHead.className = "review-section-head";
  const optTitle = document.createElement("h3");
  optTitle.className = "review-section-title";
  optTitle.textContent = "2. How Takedown Works for This Broker";
  const capMeta = formatOptOutCapability(
    (preview && preview.capability) || (row && row.optOutCapability) || "manual_captcha",
  );
  const optCapBadge = document.createElement("span");
  optCapBadge.className = `badge ${capMeta.cls}`;
  optCapBadge.textContent = capMeta.label;
  optHead.append(optTitle, optCapBadge);
  optSec.appendChild(optHead);

  const optDesc = document.createElement("p");
  optDesc.className = "review-section-desc";
  optDesc.textContent =
    (preview && preview.reason) ||
    (row && row.optOutCapabilityReason) ||
    "Review the listing above, then open the broker opt-out page or click Submit Takedown on an eligible record.";
  optSec.appendChild(optDesc);

  if (preview) {
    const pvCard = document.createElement("div");
    pvCard.className = "disclosure-card";
    const pvTitle = document.createElement("div");
    pvTitle.className = "disclosure-card-title";
    pvTitle.textContent = "Data Opt-Out Step Would Transmit";
    pvCard.append(
      pvTitle,
      buildKeyValueList(
        preview.valuesWouldSend,
        "0 vault fields transmitted automatically — broker requires manual submission on their opt-out URL",
      ),
    );
    optSec.appendChild(pvCard);
  }
  reviewModalBody.appendChild(optSec);
  const emailSection = renderEmailSection(row, person);
  if (emailSection) reviewModalBody.appendChild(emailSection);

  // ---- COLLAPSIBLE REQUEST TRANSPARENCY DRAWER (SECONDARY) ----
  if (disclosure) {
    const reqDetails = document.createElement("details");
    reqDetails.id = "review-disclosure-details";
    reqDetails.className = "review-disclosure-details";
    const sentCount = disclosure.valuesSent ? Object.keys(disclosure.valuesSent).length : 0;
    const withheldCount = Array.isArray(disclosure.fieldsWithheld) ? disclosure.fieldsWithheld.length : 0;
    const reqSummary = document.createElement("summary");
    reqSummary.className = "review-disclosure-summary";
    reqSummary.textContent = `Request transparency — ${sentCount} field${sentCount === 1 ? "" : "s"} sent · ${withheldCount} withheld (${formatTransportLabel(disclosure.transport)})`;
    reqDetails.appendChild(reqSummary);

    const reqInner = document.createElement("div");
    reqInner.className = "review-disclosure-body";
    if (disclosure.targetUrl) {
      const urlBar = document.createElement("div");
      urlBar.className = "disclosure-url-bar";
      const urlCode = document.createElement("code");
      urlCode.className = "disclosure-url-code";
      urlCode.textContent = disclosure.targetUrl;
      urlCode.title = disclosure.targetUrl;
      const copyUrlBtn = document.createElement("button");
      copyUrlBtn.type = "button";
      copyUrlBtn.className = "btn btn-secondary btn-sm";
      copyUrlBtn.textContent = "Copy URL";
      copyUrlBtn.addEventListener("click", () => copyTextWithToast(disclosure.targetUrl, "Request URL copied."));
      urlBar.append(urlCode, copyUrlBtn);
      reqInner.appendChild(urlBar);
    }

    const grid = document.createElement("div");
    grid.className = "disclosure-grid";
    const sentCard = document.createElement("div");
    sentCard.className = "disclosure-card";
    const sentTitle = document.createElement("div");
    sentTitle.className = "disclosure-card-title";
    sentTitle.textContent = "Transmitted to Broker";
    sentCard.append(
      sentTitle,
      buildKeyValueList(disclosure.valuesSent, "0 PII fields sent — nothing transmitted"),
    );

    const withheldCard = document.createElement("div");
    withheldCard.className = "disclosure-card";
    const withheldTitle = document.createElement("div");
    withheldTitle.className = "disclosure-card-title";
    withheldTitle.textContent = "Kept On-Device (Never Sent)";
    const withheldWrap = document.createElement("div");
    withheldWrap.className = "chip-wrap";
    const withheldList = disclosure.fieldsWithheld || [];
    if (withheldList.length === 0) {
      const noneEl = document.createElement("span");
      noneEl.className = "broker-sub-detail";
      noneEl.textContent = "No additional populated vault fields were withheld.";
      withheldWrap.appendChild(noneEl);
    } else {
      for (const field of withheldList) {
        const chip = document.createElement("span");
        chip.className = "badge badge-emerald";
        chip.textContent = `✓ ${field}`;
        withheldWrap.appendChild(chip);
      }
    }
    withheldCard.append(withheldTitle, withheldWrap);
    grid.append(sentCard, withheldCard);
    reqInner.appendChild(grid);
    reqDetails.appendChild(reqInner);
    reviewModalBody.appendChild(reqDetails);
  }

  // ---- SECTION 4 (SPEC 022): ENCRYPTED SQLITE TIMELINE & EMAIL LEDGER ----
  if (person && activeReviewBrokerId) {
    const timelineWrap = document.createElement("details");
    timelineWrap.className = "review-disclosure-drawer";
    timelineWrap.dataset.brokerTimeline = activeReviewBrokerId;
    const tlSummary = document.createElement("summary");
    tlSummary.className = "review-disclosure-summary";
    tlSummary.textContent = "History, SLA Clock & Email Thread (SQLite Vault)";
    const tlBody = document.createElement("div");
    tlBody.className = "review-disclosure-body";
    tlBody.textContent = "Loading history…";
    timelineWrap.append(tlSummary, tlBody);
    reviewModalBody.appendChild(timelineWrap);

    const brokerIdForFetch = activeReviewBrokerId;
    const personIdForFetch = person.id;
    void api(`/api/people/${personIdForFetch}/brokers/${encodeURIComponent(brokerIdForFetch)}/timeline`)
      .then((tl) => {
        if (!tl || activeReviewBrokerId !== brokerIdForFetch) return;
        tlBody.replaceChildren();
        const lc = tl.lifecycle;
        const events = Array.isArray(tl.events) ? tl.events : [];
        const emails = Array.isArray(tl.emails) ? tl.emails : [];
        const listings = Array.isArray(tl.listings) ? tl.listings : [];
        tlSummary.textContent = `History, SLA Clock & Email Thread (${listings.length} listings seen · ${events.length} events · ${emails.length} emails)`;

        if (lc) {
          const metaRow = document.createElement("div");
          metaRow.className = "chip-wrap";
          const chips = [
            `Stage: ${lc.stage.replace(/_/g, " ")}`,
            `Days in stage: ${lc.daysInStage}`,
            typeof lc.slaDaysRemaining === "number"
              ? lc.slaDaysRemaining < 0
                ? `SLA overdue by ${Math.abs(lc.slaDaysRemaining)}d`
                : `SLA remaining: ${lc.slaDaysRemaining}d`
              : null,
            lc.reappearedCount > 0 ? `Reappeared ×${lc.reappearedCount}` : null,
          ].filter(Boolean);
          for (const text of chips) {
            const chip = document.createElement("span");
            chip.className = "badge badge-muted";
            chip.textContent = text;
            metaRow.appendChild(chip);
          }
          tlBody.appendChild(metaRow);
        }

        if (emails.length > 0) {
          const h = document.createElement("h4");
          h.className = "review-section-title";
          h.style.marginTop = "10px";
          h.textContent = `Email Thread (${emails.length})`;
          tlBody.appendChild(h);
          for (const msg of emails.slice(0, 20)) {
            const rowEl = document.createElement("div");
            rowEl.className = "field-hint";
            const ts = msg.createdAt ? new Date(msg.createdAt).toLocaleString() : "";
            const cls = msg.classification ? ` · ${msg.classification}` : "";
            const subj = msg.subject ? ` — ${msg.subject}` : "";
            rowEl.textContent = `[${msg.direction.toUpperCase()} · ${msg.kind}${cls}] ${ts}${subj}`;
            tlBody.appendChild(rowEl);
          }
        }

        if (events.length > 0) {
          const h = document.createElement("h4");
          h.className = "review-section-title";
          h.style.marginTop = "10px";
          h.textContent = `Timeline (${events.length})`;
          tlBody.appendChild(h);
          for (const ev of events.slice(0, 25)) {
            const rowEl = document.createElement("div");
            rowEl.className = "field-hint";
            const ts = ev.createdAt ? new Date(ev.createdAt).toLocaleString() : "";
            rowEl.textContent = `${ts} · ${ev.eventType.replace(/_/g, " ")} (${ev.summaryCode})`;
            tlBody.appendChild(rowEl);
          }
        } else if (!lc) {
          tlBody.textContent = "No persisted timeline events yet for this broker.";
        }
      })
      .catch(() => {
        tlBody.textContent = "Timeline unavailable while vault is locked.";
      });
  }
}

function openReviewModal(brokerId) {
  if (activeReviewBrokerId !== brokerId) clearEmailModalState();
  activeReviewBrokerId = brokerId;
  selectedReviewCandidateId = null;
  renderReviewModal();
  reviewModalBackdrop.hidden = false;
  reviewModalClose.focus();
}

// ==================== DASHBOARD & ISSUE #15 RUN CONTROL ====================
function resetRunModeToSafeDefault() {
  modeSearchOnly.checked = true;
  modeExecute.checked = false;
  confirmExecuteCheckbox.checked = false;
  updateRunModeUI();
}

function getSelectedRunMode() {
  return modeExecute.checked ? "execute" : "search-only";
}

function isRunAllowed() {
  if (activeJobRunning) return false;
  if (getSelectedRunMode() === "execute" && !confirmExecuteCheckbox.checked) return false;
  return true;
}

function updateRunModeUI() {
  const isExec = getSelectedRunMode() === "execute";
  modeCardSearch.classList.toggle("selected", !isExec);
  modeCardExecute.classList.toggle("selected", isExec);
  executeGuardrail.hidden = !isExec;

  runModePill.className = `badge ${isExec ? "badge-danger" : "badge-sky"}`;
  runModePill.textContent = isExec
    ? confirmExecuteCheckbox.checked
      ? "LIVE REMOVAL ARMED"
      : "CONFIRMATION REQUIRED"
    : "SEARCH-ONLY DEFAULT";

  const allowed = isRunAllowed();
  runAllButton.disabled = !allowed;
  runDueButton.disabled = !allowed;

  const liveCount = currentDashboardRows.filter((r) => isRowLiveSearchCapable(r)).length || 3;
  runAllButton.className = isExec ? "btn btn-danger" : "btn btn-primary";
  runAllButton.replaceChildren(
    createSvgIcon("play"),
    document.createTextNode(
      isExec ? `Execute Live (${liveCount} Live Brokers)` : `Search Live Brokers (${liveCount})`,
    ),
  );
  runDueButton.textContent = isExec ? "Execute Due Only" : "Search Due Only";
  runModeHint.textContent = isExec
    ? "Live mode: submits real opt-out requests only when local score ≥ 60%. Prefer Review → per-record takedown."
    : "Safe default active — searches only, zero submissions. Click Review on any broker to inspect records & request data.";

  for (const btn of brokersList.querySelectorAll("button[data-broker-run]")) {
    const cap = btn.dataset.searchCap || "blocked_manual";
    if (cap === "blocked_manual") {
      btn.disabled = true;
      continue;
    }
    btn.disabled = !allowed;
    const isSolverOffline =
      (cap === "requires_flaresolverr" && !hasEffectiveChallengeSolver()) ||
      (cap === "requires_turnstile_solver" && !hasEffectiveTurnstileSolver());
    btn.textContent = isExec ? "Execute" : isSolverOffline ? "Try Search" : "Search";
    btn.className = isExec ? "btn btn-outline-danger btn-sm" : "btn btn-soft-emerald btn-sm";
  }
}

modeSearchOnly.addEventListener("change", updateRunModeUI);
modeExecute.addEventListener("change", updateRunModeUI);
confirmExecuteCheckbox.addEventListener("change", updateRunModeUI);

for (const pill of document.querySelectorAll("[data-broker-filter]")) {
  pill.addEventListener("click", () => {
    brokerFilter = pill.dataset.brokerFilter;
    for (const p of document.querySelectorAll("[data-broker-filter]")) {
      p.classList.toggle("active", p === pill);
    }
    renderBrokers(currentDashboardRows);
  });
}

brokerSearchInput.addEventListener("input", () => {
  brokerSearchQuery = brokerSearchInput.value.trim().toLowerCase();
  renderBrokers(currentDashboardRows);
});

function renderBrokerDetails(col, result, row) {
  col.replaceChildren();
  if (!result) {
    const hint = document.createElement("span");
    hint.className = "broker-sub-detail";
    hint.textContent = (row && row.searchCapabilityReason) || "No recent run output yet";
    col.appendChild(hint);
    return;
  }

  const scoredCount = Array.isArray(result.scoredCandidates) ? result.scoredCandidates.length : 0;

  if (result.matchDetails) {
    const pct = Math.round(result.matchDetails.score * 100);
    const fields = (result.matchDetails.matchedFields || []).join(", ") || "none";
    const line = document.createElement("div");
    line.className = "score-line";

    const track = document.createElement("div");
    track.className = "score-bar-track";
    const fill = document.createElement("div");
    fill.className = `score-bar-fill${pct < 60 ? " low" : ""}`;
    fill.style.width = `${Math.min(100, pct)}%`;
    track.appendChild(fill);

    const txt = document.createElement("span");
    const countPart = scoredCount > 0 ? `${scoredCount} records · ` : "";
    txt.textContent = `${countPart}top ${pct}% (${fields})`;
    line.append(track, txt);
    col.appendChild(line);

    const c = result.matchDetails.candidate;
    if (c) {
      const cand = document.createElement("div");
      cand.className = "broker-candidate";
      const loc = [c.observedCity, c.observedState].filter(Boolean).join(", ");
      cand.textContent = `${c.observedName || "Candidate"}${loc ? ` · ${loc}` : ""}`;
      col.appendChild(cand);
    }
  } else if (
    (result.status === "requires_manual_verification" ||
      result.status === "requires_extra_data_approval") &&
    result.evidence &&
    result.evidence.reason
  ) {
    const reasonEl = document.createElement("div");
    reasonEl.className = "broker-sub-detail";
    reasonEl.textContent = String(result.evidence.reason);
    col.appendChild(reasonEl);
  } else if (result.evidence && Object.keys(result.evidence).length > 0) {
    const ev = document.createElement("div");
    ev.className = "broker-sub-detail";
    ev.textContent = Object.entries(result.evidence)
      .slice(0, 4)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(" · ");
    col.appendChild(ev);
  }

  if (result.requestDisclosure) {
    const sentKeys = Object.keys(result.requestDisclosure.valuesSent || {});
    const reqLine = document.createElement("div");
    reqLine.className = "broker-sub-detail";
    reqLine.textContent =
      sentKeys.length > 0
        ? `Sent: ${sentKeys.join(", ")} · Withheld: ${(result.requestDisclosure.fieldsWithheld || []).join(", ") || "none"}`
        : "Sent: nothing (0 PII transmitted)";
    col.appendChild(reqLine);
  }

  if (result.error) {
    const errEl = document.createElement("div");
    errEl.className = "log-error-text";
    errEl.textContent = result.error;
    col.appendChild(errEl);
  }
}

function emailRequestPillText(request) {
  if (!request) return "";
  if (request.state === "sent") {
    const due = request.dueAt ? new Date(request.dueAt).toISOString().slice(0, 10) : "date pending";
    return `Email Sent · Due ${due}`;
  }
  if (["demands_id", "demands_extra_pii", "refused"].includes(request.state)) return "Email: Wants ID";
  if (request.state === "done_claimed") return "Email: Done (Claimed)";
  if (request.state === "final_notice_sent") return "Final Notice Sent";
  if (request.state === "escalated") return "Escalated";
  return `Email: ${emailStateLabel(request.state)}`;
}

function renderBrokers(rows) {
  const workingRows = rows.filter((r) => isRowLiveSearchable(r));
  const solverRows = rows.filter((r) => isRowSolverRequired(r));
  const unmetSolverRows = solverRows.filter((r) => !isRowLiveSearchable(r));
  const manualRows = rows.filter((r) => r.searchCapability === "blocked_manual");
  const matchRows = rows.filter((r) => r.lastStatus === "dry_run_match_found");
  const dueRows = rows.filter((r) => r.isDue);

  countFilterAll.textContent = String(rows.length);
  countFilterWorking.textContent = String(workingRows.length);
  countFilterSolver.textContent = String(solverRows.length);
  countFilterManual.textContent = String(manualRows.length);
  countFilterMatches.textContent = String(matchRows.length);
  countFilterDue.textContent = String(dueRows.length);

  if (kpiAdaptersSub) {
    kpiAdaptersSub.textContent = `${workingRows.length} live search · ${solverRows.length} solver-backed · ${manualRows.length} manual`;
  }

  if (brokerCoverageTitle && brokerCoverageBody) {
    const liveNames = workingRows.map((r) => r.brokerName).join(", ");
    const unmetNames = unmetSolverRows.map((r) => r.brokerName).join(", ");
    brokerCoverageTitle.textContent = `${workingRows.length} of ${rows.length} brokers support live automated search right now`;
    brokerCoverageBody.textContent =
      `Live now: ${liveNames}. ` +
      (unmetSolverRows.length > 0
        ? `Waiting on local solver (FlareSolverr / Turnstile): ${unmetNames}. `
        : "") +
      `${manualRows.length} brokers enforce interactive CAPTCHA/paywall gates or have unreachable domains and remain Manual Only — they report Requires Manual Verification (0 PII sent) instead of a false No Match.`;
  }

  let filtered = rows;
  if (brokerFilter === "working") filtered = workingRows;
  else if (brokerFilter === "solver") filtered = solverRows;
  else if (brokerFilter === "manual") filtered = manualRows;
  else if (brokerFilter === "matches") filtered = matchRows;
  else if (brokerFilter === "due") filtered = dueRows;

  if (brokerSearchQuery) {
    filtered = filtered.filter(
      (r) =>
        r.brokerName.toLowerCase().includes(brokerSearchQuery) ||
        r.brokerId.toLowerCase().includes(brokerSearchQuery),
    );
  }

  brokersList.replaceChildren();
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-inline";
    empty.textContent = "No brokers match the active filter.";
    brokersList.appendChild(empty);
    return;
  }

  const isExec = getSelectedRunMode() === "execute";
  const allowed = isRunAllowed();

  for (const row of filtered) {
    const result = latestResultsByBroker.get(row.brokerId);
    const item = document.createElement("div");
    item.className = `broker-row${row.lastStatus === "dry_run_match_found" ? " has-match" : ""}`;

    const idCol = document.createElement("div");
    idCol.className = "broker-id-col";
    const nameRow = document.createElement("div");
    nameRow.className = "broker-name-row";
    const nameEl = document.createElement("span");
    nameEl.className = "broker-name";
    nameEl.textContent = row.brokerName;
    nameRow.appendChild(nameEl);

    const metaRow = document.createElement("div");
    metaRow.className = "broker-meta-row";
    const capInfo = capabilityBadgeInfo(row);
    const capBadge = document.createElement("span");
    capBadge.className = `badge badge-xs ${capInfo.cls}`;
    capBadge.textContent = capInfo.label;
    capBadge.title = row.searchCapabilityReason || "";
    const metaEl = document.createElement("span");
    metaEl.className = "broker-meta";
    metaEl.textContent = `${row.brokerId} · ${row.method}`;
    metaRow.append(capBadge, metaEl);
    idCol.append(nameRow, metaRow);

    const statusCol = document.createElement("div");
    statusCol.className = "broker-status-col";
    const statusBadge = document.createElement("span");
    statusBadge.className = `badge badge-${statusTone(row.lastStatus)}`;
    statusBadge.textContent = formatStatusLabel(row.lastStatus);

    const timeEl = document.createElement("span");
    timeEl.className = "broker-time";
    if (!row.lastRunAt) {
      timeEl.textContent = row.isDue ? `Due now · every ${row.recheckIntervalDays}d` : `Every ${row.recheckIntervalDays}d`;
    } else {
      const checkedStr = new Date(row.lastRunAt).toLocaleString();
      timeEl.textContent = row.isDue ? `${checkedStr} · Due` : checkedStr;
    }
    const emailRequest = row.emailRequest;
    const statusBadges = document.createElement("div");
    statusBadges.className = "broker-status-badges";
    statusBadges.appendChild(statusBadge);
    if (emailRequest) {
      const emailPill = document.createElement("span");
      emailPill.className = `badge badge-xs email-status-pill ${emailRequest.state === "escalated" || emailRequest.state === "final_notice_sent" ? "badge-amber" : "badge-sky"}`;
      emailPill.textContent = emailRequestPillText(emailRequest);
      emailPill.title = `Email request ${emailRequest.ref}`;
      statusBadges.appendChild(emailPill);
    }
    if (row.lifecycleStage && row.lifecycleStage !== "unscanned") {
      const stageParts = [];
      if (typeof row.daysInStage === "number") {
        stageParts.push(row.daysInStage === 0 ? "today" : `${row.daysInStage}d in stage`);
      }
      if (typeof row.slaDaysRemaining === "number") {
        stageParts.push(
          row.slaDaysRemaining < 0
            ? `SLA overdue ${Math.abs(row.slaDaysRemaining)}d`
            : `SLA ${row.slaDaysRemaining}d left`,
        );
      }
      if ((row.totalListingsSeen || 0) > 0) {
        stageParts.push(`${row.totalListingsSeen} seen`);
      }
      if ((row.reappearedCount || 0) > 0) {
        stageParts.push(`Reappeared ×${row.reappearedCount}`);
      }
      if (stageParts.length > 0) {
        const lifePill = document.createElement("span");
        lifePill.className =
          row.reappearedCount > 0 || (typeof row.slaDaysRemaining === "number" && row.slaDaysRemaining < 0)
            ? "badge badge-danger"
            : "badge badge-muted";
        lifePill.dataset.lifecycleBadge = row.brokerId;
        lifePill.textContent = stageParts.join(" · ");
        statusBadges.appendChild(lifePill);
      }
    }
    statusCol.append(statusBadges, timeEl);

    const detailCol = document.createElement("div");
    detailCol.className = "broker-detail-col";
    renderBrokerDetails(detailCol, result, row);

    const actionsCol = document.createElement("div");
    actionsCol.className = "broker-actions";

    const savedEmailRequest = row.emailRequest;
    const hasPendingMatch =
      row.lastStatus === "dry_run_match_found" || (row.pendingMatchCount || 0) > 0;
    if (result || savedEmailRequest || hasPendingMatch) {
      const activeFromResult = Array.isArray(result && result.scoredCandidates)
        ? result.scoredCandidates.filter((m) => !m.dismissed).length
        : 0;
      const candCount = activeFromResult || row.pendingMatchCount || 0;
      const reviewBtn = document.createElement("button");
      reviewBtn.type = "button";
      reviewBtn.dataset.reviewBroker = row.brokerId;
      reviewBtn.className =
        hasPendingMatch || candCount > 0 ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm";
      reviewBtn.textContent =
        candCount > 0
          ? `Review (${candCount})`
          : hasPendingMatch
            ? "Review Match"
            : result
              ? "Inspect"
              : "Email Follow-Up";
      reviewBtn.addEventListener("click", () => openReviewModal(row.brokerId));
      actionsCol.appendChild(reviewBtn);
    }

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.dataset.brokerRun = row.brokerId;
    runBtn.dataset.searchCap = row.searchCapability || "blocked_manual";
    if (row.searchCapability !== "blocked_manual") {
      runBtn.disabled = !allowed;
      runBtn.className = isExec ? "btn btn-outline-danger btn-sm" : "btn btn-soft-emerald btn-sm";
      const isSolverOffline =
        (row.searchCapability === "requires_flaresolverr" && !hasEffectiveChallengeSolver()) ||
        (row.searchCapability === "requires_turnstile_solver" && !hasEffectiveTurnstileSolver());
      runBtn.textContent = isExec ? "Execute" : isSolverOffline ? "Try Search" : "Search";
      runBtn.title = row.searchCapabilityReason || "";
      runBtn.addEventListener("click", () => startRun({ brokerIds: [row.brokerId], dueOnly: false }));
    } else {
      runBtn.disabled = true;
      runBtn.className = "btn btn-secondary btn-sm";
      runBtn.textContent = "Manual only";
      runBtn.title = row.searchCapabilityReason || "Use Opt-Out ↗ to remove manually.";
    }
    actionsCol.appendChild(runBtn);

    if (row.optOutUrl) {
      const link = document.createElement("a");
      link.href = row.optOutUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "btn btn-secondary btn-sm";
      link.textContent = "Opt-Out ↗";
      actionsCol.appendChild(link);
    }

    item.append(idCol, statusCol, detailCol, actionsCol);
    brokersList.appendChild(item);
  }
}

async function refreshDashboard() {
  syncPersonSelectors();
  if (!currentPersonId || cachedPeople.length === 0) {
    dashboardNoPeople.hidden = false;
    dashboardContent.hidden = true;
    dashboardPersonSelect.hidden = true;
    dashboardEditPersonButton.hidden = true;
    dashboardPersonChips.replaceChildren();
    return;
  }

  dashboardNoPeople.hidden = true;
  dashboardContent.hidden = false;
  dashboardPersonSelect.hidden = false;
  dashboardEditPersonButton.hidden = false;

  const refreshSeq = ++dashboardRefreshSeq;
  const targetPersonId = currentPersonId;
  try {
    const [person, rows, jobs, logs, dashboardSummary, jurisdictionResponse] = await Promise.all([
      api(`/api/people/${targetPersonId}`),
      api(`/api/people/${targetPersonId}/dashboard`),
      api(`/api/people/${targetPersonId}/runs`),
      api(`/api/people/${targetPersonId}/logs`),
      api("/api/dashboard").catch(() => null),
      api("/api/jurisdictions").catch(() => null),
    ]);
    if (refreshSeq !== dashboardRefreshSeq || targetPersonId !== currentPersonId) {
      return;
    }
    emailJurisdictions =
      (jurisdictionResponse && Array.isArray(jurisdictionResponse.jurisdictions) && jurisdictionResponse.jurisdictions) ||
      (dashboardSummary && Array.isArray(dashboardSummary.jurisdictions) && dashboardSummary.jurisdictions) ||
      emailJurisdictions;

    dashboardHeading.textContent = "Brokers & Runs";
    const relCount = cachedRelationships.filter(
      (r) => r.personA === person.id || r.personB === person.id,
    ).length;

    dashboardPersonChips.replaceChildren();
    for (const label of [
      `${person.emails.length} email${person.emails.length === 1 ? "" : "s"}`,
      `${person.phones.length} phone${person.phones.length === 1 ? "" : "s"}`,
      `${person.addresses.length} address${person.addresses.length === 1 ? "" : "es"}`,
      `${relCount} linked relative${relCount === 1 ? "" : "s"}`,
    ]) {
      const chip = document.createElement("span");
      chip.className = "meta-chip";
      chip.textContent = label;
      dashboardPersonChips.appendChild(chip);
    }

    latestResultsByBroker.clear();
    for (const job of [...jobs].reverse()) {
      for (const r of job.results || []) {
        latestResultsByBroker.set(r.broker, r);
      }
    }

    currentDashboardRows = rows;
    renderCaliforniaDropPanel(person, dashboardSummary);
    renderBrokers(rows);
    renderLogs(logs);
    updateRunModeUI();

    const runningJob = jobs.find((j) => j.status === "running");
    if (runningJob) {
      beginPollingJob(runningJob);
    }
  } catch (err) {
    if (err.status === 423) {
      await refreshUnlockStatus();
      return;
    }
    runError.textContent = err.message;
    runError.hidden = false;
  }
}

async function showDashboard(personId) {
  if (currentPersonId !== personId) {
    activeReviewBrokerId = null;
    clearEmailModalState();
    reviewModalBackdrop.hidden = true;
  }
  currentPersonId = personId;
  latestResultsByBroker.clear();
  runSummaryBox.hidden = true;
  runError.hidden = true;
  runProgressBox.hidden = true;
  resetRunModeToSafeDefault();
  setActiveView("brokers");
  await refreshDashboard();
}

dashboardBackButton.addEventListener("click", async () => {
  stopPolling();
  setActiveView("household");
  await refreshHousehold();
});

dashboardPersonSelect.addEventListener("change", async () => {
  if (activeJobRunning) stopPolling();
  closeReviewModal();
  resetCaliforniaDropPanel();
  currentPersonId = dashboardPersonSelect.value;
  runSummaryBox.hidden = true;
  runError.hidden = true;
  runProgressBox.hidden = true;
  resetRunModeToSafeDefault();
  await refreshDashboard();
});

dashboardEditPersonButton.addEventListener("click", () => {
  const person = cachedPeople.find((p) => p.id === currentPersonId);
  if (person) openPersonEditor(person);
});

// ==================== AUDIT LOG VIEW ====================
function renderLogs(entries) {
  navCountLogs.textContent = String(entries.length);
  logsList.replaceChildren();
  logsEmpty.hidden = entries.length > 0;
  const hasEntries = entries.length > 0 && Boolean(currentPersonId);
  if (copyLogsSummaryButton) copyLogsSummaryButton.disabled = !hasEntries;
  if (exportLogsJsonButton) exportLogsJsonButton.disabled = !hasEntries;

  for (const entry of entries.slice(0, 60)) {
    const item = document.createElement("div");
    item.className = "log-item";

    const head = document.createElement("div");
    head.className = "log-item-head";

    const left = document.createElement("div");
    left.className = "log-item-left";
    const brokerEl = document.createElement("span");
    brokerEl.className = "log-broker";
    brokerEl.textContent = entry.broker;
    const statusBadge = document.createElement("span");
    statusBadge.className = `badge badge-${statusTone(entry.status)}`;
    statusBadge.textContent = formatStatusLabel(entry.status);
    left.append(brokerEl, statusBadge);

    const timeEl = document.createElement("span");
    timeEl.className = "log-time";
    timeEl.textContent = new Date(entry.timestamp).toLocaleString();
    head.append(left, timeEl);
    item.appendChild(head);

    if (entry.error) {
      const errEl = document.createElement("div");
      errEl.className = "log-error-text";
      errEl.textContent = `Error: ${entry.error}`;
      item.appendChild(errEl);
    }

    if (entry.evidence && Object.keys(entry.evidence).length > 0) {
      const chips = document.createElement("div");
      chips.className = "log-evidence-chips";
      for (const [k, v] of Object.entries(entry.evidence)) {
        const chip = document.createElement("span");
        chip.className = "evidence-chip";
        chip.textContent = `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`;
        chips.appendChild(chip);
      }
      item.appendChild(chips);
    }

    logsList.appendChild(item);
  }
}

async function refreshLogs() {
  if (!currentPersonId) {
    renderLogs([]);
    return;
  }
  try {
    const entries = await api(`/api/people/${currentPersonId}/logs`);
    renderLogs(entries);
  } catch (err) {
    if (err.status === 423) await refreshUnlockStatus();
  }
}

logsPersonSelect.addEventListener("change", async () => {
  currentPersonId = logsPersonSelect.value;
  await refreshLogs();
});
refreshLogsButton.addEventListener("click", async () => {
  await refreshLogs();
  showToast("Audit log refreshed.", "info");
});
if (copyLogsSummaryButton) {
  copyLogsSummaryButton.addEventListener("click", async () => {
    if (!currentPersonId) return;
    try {
      const res = await fetch(`/api/people/${encodeURIComponent(currentPersonId)}/logs/export?format=text`, {
        credentials: "same-origin",
      });
      if (res.status === 423) {
        await refreshUnlockStatus();
        return;
      }
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const summary = await res.text();
      copyTextWithToast(summary, "PII-free audit summary copied.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not copy audit summary.", "error");
    }
  });
}
if (exportLogsJsonButton) {
  exportLogsJsonButton.addEventListener("click", async () => {
    if (!currentPersonId) return;
    try {
      const res = await fetch(`/api/people/${encodeURIComponent(currentPersonId)}/logs/export?format=json`, {
        credentials: "same-origin",
      });
      if (res.status === 423) {
        await refreshUnlockStatus();
        return;
      }
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const rawJson = await res.text();
      const blob = new Blob([rawJson], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const safePrefix = String(currentPersonId).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 12) || "person";
      a.href = url;
      a.download = `abrogare-audit-${safePrefix}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("PII-free audit JSON exported.", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not export audit JSON.", "error");
    }
  });
}

// ==================== RUN EXECUTION & LIVE POLLING ====================
async function startRun({ brokerIds, dueOnly }) {
  if (!currentPersonId || !isRunAllowed()) return;
  runError.hidden = true;
  runSummaryBox.hidden = true;

  const mode = getSelectedRunMode();
  const payload = {
    ...(brokerIds ? { brokerIds } : {}),
    dueOnly: Boolean(dueOnly),
    mode,
    ...(mode === "execute" ? { confirmExecute: confirmExecuteCheckbox.checked } : {}),
  };

  try {
    const job = await api(`/api/people/${currentPersonId}/runs`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    beginPollingJob(job);
  } catch (err) {
    if (err.status === 423) {
      await refreshUnlockStatus();
      return;
    }
    runError.textContent = err.message;
    runError.hidden = false;
  }
}

function updateProgressUI(job) {
  runProgressBox.hidden = false;
  const pct = job.totalBrokers > 0 ? Math.round((job.completedBrokers / job.totalBrokers) * 100) : 100;
  runProgressBar.style.width = `${pct}%`;
  runProgressCount.textContent = `${job.completedBrokers} / ${job.totalBrokers}`;
  const modeTag = job.dryRun ? "Search-only" : "Live execute";
  runProgressText.textContent = job.currentBroker
    ? `${modeTag}: checking ${job.currentBroker.brokerName}…`
    : `${modeTag}: preparing browser…`;
}

async function startTargetedTakedown(brokerId, candidateId) {
  if (!currentPersonId || activeJobRunning) return;
  runError.hidden = true;
  try {
    const job = await api(`/api/people/${currentPersonId}/runs`, {
      method: "POST",
      body: JSON.stringify({
        brokerIds: [brokerId],
        dueOnly: false,
        mode: "execute",
        confirmExecute: true,
        candidateId,
      }),
    });
    showToast(`Started targeted takedown on ${brokerId}…`, "info");
    beginPollingJob(job);
  } catch (err) {
    if (err.status === 423) {
      await refreshUnlockStatus();
      return;
    }
    showToast(err.message, "danger");
    runError.textContent = err.message;
    runError.hidden = false;
  }
}

function formatSummaryCountLabel(status, count) {
  if (status === "dry_run_match_found") {
    return count === 1 ? "1 dry-run match found" : `${count} dry-run matches found`;
  }
  return `${count} ${formatStatusLabel(status).toLowerCase()}`;
}

function renderRunSummary(job) {
  const counts = {};
  for (const r of job.results || []) {
    counts[r.status] = (counts[r.status] || 0) + 1;
  }
  const summaryParts = Object.entries(counts).map(([k, v]) => formatSummaryCountLabel(k, v));
  if (job.skippedBrokers && job.skippedBrokers.length > 0) {
    summaryParts.push(`${job.skippedBrokers.length} skipped (not due)`);
  }
  const prefix = job.dryRun ? "Search-only run complete" : "Live execution complete";

  runSummaryBox.replaceChildren();
  const titleEl = document.createElement("div");
  titleEl.className = "callout-title";
  titleEl.textContent =
    summaryParts.length > 0
      ? `${prefix}: ${summaryParts.join(" · ")}.`
      : `${prefix}: no brokers were due to run.`;
  runSummaryBox.appendChild(titleEl);

  if (job.results && job.results.length > 0) {
    const chips = document.createElement("div");
    chips.className = "summary-chips";
    for (const r of job.results) {
      const row = currentDashboardRows.find((d) => d.brokerId === r.broker);
      const name = row ? row.brokerName : r.broker;
      const candCount = Array.isArray(r.scoredCandidates) ? r.scoredCandidates.length : 0;
      const topPct = r.matchDetails ? `${Math.round(r.matchDetails.score * 100)}%` : null;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn summary-review-btn ${candCount > 0 ? "btn-soft-emerald" : "btn-secondary"}`;
      btn.textContent = candCount > 0
        ? `${name}: ${candCount} records${topPct ? ` (${topPct})` : ""} — Review →`
        : `${name}: ${formatStatusLabel(r.status)} — Inspect`;
      btn.addEventListener("click", () => openReviewModal(r.broker));
      chips.appendChild(btn);
    }
    runSummaryBox.appendChild(chips);
  }

  runSummaryBox.hidden = false;
}

function beginPollingJob(initialJob) {
  stopPolling();
  activeJobRunning = true;
  updateRunModeUI();
  updateProgressUI(initialJob);

  const poll = async () => {
    try {
      const job = await api(`/api/runs/${initialJob.jobId}`);
      for (const r of job.results || []) {
        latestResultsByBroker.set(r.broker, r);
      }
      updateProgressUI(job);
      if (currentDashboardRows.length > 0) {
        renderBrokers(currentDashboardRows);
        void refreshEngineQueue(false);
        }
      if (activeReviewBrokerId && !reviewModalBackdrop.hidden) {
        renderReviewModal();
      }

      if (job.status === "running") {
        activePollTimer = setTimeout(poll, 500);
      } else {
        stopPolling();
        runProgressBox.hidden = true;
        if (job.status === "failed" && job.error) {
          runError.textContent = `Run failed: ${job.error}`;
          runError.hidden = false;
          showToast("Run failed — see details.", "danger");
        } else {
          renderRunSummary(job);
          showToast(job.dryRun ? "Search-only run complete." : "Live removal run complete.");
        }
        // Mandatory safety reset: always return to search-only default after any run.
        resetRunModeToSafeDefault();
        await refreshDashboard();
        if (activeReviewBrokerId && !reviewModalBackdrop.hidden) {
          renderReviewModal();
        }
      }
    } catch (err) {
      stopPolling();
      runProgressBox.hidden = true;
      updateRunModeUI();
      if (err.status === 423) {
        await refreshUnlockStatus();
        return;
      }
      runError.textContent = err.message;
      runError.hidden = false;
    }
  };

  activePollTimer = setTimeout(poll, 350);
}

runAllButton.addEventListener("click", () => {
  // Include all live-search-capable brokers (working, requires_flaresolverr, and
  // requires_turnstile_solver — Issue #123) so brokers like infotracer are never
  // silently dropped; adapters without an active solver fail closed cleanly.
  const liveIds = currentDashboardRows
    .filter((r) => isRowLiveSearchCapable(r))
    .map((r) => r.brokerId);
  startRun({ brokerIds: liveIds.length > 0 ? liveIds : undefined, dueOnly: false });
});
runDueButton.addEventListener("click", () => {
  const liveIds = currentDashboardRows
    .filter((r) => isRowLiveSearchCapable(r))
    .map((r) => r.brokerId);
  startRun({ brokerIds: liveIds.length > 0 ? liveIds : undefined, dueOnly: true });
});

// ==================== WEB UI SETTINGS MODAL ====================
const openSettingsButton = document.getElementById("open-settings-button");
const settingsModalBackdrop = document.getElementById("settings-modal-backdrop");
const settingsCloseButton = document.getElementById("settings-close-button");
const settingsCancelButton = document.getElementById("settings-cancel-button");
const settingsResetButton = document.getElementById("settings-reset-button");
const settingsForm = document.getElementById("settings-form");
const settingsError = document.getElementById("settings-error");
const settingsFeedback = document.getElementById("settings-feedback");
const settingBuiltinSolver = document.getElementById("setting-builtin-solver");
const settingFlaresolverrUrl = document.getElementById("setting-flaresolverr-url");
const settingFlaresolverrTimeout = document.getElementById("setting-flaresolverr-timeout");
const settingTurnstileUrl = document.getElementById("setting-turnstile-url");
const settingPaywallBypass = document.getElementById("setting-paywall-bypass");
const settingStrictNameOnly = document.getElementById("setting-strict-name-only");
const settingIdleMinutes = document.getElementById("setting-idle-minutes");
const settingThrottleMinDelayS = document.getElementById("setting-throttle-min-delay-s");
const settingThrottleJitterS = document.getElementById("setting-throttle-jitter-s");
const settingThrottleCooldownMin = document.getElementById("setting-throttle-cooldown-min");
const settingSchedulerEnabled = document.getElementById("setting-scheduler-enabled");
const settingSchedulerKeepLocked = document.getElementById("setting-scheduler-keep-locked");
const settingSchedulerInterval = document.getElementById("setting-scheduler-interval");
const settingSchedulerRecheckDays = document.getElementById("setting-scheduler-recheck-days");
const settingSchedulerSyncImap = document.getElementById("setting-scheduler-sync-imap");
const settingSchedulerStatusText = document.getElementById("setting-scheduler-status-text");
const schedulerRunNowButton = document.getElementById("btn-scheduler-run-now");
const settingCooldownsRow = document.getElementById("setting-cooldowns-row");
const settingCooldownsSummary = document.getElementById("setting-cooldowns-summary");
const clearCooldownsButton = document.getElementById("btn-clear-cooldowns");
const testFlaresolverrButton = document.getElementById("test-flaresolverr-button");
const testTurnstileButton = document.getElementById("test-turnstile-button");
const settingMailPreset = document.getElementById("setting-mail-preset");
const settingMailMaxPerDay = document.getElementById("setting-mail-max-per-day");
const settingSmtpHost = document.getElementById("setting-smtp-host");
const settingSmtpPort = document.getElementById("setting-smtp-port");
const settingSmtpSecurity = document.getElementById("setting-smtp-security");
const settingImapHost = document.getElementById("setting-imap-host");
const settingImapPort = document.getElementById("setting-imap-port");
const settingMailUsername = document.getElementById("setting-mail-username");
const settingMailFrom = document.getElementById("setting-mail-from");
const settingMailPassword = document.getElementById("setting-mail-password");
const settingMailPasswordHint = document.getElementById("setting-mail-password-hint");
const settingMailAliasStrategy = document.getElementById("setting-mail-alias-strategy");
const settingMailAliasPrefix = document.getElementById("setting-mail-alias-prefix");
const settingMailAliasDomain = document.getElementById("setting-mail-alias-domain");
const settingMailAliasOverrides = document.getElementById("setting-mail-alias-overrides");
const settingMailAliasPrefixWrap = document.getElementById("setting-mail-alias-prefix-wrap");
const settingMailAliasDomainWrap = document.getElementById("setting-mail-alias-domain-wrap");
const emailAliasPreview = document.getElementById("email-alias-preview");
const emailAliasStrategyHint = document.getElementById("email-alias-strategy-hint");
const settingMailAutoConfirm = document.getElementById("setting-mail-auto-confirm");
const testSmtpButton = document.getElementById("test-smtp-button");
const testImapButton = document.getElementById("test-imap-button");
const emailTestFeedback = document.getElementById("email-test-feedback");
let mailProviderPresets = {};

const ALIAS_STRATEGY_HINTS = {
  symbolic_subaddress:
    "Purelymail: enable 'Symbolic subaddressing' on your domain. Uses an underscore so broker forms that reject '+' still accept it.",
  plus_subaddress:
    "Migadu / Fastmail / standard IMAP: appends '+broker' automatically. No extra DNS or catch-all routing needed.",
  domain_prefix:
    "Catch-all custom domain: requires a wildcard routing rule on your mail host forwarding prefix-*@domain into your inbox.",
  none:
    "Reuses your Base From Address for every broker. Replies are still matched by subject and message headers.",
};

function updateEmailAliasControls() {
  const strategy = settingMailAliasStrategy ? settingMailAliasStrategy.value : "none";
  const showPrefix = strategy === "domain_prefix";
  const showDomain = strategy !== "none";

  if (settingMailAliasPrefixWrap) settingMailAliasPrefixWrap.hidden = !showPrefix;
  if (settingMailAliasDomainWrap) settingMailAliasDomainWrap.hidden = !showDomain;
  if (settingMailAliasOverrides) settingMailAliasOverrides.hidden = !showPrefix && !showDomain;

  if (emailAliasStrategyHint) {
    emailAliasStrategyHint.textContent = ALIAS_STRATEGY_HINTS[strategy] || "";
  }

  if (emailAliasPreview) {
    const rawFrom =
      (settingMailFrom && settingMailFrom.value.trim()) ||
      (settingMailUsername && settingMailUsername.value.trim()) ||
      "optout@example.net";
    const at = rawFrom.lastIndexOf("@");
    const local = at > 0 ? rawFrom.slice(0, at) : "optout";
    const baseDomain = at > 0 && at < rawFrom.length - 1 ? rawFrom.slice(at + 1) : "example.net";
    const customDomain =
      (settingMailAliasDomain && settingMailAliasDomain.value.trim().toLowerCase()) || baseDomain;
    const prefix =
      ((settingMailAliasPrefix && settingMailAliasPrefix.value.trim().toLowerCase()) || "optout").replace(
        /[^a-z0-9-]/g,
        "",
      ) || "optout";

    let example = `${local}@${baseDomain}`;
    if (strategy === "symbolic_subaddress") {
      example = `${local}_spokeo@${customDomain}`;
    } else if (strategy === "plus_subaddress") {
      example = `${local}+spokeo@${customDomain}`;
    } else if (strategy === "domain_prefix") {
      example = `${prefix}-spokeo@${customDomain}`;
    }

    emailAliasPreview.textContent = "";
    const labelSpan = document.createElement("span");
    labelSpan.className = "email-alias-preview-label";
    labelSpan.textContent = "Example for Spokeo:";
    const codeEl = document.createElement("code");
    codeEl.textContent = example;
    emailAliasPreview.append(labelSpan, " ", codeEl);
  }
}

function setSourceBadge(id, source) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = source || "default";
  el.className = `badge badge-xs ${source === "vault" ? "badge-emerald" : source === "env" ? "badge-sky" : "badge-muted"}`;
}

function collectEmailTransportDraft() {
  const smtpHost = settingSmtpHost ? settingSmtpHost.value.trim() : "";
  const imapHost = settingImapHost ? settingImapHost.value.trim() : "";
  const username = settingMailUsername ? settingMailUsername.value.trim() : "";
  const fromAddress = settingMailFrom ? settingMailFrom.value.trim() : "";
  const password = settingMailPassword ? settingMailPassword.value : "";
  const smtpPortRaw = settingSmtpPort ? Number(settingSmtpPort.value) : 465;
  const imapPortRaw = settingImapPort ? Number(settingImapPort.value) : 993;
  const maxPerDayRaw = settingMailMaxPerDay ? Number(settingMailMaxPerDay.value) : 15;
  const hasAny = Boolean(smtpHost || imapHost || username || fromAddress || password);
  if (!hasAny) return null;
  return {
    providerPreset: settingMailPreset ? settingMailPreset.value : "custom",
    smtpHost: smtpHost || null,
    smtpPort: Number.isInteger(smtpPortRaw) && smtpPortRaw >= 1 && smtpPortRaw <= 65535 ? smtpPortRaw : 465,
    smtpSecurity: settingSmtpSecurity && settingSmtpSecurity.value === "starttls" ? "starttls" : "tls",
    imapHost: imapHost || null,
    imapPort: Number.isInteger(imapPortRaw) && imapPortRaw >= 1 && imapPortRaw <= 65535 ? imapPortRaw : 993,
    username: username || null,
    fromAddress: fromAddress || null,
    ...(password ? { password } : {}),
    aliasStrategy: settingMailAliasStrategy ? settingMailAliasStrategy.value : "none",
    aliasPrefix: settingMailAliasPrefix ? (settingMailAliasPrefix.value.trim() || null) : null,
    aliasDomain: settingMailAliasDomain ? (settingMailAliasDomain.value.trim() || null) : null,
    maxEmailsPerDay: Number.isInteger(maxPerDayRaw) && maxPerDayRaw >= 1 && maxPerDayRaw <= 500 ? maxPerDayRaw : 15,
    confirmLinksAutomatically: Boolean(settingMailAutoConfirm && settingMailAutoConfirm.checked),
  };
}

function populateSettingsForm(data) {
  const eff = data?.effective || {};
  const src = eff.sources || {};
  if (data && data.mailPresets) mailProviderPresets = data.mailPresets;
  if (settingBuiltinSolver) {
    settingBuiltinSolver.checked = eff.builtinSolverEnabled !== false;
  }
  settingFlaresolverrUrl.value = eff.flaresolverrUrl || "";
  settingFlaresolverrTimeout.value = String(Math.round((eff.flaresolverrTimeoutMs || 90000) / 1000));
  settingTurnstileUrl.value = eff.turnstileSolverUrl || "";
  settingPaywallBypass.checked = Boolean(eff.allowPaywallBypass);
  if (settingStrictNameOnly) {
    settingStrictNameOnly.checked = Boolean(eff.strictNameOnlySearch);
  }
  settingIdleMinutes.value = String(eff.sessionIdleMinutes ?? 15);

  setSourceBadge("setting-source-builtin-solver", src.builtinSolverEnabled);
  setSourceBadge("setting-source-flaresolverr", src.flaresolverrUrl);
  setSourceBadge("setting-source-timeout", src.flaresolverrTimeoutMs);
  setSourceBadge("setting-source-turnstile", src.turnstileSolverUrl);
  setSourceBadge("setting-source-paywall", src.allowPaywallBypass);
  setSourceBadge("setting-source-strict-name-only", src.strictNameOnlySearch);
  setSourceBadge("setting-source-idle", src.sessionIdleMinutes);
  setSourceBadge("setting-source-scheduler", src.scheduler);
  setSourceBadge("setting-source-throttle", src.brokerThrottle);
  setSourceBadge("setting-source-email", src.emailTransport);

  const sched = eff.scheduler || {};
  if (settingSchedulerEnabled) {
    settingSchedulerEnabled.checked = Boolean(sched.enabled);
  }
  if (settingSchedulerKeepLocked) {
    settingSchedulerKeepLocked.checked = sched.keepRunningWhenLocked !== false;
  }
  if (settingSchedulerInterval) {
    const mins = String(sched.tickIntervalMinutes ?? 360);
    const hasOption = Array.from(settingSchedulerInterval.options).some((opt) => opt.value === mins);
    if (!hasOption) {
      const customOpt = document.createElement("option");
      customOpt.value = mins;
      customOpt.textContent = `Custom (${mins} min)`;
      settingSchedulerInterval.appendChild(customOpt);
    }
    settingSchedulerInterval.value = mins;
  }
  if (settingSchedulerRecheckDays) {
    settingSchedulerRecheckDays.value = String(sched.recheckIntervalDays ?? 100);
  }
  if (settingSchedulerSyncImap) {
    settingSchedulerSyncImap.checked = sched.syncImapReplies !== false;
  }
  renderSchedulerStatusLine(data?.schedulerState || null);

  const throttle = eff.brokerThrottle || {};
  if (settingThrottleMinDelayS) {
    settingThrottleMinDelayS.value = String(Math.round((throttle.minDelayMs ?? 10000) / 1000));
  }
  if (settingThrottleJitterS) {
    settingThrottleJitterS.value = String(Math.round((throttle.jitterMs ?? 8000) / 1000));
  }
  if (settingThrottleCooldownMin) {
    settingThrottleCooldownMin.value = String(throttle.cooldownMinutes ?? 30);
  }
  renderActiveCooldowns(data?.activeCooldowns || []);

  const mail = eff.emailTransport || {};
  if (settingMailPreset) settingMailPreset.value = mail.providerPreset || "purelymail";
  if (settingSmtpHost) settingSmtpHost.value = mail.smtpHost || "";
  if (settingSmtpPort) settingSmtpPort.value = String(mail.smtpPort || 465);
  if (settingSmtpSecurity) settingSmtpSecurity.value = mail.smtpSecurity === "starttls" ? "starttls" : "tls";
  if (settingImapHost) settingImapHost.value = mail.imapHost || "";
  if (settingImapPort) settingImapPort.value = String(mail.imapPort || 993);
  if (settingMailUsername) settingMailUsername.value = mail.username || "";
  if (settingMailFrom) settingMailFrom.value = mail.fromAddress || "";
  if (settingMailPassword) settingMailPassword.value = "";
  if (settingMailPasswordHint) {
    settingMailPasswordHint.textContent = mail.hasPassword
      ? "App Password is saved inside your encrypted vault. Leave blank to keep it, or type a new one to replace."
      : "Not saved yet. Use a revocable scoped App Password, never your master login password.";
  }
  if (settingMailAliasStrategy) settingMailAliasStrategy.value = mail.aliasStrategy || "none";
  if (settingMailAliasPrefix) settingMailAliasPrefix.value = mail.aliasPrefix || "";
  if (settingMailAliasDomain) settingMailAliasDomain.value = mail.aliasDomain || "";
  if (settingMailMaxPerDay) settingMailMaxPerDay.value = String(mail.maxEmailsPerDay || 15);
  if (settingMailAutoConfirm) settingMailAutoConfirm.checked = Boolean(mail.confirmLinksAutomatically);
  updateEmailAliasControls();
}

async function loadMcpSettingsCard() {
  const badge = document.getElementById("setting-source-mcp");
  const toggle = document.getElementById("setting-mcp-enabled");
  const portRow = document.getElementById("setting-mcp-port-row");
  const portInput = document.getElementById("setting-mcp-port");
  const preview = document.getElementById("setting-mcp-token-preview");
  const statusHint = document.getElementById("setting-mcp-status-hint");
  const applyBtn = document.getElementById("mcp-apply-button");
  const rotateBtn = document.getElementById("mcp-rotate-button");
  const revealBtn = document.getElementById("mcp-reveal-button");
  const feedback = document.getElementById("mcp-feedback");
  const snippetsWrap = document.getElementById("mcp-snippets-wrap");
  const stdioArea = document.getElementById("mcp-snippet-stdio");
  const httpArea = document.getElementById("mcp-snippet-http");
  if (!badge || !toggle) return;

  const renderMcp = (mcp, showSnippets = false) => {
    toggle.checked = Boolean(mcp.enabled);
    toggle.disabled = Boolean(mcp.envLocked);
    if (portRow) portRow.hidden = mcp.installMode !== "desktop" && !mcp.tokenConfigured;
    if (portInput) {
      portInput.value = String(mcp.port || mcp.defaultPort || 4174);
      portInput.disabled = Boolean(mcp.envLocked) || mcp.installMode !== "desktop";
    }
    if (preview) {
      preview.textContent = mcp.tokenPreview || (mcp.tokenConfigured ? "Configured" : "Not generated");
    }
    if (applyBtn) applyBtn.disabled = Boolean(mcp.envLocked);
    if (rotateBtn) rotateBtn.disabled = Boolean(mcp.envLocked) || !mcp.tokenConfigured;
    if (revealBtn) revealBtn.disabled = Boolean(mcp.envLocked) && !mcp.snippets;
    if (badge) {
      if (mcp.envLocked) {
        badge.textContent = mcp.enabled ? "env · active" : "env · off";
      } else if (mcp.enabled) {
        badge.textContent = mcp.listening ? `active · ${mcp.installMode}` : "error";
      } else {
        badge.textContent = "off";
      }
    }
    if (statusHint) {
      if (mcp.listenError) {
        statusHint.textContent = mcp.listenError;
      } else if (mcp.enabled) {
        statusHint.textContent = `Listening at ${mcp.httpEndpoint} (loopback Bearer auth, zero PII).`;
      } else {
        statusHint.textContent =
          mcp.installMode === "desktop"
            ? `Off by default. Enabling binds stable loopback endpoint http://127.0.0.1:${mcp.port || 4174}/mcp (Stdio also works while Desktop is closed).`
            : `Off by default. Enabling activates ${mcp.httpEndpoint} with Bearer token authentication.`;
      }
    }
    if (stdioArea && mcp.snippets?.stdio) {
      stdioArea.value = mcp.snippets.stdio.claudeDesktopJson;
    }
    if (httpArea && mcp.snippets?.streamableHttp) {
      httpArea.value = mcp.snippets.streamableHttp.claudeDesktopJson;
    }
    if (snippetsWrap && showSnippets) {
      snippetsWrap.hidden = false;
    }
  };

  if (feedback) feedback.hidden = true;
  if (snippetsWrap) snippetsWrap.hidden = true;

  try {
    const mcp = await api("/api/settings/mcp");
    renderMcp(mcp, false);
  } catch (err) {
    if (feedback) {
      feedback.className = "callout callout-danger";
      feedback.textContent = err.message;
      feedback.hidden = false;
    }
    return;
  }

  if (applyBtn && !applyBtn.dataset.bound) {
    applyBtn.dataset.bound = "true";
    applyBtn.addEventListener("click", async () => {
      if (feedback) feedback.hidden = true;
      applyBtn.disabled = true;
      try {
        const body = { enabled: Boolean(toggle.checked) };
        if (portInput && !portInput.disabled && portInput.value) {
          body.port = Number.parseInt(portInput.value, 10);
        }
        const updated = await api("/api/settings/mcp", {
          method: "PUT",
          body: JSON.stringify(body),
        });
        renderMcp(updated, Boolean(updated.enabled));
        if (feedback) {
          feedback.className = updated.listenError ? "callout callout-warn" : "callout callout-info";
          feedback.textContent = updated.listenError
            ? updated.listenError
            : updated.enabled
              ? `Local MCP enabled at ${updated.httpEndpoint}. Copy the client config below.`
              : "Local MCP HTTP endpoint disabled (Stdio remains available when launched directly).";
          feedback.hidden = false;
        }
      } catch (err) {
        if (feedback) {
          feedback.className = "callout callout-danger";
          feedback.textContent = err.message;
          feedback.hidden = false;
        }
      } finally {
        applyBtn.disabled = false;
      }
    });
  }

  if (rotateBtn && !rotateBtn.dataset.bound) {
    rotateBtn.dataset.bound = "true";
    rotateBtn.addEventListener("click", async () => {
      if (feedback) feedback.hidden = true;
      rotateBtn.disabled = true;
      try {
        const updated = await api("/api/settings/mcp", {
          method: "PUT",
          body: JSON.stringify({ enabled: Boolean(toggle.checked), rotateToken: true }),
        });
        renderMcp(updated, true);
        if (feedback) {
          feedback.className = "callout callout-info";
          feedback.textContent = "Rotated MCP Bearer token. Update your AI client with the new token below.";
          feedback.hidden = false;
        }
      } catch (err) {
        if (feedback) {
          feedback.className = "callout callout-danger";
          feedback.textContent = err.message;
          feedback.hidden = false;
        }
      } finally {
        rotateBtn.disabled = false;
      }
    });
  }

  if (revealBtn && !revealBtn.dataset.bound) {
    revealBtn.dataset.bound = "true";
    revealBtn.addEventListener("click", async () => {
      if (feedback) feedback.hidden = true;
      try {
        const res = await api("/api/settings/mcp/reveal", { method: "POST", body: JSON.stringify({}) });
        renderMcp(res, true);
      } catch {
        const res = await api("/api/settings/mcp");
        renderMcp(res, true);
      }
    });
  }
}

async function loadUpdatesSettingsCard() {
  const badge = document.getElementById("updates-version-badge");
  const checkBtn = document.getElementById("updates-check-button");
  const installBtn = document.getElementById("updates-install-button");
  const releaseLink = document.getElementById("updates-release-link");
  const feedback = document.getElementById("updates-feedback");
  const notesWrap = document.getElementById("updates-notes-wrap");
  const notesText = document.getElementById("updates-notes-text");
  if (!badge || !checkBtn) return;

  const setFeedback = (msg, kind) => {
    if (!feedback) return;
    if (!msg) {
      feedback.hidden = true;
      feedback.textContent = "";
      return;
    }
    feedback.hidden = false;
    feedback.className = `callout ${kind === "error" ? "callout-danger" : kind === "success" ? "callout-success" : ""}`.trim();
    feedback.textContent = msg;
  };

  const renderResult = (res, installMode) => {
    if (!res) return;
    const modeLabel = installMode === "desktop" ? "Desktop" : installMode === "docker" ? "Docker" : "CLI / Web";
    badge.textContent = `v${res.currentVersion} · ${modeLabel}`;
    badge.className = `badge badge-xs ${res.updateAvailable ? "badge-warn" : "badge-success"}`;

    if (releaseLink && res.releaseUrl) {
      releaseLink.href = res.releaseUrl;
      releaseLink.hidden = !res.updateAvailable;
    }
    if (installBtn) {
      installBtn.hidden = !(res.updateAvailable && res.canSelfUpdate);
      installBtn.disabled = false;
      installBtn.textContent = res.latestVersion
        ? `Download & Install v${res.latestVersion}`
        : "Download & Install Update";
    }
    if (notesWrap && notesText) {
      if (res.updateAvailable && res.notes) {
        notesWrap.hidden = false;
        notesText.value = res.notes;
      } else {
        notesWrap.hidden = true;
        notesText.value = "";
      }
    }
    setFeedback(res.message, res.updateAvailable ? "info" : "success");
  };

  try {
    const status = await api("/api/system/updates/status");
    const modeLabel = status.installMode === "desktop" ? "Desktop" : status.installMode === "docker" ? "Docker" : "CLI / Web";
    badge.textContent = `v${status.currentVersion} · ${modeLabel}`;
    badge.className = "badge badge-xs badge-muted";
    if (status.lastResult) {
      renderResult(status.lastResult, status.installMode);
    } else {
      setFeedback("", "info");
      if (installBtn) installBtn.hidden = true;
      if (releaseLink) releaseLink.hidden = true;
      if (notesWrap) notesWrap.hidden = true;
    }

    if (!checkBtn.dataset.bound) {
      checkBtn.dataset.bound = "true";
      checkBtn.addEventListener("click", async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = "Checking…";
        setFeedback("Checking GitHub Releases for updates…", "info");
        try {
          const result = await api("/api/system/updates/check", { method: "POST" });
          renderResult(result, result.installMode);
        } catch (err) {
          setFeedback(err.message || "Could not check for updates.", "error");
        } finally {
          checkBtn.disabled = false;
          checkBtn.textContent = "Check for Updates";
        }
      });
    }

    if (installBtn && !installBtn.dataset.bound) {
      installBtn.dataset.bound = "true";
      installBtn.addEventListener("click", async () => {
        installBtn.disabled = true;
        checkBtn.disabled = true;
        installBtn.textContent = "Verifying signature & installing…";
        setFeedback(
          "Downloading update and verifying Ed25519 signature natively in Tauri. Abrogare will restart automatically once verified…",
          "info",
        );
        try {
          const res = await api("/api/system/updates/install", { method: "POST" });
          setFeedback(res.message || "Update verified — restarting Abrogare…", "success");
        } catch (err) {
          // On Windows NSIS, the installer terminates the local Node sidecar right before replacing files,
          // which closes the HTTP request mid-flight as expected during a restart.
          const msg = String(err && err.message ? err.message : err || "");
          if (/failed to fetch|networkerror|load failed|aborted/i.test(msg)) {
            setFeedback("Signature verified — installing update and restarting Abrogare…", "success");
          } else {
            setFeedback(msg || "Update download or signature verification failed.", "error");
            installBtn.disabled = false;
            checkBtn.disabled = false;
            installBtn.textContent = "Download & Install Update";
          }
        }
      });
    }
  } catch (err) {
    setFeedback(err.message || "Unable to load update status.", "error");
  }
}

async function openSettingsModal() {
  if (!settingsModalBackdrop) return;
  settingsError.hidden = true;
  settingsFeedback.hidden = true;
  if (emailTestFeedback) emailTestFeedback.hidden = true;
  if (settingsForm) settingsForm.dataset.loaded = "false";
  settingsModalBackdrop.hidden = false;
  try {
    const data = await api("/api/settings");
    populateSettingsForm(data);
    void loadMcpSettingsCard();
    void loadUpdatesSettingsCard();
    if (settingsForm) settingsForm.dataset.loaded = "true";
    settingsError.hidden = true;
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.hidden = false;
  }
}

function closeSettingsModal() {
  if (settingsModalBackdrop) settingsModalBackdrop.hidden = true;
}

if (openSettingsButton) {
  openSettingsButton.addEventListener("click", openSettingsModal);
}
if (settingsCloseButton) settingsCloseButton.addEventListener("click", closeSettingsModal);
if (settingsCancelButton) settingsCancelButton.addEventListener("click", closeSettingsModal);
if (settingsModalBackdrop) {
  settingsModalBackdrop.addEventListener("click", (ev) => {
    if (ev.target === settingsModalBackdrop) closeSettingsModal();
  });
}

async function runSolverTest(kind, inputEl, btnEl) {
  settingsError.hidden = true;
  settingsFeedback.hidden = true;
  const url = inputEl.value.trim();
  if (!url) {
    settingsError.textContent = "Enter a local solver URL before testing.";
    settingsError.hidden = false;
    return;
  }
  btnEl.disabled = true;
  const orig = btnEl.textContent;
  btnEl.textContent = "Testing…";
  try {
    const res = await api("/api/settings/test-solver", {
      method: "POST",
      body: JSON.stringify({ kind, url }),
    });
    settingsFeedback.className = `callout ${res.reachable ? "callout-info" : "callout-warn"}`;
    settingsFeedback.textContent = res.message;
    settingsFeedback.hidden = false;
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.hidden = false;
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = orig;
  }
}

if (testFlaresolverrButton) {
  testFlaresolverrButton.addEventListener("click", () =>
    runSolverTest("flaresolverr", settingFlaresolverrUrl, testFlaresolverrButton),
  );
}
if (testTurnstileButton) {
  testTurnstileButton.addEventListener("click", () =>
    runSolverTest("turnstile", settingTurnstileUrl, testTurnstileButton),
  );
}

function renderSchedulerStatusLine(schedState) {
  if (!settingSchedulerStatusText) return;
  if (!schedState) {
    settingSchedulerStatusText.textContent = "Scheduler is off.";
    return;
  }
  if (schedState.running) {
    settingSchedulerStatusText.textContent = "Scheduled search-only check is currently running…";
    return;
  }
  const parts = [];
  if (schedState.enabled) {
    parts.push(
      schedState.nextTickAt
        ? `Next check: ${new Date(schedState.nextTickAt).toLocaleString()}`
        : "Enabled",
    );
  } else {
    parts.push("Scheduler is off");
  }
  if (schedState.lastTick) {
    const t = schedState.lastTick;
    parts.push(
      `Last: ${t.outcome} (${t.ranCount} checked, ${t.imapUpdatedCount} replies)`,
    );
  }
  settingSchedulerStatusText.textContent = parts.join(" · ");
}

let schedulerPollTimer = null;

function stopSchedulerPolling() {
  if (schedulerPollTimer) {
    clearTimeout(schedulerPollTimer);
    schedulerPollTimer = null;
  }
}

function scheduleSchedulerStatusPoll() {
  stopSchedulerPolling();
  schedulerPollTimer = setTimeout(async () => {
    schedulerPollTimer = null;
    try {
      const res = await api("/api/scheduler");
      renderSchedulerStatusLine(res.state || null);
      await refreshSystemStatus({ probe: false });
      if (res.state && res.state.running) {
        scheduleSchedulerStatusPoll();
      }
    } catch {
      // Stop polling cleanly on lock/error.
    }
  }, 1500);
}

if (schedulerRunNowButton) {
  schedulerRunNowButton.addEventListener("click", async () => {
    settingsError.hidden = true;
    settingsFeedback.hidden = true;
    schedulerRunNowButton.disabled = true;
    const orig = schedulerRunNowButton.textContent;
    schedulerRunNowButton.textContent = "Starting…";
    try {
      const res = await api("/api/scheduler/run-now", { method: "POST", body: JSON.stringify({}) });
      renderSchedulerStatusLine(res.state || null);
      settingsFeedback.className = "callout callout-info";
      settingsFeedback.textContent =
        "Started a search-only scheduled check pass in the background (never submits opt-outs automatically).";
      settingsFeedback.hidden = false;
      await refreshSystemStatus({ probe: false });
      if (res.state && res.state.running) {
        scheduleSchedulerStatusPoll();
      }
    } catch (err) {
      settingsError.textContent = err.message;
      settingsError.hidden = false;
    } finally {
      schedulerRunNowButton.disabled = false;
      schedulerRunNowButton.textContent = orig;
    }
  });
}

function renderActiveCooldowns(cooldowns) {
  if (!settingCooldownsRow || !settingCooldownsSummary) return;
  if (!Array.isArray(cooldowns) || cooldowns.length === 0) {
    settingCooldownsRow.classList.add("hidden");
    settingCooldownsSummary.textContent = "";
    return;
  }
  const summary = cooldowns
    .map((c) => `${c.brokerId} (~${Math.max(1, Math.ceil((c.remainingSeconds || 0) / 60))}m left)`)
    .join(", ");
  settingCooldownsSummary.textContent = `Active rate-limit cooldowns: ${summary}`;
  settingCooldownsRow.classList.remove("hidden");
}

if (clearCooldownsButton) {
  clearCooldownsButton.addEventListener("click", async () => {
    settingsError.hidden = true;
    settingsFeedback.hidden = true;
    clearCooldownsButton.disabled = true;
    try {
      const res = await api("/api/system/cooldowns/reset", {
        method: "POST",
        body: JSON.stringify({}),
      });
      renderActiveCooldowns(res.activeCooldowns || []);
      settingsFeedback.className = "callout callout-info";
      settingsFeedback.textContent = "Cleared active broker rate-limit cooldowns.";
      settingsFeedback.hidden = false;
    } catch (err) {
      settingsError.textContent = err.message;
      settingsError.hidden = false;
    } finally {
      clearCooldownsButton.disabled = false;
    }
  });
}

if (settingsResetButton) {
  settingsResetButton.addEventListener("click", async () => {
    settingsError.hidden = true;
    settingsFeedback.hidden = true;
    try {
      const data = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          builtinSolverEnabled: null,
          flaresolverrUrl: null,
          flaresolverrTimeoutMs: null,
          turnstileSolverUrl: null,
          allowPaywallBypass: null,
          strictNameOnlySearch: null,
          sessionIdleMinutes: null,
          brokerThrottle: null,
          scheduler: null,
          emailTransport: null,
        }),
      });
      populateSettingsForm(data);
      await refreshSystemStatus({ probe: true });
      showToast("Settings reset to startup environment/defaults.");
    } catch (err) {
      settingsError.textContent = err.message;
      settingsError.hidden = false;
    }
  });
}

if (settingMailPreset) {
  settingMailPreset.addEventListener("change", () => {
    const preset = mailProviderPresets[settingMailPreset.value];
    if (preset && settingMailPreset.value !== "custom") {
      if (settingSmtpHost) settingSmtpHost.value = preset.smtpHost || "";
      if (settingSmtpPort) settingSmtpPort.value = String(preset.smtpPort || 465);
      if (settingSmtpSecurity) settingSmtpSecurity.value = preset.smtpSecurity || "tls";
      if (settingImapHost) settingImapHost.value = preset.imapHost || "";
      if (settingImapPort) settingImapPort.value = String(preset.imapPort || 993);
      if (settingMailAliasStrategy) settingMailAliasStrategy.value = preset.defaultAliasStrategy || "none";
      if (settingMailMaxPerDay) settingMailMaxPerDay.value = String(preset.recommendedMaxEmailsPerDay || 15);
    }
    if (emailTestFeedback) emailTestFeedback.hidden = true;
    updateEmailAliasControls();
  });
}

for (const el of [
  settingMailAliasStrategy,
  settingMailFrom,
  settingMailUsername,
  settingMailAliasPrefix,
  settingMailAliasDomain,
]) {
  if (!el) continue;
  el.addEventListener("input", updateEmailAliasControls);
  el.addEventListener("change", updateEmailAliasControls);
}

function setEmailTestFeedback(kind, message) {
  const targetEl = emailTestFeedback || settingsFeedback;
  if (!targetEl) return;
  targetEl.className = `callout ${kind === "ok" ? "callout-emerald" : kind === "pending" ? "callout-info" : "callout-danger"}`;
  targetEl.textContent = message;
  targetEl.hidden = false;
}

async function runEmailTransportTest(target, btnEl) {
  settingsError.hidden = true;
  settingsFeedback.hidden = true;
  btnEl.disabled = true;
  const orig = btnEl.textContent;
  btnEl.textContent = "Testing…";
  setEmailTestFeedback("pending", `Testing ${target.toUpperCase()} connection…`);
  try {
    const res = await api("/api/settings/test-email", {
      method: "POST",
      body: JSON.stringify({
        target,
        emailTransport: collectEmailTransportDraft() || undefined,
      }),
    });
    const detail = target === "smtp" ? res.smtp : res.imap;
    if (res.ok) {
      const sentFolderNote = detail?.sentFolder
        ? ` Sent letters will be saved in "${detail.sentFolder}".`
        : " No clear Sent folder was found, so sent letters will not be saved in this mailbox.";
      setEmailTestFeedback(
        "ok",
        `${target.toUpperCase()} verified (${detail?.host}:${detail?.port}${detail?.mailbox ? ` · ${detail.mailbox}` : ""}) — click Save Settings below to persist.${target === "imap" ? sentFolderNote : ""}`,
      );
    } else {
      setEmailTestFeedback(
        "error",
        `${target.toUpperCase()} test failed: ${detail?.error || "Connection failed."}`,
      );
    }
  } catch (err) {
    setEmailTestFeedback("error", `${target.toUpperCase()} test failed: ${err.message}`);
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = orig;
  }
}

if (testSmtpButton) {
  testSmtpButton.addEventListener("click", () => void runEmailTransportTest("smtp", testSmtpButton));
}
if (testImapButton) {
  testImapButton.addEventListener("click", () => void runEmailTransportTest("imap", testImapButton));
}

if (settingsForm) {
  settingsForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    settingsError.hidden = true;
    settingsFeedback.hidden = true;
    // Until the saved values arrive the form holds blanks and defaults, and saving would overwrite them.
    if (settingsForm.dataset.loaded !== "true") {
      settingsError.textContent = "Your settings haven't loaded yet. Wait a moment, or close Settings and open it again.";
      settingsError.hidden = false;
      return;
    }
    const timeoutSec = Number(settingFlaresolverrTimeout.value || 90);
    const idleMin = Number(settingIdleMinutes.value === "" ? 15 : settingIdleMinutes.value);
    const minDelaySec = Number(
      settingThrottleMinDelayS && settingThrottleMinDelayS.value !== ""
        ? settingThrottleMinDelayS.value
        : 10,
    );
    const jitterSec = Number(
      settingThrottleJitterS && settingThrottleJitterS.value !== ""
        ? settingThrottleJitterS.value
        : 8,
    );
    const cooldownMin = Number(
      settingThrottleCooldownMin && settingThrottleCooldownMin.value !== ""
        ? settingThrottleCooldownMin.value
        : 30,
    );
    const schedulerTickMinutes = Number(
      settingSchedulerInterval && settingSchedulerInterval.value !== ""
        ? settingSchedulerInterval.value
        : 360,
    );
    const schedulerRecheckDays = Number(
      settingSchedulerRecheckDays && settingSchedulerRecheckDays.value !== ""
        ? settingSchedulerRecheckDays.value
        : 100,
    );
    const emailTransport = collectEmailTransportDraft();
    try {
      const data = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          builtinSolverEnabled: settingBuiltinSolver ? settingBuiltinSolver.checked : true,
          flaresolverrUrl: settingFlaresolverrUrl.value.trim() || null,
          flaresolverrTimeoutMs: Math.round(timeoutSec * 1000),
          turnstileSolverUrl: settingTurnstileUrl.value.trim() || null,
          allowPaywallBypass: Boolean(settingPaywallBypass.checked),
          strictNameOnlySearch: Boolean(settingStrictNameOnly && settingStrictNameOnly.checked),
          sessionIdleMinutes: Math.round(idleMin),
          brokerThrottle: {
            minDelayMs: Math.round(minDelaySec * 1000),
            jitterMs: Math.round(jitterSec * 1000),
            cooldownMinutes: Math.round(cooldownMin),
          },
          scheduler: {
            enabled: Boolean(settingSchedulerEnabled && settingSchedulerEnabled.checked),
            keepRunningWhenLocked: Boolean(
              !settingSchedulerKeepLocked || settingSchedulerKeepLocked.checked,
            ),
            tickIntervalMinutes: Math.round(schedulerTickMinutes),
            recheckIntervalDays: Math.round(schedulerRecheckDays),
            syncImapReplies: Boolean(!settingSchedulerSyncImap || settingSchedulerSyncImap.checked),
          },
          ...(emailTransport !== null ? { emailTransport } : {}),
        }),
      });
      populateSettingsForm(data);
      await Promise.all([refreshSystemStatus({ probe: true }), refreshOverview()]);
      showToast("Encrypted settings saved.");
      closeSettingsModal();
    } catch (err) {
      settingsError.textContent = err.message;
      settingsError.hidden = false;
    }
  });
}

// ==================== ACCESSIBLE CSP-SAFE TOOLTIPS ====================
function initTooltips() {
  const tipEl = document.getElementById("global-tooltip");
  if (!tipEl) return;
  let activeTrigger = null;

  function showTooltip(trigger) {
    const text = trigger.getAttribute("data-tooltip");
    if (!text) return;
    activeTrigger = trigger;
    tipEl.textContent = text;
    tipEl.hidden = false;
    trigger.setAttribute("aria-describedby", "global-tooltip");

    const rect = trigger.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(12, Math.min(left, window.innerWidth - tipRect.width - 12));
    let top = rect.bottom + 8;
    if (top + tipRect.height > window.innerHeight - 12) {
      top = Math.max(12, rect.top - tipRect.height - 8);
    }
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }

  function hideTooltip() {
    if (activeTrigger) {
      activeTrigger.removeAttribute("aria-describedby");
      activeTrigger = null;
    }
    tipEl.hidden = true;
  }

  document.addEventListener("pointerenter", (ev) => {
    const trigger = ev.target instanceof Element ? ev.target.closest("[data-tooltip]") : null;
    if (trigger) showTooltip(trigger);
  }, true);

  document.addEventListener("pointerleave", (ev) => {
    const trigger = ev.target instanceof Element ? ev.target.closest("[data-tooltip]") : null;
    if (trigger && trigger === activeTrigger) hideTooltip();
  }, true);

  document.addEventListener("focusin", (ev) => {
    const trigger = ev.target instanceof Element ? ev.target.closest("[data-tooltip]") : null;
    if (trigger) showTooltip(trigger);
  });

  document.addEventListener("focusout", (ev) => {
    const trigger = ev.target instanceof Element ? ev.target.closest("[data-tooltip]") : null;
    if (trigger && trigger === activeTrigger) hideTooltip();
  });

  document.addEventListener("click", (ev) => {
    const trigger = ev.target instanceof Element ? ev.target.closest("[data-tooltip]") : null;
    if (trigger) {
      ev.preventDefault();
      ev.stopPropagation();
      if (activeTrigger === trigger && !tipEl.hidden) hideTooltip();
      else showTooltip(trigger);
      return;
    }
    if (!tipEl.hidden) hideTooltip();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (!tipEl.hidden) hideTooltip();
      else if (settingsModalBackdrop && !settingsModalBackdrop.hidden) closeSettingsModal();
    }
  });
}

// ==================== PRIVACY COMMAND DASHBOARD (SPEC 009) ====================
const overviewSubtitle = document.getElementById("overview-subtitle");
const overviewError = document.getElementById("overview-error");
const overviewEmpty = document.getElementById("overview-empty");
const overviewContent = document.getElementById("overview-content");
const overviewRunDueButton = document.getElementById("overview-run-due-button");
const overviewAddPersonButton = document.getElementById("overview-add-person-button");
const overviewEmptyAddBtn = document.getElementById("overview-empty-add-btn");
const overviewSettingsButton = document.getElementById("overview-settings-button");
const overviewGoHouseholdBtn = document.getElementById("overview-go-household-btn");
const overviewGoLogsBtn = document.getElementById("overview-go-logs-btn");
const overviewCoveragePct = document.getElementById("overview-coverage-pct");
const overviewPipelineCaption = document.getElementById("overview-pipeline-caption");
const pipeSegRemoved = document.getElementById("pipe-seg-removed");
const pipeSegProgress = document.getElementById("pipe-seg-progress");
const pipeSegAction = document.getElementById("pipe-seg-action");
const pipeSegUnchecked = document.getElementById("pipe-seg-unchecked");
const legendRemoved = document.getElementById("legend-removed");
const legendProgress = document.getElementById("legend-progress");
const legendAction = document.getElementById("legend-action");
const legendUnchecked = document.getElementById("legend-unchecked");
const ovKpiNeedsYou = document.getElementById("ov-kpi-needs-you");
const ovKpiNeedsYouSub = document.getElementById("ov-kpi-needs-you-sub");
const ovKpiOverdue = document.getElementById("ov-kpi-overdue");
const ovKpiOverdueSub = document.getElementById("ov-kpi-overdue-sub");
const ovKpiRemoved = document.getElementById("ov-kpi-removed");
const ovKpiRemovedSub = document.getElementById("ov-kpi-removed-sub");
const ovKpiInProgress = document.getElementById("ov-kpi-in-progress");
const ovKpiInProgressSub = document.getElementById("ov-kpi-in-progress-sub");
const ovKpiDue = document.getElementById("ov-kpi-due");
const ovKpiDueSub = document.getElementById("ov-kpi-due-sub");
const ovKpiScheduler = document.getElementById("ov-kpi-scheduler");
const ovKpiSchedulerSub = document.getElementById("ov-kpi-scheduler-sub");
const needsYouFilters = document.getElementById("needs-you-filters");
const needsYouEmpty = document.getElementById("needs-you-empty");
const needsYouList = document.getElementById("needs-you-list");
const overviewPeopleGrid = document.getElementById("overview-people-grid");
const overviewActivityEmpty = document.getElementById("overview-activity-empty");
const overviewActivityList = document.getElementById("overview-activity-list");

function setSegmentWidths(segEls, pipeline) {
  const total = pipeline?.totalTrackedPairs || 0;
  const pct = (n) => (total > 0 ? `${((n / total) * 100).toFixed(2)}%` : "0%");
  if (segEls.removed) segEls.removed.style.width = pct(pipeline?.removedOrClear || 0);
  if (segEls.progress) segEls.progress.style.width = pct(pipeline?.inProgress || 0);
  if (segEls.action) segEls.action.style.width = pct(pipeline?.needsAction || 0);
  if (segEls.unchecked) segEls.unchecked.style.width = pct(pipeline?.notCheckedOrDue || 0);
}

function severityBadgeClass(sev) {
  if (sev === "critical") return "badge badge-xs badge-danger";
  if (sev === "high") return "badge badge-xs badge-amber";
  if (sev === "medium") return "badge badge-xs badge-sky";
  return "badge badge-xs badge-muted";
}

function severityLabel(sev) {
  if (sev === "critical") return "URGENT";
  if (sev === "high") return "ACTION";
  if (sev === "medium") return "REVIEW";
  return "INFO";
}

async function handleNeedsYouAction(item) {
  if (!item) return;
  if (item.personId) {
    currentPersonId = item.personId;
    syncPersonSelectors();
  }
  if (item.actionKind === "open_ca_drop") {
    setActiveView("brokers");
    await refreshDashboard();
    const dropPanel = document.getElementById("ca-drop-panel");
    if (dropPanel && !dropPanel.hidden) {
      dropPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    return;
  }
  // Tier A broker -> jump to Brokers & Runs and open Review / Email modal directly
  setActiveView("brokers");
  const epoch = lockEpoch;
  await refreshDashboard();
  if (epoch !== lockEpoch) return;
  const hasTierARow = currentDashboardRows.some((r) => r.brokerId === item.brokerId);
  if (hasTierARow) {
    openReviewModal(item.brokerId);
    return;
  }
  // Tier B / custom broker -> jump to Broker Directory so user can open the registry email thread
  setActiveView("directory");
  if (directoryController) {
    await directoryController.refresh();
  }
}

const NO_MATCHING_REQUEST = "none";
const UNCLEAR_REPLY_MESSAGE =
  "A reply could be about more than one request. Choose the right one on the Dashboard.";

/** Lets the user say which request a reply is about. Nothing changes until they save. */
function buildReplyChoice(item) {
  const choices = Array.isArray(item.replyChoices) ? item.replyChoices : [];
  const select = document.createElement("select");
  select.className = "needs-you-reply-select";
  select.setAttribute("aria-label", "Which request is this reply about?");
  const addOption = (value, label) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  };
  addOption("", "Choose a request");
  choices.forEach((choice, index) => {
    const sentOn = String(choice.sentAt || "").slice(0, 10);
    addOption(String(index), `${choice.personName}, ${choice.brokerName} (sent ${sentOn})`);
  });
  addOption(NO_MATCHING_REQUEST, "None of these");

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary btn-sm";
  saveBtn.textContent = item.ctaLabel || "Save Answer";
  saveBtn.disabled = true;
  select.addEventListener("change", () => {
    saveBtn.disabled = select.value === "";
  });
  saveBtn.addEventListener("click", async () => {
    const answer = select.value;
    if (answer === "") return;
    saveBtn.disabled = true;
    select.disabled = true;
    try {
      await saveReplyAnswer(item.replyId, answer === NO_MATCHING_REQUEST ? null : choices[Number(answer)]);
      await refreshOverview();
    } catch (err) {
      showToast(err.message, "danger");
    } finally {
      select.disabled = false;
      saveBtn.disabled = select.value === "";
    }
  });
  return [select, saveBtn];
}

async function saveReplyAnswer(replyId, choice) {
  if (!choice) {
    await api(`/api/reply-reviews/${encodeURIComponent(replyId)}/dismiss`, { method: "POST" });
    showToast("Saved. No request was changed.");
    return;
  }
  const result = await api(
    `/api/people/${encodeURIComponent(choice.personId)}/brokers/${encodeURIComponent(choice.brokerId)}/email-sync`,
    { method: "POST", body: JSON.stringify({ assignReplyId: replyId }) },
  );
  // An older server ignores the choice and answers like an ordinary mailbox check.
  if (result.assignment !== "applied" && result.assignment !== "recorded") {
    throw new Error("Your answer was not saved. Reload this page and try again.");
  }
  const request = `${choice.personName}'s ${choice.brokerName} request`;
  showToast(
    result.assignment === "applied"
      ? `Reply added to ${request}.`
      : `Saved. ${request} already has a newer status, so it did not change.`,
  );
}

function renderNeedsYouList() {
  if (!needsYouList || !needsYouEmpty) return;
  const allItems = Array.isArray(cachedDashboard?.needsYou) ? cachedDashboard.needsYou : [];
  const filtered =
    activeNeedsFilter === "all"
      ? allItems
      : activeNeedsFilter === "match_review"
        ? allItems.filter(
            (i) => i.category === "match_review" || i.category === "manual_optout",
          )
        : allItems.filter((i) => i.category === activeNeedsFilter);

  needsYouList.replaceChildren();
  needsYouEmpty.hidden = filtered.length > 0;
  if (filtered.length === 0) return;

  for (const item of filtered) {
    const row = document.createElement("div");
    row.className = `needs-you-item needs-you-sev-${item.severity || "medium"}`;

    const main = document.createElement("div");
    main.className = "needs-you-main";

    const head = document.createElement("div");
    head.className = "needs-you-head";

    const sevPill = document.createElement("span");
    sevPill.className = severityBadgeClass(item.severity);
    sevPill.textContent = severityLabel(item.severity);
    head.appendChild(sevPill);

    const titleEl = document.createElement("span");
    titleEl.className = "needs-you-title";
    titleEl.textContent = item.title;
    head.appendChild(titleEl);

    // A name beside "Which request is this reply about?" would suggest an answer.
    if (item.actionKind !== "assign_reply") {
      const personPill = document.createElement("span");
      personPill.className = "badge badge-xs badge-muted";
      personPill.textContent = item.personName;
      head.appendChild(personPill);

      const brokerPill = document.createElement("span");
      brokerPill.className = "badge badge-xs badge-sky";
      brokerPill.textContent = item.brokerName;
      head.appendChild(brokerPill);
    }

    if (item.overdueDays) {
      const overduePill = document.createElement("span");
      overduePill.className = "badge badge-xs badge-danger";
      overduePill.textContent = `${item.overdueDays}d overdue`;
      head.appendChild(overduePill);
    }

    const detailEl = document.createElement("div");
    detailEl.className = "needs-you-detail";
    detailEl.textContent = item.detail;

    main.append(head, detailEl);

    const actions = document.createElement("div");
    actions.className = "needs-you-actions";
    if (item.actionKind === "assign_reply") {
      // One broker can send several unclear replies on one day, so show the exact time.
      if (item.occurredAt) {
        const sentEl = document.createElement("div");
        sentEl.className = "needs-you-detail";
        sentEl.textContent = `Reply sent: ${new Date(item.occurredAt).toLocaleString()}`;
        main.appendChild(sentEl);
      }
      row.classList.add("needs-you-reply");
      actions.append(...buildReplyChoice(item));
      row.append(main, actions);
      needsYouList.appendChild(row);
      continue;
    }
    const ctaBtn = document.createElement("button");
    ctaBtn.type = "button";
    ctaBtn.className =
      item.severity === "critical" || item.severity === "high"
        ? "btn btn-primary btn-sm"
        : "btn btn-secondary btn-sm";
    ctaBtn.textContent = item.ctaLabel || "Open";
    ctaBtn.addEventListener("click", () => {
      void handleNeedsYouAction(item);
    });
    actions.appendChild(ctaBtn);

    row.append(main, actions);
    needsYouList.appendChild(row);
  }
}

function renderOverview(data) {
  cachedDashboard = data;
  const totalNeeds = data?.totals?.needsYou || 0;
  const totalOverdue = data?.totals?.overdueDeadlines || 0;

  if (navCountNeedsYou) {
    navCountNeedsYou.textContent = String(totalNeeds);
    navCountNeedsYou.className =
      totalOverdue > 0
        ? "nav-badge nav-badge-danger"
        : totalNeeds > 0
          ? "nav-badge nav-badge-alert"
          : "nav-badge";
  }

  const isEmpty = !data || data.peopleCount === 0;
  if (overviewEmpty) overviewEmpty.hidden = !isEmpty;
  if (overviewContent) overviewContent.hidden = isEmpty;

  if (overviewSubtitle) {
    if (isEmpty) {
      overviewSubtitle.textContent =
        "Add your first household member to start tracking data-broker exposure and removals.";
    } else if (totalNeeds > 0) {
      overviewSubtitle.textContent = `${totalNeeds} ${totalNeeds === 1 ? "item needs" : "items need"} your attention across ${data.peopleCount} household ${data.peopleCount === 1 ? "member" : "members"}.`;
    } else {
      overviewSubtitle.textContent = `All caught up across ${data.peopleCount} household ${data.peopleCount === 1 ? "member" : "members"} · ${data.pipeline.resolvedPct}% confirmed clear.`;
    }
  }
  if (isEmpty) return;

  const pipe = data.pipeline;
  if (overviewCoveragePct) overviewCoveragePct.textContent = `${pipe.coveragePct}%`;
  if (overviewPipelineCaption) {
    overviewPipelineCaption.textContent = `${pipe.removedOrClear} clear or removed · ${pipe.inProgress} awaiting broker · ${pipe.needsAction} need action · ${pipe.notCheckedOrDue} unchecked (${pipe.totalTrackedPairs} total member–broker pairs)`;
  }
  setSegmentWidths(
    {
      removed: pipeSegRemoved,
      progress: pipeSegProgress,
      action: pipeSegAction,
      unchecked: pipeSegUnchecked,
    },
    pipe,
  );
  if (legendRemoved) legendRemoved.textContent = `${pipe.removedOrClear} Confirmed Removed / Clear`;
  if (legendProgress) legendProgress.textContent = `${pipe.inProgress} Awaiting Broker`;
  if (legendAction) legendAction.textContent = `${pipe.needsAction} Needs Action`;
  if (legendUnchecked) legendUnchecked.textContent = `${pipe.notCheckedOrDue} Not Checked Yet`;

  if (ovKpiNeedsYou) ovKpiNeedsYou.textContent = String(totalNeeds);
  if (ovKpiNeedsYouSub) {
    ovKpiNeedsYouSub.textContent =
      totalNeeds === 0
        ? "Nothing waiting on you"
        : `${data.needsYouBySeverity.critical || 0} urgent · ${data.needsYouBySeverity.high || 0} high priority`;
  }
  if (ovKpiOverdue) ovKpiOverdue.textContent = String(totalOverdue);
  if (ovKpiOverdueSub) {
    ovKpiOverdueSub.textContent =
      totalOverdue > 0 ? "Past statutory response deadline" : "All active emails on schedule";
  }
  if (ovKpiRemoved) ovKpiRemoved.textContent = String(data.totals.confirmedRemoved);
  if (ovKpiRemovedSub) ovKpiRemovedSub.textContent = `${pipe.resolvedPct}% of tracked broker pairs`;
  if (ovKpiInProgress) ovKpiInProgress.textContent = String(data.totals.inProgress);
  if (ovKpiInProgressSub) {
    ovKpiInProgressSub.textContent = `${data.totals.activeEmailRequests} active email requests`;
  }
  if (ovKpiDue) ovKpiDue.textContent = String(data.totals.dueChecks);
  if (ovKpiDueSub) {
    ovKpiDueSub.textContent =
      data.totals.dueChecks > 0 ? "Click Run Due Checks Now" : "All active brokers recently checked";
  }

  const sched = data.scheduler || {};
  if (ovKpiScheduler) {
    ovKpiScheduler.textContent = sched.running
      ? "Scanning…"
      : sched.enabled
        ? sched.keepRunningWhenLocked
          ? "Active (Unattended)"
          : "Active (Unlocked Only)"
        : "Off";
  }
  if (ovKpiSchedulerSub) {
    if (sched.enabled && sched.nextTickAt) {
      ovKpiSchedulerSub.textContent = `Next: ${new Date(sched.nextTickAt).toLocaleString()}${sched.keepRunningWhenLocked ? " · runs across UI auto-lock" : ""}`;
    } else if (sched.enabled) {
      ovKpiSchedulerSub.textContent = `Every ${sched.tickIntervalMinutes} min`;
    } else {
      ovKpiSchedulerSub.textContent = "Enable automatic re-scans in Settings";
    }
  }

  renderNeedsYouList();

  if (overviewPeopleGrid) {
    overviewPeopleGrid.replaceChildren();
    for (const p of data.people || []) {
      const card = document.createElement("div");
      card.className = "overview-person-card";

      const top = document.createElement("div");
      top.className = "overview-person-top";

      const leftGroup = document.createElement("div");
      leftGroup.className = "needs-you-head";
      const nameEl = document.createElement("span");
      nameEl.className = "overview-person-name";
      nameEl.textContent = p.personName;
      leftGroup.appendChild(nameEl);

      const jurBadge = document.createElement("span");
      jurBadge.className = "badge badge-xs badge-muted";
      jurBadge.textContent = p.jurisdictionName;
      leftGroup.appendChild(jurBadge);

      if (p.formerNamesCount > 0) {
        const fnBadge = document.createElement("span");
        fnBadge.className = "badge badge-xs badge-sky";
        fnBadge.textContent = `+${p.formerNamesCount} former ${p.formerNamesCount === 1 ? "name" : "names"}`;
        leftGroup.appendChild(fnBadge);
      }

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-secondary btn-xs";
      openBtn.textContent = "Open Brokers →";
      openBtn.addEventListener("click", async () => {
        currentPersonId = p.personId;
        syncPersonSelectors();
        setActiveView("brokers");
        await refreshDashboard();
      });

      top.append(leftGroup, openBtn);

      const miniBar = document.createElement("div");
      miniBar.className = "mini-pipeline-bar";
      const segR = document.createElement("span");
      segR.className = "pipeline-seg pipeline-seg-removed";
      const segP = document.createElement("span");
      segP.className = "pipeline-seg pipeline-seg-progress";
      const segA = document.createElement("span");
      segA.className = "pipeline-seg pipeline-seg-action";
      const segU = document.createElement("span");
      segU.className = "pipeline-seg pipeline-seg-unchecked";
      setSegmentWidths({ removed: segR, progress: segP, action: segA, unchecked: segU }, p.pipeline);
      miniBar.append(segR, segP, segA, segU);

      const meta = document.createElement("div");
      meta.className = "overview-person-meta";
      const parts = [
        `${p.pipeline.removedOrClear} clear`,
        `${p.pipeline.inProgress} waiting`,
        `${p.needsYouCount} action needed`,
        `${p.dueChecksCount} due`,
      ];
      if (p.overdueEmailRequests > 0) parts.push(`${p.overdueEmailRequests} overdue`);
      for (const txt of parts) {
        const sp = document.createElement("span");
        sp.textContent = txt;
        meta.appendChild(sp);
      }

      card.append(top, miniBar, meta);
      overviewPeopleGrid.appendChild(card);
    }
  }

  if (overviewActivityList && overviewActivityEmpty) {
    const activity = Array.isArray(data.recentActivity) ? data.recentActivity : [];
    overviewActivityList.replaceChildren();
    overviewActivityEmpty.hidden = activity.length > 0;
    for (const act of activity.slice(0, 8)) {
      const row = document.createElement("div");
      row.className = "activity-row";

      const main = document.createElement("div");
      main.className = "activity-main";
      const title = document.createElement("span");
      title.className = "activity-title";
      title.textContent = `${act.personName} · ${act.brokerName}`;
      const ts = document.createElement("span");
      ts.className = "activity-time";
      ts.textContent = `${new Date(act.timestamp).toLocaleString()}${act.dryRun ? " · search-only" : ""}`;
      main.append(title, ts);

      const statusBadge = document.createElement("span");
      statusBadge.className =
        act.status === "no_match_found" || act.status === "submitted"
          ? "badge badge-xs badge-emerald"
          : act.status === "matched" || act.status === "requires_manual_verification"
            ? "badge badge-xs badge-amber"
            : "badge badge-xs badge-muted";
      statusBadge.textContent = String(act.status || "checked").replace(/_/g, " ");

      row.append(main, statusBadge);
      overviewActivityList.appendChild(row);
    }
  }
}

async function refreshOverview() {
  if (!overviewScreen) return;
  if (overviewError) overviewError.hidden = true;
  try {
    const data = await api("/api/dashboard");
    renderOverview(data);
    if (consumerUxController) {
      await consumerUxController.refreshOverviewWidgets();
    }
  } catch (err) {
    if (overviewError) {
      overviewError.textContent = err.message || "Failed to load privacy dashboard.";
      overviewError.hidden = false;
    }
  }
}

if (needsYouFilters) {
  for (const btn of needsYouFilters.querySelectorAll("[data-needs-filter]")) {
    btn.addEventListener("click", () => {
      activeNeedsFilter = btn.dataset.needsFilter || "all";
      for (const b of needsYouFilters.querySelectorAll("[data-needs-filter]")) {
        const selected = b.dataset.needsFilter === activeNeedsFilter;
        b.className = selected ? "btn btn-xs btn-primary" : "btn btn-xs btn-secondary";
      }
      renderNeedsYouList();
    });
  }
}

if (overviewRunDueButton) {
  overviewRunDueButton.addEventListener("click", async () => {
    overviewRunDueButton.disabled = true;
    try {
      await api("/api/scheduler/run-now", { method: "POST", body: JSON.stringify({}) });
      showToast("Started a search-only background check pass for due brokers.");
      await Promise.all([refreshOverview(), refreshSystemStatus({ probe: false })]);
      scheduleSchedulerStatusPoll();
    } catch (err) {
      showToast(err.message || "Could not start due checks.", "danger");
    } finally {
      overviewRunDueButton.disabled = false;
    }
  });
}

if (overviewAddPersonButton) {
  overviewAddPersonButton.addEventListener("click", () => openPersonEditor(null));
}
if (overviewEmptyAddBtn) {
  overviewEmptyAddBtn.addEventListener("click", () => openPersonEditor(null));
}
if (overviewSettingsButton) {
  overviewSettingsButton.addEventListener("click", () => {
    void openSettingsModal();
  });
}
if (overviewGoHouseholdBtn) {
  overviewGoHouseholdBtn.addEventListener("click", async () => {
    setActiveView("household");
    await refreshHousehold();
  });
}
if (overviewGoLogsBtn) {
  overviewGoLogsBtn.addEventListener("click", async () => {
    if (!currentPersonId && cachedPeople.length > 0) currentPersonId = cachedPeople[0].id;
    setActiveView("logs");
    syncPersonSelectors();
    await refreshLogs();
  });
}

// ==================== SPEC 022: DURABLE JOB QUEUE MODAL ====================
const openQueueModalBtn = document.getElementById("open-queue-modal-btn");
const queueCountBadge = document.getElementById("queue-count-badge");
const engineQueueModalBackdrop = document.getElementById("engine-queue-modal-backdrop");
const engineQueueModalClose = document.getElementById("engine-queue-modal-close");
const engineQueueModalDone = document.getElementById("engine-queue-modal-done");
const engineQueueRefreshBtn = document.getElementById("engine-queue-refresh-btn");
const engineQueueApproveAllBtn = document.getElementById("engine-queue-approve-all-btn");
const engineQueueAutoprotectBtn = document.getElementById("engine-queue-autoprotect-btn");
const engineQueueSlaSweepBtn = document.getElementById("engine-queue-sla-sweep-btn");
const engineQueueStats = document.getElementById("engine-queue-stats");
const engineQueueList = document.getElementById("engine-queue-list");

async function refreshEngineQueue(renderModal = false) {
  try {
    const data = await api("/api/engine/queue");
    const stats = (data && data.stats) || {
      queued: 0,
      running: 0,
      awaitingApproval: 0,
      failed: 0,
      completed24h: 0,
    };
    const jobs = Array.isArray(data && data.jobs) ? data.jobs : [];
    const activeCount = (stats.queued || 0) + (stats.running || 0) + (stats.awaitingApproval || 0);
    if (queueCountBadge) {
      queueCountBadge.textContent = String(activeCount);
      queueCountBadge.hidden = activeCount === 0 && (stats.failed || 0) === 0;
      queueCountBadge.className =
        stats.failed > 0 ? "badge badge-danger" : activeCount > 0 ? "badge badge-sky" : "badge badge-muted";
    }
    if (!renderModal || !engineQueueStats || !engineQueueList) return;

    engineQueueStats.replaceChildren();
    const statItems = [
      ["Queued", stats.queued || 0, "badge-sky"],
      ["Running", stats.running || 0, "badge-emerald"],
      ["Awaiting Approval", stats.awaitingApproval || 0, "badge-amber"],
      ["Failed", stats.failed || 0, stats.failed > 0 ? "badge-danger" : "badge-muted"],
      ["Done (24h)", stats.completed24h || 0, "badge-muted"],
    ];
    for (const [label, value, cls] of statItems) {
      const chip = document.createElement("span");
      chip.className = `badge ${cls}`;
      chip.textContent = `${label}: ${value}`;
      engineQueueStats.appendChild(chip);
    }

    if (engineQueueApproveAllBtn) {
      engineQueueApproveAllBtn.hidden = !(stats.awaitingApproval > 0);
    }

    engineQueueList.replaceChildren();
    if (jobs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "callout callout-info";
      empty.textContent =
        "No jobs in the durable SQLite queue yet. Scheduled checks, automated opt-outs, and SLA follow-ups appear here.";
      engineQueueList.appendChild(empty);
      return;
    }

    for (const job of jobs) {
      const row = document.createElement("div");
      row.className = "broker-row";
      row.style.gridTemplateColumns = "1.4fr 1fr auto";
      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "broker-name";
      title.textContent = `${job.brokerId} · ${job.jobType.replace(/_/g, " ")}`;
      const meta = document.createElement("div");
      meta.className = "field-hint";
      const runAt = job.runAfter ? new Date(job.runAfter).toLocaleString() : "";
      const errTxt = job.lastErrorCode ? ` · ${job.lastErrorCode}` : "";
      meta.textContent = `Attempts ${job.attempts}/${job.maxAttempts} · Next ${runAt}${errTxt}`;
      info.append(title, meta);

      const statusWrap = document.createElement("div");
      const statusBadge = document.createElement("span");
      statusBadge.className =
        job.status === "failed"
          ? "badge badge-danger"
          : job.status === "completed"
            ? "badge badge-emerald"
            : job.status === "awaiting_approval"
              ? "badge badge-amber"
              : "badge badge-sky";
      statusBadge.textContent = job.status.replace(/_/g, " ");
      statusWrap.appendChild(statusBadge);

      const actions = document.createElement("div");
      actions.className = "chip-wrap";
      if (job.status === "awaiting_approval") {
        const approveBtn = document.createElement("button");
        approveBtn.type = "button";
        approveBtn.className = "btn btn-primary btn-sm";
        approveBtn.textContent = "Approve";
        approveBtn.addEventListener("click", async () => {
          await api(`/api/engine/jobs/${encodeURIComponent(job.id)}/approve`, { method: "POST" });
          await refreshEngineQueue(true);
        });
        actions.appendChild(approveBtn);
      }
      // A job whose letter the user already dealt with must not send it again.
      if ((job.status === "failed" || job.status === "cancelled") && job.lastErrorCode !== "SEND_SUPERSEDED") {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn btn-secondary btn-sm";
        retryBtn.textContent = "Retry";
        retryBtn.addEventListener("click", async () => {
          await api(`/api/engine/jobs/${encodeURIComponent(job.id)}/retry`, { method: "POST" });
          await refreshEngineQueue(true);
        });
        actions.appendChild(retryBtn);
      }
      if (job.status === "queued" || job.status === "awaiting_approval" || job.status === "failed") {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-ghost btn-sm";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", async () => {
          await api(`/api/engine/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" });
          await refreshEngineQueue(true);
        });
        actions.appendChild(cancelBtn);
      }

      row.append(info, statusWrap, actions);
      engineQueueList.appendChild(row);
    }
  } catch {
    if (queueCountBadge) queueCountBadge.hidden = true;
  }
}

function closeEngineQueueModal() {
  if (engineQueueModalBackdrop) engineQueueModalBackdrop.hidden = true;
}

if (openQueueModalBtn) {
  openQueueModalBtn.addEventListener("click", async () => {
    if (engineQueueModalBackdrop) engineQueueModalBackdrop.hidden = false;
    await refreshEngineQueue(true);
  });
}
if (engineQueueModalClose) engineQueueModalClose.addEventListener("click", closeEngineQueueModal);
if (engineQueueModalDone) engineQueueModalDone.addEventListener("click", closeEngineQueueModal);
if (engineQueueRefreshBtn) {
  engineQueueRefreshBtn.addEventListener("click", () => void refreshEngineQueue(true));
}
if (engineQueueApproveAllBtn) {
  engineQueueApproveAllBtn.addEventListener("click", async () => {
    await api("/api/engine/jobs/approve-all", { method: "POST", body: JSON.stringify({}) });
    showToast("Approved all pending jobs.", "info");
    await refreshEngineQueue(true);
  });
}
if (engineQueueAutoprotectBtn) {
  engineQueueAutoprotectBtn.addEventListener("click", async () => {
    if (!currentPersonId) {
      showToast("Select a person first before running Auto-Protect.", "error");
      return;
    }
    const res = await api(`/api/people/${encodeURIComponent(currentPersonId)}/pipeline/run`, {
      method: "POST",
      body: JSON.stringify({ mode: "review_before_send" }),
    });
    const total = (res.queuedSearchesCount || 0) + (res.queuedRemovalsCount || 0) + (res.slaJobsEnqueuedCount || 0);
    showToast(`Auto-Protect queued ${total} durable job(s) (review-before-send safety gate enabled).`, "info");
    await refreshEngineQueue(true);
  });
}
if (engineQueueSlaSweepBtn) {
  engineQueueSlaSweepBtn.addEventListener("click", async () => {
    const res = await api("/api/engine/sla/sweep", {
      method: "POST",
      body: JSON.stringify({ approvalPolicy: "require_approval" }),
    });
    const count = Array.isArray(res.enqueued) ? res.enqueued.length : 0;
    showToast(`SLA sweep evaluated — ${count} follow-up/verification job(s) queued.`, "info");
    await refreshEngineQueue(true);
  });
}
if (engineQueueModalBackdrop) {
  engineQueueModalBackdrop.addEventListener("click", (e) => {
    if (e.target === engineQueueModalBackdrop) closeEngineQueueModal();
  });
}

// ==================== BOOT ====================
directoryController = initDirectoryView({
  api,
  showToast,
  getPeople: () => cachedPeople,
  getCurrentPersonId: () => currentPersonId,
  setCurrentPersonId: (id) => {
    currentPersonId = id;
    syncPersonSelectors();
  },
  openTierABrokersView: async () => {
    if (!currentPersonId && cachedPeople.length > 0) {
      currentPersonId = cachedPeople[0].id;
    }
    setActiveView("brokers");
    await refreshDashboard();
  },
  onNavBadgeUpdate: (total) => {
    if (navCountDirectory) navCountDirectory.textContent = String(total);
  },
});

consumerUxController = initConsumerUx({
  api,
  showToast,
  setActiveView: (viewName) => {
    setActiveView(viewName);
    if (viewName === "household") void refreshHousehold();
    else if (viewName === "brokers") {
      if (!currentPersonId && cachedPeople.length > 0) currentPersonId = cachedPeople[0].id;
      void refreshDashboard();
    } else if (viewName === "privacy-shield") {
      if (consumerUxController) void consumerUxController.loadPrivacyShield();
    } else if (viewName === "overview") {
      void refreshOverview();
    }
  },
  openSettingsModal: () => void openSettingsModal(),
  getPeople: () => cachedPeople,
  onVaultRestored: async () => {
    await refreshHousehold();
    await refreshOverview();
    if (consumerUxController) await consumerUxController.loadPrivacyShield();
  },
});
hydrateIcons();
initTooltips();
applyTheme(getTheme());
refreshUnlockStatus();

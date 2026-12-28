// Two-Tier Broker Directory UI module (Spec 005).
// SECURITY: Zero innerHTML — every dynamic value uses textContent / replaceChildren(),
// and every external link is validated against strict https:// URL parsing.

const PAGE_SIZE = 50;

function el(id) {
  return document.getElementById(id);
}

function safeHttpsHref(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function makeBadge(text, variant = "muted", title = "") {
  const span = document.createElement("span");
  span.className = `badge badge-${variant}`;
  span.textContent = text;
  if (title) span.title = title;
  return span;
}

function makeExternalLink(label, url) {
  const safe = safeHttpsHref(url);
  if (!safe) return null;
  const a = document.createElement("a");
  a.className = "dir-link";
  a.href = safe;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = label;
  return a;
}

function formatMetricsBadge(metrics) {
  if (!metrics || typeof metrics !== "object") return null;
  const parts = [];
  if (typeof metrics.meanDays === "number") {
    parts.push(`Avg ${Math.round(metrics.meanDays)}d`);
  }
  if (typeof metrics.received === "number" && metrics.received > 0) {
    const complied = (metrics.compliedWhole || 0) + (metrics.compliedPart || 0);
    const pct = Math.min(100, Math.round((complied / metrics.received) * 100));
    parts.push(`${pct}% complied (${metrics.received.toLocaleString()} reqs)`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatEmailState(req) {
  if (!req || !req.state) return null;
  const labels = {
    sent: ["Email sent", "sky"],
    acknowledged: ["Acknowledged", "sky"],
    confirm_link_needed: ["Needs confirm link", "amber"],
    id_demanded: ["ID demanded", "amber"],
    refusal_sent: ["Refusal sent", "sky"],
    overdue: ["Overdue", "danger"],
    escalated: ["Escalated", "amber"],
    done_claimed: ["Removed (claimed)", "emerald"],
    no_record: ["No record", "emerald"],
    portal_redirected: ["Portal redirected", "amber"],
    refused: ["Refused", "danger"],
    unclear: ["Reply unclear", "amber"],
  };
  return labels[req.state] || [req.state, "muted"];
}

export function initDirectoryView(deps) {
  const {
    api,
    showToast,
    getPeople,
    getCurrentPersonId,
    setCurrentPersonId,
    openTierABrokersView,
    onNavBadgeUpdate,
  } = deps;

  const state = {
    tier: "all",
    registry: "all",
    priority: "all",
    family: "",
    query: "",
    filters: new Set(),
    offset: 0,
    totalMatched: 0,
    items: [],
    facets: null,
    jurisdictionsLoaded: false,
    jurisdictions: [],
    activeEmailBroker: null,
    activeDraftResponse: null,
    selectedCsvText: "",
    selectedCsvName: "",
    loadEpoch: 0,
    // Goes up only when the vault locks. loadEpoch also changes on every list reload.
    resetEpoch: 0,
  };

  let searchTimer = null;

  const personSelect = el("dir-person-select");
  const searchInput = el("dir-search-input");
  const metaLabel = el("dir-meta-label");
  const summaryLabel = el("dir-summary-label");
  const pageLabel = el("dir-page-label");
  const prevBtn = el("dir-prev-btn");
  const nextBtn = el("dir-next-btn");
  const listEl = el("dir-list");
  const emptyEl = el("dir-empty");
  const errorEl = el("dir-error");
  const dropLink = el("dir-drop-link");

  // Custom broker modal
  const customBackdrop = el("custom-broker-modal-backdrop");
  const customTitle = el("custom-broker-modal-title");
  const customForm = el("custom-broker-form");
  const customIdInput = el("custom-broker-id-input");
  const customNameInput = el("custom-broker-name-input");
  const customLegalInput = el("custom-broker-legal-input");
  const customWebsiteInput = el("custom-broker-website-input");
  const customPrivacyInput = el("custom-broker-privacy-input");
  const customEmailInput = el("custom-broker-email-input");
  const customNotesInput = el("custom-broker-notes-input");
  const customErrorEl = el("custom-broker-error");
  const customSaveBtn = el("custom-broker-save");

  // Registry email modal
  const emailBackdrop = el("registry-email-modal-backdrop");
  const emailTitle = el("registry-email-title");
  const emailSubtitle = el("registry-email-subtitle");
  const emailAckInput = el("registry-email-ack-input");
  const emailJurisdictionSelect = el("registry-email-jurisdiction");
  const emailKindSelect = el("registry-email-kind");
  const emailGenerateBtn = el("registry-email-generate-btn");
  const emailStatusPill = el("registry-email-status-pill");
  const emailErrorEl = el("registry-email-error");
  const emailSendWarningEl = el("registry-email-send-warning");
  const emailPreviewWrap = el("registry-email-preview-wrap");
  const emailMetaChips = el("registry-email-meta-chips");
  const emailSubjectInput = el("registry-email-subject");
  const emailBodyTextarea = el("registry-email-body");
  const emailCopyBtn = el("registry-email-copy-btn");
  const emailMailtoLink = el("registry-email-mailto-link");
  const emailSendSmtpBtn = el("registry-email-send-smtp-btn");
  const emailMarkSentBtn = el("registry-email-mark-sent-btn");
  const emailSyncImapBtn = el("registry-email-sync-imap-btn");

  // CSV Import modal
  const importBackdrop = el("import-cppa-modal-backdrop");
  const importFileInput = el("import-cppa-file-input");
  const importSubmitBtn = el("import-cppa-submit-btn");
  const importResetBtn = el("import-cppa-reset-btn");
  const importErrorEl = el("import-cppa-error");
  const importSuccessEl = el("import-cppa-success");

  function syncPersonSelector() {
    if (!personSelect) return;
    const people = getPeople();
    const activeId = getCurrentPersonId();
    personSelect.replaceChildren();
    if (people.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No household members yet";
      personSelect.appendChild(opt);
      personSelect.disabled = true;
      return;
    }
    personSelect.disabled = false;
    for (const p of people) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${p.firstName} ${p.lastName}`;
      if (p.id === activeId) opt.selected = true;
      personSelect.appendChild(opt);
    }
  }

  function updateCounts(facets, catalogMeta) {
    if (!facets) return;
    el("dir-count-all").textContent = String(facets.totalAll);
    el("dir-count-tier-a").textContent = String(facets.tierA);
    el("dir-count-tier-b").textContent = String(facets.tierB);
    el("dir-count-custom").textContent = String(facets.custom);
    if (typeof onNavBadgeUpdate === "function") {
      onNavBadgeUpdate(facets.totalAll);
    }
    if (catalogMeta) {
      const sourceLabel = catalogMeta.isLocalOverride
        ? `Local CSV override (${catalogMeta.lastModified})`
        : catalogMeta.source === "abrogare-multi-state-registry-catalog"
          ? `Multi-state snapshot (${catalogMeta.lastModified} · CA ${facets.ca} · TX ${facets.tx} · OR ${facets.or})`
          : `CalPrivacy snapshot (${catalogMeta.lastModified})`;
      metaLabel.textContent = `${sourceLabel} · ${facets.emailable} emailable · ${facets.excluded} excluded`;
      const safeDrop = safeHttpsHref(catalogMeta.californiaDropUrl);
      if (safeDrop && dropLink) dropLink.href = safeDrop;
    }
  }

  async function ensureJurisdictions() {
    if (state.jurisdictionsLoaded) return;
    try {
      const data = await api("/api/jurisdictions");
      state.jurisdictions = Array.isArray(data.jurisdictions) ? data.jurisdictions : [];
      state.jurisdictionsLoaded = true;
      emailJurisdictionSelect.replaceChildren();
      const autoOpt = document.createElement("option");
      autoOpt.value = "";
      autoOpt.textContent = "Auto-detect from person's address";
      emailJurisdictionSelect.appendChild(autoOpt);
      for (const j of state.jurisdictions) {
        const opt = document.createElement("option");
        opt.value = j.id;
        const baseLabel = `${j.label} (${j.statuteName})`;
        if (j.inForce === false && j.effectiveDate) {
          opt.disabled = true;
          opt.textContent = `${baseLabel} — Effective ${j.effectiveDate}, not yet in force`;
        } else {
          opt.textContent = baseLabel;
        }
        emailJurisdictionSelect.appendChild(opt);
      }
    } catch {
      // Non-fatal; auto-detect still works server-side.
    }
  }

  function buildDirectoryUrl() {
    const params = new URLSearchParams();
    params.set("tier", state.tier);
    if (state.registry && state.registry !== "all") params.set("registry", state.registry);
    if (state.priority && state.priority !== "all") params.set("priority", state.priority);
    if (state.family) params.set("family", state.family);
    params.set("limit", String(PAGE_SIZE));
    params.set("offset", String(state.offset));
    if (state.query.trim()) params.set("q", state.query.trim());
    const personId = getCurrentPersonId();
    if (personId) params.set("personId", personId);
    for (const f of state.filters) {
      params.set(f, "1");
    }
    return `/api/brokers/directory?${params.toString()}`;
  }

  async function loadDirectory() {
    const epoch = ++state.loadEpoch;
    errorEl.hidden = true;
    syncPersonSelector();
    try {
      const data = await api(buildDirectoryUrl());
      if (epoch !== state.loadEpoch) return;
      state.items = Array.isArray(data.items) ? data.items : [];
      state.totalMatched = Number(data.totalMatched) || 0;
      state.facets = data.facets || null;
      updateCounts(data.facets, data.catalogMeta);
      renderList();
    } catch (err) {
      if (epoch !== state.loadEpoch) return;
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      errorEl.hidden = false;
      listEl.replaceChildren();
    }
  }

  function renderBrokerCard(item) {
    const card = document.createElement("article");
    card.className = "dir-card";
    if (item.excluded) card.classList.add("dir-card-excluded");

    const main = document.createElement("div");
    main.className = "dir-card-main";

    const titleRow = document.createElement("div");
    titleRow.className = "dir-card-title-row";

    const nameEl = document.createElement("h3");
    nameEl.className = "dir-card-name";
    nameEl.textContent = item.name;
    titleRow.appendChild(nameEl);

    if (item.tier === "tier_a") {
      titleRow.appendChild(makeBadge("Tier A · Live Search", "emerald"));
    } else if (item.tier === "custom") {
      titleRow.appendChild(makeBadge("Custom Broker", "sky"));
    } else {
      const states = Array.isArray(item.registries) && item.registries.length > 0
        ? item.registries
        : ["ca"];
      for (const st of states) {
        const regId = item.registryIds?.[st] || (st === "ca" ? item.cppaBrokerId : "");
        const label = st.toUpperCase();
        titleRow.appendChild(
          makeBadge(regId ? `${label} #${regId}` : `${label} Registry`, st === "ca" ? "muted" : "sky"),
        );
      }
    }

    if (item.priorityTier === "critical") {
      titleRow.appendChild(makeBadge("Critical Priority", "danger"));
    } else if (item.priorityTier === "high") {
      titleRow.appendChild(makeBadge("High Priority", "amber"));
    }

    if (item.excluded) {
      titleRow.appendChild(
        makeBadge("Excluded", "danger", item.exclusion?.reason || "Excluded by household"),
      );
    } else if (item.skipRecommendation === "tier_a_covered") {
      titleRow.appendChild(
        makeBadge(
          `Covered by Tier A (${item.tierAAdapterIds.join(", ")})`,
          "emerald",
          item.skipReason || "",
        ),
      );
    } else if (item.skipRecommendation === "asks_too_much") {
      titleRow.appendChild(makeBadge("Asks Too Much", "amber", item.skipReason || ""));
    } else if (item.skipRecommendation === "regulated_exempt") {
      titleRow.appendChild(makeBadge("Regulated / Exempt", "amber", item.skipReason || ""));
    }

    const emailPill = formatEmailState(item.emailRequest);
    if (emailPill) {
      titleRow.appendChild(makeBadge(emailPill[0], emailPill[1]));
    }

    main.appendChild(titleRow);

    if (Array.isArray(item.dba) && item.dba.length > 0) {
      const dbaEl = document.createElement("div");
      dbaEl.className = "dir-card-sub";
      dbaEl.textContent = `DBA: ${item.dba.slice(0, 6).join(", ")}${item.dba.length > 6 ? ` (+${item.dba.length - 6} more)` : ""}`;
      main.appendChild(dbaEl);
    }

    const contactRow = document.createElement("div");
    contactRow.className = "dir-card-links";
    if (item.complianceEmail) {
      const emailSpan = document.createElement("span");
      emailSpan.className = "dir-email-chip";
      emailSpan.textContent = item.complianceEmail;
      contactRow.appendChild(emailSpan);
    } else if (item.tier === "tier_b") {
      const portalNote = document.createElement("span");
      portalNote.className = "field-hint";
      portalNote.textContent =
        item.contactKind === "directory_only"
          ? "Statutory directory listing (no public portal or role email filed)"
          : "Privacy portal only (individual contact omitted)";
      contactRow.appendChild(portalNote);
    }

    const privacyLink = makeExternalLink("Privacy / Opt-Out ↗", item.privacyUrl);
    if (privacyLink) contactRow.appendChild(privacyLink);
    if (Array.isArray(item.websites) && item.websites[0] && item.websites[0] !== item.privacyUrl) {
      const siteLink = makeExternalLink("Website ↗", item.websites[0]);
      if (siteLink) contactRow.appendChild(siteLink);
    }
    main.appendChild(contactRow);

    // Disclosure & metrics chips
    const tagRow = document.createElement("div");
    tagRow.className = "dir-tags";
    const d = item.disclosures;
    if (d) {
      if (d.sharedGenAiDeveloper) tagRow.appendChild(makeBadge("Sells to GenAI", "amber"));
      if (d.preciseGeolocation) tagRow.appendChild(makeBadge("Precise Geolocation", "amber"));
      if (d.sharedLawEnforcementNoSubpoena) {
        tagRow.appendChild(makeBadge("Law Enforcement (No Subpoena)", "danger"));
      }
      if (d.biometrics) tagRow.appendChild(makeBadge("Biometrics", "danger"));
      if (d.govIds) tagRow.appendChild(makeBadge("Gov IDs", "amber"));
      if (d.accountLogins) tagRow.appendChild(makeBadge("Account Logins", "danger"));
      if (d.minors) tagRow.appendChild(makeBadge("Minors Data", "danger"));
    }
    if (item.txDisclosures) {
      if (item.txDisclosures.securityBreaches > 0) {
        tagRow.appendChild(
          makeBadge(
            `TX Security Breach (${item.txDisclosures.securityBreaches})`,
            "danger",
            "Self-reported security breach under Texas Bus. & Com. Code Ch. 510",
          ),
        );
      }
      if (item.txDisclosures.dataOfKnownChild && !d?.minors) {
        tagRow.appendChild(makeBadge("Known Child Data (TX)", "danger"));
      }
    }
    if (item.parentFamilyId && item.parentFamilyName) {
      const countSuffix =
        typeof item.cascadeSubsidiaryCount === "number" && item.cascadeSubsidiaryCount > 1
          ? ` (${item.cascadeSubsidiaryCount} entities)`
          : "";
      const famBtn = document.createElement("button");
      famBtn.type = "button";
      famBtn.className = "badge badge-sky";
      famBtn.textContent = `Cascade: ${item.parentFamilyName}${countSuffix}`;
      famBtn.title = "Click to filter directory to this parent-company cascade family";
      famBtn.addEventListener("click", () => {
        state.family = state.family === item.parentFamilyId ? "" : item.parentFamilyId;
        state.offset = 0;
        loadDirectory();
      });
      tagRow.appendChild(famBtn);
    }
    const metricsText = formatMetricsBadge(item.metrics);
    if (metricsText) tagRow.appendChild(makeBadge(metricsText, "muted"));
    if (item.notes) {
      const noteEl = document.createElement("span");
      noteEl.className = "field-hint";
      noteEl.textContent = `Note: ${item.notes}`;
      tagRow.appendChild(noteEl);
    }
    if (item.excluded && item.exclusion?.reason) {
      const reasonEl = document.createElement("span");
      reasonEl.className = "field-hint";
      reasonEl.textContent = `Skip reason: ${item.exclusion.reason}`;
      tagRow.appendChild(reasonEl);
    }
    if (tagRow.childElementCount > 0) main.appendChild(tagRow);

    // Actions column
    const actions = document.createElement("div");
    actions.className = "dir-card-actions";

    const isTierACovered =
      item.tier === "tier_a" ||
      item.skipRecommendation === "tier_a_covered" ||
      (Array.isArray(item.tierAAdapterIds) && item.tierAAdapterIds.length > 0);

    if (isTierACovered) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-primary btn-xs";
      openBtn.textContent = "Open in Brokers & Runs";
      openBtn.addEventListener("click", () => openTierABrokersView());
      actions.appendChild(openBtn);
    } else if (item.complianceEmail && !item.excluded) {
      const draftBtn = document.createElement("button");
      draftBtn.type = "button";
      draftBtn.className = "btn btn-primary btn-xs";
      draftBtn.textContent = item.emailRequest ? "Manage Email Request" : "Draft Deletion Email";
      draftBtn.addEventListener("click", () => openRegistryEmailModal(item));
      actions.appendChild(draftBtn);
    } else if (!item.complianceEmail && item.privacyUrl) {
      const portalBtn = makeExternalLink("Open Privacy Portal ↗", item.privacyUrl);
      if (portalBtn) {
        portalBtn.className = "btn btn-secondary btn-xs";
        actions.appendChild(portalBtn);
      }
    }

    if (item.tier === "custom") {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-secondary btn-xs";
      editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => openCustomBrokerModal(item));
      actions.appendChild(editBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-outline-danger btn-xs";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => handleDeleteCustomBroker(item));
      actions.appendChild(delBtn);
    }

    const exclBtn = document.createElement("button");
    exclBtn.type = "button";
    exclBtn.className = item.excluded ? "btn btn-secondary btn-xs" : "btn btn-ghost btn-xs";
    exclBtn.textContent = item.excluded ? "Restore" : "Exclude";
    exclBtn.addEventListener("click", () => handleToggleExclusion(item));
    actions.appendChild(exclBtn);

    card.appendChild(main);
    card.appendChild(actions);
    return card;
  }

  function renderList() {
    listEl.replaceChildren();
    if (state.items.length === 0) {
      emptyEl.hidden = false;
      summaryLabel.textContent = "0 brokers matched";
      pageLabel.textContent = "Page 1";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }

    emptyEl.hidden = true;
    const start = state.offset + 1;
    const end = Math.min(state.offset + state.items.length, state.totalMatched);
    const currentPage = Math.floor(state.offset / PAGE_SIZE) + 1;
    const totalPages = Math.max(1, Math.ceil(state.totalMatched / PAGE_SIZE));

    summaryLabel.textContent = `Showing ${start}–${end} of ${state.totalMatched} brokers`;
    pageLabel.textContent = `Page ${currentPage} of ${totalPages}`;
    prevBtn.disabled = state.offset === 0;
    nextBtn.disabled = state.offset + PAGE_SIZE >= state.totalMatched;

    const frag = document.createDocumentFragment();
    for (const item of state.items) {
      frag.appendChild(renderBrokerCard(item));
    }
    listEl.appendChild(frag);
  }

  // ==================== EXCLUSIONS ====================
  async function handleToggleExclusion(item) {
    try {
      if (item.excluded) {
        await api(`/api/brokers/exclusions/${encodeURIComponent(item.brokerId)}`, {
          method: "DELETE",
        });
        showToast(`Restored ${item.name}`, "emerald");
      } else {
        const defaultReason =
          item.skipRecommendation === "asks_too_much"
            ? "Asks for excessive verification (ID/biometrics)"
            : item.skipRecommendation === "regulated_exempt"
              ? "Regulated / exempt from standard deletion"
              : "Excluded manually";
        await api(`/api/brokers/exclusions/${encodeURIComponent(item.brokerId)}`, {
          method: "PUT",
          body: JSON.stringify({ reason: defaultReason }),
        });
        showToast(`Excluded ${item.name}`, "info");
      }
      await loadDirectory();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    }
  }

  // ==================== CUSTOM BROKER MODAL ====================
  function openCustomBrokerModal(existingItem = null) {
    customErrorEl.hidden = true;
    if (existingItem) {
      customTitle.textContent = "Edit Custom Broker";
      customIdInput.value = existingItem.brokerId;
      customNameInput.value = existingItem.name || "";
      customLegalInput.value = existingItem.legalEntityName || "";
      customWebsiteInput.value = existingItem.websites?.[0] || "";
      customPrivacyInput.value = existingItem.privacyUrl || "";
      customEmailInput.value = existingItem.complianceEmail || "";
      customNotesInput.value = existingItem.notes || "";
      customSaveBtn.textContent = "Save Changes";
    } else {
      customTitle.textContent = "Add Custom Broker";
      customForm.reset();
      customIdInput.value = "";
      customSaveBtn.textContent = "Add Broker";
    }
    customBackdrop.hidden = false;
    customNameInput.focus();
  }

  function closeCustomBrokerModal() {
    customBackdrop.hidden = true;
  }

  async function handleDeleteCustomBroker(item) {
    try {
      await api(`/api/brokers/custom/${encodeURIComponent(item.brokerId)}`, {
        method: "DELETE",
      });
      showToast(`Deleted custom broker "${item.name}"`, "info");
      await loadDirectory();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    }
  }

  customForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    customErrorEl.hidden = true;
    const payload = {
      name: customNameInput.value.trim(),
      legalEntityName: customLegalInput.value.trim() || null,
      website: customWebsiteInput.value.trim() || null,
      privacyUrl: customPrivacyInput.value.trim() || null,
      complianceEmail: customEmailInput.value.trim() || null,
      notes: customNotesInput.value.trim() || null,
    };
    const editId = customIdInput.value.trim();
    try {
      if (editId) {
        await api(`/api/brokers/custom/${encodeURIComponent(editId)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        showToast(`Updated "${payload.name}"`, "emerald");
      } else {
        await api("/api/brokers/custom", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast(`Added custom broker "${payload.name}"`, "emerald");
      }
      closeCustomBrokerModal();
      await loadDirectory();
    } catch (err) {
      customErrorEl.textContent = err instanceof Error ? err.message : String(err);
      customErrorEl.hidden = false;
    }
  });

  el("dir-add-custom-button").addEventListener("click", () => openCustomBrokerModal(null));
  el("custom-broker-close").addEventListener("click", closeCustomBrokerModal);
  el("custom-broker-cancel").addEventListener("click", closeCustomBrokerModal);

  // ==================== REGISTRY / CUSTOM DELETION EMAIL MODAL ====================
  function updateEmailGenerateEnabled() {
    emailGenerateBtn.disabled = !emailAckInput.checked;
  }

  async function openRegistryEmailModal(item) {
    const personId = getCurrentPersonId();
    if (!personId) {
      showToast("Add or select a household member first.", "danger");
      return;
    }
    const epoch = state.resetEpoch;
    await ensureJurisdictions();
    if (epoch !== state.resetEpoch) return;
    state.activeEmailBroker = item;
    state.activeDraftResponse = null;

    emailTitle.textContent = `Deletion Request · ${item.name}`;
    emailSubtitle.textContent = `${item.complianceEmail} (${item.tier === "custom" ? "Custom Broker" : `California Registry #${item.cppaBrokerId || ""}`})`;
    emailAckInput.checked = false;
    emailKindSelect.value = item.emailRequest ? "overdue_reminder" : "initial";
    emailJurisdictionSelect.value = "";
    emailErrorEl.hidden = true;
    emailPreviewWrap.hidden = true;

    const pill = formatEmailState(item.emailRequest);
    if (pill) {
      emailStatusPill.textContent = `Current status: ${pill[0]}`;
      emailStatusPill.className = `badge badge-${pill[1]}`;
      emailStatusPill.hidden = false;
    } else {
      emailStatusPill.hidden = true;
    }

    updateEmailGenerateEnabled();
    emailBackdrop.hidden = false;
  }

  /** Shows what the user must know before sending, and makes a second send an explicit choice. */
  function showSendWarning(warning) {
    emailSendWarningEl.textContent = warning || "";
    emailSendWarningEl.hidden = !warning;
    emailSendSmtpBtn.textContent = warning ? "Send Again" : "Send via SMTP";
  }

  function closeRegistryEmailModal() {
    showSendWarning("");
    emailBackdrop.hidden = true;
    state.activeEmailBroker = null;
    state.activeDraftResponse = null;
    emailSubjectInput.value = "";
    emailBodyTextarea.value = "";
    emailMetaChips.replaceChildren();
    emailMailtoLink.removeAttribute("href");
    emailMailtoLink.hidden = true;
    emailPreviewWrap.hidden = true;
    emailErrorEl.hidden = true;
    emailAckInput.checked = false;
  }

  emailAckInput.addEventListener("change", updateEmailGenerateEnabled);
  emailKindSelect.addEventListener("change", updateEmailGenerateEnabled);

  emailGenerateBtn.addEventListener("click", async () => {
    const item = state.activeEmailBroker;
    const personId = getCurrentPersonId();
    if (!item || !personId) return;

    // Remove the old letter first, so it can't be sent while the new one loads or if it is refused.
    state.activeDraftResponse = null;
    emailPreviewWrap.hidden = true;
    emailErrorEl.hidden = true;
    emailGenerateBtn.disabled = true;
    const epoch = state.resetEpoch;
    try {
      const kind = emailKindSelect.value;
      const body = {
        kind,
        acknowledgeNonPublicBroker: emailAckInput.checked,
      };
      if (emailJurisdictionSelect.value) {
        body.jurisdictionId = emailJurisdictionSelect.value;
      }
      const data = await api(
        `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(item.brokerId)}/email-draft`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      );
      if (state.activeEmailBroker !== item) return;
      state.activeDraftResponse = { ...data, kind };
      const { draft, emailTransport, existingEmailRequest } = data;

      showSendWarning(data.sendWarning);
      emailSubjectInput.value = draft.subject || "";
      emailBodyTextarea.value = draft.body || "";

      emailMetaChips.replaceChildren();
      emailMetaChips.appendChild(makeBadge(`To: ${draft.to}`, "sky"));
      emailMetaChips.appendChild(makeBadge(`Ref: ${draft.referenceId}`, "muted"));
      emailMetaChips.appendChild(
        makeBadge(`Included: ${(draft.fieldsIncluded || []).join(", ")}`, "emerald"),
      );
      if (Array.isArray(draft.fieldsWithheld) && draft.fieldsWithheld.length > 0) {
        emailMetaChips.appendChild(
          makeBadge(`Withheld: ${draft.fieldsWithheld.join(", ")}`, "muted"),
        );
      }

      if (draft.mailtoUrl && draft.mailtoUrl.startsWith("mailto:")) {
        emailMailtoLink.href = draft.mailtoUrl;
        emailMailtoLink.hidden = false;
      } else {
        emailMailtoLink.hidden = true;
      }

      emailSendSmtpBtn.hidden = !(emailTransport && emailTransport.smtpConfigured);
      emailSyncImapBtn.hidden = !(
        emailTransport &&
        emailTransport.imapConfigured &&
        existingEmailRequest
      );
      emailPreviewWrap.hidden = false;
    } catch (err) {
      // api() rejects a response that outlived a lock. Leave the cleared dialog alone.
      if (epoch !== state.resetEpoch) return;
      emailErrorEl.textContent = err instanceof Error ? err.message : String(err);
      emailErrorEl.hidden = false;
    } finally {
      // After a lock, a newer draft request may be using the button.
      if (epoch === state.resetEpoch) updateEmailGenerateEnabled();
    }
  });

  emailCopyBtn.addEventListener("click", async () => {
    const draft = state.activeDraftResponse?.draft;
    if (!draft) return;
    const text = `To: ${draft.to}\nSubject: ${draft.subject}\n\n${draft.body}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Letter copied to clipboard", "emerald");
    } catch {
      showToast("Clipboard permission unavailable — copy from the text box above.", "info");
    }
  });

  emailSendSmtpBtn.addEventListener("click", async () => {
    const item = state.activeEmailBroker;
    const draft = state.activeDraftResponse?.draft;
    const personId = getCurrentPersonId();
    if (!item || !draft || !personId) return;
    emailErrorEl.hidden = true;
    emailSendSmtpBtn.disabled = true;
    const epoch = state.resetEpoch;
    try {
      // Send what the preview shows, even if the menus have changed since.
      const body = {
        kind: state.activeDraftResponse.kind,
        jurisdictionId: draft.jurisdictionId,
        referenceId: draft.referenceId,
        previewId: state.activeDraftResponse.previewId,
        acknowledgeNonPublicBroker: emailAckInput.checked,
        expectedComplianceEmail: draft.to,
      };
      await api(
        `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(item.brokerId)}/email-send`,
        { method: "POST", body: JSON.stringify(body) },
      );
      showToast(`Sent deletion email to ${item.name}`, "emerald");
      closeRegistryEmailModal();
      await loadDirectory();
    } catch (err) {
      // A lock has closed this dialog, and `api` keeps the one message that still matters.
      if (epoch !== state.resetEpoch) return;
      emailErrorEl.textContent = err instanceof Error ? err.message : String(err);
      emailErrorEl.hidden = false;
    } finally {
      emailSendSmtpBtn.disabled = false;
    }
  });

  emailMarkSentBtn.addEventListener("click", async () => {
    const item = state.activeEmailBroker;
    const draft = state.activeDraftResponse?.draft;
    const personId = getCurrentPersonId();
    if (!item || !draft || !personId) return;
    emailErrorEl.hidden = true;
    try {
      await api(
        `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(item.brokerId)}/email-status`,
        {
          method: "POST",
          body: JSON.stringify({
            action: state.activeDraftResponse.kind === "final_notice" ? "mark_final_notice_sent" : "mark_sent",
            referenceId: draft.referenceId,
            jurisdictionId: draft.jurisdictionId,
          }),
        },
      );
      showToast(`Marked ${item.name} request as sent`, "emerald");
      closeRegistryEmailModal();
      await loadDirectory();
    } catch (err) {
      emailErrorEl.textContent = err instanceof Error ? err.message : String(err);
      emailErrorEl.hidden = false;
    }
  });

  emailSyncImapBtn.addEventListener("click", async () => {
    const item = state.activeEmailBroker;
    const personId = getCurrentPersonId();
    if (!item || !personId) return;
    emailErrorEl.hidden = true;
    emailSyncImapBtn.disabled = true;
    try {
      const res = await api(
        `/api/people/${encodeURIComponent(personId)}/brokers/${encodeURIComponent(item.brokerId)}/email-sync`,
        { method: "POST" },
      );
      showToast(
        res.newRepliesCount > 0
          ? `Found ${res.newRepliesCount} reply — status updated to ${res.emailRequest?.state}`
          : res.unclearRepliesCount > 0
            ? "A reply could be about more than one request. Choose the right one on the Dashboard."
            : "No new replies found in IMAP mailbox",
        "info",
      );
      await loadDirectory();
    } catch (err) {
      emailErrorEl.textContent = err instanceof Error ? err.message : String(err);
      emailErrorEl.hidden = false;
    } finally {
      emailSyncImapBtn.disabled = false;
    }
  });

  el("registry-email-close").addEventListener("click", closeRegistryEmailModal);
  el("registry-email-done-btn").addEventListener("click", closeRegistryEmailModal);

  // ==================== LOCAL CSV IMPORT MODAL ====================
  function openImportModal() {
    state.selectedCsvText = "";
    state.selectedCsvName = "";
    importFileInput.value = "";
    importSubmitBtn.disabled = true;
    importErrorEl.hidden = true;
    importSuccessEl.hidden = true;
    importBackdrop.hidden = false;
  }

  function closeImportModal() {
    importBackdrop.hidden = true;
  }

  importFileInput.addEventListener("change", async () => {
    importErrorEl.hidden = true;
    importSuccessEl.hidden = true;
    const file = importFileInput.files?.[0];
    if (!file) {
      state.selectedCsvText = "";
      importSubmitBtn.disabled = true;
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      importErrorEl.textContent = "File exceeds 5 MiB limit.";
      importErrorEl.hidden = false;
      importSubmitBtn.disabled = true;
      return;
    }
    const text = await file.text();
    // A lock or another choice since then has replaced this file.
    if (importFileInput.files?.[0] !== file) return;
    state.selectedCsvText = text;
    state.selectedCsvName = file.name;
    importSubmitBtn.disabled = false;
  });

  importSubmitBtn.addEventListener("click", async () => {
    if (!state.selectedCsvText) return;
    importErrorEl.hidden = true;
    importSuccessEl.hidden = true;
    importSubmitBtn.disabled = true;
    try {
      const data = await api("/api/brokers/import-cppa", {
        method: "POST",
        body: JSON.stringify({ csvText: state.selectedCsvText }),
      });
      importSuccessEl.textContent = `Imported ${data.imported.recordCount} brokers (${data.imported.emailableCount} emailable).`;
      importSuccessEl.hidden = false;
      showToast(`Imported ${data.imported.recordCount} CalPrivacy registry brokers`, "emerald");
      await loadDirectory();
    } catch (err) {
      importErrorEl.textContent = err instanceof Error ? err.message : String(err);
      importErrorEl.hidden = false;
    } finally {
      importSubmitBtn.disabled = false;
    }
  });

  importResetBtn.addEventListener("click", async () => {
    importErrorEl.hidden = true;
    importSuccessEl.hidden = true;
    try {
      const data = await api("/api/brokers/import-cppa", {
        method: "POST",
        body: JSON.stringify({ reset: true }),
      });
      importSuccessEl.textContent = `Reset to bundled snapshot (${data.recordCount} brokers, ${data.lastModified}).`;
      importSuccessEl.hidden = false;
      showToast("Reset Tier B catalog to bundled snapshot", "info");
      await loadDirectory();
    } catch (err) {
      importErrorEl.textContent = err instanceof Error ? err.message : String(err);
      importErrorEl.hidden = false;
    }
  });

  el("dir-import-cppa-button").addEventListener("click", openImportModal);
  el("import-cppa-close").addEventListener("click", closeImportModal);
  el("import-cppa-cancel-btn").addEventListener("click", closeImportModal);

  // ==================== TABS, SEARCH, FILTERS, PAGINATION ====================
  for (const tab of document.querySelectorAll("[data-dir-tier]")) {
    tab.addEventListener("click", () => {
      state.tier = tab.dataset.dirTier || "all";
      state.offset = 0;
      for (const other of document.querySelectorAll("[data-dir-tier]")) {
        const active = other === tab;
        other.classList.toggle("active", active);
        other.setAttribute("aria-selected", active ? "true" : "false");
      }
      loadDirectory();
    });
  }

  for (const chip of document.querySelectorAll("[data-dir-filter]")) {
    chip.addEventListener("click", () => {
      const key = chip.dataset.dirFilter;
      if (!key) return;
      if (state.filters.has(key)) {
        state.filters.delete(key);
        chip.classList.remove("active");
        chip.setAttribute("aria-pressed", "false");
      } else {
        // Mutually exclusive excluded toggles
        if (key === "excluded") state.filters.delete("hide_excluded");
        if (key === "hide_excluded") state.filters.delete("excluded");
        state.filters.add(key);
        for (const other of document.querySelectorAll("[data-dir-filter]")) {
          const pressed = state.filters.has(other.dataset.dirFilter);
          other.classList.toggle("active", pressed);
          other.setAttribute("aria-pressed", pressed ? "true" : "false");
        }
      }
      state.offset = 0;
      loadDirectory();
    });
  }

  const registrySelect = el("dir-registry-select");
  if (registrySelect) {
    registrySelect.addEventListener("change", () => {
      state.registry = registrySelect.value || "all";
      state.offset = 0;
      loadDirectory();
    });
  }

  const prioritySelect = el("dir-priority-select");
  if (prioritySelect) {
    prioritySelect.addEventListener("change", () => {
      state.priority = prioritySelect.value || "all";
      state.offset = 0;
      loadDirectory();
    });
  }

  searchInput.addEventListener("input", () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = searchInput.value;
      state.offset = 0;
      loadDirectory();
    }, 180);
  });

  personSelect.addEventListener("change", () => {
    if (personSelect.value) {
      setCurrentPersonId(personSelect.value);
      loadDirectory();
    }
  });

  prevBtn.addEventListener("click", () => {
    state.offset = Math.max(0, state.offset - PAGE_SIZE);
    loadDirectory();
  });

  nextBtn.addEventListener("click", () => {
    if (state.offset + PAGE_SIZE < state.totalMatched) {
      state.offset += PAGE_SIZE;
      loadDirectory();
    }
  });

  function clearAndReset() {
    state.resetEpoch += 1;
    state.loadEpoch += 1;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    closeRegistryEmailModal();
    closeCustomBrokerModal();
    customForm.reset();
    customIdInput.value = "";
    customErrorEl.hidden = true;
    closeImportModal();
    state.selectedCsvText = "";
    state.selectedCsvName = "";
    importFileInput.value = "";
    importSubmitBtn.disabled = true;
    importErrorEl.hidden = true;
    importSuccessEl.hidden = true;
    state.items = [];
    state.totalMatched = 0;
    state.registry = "all";
    state.priority = "all";
    state.family = "";
    if (registrySelect) registrySelect.value = "all";
    if (prioritySelect) prioritySelect.value = "all";
    listEl.replaceChildren();
    errorEl.hidden = true;
  }

  return {
    refresh: loadDirectory,
    syncPersonSelector,
    clearAndReset,
  };
}

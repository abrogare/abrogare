"use strict";

/**
 * Abrogare (abrogare.org) client enhancements.
 * Strictly zero third-party network calls, zero cookies, zero unsafe DOM HTML sinks.
 */

const THEME_STORAGE_KEY = "abrogare.org.theme";
const INITIAL_DIRECTORY_LIMIT = 100;

const CATEGORY_LABELS = {
  all: "All Categories",
  credit_freeze: "Credit Freezes",
  search_deindexing: "Search De-Indexing",
  biometric_optout: "Biometric & Facial Search",
  prescreened_offers: "Prescreened Offers",
  telemarketing_mail: "Telemarketing & Junk Mail",
  ad_networks: "Ad Networks",
  specialty_bureaus: "Specialty Bureaus",
  government_portals: "Government Portals",
  special_protections: "Special Protections",
};

function safeHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function initThemeToggle() {
  const root = document.documentElement;
  const saved = (() => {
    try {
      return window.localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      return null;
    }
  })();

  if (saved === "light" || saved === "dark") {
    root.setAttribute("data-theme", saved);
  }

  const btn = document.getElementById("theme-toggle");
  if (!btn) return;

  function syncLabel() {
    const current = root.getAttribute("data-theme") || "dark";
    btn.textContent = current === "light" ? "Dark Mode" : "Light Mode";
    btn.setAttribute("aria-label", current === "light" ? "Switch to dark theme" : "Switch to light theme");
  }

  syncLabel();
  btn.addEventListener("click", () => {
    const next = (root.getAttribute("data-theme") || "dark") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage unavailability
    }
    syncLabel();
  });
}

function initCopyButtons() {
  const buttons = document.querySelectorAll("[data-copy-target]");
  for (const btn of buttons) {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-copy-target");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      const text = target.textContent || "";
      try {
        await navigator.clipboard.writeText(text.trim());
        const prev = btn.textContent;
        btn.textContent = "Copied";
        window.setTimeout(() => {
          btn.textContent = prev;
        }, 1600);
      } catch {
        btn.textContent = "Copy manually";
      }
    });
  }
}

async function initBrokerDirectory() {
  const listEl = document.getElementById("dir-list");
  if (!listEl) return;

  const countEl = document.getElementById("dir-count");
  const searchEl = document.getElementById("dir-search");
  const clearBtn = document.getElementById("dir-clear-btn");
  const tierEl = document.getElementById("dir-tier");
  const stateEl = document.getElementById("dir-state");
  const filterEl = document.getElementById("dir-feature");
  const loadMoreWrap = document.getElementById("dir-more-wrap");
  const loadMoreBtn = document.getElementById("dir-more-btn");

  let brokers = [];
  let showAll = false;

  try {
    const resp = await fetch("./data/brokers.json", { credentials: "same-origin" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const payload = await resp.json();
    brokers = Array.isArray(payload.brokers) ? payload.brokers : [];
  } catch (err) {
    listEl.replaceChildren(
      el("div", "callout callout-amber", `Could not load broker directory data (${String(err)}).`),
    );
    return;
  }

  function render() {
    const rawQuery = (searchEl?.value || "").trim();
    const q = rawQuery.toLowerCase();
    const tier = tierEl?.value || "all";
    const regState = stateEl?.value || "all";
    const feat = filterEl?.value || "all";

    const hasActiveFilter = Boolean(q || tier !== "all" || regState !== "all" || feat !== "all");
    if (clearBtn) {
      clearBtn.hidden = !hasActiveFilter;
    }

    const filtered = brokers.filter((b) => {
      if (tier !== "all" && b.tier !== tier) return false;
      if (regState !== "all") {
        const states = Array.isArray(b.registryStates) ? b.registryStates : [];
        if (!states.includes(regState)) return false;
      }
      if (feat === "live_search" && !b.liveSearchable) return false;
      if (feat === "has_email" && !b.hasComplianceEmail) return false;
      if (feat === "cascade" && !b.cascadeFamily) return false;
      if (feat === "tx_sensitive" && !b.collectsChildData && !b.reportedBreach) return false;
      if (q) {
        const hay = [
          b.name,
          b.id,
          b.domain || "",
          b.cascadeFamily || "",
          b.category || "",
          b.removalSummary || "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (countEl) {
      countEl.textContent = rawQuery
        ? `Showing ${filtered.length} of ${brokers.length} built-in brokers matching "${rawQuery}"`
        : `Showing ${filtered.length} of ${brokers.length} built-in brokers`;
    }

    const limit = showAll ? filtered.length : Math.min(filtered.length, INITIAL_DIRECTORY_LIMIT);
    const fragment = document.createDocumentFragment();

    if (filtered.length === 0) {
      fragment.appendChild(
        el("div", "callout", "No brokers matched your current filters. Clear one or more filters to view the full catalog."),
      );
    } else {
      for (let i = 0; i < limit; i += 1) {
        const b = filtered[i];
        const row = el("article", "broker-row");

        const left = el("div");
        left.appendChild(el("div", "broker-title", b.name));
        const subParts = [];
        if (b.domain) subParts.push(b.domain);
        else subParts.push(b.id);
        if (b.cascadeFamily) subParts.push(`Family: ${b.cascadeFamily}`);
        left.appendChild(el("div", "broker-sub", subParts.join(" · ")));
        if (b.removalSummary) {
          left.appendChild(el("div", "broker-method", b.removalSummary));
        }
        row.appendChild(left);

        const badges = el("div", "badge-row");
        badges.appendChild(
          el(
            "span",
            b.tier === "A" ? "badge badge-emerald" : "badge badge-sky",
            b.tier === "A" ? "Tier A Adapter" : "Tier B Registry",
          ),
        );
        if (b.liveSearchable) {
          badges.appendChild(el("span", "badge badge-emerald", "Live-Searchable"));
        }
        if (b.hasComplianceEmail) {
          badges.appendChild(el("span", "badge", "Compliance Email"));
        }
        if (Array.isArray(b.registryStates) && b.registryStates.length > 0) {
          badges.appendChild(el("span", "badge", b.registryStates.join(" / ")));
        }
        if (b.collectsChildData) {
          badges.appendChild(el("span", "badge badge-amber", "TX: Known Child Data"));
        }
        if (b.reportedBreach) {
          badges.appendChild(el("span", "badge badge-danger", "TX: Reported Breach"));
        }
        row.appendChild(badges);

        const actions = el("div", "badge-row");
        const safeUrl = safeHttpsUrl(b.optOutUrl);
        if (safeUrl) {
          const link = el("a", "btn btn-secondary btn-sm", "Official Opt-Out ↗");
          link.href = safeUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          actions.appendChild(link);
        } else {
          actions.appendChild(el("span", "badge", "Manual / Offline"));
        }
        row.appendChild(actions);

        fragment.appendChild(row);
      }
    }

    listEl.replaceChildren(fragment);

    if (loadMoreWrap && loadMoreBtn) {
      if (filtered.length > limit) {
        loadMoreWrap.hidden = false;
        loadMoreBtn.textContent = `Show all ${filtered.length} matching brokers`;
      } else {
        loadMoreWrap.hidden = true;
      }
    }
  }

  for (const input of [searchEl, tierEl, stateEl, filterEl]) {
    if (!input) continue;
    input.addEventListener("input", () => {
      showAll = false;
      render();
    });
    input.addEventListener("change", () => {
      showAll = false;
      render();
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (searchEl) searchEl.value = "";
      if (tierEl) tierEl.value = "all";
      if (stateEl) stateEl.value = "all";
      if (filterEl) filterEl.value = "all";
      showAll = false;
      render();
      if (searchEl) searchEl.focus();
    });
  }

  if (loadMoreBtn) {
    loadMoreBtn.addEventListener("click", () => {
      showAll = true;
      render();
    });
  }

  render();
}

async function initPrivacyShield() {
  const gridEl = document.getElementById("shield-grid");
  if (!gridEl) return;

  const pillsEl = document.getElementById("shield-pills");

  let modules = [];
  let activeCategory = "all";

  try {
    const resp = await fetch("./data/privacy-shield.json", { credentials: "same-origin" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const payload = await resp.json();
    modules = Array.isArray(payload.modules) ? payload.modules : [];
  } catch (err) {
    gridEl.replaceChildren(
      el("div", "callout callout-amber", `Could not load Direct Defenses catalog (${String(err)}).`),
    );
    return;
  }

  function renderPills() {
    if (!pillsEl) return;
    const seen = ["all"];
    const counts = { all: modules.length };
    for (const m of modules) {
      if (!seen.includes(m.category)) seen.push(m.category);
      counts[m.category] = (counts[m.category] || 0) + 1;
    }
    const frag = document.createDocumentFragment();
    for (const cat of seen) {
      const label = `${CATEGORY_LABELS[cat] || cat} (${counts[cat] || 0})`;
      const btn = el("button", cat === activeCategory ? "pill-btn active" : "pill-btn", label);
      btn.type = "button";
      btn.dataset.shieldCategory = cat;
      btn.addEventListener("click", () => {
        activeCategory = cat;
        renderPills();
        renderCards();
      });
      frag.appendChild(btn);
    }
    pillsEl.replaceChildren(frag);
  }

  function renderCards() {
    const visible =
      activeCategory === "all"
        ? modules
        : modules.filter((m) => m.category === activeCategory);

    const frag = document.createDocumentFragment();
    for (const m of visible) {
      const card = el("article", "shield-card");

      const top = el("div", "shield-top");
      const titleWrap = el("div");
      titleWrap.appendChild(el("h2", "shield-title", m.title));

      const metaBadges = el("div", "badge-row");
      metaBadges.style.marginTop = "0.35rem";
      metaBadges.appendChild(el("span", "badge badge-sky", CATEGORY_LABELS[m.category] || m.category));
      metaBadges.appendChild(
        el(
          "span",
          m.cost === "free" ? "badge badge-emerald" : "badge badge-amber",
          m.cost === "free" ? "Free" : "Nominal Fee",
        ),
      );
      metaBadges.appendChild(el("span", "badge", `~${m.estimatedMinutes} min`));
      if (m.stateScope) {
        metaBadges.appendChild(el("span", "badge", `${m.stateScope} Residents`));
      }
      titleWrap.appendChild(metaBadges);

      top.appendChild(titleWrap);
      card.appendChild(top);

      card.appendChild(el("p", "shield-summary", m.summary));

      if (m.costNote) {
        card.appendChild(el("div", "shield-note", `Fee note: ${m.costNote}`));
      }
      if (m.cautionNote) {
        card.appendChild(el("div", "shield-note", `Safety note: ${m.cautionNote}`));
      }

      const foot = el("div", "shield-foot");
      if (m.recommendedReviewDays) {
        foot.appendChild(el("span", "broker-sub", `Review every ${m.recommendedReviewDays} days`));
      } else {
        foot.appendChild(el("span", "broker-sub", "One-time setup"));
      }
      const safeUrl = safeHttpsUrl(m.officialUrl);
      if (safeUrl) {
        const link = el("a", "btn btn-primary btn-sm", "Open Official Portal ↗");
        link.href = safeUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        foot.appendChild(link);
      }
      card.appendChild(foot);
      frag.appendChild(card);
    }

    gridEl.replaceChildren(frag);
  }

  renderPills();
  renderCards();
}

document.addEventListener("DOMContentLoaded", () => {
  initThemeToggle();
  initCopyButtons();
  void initBrokerDirectory();
  void initPrivacyShield();
});

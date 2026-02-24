const DATA_URL = chrome.runtime.getURL("data/index.json");

const elClass = document.getElementById("class");
const elSpec = document.getElementById("spec");
const elPhase = document.getElementById("phase");
const elSearch = document.getElementById("search");
const elList = document.getElementById("list");
const elLanding = document.getElementById("landing");
const elMeta = document.getElementById("meta");
const elReset = document.getElementById("reset");

const STORAGE = {
  classKey: "tbc_bis_class",
  specKey: "tbc_bis_spec",
  phaseKey: "tbc_bis_phase",
  searchKey: "tbc_bis_search",
  iconCacheKey: "tbc_bis_icon_cache"
};

let db = null;
let iconCache = {};
const pendingIconRequests = new Map();
let iconCacheWriteTimer = null;
const ENABLE_WOWHEAD_ICON_LOOKUP = false;
const phaseCache = new Map();
let renderToken = 0;
const WOW_QUESTION_ICON_URL = "https://wow.zamimg.com/images/wow/icons/large/inv_misc_questionmark.jpg";

const PHASE_ORDER = ["pre-raid", "p1", "p2", "p3", "p4", "p5"];

function normalize(s) {
  return (s || "").toLowerCase().trim();
}

function prettyPhase(key) {
  if (key === "pre-raid") return "Pre-Raid";
  return key.toUpperCase().replace("P", "Phase ");
}

function wowheadUrl(itemId) {
  return `https://tbc.wowhead.com/item=${itemId}`;
}

function wowheadTooltipUrl(itemId) {
  return `https://tbc.wowhead.com/tooltip/item/${itemId}`;
}

function escapeHtml(str) {
  return (str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function setOptions(selectEl, options, placeholder) {
  const ph = placeholder ? `<option value="" selected disabled>${placeholder}</option>` : "";
  selectEl.innerHTML = ph + options.map(o => `<option value="${o.value}">${escapeHtml(o.label)}</option>`).join("");
}

function placeholderIconDataUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 56">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#1b273a"/>
        <stop offset="100%" stop-color="#0f1620"/>
      </linearGradient>
    </defs>
    <rect width="56" height="56" rx="10" fill="url(#g)"/>
    <circle cx="28" cy="23" r="8" fill="#5fd1ff" fill-opacity="0.85"/>
    <rect x="16" y="35" width="24" height="5" rx="2.5" fill="#9fb2c7"/>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const PLACEHOLDER_ICON_URL = placeholderIconDataUrl();

function onItemIconError(event) {
  const img = event.currentTarget;
  if (!img || img.dataset.fallbackApplied === "1") return;
  img.dataset.fallbackApplied = "1";
  img.src = WOW_QUESTION_ICON_URL;
}

function wireItemIconFallbacks(root = document) {
  root.querySelectorAll("img.item-icon").forEach((img) => {
    img.addEventListener("error", onItemIconError);
  });
}

function scheduleIconCacheWrite() {
  clearTimeout(iconCacheWriteTimer);
  iconCacheWriteTimer = setTimeout(() => {
    chrome.storage.local.set({ [STORAGE.iconCacheKey]: iconCache });
  }, 150);
}

function extractIconKey(payload) {
  const match = payload.match(/icon["']?\s*[:=]\s*["']([a-z0-9_]+)["']/i);
  return match ? match[1].toLowerCase() : "";
}

function iconKeyToUrl(iconKey) {
  if (!iconKey) return "";
  return `https://wow.zamimg.com/images/wow/icons/large/${iconKey}.jpg`;
}

async function resolveIconUrl(itemId) {
  if (!ENABLE_WOWHEAD_ICON_LOOKUP) return "";

  const key = String(itemId || "");
  if (!key) return "";
  if (iconCache[key]) return iconCache[key];
  if (pendingIconRequests.has(key)) return pendingIconRequests.get(key);

  const request = (async () => {
    try {
      const tooltipRes = await fetch(wowheadTooltipUrl(key));
      const tooltipText = await tooltipRes.text();
      let iconKey = extractIconKey(tooltipText);

      if (!iconKey) {
        const pageRes = await fetch(wowheadUrl(key));
        const pageText = await pageRes.text();
        iconKey = extractIconKey(pageText);
      }

      const iconUrl = iconKeyToUrl(iconKey);
      if (iconUrl) {
        iconCache[key] = iconUrl;
        scheduleIconCacheWrite();
      }
      return iconUrl;
    } catch (err) {
      console.warn("Icon lookup failed for item", key, err);
      return "";
    } finally {
      pendingIconRequests.delete(key);
    }
  })();

  pendingIconRequests.set(key, request);
  return request;
}

function applyIconToDom(itemId, iconUrl) {
  if (!iconUrl) return;
  const selector = `img[data-item-id="${itemId}"]`;
  document.querySelectorAll(selector).forEach((img) => {
    img.dataset.fallbackApplied = "0";
    img.src = iconUrl;
  });
}

async function hydrateItemIcons(items) {
  const ids = [...new Set(
    items
      .map(it => it?.item?.id)
      .filter(Boolean)
      .map(id => String(id))
  )];

  await Promise.all(ids.map(async (id) => {
    if (iconCache[id]) {
      applyIconToDom(id, iconCache[id]);
      return;
    }
    const iconUrl = await resolveIconUrl(id);
    applyIconToDom(id, iconUrl);
  }));
}

function hasAllSelections() {
  return Boolean(elClass.value && elSpec.value && elPhase.value);
}

function syncViewState() {
  const ready = hasAllSelections();
  elLanding.classList.toggle("hidden", ready);
  elList.classList.toggle("hidden", !ready);
  elSearch.disabled = !ready;
}

function getSelectedBuild() {
  if (!db || !hasAllSelections()) return null;

  const classKey = elClass.value;
  const specKey = elSpec.value;
  const phaseKey = elPhase.value;

  const clazz = db.classes[classKey];
  const spec = clazz?.specs?.[specKey];
  const phaseRef = spec?.phases?.[phaseKey];
  if (!clazz || !spec || !phaseRef) return null;

  return { classKey, specKey, phaseKey, clazz, spec, phaseRef };
}

async function loadPhaseData(build) {
  const cacheKey = `${build.classKey}|${build.specKey}|${build.phaseKey}`;
  if (phaseCache.has(cacheKey)) return phaseCache.get(cacheKey);

  if (typeof build.phaseRef === "object" && build.phaseRef?.slots) {
    phaseCache.set(cacheKey, build.phaseRef);
    return build.phaseRef;
  }

  const phasePath = String(build.phaseRef || "");
  if (!phasePath) return null;

  const res = await fetch(chrome.runtime.getURL(phasePath));
  if (!res.ok) throw new Error(`Failed to load phase data: ${phasePath}`);
  const phaseData = await res.json();
  phaseCache.set(cacheKey, phaseData);
  return phaseData;
}

async function render() {
  const token = ++renderToken;
  syncViewState();

  const build = getSelectedBuild();
  if (!build) {
    elList.innerHTML = "";
    elMeta.textContent = "Choose all filters to view your BiS list.";
    return;
  }

  elMeta.textContent = "Loading selected phase...";
  const phase = await loadPhaseData(build);
  if (token !== renderToken) return;
  if (!phase) {
    elList.innerHTML = "";
    elMeta.textContent = "No data found for this phase.";
    return;
  }

  const query = normalize(elSearch.value);
  const slotsObj = phase.slots || {};
  const items = Object.entries(slotsObj).map(([slotKey, entry]) => ({ slotKey, ...entry }));

  const filtered = items.filter(it => {
    if (!query) return true;
    const hay = normalize([
      it.slotKey,
      it.slotLabel,
      it.item?.name,
      it.item?.source,
      it.item?.notes,
      (it.alternatives || []).map(a => `${a.name} ${a.source} ${a.notes || ""}`).join(" ")
    ].join(" | "));
    return hay.includes(query);
  });

  elMeta.textContent = `${build.clazz.label} • ${build.spec.label} • ${prettyPhase(build.phaseKey)} • ${filtered.length}/${items.length} slots`;

  elList.innerHTML = filtered.map(it => {
    const item = it.item || {};
    const main = item.id
      ? `<a href="${wowheadUrl(item.id)}" target="_blank" rel="noreferrer">${escapeHtml(item.name)}</a>`
      : escapeHtml(item.name || "—");
    const initialIconUrl = item.image || PLACEHOLDER_ICON_URL;
    const icon = `<img class="item-icon" src="${initialIconUrl}" alt="" loading="lazy"${item.id ? ` data-item-id="${item.id}"` : ""} />`;

    const tags = [
      item.source ? `<span class="tag">${escapeHtml(item.source)}</span>` : "",
      item.id ? `<span class="tag">Item ID: ${item.id}</span>` : "",
      ...(it.alternatives || []).map(a => {
        const alt = a.id
          ? `<a href="${wowheadUrl(a.id)}" target="_blank" rel="noreferrer">${escapeHtml(a.name)}</a>`
          : escapeHtml(a.name);
        return `<span class="tag">Alt: ${alt}</span>`;
      })
    ].filter(Boolean).join("");

    const note = item.notes ? `<div class="note">${escapeHtml(item.notes)}</div>` : "";

    return `
      <div class="card">
        <div class="slot">${escapeHtml(it.slotLabel || it.slotKey)}</div>
        <div class="item-row">
          ${icon}
          <div class="item">${main}</div>
        </div>
        <div class="meta">${tags}</div>
        ${note}
      </div>
    `;
  }).join("");
  wireItemIconFallbacks(elList);

  hydrateItemIcons(filtered);

  chrome.storage.local.set({
    [STORAGE.classKey]: build.classKey,
    [STORAGE.specKey]: build.specKey,
    [STORAGE.phaseKey]: build.phaseKey,
    [STORAGE.searchKey]: elSearch.value
  });
}

function updateSpecOptions() {
  const classKey = elClass.value;
  const clazz = db?.classes?.[classKey];
  const specs = clazz ? Object.entries(clazz.specs).map(([k, v]) => ({ value: k, label: v.label })) : [];

  elSpec.disabled = !classKey || specs.length === 0;
  setOptions(elSpec, specs, specs.length ? "Select spec…" : "No specs");
  elSpec.value = "";

  updatePhaseOptions();
}

function updatePhaseOptions() {
  const classKey = elClass.value;
  const specKey = elSpec.value;
  const phasesObj = db?.classes?.[classKey]?.specs?.[specKey]?.phases;

  const phases = phasesObj
    ? PHASE_ORDER.filter(p => phasesObj[p]).map(p => ({ value: p, label: prettyPhase(p) }))
    : [];

  elPhase.disabled = !specKey || phases.length === 0;
  setOptions(elPhase, phases, phases.length ? "Select phase…" : "No phases");
  elPhase.value = "";

  render();
}

async function init() {
  const res = await fetch(DATA_URL);
  db = await res.json();

  // class options
  const classOptions = Object.entries(db.classes).map(([k, v]) => ({ value: k, label: v.label }));
  setOptions(elClass, classOptions, "Select class…");
  elClass.value = "";

  // restore stored selections (best effort)
  const stored = await chrome.storage.local.get([
    STORAGE.classKey, STORAGE.specKey, STORAGE.phaseKey, STORAGE.searchKey, STORAGE.iconCacheKey
  ]);

  if (stored[STORAGE.iconCacheKey] && typeof stored[STORAGE.iconCacheKey] === "object") {
    iconCache = stored[STORAGE.iconCacheKey];
  }

  if (stored[STORAGE.classKey] && db.classes[stored[STORAGE.classKey]]) {
    elClass.value = stored[STORAGE.classKey];
  }

  // build spec options for selected class
  updateSpecOptions();

  // restore spec if exists
  const specsObj = db.classes[elClass.value]?.specs || {};
  if (stored[STORAGE.specKey] && specsObj[stored[STORAGE.specKey]]) {
    elSpec.value = stored[STORAGE.specKey];
  }

  // build phase options for selected spec
  updatePhaseOptions();

  // restore phase if exists
  const phasesObj = db.classes[elClass.value]?.specs?.[elSpec.value]?.phases || {};
  if (stored[STORAGE.phaseKey] && phasesObj[stored[STORAGE.phaseKey]]) {
    elPhase.value = stored[STORAGE.phaseKey];
  }

  // restore search
  if (typeof stored[STORAGE.searchKey] === "string") {
    elSearch.value = stored[STORAGE.searchKey];
  }

  // wire up events
  elClass.addEventListener("change", () => {
    elSearch.value = "";
    updateSpecOptions();
  });
  elSpec.addEventListener("change", () => {
    elSearch.value = "";
    updatePhaseOptions();
  });
  elPhase.addEventListener("change", () => render());
  elSearch.addEventListener("input", () => render());

  elReset.addEventListener("click", async () => {
    await chrome.storage.local.remove([
      STORAGE.classKey,
      STORAGE.specKey,
      STORAGE.phaseKey,
      STORAGE.searchKey
    ]);
    elSearch.value = "";
    elClass.value = "";
    updateSpecOptions();
  });

  render();
}

init().catch((e) => {
  console.error(e);
  elMeta.textContent = "Failed to load data.";
  elList.classList.remove("hidden");
  elLanding.classList.add("hidden");
  elList.innerHTML = `<div class="card"><div class="item">Error loading <code>data/index.json</code>.</div></div>`;
});

/* ==========================================================================
   GABETTI MATCH — CLOUD REAL ESTATE REMINDER & MEDIATION ENGINE (SUPABASE)
   ========================================================================== */

(() => {
  'use strict';

  const SUPABASE_URL = 'https://vawggvloveubommazxcf.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_bF-5PZMSkQKzsZIuq334kw_YinA6wfu';
  const SESSION_PIN_KEY = 'gabetti_admin_session_pin';
  const POLL_INTERVAL_MS = 12000;

  const CONDITION_LABELS = {
    ristrutturata: 'Ristrutturata',
    da_ristrutturare: 'Da ristrutturare',
    buono_stato: 'Buono stato',
    nuova: 'Nuova costruzione',
    indifferente: 'Indifferente',
  };

  const PROPERTY_STATUS_LABELS = {
    disponibile_offerta: "Vende se arriva l'offerta",
    promemoria: 'Solo Promemoria',
    incarico: 'Incarico Preso',
    venduta: 'Venduta',
  };

  const DEAL_STATUS_LABELS = {
    nuovo: 'Nuovo Avviso',
    contattato: 'Proprietario Contattato',
    incarico: 'Incarico Preso',
    venduta: 'Vendita Conclusa',
    archiviato: 'Archiviato',
  };

  // ========================================================================
  // STATE
  // ========================================================================
  let state = {
    settings: {
      agencyName: 'GABETTI',
      agentName: 'Consulente Gabetti',
      tolerancePct: 10,
      soundEnabled: true,
    },
    properties: [],
    requests: [],
    deals: {},
  };

  let publicZones = [];
  let currentMode = 'client'; // Public citizens land directly on Cerca Casa!
  let currentTab = 'matcher'; // 'matcher' | 'alerts' | 'properties' | 'requests' | 'settings'
  let currentAlertFilter = 'all';
  let pinBuffer = '';
  let adminPin = sessionStorage.getItem(SESSION_PIN_KEY) || '';
  let adminUnlocked = false;
  let pollTimer = null;
  let lastUnreadCount = 0;
  let isSyncing = false;
  const noteDebounceTimers = {};

  // ========================================================================
  // SUPABASE RPC CLIENT (Zero external dependencies, RLS-safe)
  // ========================================================================
  async function rpc(fnName, params = {}) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params),
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const msg = (data && (data.message || data.error_description || data.error)) || `Errore server (${res.status})`;
      const err = new Error(msg);
      err.code = data && data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function loadPublicInfo() {
    try {
      const info = await rpc('get_public_agency_info');
      if (info && info.agency_name) {
        state.settings.agencyName = info.agency_name;
      }
      if (info && Array.isArray(info.zones)) {
        publicZones = info.zones;
      }
      renderBrandHeader();
      renderZonesDatalist();
    } catch (err) {
      console.warn('Public info fetch failed:', err);
    }
  }

  async function refreshAdminState({ silent = false, notifyNew = false } = {}) {
    if (!adminPin || isSyncing) return false;
    isSyncing = true;
    setSyncLabel('Sincronizzo...');

    try {
      const data = await rpc('admin_get_state', { p_pin: adminPin });
      const prevUnread = lastUnreadCount;

      state = {
        settings: {
          agencyName: 'GABETTI',
          agentName: 'Consulente Gabetti',
          tolerancePct: 10,
          soundEnabled: true,
          ...(data.settings || {}),
        },
        properties: Array.isArray(data.properties) ? data.properties : [],
        requests: Array.isArray(data.requests) ? data.requests : [],
        deals: data.deals && typeof data.deals === 'object' ? data.deals : {},
      };

      adminUnlocked = true;
      sessionStorage.setItem(SESSION_PIN_KEY, adminPin);

      const newUnread = getActiveDeals().filter((x) => x.deal.unread && x.deal.status !== 'archiviato').length;
      if (notifyNew && newUnread > prevUnread) {
        playAlertChime();
        showToast(
          `🔔 Nuova occasione di incarico arrivata!`,
          'Un cliente ha appena inviato una richiesta compatibile con un tuo proprietario.'
        );
      }
      lastUnreadCount = newUnread;

      renderAll();
      setSyncLabel('Cloud Attivo');
      return true;
    } catch (err) {
      if (String(err.message || '').includes('INVALID_PIN')) {
        adminUnlocked = false;
        adminPin = '';
        sessionStorage.removeItem(SESSION_PIN_KEY);
        stopPolling();
        if (!silent) {
          document.getElementById('pin-error').classList.remove('hidden');
        }
        renderAll();
        return false;
      }
      setSyncLabel('Offline / Riprova');
      if (!silent) {
        showToast('Errore connessione Supabase', 'Controlla la rete e riprova.');
      }
      return false;
    } finally {
      isSyncing = false;
    }
  }

  function setSyncLabel(text) {
    const el = document.getElementById('sync-cloud-label');
    if (el) el.textContent = text;
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (adminUnlocked && adminPin && !document.hidden) {
        refreshAdminState({ silent: true, notifyNew: true });
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ========================================================================
  // UTILITIES
  // ========================================================================
  function normalizeText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatEuro(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '—';
    return new Intl.NumberFormat('it-IT', {
      style: 'currency',
      currency: 'EUR',
      maximumFractionDigits: 0,
    }).format(n);
  }

  function formatDate(ts) {
    if (!ts) return '';
    return new Intl.DateTimeFormat('it-IT', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function cleanPhoneForTel(phone) {
    return String(phone || '').replace(/[^\d+]/g, '');
  }

  function buildWhatsAppUrl(phone, message) {
    let digits = String(phone || '').replace(/\D/g, '');
    if (digits.length === 10 && digits.startsWith('3')) {
      digits = `39${digits}`;
    }
    return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
  }

  function playAlertChime() {
    if (!state.settings.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      [659.25, 880].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.12);
        gain.gain.setValueAtTime(0.001, now + idx * 0.12);
        gain.gain.exponentialRampToValueAtTime(0.11, now + idx * 0.12 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.12);
        osc.stop(now + idx * 0.12 + 0.3);
      });
    } catch {
      // Ignore browser autoplay block
    }
  }

  function showToast(title, subtitle = '') {
    const stack = document.getElementById('toast-stack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = `${escapeHtml(title)}${subtitle ? `<small>${escapeHtml(subtitle)}</small>` : ''}`;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 200ms ease';
      setTimeout(() => el.remove(), 220);
    }, 4400);
  }

  // ========================================================================
  // CLIENT-SIDE MATCH EVALUATION (Mirrors Postgres matching engine)
  // ========================================================================
  function zonesMatch(propZone, reqZone) {
    const p = normalizeText(propZone);
    const r = normalizeText(reqZone);
    if (!r) return true;
    if (!p) return false;
    if (p === r || p.includes(r) || r.includes(p)) return true;
    const rTokens = r.split(' ').filter((w) => w.length >= 3);
    const pTokens = p.split(' ').filter((w) => w.length >= 3);
    if (rTokens.length && pTokens.length) {
      return rTokens.some((tok) => pTokens.includes(tok));
    }
    return false;
  }

  function evaluateMatch(property, query) {
    if (property.status === 'venduta') {
      return { matched: false, tier: 'none', score: 0, criteria: [] };
    }

    const tolerancePct = Number(state.settings.tolerancePct ?? 10);
    const criteria = [];
    let score = 0;
    let maxScore = 0;

    // 1. ZONA (25)
    const hasZone = Boolean(normalizeText(query.zone));
    let zoneOk = true;
    if (hasZone) {
      maxScore += 25;
      zoneOk = zonesMatch(property.zone, query.zone);
      if (zoneOk) {
        score += 25;
        criteria.push({ label: `Zona: ${property.zone}`, ok: true });
      } else {
        criteria.push({ label: `Zona diversa (${property.zone})`, ok: false });
      }
    }

    // 2. PREZZO / OFFERTA (35)
    const budget = Number(query.budget);
    const targetPrice = Number(property.targetPrice);
    const minPrice = Number(property.minPrice) > 0 ? Number(property.minPrice) : targetPrice;
    const negotiableFloor = minPrice * (1 - tolerancePct / 100);
    let priceTier = 'perfect';
    let priceVerdict = 'Verifica cifra';
    let priceDelta = 0;

    if (budget > 0 && targetPrice > 0) {
      maxScore += 35;
      priceDelta = budget - targetPrice;
      if (budget >= targetPrice) {
        score += 35;
        priceTier = 'perfect';
        priceVerdict = priceDelta === 0
          ? 'Offerta esatta sulla cifra richiesta!'
          : `Offerta +${formatEuro(priceDelta)} sopra la cifra!`;
        criteria.push({ label: 'Offerta copre richiesta proprietario', ok: true });
      } else if (budget >= minPrice) {
        score += 32;
        priceTier = 'acceptable';
        priceVerdict = 'Offerta sopra il minimo accettabile!';
        criteria.push({ label: 'Entro il minimo accettabile', ok: true });
      } else if (budget >= negotiableFloor) {
        score += 22;
        priceTier = 'negotiable';
        const gap = targetPrice - budget;
        priceVerdict = `Trattabile (-${formatEuro(gap)})`;
        criteria.push({ label: `Trattabile (-${formatEuro(gap)})`, ok: false, warn: true });
      } else {
        priceTier = 'low';
        priceVerdict = `Sotto soglia (-${formatEuro(minPrice - budget)})`;
        criteria.push({ label: 'Offerta sotto soglia minima', ok: false });
      }
    }

    // 3. STANZE (18)
    const reqRooms = Number(query.rooms);
    const propRooms = Number(property.rooms);
    let roomsOk = true;
    if (reqRooms > 0) {
      maxScore += 18;
      if (propRooms === reqRooms) {
        score += 18;
        criteria.push({ label: `${propRooms} stanze esatte`, ok: true });
      } else if (propRooms > reqRooms && propRooms <= reqRooms + 1) {
        score += 15;
        criteria.push({ label: `${propRooms} stanze (+1 extra)`, ok: true });
      } else if (Math.abs(propRooms - reqRooms) === 1) {
        score += 9;
        roomsOk = false;
        criteria.push({ label: `${propRooms} stanze (richieste ${reqRooms})`, ok: false, warn: true });
      } else {
        roomsOk = false;
        criteria.push({ label: `${propRooms} stanze (richieste ${reqRooms})`, ok: false });
      }
    }

    // 4. PIANI (12)
    const reqFloors = query.floors && query.floors !== 'indifferente' ? Number(query.floors) : 0;
    const propFloors = Number(property.floors);
    if (reqFloors > 0) {
      maxScore += 12;
      if (propFloors === reqFloors) {
        score += 12;
        criteria.push({ label: `${propFloors} ${propFloors === 1 ? 'piano' : 'piani'}`, ok: true });
      } else if (Math.abs(propFloors - reqFloors) === 1) {
        score += 6;
        criteria.push({ label: `${propFloors} ${propFloors === 1 ? 'piano' : 'piani'} (richiesti ${reqFloors})`, ok: false, warn: true });
      } else {
        criteria.push({ label: `${propFloors} piani (richiesti ${reqFloors})`, ok: false });
      }
    }

    // 5. CONDIZIONI (10)
    const reqCond = query.condition && query.condition !== 'indifferente' ? query.condition : '';
    if (reqCond) {
      maxScore += 10;
      const condMatches =
        property.condition === reqCond ||
        (reqCond === 'ristrutturata' && property.condition === 'nuova') ||
        (reqCond === 'buono_stato' && (property.condition === 'ristrutturata' || property.condition === 'nuova'));
      if (condMatches) {
        score += 10;
        criteria.push({ label: CONDITION_LABELS[property.condition] || property.condition, ok: true });
      } else {
        score += 2;
        criteria.push({
          label: `Stato: ${CONDITION_LABELS[property.condition] || property.condition}`,
          ok: false,
          warn: true,
        });
      }
    }

    // 6. EXTRA (mq + features)
    if (Number(query.minSqm) > 0 && Number(property.sqm) > 0) {
      if (Number(property.sqm) >= Number(query.minSqm)) {
        criteria.push({ label: `${property.sqm} mq ✓`, ok: true });
      } else {
        criteria.push({ label: `${property.sqm} mq (min ${query.minSqm})`, ok: false, warn: true });
      }
    }

    if (Array.isArray(query.features) && query.features.length > 0) {
      const propFeats = Array.isArray(property.features) ? property.features : [];
      const common = query.features.filter((f) => propFeats.includes(f));
      if (common.length > 0) {
        criteria.push({ label: `Extra: ${common.join(', ')}`, ok: true });
      }
    }

    const pct = maxScore > 0 ? Math.round((score / maxScore) * 100) : 100;

    let tier = 'none';
    if (zoneOk && priceTier !== 'low') {
      if (pct >= 84 && (priceTier === 'perfect' || priceTier === 'acceptable') && roomsOk) {
        tier = 'perfect';
      } else if (pct >= 65) {
        tier = 'negotiable';
      }
    }

    return {
      matched: tier !== 'none',
      tier,
      score: pct,
      priceTier,
      priceVerdict,
      priceDelta,
      criteria,
    };
  }

  function getActiveDeals() {
    const list = [];
    for (const key of Object.keys(state.deals)) {
      const deal = state.deals[key];
      const prop = state.properties.find((p) => p.id === deal.propertyId);
      const req = state.requests.find((r) => r.id === deal.requestId);
      if (!prop || !req) continue;
      const evaluation = evaluateMatch(prop, req);
      if (evaluation.matched || ['contattato', 'incarico', 'venduta'].includes(deal.status)) {
        list.push({ deal, prop, req, evaluation });
      }
    }
    return list.sort((a, b) => {
      if (a.deal.unread !== b.deal.unread) return a.deal.unread ? -1 : 1;
      if (b.evaluation.score !== a.evaluation.score) return b.evaluation.score - a.evaluation.score;
      return (b.deal.createdAt || 0) - (a.deal.createdAt || 0);
    });
  }

  function getMatchesForProperty(propId) {
    return getActiveDeals().filter((x) => x.prop.id === propId && x.deal.status !== 'archiviato');
  }

  function getMatchesForRequest(reqId) {
    return getActiveDeals().filter((x) => x.req.id === reqId && x.deal.status !== 'archiviato');
  }

  // ========================================================================
  // RENDERING
  // ========================================================================
  function renderAll() {
    renderBrandHeader();
    renderZonesDatalist();
    renderAlertBadges();
    renderViews();

    if (currentMode === 'admin' && adminUnlocked) {
      renderKpis();
      renderMatcher();
      renderAlerts();
      renderProperties();
      renderRequests();
      renderSettingsForm();
    }
  }

  function renderBrandHeader() {
    const name = state.settings.agencyName || 'GABETTI';
    document.getElementById('header-agency-name').textContent = name.toUpperCase();
    const clientLabel = document.getElementById('client-agency-label');
    if (clientLabel) clientLabel.textContent = name;
  }

  function renderZonesDatalist() {
    const zones = new Set(publicZones);
    state.properties.forEach((p) => p.zone && zones.add(p.zone.trim()));
    state.requests.forEach((r) => r.zone && zones.add(r.zone.trim()));
    const dl = document.getElementById('zones-datalist');
    dl.innerHTML = Array.from(zones)
      .sort()
      .map((z) => `<option value="${escapeHtml(z)}"></option>`)
      .join('');
  }

  function renderAlertBadges() {
    const deals = adminUnlocked ? getActiveDeals() : [];
    const unread = deals.filter((x) => x.deal.unread && x.deal.status !== 'archiviato');
    const count = unread.length;

    const topPill = document.getElementById('admin-alert-pill');
    const tabBadge = document.getElementById('tab-alerts-badge');
    const banner = document.getElementById('urgent-alert-banner');

    if (count > 0) {
      topPill.textContent = count;
      topPill.classList.remove('hidden');
      tabBadge.textContent = count;
      tabBadge.classList.remove('hidden');
    } else {
      topPill.classList.add('hidden');
      tabBadge.classList.add('hidden');
    }

    if (currentMode === 'admin' && adminUnlocked && count > 0 && currentTab !== 'alerts') {
      const top = unread[0];
      document.getElementById('urgent-banner-title').textContent =
        count === 1
          ? `Avviso Incarico: offerta compatibile per ${top.prop.ownerName}!`
          : `${count} nuovi avvisi di incarico pronti da gestire!`;
      document.getElementById('urgent-banner-text').textContent =
        `${top.req.clientName} offre ${formatEuro(top.req.budget)} in zona ${top.prop.zone} (proprietario venderebbe a ${formatEuro(top.prop.targetPrice)}).`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  function renderViews() {
    const vLock = document.getElementById('view-admin-lock');
    const vClient = document.getElementById('view-client');
    const vAdmin = document.getElementById('view-admin');
    const btnAdmin = document.getElementById('btn-mode-admin');
    const btnClient = document.getElementById('btn-mode-client');
    const btnLock = document.getElementById('btn-lock-admin');
    const btnSync = document.getElementById('btn-sync-cloud');

    btnAdmin.classList.toggle('active', currentMode === 'admin');
    btnClient.classList.toggle('active', currentMode === 'client');

    vLock.classList.add('hidden');
    vClient.classList.add('hidden');
    vAdmin.classList.add('hidden');

    if (currentMode === 'client') {
      vClient.classList.remove('hidden');
      btnLock.classList.add('hidden');
      btnSync.classList.add('hidden');
    } else if (!adminUnlocked) {
      vLock.classList.remove('hidden');
      btnLock.classList.add('hidden');
      btnSync.classList.add('hidden');
      document.getElementById('pin-default-hint').classList.add('hidden');
    } else {
      vAdmin.classList.remove('hidden');
      btnLock.classList.remove('hidden');
      btnSync.classList.remove('hidden');
      document.querySelectorAll('.tab-btn').forEach((b) => {
        const active = b.dataset.tab === currentTab;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `panel-${currentTab}`);
      });
    }
  }

  function renderKpis() {
    const deals = getActiveDeals();
    const activeOpportunities = deals.filter((x) => ['nuovo', 'contattato'].includes(x.deal.status));
    const unreadCount = deals.filter((x) => x.deal.unread && x.deal.status !== 'archiviato').length;
    const mandatesCount =
      deals.filter((x) => ['incarico', 'venduta'].includes(x.deal.status)).length +
      state.properties.filter((p) => p.status === 'incarico' || p.status === 'venduta').length;

    document.getElementById('stat-alerts').textContent = activeOpportunities.length;
    document.getElementById('stat-alerts-sub').textContent =
      unreadCount > 0 ? `${unreadCount} non ${unreadCount === 1 ? 'letto' : 'letti'} — chiama ora!` : 'Match pronti da chiamare';
    document.getElementById('kpi-alerts').classList.toggle('kpi-active-alert', unreadCount > 0);

    document.getElementById('stat-properties').textContent = state.properties.filter((p) => p.status !== 'venduta').length;
    document.getElementById('stat-requests').textContent = state.requests.length;
    document.getElementById('stat-mandates').textContent = mandatesCount;
  }

  // ---- TAB 1: VERIFICA AL VOLO ----
  function getMatcherQuery() {
    return {
      zone: document.getElementById('m-zone').value.trim(),
      budget: Number(document.getElementById('m-budget').value) || 0,
      rooms: document.getElementById('m-rooms').value,
      floors: document.getElementById('m-floors').value,
      condition: document.getElementById('m-condition').value,
    };
  }

  function renderMatcher() {
    const query = getMatcherQuery();
    const hasFilter = Boolean(
      query.zone || query.budget > 0 || query.rooms || query.floors !== 'indifferente' || query.condition !== 'indifferente'
    );

    const activeProps = state.properties.filter((p) => p.status !== 'venduta');
    const evaluated = activeProps
      .map((prop) => ({ prop, evalRes: evaluateMatch(prop, query) }))
      .filter((x) => (!hasFilter ? true : x.evalRes.matched))
      .sort((a, b) => b.evalRes.score - a.evalRes.score);

    const perfectCount = evaluated.filter((x) => x.evalRes.tier === 'perfect').length;
    const verdictBox = document.getElementById('matcher-verdict');
    const resultsBox = document.getElementById('matcher-results');

    if (!hasFilter) {
      verdictBox.innerHTML = `
        <div class="verdict-card verdict-empty">
          <div>
            <div class="verdict-title">Pronto per la verifica istantanea</div>
            <p>Inserisci zona, budget/offerta, stanze o piani qui sopra (es. <strong>Centro Storico • € 200.000 • 3 stanze • 2 piani</strong>): ti dico subito quali proprietari hanno una casa disponibile.</p>
          </div>
          <span class="tag">${activeProps.length} immobili attivi in archivio</span>
        </div>
      `;
    } else if (evaluated.length > 0) {
      const headline =
        perfectCount > 0
          ? `DISPONIBILE — ${perfectCount} ${perfectCount === 1 ? 'immobile pronto' : 'immobili pronti'} per l'incarico!`
          : `SOLUZIONE TRATTABILE — ${evaluated.length} ${evaluated.length === 1 ? 'immobile vicino' : 'immobili vicini'} alla richiesta`;
      verdictBox.innerHTML = `
        <div class="verdict-card">
          <div>
            <div class="verdict-title">✓ ${headline}</div>
            <p>Chiama subito il proprietario per prendere l'incarico oppure registra la richiesta del cliente per tracciare la trattativa.</p>
          </div>
          <button type="button" class="btn btn-wine" id="btn-save-query-as-request">+ Registra come Richiesta Cliente</button>
        </div>
      `;
    } else {
      verdictBox.innerHTML = `
        <div class="verdict-card verdict-empty">
          <div>
            <div class="verdict-title">Nessuna casa compatibile al momento</div>
            <p>Salva comunque questa richiesta cliente: appena aggiungerai un proprietario in linea, l'app ti avviserà automaticamente!</p>
          </div>
          <button type="button" class="btn btn-white" id="btn-save-query-as-request">+ Salva Richiesta in Attesa</button>
        </div>
      `;
    }

    const saveQueryBtn = document.getElementById('btn-save-query-as-request');
    if (saveQueryBtn) {
      saveQueryBtn.addEventListener('click', () => openRequestModal(null, query));
    }

    if (evaluated.length === 0) {
      resultsBox.innerHTML = `
        <div class="empty-state">
          <h3>${hasFilter ? 'Nessun immobile corrisponde a questi parametri' : 'Nessun proprietario in archivio'}</h3>
          <p>${
            hasFilter
              ? 'Prova ad ampliare la zona o il budget, oppure aggiungi un nuovo promemoria proprietario.'
              : 'Inizia inserendo il primo proprietario con la cifra a cui venderebbe la casa.'
          }</p>
          <button type="button" class="btn btn-white" data-action="open-new-property">+ Aggiungi Proprietario / Casa</button>
        </div>
      `;
      return;
    }

    resultsBox.innerHTML = evaluated
      .map(({ prop, evalRes }) => {
        const waOwner = buildWhatsAppUrl(
          prop.phone,
          `Buongiorno ${prop.ownerName}, sono ${state.settings.agentName} (${state.settings.agencyName}). Ho una richiesta concreta${
            query.budget ? ` intorno a ${formatEuro(query.budget)}` : ''
          } per un immobile in zona ${prop.zone}. Possiamo sentirci per valutare l'incarico?`
        );
        return `
          <article class="item-card ${evalRes.tier === 'perfect' && hasFilter ? 'card-featured' : ''}">
            <div class="card-top-row">
              <span class="tag ${evalRes.tier === 'perfect' && hasFilter ? 'tag-solid' : ''}">
                ${
                  hasFilter
                    ? evalRes.tier === 'perfect'
                      ? `✓ DISPONIBILE • ${evalRes.score}%`
                      : `~ TRATTABILE • ${evalRes.score}%`
                    : PROPERTY_STATUS_LABELS[prop.status] || prop.status
                }
              </span>
              <span class="tag">${escapeHtml(prop.zone)}</span>
            </div>

            <div class="price-block">
              <div>
                <span class="price-label">Venderebbe a</span>
                <div class="price-main">${formatEuro(prop.targetPrice)}</div>
              </div>
              <div style="text-align:right">
                ${prop.minPrice ? `<span class="price-min">Minimo: ${formatEuro(prop.minPrice)}</span><br/>` : ''}
                ${hasFilter && query.budget ? `<span class="tag tag-solid">${escapeHtml(evalRes.priceVerdict)}</span>` : ''}
              </div>
            </div>

            <div class="owner-box">
              <div>
                <div class="owner-name">${escapeHtml(prop.ownerName)}</div>
                <a class="owner-phone" href="tel:${cleanPhoneForTel(prop.phone)}">${escapeHtml(prop.phone)}</a>
              </div>
              <span class="tag">${PROPERTY_STATUS_LABELS[prop.status] || prop.status}</span>
            </div>

            <div class="specs-row">
              <span class="spec-chip">${prop.rooms} ${Number(prop.rooms) === 1 ? 'stanza' : 'stanze'}</span>
              <span class="spec-chip">${prop.floors} ${Number(prop.floors) === 1 ? 'piano' : 'piani'}</span>
              <span class="spec-chip">${CONDITION_LABELS[prop.condition] || prop.condition}</span>
              ${prop.sqm ? `<span class="spec-chip">${prop.sqm} mq</span>` : ''}
              ${(prop.features || []).map((f) => `<span class="spec-chip">${escapeHtml(f)}</span>`).join('')}
            </div>

            ${prop.notes ? `<div class="notes-box">${escapeHtml(prop.notes)}</div>` : ''}

            <div class="card-actions">
              <div class="action-group">
                <a class="btn btn-white btn-sm" href="tel:${cleanPhoneForTel(prop.phone)}">Chiama</a>
                <a class="btn btn-outline btn-sm" href="${waOwner}" target="_blank" rel="noopener">WhatsApp Incarico</a>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-edit-property="${prop.id}">Modifica</button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---- TAB 2: AVVISI & MATCH ----
  function renderAlerts() {
    const container = document.getElementById('alerts-list');
    let deals = getActiveDeals();

    if (currentAlertFilter !== 'all') {
      deals = deals.filter((x) => x.deal.status === currentAlertFilter);
    } else {
      deals = deals.filter((x) => x.deal.status !== 'archiviato');
    }

    if (deals.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>Nessun avviso in questa categoria</h3>
          <p>Appena arriva una richiesta cliente (anche dal suo telefono tramite il link pubblico) con caratteristiche e cifra compatibili, l'avviso per prendere l'incarico apparirà automaticamente qui.</p>
          <button type="button" class="btn btn-white" data-action="switch-client-form">Prova a inviare una Richiesta Cliente</button>
        </div>
      `;
      return;
    }

    container.innerHTML = deals
      .map(({ deal, prop, req, evaluation }) => {
        const waOwner = buildWhatsAppUrl(
          prop.phone,
          `Buongiorno ${prop.ownerName}, sono ${state.settings.agentName} di ${state.settings.agencyName}. Ho un acquirente pronto (${req.clientName}) con un budget di ${formatEuro(req.budget)} interessato a una casa come la sua in zona ${prop.zone}. Possiamo vederci per formalizzare l'incarico?`
        );
        const waClient = buildWhatsAppUrl(
          req.phone,
          `Buongiorno ${req.clientName}, sono ${state.settings.agentName} di ${state.settings.agencyName}. Abbiamo una possibile soluzione in zona ${prop.zone} in linea con la sua richiesta da ${formatEuro(req.budget)}. Quando possiamo sentirci?`
        );

        const matchLabel =
          evaluation.tier === 'perfect'
            ? `★ OCCASIONE INCARICO • MATCH ${evaluation.score}%`
            : `~ POSSIBILE TRATTATIVA • MATCH ${evaluation.score}%`;

        return `
          <article class="deal-card ${deal.unread ? 'deal-unread' : ''}" data-deal-key="${deal.key}">
            <div class="deal-header">
              <div class="deal-header-left">
                ${deal.unread ? `<span class="tag tag-solid">NUOVO AVVISO</span>` : ''}
                <span class="tag ${evaluation.tier === 'perfect' ? 'tag-solid' : ''}">${matchLabel}</span>
                <span class="muted">${formatDate(deal.createdAt)}</span>
              </div>
              <div class="action-group">
                <select class="deal-status-select" data-deal-status="${deal.key}" aria-label="Stato incarico">
                  ${Object.entries(DEAL_STATUS_LABELS)
                    .map(([val, lbl]) => `<option value="${val}" ${deal.status === val ? 'selected' : ''}>${lbl}</option>`)
                    .join('')}
                </select>
              </div>
            </div>

            <div class="deal-bridge">
              <div class="deal-side">
                <span class="eyebrow">PROPRIETARIO — PRENDI INCARICO</span>
                <div class="owner-name">${escapeHtml(prop.ownerName)}</div>
                <a class="owner-phone" href="tel:${cleanPhoneForTel(prop.phone)}">${escapeHtml(prop.phone)}</a>
                <div>
                  <span class="price-label">Venderebbe a</span>
                  <div class="price-main">${formatEuro(prop.targetPrice)}</div>
                  ${prop.minPrice ? `<span class="price-min">Minimo: ${formatEuro(prop.minPrice)}</span>` : ''}
                </div>
                <div class="specs-row">
                  <span class="spec-chip">${escapeHtml(prop.zone)}</span>
                  <span class="spec-chip">${prop.rooms} stanze</span>
                  <span class="spec-chip">${prop.floors} ${Number(prop.floors) === 1 ? 'piano' : 'piani'}</span>
                  <span class="spec-chip">${CONDITION_LABELS[prop.condition] || prop.condition}</span>
                </div>
                ${prop.notes ? `<p class="muted">${escapeHtml(prop.notes)}</p>` : ''}
                <div class="action-group" style="margin-top:auto;padding-top:0.5rem;">
                  <a class="btn btn-white btn-sm" href="tel:${cleanPhoneForTel(prop.phone)}">Chiama Proprietario</a>
                  <a class="btn btn-outline btn-sm" href="${waOwner}" target="_blank" rel="noopener">WhatsApp Incarico</a>
                </div>
              </div>

              <div class="deal-center">
                <div class="bridge-circle" aria-hidden="true">⇄</div>
                <div class="bridge-verdict">${escapeHtml(evaluation.priceVerdict)}</div>
                <span class="tag">${PROPERTY_STATUS_LABELS[prop.status] || prop.status}</span>
              </div>

              <div class="deal-side deal-side-inverted">
                <span class="eyebrow">CLIENTE ACQUIRENTE</span>
                <div class="owner-name">${escapeHtml(req.clientName)}</div>
                <a class="owner-phone" href="tel:${cleanPhoneForTel(req.phone)}">${escapeHtml(req.phone)}</a>
                <div>
                  <span class="eyebrow" style="margin:0;">OFFERTA / BUDGET</span>
                  <div class="price-main">${formatEuro(req.budget)}</div>
                </div>
                <div class="specs-row">
                  <span class="spec-chip">${escapeHtml(req.zone)}</span>
                  <span class="spec-chip">${req.rooms} stanze</span>
                  <span class="spec-chip">${req.floors === 'indifferente' ? 'Piani indiff.' : `${req.floors} ${Number(req.floors) === 1 ? 'piano' : 'piani'}`}</span>
                  <span class="spec-chip">${CONDITION_LABELS[req.condition] || req.condition}</span>
                </div>
                ${req.notes ? `<p style="font-size:0.84rem;">${escapeHtml(req.notes)}</p>` : ''}
                <div class="action-group" style="margin-top:auto;padding-top:0.5rem;">
                  <a class="btn btn-wine btn-sm" href="tel:${cleanPhoneForTel(req.phone)}">Chiama Cliente</a>
                  <a class="btn btn-outline-wine btn-sm" href="${waClient}" target="_blank" rel="noopener">WhatsApp Cliente</a>
                </div>
              </div>
            </div>

            <div class="criteria-row">
              ${evaluation.criteria
                .map(
                  (c) => `<span class="crit-pill ${c.ok ? 'crit-ok' : 'crit-warn'}">${c.ok ? '✓' : '~'} ${escapeHtml(c.label)}</span>`
                )
                .join('')}
            </div>

            <div class="deal-note-row">
              <input type="text" value="${escapeHtml(deal.notes || '')}" placeholder="Annota esito chiamata, appuntamento incarico o trattativa..." data-deal-note="${deal.key}" />
              ${deal.unread ? `<button type="button" class="btn btn-outline btn-sm" data-mark-read="${deal.key}">Segna letto</button>` : ''}
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---- TAB 3: PROPRIETARI & CASE ----
  function renderProperties() {
    const search = normalizeText(document.getElementById('search-properties').value);
    const statusFilter = document.getElementById('filter-property-status').value;
    const container = document.getElementById('properties-list');

    const filtered = state.properties
      .filter((p) => {
        if (statusFilter !== 'all' && p.status !== statusFilter) return false;
        if (!search) return true;
        const blob = normalizeText(`${p.ownerName} ${p.phone} ${p.zone} ${p.notes} ${(p.features || []).join(' ')}`);
        return blob.includes(search);
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>Nessun proprietario trovato</h3>
          <p>Aggiungi il promemoria di un proprietario con zona, telefono, caratteristiche e cifra a cui venderebbe la casa.</p>
          <button type="button" class="btn btn-white" data-action="open-new-property">+ Aggiungi Proprietario / Casa</button>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((prop) => {
        const matches = getMatchesForProperty(prop.id);
        return `
          <article class="item-card ${matches.length > 0 ? 'card-featured' : ''}">
            <div class="card-top-row">
              <span class="tag">${PROPERTY_STATUS_LABELS[prop.status] || prop.status}</span>
              ${
                matches.length > 0
                  ? `<button type="button" class="tag tag-solid tag-clickable" data-goto-tab="alerts">🔔 ${matches.length} ${
                      matches.length === 1 ? 'Cliente Compatibile' : 'Clienti Compatibili'
                    }</button>`
                  : `<span class="tag">${escapeHtml(prop.zone)}</span>`
              }
            </div>

            <div class="owner-box">
              <div>
                <div class="owner-name">${escapeHtml(prop.ownerName)}</div>
                <a class="owner-phone" href="tel:${cleanPhoneForTel(prop.phone)}">${escapeHtml(prop.phone)}</a>
              </div>
              <span class="tag">${escapeHtml(prop.zone)}</span>
            </div>

            <div class="price-block">
              <div>
                <span class="price-label">Venderebbe a</span>
                <div class="price-main">${formatEuro(prop.targetPrice)}</div>
              </div>
              ${prop.minPrice ? `<span class="price-min">Minimo: ${formatEuro(prop.minPrice)}</span>` : ''}
            </div>

            <div class="specs-row">
              <span class="spec-chip">${prop.rooms} ${Number(prop.rooms) === 1 ? 'stanza' : 'stanze'}</span>
              <span class="spec-chip">${prop.floors} ${Number(prop.floors) === 1 ? 'piano' : 'piani'}</span>
              <span class="spec-chip">${CONDITION_LABELS[prop.condition] || prop.condition}</span>
              ${prop.sqm ? `<span class="spec-chip">${prop.sqm} mq</span>` : ''}
              ${(prop.features || []).map((f) => `<span class="spec-chip">${escapeHtml(f)}</span>`).join('')}
            </div>

            ${prop.notes ? `<div class="notes-box">${escapeHtml(prop.notes)}</div>` : ''}

            <div class="card-actions">
              <div class="action-group">
                <a class="btn btn-white btn-sm" href="tel:${cleanPhoneForTel(prop.phone)}">Chiama</a>
                <button type="button" class="btn btn-outline btn-sm" data-edit-property="${prop.id}">Modifica</button>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-delete-property="${prop.id}">Elimina</button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---- TAB 4: RICHIESTE CLIENTI ----
  function renderRequests() {
    const search = normalizeText(document.getElementById('search-requests').value);
    const matchFilter = document.getElementById('filter-request-match').value;
    const container = document.getElementById('requests-list');

    const filtered = state.requests
      .filter((r) => {
        const matches = getMatchesForRequest(r.id);
        if (matchFilter === 'matched' && matches.length === 0) return false;
        if (matchFilter === 'waiting' && matches.length > 0) return false;
        if (!search) return true;
        const blob = normalizeText(`${r.clientName} ${r.phone} ${r.zone} ${r.notes} ${(r.features || []).join(' ')}`);
        return blob.includes(search);
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>Nessuna richiesta cliente trovata</h3>
          <p>Inserisci una nuova richiesta o condividi il link dell'Area Clienti per raccogliere richieste direttamente dagli smartphone degli acquirenti.</p>
          <button type="button" class="btn btn-white" data-action="open-new-request">+ Nuova Richiesta Cliente</button>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((req) => {
        const matches = getMatchesForRequest(req.id);
        return `
          <article class="item-card ${matches.length > 0 ? 'card-featured' : ''}">
            <div class="card-top-row">
              <span class="tag">${req.source === 'client' ? 'Da Modulo Clienti' : 'Inserita da Agenzia'}</span>
              ${
                matches.length > 0
                  ? `<button type="button" class="tag tag-solid tag-clickable" data-goto-tab="alerts">✓ ${matches.length} ${
                      matches.length === 1 ? 'Casa Disponibile' : 'Case Disponibili'
                    }</button>`
                  : `<span class="tag">In attesa di casa</span>`
              }
            </div>

            <div class="owner-box">
              <div>
                <div class="owner-name">${escapeHtml(req.clientName)}</div>
                <a class="owner-phone" href="tel:${cleanPhoneForTel(req.phone)}">${escapeHtml(req.phone)}</a>
              </div>
              <span class="muted">${formatDate(req.createdAt)}</span>
            </div>

            <div class="price-block">
              <div>
                <span class="price-label">Budget / Offerta</span>
                <div class="price-main">${formatEuro(req.budget)}</div>
              </div>
              <span class="tag">${escapeHtml(req.zone)}</span>
            </div>

            <div class="specs-row">
              <span class="spec-chip">${req.rooms} ${Number(req.rooms) === 1 ? 'stanza' : 'stanze'}</span>
              <span class="spec-chip">${req.floors === 'indifferente' ? 'Piani: indifferente' : `${req.floors} ${Number(req.floors) === 1 ? 'piano' : 'piani'}`}</span>
              <span class="spec-chip">${CONDITION_LABELS[req.condition] || req.condition}</span>
              ${req.minSqm ? `<span class="spec-chip">Min ${req.minSqm} mq</span>` : ''}
              ${(req.features || []).map((f) => `<span class="spec-chip">${escapeHtml(f)}</span>`).join('')}
            </div>

            ${req.notes ? `<div class="notes-box">${escapeHtml(req.notes)}</div>` : ''}

            <div class="card-actions">
              <div class="action-group">
                <a class="btn btn-white btn-sm" href="tel:${cleanPhoneForTel(req.phone)}">Chiama</a>
                <button type="button" class="btn btn-outline btn-sm" data-edit-request="${req.id}">Modifica</button>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-delete-request="${req.id}">Elimina</button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---- TAB 5: IMPOSTAZIONI ----
  function renderSettingsForm() {
    document.getElementById('s-agency').value = state.settings.agencyName || 'GABETTI';
    document.getElementById('s-agent').value = state.settings.agentName || '';
    document.getElementById('s-tolerance').value = state.settings.tolerancePct ?? 10;
    document.getElementById('s-pin').value = '';
    document.getElementById('s-sound').checked = Boolean(state.settings.soundEnabled);
  }

  // ========================================================================
  // MODALS HELPERS
  // ========================================================================
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  function setFeatureCheckboxes(containerId, values = []) {
    document.querySelectorAll(`#${containerId} input[type="checkbox"]`).forEach((cb) => {
      cb.checked = values.includes(cb.value);
    });
  }

  function getFeatureCheckboxes(containerId) {
    return Array.from(document.querySelectorAll(`#${containerId} input[type="checkbox"]:checked`)).map((cb) => cb.value);
  }

  function openPropertyModal(propId = null) {
    const form = document.getElementById('form-property');
    form.reset();
    document.getElementById('p-id').value = '';
    setFeatureCheckboxes('p-features', []);

    if (propId) {
      const prop = state.properties.find((p) => p.id === propId);
      if (!prop) return;
      document.getElementById('modal-property-title').textContent = 'Modifica Promemoria Proprietario';
      document.getElementById('p-id').value = prop.id;
      document.getElementById('p-owner').value = prop.ownerName || '';
      document.getElementById('p-phone').value = prop.phone || '';
      document.getElementById('p-zone').value = prop.zone || '';
      document.getElementById('p-status').value = prop.status || 'disponibile_offerta';
      document.getElementById('p-price').value = prop.targetPrice || '';
      document.getElementById('p-min-price').value = prop.minPrice || '';
      document.getElementById('p-rooms').value = String(prop.rooms || 3);
      document.getElementById('p-floors').value = String(prop.floors || 2);
      document.getElementById('p-sqm').value = prop.sqm || '';
      document.getElementById('p-condition').value = prop.condition || 'ristrutturata';
      document.getElementById('p-notes').value = prop.notes || '';
      setFeatureCheckboxes('p-features', prop.features || []);
    } else {
      document.getElementById('modal-property-title').textContent = 'Nuovo Proprietario / Immobile';
    }
    openModal('modal-property');
  }

  function openRequestModal(reqId = null, prefillQuery = null) {
    const form = document.getElementById('form-request-admin');
    form.reset();
    document.getElementById('r-id').value = '';
    setFeatureCheckboxes('r-features', []);

    if (reqId) {
      const req = state.requests.find((r) => r.id === reqId);
      if (!req) return;
      document.getElementById('modal-request-title').textContent = 'Modifica Richiesta Cliente';
      document.getElementById('r-id').value = req.id;
      document.getElementById('r-name').value = req.clientName || '';
      document.getElementById('r-phone').value = req.phone || '';
      document.getElementById('r-zone').value = req.zone || '';
      document.getElementById('r-budget').value = req.budget || '';
      document.getElementById('r-rooms').value = String(req.rooms || 3);
      document.getElementById('r-floors').value = String(req.floors || 'indifferente');
      document.getElementById('r-sqm').value = req.minSqm || '';
      document.getElementById('r-condition').value = req.condition || 'ristrutturata';
      document.getElementById('r-notes').value = req.notes || '';
      setFeatureCheckboxes('r-features', req.features || []);
    } else {
      document.getElementById('modal-request-title').textContent = 'Nuova Richiesta Cliente';
      if (prefillQuery) {
        if (prefillQuery.zone) document.getElementById('r-zone').value = prefillQuery.zone;
        if (prefillQuery.budget) document.getElementById('r-budget').value = prefillQuery.budget;
        if (prefillQuery.rooms) document.getElementById('r-rooms').value = String(prefillQuery.rooms);
        if (prefillQuery.floors) document.getElementById('r-floors').value = String(prefillQuery.floors);
        if (prefillQuery.condition) document.getElementById('r-condition').value = prefillQuery.condition;
      }
    }
    openModal('modal-request');
  }

  // ========================================================================
  // PIN LOCK LOGIC (Server-side bcrypt verification via Supabase)
  // ========================================================================
  function updatePinDots() {
    const dots = document.querySelectorAll('#pin-dots span');
    dots.forEach((d, idx) => d.classList.toggle('filled', idx < pinBuffer.length));
  }

  async function handlePinKey(key) {
    const errEl = document.getElementById('pin-error');
    errEl.classList.add('hidden');

    if (key === 'clear') {
      pinBuffer = '';
      updatePinDots();
      return;
    }
    if (key === 'back') {
      pinBuffer = pinBuffer.slice(0, -1);
      updatePinDots();
      return;
    }
    if (!/^\d$/.test(key) || pinBuffer.length >= 4) return;

    pinBuffer += key;
    updatePinDots();

    if (pinBuffer.length === 4) {
      const attempt = pinBuffer;
      adminPin = attempt;
      const ok = await refreshAdminState({ silent: false, notifyNew: false });
      pinBuffer = '';
      updatePinDots();

      if (ok) {
        startPolling();
        showToast('Accesso Admin sbloccato', 'Sincronizzato in tempo reale con Supabase Cloud.');
      } else {
        adminPin = '';
      }
    }
  }

  // ========================================================================
  // NAVIGATION & ACTIONS
  // ========================================================================
  function switchMode(mode) {
    currentMode = mode;
    if (mode === 'admin' && adminUnlocked) {
      refreshAdminState({ silent: true, notifyNew: true });
    }
    renderAll();
  }

  function switchTab(tab) {
    currentTab = tab;
    renderAll();
  }

  function bindEvents() {
    // Mode switcher
    document.getElementById('btn-mode-admin').addEventListener('click', () => switchMode('admin'));
    document.getElementById('btn-mode-client').addEventListener('click', () => {
      document.getElementById('client-success-box').classList.add('hidden');
      document.getElementById('form-client-request').classList.remove('hidden');
      switchMode('client');
    });
    document.getElementById('brand-home').addEventListener('click', () => {
      if (currentMode === 'admin' && adminUnlocked) switchTab('matcher');
    });

    // Manual Cloud Sync button
    document.getElementById('btn-sync-cloud').addEventListener('click', async () => {
      const ok = await refreshAdminState({ silent: false, notifyNew: true });
      if (ok) showToast('Dati aggiornati dal cloud');
    });

    // Refresh when returning to browser tab
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && adminUnlocked && adminPin) {
        refreshAdminState({ silent: true, notifyNew: true });
      }
    });

    // Lock admin
    document.getElementById('btn-lock-admin').addEventListener('click', () => {
      adminUnlocked = false;
      adminPin = '';
      sessionStorage.removeItem(SESSION_PIN_KEY);
      stopPolling();
      state.properties = [];
      state.requests = [];
      state.deals = {};
      lastUnreadCount = 0;
      pinBuffer = '';
      updatePinDots();
      renderAll();
      showToast('Area Admin bloccata');
    });

    // Share / City Launch modal (QR Code + WhatsApp + Public Link)
    function getPublicBaseUrl() {
      const url = new URL(window.location.href);
      url.search = '';
      url.hash = '';
      return url.toString();
    }

    function openShareModal() {
      const publicUrl = getPublicBaseUrl();
      const adminUrl = `${publicUrl}?mode=admin`;
      const agency = state.settings.agencyName || 'Gabetti';

      document.getElementById('share-public-url').value = publicUrl;
      document.getElementById('share-admin-url').value = adminUrl;
      document.getElementById('share-qr-img').src =
        `https://api.qrserver.com/v1/create-qr-code/?size=280x280&margin=6&color=7B0B24&bgcolor=FFFFFF&data=${encodeURIComponent(publicUrl)}`;

      const waText = `Cerchi casa? Inserisci gratuitamente zona, budget e caratteristiche sull'app ${agency}: verifichiamo subito se abbiamo una soluzione riservata per te!\n${publicUrl}`;
      document.getElementById('btn-share-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(waText)}`;

      const nativeBtn = document.getElementById('btn-native-share');
      nativeBtn.classList.toggle('hidden', typeof navigator.share !== 'function');

      document.getElementById('share-admin-box').classList.toggle('hidden', !adminUnlocked);
      openModal('modal-share');
    }

    document.getElementById('btn-share-client-link').addEventListener('click', openShareModal);

    document.getElementById('btn-copy-public-url').addEventListener('click', async () => {
      const link = document.getElementById('share-public-url').value;
      try {
        await navigator.clipboard.writeText(link);
        showToast('Link pubblico copiato!', 'Pronto da incollare su WhatsApp, Instagram, Facebook o Google.');
      } catch {
        prompt('Copia il link pubblico:', link);
      }
    });

    document.getElementById('btn-copy-admin-url').addEventListener('click', async () => {
      const link = document.getElementById('share-admin-url').value;
      try {
        await navigator.clipboard.writeText(link);
        showToast('Link Area Admin copiato!', 'Salvalo nei preferiti del tuo telefono.');
      } catch {
        prompt('Copia il link Area Admin:', link);
      }
    });

    document.getElementById('btn-native-share').addEventListener('click', async () => {
      const publicUrl = document.getElementById('share-public-url').value;
      const agency = state.settings.agencyName || 'Gabetti';
      try {
        await navigator.share({
          title: `${agency} — Dimmi la casa che cerchi`,
          text: `Cerchi casa? Inserisci zona, budget e caratteristiche sull'app ${agency}: verifichiamo subito la disponibilità riservata!`,
          url: publicUrl,
        });
      } catch {
        // User cancelled share sheet
      }
    });

    document.getElementById('btn-print-qr').addEventListener('click', () => {
      window.print();
    });

    // Urgent alert banner button
    document.getElementById('btn-open-alerts-banner').addEventListener('click', () => switchTab('alerts'));

    // PIN keypad & keyboard support
    document.getElementById('pin-keypad').addEventListener('click', (e) => {
      const btn = e.target.closest('.pin-key');
      if (btn) handlePinKey(btn.dataset.key);
    });
    document.addEventListener('keydown', (e) => {
      if (currentMode === 'admin' && !adminUnlocked) {
        if (/^\d$/.test(e.key)) handlePinKey(e.key);
        else if (e.key === 'Backspace') handlePinKey('back');
        else if (e.key === 'Escape') handlePinKey('clear');
      }
      if (e.key === 'Escape') {
        closeModal('modal-property');
        closeModal('modal-request');
        closeModal('modal-share');
      }
    });
    document.getElementById('btn-go-client-from-lock').addEventListener('click', () => switchMode('client'));

    // Admin tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Delegated clicks
    document.addEventListener('click', async (e) => {
      const gotoTab = e.target.closest('[data-goto-tab]');
      if (gotoTab) {
        switchTab(gotoTab.dataset.gotoTab);
        return;
      }

      const closeModalBtn = e.target.closest('[data-close-modal]');
      if (closeModalBtn) {
        closeModal(closeModalBtn.dataset.closeModal);
        return;
      }

      const editProp = e.target.closest('[data-edit-property]');
      if (editProp) {
        openPropertyModal(editProp.dataset.editProperty);
        return;
      }

      const delProp = e.target.closest('[data-delete-property]');
      if (delProp) {
        const id = delProp.dataset.deleteProperty;
        if (confirm('Vuoi eliminare questo promemoria proprietario dal database?')) {
          try {
            await rpc('admin_delete_property', { p_pin: adminPin, p_id: id });
            await refreshAdminState({ silent: true });
            showToast('Promemoria eliminato');
          } catch {
            showToast('Errore durante eliminazione');
          }
        }
        return;
      }

      const editReq = e.target.closest('[data-edit-request]');
      if (editReq) {
        openRequestModal(editReq.dataset.editRequest);
        return;
      }

      const delReq = e.target.closest('[data-delete-request]');
      if (delReq) {
        const id = delReq.dataset.deleteRequest;
        if (confirm('Vuoi eliminare questa richiesta cliente dal database?')) {
          try {
            await rpc('admin_delete_request', { p_pin: adminPin, p_id: id });
            await refreshAdminState({ silent: true });
            showToast('Richiesta eliminata');
          } catch {
            showToast('Errore durante eliminazione');
          }
        }
        return;
      }

      const markRead = e.target.closest('[data-mark-read]');
      if (markRead) {
        const key = markRead.dataset.markRead;
        try {
          await rpc('admin_update_deal', { p_pin: adminPin, p_deal_key: key, p_unread: false });
          await refreshAdminState({ silent: true });
        } catch {
          showToast('Errore aggiornamento avviso');
        }
        return;
      }

      const actionBtn = e.target.closest('[data-action]');
      if (actionBtn) {
        const act = actionBtn.dataset.action;
        if (act === 'open-new-property') openPropertyModal();
        if (act === 'open-new-request') openRequestModal();
        if (act === 'switch-client-form') switchMode('client');
      }
    });

    // Close modal on backdrop click
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.add('hidden');
      });
    });

    // Instant Matcher live inputs
    ['m-zone', 'm-budget', 'm-rooms', 'm-floors', 'm-condition'].forEach((id) => {
      const el = document.getElementById(id);
      el.addEventListener('input', renderMatcher);
      el.addEventListener('change', renderMatcher);
    });

    document.getElementById('btn-matcher-reset').addEventListener('click', () => {
      document.getElementById('m-zone').value = '';
      document.getElementById('m-budget').value = '';
      document.getElementById('m-rooms').value = '';
      document.getElementById('m-floors').value = 'indifferente';
      document.getElementById('m-condition').value = 'indifferente';
      renderMatcher();
    });

    document.getElementById('btn-quick-add-property').addEventListener('click', () => openPropertyModal());
    document.getElementById('btn-add-property').addEventListener('click', () => openPropertyModal());
    document.getElementById('btn-add-request-admin').addEventListener('click', () => openRequestModal());
    document.getElementById('btn-open-client-form-from-admin').addEventListener('click', () => switchMode('client'));

    // Property & Request search / filters
    document.getElementById('search-properties').addEventListener('input', renderProperties);
    document.getElementById('filter-property-status').addEventListener('change', renderProperties);
    document.getElementById('search-requests').addEventListener('input', renderRequests);
    document.getElementById('filter-request-match').addEventListener('change', renderRequests);

    // Alerts filters & actions
    document.getElementById('alerts-filter-pills').addEventListener('click', (e) => {
      const pill = e.target.closest('.pill');
      if (!pill) return;
      currentAlertFilter = pill.dataset.filter;
      document.querySelectorAll('#alerts-filter-pills .pill').forEach((p) => p.classList.toggle('active', p === pill));
      renderAlerts();
    });

    document.getElementById('btn-mark-all-read').addEventListener('click', async () => {
      try {
        await rpc('admin_mark_all_deals_read', { p_pin: adminPin });
        await refreshAdminState({ silent: true });
        showToast('Tutti gli avvisi segnati come letti');
      } catch {
        showToast('Errore aggiornamento avvisi');
      }
    });

    // Deal status change & deal notes
    document.getElementById('alerts-list').addEventListener('change', async (e) => {
      const sel = e.target.closest('[data-deal-status]');
      if (!sel) return;
      const key = sel.dataset.dealStatus;
      const newStatus = sel.value;
      try {
        await rpc('admin_update_deal', {
          p_pin: adminPin,
          p_deal_key: key,
          p_status: newStatus,
          p_unread: false,
        });
        await refreshAdminState({ silent: true });
        showToast(`Stato aggiornato: ${DEAL_STATUS_LABELS[newStatus]}`);
      } catch {
        showToast('Errore aggiornamento stato');
      }
    });

    document.getElementById('alerts-list').addEventListener('input', (e) => {
      const inp = e.target.closest('[data-deal-note]');
      if (!inp) return;
      const key = inp.dataset.dealNote;
      const val = inp.value;
      if (state.deals[key]) state.deals[key].notes = val;
      clearTimeout(noteDebounceTimers[key]);
      noteDebounceTimers[key] = setTimeout(() => {
        rpc('admin_update_deal', { p_pin: adminPin, p_deal_key: key, p_notes: val }).catch(() => {});
      }, 550);
    });

    // ---- SUBMIT: PROPERTY FORM ----
    document.getElementById('form-property').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('p-id').value;
      const ownerName = document.getElementById('p-owner').value.trim();
      const phone = document.getElementById('p-phone').value.trim();
      const zone = document.getElementById('p-zone').value.trim();
      const targetPrice = Number(document.getElementById('p-price').value);
      const minPriceVal = document.getElementById('p-min-price').value;
      const minPrice = minPriceVal ? Number(minPriceVal) : null;

      if (!ownerName || !phone || !zone || !targetPrice) {
        showToast('Compila i campi obbligatori', 'Proprietario, telefono, zona e cifra di vendita sono richiesti.');
        return;
      }

      const submitBtn = e.target.querySelector('button[type="submit"]');
      submitBtn.disabled = true;

      try {
        const res = await rpc('admin_upsert_property', {
          p_pin: adminPin,
          p_payload: {
            id: id || null,
            ownerName,
            phone,
            zone,
            status: document.getElementById('p-status').value,
            targetPrice,
            minPrice,
            rooms: Number(document.getElementById('p-rooms').value),
            floors: Number(document.getElementById('p-floors').value),
            sqm: Number(document.getElementById('p-sqm').value) || null,
            condition: document.getElementById('p-condition').value,
            features: getFeatureCheckboxes('p-features'),
            notes: document.getElementById('p-notes').value.trim(),
          },
        });

        closeModal('modal-property');
        await refreshAdminState({ silent: true });

        const newMatches = Number(res && res.newMatches) || 0;
        if (newMatches > 0) {
          playAlertChime();
          showToast(
            `🔔 ${newMatches} ${newMatches === 1 ? 'cliente compatibile trovato!' : 'clienti compatibili trovati!'}`,
            'Vai su "Avvisi & Match" per chiamare subito il proprietario e prendere l\'incarico.'
          );
        } else {
          showToast('Promemoria salvato sul cloud', `Ricorderò che ${ownerName} venderebbe a ${formatEuro(targetPrice)}.`);
        }
      } catch {
        showToast('Errore salvataggio', 'Verifica la connessione e riprova.');
      } finally {
        submitBtn.disabled = false;
      }
    });

    // ---- SUBMIT: ADMIN REQUEST FORM ----
    document.getElementById('form-request-admin').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('r-id').value;
      const clientName = document.getElementById('r-name').value.trim();
      const phone = document.getElementById('r-phone').value.trim();
      const zone = document.getElementById('r-zone').value.trim();
      const budget = Number(document.getElementById('r-budget').value);

      if (!clientName || !phone || !zone || !budget) {
        showToast('Compila i campi obbligatori', 'Nominativo, telefono, zona e budget sono richiesti.');
        return;
      }

      const submitBtn = e.target.querySelector('button[type="submit"]');
      submitBtn.disabled = true;

      try {
        const res = await rpc('admin_upsert_request', {
          p_pin: adminPin,
          p_payload: {
            id: id || null,
            clientName,
            phone,
            zone,
            budget,
            rooms: Number(document.getElementById('r-rooms').value),
            floors: document.getElementById('r-floors').value,
            minSqm: Number(document.getElementById('r-sqm').value) || null,
            condition: document.getElementById('r-condition').value,
            features: getFeatureCheckboxes('r-features'),
            notes: document.getElementById('r-notes').value.trim(),
          },
        });

        closeModal('modal-request');
        await refreshAdminState({ silent: true });

        const newMatches = Number(res && res.newMatches) || 0;
        if (newMatches > 0) {
          playAlertChime();
          showToast(
            `🔔 Casa disponibile per ${clientName}!`,
            'Avviso generato in "Avvisi & Match": chiama il proprietario per l\'incarico.'
          );
        } else {
          showToast('Richiesta salvata sul cloud', 'Ti avviserò appena entra una casa compatibile.');
        }
      } catch {
        showToast('Errore salvataggio richiesta');
      } finally {
        submitBtn.disabled = false;
      }
    });

    // ---- SUBMIT: PUBLIC CLIENT REQUEST FORM (Direct to Supabase!) ----
    document.getElementById('form-client-request').addEventListener('submit', async (e) => {
      e.preventDefault();
      const clientName = document.getElementById('c-name').value.trim();
      const phone = document.getElementById('c-phone').value.trim();
      const zone = document.getElementById('c-zone').value.trim();
      const budget = Number(document.getElementById('c-budget').value);
      const rooms = Number(document.getElementById('c-rooms').value);
      const floors = document.getElementById('c-floors').value;
      const minSqm = Number(document.getElementById('c-sqm').value) || null;
      const condition = document.querySelector('#form-client-request input[name="condition"]:checked')?.value || 'indifferente';
      const features = getFeatureCheckboxes('c-features');
      const notes = document.getElementById('c-notes').value.trim();

      if (!clientName || !phone || !zone || !budget || !rooms) {
        showToast('Completa i campi obbligatori', 'Inserisci nominativo, telefono, zona, budget e numero di stanze.');
        return;
      }

      const submitBtn = e.target.querySelector('button[type="submit"]');
      const origText = submitBtn.textContent;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Verifica disponibilità in corso...';

      try {
        const res = await rpc('submit_client_request', {
          p_payload: {
            clientName,
            phone,
            zone,
            budget,
            rooms,
            floors,
            minSqm,
            condition,
            features,
            notes,
          },
        });

        const availability = (res && res.availability) || 'none';
        const box = document.getElementById('client-success-box');
        const tag = document.getElementById('client-success-tag');
        const title = document.getElementById('client-success-title');
        const msg = document.getElementById('client-success-message');
        const summary = document.getElementById('client-success-summary');

        if (availability === 'perfect') {
          tag.textContent = 'DISPONIBILITÀ INDIVIDUATA';
          title.textContent = `Ottima notizia, ${clientName}!`;
          msg.textContent =
            'Abbiamo già individuato una possibile soluzione riservata in linea con le tue caratteristiche e il tuo budget. L’agenzia ha appena ricevuto l’avviso prioritario e ti contatterà a breve.';
        } else if (availability === 'negotiable') {
          tag.textContent = 'SOLUZIONI VICINE INDIVIDUATE';
          title.textContent = `Richiesta ricevuta, ${clientName}!`;
          msg.textContent =
            'Abbiamo trovato soluzioni molto vicine a ciò che cerchi. Il nostro consulente valuterà subito la migliore proposta e ti ricontatterà al numero indicato.';
        } else {
          tag.textContent = 'RICHIESTA REGISTRATA';
          title.textContent = `Grazie ${clientName}, richiesta salvata!`;
          msg.textContent =
            'La tua richiesta è ora attiva nel nostro archivio prioritario: appena si renderà disponibile un immobile con queste caratteristiche verrai contattato per primo.';
        }

        summary.innerHTML = [
          `Zona: ${zone}`,
          `Budget: ${formatEuro(budget)}`,
          `${rooms} ${rooms === 1 ? 'stanza' : 'stanze'}`,
          floors === 'indifferente' ? 'Piani: indifferente' : `${floors} ${floors === '1' ? 'piano' : 'piani'}`,
          CONDITION_LABELS[condition] || condition,
        ]
          .map((text) => `<span class="success-pill">${escapeHtml(text)}</span>`)
          .join('');

        document.getElementById('form-client-request').reset();
        document.getElementById('form-client-request').classList.add('hidden');
        box.classList.remove('hidden');
        window.scrollTo({ top: 0, behavior: 'smooth' });

        if (adminUnlocked && adminPin) {
          refreshAdminState({ silent: true, notifyNew: true });
        }
      } catch {
        showToast('Errore invio richiesta', 'Controlla la connessione internet e riprova.');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
      }
    });

    document.getElementById('btn-new-client-request').addEventListener('click', () => {
      document.getElementById('client-success-box').classList.add('hidden');
      document.getElementById('form-client-request').classList.remove('hidden');
    });

    document.getElementById('btn-switch-admin-after-submit').addEventListener('click', () => {
      currentTab = 'alerts';
      switchMode('admin');
    });

    // ---- SETTINGS & BACKUP ----
    document.getElementById('form-settings').addEventListener('submit', async (e) => {
      e.preventDefault();
      const newPinRaw = document.getElementById('s-pin').value.trim();
      if (newPinRaw && !/^\d{4}$/.test(newPinRaw)) {
        showToast('PIN non valido', 'Il nuovo PIN deve essere composto esattamente da 4 cifre numeriche.');
        return;
      }

      try {
        await rpc('admin_update_settings', {
          p_pin: adminPin,
          p_agency_name: document.getElementById('s-agency').value.trim() || 'GABETTI',
          p_agent_name: document.getElementById('s-agent').value.trim() || 'Consulente Gabetti',
          p_tolerance_pct: Math.max(0, Math.min(30, Number(document.getElementById('s-tolerance').value) || 0)),
          p_sound_enabled: document.getElementById('s-sound').checked,
          p_new_pin: newPinRaw || null,
        });

        if (newPinRaw) {
          adminPin = newPinRaw;
          sessionStorage.setItem(SESSION_PIN_KEY, adminPin);
        }

        await refreshAdminState({ silent: true });
        showToast('Impostazioni salvate su Supabase', newPinRaw ? 'Nuovo PIN aggiornato con sicurezza bcrypt.' : '');
      } catch {
        showToast('Errore salvataggio impostazioni');
      }
    });

    document.getElementById('btn-export-json').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `gabetti-match-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Backup esportato (.json)');
    });

    document.getElementById('input-import-json').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const imported = JSON.parse(String(reader.result));
          if (!Array.isArray(imported.properties) || !Array.isArray(imported.requests)) {
            throw new Error('Formato non valido');
          }
          showToast('Importazione sul cloud in corso...');
          for (const p of imported.properties) {
            await rpc('admin_upsert_property', {
              p_pin: adminPin,
              p_payload: { ...p, id: null },
            });
          }
          for (const r of imported.requests) {
            await rpc('admin_upsert_request', {
              p_pin: adminPin,
              p_payload: { ...r, id: null },
            });
          }
          await refreshAdminState({ silent: true });
          showToast('Backup importato su Supabase!');
        } catch {
          showToast('Errore importazione', 'Il file selezionato non è un backup valido.');
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.getElementById('btn-load-demo').addEventListener('click', async () => {
      if (!confirm('Vuoi ripristinare i dati dimostrativi sul database Supabase? I dati attuali verranno sostituiti.')) {
        return;
      }
      try {
        await rpc('admin_reset_data', { p_pin: adminPin, p_mode: 'demo' });
        await refreshAdminState({ silent: true });
        showToast('Dati dimostrativi caricati su Supabase');
      } catch {
        showToast('Errore caricamento demo');
      }
    });

    document.getElementById('btn-clear-all').addEventListener('click', async () => {
      if (!confirm('Vuoi svuotare tutti i proprietari, richieste e avvisi dal database Supabase per iniziare da zero?')) return;
      try {
        await rpc('admin_reset_data', { p_pin: adminPin, p_mode: 'clear' });
        await refreshAdminState({ silent: true });
        showToast('Archivio svuotato su Supabase', 'Pronto per inserire i tuoi immobili reali.');
      } catch {
        showToast('Errore svuotamento archivio');
      }
    });
  }

  // ========================================================================
  // BOOTSTRAP
  // ========================================================================
  async function init() {
    const params = new URLSearchParams(window.location.search);
    const modeParam = params.get('mode');
    if (modeParam === 'admin') {
      currentMode = 'admin';
    } else if (modeParam === 'client') {
      currentMode = 'client';
    } else if (adminPin) {
      currentMode = 'admin';
    } else {
      currentMode = 'client';
    }

    bindEvents();
    renderAll();
    await loadPublicInfo();

    if (adminPin) {
      const ok = await refreshAdminState({ silent: true, notifyNew: false });
      if (ok) startPolling();
    }

    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();

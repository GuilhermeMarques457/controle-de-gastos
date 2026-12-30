(() => {
  "use strict";
  const STORAGE_KEY = "meuDinheiro.v1";
  const LEGACY_SETTINGS_KEY = "meuDinheiro.jsonbin";
  const FIREBASE_SDK_VERSION = "13.4.0";
  const EXPENSE_CATEGORIES = [
    "Faculdade",
    "Serviços",
    "Moto/Carro",
    "Compras",
    "Lazer",
    "Comida",
    "Saúde",
    "Outros",
  ];
  const INCOME_CATEGORIES = [
    "Salário",
    "Horas Extras",
    "Investimentos",
    "Rendimentos",
    "Ressarcimento",
    "Outros",
  ];
  // Categorias que deixaram de ser sugeridas. Entradas antigas continuam
  // preservadas, mas essas opções não devem aparecer em novos lançamentos.
  const RETIRED_CATEGORIES = new Set([
    "Internet",
    "Moto",
    "Moto/Bike",
    "Remédio",
    "Remedio",
    "Gasolina",
    "Gazolina",
    "Ferias",
    "Férias",
    "Cartão",
    "Psicóloga",
    "Piscicologa",
    "psicologa",
    "Udemy",
  ]);
  const normalizeCategory = (category) =>
    String(category || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLocaleLowerCase("pt-BR");
  const retiredCategoryNames = new Set(
    [...RETIRED_CATEGORIES, "Gazolina"].map(normalizeCategory),
  );
  const isRetiredCategory = (category) =>
    retiredCategoryNames.has(normalizeCategory(category));
  const DEFAULT_CATEGORIES = [...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES];
  const COLORS = [
    "#4d9a7e",
    "#f0a084",
    "#7094c4",
    "#e0bc62",
    "#a487c7",
    "#63aeba",
    "#d67e91",
    "#8ca76b",
    "#e28c54",
    "#6c7e89",
    "#b09278",
    "#dc719c",
    "#688ac1",
    "#83ae9b",
  ];
  const MONTHS = [
    "janeiro",
    "fevereiro",
    "março",
    "abril",
    "maio",
    "junho",
    "julho",
    "agosto",
    "setembro",
    "outubro",
    "novembro",
    "dezembro",
  ];
  const $ = (selector) => document.querySelector(selector);
  let firebaseSdkPromise = null;
  let firebaseContext = null;
  let firebaseShadow = null;
  let firebaseWatchUnsubscribers = [];
  const localMonth = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  };
  const state = {
    entries: [],
    categories: [...DEFAULT_CATEGORIES],
    importedThrough: {},
    activeMonth: localMonth(),
    filters: { type: "all", month: "" },
    showAll: false,
    charts: {},
  };
  const money = (value, compact = false) =>
    new Intl.NumberFormat("pt-BR", {
      style: "currency",
      currency: "BRL",
      ...(compact ? { notation: "compact", maximumFractionDigits: 1 } : {}),
    }).format(value);
  const uid = () =>
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const escapeHtml = (text) =>
    String(text ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  function readLegacySettings() {
    try {
      return JSON.parse(localStorage.getItem(LEGACY_SETTINGS_KEY) || "{}");
    } catch {
      return {};
    }
  }
  function readLocal() {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return data && Array.isArray(data.entries) ? data : null;
    } catch {
      return null;
    }
  }
  async function boot() {
    const local = readLocal();
    if (local) {
      state.entries = local.entries;
      state.categories = mergeCategories(local.categories || []);
      state.importedThrough = mergeStatementCheckpoints(
        local.importedThrough,
        state.entries,
      );
      alignInitialMonth();
    }
    $("#auth-loading").hidden = false;
    $("#firebase-login-form").hidden = true;
    try {
      const response = await fetch("/.netlify/functions/firebase-config", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 503) {
        const missing = (payload.missing || []).map((key) => ({
          apiKey: "FIREBASE_API_KEY",
          authDomain: "FIREBASE_AUTH_DOMAIN",
          projectId: "FIREBASE_PROJECT_ID",
          appId: "FIREBASE_APP_ID",
        })[key]).filter(Boolean);
        throw Error(missing.length
          ? `Faltam variáveis do Firebase no Netlify (escopo Functions): ${missing.join(", ")}.`
          : "A configuração do Firebase está incompleta nas variáveis do Netlify (escopo Functions).");
      }
      if (response.status === 404)
        throw Error("A função de configuração Firebase não foi publicada no Netlify. Confira se netlify/functions/firebase-config.mjs entrou no deploy.");
      if (!response.ok) throw Error("A função Firebase do Netlify não respondeu corretamente. Publique um novo deploy e tente novamente.");
      const { firebaseConfig } = payload;
      if (!firebaseConfig) throw Error("Configuração Firebase indisponível.");
      firebaseContext = await createFirebaseContext(firebaseConfig);
      const user = await waitForFirebaseUser(firebaseContext);
      if (user) {
        await withTimeout(activateFirebaseUser(user), 20000);
        showAuthenticatedApp();
      } else {
        showLogin("Entre com sua conta para acessar seus dados sincronizados.");
      }
    } catch (error) {
      if (firebaseContext) firebaseContext.user = null;
      showLogin(error.code ? authErrorMessage(error) : error.message || "Não foi possível conectar ao Firebase.");
    }
    if (generateRecurringEntries()) {
      alignInitialMonth();
      await saveRecurringEntries();
    }
    render();
    bind();
  }
  function mergeCategories(items) {
    return [...new Set([...DEFAULT_CATEGORIES, ...items].filter(Boolean))];
  }
  function mergeStatementCheckpoints(checkpoints, entries = state.entries) {
    const merged = { ...inferStatementCheckpoints(entries) };
    for (const source of ["mercado-pago", "nubank"]) {
      const savedDate = checkpoints?.[source];
      if (/^\d{4}-\d{2}-\d{2}$/.test(savedDate || ""))
        merged[source] =
          merged[source] && merged[source] > savedDate
            ? merged[source]
            : savedDate;
    }
    return merged;
  }
  function inferStatementCheckpoints(entries = []) {
    const checkpoints = {};
    for (const entry of entries) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.date || "") ||
        !["Importado de extrato PDF", "Total de rendimentos do extrato PDF"].includes(entry.note)
      )
        continue;
      const operationIds = [
        entry.externalId,
        ...(entry.externalOperations || []).map((operation) => operation.id),
      ].filter(Boolean);
      const source =
        entry.importSource === "nubank" ||
        operationIds.some((id) => String(id).startsWith("nubank:"))
          ? "nubank"
          : "mercado-pago";
      if (!checkpoints[source] || entry.date > checkpoints[source])
        checkpoints[source] = entry.date;
    }
    return checkpoints;
  }
  function statementSource(entries) {
    return entries.some(
      (entry) =>
        entry.importSource === "nubank" ||
        String(entry.externalId || "").startsWith("nubank:") ||
        (entry.externalOperations || []).some((operation) =>
          String(operation.id).startsWith("nubank:"),
        ),
    )
      ? "nubank"
      : "mercado-pago";
  }
  function latestStatementDate(entries) {
    return entries.reduce(
      (latest, entry) =>
        /^\d{4}-\d{2}-\d{2}$/.test(entry.date || "") && entry.date > latest
          ? entry.date
          : latest,
      "",
    );
  }
  function formatStatementDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return date || "";
    const [year, month, day] = date.split("-").map(Number);
    return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
  }
  function dataRecord() {
    return {
      entries: state.entries,
      categories: state.categories,
      importedThrough: state.importedThrough,
      updatedAt: new Date().toISOString(),
    };
  }
  function generateRecurringEntries() {
    const today = new Date(),
      currentMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
    let changed = false;
    state.entries
      .filter((entry) => entry.recurring && entry.date)
      .forEach((source) => {
        const rootId = source.recurrenceId || source.id,
          start = source.date.slice(0, 7),
          lastMonth = source.recurringUntil?.slice(0, 7) || currentMonth;
        const existing = new Set(
          state.entries
            .filter((item) => item.recurrenceId === rootId)
            .map((item) => item.recurrenceMonth || item.date?.slice(0, 7)),
        );
        let [year, month] = start.split("-").map(Number);
        month++;
        while (
          `${year}-${String(month).padStart(2, "0")}` <= currentMonth &&
          `${year}-${String(month).padStart(2, "0")}` <= lastMonth
        ) {
          const monthKey = `${year}-${String(month).padStart(2, "0")}`;
          if (!existing.has(monthKey)) {
            state.entries.push({
              ...source,
              id: uid(),
              date: `${monthKey}-01`,
              recurring: false,
              recurrenceId: rootId,
              recurrenceMonth: monthKey,
            });
            existing.add(monthKey);
            changed = true;
          }
          if (++month > 12) {
            month = 1;
            year++;
          }
        }
      });
    return changed;
  }
  async function saveRecurringEntries() {
    persistLocal();
    if (firebaseContext?.user) {
      try {
        await syncFirebaseRecord(dataRecord());
      } catch {
      }
    }
  }
  function alignInitialMonth() {
    const latest = state.entries.reduce(
      (max, e) => (e.date?.slice(0, 7) > max ? e.date.slice(0, 7) : max),
      state.activeMonth,
    );
    state.activeMonth = latest;
  }
  function applyData(data) {
    if (data && Array.isArray(data.entries)) {
      state.entries = data.entries;
      state.categories = mergeCategories(data.categories || []);
      state.importedThrough = mergeStatementCheckpoints(
        data.importedThrough,
        state.entries,
      );
      persistLocal();
    }
  }
  function persistLocal() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          version: 1,
          entries: state.entries,
          categories: state.categories,
          importedThrough: state.importedThrough,
          updatedAt: new Date().toISOString(),
        }),
      );
    } catch {
      toast(
        "O armazenamento local está cheio. Exporte seus dados para liberar espaço.",
      );
    }
  }
  async function saveData(message = "Movimentação salva.") {
    persistLocal();
    render();
    if (firebaseContext?.user) {
      updateSyncLabel("Sincronizando…");
      try {
        await syncFirebaseRecord(dataRecord());
        updateSyncLabel("Sincronizado com Firebase");
        toast(message);
      } catch (error) {
        updateSyncLabel("Salvo neste dispositivo");
        toast(`${message} Firebase indisponível; a cópia local está salva.`);
      }
    } else {
      toast(message);
    }
  }
  async function binRequest(method, body, { binId, key } = readLegacySettings()) {
    if (!binId || !key) throw Error("JSONBin legado não configurado.");
    const url = `https://api.jsonbin.io/v3/b/${encodeURIComponent(binId)}${method === "GET" ? "/latest" : ""}`;
    const response = await fetch(url, {
      method,
      ...(method === "GET" ? { cache: "no-store" } : {}),
      headers: {
        "Content-Type": "application/json",
        "X-Master-Key": key,
        ...(method === "PUT" ? { "X-Bin-Versioning": "false" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error(`JSONBin respondeu ${response.status}`);
    return response.json();
  }
  function updateSyncLabel(text) {
    $("#sync-label").textContent = text || (firebaseContext?.user
      ? "Sincronizado com Firebase"
      : "Salvos neste dispositivo");
  }
  function monthLabel(ym) {
    if (!ym) return "";
    const [y, m] = ym.split("-").map(Number);
    return `${MONTHS[m - 1][0].toUpperCase() + MONTHS[m - 1].slice(1)} ${y}`;
  }
  function monthEntries(ym) {
    return state.entries.filter((e) => e.date?.slice(0, 7) === ym);
  }
  function colorFor(category) {
    let hash = 0;
    for (const char of category) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    return COLORS[Math.abs(hash) % COLORS.length];
  }
  function render() {
    renderPeriod();
    renderSummary();
    renderCharts();
    renderTransactions();
    renderCategories();
  }
  function renderPeriod() {
    $("#current-period").textContent = monthLabel(state.activeMonth);
  }
  function renderSummary() {
    const items = monthEntries(state.activeMonth),
      income = items
        .filter((e) => e.type === "income")
        .reduce((s, e) => s + e.amount, 0),
      expense = items
        .filter((e) => e.type === "expense")
        .reduce((s, e) => s + e.amount, 0);
    $("#income-value").textContent = money(income);
    $("#expense-value").textContent = money(expense);
    $("#balance-value").textContent = money(income - expense);
    $("#income-count").textContent =
      `${items.filter((e) => e.type === "income").length} lançamentos`;
    $("#expense-count").textContent =
      `${items.filter((e) => e.type === "expense").length} lançamentos`;
  }
  function renderCharts() {
    if (!window.Chart) return;
    const range = Number($("#chart-range")?.value || 6);
    const [year, month] = state.activeMonth.split("-").map(Number);
    const labels = [],
      incomes = [],
      expenses = [];
    for (let offset = range - 1; offset >= 0; offset--) {
      const d = new Date(year, month - 1 - offset, 1),
        key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
        entries = monthEntries(key);
      labels.push(MONTHS[d.getMonth()].slice(0, 3));
      incomes.push(
        entries
          .filter((e) => e.type === "income")
          .reduce((s, e) => s + e.amount, 0),
      );
      expenses.push(
        entries
          .filter((e) => e.type === "expense")
          .reduce((s, e) => s + e.amount, 0),
      );
    }
    const common = {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#20352c",
          padding: 12,
          titleFont: { size: 14 },
          bodyFont: { size: 13 },
          displayColors: true,
          callbacks: { label: (c) => ` ${money(c.raw)}` },
        },
      },
      interaction: { intersect: false, mode: "index" },
    };
    const trend = $("#trend-chart");
    if (state.charts.trend) state.charts.trend.destroy();
    state.charts.trend = new Chart(trend, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "Entradas",
            data: incomes,
            borderColor: "#45987e",
            backgroundColor: "#45987e18",
            fill: true,
            tension: 0.37,
            borderWidth: 2,
            pointRadius: 2,
            pointHoverRadius: 4,
          },
          {
            label: "Despesas",
            data: expenses,
            borderColor: "#f2a188",
            backgroundColor: "#f2a1880d",
            fill: true,
            tension: 0.37,
            borderWidth: 2,
            pointRadius: 2,
            pointHoverRadius: 4,
          },
        ],
      },
      options: {
        ...common,
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: { color: "#56675c", font: { size: 12, weight: "600" } },
          },
          y: {
            beginAtZero: true,
            grid: { color: "#ebe5db", drawTicks: false },
            border: { display: false, dash: [3, 4] },
            ticks: {
              color: "#56675c",
              font: { size: 11, weight: "500" },
              maxTicksLimit: 5,
              callback: (v) =>
                new Intl.NumberFormat("pt-BR", {
                  notation: "compact",
                  maximumFractionDigits: 0,
                }).format(v),
            },
          },
        },
      },
    });
    const expensesThis = monthEntries(state.activeMonth).filter(
        (e) => e.type === "expense",
      ),
      groups = {};
    expensesThis.forEach(
      (e) => (groups[e.category] = (groups[e.category] || 0) + e.amount),
    );
    const sorted = Object.entries(groups).sort((a, b) => b[1] - a[1]),
      chartData = sorted.slice(0, 7),
      total = expensesThis.reduce((s, e) => s + e.amount, 0);
    $("#category-total").textContent = money(total, true);
    if (state.charts.category) state.charts.category.destroy();
    state.charts.category = new Chart($("#category-chart"), {
      type: "doughnut",
      data: {
        labels: chartData.map((x) => x[0]),
        datasets: [
          {
            data: chartData.map((x) => x[1]),
            backgroundColor: chartData.map((x) => colorFor(x[0])),
            borderColor: "#fff",
            borderWidth: 3,
            hoverOffset: 3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "76%",
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "#20352c",
            padding: 11,
            titleFont: { size: 13 },
            bodyFont: { size: 12 },
            callbacks: { label: (c) => ` ${c.label}: ${money(c.raw)}` },
          },
        },
      },
    });
    $("#category-legend").innerHTML =
      sorted
        .slice(0, 6)
        .map(
          ([name, value]) =>
            `<div class="category-item"><i style="background:${colorFor(name)}"></i><span>${escapeHtml(name)}</span><b>${money(value, true)}</b></div>`,
        )
        .join("") ||
      '<span class="metric-period">Sem despesas neste mês</span>';
  }
  function renderTransactions() {
    const filtered = state.entries
      .filter(
        (e) =>
          (state.filters.type === "all" || e.type === state.filters.type) &&
          (!state.filters.month || e.date?.slice(0, 7) === state.filters.month),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
    const visible = state.showAll ? filtered : filtered.slice(0, 6);
    $("#transaction-list").innerHTML = visible
      .map((e) => {
        const color = colorFor(e.category);
        return `<tr class="transaction-row"><td><div class="description-cell"><span class="row-icon" style="background:${color}20;color:${color}">${e.type === "income" ? "↙" : "↗"}</span>${escapeHtml(e.description)}</div></td><td><button type="button" class="category-tag category-tag-button" style="background:${color}17;color:${color}" data-category-entry="${escapeHtml(e.id)}" title="Clique para alterar a categoria" aria-label="Categoria: ${escapeHtml(e.category)}. Clique para alterar."><i style="background:${color}"></i>${escapeHtml(e.category)}</button></td><td>${new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(`${e.date}T12:00:00`)).replace(".", "")}</td><td><span class="type-tag ${e.type}">${e.type === "income" ? "Entrada" : "Despesa"}</span></td><td class="amount-cell ${e.type === "expense" ? "negative" : ""}">${e.type === "expense" ? "−" : "+"} ${money(e.amount)}</td><td><div class="row-actions"><button data-edit="${escapeHtml(e.id)}" aria-label="Editar">✎</button><button data-delete="${escapeHtml(e.id)}" aria-label="Excluir">×</button></div></td></tr>`;
      })
      .join("");
    const empty = filtered.length === 0;
    $("#empty-state").classList.toggle("show", empty);
    $("#transaction-list")
      .closest(".table-wrap")
      .querySelector("table").style.display = empty ? "none" : "";
    $("#result-count").textContent =
      `${filtered.length} ${filtered.length === 1 ? "movimentação" : "movimentações"}`;
    $("#show-all").style.display = filtered.length > 6 ? "" : "none";
    $("#show-all").innerHTML = state.showAll
      ? "Mostrar menos <span>↑</span>"
      : "Ver todas <span>→</span>";
  }
  function renderCategories(selected) {
    const select = $("#entry-category"),
      type =
        document.querySelector('input[name="type"]:checked')?.value ||
        "expense",
      current = selected || select.value;
    const available = categoryOptionsFor(
      type,
      current,
      Boolean($("#entry-id").value),
    );
    select.innerHTML = available
      .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
      .join("");
    if ([...select.options].some((o) => o.value === current))
      select.value = current;
    else if (available.length) select.value = available[0];
  }
  function categoryOptionsFor(type, current, preserveCurrent = false) {
    const defaults = type === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    const used = state.entries
      .filter((entry) => entry.type === type)
      .map((entry) => entry.category)
      .filter((category) => !isRetiredCategory(category));
    const preserved =
      current && (preserveCurrent || !isRetiredCategory(current))
        ? [current]
        : [];
    return [...new Set([...defaults, ...used, ...preserved])];
  }
  function openCategorySelector(button) {
    const entry = state.entries.find(
      (item) => item.id === button.dataset.categoryEntry,
    );
    if (!entry) return;
    const select = document.createElement("select");
    select.className = "category-tag category-inline-select";
    const color = colorFor(entry.category);
    select.style.background = `${color}17`;
    select.style.color = color;
    select.setAttribute("aria-label", `Alterar categoria de ${entry.description}`);
    select.innerHTML = categoryOptionsFor(
      entry.type,
      entry.category,
      true,
    )
      .map(
        (category) =>
          `<option value="${escapeHtml(category)}"${category === entry.category ? " selected" : ""}>${escapeHtml(category)}</option>`,
      )
      .join("");
    button.replaceWith(select);
    select.focus();
    try {
      select.showPicker?.();
    } catch {}
    select.addEventListener("change", async () => {
      const category = select.value;
      state.entries = state.entries.map((item) =>
        item.id === entry.id ? { ...item, category } : item,
      );
      state.categories = mergeCategories([...state.categories, category]);
      await saveData("Categoria atualizada.");
    });
    select.addEventListener("blur", () => renderTransactions(), { once: true });
    select.addEventListener("keydown", (event) => {
      if (event.key === "Escape") renderTransactions();
    });
  }
  function openModal(id) {
    $(`#${id}`).classList.add("open");
    $(`#${id}`).setAttribute("aria-hidden", "false");
  }
  function closeModal(id) {
    $(`#${id}`).classList.remove("open");
    $(`#${id}`).setAttribute("aria-hidden", "true");
  }
  let toastTimer;
  function toast(message) {
    const el = $("#toast");
    el.textContent = message;
    el.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("visible"), 3200);
  }
  function prepareNew() {
    const form = $("#entry-form");
    form.reset();
    $("#entry-id").value = "";
    $("#entry-date").value = new Date().toISOString().slice(0, 10);
    $("#entry-recurring").checked = false;
    $("#entry-recurring-until").value = "";
    $("#recurring-end-field").hidden = true;
    $('input[name="type"][value="expense"]').checked = true;
    renderCategories("Outros");
    $("#modal-title").textContent = "Nova movimentação";
    openModal("entry-modal");
  }
  function editEntry(id) {
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) return;
    $("#entry-id").value = entry.id;
    $("#entry-description").value = entry.description;
    $("#entry-amount").value = entry.amount;
    $("#entry-date").value = entry.date;
    $("#entry-note").value = entry.note || "";
    $("#entry-recurring").checked = Boolean(entry.recurring);
    $("#entry-recurring-until").value = entry.recurringUntil || "";
    $("#recurring-end-field").hidden = !entry.recurring;
    document.querySelector(
      `input[name="type"][value="${entry.type}"]`,
    ).checked = true;
    renderCategories(entry.category);
    if (!state.categories.includes(entry.category)) {
      $("#new-category").value = entry.category;
    }
    $("#modal-title").textContent = "Editar movimentação";
    openModal("entry-modal");
  }
  function bind() {
    bindSectionNavigation();
    $("#new-entry").addEventListener("click", prepareNew);
    $("#privacy-toggle").addEventListener("click", () => {
      const hidden = document.body.classList.toggle("values-hidden"),
        button = $("#privacy-toggle");
      button.setAttribute("aria-pressed", String(hidden));
      button.setAttribute(
        "aria-label",
        hidden ? "Mostrar valores" : "Esconder valores",
      );
      button.title = hidden ? "Mostrar valores" : "Esconder valores";
      button.querySelector("span").textContent = hidden
        ? "Mostrar valores"
        : "Esconder valores";
    });
    $("#entry-recurring").addEventListener("change", (event) => {
      $("#recurring-end-field").hidden = !event.target.checked;
      if (event.target.checked)
        $("#entry-date").value = `${$("#entry-date").value.slice(0, 7)}-01`;
    });
    $("#empty-add").addEventListener("click", prepareNew);
    $("#prev-month").addEventListener("click", () => shiftMonth(-1));
    $("#next-month").addEventListener("click", () => shiftMonth(1));
    $("#chart-range").addEventListener("change", renderCharts);
    document.querySelectorAll('input[name="type"]').forEach((input) =>
      input.addEventListener("change", () => {
        const current = $("#entry-category").value;
        renderCategories(current);
      }),
    );
    $("#entry-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const custom = $("#new-category").value.trim(),
        category = custom || $("#entry-category").value;
      if (
        custom &&
        !state.categories.some((c) => c.toLowerCase() === custom.toLowerCase())
      )
        state.categories.push(custom);
      const id = $("#entry-id").value;
      const previousEntry = id
        ? state.entries.find((item) => item.id === id)
        : null;
      const entry = {
        ...(previousEntry || {}),
        id: id || uid(),
        type: document.querySelector('input[name="type"]:checked').value,
        description: $("#entry-description").value.trim(),
        amount: Number($("#entry-amount").value),
        date: $("#entry-date").value,
        category,
        note: $("#entry-note").value.trim(),
        recurring: $("#entry-recurring").checked,
        recurringUntil: $("#entry-recurring").checked
          ? $("#entry-recurring-until").value
          : "",
      };
      if (
        entry.recurring &&
        entry.recurringUntil &&
        entry.recurringUntil < entry.date
      ) {
        toast("A data final deve ser igual ou posterior à data do lançamento.");
        return;
      }
      if (entry.recurring) entry.recurrenceId = id || entry.id;
      else if (id) {
        const previous = state.entries.find((item) => item.id === id);
        if (previous?.recurrenceId) entry.recurrenceId = previous.recurrenceId;
        if (previous?.recurrenceMonth)
          entry.recurrenceMonth = previous.recurrenceMonth;
      }
      if (id)
        state.entries = state.entries.map((e) => (e.id === id ? entry : e));
      else state.entries.push(entry);
      state.categories = mergeCategories(state.categories);
      closeModal("entry-modal");
      await saveData(id ? "Movimentação atualizada." : "Movimentação salva.");
    });
    $("#transaction-list").addEventListener("click", async (event) => {
      const category = event.target.closest("[data-category-entry]");
      const edit = event.target.closest("[data-edit]"),
        del = event.target.closest("[data-delete]");
      if (category) {
        openCategorySelector(category);
        return;
      }
      if (edit) editEntry(edit.dataset.edit);
      if (del) {
        const entry = state.entries.find((e) => e.id === del.dataset.delete);
        if (entry && confirm(`Excluir “${entry.description}”?`)) {
          state.entries = state.entries.filter((e) => e.id !== entry.id);
          await saveData("Movimentação excluída.");
        }
      }
    });
    $("#type-filter").addEventListener("change", (e) => {
      state.filters.type = e.target.value;
      renderTransactions();
    });
    $("#date-filter").addEventListener("change", (e) => {
      state.filters.month = e.target.value;
      renderTransactions();
    });
    $("#clear-filters").addEventListener("click", () => {
      $("#type-filter").value = "all";
      $("#date-filter").value = "";
      state.filters = { type: "all", month: "" };
      renderTransactions();
    });
    $("#show-all").addEventListener("click", () => {
      state.showAll = !state.showAll;
      renderTransactions();
    });
    $("#import-button").addEventListener("click", () => $("#csv-file").click());
    $("#csv-file").addEventListener("change", importCSV);
    $("#category-more").addEventListener("click", () => {
      $("#type-filter").value = "expense";
      state.filters.type = "expense";
      $("#movimentacoes").scrollIntoView({ behavior: "smooth" });
      renderTransactions();
    });
    $("#open-settings").addEventListener("click", () => {
      $("#settings-status").textContent = "";
      $("#firebase-account").textContent = firebaseContext?.user?.email || "";
      openModal("settings-modal");
    });
    $("#open-settings-mobile").addEventListener("click", () =>
      $("#open-settings").click(),
    );
    $("#import-json-button").addEventListener("click", () => {
      $("#json-import-file").click();
    });
    $("#json-import-file").addEventListener("change", importJsonBackup);
    $("#refresh-data").addEventListener("click", refreshFromFirebase);
    $("#disconnect-firebase").addEventListener("click", disconnectFirebase);
    $("#firebase-login-form").addEventListener("submit", loginFirebase);
    document
      .querySelectorAll("[data-close]")
      .forEach((button) =>
        button.addEventListener("click", () =>
          closeModal(button.dataset.close),
        ),
      );
    document.querySelectorAll(".modal-backdrop").forEach((el) =>
      el.addEventListener("click", (event) => {
        if (event.target === el) closeModal(el.id);
      }),
    );
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape")
        document
          .querySelectorAll(".modal-backdrop.open")
          .forEach((el) => closeModal(el.id));
    });
  }
  function showAuthenticatedApp() {
    $("#auth-screen").hidden = true;
    $(".app-shell").hidden = false;
    $("#sync-label").textContent = "Sincronizado com Firebase";
    render();
  }
  function showLogin(message) {
    $(".app-shell").hidden = true;
    $("#auth-loading").hidden = true;
    $("#firebase-login-form").hidden = false;
    $("#auth-screen").hidden = false;
    $("#login-status").textContent = message;
    $("#login-status").className = "settings-status";
  }
  function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    if (value && typeof value === "object")
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
    return JSON.stringify(value);
  }
  function cloneData(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function withTimeout(promise, milliseconds) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("O Firestore não respondeu após 20 segundos. Confira se o banco foi criado e se a rede permite acesso ao Firebase.")),
          milliseconds,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }
  async function loadFirebaseSdk() {
    if (!firebaseSdkPromise) {
      const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
      firebaseSdkPromise = Promise.all([
        import(`${base}/firebase-app.js`),
        import(`${base}/firebase-auth.js`),
        import(`${base}/firebase-firestore.js`),
      ]).then(([app, auth, firestore]) => ({ ...app, ...auth, ...firestore })).catch((error) => {
        firebaseSdkPromise = null;
        throw error;
      });
    }
    return firebaseSdkPromise;
  }
  async function createFirebaseContext(config) {
    const sdk = await loadFirebaseSdk();
    const app = sdk.initializeApp(config, "controle-gastos-main");
    const auth = sdk.getAuth(app);
    const db = sdk.initializeFirestore(app, {
      experimentalAutoDetectLongPolling: false,
      experimentalForceLongPolling: true,
    });
    firebaseContext = { ...sdk, app, auth, db, user: null };
    return firebaseContext;
  }
  function waitForFirebaseUser(context) {
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      unsubscribe = context.onAuthStateChanged(context.auth, (user) => {
        unsubscribe();
        resolve(user);
      }, (error) => {
        unsubscribe();
        reject(error);
      });
    });
  }
  function firebaseCollection(context, name = "entries") {
    return context.collection(context.db, "users", context.user.uid, name);
  }
  function firebaseMetaDocument(context) {
    return context.doc(context.db, "users", context.user.uid, "appData", "main");
  }
  async function readFirebaseRecord(context = firebaseContext) {
    const [entries, metadata] = await Promise.all([
      context.getDocs(firebaseCollection(context)),
      context.getDoc(firebaseMetaDocument(context)),
    ]);
    const meta = metadata.exists() ? metadata.data() : {};
    const data = {
      entries: entries.docs.map((item) => item.data()),
      categories: mergeCategories(meta.categories || []),
      importedThrough: meta.importedThrough || {},
      updatedAt: meta.updatedAt || "",
    };
    firebaseShadow = entries.size || metadata.exists() ? cloneData(data) : null;
    return { data, exists: entries.size > 0, metadataExists: metadata.exists() };
  }
  function stopFirebaseWatch() {
    firebaseWatchUnsubscribers.forEach((unsubscribe) => unsubscribe());
    firebaseWatchUnsubscribers = [];
  }
  function watchFirebaseRecord(context) {
    stopFirebaseWatch();
    let entries = null, metadata = null;
    const publish = () => {
      if (!entries || metadata === null || firebaseContext !== context || !context.user) return;
      const data = {
        entries,
        categories: mergeCategories(metadata.categories || []),
        importedThrough: metadata.importedThrough || {},
        updatedAt: metadata.updatedAt || "",
      };
      firebaseShadow = cloneData(data);
      firebaseShadow.metadata = metadata;
      applyData(data);
      alignInitialMonth();
      render();
    };
    firebaseWatchUnsubscribers = [
      context.onSnapshot(firebaseCollection(context), (snapshot) => {
        entries = snapshot.docs.map((item) => item.data());
        publish();
      }),
      context.onSnapshot(firebaseMetaDocument(context), (snapshot) => {
        metadata = snapshot.exists() ? snapshot.data() : {};
        publish();
      }),
    ];
  }
  async function syncFirebaseRecord(record = dataRecord()) {
    if (!firebaseContext?.user) throw Error("Entre na conta Firebase para sincronizar.");
    const context = firebaseContext;
    const shadow = firebaseShadow || { entries: [] };
    const oldItems = new Map((shadow.entries || []).map((item) => [String(item.id), item]));
    const newItems = new Map(record.entries.map((item) => [String(item.id), item]));
    const operations = [];
    for (const [id, item] of newItems) {
      if (!id || id === "undefined") throw Error("Um lançamento não tem ID.");
      if (stableStringify(oldItems.get(id)) === stableStringify(item)) continue;
      operations.push({ type: "set", ref: context.doc(context.db, "users", context.user.uid, "entries", id), data: item });
    }
    for (const id of oldItems.keys()) {
      if (!newItems.has(id))
        operations.push({ type: "delete", ref: context.doc(context.db, "users", context.user.uid, "entries", id) });
    }
    const metadata = {
      categories: record.categories,
      importedThrough: record.importedThrough,
      updatedAt: record.updatedAt,
    };
    if (stableStringify(shadow.metadata || {}) !== stableStringify(metadata))
      operations.push({ type: "set", ref: firebaseMetaDocument(context), data: metadata });
    for (let start = 0; start < operations.length; start += 400) {
      const batch = context.writeBatch(context.db);
      operations.slice(start, start + 400).forEach((operation) => {
        if (operation.type === "delete") batch.delete(operation.ref);
        else batch.set(operation.ref, operation.data);
      });
      await batch.commit();
    }
    firebaseShadow = cloneData(record);
    firebaseShadow.metadata = metadata;
  }
  async function legacyJsonBinRecord() {
    const legacy = readLegacySettings();
    if (!legacy.binId || !legacy.key) return null;
    const response = await binRequest("GET", undefined, legacy);
    const data = response.record || response;
    return Array.isArray(data.entries) ? data : null;
  }
  async function activateFirebaseUser(user) {
    const context = firebaseContext;
    context.user = user;
    const remote = await readFirebaseRecord(context);
    if (context.user?.uid !== user.uid) return;
    if (remote.exists || remote.metadataExists) {
      applyData(remote.data);
    } else {
      let seed = null;
      try { seed = await legacyJsonBinRecord(); } catch {}
      if (context.user?.uid !== user.uid) return;
      seed ||= readLocal();
      if (seed) {
        applyData(seed);
        await syncFirebaseRecord(dataRecord());
      } else {
        applyData(remote.data);
        await syncFirebaseRecord(dataRecord());
      }
    }
    alignInitialMonth();
    watchFirebaseRecord(context);
  }
  function authErrorMessage(error) {
    if (["auth/invalid-credential", "auth/invalid-login-credentials", "auth/user-not-found", "auth/wrong-password"].includes(error.code))
      return "E-mail ou senha incorretos.";
    if (error.code === "auth/too-many-requests") return "Muitas tentativas. Aguarde um pouco e tente novamente.";
    if (error.code === "permission-denied")
      return "A conta entrou, mas o Firestore recusou o acesso. Publique as regras de firestore.rules no mesmo projeto Firebase.";
    if (error.code === "failed-precondition" || error.code === "not-found")
      return "Não encontrei o banco Cloud Firestore neste projeto. Crie o banco no Firebase Console e tente novamente.";
    if (error.code === "unavailable" || error.code === "deadline-exceeded")
      return "O Firestore está indisponível pela rede atual. Verifique a conexão e tente novamente.";
    if (error.message?.includes("Firestore não respondeu"))
      return error.message;
    return "Não foi possível entrar. Confira seus dados e tente novamente.";
  }
  async function loginFirebase(event) {
    event.preventDefault();
    const status = $("#login-status"), button = $("#login-submit");
    status.textContent = "Entrando…";
    button.disabled = true;
    try {
      if (!firebaseContext) throw Error("Firebase não está configurado.");
      const credential = await firebaseContext.signInWithEmailAndPassword(
        firebaseContext.auth,
        $("#login-email").value.trim(),
        $("#login-password").value,
      );
      await withTimeout(activateFirebaseUser(credential.user), 20000);
      showAuthenticatedApp();
      $("#login-password").value = "";
    } catch (error) {
      if (firebaseContext) firebaseContext.user = null;
      status.textContent = authErrorMessage(error);
      status.className = "settings-status error";
    } finally {
      button.disabled = false;
    }
  }
  async function disconnectFirebase() {
    stopFirebaseWatch();
    if (firebaseContext) await firebaseContext.signOut(firebaseContext.auth);
    if (firebaseContext) firebaseContext.user = null;
    firebaseShadow = null;
    closeModal("settings-modal");
    showLogin("Você saiu da sua conta.");
  }
  function bindSectionNavigation() {
    const overview = $('.side-nav a[href="#inicio"]'),
      movements = $('.side-nav a[href="#movimentacoes"]'),
      section = $("#movimentacoes");
    if (!overview || !movements || !section) return;
    const setActive = (isMovements) => {
      overview.classList.toggle("active", !isMovements);
      movements.classList.toggle("active", isMovements);
    };
    let queued = false;
    const update = () => {
      queued = false;
      const rect = section.getBoundingClientRect();
      setActive(rect.top < window.innerHeight * 0.58 && rect.bottom > 145);
    };
    window.addEventListener(
      "scroll",
      () => {
        if (!queued) {
          queued = true;
          requestAnimationFrame(update);
        }
      },
      { passive: true },
    );
    window.addEventListener("resize", update);
    overview.addEventListener("click", () => setActive(false));
    movements.addEventListener("click", () => setActive(true));
    update();
  }
  function shiftMonth(delta) {
    const [y, m] = state.activeMonth.split("-").map(Number),
      d = new Date(y, m - 1 + delta, 1);
    state.activeMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    render();
  }
  async function refreshFromFirebase() {
    const button = $("#refresh-data"),
      status = $("#settings-status");
    if (!firebaseContext?.user) {
      status.textContent = "Entre na conta Firebase antes de atualizar.";
      status.className = "settings-status error";
      return;
    }
    button.disabled = true;
    button.textContent = "Atualizando…";
    status.textContent = "Buscando a versão mais recente do Firebase…";
    status.className = "settings-status";
    try {
      stopFirebaseWatch();
      const remote = await readFirebaseRecord();
      applyData(remote.data);
      firebaseShadow = cloneData(remote.data);
      alignInitialMonth();
      if (generateRecurringEntries()) await saveRecurringEntries();
      watchFirebaseRecord(firebaseContext);
      persistLocal();
      render();
      updateSyncLabel("Sincronizado com Firebase");
      status.textContent = "Dados atualizados do Firebase neste dispositivo.";
      status.className = "settings-status success";
      toast("Dados atualizados do Firebase.");
    } catch (error) {
      render();
      updateSyncLabel("Falha ao atualizar");
      status.textContent = error.message || "Não foi possível atualizar os dados.";
      status.className = "settings-status error";
      watchFirebaseRecord(firebaseContext);
    } finally {
      button.disabled = false;
      button.textContent = "↻ Atualizar dados";
    }
  }
  async function importJsonBackup(event) {
    const file = event.target.files?.[0];
    const button = $("#import-json-button");
    const status = $("#settings-status");
    if (!file) return;
    event.target.value = "";
    if (!firebaseContext?.user) {
      status.textContent = "Entre na conta Firebase antes de importar.";
      status.className = "settings-status error";
      return;
    }
    button.disabled = true;
    status.className = "settings-status";
    status.textContent = "Lendo o arquivo…";
    try {
      const backup = JSON.parse(await file.text());
      if (!backup || !Array.isArray(backup.entries))
        throw Error("O arquivo precisa conter uma lista de lançamentos chamada entries.");
      const seenIds = new Set();
      for (let index = 0; index < backup.entries.length; index++) {
        const entry = backup.entries[index];
        const valid =
          entry &&
          typeof entry === "object" &&
          typeof entry.id === "string" &&
          entry.id.length > 0 &&
          !entry.id.includes("/") &&
          ["income", "expense"].includes(entry.type) &&
          typeof entry.description === "string" &&
          entry.description.trim() &&
          Number.isFinite(Number(entry.amount)) &&
          Number(entry.amount) >= 0 &&
          /^\d{4}-\d{2}-\d{2}$/.test(entry.date || "") &&
          typeof entry.category === "string" &&
          entry.category.trim();
        if (!valid)
          throw Error(`O lançamento ${index + 1} não tem os campos obrigatórios válidos.`);
        if (seenIds.has(entry.id))
          throw Error(`O arquivo contém IDs repetidos (exemplo: ${entry.id}).`);
        seenIds.add(entry.id);
      }
      if (
        backup.categories !== undefined &&
        (!Array.isArray(backup.categories) ||
          backup.categories.some((category) => typeof category !== "string"))
      )
        throw Error("A lista categories do arquivo está inválida.");

      const remote = await withTimeout(readFirebaseRecord(), 20000);
      applyData(remote.data);
      const existingIds = new Set(state.entries.map((entry) => String(entry.id)));
      const importedEntries = backup.entries.filter(
        (entry) => !existingIds.has(String(entry.id)),
      );
      const skipped = backup.entries.length - importedEntries.length;
      const mergedCategories = mergeCategories([
        ...state.categories,
        ...(backup.categories || []),
        ...importedEntries.map((entry) => entry.category),
      ]);
      const categoriesChanged =
        stableStringify(mergedCategories) !== stableStringify(state.categories);
      if (!importedEntries.length && !categoriesChanged) {
        status.textContent = `Todos os ${backup.entries.length} lançamentos já estavam no Firebase.`;
        status.className = "settings-status success";
        return;
      }
      const confirmed = confirm(
        `O arquivo contém ${backup.entries.length} lançamentos. ${importedEntries.length} serão adicionados e ${skipped} IDs já existentes serão ignorados. Deseja continuar?`,
      );
      if (!confirmed) {
        status.textContent = "Importação cancelada.";
        return;
      }
      state.entries.push(...importedEntries);
      state.categories = mergedCategories;
      state.importedThrough = mergeStatementCheckpoints(
        { ...state.importedThrough, ...(backup.importedThrough || {}) },
        state.entries,
      );
      status.textContent = `Gravando ${importedEntries.length} lançamentos no Firebase…`;
      await withTimeout(syncFirebaseRecord(dataRecord()), 60000);
      persistLocal();
      alignInitialMonth();
      render();
      updateSyncLabel("Sincronizado com Firebase");
      status.textContent = `${importedEntries.length} lançamentos importados; ${skipped} já existiam e foram ignorados.`;
      status.className = "settings-status success";
      toast("Arquivo importado no Firebase.");
    } catch (error) {
      status.textContent = error.message || "Não foi possível importar o arquivo.";
      status.className = "settings-status error";
    } finally {
      button.disabled = false;
    }
  }
  function parseCSV(text) {
    let rows = [],
      row = [],
      cell = "",
      quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") {
        row.push(cell);
        cell = "";
      } else if (c === "\n") {
        row.push(cell.replace(/\r$/, ""));
        rows.push(row);
        row = [];
        cell = "";
      } else cell += c;
    }
    if (cell.length || row.length) {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
    }
    return rows;
  }
  function parseAmount(raw) {
    let s = String(raw || "")
      .trim()
      .replace(/R\$\s?/gi, "")
      .replace(/\s/g, "");
    if (!s) return 0;
    const negative = s.startsWith("-") || /^\(.*\)$/.test(s);
    s = s
      .replace(/[()]/g, "")
      .replace(/\./g, "")
      .replace(",", ".")
      .replace(/[^\d.-]/g, "");
    const n = Number(s);
    return Number.isFinite(n) ? Math.abs(negative ? -n : n) : 0;
  }
  function importMatrix(rows) {
    let year = new Date().getFullYear(),
      type = "",
      months = [],
      added = [];
    for (const row of rows) {
      const joined = row.join(" ").trim(),
        yearMatch = joined.match(/20\d{2}/);
      if (/PLANILHA DE CONTROLE FINANCEIRO/i.test(joined) && yearMatch)
        year = Number(yearMatch[0]);
      const marker = String(row[1] || "")
        .trim()
        .toLocaleLowerCase("pt-BR");
      if (marker === "receitas" || marker === "despesas") {
        type = marker === "receitas" ? "income" : "expense";
        months = row.map((v) =>
          MONTHS.indexOf(String(v).trim().toLocaleLowerCase("pt-BR")),
        );
        continue;
      }
      if (!type || row.length < 3) continue;
      const category = String(row[1] || "").trim();
      if (
        !category ||
        ["total", "resultado"].includes(category.toLocaleLowerCase("pt-BR"))
      )
        continue;
      row.forEach((raw, index) => {
        if (index < 2 || !raw.trim()) return;
        const month = months[index];
        if (month < 0 || month === undefined) return;
        const amount = parseAmount(raw);
        if (!amount) return;
        added.push({
          id: uid(),
          type,
          description: category,
          amount,
          date: `${year}-${String(month + 1).padStart(2, "0")}-01`,
          category,
          note: "Importado de CSV",
        });
      });
    }
    return added;
  }
  function importFlat(rows) {
    if (rows.length < 2) return [];
    const normalize = (v) =>
      String(v || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();
    const headers = rows[0].map(normalize);
    const find = (...names) => headers.findIndex((h) => names.includes(h));
    const dateI = find("data", "date"),
      amountI = find("valor", "amount", "value"),
      categoryI = find("categoria", "category"),
      typeI = find("tipo", "type"),
      descriptionI = find("descricao", "description", "nome"),
      noteI = find("observacao", "observacoes", "nota", "note");
    if (amountI < 0 || dateI < 0) return [];
    return rows.slice(1).flatMap((row) => {
      const amount = parseAmount(row[amountI]);
      if (!amount) return [];
      const rawType = normalize(row[typeI] || "despesa"),
        type = /receita|entrada|income/.test(rawType) ? "income" : "expense";
      let date = String(row[dateI] || "").trim(),
        match = date.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
      if (match)
        date = `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
      else if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      } else return [];
      const category = String(row[categoryI] || "Outros").trim() || "Outros";
      return [
        {
          id: uid(),
          type,
          description: String(row[descriptionI] || category).trim() || category,
          amount,
          date,
          category,
          note: String(row[noteI] || "").trim(),
        },
      ];
    });
  }
  async function importCSV(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (
        file.name.toLowerCase().endsWith(".pdf") ||
        file.type === "application/pdf"
      ) {
        const allEntries = await importStatementPDF(file);
        if (!allEntries.length) {
          toast(
            "Não encontrei movimentações neste PDF. A importação aceita extratos do Mercado Pago e do Nubank.",
          );
          return;
        }
        const source = statementSource(allEntries),
          lastImportedDate =
            state.importedThrough[source] ||
            inferStatementCheckpoints(state.entries)[source] ||
            "",
          newestDateInFile = latestStatementDate(allEntries),
          entries = allEntries.filter(
            (entry) =>
              entry.externalOperations?.length ||
              !lastImportedDate ||
              entry.date >= lastImportedDate,
          );
        if (!entries.length) {
          toast(
            `Este extrato não tem movimentações a partir de ${formatStatementDate(lastImportedDate)}.`,
          );
          return;
        }
        const importedInterestIds = new Set(
          entries.flatMap((entry) =>
            (entry.externalOperations || []).map((operation) => operation.id),
          ),
        );
        const parsedInterest = entries.find(
          (entry) => entry.externalOperations?.length,
        );
        const previousInterestEntries = importedInterestIds.size
          ? state.entries.filter(
              (entry) =>
                entry.externalOperations?.some((operation) =>
                  importedInterestIds.has(operation.id),
                ) ||
                (importedInterestIds.has(entry.externalId) &&
                  entry.note === "Importado de extrato PDF") ||
                (parsedInterest &&
                  !entry.externalId &&
                  entry.note === "Importado de extrato PDF" &&
                  entry.type === "income" &&
                  entry.date?.slice(0, 7) ===
                    parsedInterest.date?.slice(0, 7) &&
                  (/^rendimento(?:s)?$/i.test(entry.description || "") ||
                    /rendimentos?/i.test(entry.description || "") ||
                    parsedInterest.externalOperations.some(
                      (operation) =>
                        Number(operation.amount.toFixed(2)) ===
                        Number(Number(entry.amount).toFixed(2)),
                    ))),
            )
          : [];
        if (parsedInterest && previousInterestEntries.length) {
          const previousAggregate = previousInterestEntries.find(
            (entry) => entry.externalOperations?.length,
          );
          const categoryCounts = new Map();
          previousInterestEntries.forEach((entry) =>
            categoryCounts.set(
              entry.category,
              (categoryCounts.get(entry.category) || 0) + 1,
            ),
          );
          const mostUsedCategory = [...categoryCounts].sort(
            (a, b) => b[1] - a[1],
          )[0]?.[0];
          const operations = [
            ...new Map(
              [
                ...previousInterestEntries.flatMap(
                  (entry) => entry.externalOperations || [],
                ),
                ...parsedInterest.externalOperations,
              ].map((operation) => [operation.id, operation]),
            ).values(),
          ];
          parsedInterest.id = previousAggregate?.id || parsedInterest.id;
          parsedInterest.category =
            previousAggregate?.category ||
            mostUsedCategory ||
            parsedInterest.category;
          if (
            previousAggregate &&
            previousAggregate.description !== "Rendimento"
          )
            parsedInterest.description = previousAggregate.description;
          parsedInterest.externalOperations = operations;
          parsedInterest.amount = Number(
            operations
              .reduce((sum, operation) => sum + operation.amount, 0)
              .toFixed(2),
          );
        }
        if (previousInterestEntries.length) {
          const previousIds = new Set(
            previousInterestEntries.map((entry) => entry.id),
          );
          state.entries = state.entries.filter(
            (entry) => !previousIds.has(entry.id),
          );
        }
        const parsedByOperation = new Map(
          entries
            .filter((entry) => entry.externalId)
            .map((entry) => [entry.externalId, entry]),
        );
        const recoveredOperationIds = new Set();
        let repairedDescriptions = 0;
        state.entries = state.entries.map((entry) => {
          const parsed =
            parsedByOperation.get(entry.externalId) ||
            (!entry.externalId && entry.note === "Importado de extrato PDF"
              ? entries.find(
                  (candidate) =>
                    candidate.externalId &&
                    !recoveredOperationIds.has(candidate.externalId) &&
                    candidate.date === entry.date &&
                    candidate.type === entry.type &&
                    Number(candidate.amount.toFixed(2)) ===
                      Number(Number(entry.amount).toFixed(2)),
                )
              : null);
          if (!parsed || entry.note !== "Importado de extrato PDF")
            return entry;
          if (parsed.externalId) {
            recoveredOperationIds.add(parsed.externalId);
          }
          const updates = {};
          if (!entry.externalId && parsed.externalId)
            updates.externalId = parsed.externalId;
          if (
            (!entry.sourceDescription ||
              entry.description === entry.sourceDescription) &&
            entry.description !== parsed.description
          ) {
            updates.description = parsed.description;
            updates.sourceDescription = parsed.description;
            repairedDescriptions++;
          }
          if (!entry.sourceDescription) {
            updates.sourceDescription = parsed.description;
          }
          if (Object.keys(updates).length) return { ...entry, ...updates };
          return entry;
        });
        const knownOperations = new Set(
          state.entries
            .flatMap((entry) => [
              entry.externalId,
              ...(entry.externalOperations || []).map(
                (operation) => operation.id,
              ),
            ])
            .filter(Boolean),
        );
        const fresh = entries.flatMap((entry) => {
          if (entry.externalOperations) {
            const newOperations = entry.externalOperations.filter(
              (operation) => !knownOperations.has(operation.id),
            );
            newOperations.forEach((operation) =>
              knownOperations.add(operation.id),
            );
            if (!newOperations.length) return [];
            return [
              {
                ...entry,
                externalOperations: newOperations,
                amount: Number(
                  newOperations
                    .reduce((sum, operation) => sum + operation.amount, 0)
                    .toFixed(2),
                ),
              },
            ];
          }
          if (!entry.externalId || knownOperations.has(entry.externalId))
            return [];
          knownOperations.add(entry.externalId);
          return [entry];
        });
        if (!fresh.length && !repairedDescriptions) {
          toast(
            "Este extrato já foi importado. Nenhuma movimentação duplicada foi adicionada.",
          );
          return;
        }
        state.entries.push(...fresh);
        if (newestDateInFile) {
          state.importedThrough = mergeStatementCheckpoints(
            {
              ...state.importedThrough,
              [source]:
                !lastImportedDate || newestDateInFile > lastImportedDate
                  ? newestDateInFile
                  : lastImportedDate,
            },
            state.entries,
          );
        }
        state.categories = mergeCategories([
          ...state.categories,
          ...fresh.map((entry) => entry.category),
        ]);
        const skipped = entries.length - fresh.length;
        await saveData(
          `${fresh.length} lançamentos importados${lastImportedDate ? ` desde ${formatStatementDate(lastImportedDate)} (inclusive)` : ""}${repairedDescriptions ? `; ${repairedDescriptions} descrições corrigidas` : ""}${skipped ? `; ${skipped} duplicados ignorados` : ""}.`,
        );
        return;
      }
      const text = new TextDecoder("utf-8")
        .decode(await file.arrayBuffer())
        .replace(/^\uFEFF/, "");
      const rows = parseCSV(text),
        matrix = importMatrix(rows),
        flat = matrix.length ? matrix : importFlat(rows);
      if (!flat.length) {
        toast(
          "Não encontrei lançamentos. Confira se o CSV tem data e valor ou o formato mensal da planilha.",
        );
        return;
      }
      const categories = flat.map((e) => e.category);
      state.entries.push(...flat);
      state.categories = mergeCategories([...state.categories, ...categories]);
      await saveData(`${flat.length} lançamentos importados.`);
    } catch (error) {
      toast(
        error?.name === "PasswordException"
          ? "Este PDF está protegido por senha e não pode ser lido."
          : "Não foi possível ler o arquivo. Confira se o PDF é um extrato do Mercado Pago ou Nubank, ou tente outro CSV.",
      );
    } finally {
      event.target.value = "";
    }
  }
  async function importStatementPDF(file) {
    if (!window.pdfjsLib) throw Error("Leitor de PDF indisponível.");
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() })
      .promise;
    const pages = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber),
        content = await page.getTextContent(),
        lines = new Map();
      for (const item of content.items) {
        if (!item.str?.trim()) continue;
        const y = Math.round(item.transform[5] / 2) * 2;
        if (!lines.has(y)) lines.set(y, []);
        lines.get(y).push({ x: item.transform[4], text: item.str.trim() });
      }
      pages.push(
        [...lines.entries()]
          .sort((a, b) => b[0] - a[0])
          .map(([, items]) =>
            items
              .sort((a, b) => a.x - b.x)
              .map((item) => item.text)
              .join(" ")
              .replace(/\s+/g, " ")
              .trim(),
          ),
      );
    }
    const fullText = pages.flat().join("\n");
    if (/\bnu pagamentos\b|\bnubank\b/i.test(fullText))
      return parseNubankStatement(pages);
    // Keep the Mercado Pago reader as-is; this only routes other PDF formats.
    const mercadoPagoEntries = await importBankPDF(file);
    return mercadoPagoEntries.map((entry) => ({
      ...entry,
      importSource: "mercado-pago",
    }));
  }
  function parseNubankStatement(pages) {
    const monthNumbers = {
      JAN: "01",
      FEV: "02",
      MAR: "03",
      ABR: "04",
      MAI: "05",
      JUN: "06",
      JUL: "07",
      AGO: "08",
      SET: "09",
      OUT: "10",
      NOV: "11",
      DEZ: "12",
    };
    const datePattern = /^\s*(\d{1,2})\s+(JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)\s+(\d{4})\b\s*(.*)$/i;
    const amountPattern = /(?<![\d.])((?:\d{1,3}(?:\.\d{3})+|\d+),\d{2})(?!\d)/;
    const transactionPattern = /^(?:transfer[eê]ncia|pix|compra|pagamento|aplica[cç][aã]o|resgate|dep[oó]sito|rendimento|estorno|saque|recarga|d[eé]bito|cr[eé]dito|tarifa|boleto|cashback|empr[eé]stimo)\b/i;
    const boilerplatePattern = /^(?:cpf\b|\d{8,}[-\d]*$|\d{1,2}\s+de\s+\w+\s+de\s+\d{4}\s+a\s+|valores em r\$|saldo inicial\b|rendimento l[ií]quido\b|saldo final do per[ií]odo\b|movimenta[cç][oõ]es\b|extrato gerado\b|tem alguma d[uú]vida\b|caso a solu[cç][aã]o\b|o saldo l[ií]quido\b|n[aã]o nos responsabilizamos\b|asseguramos a autenticidade\b|nu financeira\b|cnpj\s*:)/i;
    const parsed = [];
    let currentDate = "";
    let pending = null;
    const finishPending = () => {
      if (!pending) return;
      const amountLineIndex = pending.lines.findIndex((line) =>
        amountPattern.test(line),
      );
      if (amountLineIndex < 0) {
        pending = null;
        return;
      }
      const amountMatch = pending.lines[amountLineIndex].match(amountPattern);
      const rawDescription = [
        ...pending.lines.slice(0, amountLineIndex),
        pending.lines[amountLineIndex].slice(0, amountMatch.index),
      ]
        .join(" ")
        .replace(/\s+/g, " ")
        .replace(/\s+-\s*$/, "")
        .trim();
      const amount = parseSignedAmount(amountMatch[1]);
      if (currentDate && rawDescription && Number.isFinite(amount))
        parsed.push({ date: currentDate, description: rawDescription, amount });
      pending = null;
    };
    for (const pageLines of pages) {
      for (const originalLine of pageLines) {
        const line = originalLine.trim();
        if (!line || boilerplatePattern.test(line)) continue;
        const dateMatch = line.match(datePattern);
        if (dateMatch) {
          finishPending();
          currentDate = `${dateMatch[3]}-${monthNumbers[dateMatch[2].toUpperCase()]}-${String(dateMatch[1]).padStart(2, "0")}`;
          continue;
        }
        if (/^(?:total de entradas|total de sa[ií]das|saldo inicial|saldo final|rendimento l[ií]quido)\b/i.test(line)) {
          finishPending();
          continue;
        }
        if (!currentDate) continue;
        const hasAmount = amountPattern.test(line);
        const startsTransaction = transactionPattern.test(line);
        if (startsTransaction) {
          finishPending();
          pending = { lines: [line] };
        } else if (hasAmount && pending && pending.lines.some((part) => amountPattern.test(part))) {
          finishPending();
          pending = { lines: [line] };
        } else if (pending) {
          pending.lines.push(line);
        } else if (hasAmount) {
          pending = { lines: [line] };
        }
      }
    }
    finishPending();

    const occurrences = new Map(),
      entries = [],
      interestOperations = [];
    for (const transaction of parsed) {
      const normalizedDescription = transaction.description
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLocaleLowerCase("pt-BR")
        .replace(/\s+/g, " ")
        .trim();
      const descriptionKey = `${transaction.date}|${transaction.amount.toFixed(2)}|${normalizedDescription}`;
      const occurrence = (occurrences.get(descriptionKey) || 0) + 1;
      occurrences.set(descriptionKey, occurrence);
      const operationId = `nubank:${hashStatementIdentity(descriptionKey)}:${occurrence}`;
      const normalized = normalizeStatementText(transaction.description);
      const income = /^(?:transferencia recebida|pix recebido|resgate|deposito|rendimento|estorno recebido|credito recebido)\b/.test(normalized);
      if (income && /^rendimentos?\b/.test(normalized)) {
        interestOperations.push({ id: operationId, amount: transaction.amount });
        continue;
      }
      entries.push({
        id: uid(),
        externalId: operationId,
        type: income ? "income" : "expense",
        description: transaction.description,
        amount: transaction.amount,
        date: transaction.date,
        category: "Indefinido",
        sourceDescription: transaction.description,
        importSource: "nubank",
        note: "Importado de extrato PDF",
      });
    }
    if (interestOperations.length) {
      const interestDate = parsed.find((transaction) =>
        /^rendimentos?\b/.test(normalizeStatementText(transaction.description)),
      )?.date;
      entries.push({
        id: uid(),
        type: "income",
        description: "Rendimento",
        amount: Number(
          interestOperations
            .reduce((sum, operation) => sum + operation.amount, 0)
            .toFixed(2),
        ),
        date: `${interestDate?.slice(0, 7) || currentDate.slice(0, 7)}-01`,
        category: "Rendimentos",
        externalOperations: interestOperations,
        importSource: "nubank",
        note: "Total de rendimentos do extrato PDF",
      });
    }
    return entries;
  }
  function normalizeStatementText(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("pt-BR")
      .replace(/\s+/g, " ")
      .trim();
  }
  function hashStatementIdentity(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }
  async function importBankPDF(file) {
    if (!window.pdfjsLib) throw Error("Leitor de PDF indisponível.");
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() })
      .promise;
    const transactions = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber),
        content = await page.getTextContent(),
        lines = new Map();
      for (const item of content.items) {
        if (!item.str?.trim()) continue;
        const x = item.transform[4],
          y = Math.round(item.transform[5] / 2) * 2;
        if (!lines.has(y)) lines.set(y, []);
        lines.get(y).push({ x, text: item.str.trim() });
      }
      const pageText = [...lines.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([, items]) =>
          items
            .sort((a, b) => a.x - b.x)
            .map((item) => item.text)
            .join(" "),
        )
        .join("\n");
      transactions.push(
        ...parseBankStatementText(pageText, extractPdfDescriptions(lines)),
      );
    }
    const earnings = transactions.filter(
      (entry) => entry.externalOperations?.length,
    );
    if (earnings.length > 1) {
      const operations = [
        ...new Map(
          earnings
            .flatMap((entry) => entry.externalOperations)
            .map((operation) => [operation.id, operation]),
        ).values(),
      ];
      const firstEarningIndex = transactions.indexOf(earnings[0]);
      for (let index = transactions.length - 1; index >= 0; index--)
        if (transactions[index].externalOperations?.length)
          transactions.splice(index, 1);
      transactions.splice(firstEarningIndex, 0, {
        ...earnings[0],
        id: uid(),
        externalOperations: operations,
        amount: Number(
          operations
            .reduce((sum, operation) => sum + operation.amount, 0)
            .toFixed(2),
        ),
      });
    }
    return transactions;
  }
  function extractPdfDescriptions(lines) {
    const descriptions = new Map();
    const orderedLines = [...lines.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([y, items]) => ({
        y,
        items: [...items].sort((a, b) => a.x - b.x),
      }));
    const dateRows = [];
    const operations = [];
    for (const line of orderedLines)
      for (const item of line.items) {
        if (item.x < 89 && /\b\d{2}-\d{2}-\d{4}\b/.test(item.text))
          dateRows.push(line.y);
        if (item.x >= 180 && item.x < 308) {
          const match = item.text.match(/\b(\d{12,13})\b/);
          if (match) operations.push({ id: match[1], y: line.y });
        }
      }
    const nearestDateRow = (y) =>
      dateRows.reduce(
        (nearest, candidate) =>
          nearest === null || Math.abs(candidate - y) < Math.abs(nearest - y)
            ? candidate
            : nearest,
        null,
      );
    const descriptionsByDate = new Map();
    for (const line of orderedLines) {
      for (const item of line.items) {
        if (
          item.x < 70 ||
          item.x >= 197 ||
          /^descri[cç][aã]o$/i.test(item.text)
        )
          continue;
        const dateY = nearestDateRow(line.y);
        if (dateY === null || Math.abs(dateY - line.y) > 18) continue;
        if (!descriptionsByDate.has(dateY)) descriptionsByDate.set(dateY, []);
        descriptionsByDate
          .get(dateY)
          .push({ y: line.y, x: item.x, text: item.text });
      }
    }
    for (const operation of operations) {
      const dateY = nearestDateRow(operation.y);
      const words = descriptionsByDate.get(dateY) || [];
      const description = words
        .sort((a, b) => b.y - a.y || a.x - b.x)
        .map((word) => word.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (description) descriptions.set(operation.id, description);
    }
    return descriptions;
  }
  function parseBankStatementText(text, columnDescriptions = new Map()) {
    const dates = [...text.matchAll(/\b(\d{2})-(\d{2})-(\d{4})\b/g)],
      entries = [],
      seen = new Set();
    const interestOperations = [];
    let interestDate = "";
    dates.forEach((dateMatch, index) => {
      const start = dateMatch.index + dateMatch[0].length,
        end = dates[index + 1]?.index ?? text.length,
        segment = text.slice(start, end);
      const idMatch = segment.match(/\b(\d{12,13})\b/),
        amountMatch = (
          idMatch ? segment.slice(idMatch.index + idMatch[0].length) : segment
        ).match(/R\$\s*(-?[\d.]+,\d{2})/);
      if (!amountMatch) return;
      const signedAmount = parseSignedAmount(amountMatch[1]);
      let description = segment
        .slice(0, idMatch ? idMatch.index : segment.indexOf(amountMatch[0]))
        .replace(/[\s\n]+/g, " ")
        .trim();
      description = description
        .replace(/^(?:Data\s+Descri[cç][aã]o|Descri[cç][aã]o)\s*/i, "")
        .trim();
      const operationId =
        idMatch?.[1] ||
        `sem-id:${dateMatch[3]}${dateMatch[2]}${dateMatch[1]}:${description.toLocaleLowerCase("pt-BR")}:${signedAmount}`;
      description = columnDescriptions.get(idMatch?.[1]) || description;
      if (!description) description = "Movimentação do extrato";
      if (seen.has(operationId)) return;
      seen.add(operationId);
      const income = signedAmount > 0;
      if (income && /^rendimentos?\b/i.test(description)) {
        interestOperations.push({ id: operationId, amount: signedAmount });
        interestDate = `${dateMatch[3]}-${dateMatch[2]}-01`;
        return;
      }
      entries.push({
        id: uid(),
        externalId: operationId,
        type: income ? "income" : "expense",
        description,
        amount: Math.abs(signedAmount),
        date: `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`,
        category: categorizeBankEntry(description, income),
        sourceDescription: description,
        note: "Importado de extrato PDF",
      });
    });
    if (interestOperations.length)
      entries.push({
        id: uid(),
        type: "income",
        description: "Rendimento",
        amount: Number(
          interestOperations
            .reduce((sum, operation) => sum + operation.amount, 0)
            .toFixed(2),
        ),
        date: interestDate,
        category: "Rendimentos",
        externalOperations: interestOperations,
        note: "Total de rendimentos do extrato PDF",
      });
    return entries;
  }
  function parseSignedAmount(raw) {
    const value = String(raw || "")
      .trim()
      .replace(/R\$\s?/gi, "")
      .replace(/\s/g, "")
      .replace(/\./g, "")
      .replace(",", ".")
      .replace(/[^\d.-]/g, "");
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }
  function categorizeBankEntry(description, income) {
    const text = description
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    if (income && /pix recebido\s+guilherme marques dos santos/.test(text))
      return "Salário";
    return "Indefinido";
  }
  boot();
})();

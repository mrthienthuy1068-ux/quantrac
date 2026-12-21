"use strict";

const get = (id) => document.getElementById(id);
const DAY = 86_400_000;
const REFRESH_INTERVAL = 60_000;
const TIME_COLUMNS = 24;
const MISSING = "—";
const SVG_NS = "http://www.w3.org/2000/svg";
const number = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 8 });
const todayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" });
const localTime = new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit", year: "numeric", hourCycle: "h23" });

const sources = {
  vrain: { name: "Vrain", kind: "Mạng đo mưa", icon: "cloud-rain" },
  buonkuop: { name: "Buôn Kuốp", kind: "Hồ chứa Srêpôk", icon: "water" },
  vgtb: { name: "Vu Gia – Thu Bồn", kind: "Quan trắc lưu vực", icon: "water",
    url: "https://vgtb.thientaivietnam.com/kttv-monitoring" },
};
const categoryNames = Object.fromEntries([...document.querySelectorAll("input[name=category]")].map(
  (input) => [input.value, input.parentElement.textContent.trim()],
));
const statusLabels = {
  ok: "Đã cập nhật",
  stale: "Dữ liệu trễ",
  error: "Có lỗi",
  running: "Đang thu thập",
  empty: "Chưa có dữ liệu",
  pending: "Đang tải",
  unavailable: "Mất kết nối",
  unconfigured: "Chưa cấu hình",
};
const runLabels = { ok: "Thành công", error: "Có lỗi", running: "Đang chạy" };

const controls = Object.fromEntries(["source", "city", "station", "metric", "from", "to"].map((field) => [field, get("filter-" + field)]));
const requests = new Map();
const state = {
  view: "",
  applied: null,
  matrix: { data: null, page: 1, pageSize: 25, offset: 0, loading: false, mode: "history" },
  logs: { data: null, page: 1, pageSize: 20, loading: false },
  optionsLoading: false,
  optionsError: "",
  summary: null,
  refreshing: false,
  exporting: false,
  detail: null,
  catalog: [],
  timer: null,
  recoveryTimer: null,
  lastRefresh: 0,
};
const dialog = get("station-dialog");
const presets = document.querySelectorAll("[data-preset]");

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(tag, attrs, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const node = svg("svg", { class: "icon", "aria-hidden": "true" });
  node.append(svg("use", { href: "#i-" + name }));
  return node;
}

function notice(id, text = "") {
  const node = get(id);
  node.textContent = text;
  node.hidden = !text;
}

function showEmpty(id, title, detail = "") {
  const stateEl = get(id);
  stateEl.querySelector("strong").textContent = title;
  stateEl.querySelector("span")?.remove();
  if (detail) stateEl.append(element("span", "", detail));
  stateEl.hidden = false;
}

function today() {
  const parts = Object.fromEntries(todayFormat.formatToParts().map(({ type, value }) => [type, value]));
  return parts.year + "-" + parts.month + "-" + parts.day;
}

function shiftDate(day, days) {
  return new Date(Date.parse(day + "T00:00:00Z") + days * DAY).toISOString().slice(0, 10);
}

function shortDay(day, withYear = false) {
  if (!day) return MISSING;
  const [year, month, date] = day.slice(0, 10).split("-");
  return date + "/" + month + (withYear ? "/" + year : "");
}

function formatObservationTime(value) {
  return value ? value.slice(11) + " · " + shortDay(value, true) : MISSING;
}

function formatTime(value) {
  if (!value) return MISSING;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) {
    return value.slice(11) + " · " + shortDay(value, true);
  }
  // Legacy run logs used offset-less UTC timestamps.
  const iso = value.replace(" ", "T");
  const parsed = new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : iso + "Z");
  if (Number.isNaN(parsed.getTime())) return MISSING;
  const parts = Object.fromEntries(localTime.formatToParts(parsed).map(({ type, value }) => [type, value]));
  return parts.hour + ":" + parts.minute + " · " + parts.day + "/" + parts.month + "/" + parts.year;
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return MISSING;
  return value !== 0 && Math.abs(value) < 1e-8 ? value.toExponential() : number.format(value);
}

function queryString(values) {
  const query = new URLSearchParams();
  for (const [field, value] of Object.entries(values)) {
    if (value !== "" && value != null) query.set(field, value);
  }
  return query.toString();
}

async function fetchResponse(path, values, signal) {
  const query = queryString(values);
  const timeout = AbortSignal.timeout(path === "/export.xlsx" ? 120_000 : 20_000);
  const fetchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(path + (query ? "?" + query : ""), { cache: "no-store", signal: fetchSignal });
  if (response.ok) return response;
  if (response.status === 401) throw new Error("Cần đăng nhập lại để tiếp tục.");
  let detail;
  try {
    detail = (await response.json()).detail;
  } catch {
    // A proxy can send an HTML error page.
  }
  if (typeof detail === "string") throw new Error(detail);
  if (response.status === 422) throw new Error("Thông tin lọc chưa hợp lệ.");
  throw new Error("Máy chủ trả về lỗi " + response.status + ".");
}

async function api(path, values, signal) {
  return (await fetchResponse(path, values, signal)).json();
}

function errorText(prefix, error) {
  if (error.name === "TimeoutError") return prefix + " Máy chủ phản hồi quá lâu. Hãy thử lại.";
  return prefix + " " + (error instanceof TypeError ? "Kiểm tra kết nối và thử lại." : error.message);
}

function cancel(slot) {
  requests.get(slot)?.abort();
}

async function request(slot, action) {
  cancel(slot);
  const controller = new AbortController();
  requests.set(slot, controller);
  try {
    await action(controller.signal);
  } finally {
    if (requests.get(slot) === controller) requests.delete(slot);
  }
}

function statusBadge(status, label) {
  const badge = element("span", "status", label);
  badge.dataset.status = status;
  return badge;
}

function showSourceErrors(key) {
  get("log-source").value = key;
  get("log-status").value = "error";
  if (state.view === "logs") {
    void loadLogs(1, true);
  } else {
    state.logs.page = 1;
    state.logs.data = null;
    location.hash = "#nhat-ky";
    setView();
  }
  get("logs-heading").focus();
}

function renderSourceAlerts(summary) {
  const recovered = [];
  for (const [key, source] of Object.entries(sources)) {
    const result = summary[key];
    if (!result) continue;
    const failed = result.active_error ?? (result.last_run?.status === "error" ? result.last_run : null);
    const id = "source-alert-" + key;
    const previous = get(id);
    if (!failed) {
      if (previous && (result.last_run?.status === "ok" || (result.active_error === null && result.last_success))) {
        previous.remove();
        recovered.push(source.name);
      }
      continue;
    }
    const time = formatTime(failed.finished_at || failed.started_at);
    if (previous) {
      const stamp = previous.querySelector("span");
      if (stamp.textContent !== time) stamp.textContent = time;
      continue;
    }
    const row = element("div", "notice source-alert");
    row.id = id;
    const text = element("p");
    const warning = element("strong", "", "Không lấy được số liệu từ " + source.name);
    warning.setAttribute("role", "alert");
    text.append(warning, element("span", "", time));
    const logs = element("button", "", "Xem nhật ký");
    logs.type = "button";
    logs.setAttribute("aria-label", "Xem nhật ký lỗi " + source.name);
    logs.addEventListener("click", () => showSourceErrors(key));
    row.append(icon("warning"), text, logs);
    get("source-alerts").append(row);
  }
  clearTimeout(state.recoveryTimer);
  notice("source-recovery", recovered.length ? "Đã thu thập lại được số liệu từ " + recovered.join(", ") + "." : "");
  if (recovered.length) state.recoveryTimer = setTimeout(() => notice("source-recovery"), 12_000);
}

function renderSummary(unavailable = false) {
  const cards = document.createDocumentFragment();
  for (const [key, source] of Object.entries(sources)) {
    const result = state.summary?.[key];
    const status = unavailable ? "unavailable" : (result?.status || "pending");
    const card = element("article", "source-card");
    card.dataset.source = key;
    const header = element("div", "source-card-header");
    const mark = element("div", "source-card-icon");
    mark.append(icon(source.icon));
    const label = element("div");
    const title = element("h3", "", source.name);
    if (source.url) {
      const link = element("a", "source-link", source.name);
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute("aria-label", "Mở trang quan trắc " + source.name + " trong thẻ mới");
      link.append(icon("external"));
      title.replaceChildren(link);
    }
    label.append(title, element("p", "source-kind", source.kind));
    header.append(mark, label, statusBadge(status, statusLabels[status] || statusLabels.unavailable));

    const metrics = element("dl", "source-metrics");
    const summaryValues = [
      [key === "vgtb" ? "Trạm, hồ có mẫu" : "Số trạm", formatNumber(result?.stations), ""],
      ["Dòng đã lưu", formatNumber(result?.rows), ""],
      ["Mẫu gần nhất", formatObservationTime(result?.last_ts), "source-latest"],
    ];
    for (const [title, value, className] of summaryValues) {
      const detail = element("div");
      detail.append(element("dt", "", title), element("dd", className, value));
      if (className && result?.age_minutes != null) detail.title = "Tuổi mẫu: " + formatNumber(result.age_minutes) + " phút";
      metrics.append(detail);
    }
    const history = element("div", "source-history");
    const successful = result ? (result.last_success ? formatTime(result.last_success) : "Chưa ghi nhận") : MISSING;
    history.append(element("span", "", "Lần lấy thành công gần nhất"), element("strong", "", successful));
    card.append(header, metrics, history);
    cards.append(card);
  }
  get("source-cards").replaceChildren(cards);
  get("status-checked").textContent = state.summary ? "Kiểm tra lúc " + formatTime(state.summary.now) : "";
}

function loadSummary() {
  return request("summary", async (signal) => {
    try {
      const result = await api("/api/summary", {}, signal);
      if (signal.aborted) return;
      state.summary = result;
      notice("summary-notice");
      renderSourceAlerts(result);
      renderSummary();
    } catch (error) {
      if (signal.aborted) return;
      notice("summary-notice", errorText("Không đọc được trạng thái nguồn.", error));
      renderSummary(true);
    }
  });
}

function filterDraft() {
  const fields = Object.fromEntries(Object.entries(controls).map(([key, node]) => [key, key === "station" ? node.value.trim() : node.value]));
  return { ...fields, category: get("data-filters").elements.category.value };
}

function syncFilterState() {
  const draft = filterDraft();
  const changed = Object.entries(draft).some(([key, value]) => value !== state.applied?.[key]);
  get("filters-dirty").hidden = !changed;
  get("apply").disabled = state.optionsLoading || (state.matrix.loading && !changed);
  get("kttv-stations").disabled = state.optionsLoading;

  const day = today();
  for (const preset of presets) {
    const [from, to] = presetDates(preset.dataset.preset, day);
    preset.setAttribute("aria-pressed", String(draft.from === from && draft.to === to));
  }
}

function setOptions(select, label, options) {
  const selected = select.value;
  select.replaceChildren(new Option(label, ""), ...options.map(([value, name]) => new Option(name, value)));
  select.value = options.some(([value]) => value === selected) ? selected : "";
}

function loadOptions() {
  const { source, city, category } = filterDraft();
  state.optionsLoading = true;
  controls.city.disabled = controls.city.options.length <= 1;
  controls.metric.disabled = true;
  syncFilterState();
  return request("options", async (signal) => {
    try {
      const options = await api("/api/filters", { source, city, category }, signal);
      if (signal.aborted) return;
      setOptions(controls.source, "Tất cả nguồn", options.sources.map((key) => [key, sources[key].name]));
      if (source && !controls.source.value) return loadOptions();
      setOptions(controls.city, "Tất cả địa phương", options.cities.map((name) => [name, name]));
      setOptions(controls.metric, "Tất cả chỉ tiêu", options.metrics.map(({ id, label, unit }) => [id, label + (unit ? " (" + unit + ")" : "")]));
      controls.city.disabled = false;
      controls.metric.disabled = false;
      state.optionsError = "";
      notice("filters-notice");
    } catch (error) {
      if (!signal.aborted) {
        state.optionsError = errorText("Không tải được lựa chọn bộ lọc. Bấm Làm mới để thử lại.", error);
        setOptions(controls.city, "Tất cả địa phương", []);
        setOptions(controls.metric, "Tất cả chỉ tiêu", []);
        controls.city.disabled = true;
        controls.metric.disabled = true;
        notice("filters-notice", state.optionsError);
      }
    } finally {
      if (!signal.aborted) {
        state.optionsLoading = false;
        syncFilterState();
      }
    }
  });
}

function presetDates(preset, day = today()) {
  if (preset === "today") return [day, day];
  if (preset === "yesterday") {
    const previous = shiftDate(day, -1);
    return [previous, previous];
  }
  return [shiftDate(day, 1 - Number(preset)), day];
}

function syncActions() {
  const visible = state.view === "data" ? state.matrix : state.logs;
  get("refresh").disabled = state.refreshing || visible.loading;
  get("refresh").setAttribute("aria-busy", String(state.refreshing));
  get("export").disabled = state.exporting || !state.applied || (state.matrix.loading && !state.matrix.data);
  get("export").setAttribute("aria-busy", String(state.exporting));
  get("export").querySelector("span").textContent = state.exporting ? "Đang tạo Excel…" : "Tải Excel";
  syncFilterState();
}

function setPageControls(kind, total, groupsOnPage) {
  const table = state[kind];
  const pages = Math.max(1, Math.ceil(total / table.pageSize));
  const first = (table.page - 1) * table.pageSize + 1;
  const last = first + groupsOnPage - 1;
  get(kind + "-footer").hidden = !groupsOnPage;
  get(kind + "-count").textContent = groupsOnPage
    ? "Hiển thị " + formatNumber(first) + "–" + formatNumber(last) + " trên " + formatNumber(total)
    : "";
  get(kind + "-page").textContent = formatNumber(table.page) + " / " + formatNumber(pages);
  get(kind + "-prev").setAttribute("aria-disabled", String(table.loading || table.page <= 1));
  get(kind + "-next").setAttribute("aria-disabled", String(table.loading || table.page >= pages));
}

function stationLocation(group) {
  return [sources[group.source]?.name || group.source, group.source === "vgtb" && group.uuid,
    categoryNames[group.category], group.city].filter(Boolean).join(" · ");
}

function siteArea(site) {
  return site.river || site.district || site.basin || "";
}

function searchKey(value) {
  return value.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
}

function renderCatalog() {
  const gauges = state.applied.category === "kttv";
  const waterLevels = gauges && state.applied.metric === "water_level_m";
  get("catalog-name").textContent = gauges ? "Trạm KTTV" : "Trạm / hồ";
  get("catalog-group").hidden = gauges;
  get("catalog-latest").textContent = waterLevels ? "Mực nước đã lưu gần nhất" : "Lần đo gần nhất đã lưu";
  const area = get("catalog-area").value;
  const term = searchKey(get("catalog-search").value);
  const sites = state.catalog.filter((site) => (!area || siteArea(site) === area)
    && (!term || [site.station, site.uuid, site.city, site.river, site.basin, site.district]
      .some((value) => value && searchKey(String(value)).includes(term))));
  const rows = document.createDocumentFragment();
  const activeId = document.activeElement?.closest(".catalog-station")?.id;
  let withData = 0;
  for (const site of sites) {
    const row = element("tr");
    const name = element("td");
    const title = element("strong", "", site.station);
    if (waterLevels) {
      const button = element("button", "catalog-station");
      button.id = "catalog-station-" + site.id;
      button.type = "button";
      button.setAttribute("aria-label", "Xem mực nước trạm " + site.station + " · " + site.uuid);
      button.append(title, icon("chart"));
      button.addEventListener("click", () => openStation({ ...site, station_id: site.id, metric: "water_level_m" }, button.id));
      name.append(button);
    } else name.append(title);
    name.append(element("small", "", [site.uuid, site.city].filter(Boolean).join(" · ")));
    const levels = [["BĐ1", site.bd1], ["BĐ2", site.bd2], ["BĐ3", site.bd3], ["MNDBT", site.normal_level]]
      .filter(([, value]) => Number.isFinite(value)).map(([label, value]) => label + " " + formatNumber(value) + " m");
    const time = waterLevels ? site.last_level_ts : site.last_ts;
    const last = element("td");
    if (time) {
      withData++;
      if (waterLevels) last.append(element("strong", "", formatNumber(site.last_level_m) + " m"));
      last.append(element(waterLevels ? "small" : "span", "", formatObservationTime(time)));
    } else {
      last.textContent = "Chưa có số liệu";
    }
    row.append(name);
    if (!gauges) row.append(element("td", "", categoryNames[site.category]));
    row.append(element("td", "", siteArea(site) || MISSING), last, element("td", "", levels.join(" · ") || MISSING));
    rows.append(row);
  }
  get("catalog-body").replaceChildren(rows);
  if (activeId) get(activeId)?.focus({ preventScroll: true });
  const saved = withData ? withData + " có số liệu đã lưu" : "Chưa có số liệu đã lưu";
  get("catalog-count").textContent = sites.length
    ? sites.length + (gauges ? " trạm" : " trạm / hồ") + " · " + saved
    : state.catalog.length ? "Không tìm thấy trạm hoặc hồ phù hợp." : "Chưa có trạm hoặc hồ nào theo bộ lọc đã áp dụng.";
}

function loadCatalog() {
  const panel = get("site-catalog");
  const { source, city, category, station } = state.applied;
  panel.hidden = Boolean(source && source !== "vgtb");
  panel.querySelector("summary").textContent = category === "kttv"
    ? "Danh sách trạm KTTV Vu Gia – Thu Bồn" : "Danh mục trạm và hồ Vu Gia – Thu Bồn";
  cancel("catalog");
  if (!panel.open || panel.hidden || state.view !== "data") return;
  get("catalog-count").textContent = "Đang tải danh mục…";
  return request("catalog", async (signal) => {
    try {
      const sites = await api("/api/stations", { source: "vgtb", category, city, q: station, limit: 500 }, signal);
      if (signal.aborted) return;
      state.catalog = sites;
      const areas = [...new Set(sites.map(siteArea).filter(Boolean))].sort((a, b) => a.localeCompare(b, "vi"));
      setOptions(get("catalog-area"), "Tất cả khu vực", areas.map((area) => [area, area]));
      renderCatalog();
    } catch (error) {
      if (signal.aborted) return;
      state.catalog = [];
      renderCatalog();
      get("catalog-count").textContent = errorText("Không tải được danh mục.", error);
    }
  });
}

function latestCells(row, values) {
  const times = Object.keys(values).sort();
  if (!times.length) {
    row.append(element("td", "no-observations", "Chưa có số liệu"), element("td", "latest-value", MISSING),
      element("td", "", MISSING), element("td", "latest-value", MISSING));
    return;
  }
  const ts = times.at(-1);
  const previousTs = times.at(-2);
  const latest = values[ts];
  const previous = values[previousTs];
  const lastValue = element("td", "latest-value", formatNumber(latest.value));
  if (latest.text) lastValue.title = latest.text;
  if (latest.text?.startsWith("Xu thế: ")) lastValue.append(element("small", "", latest.text));
  const change = Number.isFinite(latest.value) && Number.isFinite(previous?.value) ? latest.value - previous.value : null;
  row.append(element("td", "", formatObservationTime(ts)), lastValue,
    element("td", "", previous ? formatObservationTime(previousTs) : MISSING),
    element("td", "latest-value", (change > 0 ? "+" : "") + formatNumber(change)));
}

function renderMatrix() {
  const matrix = state.matrix;
  const data = matrix.data;
  const hasRows = Boolean(data?.groups.length);
  get("matrix-scroll").hidden = !hasRows;
  const latest = matrix.mode === "latest";
  const noTimes = !latest && !data?.times.length;
  get("time-navigation").hidden = !hasRows || latest || noTimes;
  get("matrix-table").classList.toggle("latest-table", latest);
  get("matrix-table").classList.toggle("no-times", noTimes);
  get("matrix-table").caption.textContent = latest ? "Mẫu mới nhất và chênh lệch so với mẫu liền trước trong kỳ" : "Số liệu theo trạm, chỉ tiêu và thời điểm (giờ Việt Nam)";
  setPageControls("matrix", data?.total_groups ?? 0, data?.groups.length ?? 0);
  if (!data) return;

  const range = shortDay(data.from, true) + (data.from === data.to ? "" : " – " + shortDay(data.to, true));
  get("matrix-meta").textContent = (state.applied.category ? categoryNames[state.applied.category] + " · " : "") + range + " · " + formatNumber(data.total_groups) + " nhóm trạm–chỉ tiêu · " + formatNumber(data.total_readings) + " mẫu";
  get("display-note").textContent = data.display_note || "";
  if (!hasRows) {
    const needsVgtb = state.applied.source === "vgtb" || state.applied.category === "irrigation";
    const detail = needsVgtb && state.summary?.vgtb?.status === "unconfigured"
      ? "Nguồn Vu Gia – Thu Bồn chưa được cấu hình."
      : "Chọn khoảng ngày hoặc bộ lọc khác.";
    showEmpty("matrix-state", "Không có số liệu", detail);
    return;
  }

  get("matrix-state").hidden = true;
  const lastOffset = Math.max(0, Math.floor((data.times.length - 1) / TIME_COLUMNS) * TIME_COLUMNS);
  matrix.offset = Math.min(matrix.offset, lastOffset);
  const times = data.times.slice(matrix.offset, matrix.offset + TIME_COLUMNS);
  get("matrix-table").style.setProperty("--visible-hours", times.length);
  const first = times[0];
  const last = times.at(-1);
  get("time-range").textContent = first && last
    ? first.slice(11) + " " + shortDay(first) + " – " + last.slice(11) + " " + shortDay(last)
    : MISSING;
  get("time-prev").disabled = matrix.loading || matrix.offset === 0;
  get("time-next").disabled = matrix.loading || matrix.offset === lastOffset;

  const days = element("tr");
  const hours = element("tr");
  const stationHeading = element("th", "sticky-station", "Trạm / hồ");
  const metricHeading = element("th", "sticky-metric", "Chỉ tiêu");
  for (const heading of [stationHeading, metricHeading]) {
    heading.scope = "col";
    heading.rowSpan = latest || noTimes ? 1 : 2;
    days.append(heading);
  }
  let dayHeader;
  if (latest) {
    for (const label of ["Thời điểm đo", "Giá trị", "Thời điểm trước", "Chênh lệch"]) {
      const th = element("th", "", label);
      th.scope = "col";
      days.append(th);
    }
  } else if (noTimes) {
    const heading = element("th", "", "Số liệu trong kỳ");
    heading.scope = "col";
    days.append(heading);
  } else times.forEach((ts, index) => {
    const startsDay = index === 0 || ts.slice(0, 10) !== times[index - 1].slice(0, 10);
    if (startsDay) {
      dayHeader = element("th", "day-start", shortDay(ts, true));
      dayHeader.scope = "colgroup";
      days.append(dayHeader);
    } else {
      dayHeader.colSpan += 1;
    }
    const hour = element("th", startsDay ? "hour-header day-start" : "hour-header", ts.slice(11));
    hour.scope = "col";
    hours.append(hour);
  });
  get("matrix-head").replaceChildren(...(latest || noTimes ? [days] : [days, hours]));

  const active = document.activeElement?.closest(".station-button")?.dataset;
  const body = document.createDocumentFragment();
  let restoreFocus;
  for (const group of data.groups) {
    const row = element("tr");
    const station = element("th", "sticky-station");
    station.scope = "row";
    const button = element("button", "station-button");
    button.type = "button";
    button.dataset.stationId = group.station_id;
    button.dataset.metric = group.metric;
    button.setAttribute("aria-label", "Chi tiết " + group.station + " · " + group.metric_label);
    button.append(element("strong", "", group.station), icon("external"), element("small", "", stationLocation(group)));
    button.addEventListener("click", () => openStation(group));
    if (active?.stationId === button.dataset.stationId && active.metric === group.metric) restoreFocus = button;
    station.append(button);

    const metric = element("td", "sticky-metric");
    metric.append(element("span", "metric-label", group.metric_label));
    if (group.unit) metric.append(element("small", "", group.unit));
    if (!latest && !noTimes && !Object.keys(group.values).length) metric.append(element("small", "", "Chưa có số liệu"));
    row.append(station, metric);
    if (latest) latestCells(row, group.values);
    else if (noTimes) row.append(element("td", "no-observations", "Chưa có số liệu"));
    else times.forEach((ts, index) => {
      const reading = group.values[ts];
      const missing = !Number.isFinite(reading?.value);
      const classes = ["reading"];
      if (missing) classes.push("reading-missing");
      if (index === 0 || ts.slice(0, 10) !== times[index - 1].slice(0, 10)) classes.push("day-start");
      const cell = element("td", classes.join(" "), formatNumber(reading?.value));
      if (missing || reading?.text) cell.title = reading?.text || "Chưa có số liệu";
      row.append(cell);
    });
    body.append(row);
  }
  get("matrix-body").replaceChildren(body);
  restoreFocus?.focus({ preventScroll: true });
}

function loadMatrix(page = state.matrix.page, reset = false) {
  const matrix = state.matrix;
  matrix.loading = true;
  get("matrix-scroll").setAttribute("aria-busy", "true");
  notice("matrix-notice");
  if (reset) {
    matrix.data = null;
    matrix.page = 1;
    matrix.offset = 0;
  }
  if (!matrix.data) {
    get("matrix-meta").textContent = "Đang tải dữ liệu…";
    showEmpty("matrix-state", "Đang tải số liệu");
    renderMatrix();
  } else {
    setPageControls("matrix", matrix.data.total_groups, matrix.data.groups.length);
    get("time-prev").disabled = true;
    get("time-next").disabled = true;
  }
  syncActions();
  return request("matrix", async (signal) => {
    let resetScroll = false;
    try {
      const filters = { ...state.applied, page, page_size: matrix.pageSize, mode: matrix.mode };
      let result = await api("/api/matrix", filters, signal);
      const limit = Math.max(1, Math.ceil(result.total_groups / result.page_size));
      if (page > limit && !signal.aborted) result = await api("/api/matrix", { ...filters, page: limit }, signal);
      if (signal.aborted) return;
      if (result.page !== matrix.page || reset) {
        matrix.offset = 0;
        resetScroll = true;
      }
      matrix.data = result;
      matrix.page = result.page;
    } catch (error) {
      if (signal.aborted) return;
      notice("matrix-notice", errorText("Không tải được số liệu.", error));
      if (!matrix.data) {
        get("matrix-meta").textContent = "";
        showEmpty("matrix-state", "Chưa tải được số liệu", "Bấm Làm mới để thử lại.");
      }
    } finally {
      if (!signal.aborted) {
        matrix.loading = false;
        get("matrix-scroll").setAttribute("aria-busy", "false");
        renderMatrix();
        if (resetScroll) get("matrix-scroll").scrollTo(0, 0);
        syncActions();
      }
    }
  });
}

function renderLogs() {
  const data = state.logs.data;
  const hasRows = Boolean(data?.runs.length);
  get("logs-scroll").hidden = !hasRows;
  setPageControls("logs", data?.total ?? 0, data?.runs.length ?? 0);
  if (!data) return;
  get("logs-meta").textContent = formatNumber(data.total) + " lần thu thập";
  if (!hasRows) {
    showEmpty("logs-state", "Không có nhật ký phù hợp", "Chọn nguồn hoặc kết quả khác.");
    return;
  }
  get("logs-state").hidden = true;
  const rows = document.createDocumentFragment();
  for (const run of data.runs) {
    const row = element("tr");
    const status = element("td");
    status.append(statusBadge(run.status, runLabels[run.status] || run.status || MISSING));
    row.append(
      element("td", "", formatTime(run.started_at)),
      element("td", "", formatTime(run.finished_at)),
      element("td", "", sources[run.source]?.name || run.source),
      status,
      element("td", "", formatNumber(run.rows)),
      element("td", "", run.message || MISSING),
    );
    rows.append(row);
  }
  get("logs-body").replaceChildren(rows);
}

function loadLogs(page = state.logs.page, reset = false) {
  const logs = state.logs;
  logs.loading = true;
  get("logs-scroll").setAttribute("aria-busy", "true");
  notice("logs-notice");
  if (reset) {
    logs.data = null;
    logs.page = 1;
  }
  if (!logs.data) {
    get("logs-meta").textContent = "Đang tải nhật ký…";
    showEmpty("logs-state", "Đang tải nhật ký");
    renderLogs();
  } else {
    setPageControls("logs", logs.data.total, logs.data.runs.length);
  }
  syncActions();
  return request("logs", async (signal) => {
    let resetScroll = false;
    try {
      const filters = { source: get("log-source").value, status: get("log-status").value, page, page_size: logs.pageSize };
      let result = await api("/api/runs", filters, signal);
      const limit = Math.max(1, Math.ceil(result.total / result.page_size));
      if (page > limit && !signal.aborted) result = await api("/api/runs", { ...filters, page: limit }, signal);
      if (signal.aborted) return;
      resetScroll = result.page !== logs.page || reset;
      logs.data = result;
      logs.page = result.page;
    } catch (error) {
      if (signal.aborted) return;
      notice("logs-notice", errorText("Không tải được nhật ký.", error));
      if (!logs.data) {
        get("logs-meta").textContent = "";
        showEmpty("logs-state", "Chưa tải được nhật ký", "Bấm Làm mới để thử lại.");
      }
    } finally {
      if (!signal.aborted) {
        logs.loading = false;
        get("logs-scroll").setAttribute("aria-busy", "false");
        renderLogs();
        if (resetScroll) get("logs-scroll").scrollTo(0, 0);
        syncActions();
      }
    }
  });
}

function chartDomain(values, rain) {
  let lower = Infinity;
  let upper = -Infinity;
  for (const value of values) {
    lower = Math.min(lower, value);
    upper = Math.max(upper, value);
  }
  if (rain) lower = Math.min(0, lower);
  if (lower === upper) {
    const padding = Math.max(Math.abs(lower) * 0.01, 1);
    upper += padding;
    if (!rain) lower -= padding;
  }
  return { lower, upper };
}

function renderChart(series, values) {
  const chart = get("series-chart");
  chart.replaceChildren();
  if (!values.length) return;

  const rain = series.metric === "rain_mm" || series.metric === "rain_counter_mm";
  const { lower, upper } = chartDomain(values, rain);
  const { points } = series;
  const left = 67;
  const right = 644;
  const top = 24;
  const bottom = 196;
  const step = (right - left) / Math.max(points.length, 1);
  const stamps = points.map((point) => Date.parse(point.ts.replace(" ", "T") + "+07:00"));
  const duration = stamps.at(-1) - stamps[0];
  const x = (index) => duration
    ? left + step / 2 + (right - left - step) * (stamps[index] - stamps[0]) / duration : (left + right) / 2;
  const y = (value) => bottom - (bottom - top) * (value - lower) / (upper - lower);
  const plot = svg("svg", { viewBox: "0 0 676 234", role: "img", "aria-labelledby": "series-graph-title", "aria-describedby": "series-graph-description" });
  plot.append(
    svg("title", { id: "series-graph-title" }, series.metric_label + " · " + series.station.station),
    svg("desc", { id: "series-graph-description" },
      (rain ? "Biểu đồ cột. Vạch ngang tại đường gốc biểu thị giá trị 0." : "Biểu đồ đường. Đường ngắt tại thời điểm thiếu giá trị.")
      + " Có " + formatNumber(values.length) + " giá trị số trên " + formatNumber(points.length) + " thời điểm. Đơn vị " + (series.unit || MISSING) + ". Số liệu chi tiết có trong bảng bên dưới."),
    svg("text", { x: left, y: 17 }, series.unit || ""),
  );

  for (let tick = 0; tick <= 4; tick++) {
    const value = lower + (upper - lower) * tick / 4;
    const pos = y(value);
    plot.append(
      svg("line", { x1: left, x2: right, y1: pos, y2: pos, class: "gridline" }),
      svg("text", { x: left - 9, y: pos + 4, "text-anchor": "end" }, formatNumber(value)),
    );
  }
  plot.append(
    svg("line", { x1: left, x2: right, y1: bottom, y2: bottom, class: "axis" }),
    svg("line", { x1: left, x2: left, y1: top, y2: bottom, class: "axis" }),
  );

  const lastIndex = points.length - 1;
  const ticks = [...new Set([0, Math.round(lastIndex / 3), Math.round(lastIndex * 2 / 3), lastIndex])];
  for (const [count, index] of ticks.entries()) {
    const ts = points[index].ts;
    const edge = count === 0 ? "start" : count === ticks.length - 1 ? "end" : "middle";
    const labelX = edge === "start" ? left : edge === "end" ? right : x(index);
    plot.append(svg("text", { x: labelX, y: bottom + 23, "text-anchor": edge }, ts.slice(11) + " " + shortDay(ts)));
  }

  if (rain) {
    const baseline = y(0);
    const width = Math.min(step * 0.72, 22);
    points.forEach((point, index) => {
      if (!Number.isFinite(point.value)) return;
      const position = y(point.value);
      if (point.value === 0) {
        plot.append(svg("line", { x1: x(index) - width / 2, x2: x(index) + width / 2, y1: baseline, y2: baseline, class: "zero" }));
      } else {
        plot.append(svg("rect", { x: x(index) - width / 2, y: Math.min(position, baseline), width, height: Math.abs(baseline - position), class: "bar" }));
      }
    });
  } else {
    const parts = [];
    let previous = false;
    points.forEach((point, index) => {
      if (!Number.isFinite(point.value)) {
        previous = false;
        return;
      }
      parts.push((previous ? "L" : "M") + x(index) + " " + y(point.value));
      const isolated = !previous && !Number.isFinite(points[index + 1]?.value);
      if (values.length <= 80 || isolated) plot.append(svg("circle", { cx: x(index), cy: y(point.value), r: 2.7, class: "series-point" }));
      previous = true;
    });
    plot.append(svg("path", { d: parts.join(" "), class: "series-line" }));
  }
  chart.append(plot);
}

function renderSeries(series) {
  const values = series.points.map((point) => point.value).filter(Number.isFinite);
  const unitLabel = series.unit ? " (" + series.unit + ")" : "";
  get("chart-metric").textContent = series.metric_label + unitLabel;
  get("chart-dates").textContent = shortDay(series.from, true) + (series.from === series.to ? "" : " – " + shortDay(series.to, true));
  get("chart-no-values").hidden = values.length > 0;
  const stats = get("series-stats");
  stats.replaceChildren();
  if (values.length) {
    const min = values.reduce((a, b) => Math.min(a, b));
    const max = values.reduce((a, b) => Math.max(a, b));
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    for (const [label, value] of [["Thấp nhất", min], ["Cao nhất", max], ["Trung bình mẫu", mean]]) {
      const entry = element("div");
      entry.append(element("dt", "", label), element("dd", "", formatNumber(value) + " " + series.unit));
      stats.append(entry);
    }
  }
  get("series-value-heading").textContent = "Giá trị" + unitLabel;
  renderChart(series, values);
  const rows = document.createDocumentFragment();
  for (const point of series.points) {
    const row = element("tr");
    row.append(element("td", "", formatObservationTime(point.ts)), element("td", "", formatNumber(point.value)), element("td", "", point.text || MISSING));
    rows.append(row);
  }
  get("series-body").replaceChildren(rows);
  get("station-state").hidden = true;
  get("station-detail").hidden = false;
}

function loadSeries(detail) {
  return request("series", async (signal) => {
    notice("station-notice");
    try {
      const result = await api("/api/series", detail.query, signal);
      if (!signal.aborted && dialog.open) renderSeries(result);
    } catch (error) {
      if (signal.aborted || !dialog.open) return;
      notice("station-notice", errorText("Không tải được biểu đồ.", error));
      if (get("station-detail").hidden) get("station-state").hidden = true;
    }
  });
}

function openStation(group, catalogButtonId = null) {
  state.detail = {
    catalogButtonId,
    stationId: String(group.station_id),
    metric: group.metric,
    query: { station_id: group.station_id, metric: group.metric, from: state.applied.from, to: state.applied.to },
  };
  get("station-title").textContent = group.station;
  get("station-description").textContent = stationLocation(group);
  get("series-details").open = false;
  get("station-detail").hidden = true;
  showEmpty("station-state", "Đang tải biểu đồ");
  dialog.showModal();
  void loadSeries(state.detail);
}

async function downloadExcel() {
  state.exporting = true;
  syncActions();
  notice("export-notice");
  const filters = { ...state.applied };
  try {
    const response = await fetchResponse("/export.xlsx", filters);
    const file = await response.blob();
    if (!file.size || file.type.includes("text/html")) throw new Error("Máy chủ chưa trả về tệp Excel hợp lệ.");
    const url = URL.createObjectURL(file);
    const link = element("a");
    link.href = url;
    link.download = "quantrac_" + filters.from + "_" + filters.to + ".xlsx";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    notice("export-notice", errorText("Không tải được tệp Excel.", error));
  } finally {
    state.exporting = false;
    syncActions();
  }
}

async function refresh() {
  if (state.refreshing) return;
  state.lastRefresh = Date.now();
  state.refreshing = true;
  syncActions();
  try {
    const visible = state.view === "data" ? state.matrix : state.logs;
    const work = [loadSummary()];
    if (state.view === "data" && get("site-catalog").open) work.push(loadCatalog());
    if (!visible.loading) work.push(state.view === "data" ? loadMatrix() : loadLogs());
    if (dialog.open && state.detail) work.push(loadSeries(state.detail));
    await Promise.all(work);
  } finally {
    state.refreshing = false;
    syncActions();
  }
}

function configureTimer() {
  clearInterval(state.timer);
  if (document.hidden || !get("auto-refresh").checked) return;
  state.timer = setInterval(() => {
    if (!document.hidden && get("auto-refresh").checked) void refresh();
  }, REFRESH_INTERVAL);
}

function setView() {
  const view = location.hash === "#nhat-ky" ? "logs" : "data";
  if (view === state.view) return;
  if (state.view) {
    const previousTable = state.view === "data" ? "matrix" : "logs";
    cancel(previousTable);
    state[previousTable].loading = false;
  }
  if (dialog.open) dialog.close();
  state.view = view;
  const data = view === "data";
  get("data-view").hidden = !data;
  get("logs-view").hidden = data;
  get("export").hidden = !data;
  if (!data) notice("export-notice");
  get("page-title").textContent = data ? "Dữ liệu quan trắc" : "Nhật ký thu thập";
  get("page-description").textContent = data
    ? "Theo dõi trạm thủy văn, hồ chứa và hồ thủy lợi theo thời điểm đo."
    : "Kiểm tra kết quả và thông báo từ các lần thu thập dữ liệu.";
  for (const item of document.querySelectorAll("[data-view]")) {
    if (item.dataset.view === view) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  if (data && state.optionsError && !state.optionsLoading) void loadOptions();
  void (data ? loadMatrix() : loadLogs());
}

function validateDates(draft) {
  const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!dayPattern.test(draft.from) || !dayPattern.test(draft.to)) {
    return ["Chọn ngày bắt đầu và ngày kết thúc hợp lệ.", !dayPattern.test(draft.from) ? "from" : "to"];
  }
  if (draft.from < "1970-01-01" || draft.to < "1970-01-01") {
    return ["Chọn ngày từ năm 1970 trở đi.", draft.from < "1970-01-01" ? "from" : "to"];
  }
  if (draft.from > draft.to) return ["Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.", "to"];
  if (Date.parse(draft.to) - Date.parse(draft.from) >= 31 * DAY) return ["Chọn khoảng thời gian tối đa 31 ngày.", "to"];
  return null;
}

function applyFilters(openGauges = false) {
  if (state.optionsLoading) return;
  const draft = filterDraft();
  const invalid = validateDates(draft);
  if (invalid) {
    notice("filters-notice", invalid[0]);
    controls[invalid[1]].focus();
    return;
  }
  notice("filters-notice", state.optionsError);
  notice("export-notice");
  if (openGauges || ["category", "source", "city", "station"].some((key) => state.applied[key] !== draft[key])) {
    get("catalog-search").value = "";
    get("catalog-area").value = "";
  }
  state.applied = draft;
  void loadCatalog();
  void loadMatrix(1, true);
  if (openGauges) {
    const panel = get("site-catalog");
    panel.open = true;
    panel.querySelector(".table-scroll").scrollTo(0, 0);
    panel.querySelector("summary").focus({ preventScroll: true });
    panel.scrollIntoView({ block: "start" });
  }
}

get("data-filters").addEventListener("submit", (event) => {
  event.preventDefault();
  applyFilters();
});

get("kttv-stations").addEventListener("click", async () => {
  const form = get("data-filters");
  form.elements.category.value = "kttv";
  controls.source.value = "vgtb";
  controls.city.value = "";
  controls.station.value = "";
  await loadOptions();
  if (state.optionsLoading || state.optionsError || form.elements.category.value !== "kttv" || controls.source.value !== "vgtb") return;
  controls.metric.value = "water_level_m";
  applyFilters(true);
});

get("site-catalog").addEventListener("toggle", () => void loadCatalog());
get("catalog-area").addEventListener("change", renderCatalog);
get("catalog-search").addEventListener("input", renderCatalog);

for (const preset of presets) {
  preset.addEventListener("click", () => {
    [controls.from.value, controls.to.value] = presetDates(preset.dataset.preset);
    syncFilterState();
  });
}
controls.source.addEventListener("change", () => {
  setOptions(controls.city, "Tất cả địa phương", []);
  setOptions(controls.metric, "Tất cả chỉ tiêu", []);
  void loadOptions();
});
controls.city.addEventListener("change", () => void loadOptions());
for (const input of get("data-filters").elements.category) {
  input.addEventListener("change", () => {
    setOptions(controls.city, "Tất cả địa phương", []);
    setOptions(controls.metric, "Tất cả chỉ tiêu", []);
    void loadOptions();
  });
}
for (const button of document.querySelectorAll("[data-mode]")) {
  button.addEventListener("click", () => {
    if (state.matrix.mode === button.dataset.mode) return;
    state.matrix.mode = button.dataset.mode;
    state.matrix.data = null;
    state.matrix.offset = 0;
    for (const item of document.querySelectorAll("[data-mode]")) {
      item.setAttribute("aria-pressed", String(item === button));
    }
    get("matrix-scroll").scrollLeft = 0;
    void loadMatrix();
  });
}
get("data-filters").addEventListener("input", syncFilterState);
get("refresh").addEventListener("click", () => {
  configureTimer();
  if (state.view === "data" && !state.optionsLoading) void loadOptions();
  void refresh();
});
get("auto-refresh").addEventListener("change", configureTimer);
get("export").addEventListener("click", () => void downloadExcel());
for (const key of ["source", "status"]) {
  get("log-" + key).addEventListener("change", () => void loadLogs(1, true));
}

for (const [direction, delta] of [["prev", -1], ["next", 1]]) {
  get("matrix-" + direction).addEventListener("click", (event) => {
    if (event.currentTarget.getAttribute("aria-disabled") !== "true") void loadMatrix(state.matrix.page + delta);
  });
  get("logs-" + direction).addEventListener("click", (event) => {
    if (event.currentTarget.getAttribute("aria-disabled") !== "true") void loadLogs(state.logs.page + delta);
  });
  get("time-" + direction).addEventListener("click", () => {
    state.matrix.offset += delta * TIME_COLUMNS;
    get("matrix-scroll").scrollLeft = 0;
    renderMatrix();
  });
}

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  cancel("series");
  const detail = state.detail;
  state.detail = null;
  const trigger = get(detail?.catalogButtonId) || [...get("matrix-body").querySelectorAll(".station-button")].find(
    (button) => button.dataset.stationId === detail?.stationId && button.dataset.metric === detail.metric,
  );
  if (state.view === "data") (trigger || get("matrix-scroll")).focus({ preventScroll: true });
});
window.addEventListener("hashchange", setView);
document.addEventListener("visibilitychange", () => {
  configureTimer();
  if (!document.hidden && get("auto-refresh").checked && Date.now() - state.lastRefresh >= REFRESH_INTERVAL) void refresh();
});

[controls.from.value, controls.to.value] = presetDates("today");
state.applied = filterDraft();
renderSummary();
setView();
void loadOptions();
void refresh();
configureTimer();

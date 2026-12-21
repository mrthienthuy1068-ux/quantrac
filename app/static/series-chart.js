"use strict";

// One chart and one set of event listeners serve both the inline panel and its dialog.
function createSeriesChart({ get, element, svg, formatNumber, shortDay, formatObservationTime }) {
  const HOUR = 3_600_000;
  const plot = get("series-chart");
  const tooltip = get("chart-tooltip");
  const thresholdButton = get("chart-threshold");
  const periods = get("chart-periods").querySelectorAll("button");
  const average = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });
  const isRain = (metric) => ["rain_mm", "rain_counter_mm", "dam_rain_mm"].includes(metric);
  const numeric = (point) => Number.isFinite(point?.value);
  let series = null;
  let points = [];
  let latest = null;
  let period = "all";
  let selected = 0;
  let geometry = null;

  function clear() {
    series = null;
    points = [];
    latest = null;
    geometry = null;
    period = "all";
    thresholdButton.setAttribute("aria-pressed", "true");
    tooltip.hidden = true;
    plot.replaceChildren(tooltip);
    get("series-body").replaceChildren();
  }

  function update(data) {
    // API timestamps are local to Vietnam, including optional seconds.
    const hourlyGauge = data.station.source === "vgtb" && data.station.category === "kttv"
      && data.metric === "water_level_m";
    const samples = data.points.map((point) => ({
      ...point, time: Date.parse(point.ts.replace(" ", "T") + "+07:00"),
    }));
    if (hourlyGauge) {
      // The VGTB hourly matrix can omit a whole timestamp. Do not manufacture observations.
      for (let i = 1; i < samples.length; i++) {
        samples[i].gapBefore = samples[i].time - samples[i - 1].time > HOUR;
      }
    }
    series = { ...data, points: samples, bar: isRain(data.metric) };
    latest = samples.findLast(numeric);
    const unit = data.unit ? " (" + data.unit + ")" : "";
    get("station-panel").dataset.type = series.bar ? "bar" : "line";
    get("chart-metric").textContent = data.metric_label + unit;
    get("series-value-heading").textContent = "Giá trị" + unit;
    thresholdButton.hidden = !hourlyGauge || !Number.isFinite(data.station.bd1);
    thresholdButton.textContent = thresholdButton.hidden ? "" : "Báo động 1 · " + formatNumber(data.station.bd1) + " m";
    get("chart-no-values").hidden = Boolean(latest);
    get("chart-display").hidden = !latest;
    renderWindow();
  }

  function renderWindow() {
    const previous = !tooltip.hidden && points[selected]?.ts;
    if (!latest) period = "all";
    // End quick ranges at the last measurement, even if the API includes empty future slots.
    points = period === "all" ? series.points : series.points.filter((point) =>
      point.time > latest.time - Number(period) * HOUR && point.time <= latest.time);
    for (const button of periods) {
      const hours = button.dataset.hours;
      button.setAttribute("aria-pressed", String(hours === period));
      button.title = hours === "all" || !latest ? "Toàn bộ khoảng ngày đã chọn"
        : hours + " giờ tính đến " + formatObservationTime(latest.ts);
    }
    const dates = get("chart-dates");
    if (period === "all") {
      dates.textContent = shortDay(series.from, true) + (series.from === series.to ? "" : " – " + shortDay(series.to, true));
    } else {
      const first = points[0].ts;
      const start = first.slice(0, 10) === latest.ts.slice(0, 10) ? first.slice(11) : formatObservationTime(first);
      dates.textContent = (first === latest.ts ? "" : start + " – ") + formatObservationTime(latest.ts);
    }
    const rows = document.createDocumentFragment();
    for (const point of points) {
      const row = element("tr");
      row.append(element("td", "", formatObservationTime(point.ts)),
        element("td", "", formatNumber(point.value)), element("td", "", point.text || "—"));
      rows.append(row);
    }
    get("series-body").replaceChildren(rows);
    get("series-details").hidden = !points.length;
    if (!latest) {
      geometry = null;
      plot.replaceChildren(tooltip);
      tooltip.hidden = true;
      get("series-stats").replaceChildren();
      return;
    }
    const index = previous ? points.findIndex((point) => point.ts === previous) : -1;
    selected = index >= 0 ? index : points.indexOf(latest);
    renderStats();
    draw();
  }

  function renderStats() {
    let min = Infinity, max = -Infinity, count = 0, total = 0;
    let gap = false;
    points.forEach((point, index) => {
      if (index > 0 && point.gapBefore) gap = true;
      if (!numeric(point)) return;
      min = Math.min(min, point.value);
      max = Math.max(max, point.value);
      total += point.value;
      count++;
    });
    const time = latest.ts.slice(11) + (series.from === series.to ? "" : " · " + shortDay(latest.ts));
    const mean = total / count;
    // Avoid rounding the mean beyond either observed extreme on nearly flat series.
    const precise = Math.abs(mean) < .01 || mean - min < .005 || max - mean < .005;
    const entries = [
      ["Lúc " + time, formatNumber(latest.value)],
      series.metric === "rain_mm" ? ["Tổng lượng mưa", formatNumber(total)] : ["Thấp nhất", formatNumber(min)],
      ["Trung bình", precise ? formatNumber(mean) : average.format(mean)],
      ["Cao nhất", formatNumber(max)],
    ];
    const stats = get("series-stats");
    stats.replaceChildren();
    for (const [label, value] of entries) {
      const entry = element("div");
      const reading = element("dd", "", value);
      if (series.unit) reading.append(" ", element("small", "", series.unit));
      entry.append(element("dt", "", label), reading);
      stats.append(entry);
    }
    let note = "Rê chuột, chạm hoặc dùng phím mũi tên để xem số đo theo giờ Việt Nam.";
    if (count < points.length || gap) {
      note += " Thống kê chỉ tính " + formatNumber(count) + " số đo có giá trị.";
      if (!series.bar) note += " Đường biểu diễn ngắt tại khoảng thiếu.";
    }
    get("chart-help").textContent = note;
  }

  function verticalScale(threshold) {
    let low = series.bar ? 0 : latest.value;
    let high = low;
    for (const point of points) {
      if (!numeric(point)) continue;
      low = Math.min(low, point.value);
      high = Math.max(high, point.value);
    }
    if (threshold !== null) {
      low = Math.min(low, threshold);
      high = Math.max(high, threshold);
    }
    // A difference smaller than the displayed precision can also make low / step
    // exceed the safe integer range. Use a padded, flat scale for such series.
    if (high - low <= Math.max(1e-8, Math.abs(low) * 1e-10)) {
      const padding = Math.max(Math.abs(low) * .01, series.unit === "m" ? .1 : 1);
      high += padding;
      if (!series.bar) low -= padding;
    }
    const raw = (high - low) / 4;
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((n) => n * power >= raw) || 10) * power;
    const first = Math.floor(low / step + 1e-8);
    const last = Math.ceil(high / step - 1e-8);
    const count = Math.min(7, last - first + 1);
    return Array.from({ length: count }, (_, i) => Number(((first + i) * step).toPrecision(12)));
  }

  // Search measured times instead of assuming uniform sampling intervals.
  function nearest(x, position) {
    let lo = 0, hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x(mid) < position) lo = mid + 1;
      else hi = mid;
    }
    return lo && position - x(lo - 1) < x(lo) - position ? lo - 1 : lo;
  }

  function drawTimes(graph, { x, bottom }, multiDay) {
    const last = points.length - 1;
    const span = x(last) - x(0);
    const slots = Math.max(1, Math.min(8, Math.floor(span / 65)));
    const ticks = [0];
    for (let i = 1; i < slots; i++) {
      const index = nearest(x, x(0) + i * span / slots);
      if (x(index) - x(ticks.at(-1)) >= 52 && x(last) - x(index) >= 52) ticks.push(index);
    }
    if (last && span >= 52) ticks.push(last);
    for (const index of ticks) {
      const ts = points[index].ts;
      const attrs = { x: x(index), y: bottom + 19, "text-anchor": "middle" };
      graph.append(svg("text", attrs, ts.slice(11)));
      if (multiDay) graph.append(svg("text", { ...attrs, y: bottom + 33 }, shortDay(ts)));
    }
  }

  function drawBars(graph, { x, y, left, right }) {
    const baseline = y(0);
    points.forEach((point, i) => {
      if (!numeric(point)) return;
      const cx = x(i);
      const before = i ? cx - x(i - 1) : 2 * (cx - left);
      const after = i < points.length - 1 ? x(i + 1) - cx : 2 * (right - cx);
      const width = Math.max(.8, Math.min(36, Math.min(before, after) * .66));
      if (point.value === 0) {
        graph.append(svg("line", { class: "zero", x1: cx - width / 2, x2: cx + width / 2, y1: baseline, y2: baseline }));
      } else {
        const cy = y(point.value);
        graph.append(svg("rect", { class: "bar", x: cx - width / 2, y: Math.min(cy, baseline),
          width, height: Math.max(.8, Math.abs(baseline - cy)), rx: Math.min(3, width / 5) }));
      }
    });
  }

  function drawLines(graph, { x, y, left, right, bottom }, threshold) {
    const gradient = svg("linearGradient", { id: "chart-wash", x1: 0, y1: 0, x2: 0, y2: 1 });
    gradient.append(svg("stop", { offset: 0, "stop-opacity": .2 }), svg("stop", { offset: 1, "stop-opacity": .01 }));
    const defs = svg("defs", {});
    defs.append(gradient);
    graph.append(defs);

    const line = [], area = [];
    const markers = document.createDocumentFragment();
    const dense = (right - left) / points.length < 12;
    let start = null;
    points.forEach((point, index) => {
      if (!numeric(point)) return;
      const cx = x(index), cy = y(point.value);
      if (start === null) start = cx;
      const command = (numeric(points[index - 1]) && !point.gapBefore ? "L" : "M") + cx + " " + cy;
      line.push(command);
      area.push(command);
      const next = points[index + 1];
      const end = !numeric(next) || next.gapBefore;
      if (point === latest) {
        markers.append(svg("circle", { class: "halo", cx, cy, r: 9 }), svg("circle", { class: "end", cx, cy, r: 5 }));
      } else if (!dense || (start === cx && end)) {
        markers.append(svg("circle", { class: "series-point", cx, cy, r: 2.7 }));
      }
      if (end) {
        area.push("V" + bottom + "H" + start + "Z");
        start = null;
      }
    });
    graph.append(svg("path", { d: area.join(" "), fill: "url(#chart-wash)" }));
    if (threshold !== null) {
      graph.append(svg("path", { class: "threshold", d: "M" + left + " " + y(threshold) + "H" + right }));
    }
    graph.append(svg("path", { class: "series-line", d: line.join(" ") }), markers);
  }

  function draw() {
    if (!latest || !plot.clientWidth || !plot.clientHeight) return;
    const width = plot.clientWidth, height = plot.clientHeight;
    const threshold = !thresholdButton.hidden && thresholdButton.getAttribute("aria-pressed") === "true"
      ? series.station.bd1 : null;
    const multiDay = points[0].ts.slice(0, 10) !== points.at(-1).ts.slice(0, 10);
    const ticks = verticalScale(threshold);
    const labels = ticks.map(formatNumber);
    const left = Math.max(30, Math.max(...labels.map((s) => s.length)) * 6.5 + 9);
    const right = width - (points.at(-1).ts.length > 16 ? 25 : 17);
    const top = 15, bottom = height - (multiDay ? 41 : 26);
    const duration = points.at(-1).time - points[0].time;
    const inset = series.bar ? Math.min(24, (right - left) / points.length / 2) : 0;
    const x = (i) => duration ? left + inset + (right - left - 2 * inset) * (points[i].time - points[0].time) / duration
      : (left + right) / 2;
    const y = (value) => bottom - (bottom - top) * (value - ticks[0]) / (ticks.at(-1) - ticks[0]);
    const graph = svg("svg", { viewBox: "0 0 " + width + " " + height, "aria-hidden": "true" });
    const cursor = svg("g", {});
    geometry = { x, y, left, right, top, bottom, cursor };
    ticks.forEach((tick, index) => {
      const cy = y(tick);
      graph.append(
        svg("path", { class: index ? "gridline" : "axis", d: "M" + left + " " + cy + "H" + right }),
        svg("text", { x: left - 8, y: cy + 4, "text-anchor": "end" }, labels[index]),
      );
    });
    drawTimes(graph, geometry, multiDay);
    if (series.bar) drawBars(graph, geometry);
    else drawLines(graph, geometry, threshold);
    graph.append(cursor);
    plot.replaceChildren(graph, tooltip);
    plot.setAttribute("aria-label", series.metric_label + " tại " + series.station.station + ", chọn thời điểm đo");
    plot.setAttribute("aria-valuemin", "0");
    plot.setAttribute("aria-valuemax", points.length - 1);
    track(selected, !tooltip.hidden);
  }

  function track(index, visible = true) {
    if (!geometry) return;
    const { x, y, top, bottom, cursor } = geometry;
    selected = Math.max(0, Math.min(points.length - 1, index));
    const point = points[selected];
    const label = numeric(point) ? (formatNumber(point.value) + " " + series.unit).trim() : "Chưa có số liệu";
    const time = formatObservationTime(point.ts);
    plot.setAttribute("aria-valuenow", selected);
    plot.setAttribute("aria-valuetext", time + ", " + label);
    tooltip.hidden = !visible;
    cursor.replaceChildren();
    if (!visible) return;
    const cx = x(selected), cy = numeric(point) ? y(point.value) : (top + bottom) / 2;
    cursor.append(svg("path", { class: "guide", d: "M" + cx + " " + top + "V" + bottom }));
    if (numeric(point)) {
      cursor.append(svg("circle", { class: "halo", cx, cy, r: 10 }), svg("circle", { class: "end", cx, cy, r: 5 }));
    }
    tooltip.replaceChildren(time + " ", element("strong", "", label));
    tooltip.style.left = Math.max(0, Math.min(plot.clientWidth - tooltip.offsetWidth, cx - tooltip.offsetWidth / 2)) + "px";
    tooltip.style.top = (cy > tooltip.offsetHeight + 14 ? cy - tooltip.offsetHeight - 12 : cy + 12) + "px";
  }

  function inspect(event) {
    if (!geometry) return;
    const index = nearest(geometry.x, event.clientX - plot.getBoundingClientRect().left);
    if (tooltip.hidden || selected !== index) track(index);
  }

  plot.addEventListener("pointermove", inspect);
  plot.addEventListener("pointerdown", inspect);
  plot.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "touch") track(selected, false);
  });
  plot.addEventListener("focus", () => track(selected));
  plot.addEventListener("blur", () => track(selected, false));
  plot.addEventListener("keydown", (event) => {
    const index = {
      ArrowLeft: selected - 1, ArrowDown: selected - 1, ArrowRight: selected + 1, ArrowUp: selected + 1,
      Home: 0, End: points.length - 1,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    track(index);
  });
  for (const button of periods) {
    button.addEventListener("click", () => {
      if (period === button.dataset.hours) return;
      period = button.dataset.hours;
      tooltip.hidden = true;
      renderWindow();
      get("series-details").querySelector(".table-scroll").scrollTop = 0;
    });
  }
  thresholdButton.addEventListener("click", () => {
    thresholdButton.setAttribute("aria-pressed", String(thresholdButton.getAttribute("aria-pressed") !== "true"));
    draw();
  });
  new ResizeObserver(draw).observe(plot);

  return { isRain, update, clear };
}

(() => {
  const usageCounts = ["requests", "input_tokens", "cache_read_tokens", "cache_write_input_tokens", "output_tokens", "total_tokens"];
  const compactUsageCount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

  function curvePath(points) {
    return points.map(([x, y], index) => {
      if (!index) return `M${x},${y}`;
      const [previousX, previousY] = points[index - 1], middle = (previousX + x) / 2;
      return `C${middle},${previousY} ${middle},${y} ${x},${y}`;
    }).join(" ");
  }

  function create({ time, element, phrase, localize, text, finite, number, mib, tableRow, emptyTable, document, navigator, modelLabel = value => value, usageChanged = () => {}, motionAllowed = () => false }) {
    const calendar = element?.("activity-calendar");
    calendar?.addEventListener("keydown", event => {
      const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key];
      if (!step || !event.target.matches?.("button.calendar-day")) return;
      const usable = [...calendar.querySelectorAll("button.calendar-day:not(:disabled)")];
      const index = usable.indexOf(event.target);
      if (index < 0) return;
      const next = usable[Math.max(0, Math.min(usable.length - 1, index + step))];
      if (!next || next === event.target) return;
      event.preventDefault();
      for (const button of usable) button.tabIndex = button === next ? 0 : -1;
      next.focus();
    });
    function usageValues(row) {
      const rate = Number.isFinite(row.cache_hit_rate) && row.cache_hit_rate >= 0 && row.cache_hit_rate <= 1
        ? `${row.cache_hit_rate_partial ? "~" : ""}${(row.cache_hit_rate * 100).toFixed(1)}%` : "—";
      return [modelLabel(row.model), ...usageCounts.map(key => number(row[key])), rate];
    }
    
    let usageData = null;
    let analyticsSignature, calendarSignature;
    let selectedUsageDate = "";
    let selectedUsageEnd = "";
    let previousRange = "all";
    let dailySignature, dailySelection, chartVisible = false, motionPending = false;
    let motionTargets = [];
    const animations = new Set();

    function stopMotion() {
      for (const animation of animations) animation.cancel();
      animations.clear();motionPending = false;
    }

    function playMotion() {
      if (!motionPending || !chartVisible || !motionAllowed()) return;
      stopMotion();
      for (const { node, line, point } of motionTargets) {
        if (!node.animate) continue;
        const animation = node.animate(point ? [{ opacity: 0 }, { opacity: 1 }] : line
          ? [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }]
          : [{ transform: "scaleY(0)" }, { transform: "scaleY(1)" }],
        { duration: point ? 200 : line ? 600 : 450, easing: "cubic-bezier(0.25, 1, 0.5, 1)" });
        animations.add(animation);
        animation.finished?.then(() => animations.delete(animation), () => animations.delete(animation));
      }
    }

    function revealChart() { motionPending = true;playMotion(); }
    function setChartVisible(value) { chartVisible = value;if (value) playMotion();else if (animations.size) stopMotion(); }

    function svgNode(tag, attributes) {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
      return node;
    }

    function renderDaily(daily, model, maximum) {
      const line = element("analytics-view").value === "line";
      const signature = JSON.stringify([daily, model, line]);
      if (signature === dailySignature && selectedUsageDate === dailySelection) return;
      const changed = signature !== dailySignature;
      dailySignature = signature;dailySelection = selectedUsageDate;
      stopMotion();motionTargets = [];
      const chart = element("daily-bars");
      chart.className = line ? "daily-bars daily-lines" : "daily-bars";
      chart.replaceChildren();
      if (line) {
        const plot = svgNode("svg", { class: "daily-line-plot", viewBox: "0 0 1000 130", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
        for (const key of ["input_tokens", "output_tokens"]) {
          let segment = [];
          const color = key === "input_tokens" ? "curve-input" : "curve-output";
          const flush = () => {
            if (segment.length > 1) {
              const path = svgNode("path", { d: curvePath(segment), class: `daily-curve ${color}`, pathLength: 1, "vector-effect": "non-scaling-stroke" });
              plot.append(path);motionTargets.push({ node: path, line: true });
            } else if (segment.length === 1) {
              const [x, y] = segment[0];
              const circle = svgNode("circle", { cx: x, cy: y, r: 2, class: color, fill: "none", "stroke-width": 2, "vector-effect": "non-scaling-stroke" });
              plot.append(circle);motionTargets.push({ node: circle, point: true });
            }
            segment = [];
          };
          daily.forEach((day, index) => {
            if (!day.available) { flush();return; }
            const point = analyticsPoint(day, model), x = (index + 0.5) / daily.length * 1000, y = 128 - point[key] / maximum * 124;
            segment.push([x, y]);
          });
          flush();
        }
        chart.append(plot);
      }
      for (const day of daily) {
        const point = analyticsPoint(day, model), button = dayButton(day, point);
        button.className = "daily-bar";
        if (!line) {
          const stack = document.createElement("span");stack.className = "bar-stack";
          for (const key of ["output_tokens", "input_tokens"]) {
            const segment = document.createElement("span");
            segment.className = key === "input_tokens" ? "bar-input" : "bar-output";
            segment.style.height = `${point[key] / maximum * 100}%`;
            stack.append(segment);
          }
          button.append(stack);motionTargets.push({ node: stack, line: false });
        }
        chart.append(button);
      }
      motionPending = changed;playMotion();
    }
    
    function renderUsageTable() {
      const day = !usageData.filters && selectedUsageDate && usageData.analytics?.days.find((entry) => entry.date === selectedUsageDate);
      const model = element("analytics-model").value;
      const total = day ? { ...analyticsPoint(day, model), model: "TOTAL" } : usageData.total;
      const rows = day ? day.models.filter((row) => !model || row.model === model).sort((a, b) => b.total_tokens - a.total_tokens || a.model.localeCompare(b.model)) : usageData.rows;
      const body = element("usage-body");
      body.replaceChildren();
      if (total.requests > 0) {
        for (const [index, row] of [total, ...rows].entries()) {
          const values = usageValues(row), entry = tableRow(values, { total: index === 0 });
          for (const [offset, key] of usageCounts.entries()) {
            const count = Number(row[key]);
            if (!Number.isFinite(count) || count < 100_000) continue;
            const cell = entry.children[offset + 1], exact = values[offset + 1];
            const abbreviation = document.createElement("span"), accessible = document.createElement("span");
            abbreviation.setAttribute("aria-hidden", "true");
            abbreviation.textContent = compactUsageCount.format(count);
            accessible.className = "sr-only";accessible.textContent = exact;
            cell.setAttribute("title", exact);
            cell.replaceChildren(abbreviation, accessible);
          }
          const mobile = document.createElement("details"), summary = document.createElement("summary"), stats = document.createElement("dl");
          mobile.className = "usage-row-details";stats.className = "usage-row-stats";
          localize(summary, "tools_details");
          for (const [column, key] of [[1, "usage_records"], [2, "input"], [3, "cache_read"], [4, "cache_write"], [5, "output"], [6, "total"], [7, "cache_hit"]]) {
            const field = document.createElement("div"), name = document.createElement("dt"), value = document.createElement("dd");
            localize(name, key);value.textContent = values[column];field.append(name, value);stats.append(field);
          }
          mobile.append(summary, stats);entry.children[0].append(mobile);
          localize(entry.children[7], "usage_cache_coverage", { known: number(row.cache_hit_known_requests), unknown: number(row.cache_hit_unknown_requests) }, "title");body.append(entry);
        }
      } else { emptyTable("usage-body", 8, usageData.filters ? "usage_empty_selection" : "no_usage_records"); }
      element("clear-usage-day").hidden = !selectedUsageDate;
      renderRangeDetails();
      renderUsageState();
      text("usage-note", "records_records_shown_of_models_models_shown_day", {
        records: number(total.requests), shown: number(rows.length), models: number(day ? rows.length : usageData.model_count),
        day: day ? phrase("zone_model", { zone: usageData.analytics.time_zone, model: model ? modelLabel(model) : phrase("all_models") }) : "",
      });
    }
    
    function renderUsageState() {
      const stored = usageData?.storage;
      if (element("usage-storage")) element("usage-storage").hidden = !stored;
      if (stored) {
        if (element("usage-storage-note")) text("usage-storage-note", "usage_storage_limit", {
          days: number(stored.archive_days), limit: number(stored.archive_max_bytes / 1048576),
        });
        const warning = element("usage-storage-warning");
        if (warning) {
          warning.hidden = !(stored.unconfirmed_records || stored.dropped_records || stored.archive_read_failures);
          if (!warning.hidden) text("usage-storage-warning", "usage_storage_gap");
        }
      }
      if (selectedUsageDate.startsWith("<")) text("usage-state", "usage_earlier_before", { date: selectedUsageDate.slice(1) });
      else text("usage-state", selectedUsageEnd ? `${selectedUsageDate} – ${selectedUsageEnd}` : selectedUsageDate || "local_log");
    }
    
    function analyticsPoint(day, model) {
      if (usageData?.filters) return day;
      return model ? day.models.find((row) => row.model === model) || { requests: 0, input_tokens: 0, output_tokens: 0 } : day;
    }
    
    function renderRangeDetails() {
      const details=element("usage-range-details");
      if(!details)return;
      const effective=selectedUsageEnd&&usageData?.filters?.from===selectedUsageDate&&usageData.filters.to===selectedUsageEnd;
      const filtered=effective?usageData.rows:[];
      details.hidden=filtered.length===0;
      const modelRow=row=>{
        const entry=document.createElement("li");
        localize(entry,"usage_range_model_detail",{model:modelLabel(row.model),records:number(row.requests),tokens:number(row.total_tokens)});
        return entry;
      };
      details.replaceChildren(...filtered.slice(0,8).map(modelRow));
      if(filtered.length<=8)return;
      const other=filtered.slice(8), modelCount=Math.max(filtered.length,usageData.model_count||0);
      const totals=filtered.slice(0,8).reduce((sum,row)=>({
        requests:sum.requests-row.requests,tokens:sum.tokens-row.total_tokens,
      }),{requests:usageData.total.requests,tokens:usageData.total.total_tokens});
      const item=document.createElement("li"), group=document.createElement("details"), summary=document.createElement("summary");
      localize(summary,"usage_range_other",{models:number(modelCount-8),records:number(totals.requests),tokens:number(totals.tokens)});
      group.append(summary);item.append(group);details.append(item);
      group.addEventListener("toggle",()=>{
        if(!group.open||group.children.length>1)return;
        const rows=document.createElement("ul");rows.append(...other.map(modelRow));group.append(rows);
        if(modelCount>filtered.length){
          const note=document.createElement("li");
          localize(note,"usage_range_unlisted",{models:number(modelCount-filtered.length)});rows.append(note);
        }
      });
    }

    function selectUsageDay(date, { refresh = true, end = "" } = {}) {
      const select = element("analytics-range");
      const hadDate = Boolean(selectedUsageDate);
      if (date && !selectedUsageDate) previousRange = select.value;
      selectedUsageDate = date;
      selectedUsageEnd = end;
      if(element("usage-range-from"))element("usage-range-from").value=date&&!date.startsWith("<")?date:"";
      if(element("usage-range-to"))element("usage-range-to").value=end||(date&&!date.startsWith("<")?date:"");
      for (const option of [...select.children]) if (option.value === "date") option.remove();
      if (date) {
        const option = document.createElement("option");option.value = "date";
        if (date.startsWith("<")) localize(option, "usage_earlier_before", { date: date.slice(1) });else option.textContent = end ? `${date} – ${end}` : date;
        select.append(option);select.value = "date";
      } else if (hadDate) select.value = previousRange;
      renderUsageTable();
      renderAnalytics();
      if (refresh) usageChanged();
    }
    
    function dayButton(day, point) {
      const button = document.createElement("button");
      button.type = "button";
      button.disabled = !day.available;
      button.dataset.date = day.date === "earlier" ? "<" + day.before : day.date;
      button.setAttribute("aria-pressed", String(selectedUsageEnd ? day.date >= selectedUsageDate && day.date <= selectedUsageEnd : day.date === selectedUsageDate));
      const description = !day.available ? phrase("no_retained_history")
        : phrase("calls_recorded_calls_input_input_output_output_cached_cached_inc", {
        calls: number(point.requests), input: number(point.input_tokens), output: number(point.output_tokens), cached: number(point.cache_read_tokens), partial: point.tokens_partial ? phrase("partial_token_counts") : "",
        });
      for (const attribute of ["title", "aria-label"]) localize(button, "date_description", { date: day.date === "earlier" ? phrase("usage_earlier_before", { date: day.before }) : day.date, description }, attribute);
      button.addEventListener("click", () => selectUsageDay(day.date === "earlier" ? "<" + day.before : day.date));
      return button;
    }
    
    function renderAnalytics() {
      const analytics = usageData?.analytics;
      if (!analytics) return;
      const model = element("analytics-model").value;
      const commonSignature = JSON.stringify([analytics, model, element("analytics-range").value, element("analytics-metric").value, selectedUsageDate, selectedUsageEnd]);
      const signature = `${commonSignature}:${element("analytics-view").value}`;
      if (signature === analyticsSignature) return;
      analyticsSignature = signature;
      const days = analytics.days;
      const range = element("analytics-range").value === "date" ? previousRange : element("analytics-range").value;
      const displayedDays = usageData.filters ? [...(analytics.earlier ? [analytics.earlier] : []), ...days] : range === "all" ? days : days.slice(-Number(range));
      const firstAvailable = displayedDays.findIndex(day => day.available);
      const daily = firstAvailable < 0 ? [] : displayedDays.slice(firstAvailable);
      const maximum = Math.max(1, ...daily.map((day) => {
        const point = analyticsPoint(day, model);
        return point.input_tokens + point.output_tokens;
      }));
      renderDaily(daily, model, maximum);
      const empty = daily.length === 0;
      for (const id of ["daily-bars", "daily-axis", "daily-legend"]) if (element(id)) element(id).hidden = empty;
      if (element("daily-empty")) element("daily-empty").hidden = !empty;
      text("daily-from", daily[0]?.date === "earlier" ? "usage_earlier" : daily[0]?.date || "—");
      text("daily-to", analytics.to);
      if (commonSignature === calendarSignature) return;
      calendarSignature = commonSignature;
      const metric = element("analytics-metric").value;
      const value = (day) => {
        const point = analyticsPoint(day, model);
        return metric === "tokens" ? point.input_tokens + point.output_tokens : point.requests;
      };
      const peak = Math.max(1, ...days.map(value));
      text("activity-scale", "metric_peak_peak", { metric: phrase(metric === "tokens" ? "input_output" : "recorded_usage"), peak: number(peak === 1 && days.every((day) => value(day) === 0) ? 0 : peak) });
      const calendar = element("activity-calendar");
      calendar.replaceChildren();
      const offset = (new Date(`${days[0].date}T00:00:00Z`).getUTCDay() + 6) % 7;
      const months = element("calendar-months");
      months.replaceChildren();
      const columns = Math.ceil((offset + days.length) / 7);
      let previousColumn = -4;
      days.forEach((day, index) => {
        if (index !== 0 && !day.date.endsWith("-01")) return;
        const column = Math.floor((offset + index) / 7);
        if (column - previousColumn < 4 || column + 4 > columns) return;
        previousColumn = column;
        const label = document.createElement("span");
        label.textContent = day.date.slice(0, 7);
        label.style.gridColumn = `${column + 1} / span 4`;
        months.append(label);
      });
      for (let index = 0; index < offset; index += 1) {
        const spacer = document.createElement("span");
        spacer.setAttribute("aria-hidden", "true");
        calendar.append(spacer);
      }
      const selectedDay = days.find(day => day.available && day.date === selectedUsageDate) || days.findLast(day => day.available);
      for (const day of days) {
        const button = dayButton(day, analyticsPoint(day, model));
        button.className = "calendar-day";
        button.tabIndex = day === selectedDay ? 0 : -1;
        const count = value(day);
        button.dataset.level = String(count > 0 ? Math.min(4, Math.ceil(count / peak * 4)) : 0);
        calendar.append(button);
      }
      text("analytics-note", "zone_from_to_retained_history_starts_first_oldest_day_may_be_par", {
        zone: analytics.time_zone, from: displayedDays[0]?.date === "earlier" ? analytics.first_date : displayedDays[0]?.date || analytics.from, to: analytics.to, first: analytics.first_date || phrase("unknown"),
        excluded: analytics.undated_records ? phrase("count_records_with_invalid_future_timestamps_excluded", { count: number(analytics.undated_records) }) : "",
        limit: analytics.models_truncated ? phrase("model_filters_limited_to_100_all_model_totals_include_the_remain") : "",
      });
      text("analytics-selection", selectedUsageDate ? "selected_date_model_totals_in_the_usage_table_above_all_history_" : "select_a_day_for_model_totals_calls_are_usage_records_not_messag", { date: selectedUsageDate, model: model || phrase("all_models") });
    }
    
    function updateAnalyticsModels() {
      const select = element("analytics-model");
      const previous = select.value;
      select.replaceChildren();
      for (const model of [...new Set(["", ...(usageData.available_models || usageData.analytics?.models || []), ...(previous ? [previous] : [])])]) {
        const option = document.createElement("option");
        option.value = model;
        if (model) option.textContent = modelLabel(model);
        else localize(option, "all_models");
        select.append(option);
      }
      select.value = previous;
    }
    
    function applyUsage(data, { changed }) {
      const sameProvider = (data.provider || "all") === (usageData?.provider || "all");
      if (!sameProvider && selectedUsageDate) selectUsageDay("", { refresh: false });
      usageData = { ...data, ...(!data.analytics && sameProvider && usageData?.analytics ? { analytics: usageData.analytics } : {}) };
      if (changed) {
        if (data.available_models || data.analytics) updateAnalyticsModels();
        renderUsageTable();
        if (data.analytics) renderAnalytics();
      }
      if (data.analytics) {
        text("analytics-updated", "updated_time", { time: time(Date.now()) });
      }
    }
    function refreshModelLabels() {
      if (!usageData) return;
      if (usageData.analytics) updateAnalyticsModels();
      renderUsageTable();
    }
    return { applyUsage, renderUsageState, renderAnalytics, renderUsageTable, selectUsageDay, usageValues, setChartVisible, revealChart, stopMotion, refreshModelLabels, get data() { return usageData; }, get selectedDate() { return selectedUsageDate; }, get selectedEndDate() { return selectedUsageEnd; } };
  }
  globalThis.ccdxDashboardUsage = { create, curvePath };
})();

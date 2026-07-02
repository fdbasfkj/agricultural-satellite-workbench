const state = {
  config: null,
  modules: [],
  filtered: [],
  selectedId: null,
  selectedModule: null,
  category: "全部",
  jobs: [],
  activeJobId: null,
  sourceEncoding: "utf-8",
  sourceDirty: false,
  searchIndex: -1,
  searchMatches: [],
  mapMode: "china",
  mapAnimationStarted: false,
  chinaBoundary: null,
  chinaBoundaryStatus: "idle",
  parameterTemplate: "auto",
  results: [],
  resultFilter: "all",
  resultQuery: "",
  lastResultRefreshKey: "",
  satelliteAoi: null,
  cdse: {
    username: "",
    authenticated: false,
    expiresIn: 0,
  },
  sentinelProducts: [],
  selectedSentinelProductId: null,
  satelliteMap: {
    center: { lon: 87.6, lat: 43.8 },
    zoom: 5,
  },
};

const $ = (id) => document.getElementById(id);

const SATELLITE_TILE_URLS = {
  "amap-vector": "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
  "amap-satellite": "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
};

let satelliteMapDrag = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (response.status === 401) {
    window.location.href = "/login";
    throw new Error("登录已过期，请重新登录。");
  }
  const data = await response.json();
  if (!data.ok) throw new Error(data.error || "请求失败");
  return data;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function setStatus(text, active = false) {
  $("moduleStatus").textContent = text;
  $("statusDot").style.background = active ? "var(--green)" : "var(--cyan)";
  $("statusDot").style.boxShadow = `0 0 16px ${active ? "var(--green)" : "var(--cyan)"}`;
}

function secondsToClock(seconds) {
  const s = Math.max(0, Number(seconds || 0));
  const mins = Math.floor(s / 60);
  const rest = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function quoteArg(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const escaped = text.replaceAll('"', '\\"');
  return /[\s()（）&]/.test(escaped) ? `"${escaped}"` : escaped;
}

function safeFileStem(text) {
  return String(text || "module").replace(/[\\/:*?"<>|()\s]+/g, "_").replace(/^_+|_+$/g, "") || "module";
}

function getOutputDefault(module) {
  if (!module || !state.config) return "";
  return `${state.config.workspace}\\_outputs\\${safeFileStem(module.name)}`;
}

const CHINA_POLYGON = [
  [73, 39], [80, 46], [91, 49], [103, 45], [116, 49], [124, 45], [132, 48],
  [126, 41], [121, 36], [123, 30], [116, 24], [108, 22], [101, 21], [96, 27],
  [88, 28], [82, 32], [76, 35],
];

const CHINA_POINTS = [
  { name: "北疆区域", lon: 87.6, lat: 44.0, color: "#fbbf24", labelDx: 9, labelDy: -8 },
  { name: "内蒙古河套灌区", lon: 107.83, lat: 40.81, color: "#34d399", labelDx: 9, labelDy: -8 },
  { name: "安阳区域", lon: 114.383, lat: 36.096, color: "#38bdf8", labelDx: 9, labelDy: 13 },
];

const CHINA_MAINLAND_BOUNDS = [73.2, 17.2, 135.6, 54.5];
const SOUTH_CHINA_SEA_BOUNDS = [105.0, 3.0, 124.0, 23.5];

function updateMapLegend() {
  const boundaryLabel = state.chinaBoundaryStatus === "ready"
    ? "GS(2024)0650 边界"
    : state.chinaBoundaryStatus === "loading"
      ? "标准边界加载中"
      : "边界备用视图";
  $("mapLegend").innerHTML = [
    ["#fbbf24", "北疆区域"],
    ["#34d399", "河套灌区"],
    ["#38bdf8", "安阳区域"],
    ["#d7e8ff", boundaryLabel],
  ].map(([color, label]) => `<span class="legend-item"><i class="legend-dot" style="background:${color};color:${color}"></i>${label}</span>`).join("");
}

async function loadChinaBoundary() {
  if (state.chinaBoundaryStatus === "loading" || state.chinaBoundaryStatus === "ready") return;
  state.chinaBoundaryStatus = "loading";
  updateMapLegend();
  try {
    const data = await api("/api/boundary/china?level=province");
    state.chinaBoundary = data;
    state.chinaBoundaryStatus = "ready";
  } catch (error) {
    console.warn(error);
    state.chinaBoundaryStatus = "fallback";
  }
  updateMapLegend();
}

function setupMissionMap() {
  const canvas = $("missionMap");
  if (!canvas || state.mapAnimationStarted) return;
  state.mapAnimationStarted = true;
  updateMapLegend();
  document.querySelectorAll(".map-mode").forEach((button) => {
    button.addEventListener("click", () => {
      state.mapMode = button.dataset.mapMode;
      document.querySelectorAll(".map-mode").forEach((item) => item.classList.toggle("active", item.dataset.mapMode === state.mapMode));
      if (state.mapMode === "china") loadChinaBoundary();
    });
  });
  const ctx = canvas.getContext("2d");
  const draw = (time) => {
    resizeCanvas(canvas);
    drawMissionMap(ctx, canvas, time / 1000);
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

function resizeCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.floor(rect.width * ratio));
  const height = Math.max(1, Math.floor(rect.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function drawMissionMap(ctx, canvas, t) {
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  drawMapGrid(ctx, w, h, t);
  drawChinaMap(ctx, w, h, t);
  drawScanSweep(ctx, w, h, t);
}

function drawMapGrid(ctx, w, h, t) {
  ctx.save();
  ctx.globalAlpha = 0.7;
  ctx.strokeStyle = "rgba(56, 189, 248, 0.12)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= w; x += w / 12) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y <= h; y += h / 8) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(18, 214, 197, 0.18)";
  for (let i = 0; i < 4; i++) {
    const offset = ((t * 28 + i * 90) % (w + 160)) - 80;
    ctx.beginPath();
    ctx.moveTo(offset, 0);
    ctx.lineTo(offset + 180, h);
    ctx.stroke();
  }
  ctx.restore();
}

function chinaProject(lon, lat, w, h) {
  const project = fittedGeoProject(CHINA_MAINLAND_BOUNDS, w, h, { targetAspect: 2.65 });
  return project(lon, lat);
}

function fittedGeoProject(bounds, w, h, options = {}) {
  const [minLon, minLat, maxLon, maxLat] = bounds || CHINA_MAINLAND_BOUNDS;
  const targetAspect = options.targetAspect || 2.35;
  const maxWidth = w * (options.widthRatio || 0.74);
  const maxHeight = h * (options.heightRatio || 0.9);
  let drawH = maxHeight;
  let drawW = drawH * targetAspect;
  if (drawW > maxWidth) {
    drawW = maxWidth;
    drawH = drawW / targetAspect;
  }
  const padX = (w - drawW) / 2 + w * (options.offsetX || 0);
  const padY = (h - drawH) / 2 + h * (options.offsetY || 0);
  return (lon, lat) => [
    padX + ((lon - minLon) / Math.max(1, maxLon - minLon)) * drawW,
    padY + ((maxLat - lat) / Math.max(1, maxLat - minLat)) * drawH,
  ];
}

function ringTouchesBounds(ring, bounds) {
  const [minLon, minLat, maxLon, maxLat] = bounds;
  return ring.some(([lon, lat]) => lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat);
}

function drawPolygon(ctx, points, project, w, h, fill, stroke) {
  ctx.beginPath();
  points.forEach(([lon, lat], index) => {
    const [x, y] = project(lon, lat, w, h);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;
  ctx.fill();
  ctx.stroke();
}

function drawChinaBoundary(ctx, boundary, project, t, options = {}) {
  const features = boundary?.features || [];
  const filterBounds = options.filterBounds;
  ctx.save();
  features.forEach((feature, featureIndex) => {
    const alpha = 0.09 + (featureIndex % 4) * 0.012;
    for (const ring of feature.rings || []) {
      if (filterBounds && !ringTouchesBounds(ring, filterBounds)) continue;
      ctx.beginPath();
      ring.forEach(([lon, lat], index) => {
        const [x, y] = project(lon, lat);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fillStyle = `rgba(18, 214, 197, ${alpha})`;
      ctx.fill();
    }
  });

  ctx.shadowColor = "rgba(18, 214, 197, 0.65)";
  ctx.shadowBlur = 16 + Math.sin(t * 1.8) * 4;
  for (const feature of features) {
    for (const ring of feature.rings || []) {
      if (filterBounds && !ringTouchesBounds(ring, filterBounds)) continue;
      ctx.beginPath();
      ring.forEach(([lon, lat], index) => {
        const [x, y] = project(lon, lat);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.strokeStyle = "rgba(18, 214, 197, 0.72)";
      ctx.lineWidth = 1.15;
      ctx.stroke();
    }
  }
  ctx.shadowBlur = 0;
  ctx.strokeStyle = "rgba(215, 232, 255, 0.22)";
  ctx.lineWidth = 0.75;
  for (const feature of features) {
    for (const ring of feature.rings || []) {
      if (filterBounds && !ringTouchesBounds(ring, filterBounds)) continue;
      ctx.beginPath();
      ring.forEach(([lon, lat], index) => {
        const [x, y] = project(lon, lat);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawMapNotice(ctx, text, w, h) {
  ctx.save();
  ctx.fillStyle = "rgba(215, 232, 255, 0.68)";
  ctx.font = `${Math.max(12, w / 112)}px Microsoft YaHei UI`;
  ctx.fillText(text, w * 0.05, h * 0.94);
  ctx.restore();
}

function drawSouthChinaSeaInset(ctx, boundary, w, h, t) {
  const insetW = Math.min(190, w * 0.18);
  const insetH = Math.min(126, h * 0.48);
  const x = w - insetW - 24;
  const y = h - insetH - 30;
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = "rgba(5, 11, 20, 0.62)";
  ctx.strokeStyle = "rgba(56, 189, 248, 0.28)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(0, 0, insetW, insetH, 8);
  ctx.fill();
  ctx.stroke();
  const project = fittedGeoProject(SOUTH_CHINA_SEA_BOUNDS, insetW, insetH, {
    targetAspect: 0.85,
    widthRatio: 0.82,
    heightRatio: 0.82,
  });
  drawChinaBoundary(ctx, boundary, project, t, { filterBounds: SOUTH_CHINA_SEA_BOUNDS });
  ctx.fillStyle = "rgba(215, 232, 255, 0.58)";
  ctx.font = "11px Microsoft YaHei UI";
  ctx.fillText("南海诸岛", 12, insetH - 10);
  ctx.restore();
}

function drawChinaMap(ctx, w, h, t) {
  ctx.save();
  const padW = w * 0.04;
  const padH = h * 0.08;
  ctx.translate(padW, padH);
  const mw = w - padW * 2;
  const mh = h - padH * 2;
  const hasBoundary = state.chinaBoundaryStatus === "ready" && state.chinaBoundary?.features?.length;
  const project = hasBoundary
    ? fittedGeoProject(CHINA_MAINLAND_BOUNDS, mw, mh, { targetAspect: 2.75, widthRatio: 0.82, heightRatio: 0.9 })
    : (lon, lat) => chinaProject(lon, lat, mw, mh);
  if (hasBoundary) {
    drawChinaBoundary(ctx, state.chinaBoundary, project, t, { filterBounds: CHINA_MAINLAND_BOUNDS });
    drawSouthChinaSeaInset(ctx, state.chinaBoundary, mw, mh, t);
  } else {
    drawPolygon(ctx, CHINA_POLYGON, project, mw, mh, "rgba(18, 214, 197, 0.14)", "rgba(18, 214, 197, 0.78)");
    drawMapNotice(ctx, state.chinaBoundaryStatus === "loading" ? "正在载入 GS(2024)0650 标准行政区划边界..." : "未载入标准边界，当前为备用示意视图", mw, mh);
  }
  ctx.strokeStyle = "rgba(56, 189, 248, 0.22)";
  ctx.lineWidth = 1;
  for (let i = 0; i < 5; i++) {
    const y = mh * (0.18 + i * 0.14);
    ctx.beginPath();
    ctx.moveTo(mw * 0.18, y + Math.sin(t + i) * 8);
    ctx.bezierCurveTo(mw * 0.4, y - 22, mw * 0.62, y + 26, mw * 0.82, y);
    ctx.stroke();
  }
  drawLinksAndPoints(ctx, CHINA_POINTS, project, mw, mh, t);
  ctx.restore();
}

function drawLinksAndPoints(ctx, points, project, w, h, t) {
  const projected = points.map((point) => ({ ...point, xy: project(point.lon, point.lat, w, h) }));
  ctx.save();
  projected.forEach((point, index) => {
    const [x, y] = point.xy;
    const isPrimary = point.name.includes("北疆");
    drawPulse(ctx, x, y, point.color, t + index * 0.35, isPrimary ? 5 : 4);
    drawPointLabel(ctx, point.name, x, y, point.color, point.labelDx, point.labelDy, isPrimary);
  });
  ctx.restore();
}

function drawPointLabel(ctx, text, x, y, color, dx = 9, dy = -8, prominent = false) {
  const ratio = window.devicePixelRatio || 1;
  const fontSize = prominent ? 12 * ratio : 11 * ratio;
  const padX = 6 * ratio;
  const padY = 4 * ratio;
  const labelX = x + dx * ratio;
  const labelY = y + dy * ratio;
  ctx.save();
  ctx.font = `700 ${fontSize}px Microsoft YaHei UI`;
  const width = ctx.measureText(text).width + padX * 2;
  const height = fontSize + padY * 2;
  const top = dy >= 0 ? labelY - padY : labelY - height + padY;
  const left = labelX;
  ctx.fillStyle = "rgba(3, 10, 17, 0.74)";
  ctx.strokeStyle = color;
  ctx.lineWidth = prominent ? 1.4 * ratio : 1 * ratio;
  ctx.beginPath();
  ctx.roundRect(left, top, width, height, 5 * ratio);
  ctx.fill();
  ctx.globalAlpha = prominent ? 0.86 : 0.62;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = "rgba(237, 248, 255, 0.96)";
  ctx.fillText(text, left + padX, top + height - padY - 1 * ratio);
  ctx.restore();
}

function drawPulse(ctx, x, y, color, t, radius) {
  const pulse = (Math.sin(t * 3) + 1) / 2;
  ctx.save();
  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 16;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.25 + pulse * 0.25;
  ctx.beginPath();
  ctx.arc(x, y, radius + 10 + pulse * 10, 0, Math.PI * 2);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

function drawScanSweep(ctx, w, h, t) {
  const x = ((t * 70) % (w + 240)) - 120;
  const gradient = ctx.createLinearGradient(x - 90, 0, x + 90, 0);
  gradient.addColorStop(0, "rgba(18,214,197,0)");
  gradient.addColorStop(0.5, "rgba(18,214,197,0.16)");
  gradient.addColorStop(1, "rgba(18,214,197,0)");
  ctx.save();
  ctx.fillStyle = gradient;
  ctx.fillRect(x - 100, 0, 200, h);
  ctx.restore();
}

async function init() {
  await loadConfig();
  await loadModules();
  await loadProviders();
  await loadCdseStatus();
  initSatellitePlanner();
  await loadManagement();
  bindEvents();
  setupMissionMap();
  loadChinaBoundary();
  setInterval(refreshJobs, 1200);
}

async function loadConfig() {
  state.config = await api("/api/config");
  $("envLine").textContent = `工作目录：${state.config.workspace} ｜ Python：${state.config.python}`;
  $("runCwd").value = state.config.workspace;
  if ($("settingWorkspace")) {
    $("settingWorkspace").value = state.config.workspace;
    $("settingPython").value = state.config.python;
    $("settingBackup").value = state.config.backupDir;
  }
}

async function loadModules() {
  const data = await api("/api/modules");
  state.modules = data.modules;
  state.filtered = [...state.modules];
  renderCategories();
  applyFilter();
}

function renderCategories() {
  const counts = new Map();
  for (const module of state.modules) counts.set(module.category, (counts.get(module.category) || 0) + 1);
  const categories = ["全部", ...state.config.categories.filter((item) => counts.has(item))];
  $("categoryList").innerHTML = categories
    .map((category) => {
      const count = category === "全部" ? state.modules.length : counts.get(category);
      const active = category === state.category ? "active" : "";
      return `<button class="category-btn ${active}" data-category="${escapeHtml(category)}"><span>${escapeHtml(category)}</span><strong>${count}</strong></button>`;
    })
    .join("");
  document.querySelectorAll(".category-btn").forEach((button) => {
    button.addEventListener("click", () => {
      state.category = button.dataset.category;
      renderCategories();
      applyFilter();
    });
  });
}

function applyFilter() {
  const query = $("moduleSearch").value.trim().toLowerCase();
  state.filtered = state.modules.filter((module) => {
    if (state.category !== "全部" && module.category !== state.category) return false;
    if (!query) return true;
    const blob = [module.name, module.category, module.description, ...(module.tags || []), ...(module.imports || [])].join(" ").toLowerCase();
    return blob.includes(query);
  });
  renderModules();
  renderMetrics();
}

function renderMetrics() {
  $("metricTotal").textContent = state.modules.length;
  $("metricVisible").textContent = state.filtered.length;
  $("metricJobs").textContent = state.jobs.filter((job) => ["running", "stopping"].includes(job.status)).length;
  $("metricPaths").textContent = state.modules.filter((module) => module.has_hardcoded_paths).length;
  $("moduleCount").textContent = `${state.filtered.length} / ${state.modules.length} 个脚本`;
  $("signalText").textContent = `SYSTEM ONLINE | MODULES ${state.modules.length} | JOBS ${state.jobs.length}`;
  const readiness = Math.max(52, Math.min(98, Math.round(100 - (state.modules.filter((module) => module.has_hardcoded_paths).length / Math.max(1, state.modules.length)) * 35)));
  $("mapReadiness").textContent = `${readiness}%`;
}

function renderModules() {
  $("moduleList").innerHTML = state.filtered
    .map((module) => {
      const active = module.id === state.selectedId ? "active" : "";
      const tags = (module.tags || []).slice(0, 4).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
      return `
        <article class="module-card ${active}" data-id="${module.id}">
          <h3>${escapeHtml(module.name)}</h3>
          <div class="tag-row"><span class="tag">${escapeHtml(module.category)}</span>${tags}</div>
        </article>
      `;
    })
    .join("");
  document.querySelectorAll(".module-card").forEach((card) => {
    card.addEventListener("click", () => selectModule(card.dataset.id));
  });
}

async function selectModule(id) {
  if (state.sourceDirty && !confirm("源码有未保存修改，切换脚本会丢失这些修改。继续吗？")) return;
  state.selectedId = id;
  state.selectedModule = state.modules.find((module) => module.id === id);
  state.sourceDirty = false;
  renderModules();
  renderSelected();
  await loadSource();
}

function renderSelected() {
  const module = state.selectedModule;
  if (!module) return;
  $("moduleTitle").textContent = module.name;
  $("moduleDesc").textContent = module.description || "这个脚本没有顶部说明，可以在脚本画像中查看自动解析结果。";
  $("runArgs").value = "";
  $("runCwd").value = state.config.workspace;
  $("oldPath").value = module.hardcoded_paths?.[0] || "";
  $("newPath").value = "";
  $("runBtn").textContent = module.has_gui ? "打开 GUI 模块" : "运行当前模块";
  renderParameterPanel(module);
  updateCommandPreview();
  renderProfile();
  setStatus("待命", false);
}

function inferParameterTemplate(module) {
  const blob = [module?.name, module?.file_name, module?.category, ...(module?.tags || [])].join(" ").toLowerCase();
  if (/纹理|glcm|texture|pca|主成分/.test(blob)) return "texture";
  if (/sentinel|landsat|modis|卫星|下载|影像|遥感/.test(blob)) return "satellite";
  if (module?.has_argparse) return "generic";
  return "off";
}

function renderParameterPanel(module) {
  const template = inferParameterTemplate(module);
  $("paramTemplate").value = "auto";
  const tifPath = (module.hardcoded_paths || []).find((path) => /\.(tif|tiff)$/i.test(path)) || "";
  const outputPath = (module.hardcoded_paths || []).find((path) => /输出|结果|纹理|out|result|output/i.test(path) && !/\.(tif|tiff|csv|xlsx|xls|png|jpg|jpeg)$/i.test(path)) || getOutputDefault(module);
  $("paramInput").value = tifPath;
  $("paramOutput").value = outputPath;
  $("paramAoi").value = "";
  $("paramDate").value = "";
  $("paramWin").value = /纹理|glcm/i.test(module.name) ? "11" : "";
  $("paramComponents").value = /纹理|pca|主成分/i.test(module.name) ? "3" : "";
  $("paramHint").textContent = template === "off"
    ? "未检测到 argparse，默认只使用高级追加参数"
    : template === "texture"
      ? "已匹配纹理/PCA模板：输入影像与输出目录会生成参数"
      : template === "satellite"
        ? "已匹配卫星数据模板：日期、AOI、输出目录会生成参数"
        : "已匹配通用 argparse 模板";
}

function activeParameterTemplate() {
  const value = $("paramTemplate").value;
  return value === "auto" ? inferParameterTemplate(state.selectedModule) : value;
}

function collectParameterArgs() {
  const template = activeParameterTemplate();
  const args = [];
  const input = $("paramInput").value.trim();
  const output = $("paramOutput").value.trim();
  const aoi = $("paramAoi").value.trim();
  const date = $("paramDate").value.trim();
  const win = $("paramWin").value.trim();
  const components = $("paramComponents").value.trim();
  if (template === "texture") {
    if (input) args.push("--s2-tif", quoteArg(input));
    if (output) args.push("--out-dir", quoteArg(output));
  } else if (template === "satellite") {
    if (aoi) args.push("--aoi", quoteArg(aoi));
    if (date) args.push("--date-range", quoteArg(date));
    if (output) args.push("--out-dir", quoteArg(output));
    if (input) args.push("--input", quoteArg(input));
  } else if (template === "generic") {
    if (input) args.push("--input", quoteArg(input));
    if (output) args.push("--out-dir", quoteArg(output));
    if (aoi) args.push("--aoi", quoteArg(aoi));
    if (date) args.push("--date", quoteArg(date));
    if (win) args.push("--win-size", quoteArg(win));
    if (components) args.push("--components", quoteArg(components));
  }
  const manual = $("runArgs").value.trim();
  if (manual) args.push(manual);
  return args.filter(Boolean).join(" ").trim();
}

async function uploadAoiSelection(inputId, statusId, targetInputId) {
  const input = $(inputId);
  const files = Array.from(input.files || []);
  if (!files.length) return;
  $(statusId).textContent = "正在导入边界文件...";
  const form = new FormData();
  files.forEach((file) => form.append("files", file, file.name));
  try {
    const response = await fetch("/api/aoi/upload", { method: "POST", body: form });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || "导入失败");
    $(targetInputId).value = data.primary.path;
    const warning = (data.warnings || [])[0];
    $(statusId).textContent = warning || `已导入 ${data.files.length} 个文件`;
    return data;
  } catch (error) {
    $(statusId).textContent = error.message;
    return null;
  } finally {
    input.value = "";
  }
}

async function uploadAoiFiles() {
  const data = await uploadAoiSelection("aoiFileInput", "aoiUploadStatus", "paramAoi");
  if (data) updateCommandPreview();
}

async function uploadSatelliteAoiFiles() {
  const data = await uploadAoiSelection("satAoiFileInput", "satAoiStatus", "aoiInput");
  if (!data) return;
  state.satelliteAoi = {
    path: data.primary.path,
    name: data.primary.name,
    uploadDir: data.uploadDir,
    files: data.files,
    geometry: data.preview || null,
  };
  $("aoiModeSelect").value = "shp";
  if (state.satelliteAoi.geometry) fitSatelliteMapToGeometry(state.satelliteAoi.geometry);
  updateSatelliteAoiPreview();
}

function updateCommandPreview() {
  const module = state.selectedModule;
  if (!module) {
    $("commandPreview").textContent = "等待选择脚本...";
    return;
  }
  const args = collectParameterArgs();
  const quotedPython = `"${state.config.python}"`;
  const quotedScript = `"${module.path}"`;
  const launchMode = module.has_gui ? "启动模式：GUI 可见窗口，网页仅跟踪进程状态。" : "启动模式：后台日志捕获。";
  $("commandPreview").textContent = `${quotedPython} -u ${quotedScript}${args ? " " + args : ""}\n\n运行目录：${$("runCwd").value}\n${launchMode}`;
}

async function loadSource() {
  if (!state.selectedId) return;
  const data = await api(`/api/source?id=${encodeURIComponent(state.selectedId)}`);
  state.sourceEncoding = data.encoding;
  $("sourceEditor").value = data.source;
  $("sourceStatus").textContent = `已加载 ｜ ${data.encoding} ｜ ${data.path}`;
  state.sourceDirty = false;
  updateSourceCursor();
}

function renderProfile() {
  const module = state.selectedModule;
  if (!module) return;
  const card = (title, body) => `<article class="profile-card"><h3>${escapeHtml(title)}</h3>${body}</article>`;
  const list = (items, empty = "无") => items?.length ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : `<p>${empty}</p>`;
  $("profileCards").innerHTML = [
    card("基础信息", `<p>文件：${escapeHtml(module.file_name)}</p><p>分组：${escapeHtml(module.category)}</p><p>规模：${module.line_count} 行 / ${module.size_kb.toFixed(1)} KB</p><p>修改：${escapeHtml(module.modified)}</p>`),
    card("运行判断", `<p>${module.has_gui ? "带 GUI，运行后可能弹窗。" : "无明显 GUI 入口。"}</p><p>${module.has_argparse ? "检测到命令行参数解析。" : "未检测到 argparse。"}</p><p>${module.has_main_guard ? "检测到 main 入口。" : "可能是顶层代码直接执行。"}</p>`),
    card("依赖", list(module.imports, "未解析到第三方依赖")),
    card("函数 / 类", `<p>函数：</p>${list(module.functions, "无")}<p>类：</p>${list(module.classes, "无")}`),
    card("输出线索", list(module.output_hints, "未识别到常见输出语句")),
    card("硬编码路径", list(module.hardcoded_paths, "未检测到明显固定磁盘路径")),
  ].join("");
}

async function runSelected() {
  if (!state.selectedId) return alert("请先选择脚本。");
  const data = await api("/api/run", {
    method: "POST",
    body: JSON.stringify({
      id: state.selectedId,
      args: collectParameterArgs(),
      cwd: $("runCwd").value,
      gui: Boolean(state.selectedModule?.has_gui),
    }),
  });
  state.activeJobId = data.job.id;
  setStatus("运行中", true);
  await refreshJobs();
}

async function stopActiveJob() {
  if (!state.activeJobId) return alert("当前没有活动任务。");
  await api("/api/stop", { method: "POST", body: JSON.stringify({ jobId: state.activeJobId }) });
  await refreshJobs();
}

async function refreshJobs() {
  const data = await api("/api/jobs");
  state.jobs = data.jobs;
  renderMetrics();
  renderJobs();
  if (state.activeJobId) await refreshActiveLog();
}

function renderJobs() {
  $("jobList").innerHTML = state.jobs.length
    ? state.jobs.slice(0, 12).map((job) => {
        const active = job.id === state.activeJobId ? "active" : "";
        return `<article class="job-item ${active}" data-id="${job.id}">
          <strong>${escapeHtml(job.module_name)}</strong>
          <p>${escapeHtml(job.status)} ｜ PID ${job.pid} ｜ ${secondsToClock(job.elapsed)}</p>
        </article>`;
      }).join("")
    : "<p class='muted'>暂无任务。</p>";
  document.querySelectorAll(".job-item").forEach((item) => {
    item.addEventListener("click", async () => {
      state.activeJobId = item.dataset.id;
      await refreshActiveLog();
      renderJobs();
    });
  });
}

async function refreshActiveLog() {
  if (!state.activeJobId) return;
  const data = await api(`/api/job?id=${encodeURIComponent(state.activeJobId)}`);
  const job = data.job;
  $("activeJobLabel").textContent = `${job.module_name} ｜ ${job.status}`;
  $("logBox").textContent = (job.logs || []).join("");
  $("logBox").scrollTop = $("logBox").scrollHeight;
  renderDiagnostics(job);
  const resultRefreshKey = `${job.id}:${job.status}`;
  if (["finished", "failed"].includes(job.status) && state.lastResultRefreshKey !== resultRefreshKey) {
    state.lastResultRefreshKey = resultRefreshKey;
    await Promise.all([loadResults(), loadHistory()]);
  }
  if (job.module_id === state.selectedId) setStatus(job.status === "running" ? "运行中" : job.status, job.status === "running");
}

function diagnoseJob(job) {
  const logs = (job?.logs || []).join("");
  const findings = [];
  const push = (level, title, detail, action) => findings.push({ level, title, detail, action });
  const moduleMatch = logs.match(/ModuleNotFoundError:\s+No module named ['"]([^'"]+)['"]/);
  if (moduleMatch) {
    push("danger", "缺少 Python 依赖", `当前环境缺少 ${moduleMatch[1]}。`, `在 ${state.config?.python || "当前 Python"} 所在环境安装：pip install ${moduleMatch[1]}`);
  }
  if (/PermissionError|WinError 5|拒绝访问/i.test(logs)) {
    push("danger", "目录权限被拒绝", "脚本正在写入无权限的位置，常见于 F 盘根目录、受保护目录或网络盘。", "在参数面板把“输出目录”改到工作目录下的 _outputs，或使用有写权限的磁盘目录。");
  }
  if (/FileNotFoundError|No such file|系统找不到指定的路径|not found/i.test(logs)) {
    push("warn", "输入路径不存在", "脚本引用的影像、表格、模型或目录没有找到。", "检查参数面板的输入影像/数据路径，或在源码编辑中替换旧路径。");
  }
  if (/RasterioIOError|not recognized as a supported file format|Unsupported driver/i.test(logs)) {
    push("warn", "栅格文件读取失败", "rasterio 无法打开输入数据，可能是路径错误、文件损坏或格式不受支持。", "确认 GeoTIFF 文件可正常打开，并避免引用临时或未完成下载文件。");
  }
  if (/MemoryError|out of memory|无法分配|ArrayMemoryError/i.test(logs)) {
    push("warn", "内存压力过高", "整幅影像或滑窗计算占用内存过大。", "优先裁剪研究区、降低窗口大小、减少主成分数，或改为分块处理。");
  }
  if (/没有找到任何有效像元|valid pixel|valid pixels|all-NaN/i.test(logs)) {
    push("warn", "有效像元不足", "输入影像的 nodata、掩膜或裁剪范围可能导致可用像元为空。", "检查影像 NoData 设置、波段范围和研究区边界是否重叠。");
  }
  if (/SyntaxError|IndentationError|TabError/i.test(logs)) {
    push("danger", "源码语法错误", "脚本存在语法、缩进或括号问题。", "进入源码编辑页，定位日志中的行号并修复后保存。");
  }
  if (/UnicodeDecodeError|codec can't decode/i.test(logs)) {
    push("warn", "文件编码不匹配", "脚本读取文本文件时编码不一致。", "尝试在源码中指定 encoding='utf-8' 或 gbk，或另存输入文件为 UTF-8。");
  }
  if (job?.status === "failed" && findings.length === 0) {
    push("warn", "任务异常退出", "日志中没有命中已知错误模式，但返回码非 0。", "查看最后 20 行日志，优先检查路径、依赖、参数和输出目录。");
  }
  if (job?.status === "running" && findings.length === 0) {
    push("ok", "任务运行中", "暂未发现典型错误模式。", "保持观察日志和输出文件刷新。");
  }
  if (job?.status === "finished" && findings.length === 0) {
    push("ok", "任务完成", "未发现异常报错。", "成果中心会自动刷新最近生成的结果文件。");
  }
  return findings;
}

function renderDiagnostics(job) {
  const findings = diagnoseJob(job);
  $("diagnosisList").innerHTML = findings.length
    ? findings.map((item) => `
      <article class="diagnosis-item ${item.level}">
        <strong>${escapeHtml(item.title)}</strong>
        <p>${escapeHtml(item.detail)}</p>
        <small>${escapeHtml(item.action)}</small>
      </article>
    `).join("")
    : "<p class='muted'>暂无诊断信息。</p>";
}

async function checkDependencies() {
  if (!state.selectedId) return alert("请先选择脚本。");
  $("dependencyBox").textContent = "正在检查依赖...";
  const data = await api("/api/dependencies", { method: "POST", body: JSON.stringify({ id: state.selectedId }) });
  const ok = Object.entries(data.dependencies).filter(([, present]) => present).map(([name]) => name);
  const missing = data.missing || [];
  $("dependencyBox").textContent = [
    "已安装：",
    ok.length ? ok.map((name) => `  + ${name}`).join("\n") : "  无",
    "",
    "缺失：",
    missing.length ? missing.map((name) => `  - ${name}  可安装：${data.installHints[name]}`).join("\n") : "  无",
  ].join("\n");
}

async function saveSource() {
  if (!state.selectedId) return alert("请先选择脚本。");
  const data = await api("/api/source", {
    method: "POST",
    body: JSON.stringify({ id: state.selectedId, source: $("sourceEditor").value, encoding: state.sourceEncoding }),
  });
  state.sourceDirty = false;
  $("sourceStatus").textContent = `已保存 ｜ 备份：${data.backup}`;
  await loadModules();
  if (state.selectedId) {
    state.selectedModule = state.modules.find((module) => module.id === state.selectedId);
    renderSelected();
  }
  await loadBackups();
}

function replacePath() {
  const oldPath = $("oldPath").value;
  const newPath = $("newPath").value;
  if (!oldPath) return alert("请填写旧路径。");
  const source = $("sourceEditor").value;
  const count = source.split(oldPath).length - 1;
  if (!count) return alert("源码中没有找到旧路径。");
  $("sourceEditor").value = source.split(oldPath).join(newPath);
  state.sourceDirty = true;
  $("sourceStatus").textContent = `已替换 ${count} 处路径，记得保存。`;
}

function findInSource(direction) {
  const query = $("sourceSearch").value;
  const editor = $("sourceEditor");
  if (!query) return;
  const text = editor.value.toLowerCase();
  const q = query.toLowerCase();
  const start = direction > 0 ? editor.selectionEnd : Math.max(0, editor.selectionStart - q.length - 1);
  let index = direction > 0 ? text.indexOf(q, start) : text.lastIndexOf(q, start);
  if (index < 0) index = direction > 0 ? text.indexOf(q, 0) : text.lastIndexOf(q);
  if (index >= 0) {
    editor.focus();
    editor.setSelectionRange(index, index + query.length);
    updateSourceCursor();
  }
}

function gotoLine() {
  const line = Number($("gotoLine").value);
  if (!line || line < 1) return;
  const editor = $("sourceEditor");
  const lines = editor.value.split("\n");
  const target = Math.min(line, lines.length);
  const index = lines.slice(0, target - 1).join("\n").length + (target > 1 ? 1 : 0);
  editor.focus();
  editor.setSelectionRange(index, index);
  updateSourceCursor();
}

function updateSourceCursor() {
  const editor = $("sourceEditor");
  const head = editor.value.slice(0, editor.selectionStart);
  const line = head.split("\n").length;
  const col = head.length - head.lastIndexOf("\n");
  if (!state.sourceDirty) $("sourceStatus").textContent = `Ln ${line}, Col ${col} ｜ ${state.sourceEncoding}`;
}

function formatInputDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function setSatelliteDatePreset(preset = $("datePresetSelect").value) {
  const now = new Date();
  const year = now.getFullYear();
  const fixed = {
    "growing-season": [`${year}-05-01`, `${year}-09-30`],
    spring: [`${year}-04-01`, `${year}-05-31`],
    summer: [`${year}-06-01`, `${year}-08-31`],
    autumn: [`${year}-09-01`, `${year}-10-31`],
  };
  if (fixed[preset]) {
    [$("startDate").value, $("endDate").value] = fixed[preset];
  } else if (preset === "last-30") {
    const start = new Date(now);
    start.setDate(now.getDate() - 29);
    $("startDate").value = formatInputDate(start);
    $("endDate").value = formatInputDate(now);
  }
}

function getSatelliteDateRange() {
  const start = $("startDate").value;
  const end = $("endDate").value;
  return start && end ? `${start} 至 ${end}` : "";
}

function tileUrl(layer, x, y, z) {
  const template = SATELLITE_TILE_URLS[layer];
  if (!template) return "";
  const server = Math.abs(x + y + z) % 4 + 1;
  return template
    .replace("{s}", server)
    .replace("{x}", x)
    .replace("{y}", y)
    .replace("{z}", z);
}

function lonLatToTile(lon, lat, zoom) {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = clampedLat * Math.PI / 180;
  const scale = 2 ** zoom;
  return {
    x: (lon + 180) / 360 * scale,
    y: (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * scale,
  };
}

function tileToLonLat(x, y, zoom) {
  const scale = 2 ** zoom;
  const lon = x / scale * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / scale)));
  return { lon, lat: latRad * 180 / Math.PI };
}

function clampSatelliteZoom(value) {
  return Math.max(2, Math.min(10, Math.round(Number(value) || 5)));
}

function syncSatelliteZoomControl() {
  const zoom = clampSatelliteZoom(state.satelliteMap.zoom);
  state.satelliteMap.zoom = zoom;
  if ($("satMapZoom")) $("satMapZoom").value = String(zoom);
  if ($("satZoomLabel")) $("satZoomLabel").textContent = `Z${zoom}`;
}

function setSatelliteView(center, zoom) {
  state.satelliteMap.center = {
    lon: Math.max(-180, Math.min(180, Number(center.lon))),
    lat: Math.max(-84, Math.min(84, Number(center.lat))),
  };
  state.satelliteMap.zoom = clampSatelliteZoom(zoom);
  renderSatelliteBaseMap();
}

function changeSatelliteZoom(delta, event = null) {
  const map = $("satBaseMap");
  const oldZoom = clampSatelliteZoom(state.satelliteMap.zoom);
  const nextZoom = clampSatelliteZoom(oldZoom + delta);
  if (nextZoom === oldZoom) return;
  if (event && map) {
    const rect = map.getBoundingClientRect();
    const offsetX = event.clientX - rect.left - rect.width / 2;
    const offsetY = event.clientY - rect.top - rect.height / 2;
    const oldCenterTile = lonLatToTile(state.satelliteMap.center.lon, state.satelliteMap.center.lat, oldZoom);
    const anchorTile = {
      x: oldCenterTile.x + offsetX / 256,
      y: oldCenterTile.y + offsetY / 256,
    };
    const anchorLonLat = tileToLonLat(anchorTile.x, anchorTile.y, oldZoom);
    const newAnchorTile = lonLatToTile(anchorLonLat.lon, anchorLonLat.lat, nextZoom);
    const newCenter = tileToLonLat(newAnchorTile.x - offsetX / 256, newAnchorTile.y - offsetY / 256, nextZoom);
    state.satelliteMap.center = newCenter;
  }
  state.satelliteMap.zoom = nextZoom;
  renderSatelliteBaseMap();
}

function geometryCoordinateRings(geometry) {
  if (!geometry || !geometry.coordinates) return [];
  if (geometry.type === "Polygon") return geometry.coordinates;
  if (geometry.type === "MultiPolygon") return geometry.coordinates.flat();
  return [];
}

function geometryBounds(geometry) {
  if (geometry?.bounds?.length === 4) return geometry.bounds.map(Number);
  const points = geometryCoordinateRings(geometry).flat();
  if (!points.length) return null;
  const xs = points.map((point) => Number(point[0])).filter(Number.isFinite);
  const ys = points.map((point) => Number(point[1])).filter(Number.isFinite);
  if (!xs.length || !ys.length) return null;
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function mergeBounds(boundsList) {
  const valid = boundsList.filter((bounds) => bounds && bounds.length === 4);
  if (!valid.length) return null;
  return [
    Math.min(...valid.map((bounds) => bounds[0])),
    Math.min(...valid.map((bounds) => bounds[1])),
    Math.max(...valid.map((bounds) => bounds[2])),
    Math.max(...valid.map((bounds) => bounds[3])),
  ];
}

function fitSatelliteMapToBounds(bounds) {
  if (!bounds) return;
  const [minLon, minLat, maxLon, maxLat] = bounds.map(Number);
  if (![minLon, minLat, maxLon, maxLat].every(Number.isFinite)) return;
  state.satelliteMap.center = {
    lon: (minLon + maxLon) / 2,
    lat: (minLat + maxLat) / 2,
  };
  const span = Math.max(Math.abs(maxLon - minLon), Math.abs(maxLat - minLat));
  let zoom = 7;
  if (span > 120) zoom = 2;
  else if (span > 45) zoom = 3;
  else if (span > 18) zoom = 4;
  else if (span > 8) zoom = 5;
  else if (span > 3) zoom = 6;
  else if (span > 1) zoom = 7;
  else zoom = 8;
  state.satelliteMap.zoom = zoom;
  syncSatelliteZoomControl();
}

function fitSatelliteMapToGeometry(geometry) {
  fitSatelliteMapToBounds(geometryBounds(geometry));
  renderSatelliteBaseMap();
}

function projectSatellitePoint(lon, lat, rect) {
  const tileSize = 256;
  const zoom = state.satelliteMap.zoom;
  const center = lonLatToTile(state.satelliteMap.center.lon, state.satelliteMap.center.lat, zoom);
  const point = lonLatToTile(Number(lon), Number(lat), zoom);
  return {
    x: (point.x - center.x) * tileSize + rect.width / 2,
    y: (point.y - center.y) * tileSize + rect.height / 2,
  };
}

function ringPath(ring, rect) {
  return ring.map((point, index) => {
    const projected = projectSatellitePoint(point[0], point[1], rect);
    return `${index ? "L" : "M"}${projected.x.toFixed(1)} ${projected.y.toFixed(1)}`;
  }).join(" ") + " Z";
}

function addGeometryPath(svg, geometry, className, dataset = {}) {
  const rect = $("satBaseMap").getBoundingClientRect();
  const rings = geometryCoordinateRings(geometry);
  for (const ring of rings) {
    if (!ring || ring.length < 4) continue;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ringPath(ring, rect));
    path.setAttribute("class", className);
    Object.entries(dataset).forEach(([key, value]) => {
      path.dataset[key] = value;
    });
    svg.appendChild(path);
  }
}

function drawSatelliteOverlays() {
  const svg = $("satMapOverlay");
  const labels = $("satMapLabels");
  const map = $("satBaseMap");
  if (!svg || !labels || !map) return;
  const rect = map.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  svg.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
  svg.innerHTML = "";
  labels.innerHTML = "";
  const aoiGeometry = currentAoiGeometry();
  if (aoiGeometry) {
    addGeometryPath(svg, aoiGeometry, "sat-path-aoi");
    const bounds = geometryBounds(aoiGeometry);
    if (bounds) addMapLabel(labels, bounds, "AOI 边界", "aoi");
  }
  state.sentinelProducts.forEach((product, index) => {
    if (!product.geoFootprint) return;
    const selected = product.id === state.selectedSentinelProductId;
    addGeometryPath(svg, product.geoFootprint, selected ? "sat-path-footprint selected" : "sat-path-footprint", { productId: product.id });
    if (selected || index < 4) {
      addMapLabel(labels, product.footprintBounds || geometryBounds(product.geoFootprint), product.tileId || `景 ${index + 1}`, selected ? "selected" : "footprint");
    }
  });
}

function addMapLabel(container, bounds, text, kind) {
  if (!bounds) return;
  const rect = $("satBaseMap").getBoundingClientRect();
  const center = projectSatellitePoint((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2, rect);
  const label = document.createElement("span");
  label.className = `sat-map-label ${kind}`;
  label.textContent = text;
  label.style.left = `${Math.max(6, Math.min(rect.width - 80, center.x))}px`;
  label.style.top = `${Math.max(6, Math.min(rect.height - 24, center.y))}px`;
  container.appendChild(label);
}

function bboxInputGeometry() {
  const values = ($("aoiInput")?.value || "").match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
  if (values.length < 4) return null;
  const [minLon, minLat, maxLon, maxLat] = values;
  if (![minLon, minLat, maxLon, maxLat].every(Number.isFinite) || minLon >= maxLon || minLat >= maxLat) return null;
  return {
    type: "Polygon",
    bounds: [minLon, minLat, maxLon, maxLat],
    coordinates: [[[minLon, minLat], [maxLon, minLat], [maxLon, maxLat], [minLon, maxLat], [minLon, minLat]]],
  };
}

function currentAoiGeometry() {
  if ($("aoiModeSelect")?.value === "bbox") return bboxInputGeometry();
  return state.satelliteAoi?.geometry || null;
}

function fitSatelliteMapToResults() {
  const bounds = mergeBounds([
    geometryBounds(currentAoiGeometry()),
    ...state.sentinelProducts.map((product) => product.footprintBounds || geometryBounds(product.geoFootprint)),
  ]);
  if (bounds) {
    fitSatelliteMapToBounds(bounds);
    renderSatelliteBaseMap();
  } else {
    $("satMapStatus").textContent = "暂无可定位的检索结果";
  }
}

function activateSatelliteView(viewName) {
  const views = {
    world: { center: { lon: 0, lat: 18 }, zoom: 2 },
    china: { center: { lon: 104, lat: 35.5 }, zoom: 4 },
    "north-xinjiang": { center: { lon: 87.6, lat: 43.8 }, zoom: 5 },
  };
  if (views[viewName]) {
    setSatelliteView(views[viewName].center, views[viewName].zoom);
    return;
  }
  if (viewName === "aoi") {
    const geometry = currentAoiGeometry();
    if (geometry) fitSatelliteMapToGeometry(geometry);
    else $("satMapStatus").textContent = "请先导入 AOI 或填写 bbox";
    return;
  }
  if (viewName === "results") {
    fitSatelliteMapToResults();
  }
}

function initSatelliteMapInteractions() {
  const map = $("satBaseMap");
  if (!map || map.dataset.interactionsReady === "1") return;
  map.dataset.interactionsReady = "1";
  map.addEventListener("wheel", (event) => {
    event.preventDefault();
    changeSatelliteZoom(event.deltaY < 0 ? 1 : -1, event);
  }, { passive: false });
  map.addEventListener("dblclick", (event) => {
    event.preventDefault();
    changeSatelliteZoom(1, event);
  });
  map.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const zoom = clampSatelliteZoom(state.satelliteMap.zoom);
    satelliteMapDrag = {
      startX: event.clientX,
      startY: event.clientY,
      zoom,
      centerTile: lonLatToTile(state.satelliteMap.center.lon, state.satelliteMap.center.lat, zoom),
    };
    map.classList.add("dragging");
    map.setPointerCapture?.(event.pointerId);
  });
  map.addEventListener("pointermove", (event) => {
    if (!satelliteMapDrag) return;
    const dx = event.clientX - satelliteMapDrag.startX;
    const dy = event.clientY - satelliteMapDrag.startY;
    const center = tileToLonLat(
      satelliteMapDrag.centerTile.x - dx / 256,
      satelliteMapDrag.centerTile.y - dy / 256,
      satelliteMapDrag.zoom,
    );
    state.satelliteMap.center = center;
    renderSatelliteBaseMap();
  });
  const endDrag = (event) => {
    if (!satelliteMapDrag) return;
    satelliteMapDrag = null;
    map.classList.remove("dragging");
    map.releasePointerCapture?.(event.pointerId);
  };
  map.addEventListener("pointerup", endDrag);
  map.addEventListener("pointercancel", endDrag);
  map.addEventListener("pointerleave", () => {
    satelliteMapDrag = null;
    map.classList.remove("dragging");
  });
}

function openSatelliteFullscreen() {
  const modal = $("satMapFullscreen");
  const body = $("satMapFullscreenBody");
  const map = $("satBaseMap");
  if (!modal || !body || !map) return;
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
  body.appendChild(map);
  document.body.classList.add("map-fullscreen-active");
  setTimeout(renderSatelliteBaseMap, 80);
}

function closeSatelliteFullscreen() {
  const modal = $("satMapFullscreen");
  const home = $("satMapHome");
  const map = $("satBaseMap");
  if (!modal || !home || !map) return;
  home.appendChild(map);
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("map-fullscreen-active");
  setTimeout(renderSatelliteBaseMap, 80);
}

function renderSatelliteBaseMap() {
  const map = $("satBaseMap");
  const layer = $("satMapLayer")?.value || "amap-vector";
  const zoom = clampSatelliteZoom(state.satelliteMap.zoom);
  state.satelliteMap.zoom = zoom;
  syncSatelliteZoomControl();
  const tileLayer = $("satTileLayer");
  if (!map || !tileLayer) return;
  tileLayer.innerHTML = "";
  map.dataset.layer = layer;
  if (layer === "local-dark") {
    $("satMapStatus").textContent = "本地深色底图";
    updateSatelliteAoiPreview();
    drawSatelliteOverlays();
    return;
  }
  const rect = map.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const tileSize = 256;
  const center = lonLatToTile(state.satelliteMap.center.lon, state.satelliteMap.center.lat, zoom);
  const centerPx = { x: center.x * tileSize, y: center.y * tileSize };
  const startX = Math.floor((centerPx.x - rect.width / 2) / tileSize);
  const endX = Math.floor((centerPx.x + rect.width / 2) / tileSize);
  const startY = Math.floor((centerPx.y - rect.height / 2) / tileSize);
  const endY = Math.floor((centerPx.y + rect.height / 2) / tileSize);
  const maxTile = 2 ** zoom;
  for (let x = startX; x <= endX; x += 1) {
    for (let y = startY; y <= endY; y += 1) {
      if (y < 0 || y >= maxTile) continue;
      const wrappedX = ((x % maxTile) + maxTile) % maxTile;
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.src = tileUrl(layer, wrappedX, y, zoom);
      img.style.left = `${Math.round(x * tileSize - centerPx.x + rect.width / 2)}px`;
      img.style.top = `${Math.round(y * tileSize - centerPx.y + rect.height / 2)}px`;
      img.onerror = () => {
        img.remove();
        $("satMapStatus").textContent = "在线瓦片不可用，已保留本地网格";
      };
      tileLayer.appendChild(img);
    }
  }
  $("satMapStatus").textContent = layer === "amap-satellite" ? "高德风格影像底图" : "高德风格矢量底图";
  updateSatelliteAoiPreview();
  drawSatelliteOverlays();
}

function updateSatelliteAoiPreview() {
  const value = $("aoiInput")?.value.trim() || "";
  const mode = $("aoiModeSelect")?.value || "shp";
  const sourceName = state.satelliteAoi?.name || value;
  $("satBaseMap")?.classList.toggle("has-aoi", Boolean(sourceName));
  $("satBaseMap")?.classList.toggle("bbox-mode", mode === "bbox");
  drawSatelliteOverlays();
}

function initSatellitePlanner() {
  setSatelliteDatePreset("growing-season");
  updateSatelliteAoiPreview();
  initSatelliteMapInteractions();
  syncSatelliteZoomControl();
  setTimeout(renderSatelliteBaseMap, 0);
}

function satelliteSearchPayload() {
  return {
    provider: $("providerSelect").value,
    datePreset: $("datePresetSelect").value,
    startDate: $("startDate").value,
    endDate: $("endDate").value,
    dateRange: getSatelliteDateRange(),
    aoiMode: $("aoiModeSelect").value,
    aoi: $("aoiInput").value,
    aoiUpload: state.satelliteAoi,
    cloudMax: Number($("cloudSelect").value),
    qualityPreset: $("qualityPresetSelect").value,
    productLevel: $("productLevelSelect").value,
    mapLayer: $("satMapLayer").value,
  };
}

function validateSatelliteSearchPayload(payload) {
  if (!payload.startDate || !payload.endDate) throw new Error("请先选择完整的开始日期和结束日期。");
  if (!payload.aoi?.trim()) throw new Error("请先导入 SHP 边界或填写 AOI 区域。");
}

async function loadCdseStatus() {
  const data = await api("/api/satellite/cdse/status");
  state.cdse = {
    username: data.username,
    authenticated: data.authenticated,
    expiresIn: data.expiresIn,
  };
  $("cdseUsername").value = data.username || "";
  $("cdseStatus").textContent = data.authenticated ? `已登录，token 剩余 ${Math.round(data.expiresIn / 60)} 分钟` : "未登录";
}

async function loginCdse() {
  const username = $("cdseUsername").value.trim();
  const password = $("cdsePassword").value.trim();
  const totp = $("cdseTotp").value.trim();
  if (!username || !password) return alert("请输入 CDSE 账号和密码。");
  $("cdseStatus").textContent = "正在登录 CDSE...";
  try {
    const data = await api("/api/satellite/cdse/login", {
      method: "POST",
      body: JSON.stringify({ username, password, totp }),
    });
    $("cdsePassword").value = "";
    $("cdseTotp").value = "";
    state.cdse = {
      username: data.username,
      authenticated: true,
      expiresIn: data.expiresIn,
    };
    $("cdseStatus").textContent = `已登录，token 有效约 ${Math.round(data.expiresIn / 60)} 分钟`;
  } catch (error) {
    $("cdseStatus").textContent = error.message;
  }
}

async function loadProviders() {
  const data = await api("/api/satellite/providers");
  $("providerSelect").innerHTML = data.providers.map((provider) => `<option value="${provider.id}">${provider.name}</option>`).join("");
  $("providerCards").innerHTML = data.providers.map((provider) => `
    <article class="provider-card">
      <h3>${escapeHtml(provider.name)}</h3>
      <p>${escapeHtml(provider.status)}：${escapeHtml(provider.notes)}</p>
      ${provider.capabilities ? `<p>${escapeHtml(provider.capabilities.join(" ｜ "))}</p>` : ""}
    </article>
  `).join("");
}

async function planDownload() {
  const payload = satelliteSearchPayload();
  try {
    validateSatelliteSearchPayload(payload);
  } catch (error) {
    return alert(error.message);
  }
  const data = await api("/api/satellite/plan", { method: "POST", body: JSON.stringify(payload) });
  $("satellitePlan").textContent = `${data.message}\n\n${JSON.stringify(data.plan, null, 2)}`;
  await loadPlans();
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "-";
  if (value > 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  return `${(value / 1024 ** 2).toFixed(1)} MB`;
}

function renderSentinelProducts() {
  $("sentinelResultCount").textContent = `${state.sentinelProducts.length} 景`;
  $("sentinelResultList").innerHTML = state.sentinelProducts.length
    ? state.sentinelProducts.map((product) => `
      <article class="sentinel-product ${product.id === state.selectedSentinelProductId ? "active" : ""}" data-select-product="${escapeHtml(product.id)}">
        <div>
          <strong>${escapeHtml(product.name || product.id)}</strong>
          <p>${escapeHtml(product.contentDateStart || "")} ｜ 云量 ${escapeHtml(String(product.cloudCover ?? "-"))}% ｜ ${escapeHtml(product.productType || "")}</p>
          <p>${escapeHtml(product.tileId || "未识别瓦片")} ｜ ${formatBytes(product.size)} ｜ ${product.geoFootprint ? "有覆盖边界" : "无覆盖边界"}</p>
        </div>
        <button class="primary-btn" data-download-product="${escapeHtml(product.id)}">下载</button>
      </article>
    `).join("")
    : "<p class='muted'>没有检索到产品。可以放宽云量、扩大时间范围，或检查 AOI。</p>";
  document.querySelectorAll("[data-download-product]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      downloadSentinelProduct(button.dataset.downloadProduct);
    });
  });
  document.querySelectorAll("[data-select-product]").forEach((card) => {
    card.addEventListener("click", () => selectSentinelProduct(card.dataset.selectProduct));
  });
}

function selectSentinelProduct(productId) {
  state.selectedSentinelProductId = productId;
  const product = state.sentinelProducts.find((item) => item.id === productId);
  if (product?.geoFootprint) fitSatelliteMapToGeometry(product.geoFootprint);
  renderSentinelProducts();
  drawSatelliteOverlays();
}

async function searchSentinelProducts() {
  const payload = satelliteSearchPayload();
  try {
    validateSatelliteSearchPayload(payload);
  } catch (error) {
    return alert(error.message);
  }
  $("satellitePlan").textContent = "正在从 Copernicus Data Space 检索 Sentinel-2 产品...";
  try {
    const data = await api("/api/satellite/search", {
      method: "POST",
      body: JSON.stringify({ ...payload, limit: 40 }),
    });
    state.sentinelProducts = data.products || [];
    state.selectedSentinelProductId = state.sentinelProducts[0]?.id || null;
    const combinedBounds = mergeBounds([
      geometryBounds(currentAoiGeometry()),
      ...state.sentinelProducts.map((product) => product.footprintBounds || geometryBounds(product.geoFootprint)),
    ]);
    if (combinedBounds) fitSatelliteMapToBounds(combinedBounds);
    renderSatelliteBaseMap();
    renderSentinelProducts();
    const warning = (data.warnings || []).join("\n");
    const missingFootprints = state.sentinelProducts.filter((product) => !product.geoFootprint).length;
    $("satellitePlan").textContent = [
      `检索完成：${data.count} 景，产品类型 ${data.productType}`,
      warning ? `提示：${warning}` : "",
      missingFootprints ? `提示：${missingFootprints} 景未返回 GeoFootprint，无法在地图上绘制覆盖范围。` : "",
      "地图中青色为 AOI，蓝色为产品覆盖范围；点击产品卡片可高亮，点击“下载”保存完整产品包。",
    ].filter(Boolean).join("\n");
  } catch (error) {
    $("satellitePlan").textContent = `检索失败：${error.message}`;
  }
}

async function downloadSentinelProduct(productId) {
  const product = state.sentinelProducts.find((item) => item.id === productId);
  if (!product) return alert("没有找到产品信息。");
  const data = await api("/api/satellite/download", {
    method: "POST",
    body: JSON.stringify({ id: product.id, name: product.name }),
  });
  state.activeJobId = data.job.id;
  setStatus("下载中", true);
  $("satellitePlan").textContent = `下载任务已创建：${product.name}\n保存路径：${data.path}\n可在右侧任务日志查看进度。`;
  await refreshJobs();
}

async function loadManagement() {
  await Promise.all([loadSettings(), loadHistory(), loadResults(), loadBackups(), loadPlans()]);
}

async function loadSettings() {
  const data = await api("/api/settings");
  $("settingWorkspace").value = data.settings.workspace;
  $("settingPython").value = data.settings.python;
  $("settingBackup").value = data.settings.backupDir;
  $("settingResultRoots").value = (data.settings.resultRoots || []).join("\n");
  const autoRoots = (data.settings.autoResultRoots || []).join("\n");
  $("settingsStatus").textContent = `配置已加载。\n自动扫描目录：\n${autoRoots || "无"}`;
}

async function saveSettings() {
  const payload = {
    workspace: $("settingWorkspace").value,
    python: $("settingPython").value,
    backupDir: $("settingBackup").value,
    resultRoots: $("settingResultRoots").value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
  };
  const data = await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
  state.config.workspace = data.settings.workspace;
  state.config.python = data.settings.python;
  state.config.backupDir = data.settings.backupDir;
  $("envLine").textContent = `工作目录：${state.config.workspace} ｜ Python：${state.config.python}`;
  $("runCwd").value = state.config.workspace;
  state.modules = data.modules;
  renderCategories();
  applyFilter();
  $("settingResultRoots").value = (data.settings.resultRoots || []).join("\n");
  $("settingsStatus").textContent = "配置已保存并生效。成果中心会扫描这些目录。";
  await loadResults();
}

async function loadHistory() {
  const data = await api("/api/history");
  $("historyCount").textContent = `${data.history.length} 条`;
  $("historyList").innerHTML = data.history.length
    ? data.history.map((item) => `
      <article class="compact-item">
        <strong>${escapeHtml(item.moduleName || "未知任务")}</strong>
        <p>${escapeHtml(item.status)} ｜ 退出码 ${item.returnCode ?? "-"} ｜ ${escapeHtml(item.finishedAt || "")}</p>
        <p>${escapeHtml((item.command || []).join(" "))}</p>
      </article>
    `).join("")
    : "<p class='muted'>暂无历史任务。</p>";
}

async function loadResults() {
  const data = await api("/api/results");
  state.results = data.files || [];
  renderResults();
}

function resultKind(file) {
  const suffix = String(file.suffix || "").toLowerCase();
  if ([".tif", ".tiff"].includes(suffix)) return "raster";
  if ([".csv", ".xlsx", ".xls", ".json", ".txt"].includes(suffix)) return "table";
  if ([".png", ".jpg", ".jpeg", ".pdf"].includes(suffix)) return "image";
  if ([".pkl", ".joblib", ".model"].includes(suffix)) return "model";
  return "other";
}

function resultKindLabel(kind) {
  return { raster: "栅格", table: "表格", image: "图像", model: "模型", other: "文件" }[kind] || "文件";
}

function renderResults() {
  const query = state.resultQuery.trim().toLowerCase();
  const filtered = state.results.filter((file) => {
    const kind = resultKind(file);
    if (state.resultFilter !== "all" && kind !== state.resultFilter) return false;
    if (!query) return true;
    return [file.name, file.path, file.relative, kind, resultKindLabel(kind)].join(" ").toLowerCase().includes(query);
  });
  const counts = state.results.reduce((acc, file) => {
    acc[resultKind(file)] = (acc[resultKind(file)] || 0) + 1;
    return acc;
  }, {});
  $("resultCount").textContent = `${filtered.length} / ${state.results.length} 个`;
  $("resultRasterCount").textContent = counts.raster || 0;
  $("resultTableCount").textContent = counts.table || 0;
  $("resultImageCount").textContent = counts.image || 0;
  $("resultLatestTime").textContent = state.results[0]?.modified?.slice(5, 16) || "-";
  $("resultList").innerHTML = filtered.length
    ? filtered.map((file) => {
        const kind = resultKind(file);
        return `
          <article class="compact-item result-item ${kind}">
            <div class="result-title">
              <strong>${escapeHtml(file.name)}</strong>
              <span class="result-kind">${resultKindLabel(kind)}</span>
            </div>
            <p>${escapeHtml(file.modified)} ｜ ${file.sizeKb} KB ｜ ${escapeHtml(file.relative || "")}</p>
            <p>${escapeHtml(file.path)}</p>
            <div class="compact-actions">
              ${file.previewable ? `<button class="tiny-btn" data-preview="${escapeHtml(file.path)}" data-preview-name="${escapeHtml(file.name)}">预览</button>` : ""}
              <button class="tiny-btn" data-copy="${escapeHtml(file.path)}">复制路径</button>
              <a class="tiny-btn" href="/api/file?path=${encodeURIComponent(file.path)}">下载</a>
            </div>
          </article>
        `;
      }).join("")
    : "<p class='muted'>暂无匹配的结果文件。</p>";
  bindCopyButtons();
  bindPreviewButtons();
}

function bindPreviewButtons() {
  document.querySelectorAll("[data-preview]").forEach((button) => {
    button.addEventListener("click", () => openResultPreview(button.dataset.preview, button.dataset.previewName));
  });
}

function openResultPreview(path, name) {
  $("resultPreviewTitle").textContent = name || "成果预览";
  $("resultPreviewPath").textContent = path;
  $("resultPreviewImage").src = `/api/preview?path=${encodeURIComponent(path)}&t=${Date.now()}`;
  $("resultPreviewModal").classList.add("open");
  $("resultPreviewModal").setAttribute("aria-hidden", "false");
}

function closeResultPreview() {
  $("resultPreviewImage").src = "";
  $("resultPreviewModal").classList.remove("open");
  $("resultPreviewModal").setAttribute("aria-hidden", "true");
}

async function loadBackups() {
  const data = await api("/api/backups");
  $("backupCount").textContent = `${data.backups.length} 个`;
  $("backupList").innerHTML = data.backups.length
    ? data.backups.map((file) => `
      <article class="compact-item">
        <strong>${escapeHtml(file.name)}</strong>
        <p>${escapeHtml(file.modified)} ｜ ${file.sizeKb} KB</p>
        <div class="compact-actions">
          <button class="tiny-btn" data-copy="${escapeHtml(file.path)}">复制路径</button>
          <a class="tiny-btn" href="/api/file?path=${encodeURIComponent(file.path)}">下载</a>
          <button class="tiny-btn" data-restore="${escapeHtml(file.path)}">恢复备份</button>
        </div>
      </article>
    `).join("")
    : "<p class='muted'>暂无源码备份。</p>";
  bindCopyButtons();
  document.querySelectorAll("[data-restore]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("恢复备份会覆盖对应脚本，当前脚本会先自动再备份一份。继续吗？")) return;
      await api("/api/backups/restore", { method: "POST", body: JSON.stringify({ path: button.dataset.restore }) });
      await loadModules();
      await loadBackups();
      alert("备份已恢复。");
    });
  });
}

async function loadPlans() {
  const data = await api("/api/satellite/plans");
  $("planCount").textContent = `${data.plans.length} 条`;
  $("planList").innerHTML = data.plans.length
    ? data.plans.map((plan) => `
      <article class="compact-item">
        <strong>${escapeHtml(plan.provider || "未指定数据源")}</strong>
        <p>${escapeHtml(plan.createdAt || "")} ｜ ${escapeHtml(plan.dateRange || "")}</p>
        <p>AOI：${escapeHtml(plan.aoi || "未填写")}</p>
        <p>云量≤${escapeHtml(String(plan.cloudMax ?? "-"))}% ｜ ${escapeHtml(plan.qualityLabel || plan.quality || "未设置")}</p>
      </article>
    `).join("")
    : "<p class='muted'>暂无下载计划。</p>";
}

function bindCopyButtons() {
  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", () => navigator.clipboard?.writeText(button.dataset.copy));
  });
}

function bindEvents() {
  $("refreshBtn").addEventListener("click", async () => {
    await api("/api/refresh", { method: "POST", body: "{}" });
    await loadModules();
  });
  $("openSatelliteBtn").addEventListener("click", () => {
    activateTab("satellite");
    setTimeout(renderSatelliteBaseMap, 0);
  });
  $("openResultsBtn").addEventListener("click", async () => {
    activateTab("results");
    await loadResults();
  });
  $("logoutBtn").addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  });
  $("moduleSearch").addEventListener("input", applyFilter);
  $("runArgs").addEventListener("input", updateCommandPreview);
  $("runCwd").addEventListener("input", updateCommandPreview);
  ["paramTemplate", "paramInput", "paramOutput", "paramAoi", "paramDate", "paramWin", "paramComponents"].forEach((id) => {
    $(id).addEventListener("input", updateCommandPreview);
    $(id).addEventListener("change", updateCommandPreview);
  });
  $("uploadAoiBtn").addEventListener("click", () => $("aoiFileInput").click());
  $("aoiFileInput").addEventListener("change", uploadAoiFiles);
  $("satUploadAoiBtn").addEventListener("click", () => $("satAoiFileInput").click());
  $("satAoiFileInput").addEventListener("change", uploadSatelliteAoiFiles);
  $("datePresetSelect").addEventListener("change", () => setSatelliteDatePreset());
  $("startDate").addEventListener("change", () => {
    $("datePresetSelect").value = "custom";
  });
  $("endDate").addEventListener("change", () => {
    $("datePresetSelect").value = "custom";
  });
  $("aoiModeSelect").addEventListener("change", updateSatelliteAoiPreview);
  $("aoiInput").addEventListener("input", updateSatelliteAoiPreview);
  $("satMapLayer").addEventListener("change", renderSatelliteBaseMap);
  $("satMapZoom").addEventListener("change", () => {
    state.satelliteMap.zoom = clampSatelliteZoom($("satMapZoom").value);
    renderSatelliteBaseMap();
  });
  $("satZoomOutBtn").addEventListener("click", () => changeSatelliteZoom(-1));
  $("satZoomInBtn").addEventListener("click", () => changeSatelliteZoom(1));
  $("satFullscreenBtn").addEventListener("click", openSatelliteFullscreen);
  $("satFullscreenCloseBtn").addEventListener("click", closeSatelliteFullscreen);
  $("satMapFullscreen").addEventListener("click", (event) => {
    if (event.target === $("satMapFullscreen")) closeSatelliteFullscreen();
  });
  $("resultPreviewCloseBtn").addEventListener("click", closeResultPreview);
  $("resultPreviewModal").addEventListener("click", (event) => {
    if (event.target === $("resultPreviewModal")) closeResultPreview();
  });
  document.querySelectorAll("[data-sat-view]").forEach((button) => {
    button.addEventListener("click", () => activateSatelliteView(button.dataset.satView));
  });
  $("cdseLoginBtn").addEventListener("click", loginCdse);
  $("searchSentinelBtn").addEventListener("click", searchSentinelProducts);
  window.addEventListener("resize", renderSatelliteBaseMap);
  $("resultSearch").addEventListener("input", () => {
    state.resultQuery = $("resultSearch").value;
    renderResults();
  });
  $("refreshResultsBtn").addEventListener("click", loadResults);
  document.querySelectorAll("[data-result-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.resultFilter = button.dataset.resultFilter;
      document.querySelectorAll("[data-result-filter]").forEach((item) => item.classList.toggle("active", item.dataset.resultFilter === state.resultFilter));
      renderResults();
    });
  });
  $("runBtn").addEventListener("click", runSelected);
  $("stopBtn").addEventListener("click", stopActiveJob);
  $("depsBtn").addEventListener("click", checkDependencies);
  $("copyCommandBtn").addEventListener("click", () => navigator.clipboard?.writeText($("commandPreview").textContent));
  $("saveSourceBtn").addEventListener("click", saveSource);
  $("replacePathBtn").addEventListener("click", replacePath);
  $("findPrevBtn").addEventListener("click", () => findInSource(-1));
  $("findNextBtn").addEventListener("click", () => findInSource(1));
  $("gotoBtn").addEventListener("click", gotoLine);
  $("planDownloadBtn").addEventListener("click", planDownload);
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("sourceEditor").addEventListener("input", () => {
    state.sourceDirty = true;
    $("sourceStatus").textContent = "未保存修改";
  });
  $("sourceEditor").addEventListener("keyup", updateSourceCursor);
  $("sourceEditor").addEventListener("click", updateSourceCursor);
  document.addEventListener("keydown", async (event) => {
    if (event.ctrlKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      await saveSource();
    }
    if (event.ctrlKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      activateTab("source");
      $("sourceSearch").focus();
    }
    if (event.key === "Escape" && $("satMapFullscreen").classList.contains("open")) {
      closeSatelliteFullscreen();
    }
    if (event.key === "Escape" && $("resultPreviewModal").classList.contains("open")) {
      closeResultPreview();
    }
  });
  document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", async () => {
    activateTab(tab.dataset.tab);
    if (tab.dataset.tab === "satellite") setTimeout(renderSatelliteBaseMap, 0);
    if (tab.dataset.tab === "results") await loadResults();
    if (tab.dataset.tab === "manage") await loadManagement();
  }));
}

function activateTab(name) {
  document.querySelectorAll(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.tab === name));
  document.querySelectorAll(".tab-page").forEach((page) => page.classList.toggle("active", page.id === `tab-${name}`));
}

init().catch((error) => {
  console.error(error);
  alert(error.message);
});

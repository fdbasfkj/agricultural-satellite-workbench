const form = document.getElementById("loginForm");
const usernameInput = document.getElementById("loginUsername");
const passwordInput = document.getElementById("loginPassword");
const statusLine = document.getElementById("loginStatus");
const loginBtn = document.getElementById("loginBtn");

const LOGIN_MAP_IMAGE = { width: 1400, height: 300 };
const LOGIN_CHINA_MAINLAND_BOUNDS = [73.2, 17.2, 135.6, 54.5];
const LOGIN_SOUTH_SEA_INSET = { x: 1190, y: 133, width: 180, height: 135 };
const LOGIN_RESEARCH_POINTS = [
  { selector: ".point.north", lon: 87.6, lat: 44.0, color: "#fbbf24" },
  { selector: ".point.hetao", lon: 107.83, lat: 40.81, color: "#34d399" },
  { selector: ".point.anyang", lon: 114.383, lat: 36.096, color: "#38bdf8" },
];

async function checkExistingSession() {
  try {
    const response = await fetch("/api/auth/status");
    const data = await response.json();
    if (data.ok && data.authenticated) {
      window.location.href = "/";
    }
  } catch {
    // Keep the login form visible if status probing fails.
  }
}

function setStatus(text, kind = "") {
  statusLine.textContent = text;
  statusLine.className = `login-status ${kind}`.trim();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username || !password) {
    setStatus("请输入账号和密码。", "error");
    return;
  }
  loginBtn.disabled = true;
  setStatus("正在验证本地工作台账号...");
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "登录失败。");
    }
    setStatus("登录成功，正在进入工作台...");
    window.location.href = "/";
  } catch (error) {
    setStatus(error.message, "error");
    loginBtn.disabled = false;
  }
});

usernameInput.value = "admin";
checkExistingSession();

function setupLoginScene() {
  const canvas = document.getElementById("loginScene");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const draw = (time) => {
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.floor(rect.width * ratio));
    const height = Math.max(1, Math.floor(rect.height * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.clearRect(0, 0, width, height);
    drawOrbitScene(ctx, width, height, time / 1000, ratio);
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

function drawOrbitScene(ctx, w, h, t, ratio) {
  ctx.save();
  ctx.strokeStyle = "rgba(45, 212, 191, 0.24)";
  ctx.lineWidth = 1 * ratio;
  ctx.beginPath();
  ctx.ellipse(w * 0.48, h * 0.5, w * 0.32, h * 0.18, -0.1, 0, Math.PI * 2);
  ctx.stroke();

  const angle = t * 0.28;
  const sx = w * 0.48 + Math.cos(angle) * w * 0.32;
  const sy = h * 0.5 + Math.sin(angle) * h * 0.18;
  ctx.translate(sx, sy);
  ctx.rotate(angle + Math.PI / 2);

  ctx.fillStyle = "rgba(226, 242, 248, 0.95)";
  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 1 * ratio;
  ctx.beginPath();
  ctx.roundRect(-10 * ratio, -8 * ratio, 20 * ratio, 16 * ratio, 3 * ratio);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = "rgba(45, 212, 191, 0.72)";
  ctx.fillRect(-34 * ratio, -5 * ratio, 20 * ratio, 10 * ratio);
  ctx.fillStyle = "rgba(56, 189, 248, 0.72)";
  ctx.fillRect(14 * ratio, -5 * ratio, 20 * ratio, 10 * ratio);

  const beam = ctx.createLinearGradient(0, 8 * ratio, 0, 120 * ratio);
  beam.addColorStop(0, "rgba(45, 212, 191, 0.22)");
  beam.addColorStop(1, "rgba(45, 212, 191, 0)");
  ctx.fillStyle = beam;
  ctx.beginPath();
  ctx.moveTo(-7 * ratio, 8 * ratio);
  ctx.lineTo(54 * ratio, 126 * ratio);
  ctx.lineTo(-54 * ratio, 126 * ratio);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = 0.45;
  ctx.strokeStyle = "rgba(56, 189, 248, 0.16)";
  ctx.lineWidth = 1 * ratio;
  for (let i = 0; i < 5; i += 1) {
    const y = h * (0.24 + i * 0.12);
    ctx.beginPath();
    ctx.moveTo(w * 0.16, y + Math.sin(t + i) * 4 * ratio);
    ctx.bezierCurveTo(w * 0.34, y - 18 * ratio, w * 0.62, y + 22 * ratio, w * 0.82, y);
    ctx.stroke();
  }
  ctx.restore();
}

function setupLoginChinaMap() {
  const canvas = document.getElementById("loginChinaMap");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const draw = (time) => {
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.floor(rect.width * ratio));
    const height = Math.max(1, Math.floor(rect.height * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.clearRect(0, 0, width, height);
    drawLoginMapOverlay(ctx, canvas, time / 1000, ratio);
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

function fittedLoginGeoProject(bounds, w, h, options = {}) {
  const [minLon, minLat, maxLon, maxLat] = bounds;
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

function projectLoginRawPoint(lon, lat) {
  const padW = LOGIN_MAP_IMAGE.width * 0.04;
  const padH = LOGIN_MAP_IMAGE.height * 0.08;
  const mapW = LOGIN_MAP_IMAGE.width - padW * 2;
  const mapH = LOGIN_MAP_IMAGE.height - padH * 2;
  const project = fittedLoginGeoProject(LOGIN_CHINA_MAINLAND_BOUNDS, mapW, mapH, {
    targetAspect: 2.75,
    widthRatio: 0.82,
    heightRatio: 0.9,
  });
  const [x, y] = project(lon, lat);
  return [x + padW, y + padH];
}

function getLoginMapImageLayout(canvas) {
  const image = document.querySelector(".login-china-boundary");
  const host = canvas.getBoundingClientRect();
  if (!image || !host.width || !host.height) {
    return { x: 0, y: 0, width: host.width, height: host.height };
  }

  const box = image.getBoundingClientRect();
  const naturalW = image.naturalWidth || LOGIN_MAP_IMAGE.width;
  const naturalH = image.naturalHeight || LOGIN_MAP_IMAGE.height;
  const imageAspect = naturalW / naturalH;
  const boxAspect = box.width / Math.max(1, box.height);
  let width = box.width;
  let height = box.height;
  let offsetX = 0;
  let offsetY = 0;
  if (boxAspect > imageAspect) {
    height = box.height;
    width = height * imageAspect;
    offsetX = (box.width - width) / 2;
  } else {
    width = box.width;
    height = width / imageAspect;
    offsetY = (box.height - height) / 2;
  }
  return {
    x: box.left - host.left + offsetX,
    y: box.top - host.top + offsetY,
    width,
    height,
  };
}

function rawToLayoutPoint(rawX, rawY, layout) {
  return {
    x: layout.x + (rawX / LOGIN_MAP_IMAGE.width) * layout.width,
    y: layout.y + (rawY / LOGIN_MAP_IMAGE.height) * layout.height,
  };
}

function updateLoginMapLabels(layout) {
  LOGIN_RESEARCH_POINTS.forEach((point) => {
    const label = document.querySelector(point.selector);
    if (!label) return;
    const [rawX, rawY] = projectLoginRawPoint(point.lon, point.lat);
    const position = rawToLayoutPoint(rawX, rawY, layout);
    label.style.left = `${Math.round(position.x)}px`;
    label.style.top = `${Math.round(position.y)}px`;
    label.style.setProperty("--point-color", point.color);
  });
}

function drawLoginMapOverlay(ctx, canvas, t, ratio) {
  const w = canvas.width;
  const h = canvas.height;
  const layout = getLoginMapImageLayout(canvas);
  updateLoginMapLabels(layout);

  const imageX = layout.x * ratio;
  const imageY = layout.y * ratio;
  const imageW = layout.width * ratio;
  const imageH = layout.height * ratio;

  ctx.save();
  ctx.globalCompositeOperation = "screen";

  const sweepX = imageX + imageW * (0.28 + ((Math.sin(t * 0.52) + 1) / 2) * 0.38);
  const sweep = ctx.createLinearGradient(sweepX - 44 * ratio, 0, sweepX + 44 * ratio, 0);
  sweep.addColorStop(0, "rgba(45, 212, 191, 0)");
  sweep.addColorStop(0.48, "rgba(45, 212, 191, 0.18)");
  sweep.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = sweep;
  ctx.fillRect(sweepX - 54 * ratio, imageY + imageH * 0.08, 108 * ratio, imageH * 0.76);

  ctx.strokeStyle = "rgba(56, 189, 248, 0.16)";
  ctx.lineWidth = 1 * ratio;
  for (let i = 0; i < 4; i += 1) {
    const y = imageY + imageH * (0.24 + i * 0.14);
    ctx.beginPath();
    ctx.moveTo(imageX + imageW * 0.28, y + Math.sin(t + i) * 3 * ratio);
    ctx.bezierCurveTo(imageX + imageW * 0.42, y - 14 * ratio, imageX + imageW * 0.62, y + 16 * ratio, imageX + imageW * 0.78, y);
    ctx.stroke();
  }

  const pulse = 0.5 + Math.sin(t * 2.2) * 0.5;
  LOGIN_RESEARCH_POINTS.forEach((point) => {
    const [rawX, rawY] = projectLoginRawPoint(point.lon, point.lat);
    const position = rawToLayoutPoint(rawX, rawY, layout);
    const x = position.x * ratio;
    const y = position.y * ratio;
    ctx.shadowColor = point.color;
    ctx.shadowBlur = 16 * ratio;
    ctx.fillStyle = point.color;
    ctx.beginPath();
    ctx.arc(x, y, 3.5 * ratio, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = point.color;
    ctx.globalAlpha = 0.32 + pulse * 0.22;
    ctx.lineWidth = 1 * ratio;
    ctx.beginPath();
    ctx.arc(x, y, (12 + pulse * 8) * ratio, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  });

  const insetX = imageX + (LOGIN_SOUTH_SEA_INSET.x / LOGIN_MAP_IMAGE.width) * imageW;
  const insetY = imageY + (LOGIN_SOUTH_SEA_INSET.y / LOGIN_MAP_IMAGE.height) * imageH;
  const insetW = (LOGIN_SOUTH_SEA_INSET.width / LOGIN_MAP_IMAGE.width) * imageW;
  const insetH = (LOGIN_SOUTH_SEA_INSET.height / LOGIN_MAP_IMAGE.height) * imageH;
  ctx.strokeStyle = "rgba(45, 212, 191, 0.28)";
  ctx.lineWidth = 1 * ratio;
  ctx.strokeRect(insetX, insetY, insetW, insetH);
  ctx.restore();
}

setupLoginScene();
setupLoginChinaMap();

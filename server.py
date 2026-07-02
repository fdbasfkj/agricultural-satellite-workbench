# -*- coding: utf-8 -*-
"""
Local web workbench for remote-sensing Python scripts.

This server intentionally uses only the Python standard library so it can run in
the existing Anaconda environment without installing Flask/FastAPI first.
"""

from __future__ import annotations

import importlib.util
import cgi
import hmac
import json
import os
import queue
import re
import shlex
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import webbrowser
import uuid
import hashlib
import secrets
from dataclasses import asdict, dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse


APP_DIR = Path(__file__).resolve().parent
PROJECT_DIR = APP_DIR
PREFERRED_WORKSPACE = PROJECT_DIR
PREFERRED_PYTHON = Path(sys.executable)
WORKSPACE = PROJECT_DIR
PYTHON_EXECUTABLE = Path(sys.executable)
BACKUP_DIR = PROJECT_DIR / "_script_backups"
RESULT_ROOTS: List[Path] = []
DATA_DIR = APP_DIR / "data"
SETTINGS_FILE = DATA_DIR / "settings.json"
JOB_HISTORY_FILE = DATA_DIR / "job_history.jsonl"
SATELLITE_PLANS_FILE = DATA_DIR / "satellite_plans.jsonl"
CDSE_SETTINGS_FILE = DATA_DIR / "cdse_settings.json"
BOUNDARY_CACHE_DIR = DATA_DIR / "boundary_cache"
AOI_UPLOAD_DIR = DATA_DIR / "aoi_uploads"
SATELLITE_DOWNLOAD_DIR = DATA_DIR / "satellite_downloads" / "Sentinel-2"
STATIC_DIR = APP_DIR / "static"
HOST = os.environ.get("HOST", "0.0.0.0")
DEFAULT_PORT = int(os.environ.get("PORT", "8765"))
MAX_LOG_LINES = 6000
MAX_RECENT_FILES = 120
PREVIEW_CACHE_DIR = DATA_DIR / "preview_cache"
AUTH_USERNAME = os.environ.get("WORKBENCH_LOGIN_USER", "viewer")
AUTH_PASSWORD = os.environ.get("WORKBENCH_LOGIN_PASSWORD", "")
AUTH_COOKIE_NAME = "rsw_session"
AUTH_SESSION_TTL_SECONDS = 8 * 60 * 60
AUTH_SESSIONS: Dict[str, float] = {}
PUBLIC_DEMO_MODE = os.environ.get("PUBLIC_DEMO_MODE", "1").strip().lower() in {"1", "true", "yes", "on"}
DEFAULT_CDSE_USERNAME = ""
CDSE_TOKEN_URL = "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token"
CDSE_CATALOGUE_URL = "https://catalogue.dataspace.copernicus.eu/odata/v1/Products"
CDSE_DOWNLOAD_URL = "https://download.dataspace.copernicus.eu/odata/v1/Products({product_id})/$value"
CHINA_BOUNDARY_DIR = BOUNDARY_CACHE_DIR
CHINA_BOUNDARY_FILES = {
    "province": "中国_省.shp",
    "city": "中国_市.shp",
    "county": "中国_县.shp",
}
CHINA_BOUNDARY_TOLERANCE = {
    "province": 0.01,
    "city": 0.025,
    "county": 0.04,
}


CATEGORY_ORDER = [
    "数据处理",
    "光谱与指数",
    "纹理与解混",
    "建模与筛选",
    "反演制图",
    "SHAP 与解释",
    "OI / VCI 时相",
    "图表输出",
    "其他脚本",
]


PIP_NAME_HINTS = {
    "PIL": "Pillow",
    "cv2": "opencv-python",
    "skimage": "scikit-image",
    "sklearn": "scikit-learn",
    "yaml": "PyYAML",
}


def safe_print(message: str) -> None:
    try:
        if sys.stdout:
            print(message, flush=True)
    except Exception:
        pass


def read_json_file(path: Path, default: object) -> object:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def write_json_file(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def append_jsonl(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as file:
        file.write(json.dumps(payload, ensure_ascii=False) + "\n")


def read_jsonl(path: Path, limit: int = 100) -> List[Dict[str, object]]:
    if not path.exists():
        return []
    rows: List[Dict[str, object]] = []
    with path.open("r", encoding="utf-8") as file:
        for line in file:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows[-limit:][::-1]


def default_result_roots() -> List[Path]:
    roots = [
        WORKSPACE,
        PROJECT_DIR,
        WORKSPACE / "_outputs",
        WORKSPACE / "outputs",
        WORKSPACE / "results",
    ]
    parent = WORKSPACE.parent
    roots.extend(
        [
            parent / "图片",
            parent / "结果",
            parent / "输出",
            parent / "反演图",
            parent / "反演结果",
            parent / "maps",
        ]
    )
    return roots


def normalize_result_roots(value: object) -> List[Path]:
    if isinstance(value, str):
        items = [line.strip() for line in value.replace(";", "\n").splitlines()]
    elif isinstance(value, list):
        items = [str(item).strip() for item in value]
    else:
        items = []
    roots: List[Path] = []
    for item in items:
        if not item:
            continue
        try:
            roots.append(Path(item).expanduser())
        except Exception:
            continue
    return roots


def configured_result_roots(include_defaults: bool = True) -> List[Path]:
    roots = [*default_result_roots()] if include_defaults else []
    roots.extend(RESULT_ROOTS)
    unique: List[Path] = []
    seen = set()
    for root in roots:
        try:
            resolved = root.resolve()
        except Exception:
            resolved = root
        key = str(resolved).lower()
        if key in seen:
            continue
        seen.add(key)
        unique.append(root)
    return unique


def cdse_settings() -> Dict[str, object]:
    settings = read_json_file(CDSE_SETTINGS_FILE, {})
    if not isinstance(settings, dict):
        settings = {}
    return {
        "username": str(settings.get("username") or DEFAULT_CDSE_USERNAME),
    }


def save_cdse_settings(username: str) -> None:
    write_json_file(CDSE_SETTINGS_FILE, {"username": username or DEFAULT_CDSE_USERNAME})


def http_json_request(
    url: str,
    *,
    method: str = "GET",
    payload: Optional[bytes] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 60,
) -> Dict[str, object]:
    request = urllib.request.Request(url, data=payload, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code}: {body[:800]}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"网络请求失败：{exc.reason}") from exc
    return json.loads(raw.decode("utf-8"))


def format_odata_datetime(value: str, end_of_day: bool = False) -> str:
    value = str(value or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ValueError("时间格式应为 YYYY-MM-DD。")
    suffix = "23:59:59.999Z" if end_of_day else "00:00:00.000Z"
    return f"{value}T{suffix}"


def ring_to_wkt(ring: List[List[float]]) -> str:
    points = []
    for lon, lat in ring:
        points.append(f"{float(lon):.6f} {float(lat):.6f}".rstrip("0").rstrip("."))
    return f"({', '.join(points)})"


def rings_to_wkt(ring_records: List[List[List[List[float]]]], bounds: List[float]) -> Tuple[str, Optional[str]]:
    polygons = []
    for rings in ring_records:
        clean_rings = [ring for ring in rings if len(ring) >= 4]
        if clean_rings:
            polygons.append(f"({', '.join(ring_to_wkt(ring) for ring in clean_rings)})")
    if not polygons:
        raise ValueError("AOI 文件中没有可用的 polygon 边界。")
    wkt = f"MULTIPOLYGON({', '.join(polygons)})" if len(polygons) > 1 else f"POLYGON{polygons[0]}"
    if len(wkt) <= 12000:
        return wkt, None
    if len(bounds) >= 4:
        minx, miny, maxx, maxy = [float(value) for value in bounds[:4]]
        bbox = [
            [minx, miny],
            [maxx, miny],
            [maxx, maxy],
            [minx, maxy],
            [minx, miny],
        ]
        return f"POLYGON{ring_to_wkt(bbox)}", "SHP 边界过大，已自动改用外接矩形检索，下载后可再按原始边界裁剪。"
    return wkt, "SHP 边界较大，检索 URL 可能过长。"


def bbox_to_wkt(text: str) -> str:
    values = [float(item) for item in re.findall(r"-?\d+(?:\.\d+)?", text or "")]
    if len(values) < 4:
        raise ValueError("bbox 需要 4 个数字：minLon,minLat,maxLon,maxLat。")
    minx, miny, maxx, maxy = values[:4]
    if minx >= maxx or miny >= maxy:
        raise ValueError("bbox 范围无效，请确认最小经纬度小于最大经纬度。")
    ring = [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]
    return f"POLYGON{ring_to_wkt(ring)}"


def geojson_to_wkt(path: Path) -> Tuple[str, Optional[str]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    geometry = payload.get("geometry") if payload.get("type") == "Feature" else payload
    if payload.get("type") == "FeatureCollection":
        features = payload.get("features") or []
        if not features:
            raise ValueError("GeoJSON 中没有 feature。")
        geometry = features[0].get("geometry") or {}
    geom_type = geometry.get("type")
    coords = geometry.get("coordinates")
    if geom_type == "Polygon":
        rings = [[[round(float(lon), 6), round(float(lat), 6)] for lon, lat in ring] for ring in coords]
        return f"POLYGON({', '.join(ring_to_wkt(ring) for ring in rings)})", None
    if geom_type == "MultiPolygon":
        polygons = []
        for polygon in coords:
            rings = [[[round(float(lon), 6), round(float(lat), 6)] for lon, lat in ring] for ring in polygon]
            polygons.append(f"({', '.join(ring_to_wkt(ring) for ring in rings)})")
        return f"MULTIPOLYGON({', '.join(polygons)})", None
    raise ValueError("GeoJSON 目前仅支持 Polygon / MultiPolygon。")


def geometry_bounds(geometry: object) -> List[float]:
    values: List[Tuple[float, float]] = []

    def walk(node: object) -> None:
        if isinstance(node, list) and len(node) >= 2 and all(isinstance(item, (int, float)) for item in node[:2]):
            values.append((float(node[0]), float(node[1])))
            return
        if isinstance(node, list):
            for item in node:
                walk(item)

    if isinstance(geometry, dict):
        walk(geometry.get("coordinates"))
    if not values:
        return []
    xs = [point[0] for point in values]
    ys = [point[1] for point in values]
    return [min(xs), min(ys), max(xs), max(ys)]


def rings_preview_geometry(ring_records: List[List[List[List[float]]]]) -> Dict[str, object]:
    polygons = []
    for rings in ring_records:
        clean = [ring for ring in rings if len(ring) >= 4]
        if clean:
            polygons.append(clean)
    if not polygons:
        raise ValueError("边界文件中没有可绘制的 polygon。")
    if len(polygons) == 1:
        geometry = {"type": "Polygon", "coordinates": polygons[0]}
    else:
        geometry = {"type": "MultiPolygon", "coordinates": polygons}
    geometry["bounds"] = geometry_bounds(geometry)
    return geometry


def aoi_preview_geometry(path: Path) -> Dict[str, object]:
    suffix = path.suffix.lower()
    if suffix == ".shp":
        try:
            import geopandas as gpd

            gdf = gpd.read_file(path)
            if getattr(gdf, "crs", None) is not None and gdf.crs.to_epsg() != 4326:
                gdf = gdf.to_crs(4326)
            geometry = gdf.geometry.unary_union
            try:
                geometry = geometry.simplify(0.0015, preserve_topology=True)
            except Exception:
                pass
            geom_type = getattr(geometry, "geom_type", "")
            if geom_type == "Polygon":
                coordinates = [
                    [[round(float(x), 6), round(float(y), 6)] for x, y in geometry.exterior.coords]
                ]
                coordinates.extend(
                    [[round(float(x), 6), round(float(y), 6)] for x, y in ring.coords]
                    for ring in geometry.interiors
                )
                result = {"type": "Polygon", "coordinates": coordinates}
            elif geom_type == "MultiPolygon":
                result = {
                    "type": "MultiPolygon",
                    "coordinates": [
                        [
                            [[round(float(x), 6), round(float(y), 6)] for x, y in polygon.exterior.coords],
                            *[
                                [[round(float(x), 6), round(float(y), 6)] for x, y in ring.coords]
                                for ring in polygon.interiors
                            ],
                        ]
                        for polygon in geometry.geoms
                    ],
                }
            else:
                raise ValueError("AOI 边界不是 Polygon / MultiPolygon。")
            result["bounds"] = [round(float(value), 6) for value in gdf.total_bounds]
            return result
        except Exception as exc:  # noqa: BLE001
            safe_print(f"geopandas AOI preview failed, using built-in shp reader: {exc}")
            ring_records, bounds = read_shp_polygon_records(path, tolerance=0.0015)
            result = rings_preview_geometry(ring_records)
            result["bounds"] = bounds
            return result
    if suffix in {".json", ".geojson"}:
        payload = json.loads(path.read_text(encoding="utf-8"))
        geometry = payload.get("geometry") if payload.get("type") == "Feature" else payload
        if payload.get("type") == "FeatureCollection":
            features = payload.get("features") or []
            if not features:
                raise ValueError("GeoJSON 中没有 feature。")
            geometry = features[0].get("geometry") or {}
        if geometry.get("type") not in {"Polygon", "MultiPolygon"}:
            raise ValueError("GeoJSON 预览仅支持 Polygon / MultiPolygon。")
        geometry["bounds"] = geometry_bounds(geometry)
        return geometry
    raise ValueError("AOI 预览目前支持 .shp / .geojson。")


def uploaded_aoi_to_wkt(aoi_mode: str, aoi_text: str, aoi_upload: object) -> Tuple[str, List[str]]:
    warnings: List[str] = []
    mode = str(aoi_mode or "shp")
    if mode == "bbox":
        return bbox_to_wkt(aoi_text), warnings
    if mode == "admin":
        raise ValueError("行政区名称需要接行政区边界库。当前请使用 SHP 或 bbox。")
    upload_path = ""
    if isinstance(aoi_upload, dict):
        upload_path = str(aoi_upload.get("path") or "")
    upload_path = upload_path or str(aoi_text or "")
    if not upload_path:
        raise ValueError("请先导入 SHP 边界或填写 AOI。")
    path = Path(upload_path).expanduser()
    if not path.exists():
        raise FileNotFoundError(f"AOI 文件不存在：{path}")
    suffix = path.suffix.lower()
    if suffix == ".shp":
        try:
            import geopandas as gpd

            gdf = gpd.read_file(path)
            if getattr(gdf, "crs", None) is not None and gdf.crs.to_epsg() != 4326:
                gdf = gdf.to_crs(4326)
            geometry = gdf.geometry.unary_union
            try:
                geometry = geometry.simplify(0.002, preserve_topology=True)
            except Exception:
                pass
            wkt = geometry.wkt
            if len(wkt) <= 12000:
                return wkt, warnings
            minx, miny, maxx, maxy = [float(value) for value in gdf.total_bounds]
            warnings.append("SHP 边界过大，已自动改用外接矩形检索，下载后可再按原始边界裁剪。")
            return bbox_to_wkt(f"{minx},{miny},{maxx},{maxy}"), warnings
        except Exception as exc:  # noqa: BLE001
            safe_print(f"geopandas AOI read failed, using built-in shp reader: {exc}")
            ring_records, bounds = read_shp_polygon_records(path, tolerance=0.002)
            wkt, warning = rings_to_wkt(ring_records, bounds)
            if warning:
                warnings.append(warning)
            return wkt, warnings
    if suffix in {".json", ".geojson"}:
        wkt, warning = geojson_to_wkt(path)
        if warning:
            warnings.append(warning)
        return wkt, warnings
    if suffix == ".zip":
        raise ValueError("ZIP 边界包已保存，但当前检索需要解压后的 .shp/.shx/.dbf/.prj。请上传解压后的同名文件。")
    raise ValueError("AOI 目前支持 .shp、.geojson 或 bbox。")


def product_attribute(product: Dict[str, object], name: str) -> object:
    for attribute in product.get("Attributes") or []:
        if isinstance(attribute, dict) and attribute.get("Name") == name:
            return attribute.get("Value")
    return None


def normalize_cdse_product(product: Dict[str, object]) -> Dict[str, object]:
    content_date = product.get("ContentDate") if isinstance(product.get("ContentDate"), dict) else {}
    geo_footprint = product.get("GeoFootprint")
    footprint_bounds = geometry_bounds(geo_footprint) if isinstance(geo_footprint, dict) else []
    return {
        "id": product.get("Id"),
        "name": product.get("Name"),
        "contentDateStart": content_date.get("Start"),
        "contentDateEnd": content_date.get("End"),
        "originDate": product.get("OriginDate"),
        "publicationDate": product.get("PublicationDate"),
        "size": product.get("ContentLength") or product.get("ContentLengthInBytes") or 0,
        "online": product.get("Online"),
        "s3Path": product.get("S3Path"),
        "productType": product_attribute(product, "productType"),
        "cloudCover": product_attribute(product, "cloudCover"),
        "tileId": product_attribute(product, "tileId"),
        "processingLevel": product_attribute(product, "processingLevel"),
        "geoFootprint": geo_footprint,
        "footprintBounds": footprint_bounds,
    }


def apply_runtime_settings() -> None:
    global WORKSPACE, PYTHON_EXECUTABLE, BACKUP_DIR, RESULT_ROOTS
    settings = read_json_file(SETTINGS_FILE, {})
    workspace = Path(str(settings.get("workspace") or WORKSPACE)).expanduser()
    python_path = Path(str(settings.get("python") or PYTHON_EXECUTABLE)).expanduser()
    backup_dir = Path(str(settings.get("backupDir") or BACKUP_DIR)).expanduser()
    WORKSPACE = workspace if workspace.exists() else WORKSPACE
    PYTHON_EXECUTABLE = python_path if python_path.exists() else PYTHON_EXECUTABLE
    BACKUP_DIR = backup_dir
    RESULT_ROOTS = normalize_result_roots(settings.get("resultRoots", []))


def current_settings() -> Dict[str, str]:
    return {
        "workspace": str(WORKSPACE),
        "python": str(PYTHON_EXECUTABLE),
        "backupDir": str(BACKUP_DIR),
        "resultRoots": [str(root) for root in RESULT_ROOTS],
        "autoResultRoots": [str(root) for root in configured_result_roots(include_defaults=True) if root.exists()],
    }


@dataclass
class ModuleInfo:
    id: str
    path: Path
    name: str
    file_name: str
    category: str
    description: str
    size_kb: float
    modified: str
    line_count: int
    has_gui: bool
    has_argparse: bool
    has_main_guard: bool
    has_hardcoded_paths: bool
    imports: List[str] = field(default_factory=list)
    functions: List[str] = field(default_factory=list)
    classes: List[str] = field(default_factory=list)
    hardcoded_paths: List[str] = field(default_factory=list)
    output_hints: List[str] = field(default_factory=list)
    tags: List[str] = field(default_factory=list)


@dataclass
class JobInfo:
    id: str
    module_id: str
    module_name: str
    command: List[str]
    cwd: str
    pid: int
    started_at: float
    status: str = "running"
    return_code: Optional[int] = None
    logs: List[str] = field(default_factory=list)


apply_runtime_settings()


class WorkbenchState:
    def __init__(self) -> None:
        self.modules: List[ModuleInfo] = []
        self.module_by_id: Dict[str, ModuleInfo] = {}
        self.jobs: Dict[str, JobInfo] = {}
        self.processes: Dict[str, subprocess.Popen] = {}
        cdse = cdse_settings()
        self.cdse_username = str(cdse.get("username") or DEFAULT_CDSE_USERNAME)
        self.cdse_access_token = ""
        self.cdse_expires_at = 0.0
        self.lock = threading.RLock()
        self.refresh_modules()

    def refresh_modules(self) -> None:
        modules = discover_modules(WORKSPACE)
        with self.lock:
            self.modules = modules
            self.module_by_id = {module.id: module for module in modules}

    def add_log(self, job_id: str, text: str) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            job.logs.extend(text.splitlines(keepends=True) or [text])
            if len(job.logs) > MAX_LOG_LINES:
                del job.logs[: len(job.logs) - MAX_LOG_LINES]

    def finish_job(self, job_id: str, return_code: int) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            job.status = "finished" if return_code == 0 else "failed"
            job.return_code = return_code
            job.logs.append(f"\n[系统] 任务结束，退出码 {return_code}。\n")
            self.processes.pop(job_id, None)
            append_jsonl(
                JOB_HISTORY_FILE,
                {
                    "id": job.id,
                    "moduleId": job.module_id,
                    "moduleName": job.module_name,
                    "command": job.command,
                    "cwd": job.cwd,
                    "pid": job.pid,
                    "startedAt": job.started_at,
                    "finishedAt": time.time(),
                    "status": job.status,
                    "returnCode": return_code,
                    "logTail": "".join(job.logs[-80:]),
                },
            )

def read_text_safely(path: Path, limit_bytes: int = 320_000) -> str:
    data = path.read_bytes()[:limit_bytes]
    for encoding in ("utf-8-sig", "utf-8", "gbk", "cp936"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def read_text_with_encoding(path: Path, limit_bytes: int = 8_000_000) -> Tuple[str, str]:
    data = path.read_bytes()[:limit_bytes]
    for encoding in ("utf-8-sig", "utf-8", "gbk", "cp936"):
        try:
            return data.decode(encoding), encoding
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace"), "utf-8"


def first_doc_line(text: str) -> str:
    match = re.search(r'^[ \t]*(?P<quote>"""|\'\'\')(?P<body>.*?)(?P=quote)', text, re.S)
    if not match:
        return ""
    for line in match.group("body").splitlines():
        line = line.strip(" \t\r\n=-")
        if line:
            return line[:140]
    return ""


def choose_category(name: str, text: str) -> str:
    name_lower = name.lower()
    if re.search(r"SHAP|玫瑰图|LIME|解释", name, re.I):
        return "SHAP 与解释"
    if re.search(r"(^|[^A-Za-z])(OI|VCI)(?=[^A-Za-z]|$)|时相|stage_partition|生长季", name, re.I):
        return "OI / VCI 时相"
    if re.search(r"纹理|解混|端元|soil-only|mesma", name_lower, re.I):
        return "纹理与解混"
    if re.search(r"反演图|制图|制作|预测图|GUI", name, re.I):
        return "反演制图"
    if re.search(r"光谱|指数|波段|极化|LAI|NDVI|R-NDVI|R→f|R-f|映射|LSU", name, re.I):
        return "光谱与指数"
    if re.search(r"建模|模型|机器学习|筛选|实验|回归|训练", name, re.I):
        return "建模与筛选"
    if re.search(r"数据|清理|预处理|合并|异常|提取|原始|测试", name, re.I):
        return "数据处理"
    if re.search(r"绘图|输出|做图|图", name, re.I):
        return "图表输出"
    haystack = f"{name}\n{text[:4000]}"
    if re.search(r"\bSHAP\b|\bLIME\b|解释", haystack):
        return "SHAP 与解释"
    if re.search(r"(^|[^A-Za-z])(OI|VCI)(?=[^A-Za-z]|$)|时相|生长季", haystack, re.I):
        return "OI / VCI 时相"
    if re.search(r"纹理|GLCM|解混|端元|MESMA", haystack, re.I):
        return "纹理与解混"
    if re.search(r"建模|模型|机器学习|筛选|实验|回归|训练", haystack, re.I):
        return "建模与筛选"
    if re.search(r"光谱|指数|波段|极化|LAI|NDVI|映射", haystack, re.I):
        return "光谱与指数"
    if re.search(r"数据|清理|预处理|合并|异常|提取|原始", haystack, re.I):
        return "数据处理"
    return "其他脚本"


def unique_keep_order(values: Iterable[str]) -> List[str]:
    seen = set()
    result = []
    for value in values:
        if value and value not in seen:
            seen.add(value)
            result.append(value)
    return result


def parse_imports(text: str) -> List[str]:
    imports: List[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match_import = re.match(r"import\s+(.+)$", line)
        match_from = re.match(r"from\s+([A-Za-z_][\w.]*)\s+import\s+", line)
        if match_import:
            for part in match_import.group(1).split(","):
                root = part.strip().split(" as ")[0].split(".")[0]
                if re.match(r"^[A-Za-z_]\w*$", root):
                    imports.append(root)
        elif match_from:
            root = match_from.group(1).split(".")[0]
            if root != "__future__":
                imports.append(root)
    stdlib = set(getattr(sys, "stdlib_module_names", set()))
    return unique_keep_order(item for item in imports if item not in stdlib and item != "typing")


def parse_symbols(text: str, keyword: str, limit: int = 18) -> List[str]:
    pattern = rf"^[ \t]*{keyword}\s+([A-Za-z_]\w*)"
    return unique_keep_order(re.findall(pattern, text, re.M))[:limit]


def parse_hardcoded_paths(text: str, limit: int = 10) -> List[str]:
    pattern = r"[A-Za-z]:\\[^\"'\r\n]+"
    paths = []
    for match in re.findall(pattern, text):
        paths.append(match.strip().rstrip("),]")[:180])
    return unique_keep_order(paths)[:limit]


def parse_output_hints(text: str) -> List[str]:
    hints: List[str] = []
    patterns = [
        ("CSV 输出", r"\.to_csv\s*\("),
        ("Excel 输出", r"\.to_excel\s*\("),
        ("图像输出", r"\.savefig\s*\("),
        ("模型保存", r"joblib\.dump|pickle\.dump"),
        ("GeoTIFF 写入", r"rasterio\.open\s*\([^)]*[\"']w"),
        ("普通文件写入", r"open\s*\([^)]*[\"']w"),
    ]
    for label, pattern in patterns:
        count = len(re.findall(pattern, text))
        if count:
            hints.append(f"{label} x{count}")
    return hints


def module_id_for(path: Path) -> str:
    return uuid.uuid5(uuid.NAMESPACE_URL, str(path.resolve()).lower()).hex


def discover_modules(workspace: Path) -> List[ModuleInfo]:
    modules: List[ModuleInfo] = []
    ignored = {"integrated_desktop_app.py", "server.py", "__pycache__"}
    for path in sorted(workspace.glob("*.py"), key=lambda p: p.name.lower()):
        if path.name in ignored or path.name.startswith("."):
            continue
        text = read_text_safely(path)
        name = path.stem
        stat = path.stat()
        imports = parse_imports(text)
        hardcoded_paths = parse_hardcoded_paths(text)
        has_gui = bool(re.search(r"\btkinter\b|QApplication|QMainWindow|Tk\(|mainloop\(", text))
        has_argparse = bool(re.search(r"\bargparse\b|ArgumentParser", text))
        has_main_guard = "__name__" in text and "__main__" in text
        tags: List[str] = []
        if has_gui:
            tags.append("GUI")
        if has_argparse:
            tags.append("命令行参数")
        if hardcoded_paths:
            tags.append("固定路径")
        if "rasterio" in imports:
            tags.append("GeoTIFF")
        if {"sklearn", "xgboost", "optuna"} & set(imports):
            tags.append("机器学习")
        if "matplotlib" in imports:
            tags.append("绘图")
        modules.append(
            ModuleInfo(
                id=module_id_for(path),
                path=path,
                name=name,
                file_name=path.name,
                category=choose_category(name, text),
                description=first_doc_line(text),
                size_kb=stat.st_size / 1024,
                modified=time.strftime("%Y-%m-%d %H:%M", time.localtime(stat.st_mtime)),
                line_count=text.count("\n") + 1,
                has_gui=has_gui,
                has_argparse=has_argparse,
                has_main_guard=has_main_guard,
                has_hardcoded_paths=bool(hardcoded_paths),
                imports=imports,
                functions=parse_symbols(text, "def"),
                classes=parse_symbols(text, "class"),
                hardcoded_paths=hardcoded_paths,
                output_hints=parse_output_hints(text),
                tags=tags,
            )
        )
    return sorted(modules, key=lambda m: (CATEGORY_ORDER.index(m.category) if m.category in CATEGORY_ORDER else 999, m.name.lower()))


def serialize_module(module: ModuleInfo) -> Dict[str, object]:
    data = asdict(module)
    data["path"] = str(module.path)
    return data


def serialize_job(job: JobInfo, include_logs: bool = True) -> Dict[str, object]:
    data = asdict(job)
    if not include_logs:
        data.pop("logs", None)
    data["elapsed"] = int(time.time() - job.started_at)
    return data


def file_info(path: Path, root: Path) -> Dict[str, object]:
    stat = path.stat()
    suffix = path.suffix.lower()
    return {
        "name": path.name,
        "path": str(path),
        "relative": str(path.relative_to(root)) if str(path).startswith(str(root)) else path.name,
        "suffix": suffix,
        "previewable": suffix in {".png", ".jpg", ".jpeg", ".tif", ".tiff"},
        "size": stat.st_size,
        "sizeKb": round(stat.st_size / 1024, 1),
        "modified": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stat.st_mtime)),
        "modifiedTs": stat.st_mtime,
    }


def list_recent_files(root: Path, limit: int = MAX_RECENT_FILES) -> List[Dict[str, object]]:
    if not root.exists():
        return []
    suffixes = {".csv", ".xlsx", ".xls", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".pdf", ".pkl", ".json", ".txt"}
    files: List[Path] = []
    ignored_dirs = {"__pycache__", ".git", "node_modules"}
    base_depth = len(root.resolve().parts)
    scanned = 0
    for path in root.rglob("*"):
        scanned += 1
        if scanned > 8000:
            break
        if len(path.resolve().parts) - base_depth > 5:
            continue
        if any(part in ignored_dirs for part in path.parts):
            continue
        if path.is_file() and path.suffix.lower() in suffixes:
            files.append(path)
    files.sort(key=lambda item: item.stat().st_mtime, reverse=True)
    return [file_info(path, root) for path in files[:limit]]


def result_allowed_roots() -> List[Path]:
    roots = [BACKUP_DIR, *configured_result_roots(include_defaults=True)]
    resolved: List[Path] = []
    seen = set()
    for root in roots:
        if not root.exists():
            continue
        try:
            value = root.resolve()
        except Exception:
            continue
        key = str(value).lower()
        if key not in seen:
            seen.add(key)
            resolved.append(value)
    return resolved


def ensure_allowed_file(path_text: str) -> Path:
    target = Path(path_text).expanduser().resolve()
    if not target.exists() or not target.is_file():
        raise ValueError("文件不存在。")
    allowed_roots = result_allowed_roots()
    if not any(str(target).lower().startswith(str(root).lower()) for root in allowed_roots):
        raise ValueError("该文件不在允许访问的结果目录内。请先把所在文件夹加入成果扫描目录。")
    return target


def image_content_type(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix in {".jpg", ".jpeg"}:
        return "image/jpeg"
    if suffix == ".png":
        return "image/png"
    if suffix == ".gif":
        return "image/gif"
    return "application/octet-stream"


def raster_preview_cache_path(path: Path) -> Path:
    stat = path.stat()
    key = f"{path}|{stat.st_mtime_ns}|{stat.st_size}".encode("utf-8", errors="ignore")
    return PREVIEW_CACHE_DIR / f"{hashlib.sha1(key).hexdigest()}.png"


def build_raster_preview(path: Path) -> Path:
    cache_path = raster_preview_cache_path(path)
    if cache_path.exists():
        return cache_path
    PREVIEW_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        import numpy as np
        import rasterio
        from PIL import Image
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"生成 GeoTIFF 预览需要 rasterio、numpy 和 Pillow：{exc}") from exc
    with rasterio.open(path) as src:
        max_size = 1200
        scale = max(src.width / max_size, src.height / max_size, 1)
        out_width = max(1, int(src.width / scale))
        out_height = max(1, int(src.height / scale))
        data = src.read(1, out_shape=(out_height, out_width), masked=True).astype("float32")
    arr = np.ma.filled(data, np.nan)
    valid = np.isfinite(arr)
    if not valid.any():
        raise RuntimeError("GeoTIFF 中没有可预览的有效像元。")
    low, high = np.nanpercentile(arr[valid], [2, 98])
    if not np.isfinite(low) or not np.isfinite(high) or high <= low:
        low, high = float(np.nanmin(arr[valid])), float(np.nanmax(arr[valid]))
    scaled = np.clip((arr - low) / max(high - low, 1e-9), 0, 1)
    gray = np.where(valid, (scaled * 255).astype("uint8"), 0)
    alpha = np.where(valid, 255, 0).astype("uint8")
    rgb = np.dstack([gray, gray, gray, alpha])
    Image.fromarray(rgb, mode="RGBA").save(cache_path)
    return cache_path


def list_backup_files(limit: int = 120) -> List[Dict[str, object]]:
    if not BACKUP_DIR.exists():
        return []
    files = [path for path in BACKUP_DIR.glob("*.bak") if path.is_file()]
    files.sort(key=lambda item: item.stat().st_mtime, reverse=True)
    return [file_info(path, BACKUP_DIR) for path in files[:limit]]


def restore_backup_file(backup_path_text: str) -> Path:
    backup_path = Path(backup_path_text).resolve()
    if not str(backup_path).startswith(str(BACKUP_DIR.resolve())) or not backup_path.exists():
        raise ValueError("备份文件不在允许的备份目录内。")
    stem = backup_path.name
    match = re.match(r"(?P<module>.+)_\d{8}_\d{6}(?P<suffix>\.py)\.bak$", stem)
    if not match:
        raise ValueError("无法从备份文件名识别原脚本名称。")
    module_stem = match.group("module")
    candidates = [module for module in STATE.modules if re.sub(r"[^A-Za-z0-9_.\-\u4e00-\u9fff]+", "_", module.path.stem) == module_stem]
    if not candidates:
        raise ValueError("没有找到与备份对应的当前脚本。")
    target = candidates[0].path
    timestamp = time.strftime("%Y%m%d_%H%M%S")
    safety_backup = BACKUP_DIR / f"{module_stem}_before_restore_{timestamp}.py.bak"
    shutil.copy2(target, safety_backup)
    shutil.copy2(backup_path, target)
    STATE.refresh_modules()
    return target


def normalize_boundary_level(value: str) -> str:
    alias = {
        "province": "province",
        "prov": "province",
        "省": "province",
        "city": "city",
        "市": "city",
        "county": "county",
        "县": "county",
    }
    return alias.get(value.strip().lower(), "province")


def boundary_source_mtime(path: Path) -> float:
    mtimes = []
    for suffix in [".shp", ".shx", ".dbf", ".prj", ".cpg"]:
        candidate = path.with_suffix(suffix)
        if candidate.exists():
            mtimes.append(candidate.stat().st_mtime)
    return max(mtimes) if mtimes else 0


def geometry_to_rings(geometry: Any) -> List[List[List[float]]]:
    if geometry is None or getattr(geometry, "is_empty", True):
        return []
    geom_type = getattr(geometry, "geom_type", "")
    polygons = []
    if geom_type == "Polygon":
        polygons = [geometry]
    elif geom_type == "MultiPolygon":
        polygons = list(getattr(geometry, "geoms", []))
    elif geom_type == "GeometryCollection":
        polygons = [part for part in getattr(geometry, "geoms", []) if getattr(part, "geom_type", "") == "Polygon"]

    rings: List[List[List[float]]] = []
    for polygon in polygons:
        exterior = getattr(polygon, "exterior", None)
        if exterior is None:
            continue
        coords = [[round(float(lon), 6), round(float(lat), 6)] for lon, lat in exterior.coords]
        if len(coords) >= 4:
            rings.append(coords)
    return rings


def point_segment_distance(point: Sequence[float], start: Sequence[float], end: Sequence[float]) -> float:
    px, py = point
    sx, sy = start
    ex, ey = end
    dx = ex - sx
    dy = ey - sy
    if dx == 0 and dy == 0:
        return ((px - sx) ** 2 + (py - sy) ** 2) ** 0.5
    ratio = max(0.0, min(1.0, ((px - sx) * dx + (py - sy) * dy) / (dx * dx + dy * dy)))
    nx = sx + ratio * dx
    ny = sy + ratio * dy
    return ((px - nx) ** 2 + (py - ny) ** 2) ** 0.5


def simplify_ring(points: List[List[float]], tolerance: float) -> List[List[float]]:
    if tolerance <= 0 or len(points) <= 4:
        return points
    closed = points[0] == points[-1]
    source = points[:-1] if closed else points[:]
    if len(source) <= 3:
        return points
    keep = {0, len(source) - 1}
    stack = [(0, len(source) - 1)]
    while stack:
        start_index, end_index = stack.pop()
        max_distance = 0.0
        split_index = None
        for index in range(start_index + 1, end_index):
            distance = point_segment_distance(source[index], source[start_index], source[end_index])
            if distance > max_distance:
                max_distance = distance
                split_index = index
        if split_index is not None and max_distance > tolerance:
            keep.add(split_index)
            stack.append((start_index, split_index))
            stack.append((split_index, end_index))
    simplified = [source[index] for index in sorted(keep)]
    if closed and simplified[0] != simplified[-1]:
        simplified.append(simplified[0])
    return simplified if len(simplified) >= 4 else points


def read_dbf_records(path: Path) -> List[Dict[str, str]]:
    if not path.exists():
        return []
    encoding = "utf-8"
    cpg_path = path.with_suffix(".cpg")
    if cpg_path.exists():
        encoding = cpg_path.read_text(encoding="utf-8", errors="ignore").strip() or encoding
    data = path.read_bytes()
    if len(data) < 32:
        return []
    record_count = struct.unpack("<I", data[4:8])[0]
    header_length = struct.unpack("<H", data[8:10])[0]
    record_length = struct.unpack("<H", data[10:12])[0]
    fields = []
    offset = 32
    while offset + 32 <= header_length and data[offset] != 0x0D:
        descriptor = data[offset : offset + 32]
        name = descriptor[:11].split(b"\x00", 1)[0].decode(encoding, errors="replace").strip()
        length = descriptor[16]
        if name:
            fields.append((name, length))
        offset += 32

    records: List[Dict[str, str]] = []
    cursor = header_length
    for _ in range(record_count):
        record = data[cursor : cursor + record_length]
        cursor += record_length
        if len(record) < record_length or record[:1] == b"*":
            continue
        values: Dict[str, str] = {}
        position = 1
        for name, length in fields:
            raw = record[position : position + length]
            position += length
            values[name] = raw.decode(encoding, errors="replace").strip()
        records.append(values)
    return records


def read_shp_polygon_records(path: Path, tolerance: float) -> Tuple[List[List[List[List[float]]]], List[float]]:
    records: List[List[List[List[float]]]] = []
    with path.open("rb") as file:
        header = file.read(100)
        if len(header) != 100:
            raise ValueError("shp 文件头不完整。")
        bounds = [round(float(value), 6) for value in struct.unpack("<4d", header[36:68])]
        while True:
            record_header = file.read(8)
            if not record_header:
                break
            if len(record_header) != 8:
                raise ValueError("shp 记录头不完整。")
            _, content_words = struct.unpack(">2i", record_header)
            content = file.read(content_words * 2)
            if len(content) < 44:
                continue
            shape_type = struct.unpack("<i", content[:4])[0]
            if shape_type == 0:
                continue
            if shape_type not in {5, 15, 25}:
                continue
            num_parts = struct.unpack("<i", content[36:40])[0]
            num_points = struct.unpack("<i", content[40:44])[0]
            parts_offset = 44
            points_offset = parts_offset + num_parts * 4
            expected = points_offset + num_points * 16
            if len(content) < expected:
                continue
            parts = list(struct.unpack(f"<{num_parts}i", content[parts_offset:points_offset]))
            points = [
                [round(float(lon), 6), round(float(lat), 6)]
                for lon, lat in struct.iter_unpack("<2d", content[points_offset:expected])
            ]
            rings: List[List[List[float]]] = []
            for index, start in enumerate(parts):
                end = parts[index + 1] if index + 1 < len(parts) else len(points)
                ring = points[start:end]
                if len(ring) < 4:
                    continue
                if ring[0] != ring[-1]:
                    ring.append(ring[0])
                rings.append(simplify_ring(ring, tolerance))
            records.append(rings)
    return records, bounds


def build_china_boundary_payload_stdlib(level: str) -> Dict[str, object]:
    file_name = CHINA_BOUNDARY_FILES[level]
    source_path = CHINA_BOUNDARY_DIR / file_name
    if not source_path.exists():
        raise FileNotFoundError(f"未找到中国边界文件：{source_path}")
    tolerance = CHINA_BOUNDARY_TOLERANCE[level]
    ring_records, bounds = read_shp_polygon_records(source_path, tolerance)
    attribute_records = read_dbf_records(source_path.with_suffix(".dbf"))
    features = []
    for index, rings in enumerate(ring_records):
        if not rings:
            continue
        attributes = attribute_records[index] if index < len(attribute_records) else {}
        features.append(
            {
                "name": attributes.get("name", ""),
                "gb": attributes.get("gb", ""),
                "rings": rings,
            }
        )
    return {
        "ok": True,
        "level": level,
        "engine": "stdlib-shp",
        "source": str(source_path),
        "bounds": bounds,
        "featureCount": len(features),
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "features": features,
    }


def build_china_boundary_payload(level: str) -> Dict[str, object]:
    file_name = CHINA_BOUNDARY_FILES[level]
    source_path = CHINA_BOUNDARY_DIR / file_name
    if not source_path.exists():
        raise FileNotFoundError(f"未找到中国边界文件：{source_path}")

    import warnings

    try:
        import geopandas as gpd
    except Exception as exc:  # noqa: BLE001
        safe_print(f"geopandas unavailable, using built-in shp reader: {exc}")
        return build_china_boundary_payload_stdlib(level)

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        gdf = gpd.read_file(source_path)
    if getattr(gdf, "crs", None) is not None and gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs(4326)

    tolerance = CHINA_BOUNDARY_TOLERANCE[level]
    bounds = [round(float(value), 6) for value in gdf.total_bounds]
    features: List[Dict[str, object]] = []
    for _, row in gdf.iterrows():
        geometry = row.geometry
        if tolerance:
            geometry = geometry.simplify(tolerance, preserve_topology=True)
        rings = geometry_to_rings(geometry)
        if not rings:
            continue
        features.append(
            {
                "name": str(row.get("name", "")),
                "gb": str(row.get("gb", "")),
                "rings": rings,
            }
        )

    return {
        "ok": True,
        "level": level,
        "engine": "geopandas",
        "source": str(source_path),
        "bounds": bounds,
        "featureCount": len(features),
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "features": features,
    }


def get_china_boundary_payload(level_text: str) -> Dict[str, object]:
    level = normalize_boundary_level(level_text)
    cache_path = BOUNDARY_CACHE_DIR / f"china_{level}.json"
    source_path = CHINA_BOUNDARY_DIR / CHINA_BOUNDARY_FILES[level]
    source_mtime = boundary_source_mtime(source_path)
    if cache_path.exists() and cache_path.stat().st_mtime >= source_mtime:
        cached = read_json_file(cache_path, {})
        if isinstance(cached, dict) and cached.get("features"):
            cached["ok"] = True
            return cached
    payload = build_china_boundary_payload(level)
    write_json_file(cache_path, payload)
    return payload


def read_json_body(handler: BaseHTTPRequestHandler) -> Dict[str, object]:
    length = int(handler.headers.get("Content-Length") or "0")
    raw = handler.rfile.read(length) if length else b"{}"
    if not raw:
        return {}
    return json.loads(raw.decode("utf-8"))


def safe_upload_name(filename: str) -> str:
    name = Path(filename or "upload.bin").name
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", name).strip(" ._")
    return name or f"upload_{uuid.uuid4().hex}.bin"


def save_aoi_upload(handler: BaseHTTPRequestHandler) -> Dict[str, object]:
    content_type = handler.headers.get("Content-Type", "")
    if "multipart/form-data" not in content_type:
        raise ValueError("请使用 multipart/form-data 上传 shp 文件。")
    form = cgi.FieldStorage(
        fp=handler.rfile,
        headers=handler.headers,
        environ={
            "REQUEST_METHOD": "POST",
            "CONTENT_TYPE": content_type,
            "CONTENT_LENGTH": handler.headers.get("Content-Length", "0"),
        },
    )
    items = form["files"] if "files" in form else []
    if not isinstance(items, list):
        items = [items]
    allowed_suffixes = {".shp", ".shx", ".dbf", ".prj", ".cpg", ".qmd", ".zip", ".geojson", ".json"}
    batch_dir = AOI_UPLOAD_DIR / time.strftime("%Y%m%d_%H%M%S") / uuid.uuid4().hex[:8]
    batch_dir.mkdir(parents=True, exist_ok=True)
    saved: List[Dict[str, object]] = []
    for item in items:
        if not getattr(item, "filename", ""):
            continue
        name = safe_upload_name(item.filename)
        suffix = Path(name).suffix.lower()
        if suffix not in allowed_suffixes:
            continue
        target = batch_dir / name
        with target.open("wb") as output:
            shutil.copyfileobj(item.file, output)
        saved.append(file_info(target, batch_dir))
    if not saved:
        raise ValueError("没有收到可用的 shp 边界文件。请至少选择 .shp，建议同时选择 .shx/.dbf/.prj。")
    shp_files = [item for item in saved if str(item["suffix"]).lower() == ".shp"]
    primary = shp_files[0] if shp_files else saved[0]
    companion_suffixes = {str(item["suffix"]).lower() for item in saved}
    warnings = []
    if str(primary["suffix"]).lower() == ".shp":
        missing = [suffix for suffix in [".shx", ".dbf", ".prj"] if suffix not in companion_suffixes]
        if missing:
            warnings.append(f"建议同时上传同名 {', '.join(missing)} 文件，部分 GIS 脚本需要这些配套文件。")
    preview = None
    if str(primary["suffix"]).lower() in {".shp", ".geojson", ".json"}:
        try:
            preview = aoi_preview_geometry(Path(str(primary["path"])))
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"边界已上传，但地图预览失败：{exc}")
    return {"primary": primary, "files": saved, "warnings": warnings, "uploadDir": str(batch_dir), "preview": preview}


def parse_cookie_header(value: str) -> Dict[str, str]:
    cookies: Dict[str, str] = {}
    for item in (value or "").split(";"):
        if "=" not in item:
            continue
        key, raw = item.split("=", 1)
        cookies[key.strip()] = raw.strip()
    return cookies


def cleanup_auth_sessions() -> None:
    now = time.time()
    expired = [token for token, expires_at in AUTH_SESSIONS.items() if expires_at <= now]
    for token in expired:
        AUTH_SESSIONS.pop(token, None)


def auth_token_from_request(handler: BaseHTTPRequestHandler) -> str:
    cookies = parse_cookie_header(handler.headers.get("Cookie", ""))
    return cookies.get(AUTH_COOKIE_NAME, "")


def is_authenticated(handler: BaseHTTPRequestHandler) -> bool:
    if PUBLIC_DEMO_MODE:
        return True
    cleanup_auth_sessions()
    token = auth_token_from_request(handler)
    expires_at = AUTH_SESSIONS.get(token)
    if not token or not expires_at or expires_at <= time.time():
        return False
    AUTH_SESSIONS[token] = time.time() + AUTH_SESSION_TTL_SECONDS
    return True


def auth_cookie(token: str, max_age: int = AUTH_SESSION_TTL_SECONDS) -> str:
    return f"{AUTH_COOKIE_NAME}={token}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax"


def clear_auth_cookie() -> str:
    return f"{AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"


def json_response(
    handler: BaseHTTPRequestHandler,
    payload: object,
    status: int = 200,
    headers: Optional[Dict[str, str]] = None,
) -> None:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "no-store")
    for key, value in (headers or {}).items():
        handler.send_header(key, value)
    handler.end_headers()
    handler.wfile.write(data)


def text_response(handler: BaseHTTPRequestHandler, payload: str, status: int = 200, content_type: str = "text/plain; charset=utf-8") -> None:
    data = payload.encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def redirect_response(handler: BaseHTTPRequestHandler, location: str) -> None:
    handler.send_response(302)
    handler.send_header("Location", location)
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()


def error_response(handler: BaseHTTPRequestHandler, message: str, status: int = 400) -> None:
    json_response(handler, {"ok": False, "error": message}, status=status)


class WorkbenchHandler(BaseHTTPRequestHandler):
    server_version = "RemoteSensingWorkbench/1.0"

    def log_message(self, format: str, *args: object) -> None:
        safe_print(f"[{time.strftime('%H:%M:%S')}] {self.address_string()} {format % args}")

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        try:
            if path == "/api/health":
                json_response(self, {"ok": True, "mode": "public-demo" if PUBLIC_DEMO_MODE else "private"})
            elif path == "/login":
                if is_authenticated(self):
                    redirect_response(self, "/")
                else:
                    self.serve_static("login.html")
            elif path == "/":
                if is_authenticated(self):
                    self.serve_static("index.html")
                else:
                    self.serve_static("login.html")
            elif path.startswith("/static/"):
                self.serve_static(path.removeprefix("/static/"))
            elif path == "/api/auth/status":
                self.api_auth_status()
            elif path.startswith("/api/") and not is_authenticated(self):
                error_response(self, "未登录或登录已过期。", status=401)
            elif path == "/api/config":
                self.api_config()
            elif path == "/api/modules":
                self.api_modules()
            elif PUBLIC_DEMO_MODE and path in {"/api/source", "/api/file"}:
                error_response(self, "Public demo mode is read-only.", status=403)
            elif path == "/api/source":
                self.api_get_source(query)
            elif path == "/api/jobs":
                self.api_jobs()
            elif path == "/api/job":
                self.api_job(query)
            elif path == "/api/satellite/providers":
                self.api_satellite_providers()
            elif path == "/api/satellite/cdse/status":
                self.api_cdse_status()
            elif path == "/api/boundary/china":
                self.api_china_boundary(query)
            elif path == "/api/settings":
                self.api_settings_get()
            elif path == "/api/history":
                self.api_history()
            elif path == "/api/results":
                self.api_results()
            elif path == "/api/preview":
                self.api_preview(query)
            elif path == "/api/backups":
                self.api_backups()
            elif path == "/api/satellite/plans":
                self.api_satellite_plans()
            elif path == "/api/file":
                self.api_file(query)
            else:
                error_response(self, "Not found", status=404)
        except Exception as exc:  # noqa: BLE001
            error_response(self, str(exc), status=500)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            if PUBLIC_DEMO_MODE and path not in {"/api/auth/login", "/api/auth/logout", "/api/refresh"}:
                error_response(self, "Public demo mode is read-only.", status=403)
            elif path == "/api/auth/login":
                self.api_auth_login()
            elif path == "/api/auth/logout":
                self.api_auth_logout()
            elif path.startswith("/api/") and not is_authenticated(self):
                error_response(self, "未登录或登录已过期。", status=401)
            elif path == "/api/refresh":
                STATE.refresh_modules()
                json_response(self, {"ok": True, "modules": [serialize_module(m) for m in STATE.modules]})
            elif path == "/api/run":
                self.api_run()
            elif path == "/api/stop":
                self.api_stop()
            elif path == "/api/source":
                self.api_save_source()
            elif path == "/api/dependencies":
                self.api_dependencies()
            elif path == "/api/satellite/plan":
                self.api_satellite_plan()
            elif path == "/api/satellite/cdse/login":
                self.api_cdse_login()
            elif path == "/api/satellite/search":
                self.api_satellite_search()
            elif path == "/api/satellite/download":
                self.api_satellite_download()
            elif path == "/api/settings":
                self.api_settings_save()
            elif path == "/api/backups/restore":
                self.api_backup_restore()
            elif path == "/api/aoi/upload":
                self.api_aoi_upload()
            else:
                error_response(self, "Not found", status=404)
        except Exception as exc:  # noqa: BLE001
            error_response(self, str(exc), status=500)

    def serve_static(self, relative_path: str) -> None:
        safe = relative_path.replace("\\", "/").lstrip("/")
        target = (STATIC_DIR / safe).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.exists() or not target.is_file():
            error_response(self, "Static file not found", status=404)
            return
        suffix = target.suffix.lower()
        content_type = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
        }.get(suffix, "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def api_auth_status(self) -> None:
        authenticated = is_authenticated(self)
        json_response(
            self,
            {
                "ok": True,
                "authenticated": authenticated,
                "username": AUTH_USERNAME if authenticated else "",
            },
        )

    def api_auth_login(self) -> None:
        body = read_json_body(self)
        username = str(body.get("username", "")).strip()
        password = str(body.get("password", ""))
        valid_user = hmac.compare_digest(username, AUTH_USERNAME)
        valid_password = hmac.compare_digest(password, AUTH_PASSWORD)
        if not valid_user or not valid_password:
            error_response(self, "账号或密码不正确。", status=401)
            return
        cleanup_auth_sessions()
        token = secrets.token_urlsafe(32)
        AUTH_SESSIONS[token] = time.time() + AUTH_SESSION_TTL_SECONDS
        json_response(
            self,
            {"ok": True, "username": AUTH_USERNAME, "expiresIn": AUTH_SESSION_TTL_SECONDS},
            headers={"Set-Cookie": auth_cookie(token)},
        )

    def api_auth_logout(self) -> None:
        token = auth_token_from_request(self)
        if token:
            AUTH_SESSIONS.pop(token, None)
        json_response(self, {"ok": True}, headers={"Set-Cookie": clear_auth_cookie()})

    def api_config(self) -> None:
        json_response(
            self,
            {
                "ok": True,
                "workspace": str(WORKSPACE),
                "python": str(PYTHON_EXECUTABLE),
                "backupDir": str(BACKUP_DIR),
                "chinaBoundaryDir": str(CHINA_BOUNDARY_DIR),
                "categories": CATEGORY_ORDER,
            },
        )

    def api_china_boundary(self, query: Dict[str, List[str]]) -> None:
        level = query.get("level", ["province"])[0]
        json_response(self, get_china_boundary_payload(level))

    def api_settings_get(self) -> None:
        json_response(self, {"ok": True, "settings": current_settings()})

    def api_aoi_upload(self) -> None:
        payload = save_aoi_upload(self)
        json_response(self, {"ok": True, **payload})

    def api_settings_save(self) -> None:
        body = read_json_body(self)
        workspace = Path(str(body.get("workspace") or WORKSPACE)).expanduser()
        python_path = Path(str(body.get("python") or PYTHON_EXECUTABLE)).expanduser()
        backup_dir = Path(str(body.get("backupDir") or BACKUP_DIR)).expanduser()
        if not workspace.exists() or not workspace.is_dir():
            raise ValueError("工作目录不存在。")
        if not python_path.exists() or not python_path.is_file():
            raise ValueError("Python 解释器不存在。")
        result_roots = normalize_result_roots(body.get("resultRoots", []))
        write_json_file(
            SETTINGS_FILE,
            {
                "workspace": str(workspace),
                "python": str(python_path),
                "backupDir": str(backup_dir),
                "resultRoots": [str(root) for root in result_roots],
            },
        )
        apply_runtime_settings()
        STATE.refresh_modules()
        json_response(self, {"ok": True, "settings": current_settings(), "modules": [serialize_module(m) for m in STATE.modules]})

    def api_modules(self) -> None:
        json_response(self, {"ok": True, "modules": [serialize_module(m) for m in STATE.modules]})

    def get_module_or_error(self, module_id: str) -> ModuleInfo:
        module = STATE.module_by_id.get(module_id)
        if not module:
            raise ValueError("模块不存在，请刷新脚本列表。")
        return module

    def api_get_source(self, query: Dict[str, List[str]]) -> None:
        module_id = query.get("id", [""])[0]
        module = self.get_module_or_error(module_id)
        source, encoding = read_text_with_encoding(module.path)
        json_response(self, {"ok": True, "source": source, "encoding": encoding, "path": str(module.path)})

    def api_save_source(self) -> None:
        body = read_json_body(self)
        module = self.get_module_or_error(str(body.get("id", "")))
        source = str(body.get("source", ""))
        encoding = str(body.get("encoding") or "utf-8")
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        timestamp = time.strftime("%Y%m%d_%H%M%S")
        safe_stem = re.sub(r"[^A-Za-z0-9_.\-\u4e00-\u9fff]+", "_", module.path.stem)
        backup_path = BACKUP_DIR / f"{safe_stem}_{timestamp}{module.path.suffix}.bak"
        shutil.copy2(module.path, backup_path)
        module.path.write_text(source, encoding=encoding)
        STATE.refresh_modules()
        json_response(self, {"ok": True, "backup": str(backup_path)})

    def api_run(self) -> None:
        body = read_json_body(self)
        module = self.get_module_or_error(str(body.get("id", "")))
        args_text = str(body.get("args", ""))
        cwd = Path(str(body.get("cwd") or WORKSPACE)).expanduser()
        if not cwd.exists() or not cwd.is_dir():
            raise ValueError("运行目录不存在。")
        try:
            extra_args = shlex.split(args_text.strip()) if args_text.strip() else []
        except ValueError as exc:
            raise ValueError(f"运行参数无法解析：{exc}") from exc
        cmd = [str(PYTHON_EXECUTABLE), "-u", str(module.path), *extra_args]
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        gui_mode = bool(body.get("gui")) or module.has_gui
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        if gui_mode and os.name == "nt":
            creationflags |= subprocess.CREATE_NEW_CONSOLE
            process = subprocess.Popen(
                cmd,
                cwd=str(cwd),
                stdin=None,
                stdout=None,
                stderr=None,
                env=env,
                creationflags=creationflags,
            )
        else:
            process = subprocess.Popen(
                cmd,
                cwd=str(cwd),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                creationflags=creationflags,
            )
        job_id = uuid.uuid4().hex
        job = JobInfo(
            id=job_id,
            module_id=module.id,
            module_name=module.name,
            command=cmd,
            cwd=str(cwd),
            pid=process.pid,
            started_at=time.time(),
            logs=[
                f"[系统] 启动：{module.file_name}\n",
                f"[系统] PID：{process.pid}\n",
                f"[系统] Python：{PYTHON_EXECUTABLE}\n",
                f"[系统] 工作目录：{cwd}\n",
                f"[系统] 命令：{subprocess.list2cmdline(cmd)}\n",
                "[系统] 启动模式：GUI 可见窗口，网页仅跟踪进程状态。\n\n"
                if gui_mode
                else "[系统] 启动模式：后台日志捕获。\n\n",
            ],
        )
        with STATE.lock:
            STATE.jobs[job_id] = job
            STATE.processes[job_id] = process
        target = self.waiter_thread if gui_mode else self.reader_thread
        threading.Thread(target=target, args=(job_id, process), daemon=True).start()
        json_response(self, {"ok": True, "job": serialize_job(job)})

    def waiter_thread(self, job_id: str, process: subprocess.Popen) -> None:
        try:
            return_code = process.wait()
        except Exception as exc:  # noqa: BLE001
            STATE.add_log(job_id, f"\n[系统] 任务等待异常：{exc}\n")
            return_code = -1
        STATE.finish_job(job_id, return_code)

    def reader_thread(self, job_id: str, process: subprocess.Popen) -> None:
        assert process.stdout is not None
        try:
            for line in process.stdout:
                STATE.add_log(job_id, line)
        except Exception as exc:  # noqa: BLE001
            STATE.add_log(job_id, f"\n[系统] 日志读取异常：{exc}\n")
        return_code = process.wait()
        STATE.finish_job(job_id, return_code)

    def api_stop(self) -> None:
        body = read_json_body(self)
        job_id = str(body.get("jobId", ""))
        with STATE.lock:
            process = STATE.processes.get(job_id)
            job = STATE.jobs.get(job_id)
        if not process or not job:
            raise ValueError("任务不存在或已经结束。")
        process.terminate()
        STATE.add_log(job_id, "\n[系统] 已发送停止信号。\n")
        job.status = "stopping"
        json_response(self, {"ok": True, "job": serialize_job(job)})

    def api_jobs(self) -> None:
        with STATE.lock:
            jobs = [serialize_job(job, include_logs=False) for job in STATE.jobs.values()]
        jobs.sort(key=lambda item: item["started_at"], reverse=True)
        json_response(self, {"ok": True, "jobs": jobs})

    def api_job(self, query: Dict[str, List[str]]) -> None:
        job_id = query.get("id", [""])[0]
        with STATE.lock:
            job = STATE.jobs.get(job_id)
        if not job:
            raise ValueError("任务不存在。")
        json_response(self, {"ok": True, "job": serialize_job(job)})

    def api_history(self) -> None:
        json_response(self, {"ok": True, "history": read_jsonl(JOB_HISTORY_FILE, limit=120)})

    def api_results(self) -> None:
        roots = configured_result_roots(include_defaults=True)
        seen = set()
        files: List[Dict[str, object]] = []
        for root in roots:
            if not root.exists():
                continue
            for item in list_recent_files(root, limit=MAX_RECENT_FILES):
                key = item["path"]
                if key in seen:
                    continue
                seen.add(key)
                item["root"] = str(root)
                files.append(item)
        files.sort(key=lambda item: float(item["modifiedTs"]), reverse=True)
        json_response(self, {"ok": True, "files": files[:MAX_RECENT_FILES]})

    def api_backups(self) -> None:
        json_response(self, {"ok": True, "backups": list_backup_files()})

    def api_backup_restore(self) -> None:
        body = read_json_body(self)
        restored = restore_backup_file(str(body.get("path", "")))
        json_response(self, {"ok": True, "restored": str(restored), "modules": [serialize_module(m) for m in STATE.modules]})

    def api_file(self, query: Dict[str, List[str]]) -> None:
        raw_path = unquote(query.get("path", [""])[0])
        target = ensure_allowed_file(raw_path)
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(target.name)}")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def api_preview(self, query: Dict[str, List[str]]) -> None:
        raw_path = unquote(query.get("path", [""])[0])
        target = ensure_allowed_file(raw_path)
        suffix = target.suffix.lower()
        if suffix in {".png", ".jpg", ".jpeg", ".gif"}:
            data = target.read_bytes()
            content_type = image_content_type(target)
        elif suffix in {".tif", ".tiff"}:
            preview = build_raster_preview(target)
            data = preview.read_bytes()
            content_type = "image/png"
        else:
            raise ValueError("该文件类型暂不支持预览。")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def api_dependencies(self) -> None:
        body = read_json_body(self)
        module = self.get_module_or_error(str(body.get("id", "")))
        result = {}
        for item in module.imports:
            result[item] = importlib.util.find_spec(item) is not None
        missing = [name for name, ok in result.items() if not ok]
        json_response(
            self,
            {
                "ok": True,
                "dependencies": result,
                "missing": missing,
                "installHints": {name: PIP_NAME_HINTS.get(name, name) for name in missing},
            },
        )

    def api_satellite_providers(self) -> None:
        json_response(
            self,
            {
                "ok": True,
                "providers": [
                    {
                        "id": "sentinel",
                        "name": "Sentinel / Copernicus",
                        "status": "可规划",
                        "notes": "适合 10 m 作物指数、纹理与解混任务。",
                        "capabilities": ["L1C / L2A", "云量筛选", "AOI 检索"],
                    },
                    {
                        "id": "landsat",
                        "name": "Landsat / USGS",
                        "status": "可规划",
                        "notes": "适合长时序、30 m 多年对比和历史回溯。",
                        "capabilities": ["Collection 2", "云量筛选", "STAC / M2M"],
                    },
                    {
                        "id": "modis",
                        "name": "MODIS / NASA",
                        "status": "可规划",
                        "notes": "适合大范围高频时序和区域趋势分析。",
                        "capabilities": ["日尺度 / 合成产品", "质量标识", "Earthdata"],
                    },
                    {
                        "id": "custom",
                        "name": "自定义数据源",
                        "status": "可规划",
                        "notes": "适合接校内服务器、对象存储或已有下载脚本。",
                        "capabilities": ["自定义 API", "本地脚本", "私有瓦片"],
                    },
                ],
            },
        )

    def api_cdse_status(self) -> None:
        with STATE.lock:
            expires_in = max(0, int(STATE.cdse_expires_at - time.time()))
            authenticated = bool(STATE.cdse_access_token and expires_in > 60)
            username = STATE.cdse_username
        json_response(
            self,
            {
                "ok": True,
                "username": username,
                "authenticated": authenticated,
                "expiresIn": expires_in,
            },
        )

    def api_cdse_login(self) -> None:
        body = read_json_body(self)
        username = str(body.get("username") or DEFAULT_CDSE_USERNAME).strip()
        password = str(body.get("password") or "").strip()
        totp = str(body.get("totp") or "").strip()
        if not username or not password:
            raise ValueError("请输入 Copernicus Data Space 账号和密码。")
        token_payload = {
            "client_id": "cdse-public",
            "username": username,
            "password": password,
            "grant_type": "password",
        }
        if totp:
            token_payload["totp"] = totp
        payload = urlencode(token_payload).encode("utf-8")
        try:
            data = http_json_request(
                CDSE_TOKEN_URL,
                method="POST",
                payload=payload,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                timeout=45,
            )
        except RuntimeError as exc:
            message = str(exc)
            if "invalid_grant" in message or "HTTP 401" in message:
                raise ValueError(
                    "CDSE 登录失败：账号或密码未被 Copernicus Data Space 接受。"
                    "请先在浏览器打开 dataspace.copernicus.eu 确认可以登录、邮箱已验证，"
                    "并确认感叹号等符号为英文半角；若启用了两步验证，请填写 2FA 验证码。"
                ) from exc
            raise
        access_token = str(data.get("access_token") or "")
        if not access_token:
            raise RuntimeError("CDSE 未返回 access_token，请检查账号密码或网络。")
        expires_in = int(data.get("expires_in") or 600)
        with STATE.lock:
            STATE.cdse_username = username
            STATE.cdse_access_token = access_token
            STATE.cdse_expires_at = time.time() + max(60, expires_in - 20)
        save_cdse_settings(username)
        json_response(
            self,
            {
                "ok": True,
                "username": username,
                "authenticated": True,
                "expiresIn": expires_in,
                "message": "CDSE 登录成功，access token 已保存在当前服务内存中。",
            },
        )

    def cdse_token_or_error(self) -> str:
        with STATE.lock:
            token = STATE.cdse_access_token
            expires_at = STATE.cdse_expires_at
        if not token or expires_at <= time.time() + 60:
            raise ValueError("CDSE token 不存在或即将过期，请先在页面登录。")
        return token

    def api_satellite_search(self) -> None:
        body = read_json_body(self)
        token = self.cdse_token_or_error()
        start = format_odata_datetime(str(body.get("startDate") or ""))
        end = format_odata_datetime(str(body.get("endDate") or ""), end_of_day=True)
        wkt, warnings = uploaded_aoi_to_wkt(
            str(body.get("aoiMode") or "shp"),
            str(body.get("aoi") or ""),
            body.get("aoiUpload"),
        )
        product_level = str(body.get("productLevel") or "L2A")
        product_type = {"L2A": "S2MSI2A", "L1C": "S2MSI1C"}.get(product_level, "")
        cloud_max = float(body.get("cloudMax") or 20)
        limit = max(1, min(100, int(body.get("limit") or 30)))
        filters = [
            "Collection/Name eq 'SENTINEL-2'",
            f"ContentDate/Start ge {start}",
            f"ContentDate/Start le {end}",
            f"OData.CSC.Intersects(area=geography'SRID=4326;{wkt}')",
            (
                "Attributes/OData.CSC.DoubleAttribute/any(att:"
                f"att/Name eq 'cloudCover' and att/OData.CSC.DoubleAttribute/Value le {cloud_max:.2f})"
            ),
        ]
        if product_type:
            filters.append(
                "Attributes/OData.CSC.StringAttribute/any(att:"
                f"att/Name eq 'productType' and att/OData.CSC.StringAttribute/Value eq '{product_type}')"
            )
        query = urlencode(
            {
                "$filter": " and ".join(filters),
                "$orderby": "ContentDate/Start desc",
                "$top": str(limit),
                "$expand": "Attributes",
            },
            quote_via=quote,
        )
        url = f"{CDSE_CATALOGUE_URL}?{query}"
        if len(url) > 15000:
            warnings.append("检索 URL 很长，如接口拒绝，请改用 bbox 或更简化的 AOI。")
        data = http_json_request(
            url,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            timeout=90,
        )
        products = [normalize_cdse_product(item) for item in data.get("value", []) if isinstance(item, dict)]
        json_response(
            self,
            {
                "ok": True,
                "products": products,
                "count": len(products),
                "warnings": warnings,
                "queryUrl": url,
                "productType": product_type or "custom",
            },
        )

    def api_satellite_download(self) -> None:
        body = read_json_body(self)
        token = self.cdse_token_or_error()
        product_id = str(body.get("id") or "").strip()
        product_name = str(body.get("name") or product_id).strip()
        if not re.fullmatch(r"[0-9a-fA-F-]{32,40}", product_id):
            raise ValueError("产品 ID 无效。请先从检索结果中选择产品。")
        target_dir = WORKSPACE / "satellite_downloads" / "Sentinel-2"
        target_dir.mkdir(parents=True, exist_ok=True)
        base_name = safe_upload_name(product_name or product_id)
        if not base_name.lower().endswith((".zip", ".safe")):
            base_name = f"{base_name}.zip"
        target_path = target_dir / base_name
        job_id = uuid.uuid4().hex
        job = JobInfo(
            id=job_id,
            module_id="satellite-download",
            module_name="Sentinel-2 产品下载",
            command=["CDSE_DOWNLOAD", product_id, str(target_path)],
            cwd=str(target_dir),
            pid=os.getpid(),
            started_at=time.time(),
            logs=[
                f"[系统] Sentinel-2 产品下载已创建：{product_name}\n",
                f"[系统] 产品 ID：{product_id}\n",
                f"[系统] 保存路径：{target_path}\n\n",
            ],
        )
        with STATE.lock:
            STATE.jobs[job_id] = job
        threading.Thread(
            target=self.sentinel_download_thread,
            args=(job_id, product_id, product_name, target_path, token),
            daemon=True,
        ).start()
        json_response(self, {"ok": True, "job": serialize_job(job), "path": str(target_path)})

    def sentinel_download_thread(
        self,
        job_id: str,
        product_id: str,
        product_name: str,
        target_path: Path,
        token: str,
    ) -> None:
        url = CDSE_DOWNLOAD_URL.format(product_id=product_id)
        tmp_path = target_path.with_suffix(target_path.suffix + ".part")
        try:
            request = urllib.request.Request(
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "User-Agent": "RemoteSensingWorkbench/1.0",
                },
            )
            with urllib.request.urlopen(request, timeout=90) as response, tmp_path.open("wb") as output:
                total = int(response.headers.get("Content-Length") or "0")
                downloaded = 0
                last_log = time.time()
                if total:
                    STATE.add_log(job_id, f"[下载] 文件大小：{total / 1024 / 1024:.1f} MB\n")
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
                    downloaded += len(chunk)
                    now = time.time()
                    if now - last_log >= 4:
                        if total:
                            percent = downloaded / total * 100
                            STATE.add_log(job_id, f"[下载] {downloaded / 1024 / 1024:.1f} MB / {total / 1024 / 1024:.1f} MB ({percent:.1f}%)\n")
                        else:
                            STATE.add_log(job_id, f"[下载] 已下载 {downloaded / 1024 / 1024:.1f} MB\n")
                        last_log = now
            tmp_path.replace(target_path)
            STATE.add_log(job_id, f"\n[完成] {product_name}\n[完成] 已保存：{target_path}\n")
            STATE.finish_job(job_id, 0)
        except Exception as exc:  # noqa: BLE001
            STATE.add_log(job_id, f"\n[错误] Sentinel-2 下载失败：{exc}\n")
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except Exception:
                pass
            STATE.finish_job(job_id, 1)

    def api_satellite_plan(self) -> None:
        body = read_json_body(self)
        quality_labels = {
            "strict": "严格：无云影 / 无雪冰 / 有效像元优先",
            "standard": "标准：过滤云、云影和异常质量",
            "relaxed": "宽松：保留更多候选景",
        }
        product_labels = {
            "L2A": "地表反射率 / L2A",
            "L1C": "大气校正前 / L1C",
            "custom": "由数据源默认决定",
        }
        quality_preset = str(body.get("qualityPreset", "standard"))
        product_level = str(body.get("productLevel", "L2A"))
        plan = {
            "id": uuid.uuid4().hex,
            "createdAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            "provider": body.get("provider", ""),
            "datePreset": body.get("datePreset", ""),
            "startDate": body.get("startDate", ""),
            "endDate": body.get("endDate", ""),
            "dateRange": body.get("dateRange", ""),
            "aoiMode": body.get("aoiMode", ""),
            "aoi": body.get("aoi", ""),
            "aoiUpload": body.get("aoiUpload"),
            "cloudMax": body.get("cloudMax", ""),
            "qualityPreset": quality_preset,
            "qualityLabel": quality_labels.get(quality_preset, quality_preset),
            "productLevel": product_level,
            "productLabel": product_labels.get(product_level, product_level),
            "mapLayer": body.get("mapLayer", ""),
            "status": "planned",
            "steps": [
                "确认数据源账号和 API 权限",
                "读取 SHP / GeoJSON / bbox 并生成 AOI 空间过滤条件",
                "按开始日期、结束日期、云量阈值和质量约束检索场景",
                "按产品级别、覆盖度和时间排序生成候选清单",
                "生成下载清单和本地保存目录",
                "调用对应下载器执行批量下载",
            ],
        }
        append_jsonl(SATELLITE_PLANS_FILE, plan)
        json_response(
            self,
            {
                "ok": True,
                "message": "下载计划已生成。下一步可接入具体账号、数据源 API 和批量下载器。",
                "plan": plan,
            },
        )

    def api_satellite_plans(self) -> None:
        json_response(self, {"ok": True, "plans": read_jsonl(SATELLITE_PLANS_FILE, limit=80)})


STATE = WorkbenchState()


def run_server(port: int = DEFAULT_PORT, open_browser: bool = False) -> None:
    httpd = ThreadingHTTPServer((HOST, port), WorkbenchHandler)
    safe_print(f"Remote sensing web workbench: http://{HOST}:{port}")
    safe_print(f"Workspace: {WORKSPACE}")
    safe_print(f"Python: {PYTHON_EXECUTABLE}")
    if open_browser:
        threading.Timer(0.8, lambda: webbrowser.open(f"http://{HOST}:{port}")).start()
    httpd.serve_forever()


if __name__ == "__main__":
    try:
        args = [arg for arg in sys.argv[1:] if arg != "--open"]
        port = int(args[0]) if args else DEFAULT_PORT
        run_server(port, open_browser="--open" in sys.argv)
    except Exception:
        crash_log = APP_DIR / "server.crash.log"
        crash_log.write_text(traceback.format_exc(), encoding="utf-8")
        raise
